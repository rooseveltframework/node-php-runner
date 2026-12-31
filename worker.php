<?php
// renders one template after another until node closes the pipe, so that php only starts once and its opcode cache stays warm
//
// templates run at the top level of this script, so that what they assign is global, as it is in loader.php. what a template leaves behind is cleared away before the next one runs, and a template that leaves something that cannot be cleared away is rendered by loader.php instead

// what node needs to know about a template before it is rendered, worked out from its code and that of the files it pulls in. node is sent the public properties
final class PhpRunnerAnalysis {
  // functions that read or write variables by name, or that change which files php pulls in
  private const READS_ANYTHING = ['compact', 'get_defined_vars', 'extract', 'set_include_path', 'chdir', 'spl_autoload_register'];

  // functions that fail when they are given the same name twice
  private const DECLARES = ['define', 'class_alias', 'stream_wrapper_register', 'stream_filter_register'];

  // functions that ask whether something has been declared, and the kind of thing it is
  private const ASKS = ['defined' => 'const', 'function_exists' => 'function', 'class_exists' => 'class', 'interface_exists' => 'class', 'trait_exists' => 'class', 'enum_exists' => 'class'];

  // functions whose effects a worker cannot undo, or that work differently in one. session functions are treated the same way
  private const NEEDS_OWN_PROCESS = [
    'register_shutdown_function', 'putenv',
    'ob_get_level', 'ob_get_length', 'ob_get_status', 'ob_list_handlers', // a worker has an output buffer of its own
    'exec', 'shell_exec', 'system', 'passthru', 'popen', 'proc_open' // a program shares the worker's stdin, which is where requests arrive
  ];

  // the files that were analyzed. each has key 1 if it was as a file that php only loads once, and key 0 if it was as one that runs every time
  public array $files = [];

  // the names of the variables the template reads
  public array $names = [];

  // whether it can also read variables whose names are not known until it runs
  public bool $readsAnything = false;

  // the file that each function, class and constant comes from, for those that stay in a worker once it has loaded them, or null for one that is asked about but not declared
  public array $origins = [];

  // whether it needs a php process of its own, because a worker could not render it the same way every time
  public bool $isolate = false;

  private string $viewsPath;

  function __construct(object $request) {
    $this->viewsPath = $request->viewsPath;
    $this->add($request->template, __DIR__, false);
  }

  // analyzes a file, given its name as written in a file in $dir
  //
  // $once is true for a file that php only loads once, which is one pulled in with include_once or require_once, or by the top level of a file that was
  function add(string $path, string $dir, bool $once): void {
    // php looks along the include path, then in the folder of the file doing the including, then in the working directory
    set_include_path(implode(PATH_SEPARATOR, [$this->viewsPath, $dir, '.']));
    $file = stream_resolve_include_path($path);
    set_include_path($this->viewsPath);
    if ($file !== false && isset($this->files[$file][(int) $once])) return;

    // php can remember where a path led after the file is gone
    $code = $file === false ? false : @file_get_contents($file);
    if ($code === false) {
      $this->readsAnything = true;
      return;
    }
    $this->files[$file][(int) $once] = true;

    $namespace = '';
    $scopes = ['']; // what each open brace is part of: a function, a class, or neither
    $opening = ''; // the same, for a function or class whose brace is still to come

    $tokens = array_values(array_filter(PhpToken::tokenize($code), fn ($token) => !$token->isIgnorable()));
    foreach ($tokens as $i => $token) {
      $kind = $token->id < 256 ? $token->text : $token->id; // php only gives names to tokens longer than a character
      $previous = $tokens[$i - 1] ?? null;
      $next = $tokens[$i + 1] ?? null;
      $scope = end($scopes);
      $declares = ''; // what this declares, if it is something that php keeps until the process ends

      if ($kind === '{') {
        $scopes[] = $opening ?: $scope;
        $opening = '';
      } elseif ($kind === T_CURLY_OPEN || $kind === T_DOLLAR_OPEN_CURLY_BRACES) {
        $scopes[] = $scope; // a variable in a string
      } elseif ($kind === '}') {
        array_pop($scopes);
      } elseif ($kind === ';') {
        $opening = ''; // a method without a body
      } elseif ($kind === T_NAMESPACE) {
        $namespace = $next?->is([T_STRING, T_NAME_QUALIFIED]) ? "$next->text\\" : '';
      } elseif ($kind === T_FUNCTION && !$previous?->is(T_USE)) {
        $opening = 'function';
        $name = $next?->text === '&' ? $tokens[$i + 2] ?? null : $next;
        if ($scope !== 'class' && $name?->is(T_STRING)) $declares = "function $namespace$name->text"; // closures have no name
      } elseif (in_array($kind, [T_CLASS, T_INTERFACE, T_TRAIT, T_ENUM], true) && !$previous?->is(T_DOUBLE_COLON)) {
        $opening = 'class';
        if (!($previous?->is(T_READONLY) ? $tokens[$i - 2] ?? null : $previous)?->is(T_NEW)) $declares = "class $namespace$next?->text"; // new class {} has no name
      } elseif ($kind === T_CONST && $scope !== 'class' && !$previous?->is(T_USE)) {
        $declares = "const $namespace$next?->text";
      }

      // $$name and "${name}" are variables whose names are not known until they are read
      if ($kind === '$' || $kind === T_DOLLAR_OPEN_CURLY_BRACES) $this->readsAnything = true;

      if ($kind === T_VARIABLE) {
        if ($token->text === '$model' || $token->text === '$GLOBALS') $this->readsAnything = true;
        else $this->names[substr($token->text, 1)] = true;
      }

      // call_user_func('compact', ...) calls the function that the string names
      if ($kind === T_CONSTANT_ENCAPSED_STRING && $previous?->text === '(' && in_array(strtolower(trim($token->text, '\'"\\')), self::READS_ANYTHING, true)) $this->readsAnything = true;

      // a name or a function in brackets, followed by the bracket that starts its arguments
      $isCall = $next?->text === '(' && in_array($kind, [')', T_STRING, T_NAME_FULLY_QUALIFIED, T_NAME_QUALIFIED, T_NAME_RELATIVE], true) && !$previous?->is([T_FUNCTION, T_NEW]);
      $isMethod = $previous?->is([T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR, T_DOUBLE_COLON]);
      $function = $isCall && !$isMethod ? strtolower(substr(strrchr("\\$token->text", '\\'), 1)) : ''; // without its namespace
      $argument = trim($tokens[$i + 2]->text ?? '', '\'"\\'); // its first argument, if that is a string
      if (in_array($function, self::READS_ANYTHING, true)) $this->readsAnything = true;
      if (in_array($function, self::DECLARES, true)) $declares = "const $argument";
      if (isset(self::ASKS[$function])) $this->origins[strtolower(self::ASKS[$function] . " $argument")] ??= null;
      if (in_array($function, self::NEEDS_OWN_PROCESS, true) || str_starts_with($function, 'session_')) $this->isolate = true;
      if ($kind === T_EVAL || $kind === '`' || $token->text === 'STDIN') $this->isolate = true;

      // code that runs on every render must not declare anything, because that fails the second time. code that only runs on the first render must not do anything else, because later pages would be missing it
      $runsAgain = !$once || $scope !== '';
      $hasEffect = $opening === '' && (
        in_array($kind, [T_VARIABLE, T_ECHO, T_PRINT, T_OPEN_TAG_WITH_ECHO, T_NEW, T_RETURN], true) ||
        ($kind === T_INLINE_HTML && trim($token->text) !== '') ||
        ($isCall && $function !== 'define' && !isset(self::ASKS[$function]))
      );
      if ($runsAgain ? $declares !== '' : $hasEffect) $this->isolate = true;
      elseif ($declares !== '') $this->origins[strtolower($declares)] ??= $file;

      // a static variable or property of something that outlasts the render keeps its value. it can have a type and a visibility before its name
      if ($kind === T_STATIC && $once) {
        $j = $i + 1;
        while (($tokens[$j] ?? null)?->is([T_STRING, T_NAME_FULLY_QUALIFIED, T_NAME_QUALIFIED, T_ARRAY, T_PUBLIC, T_PROTECTED, T_PRIVATE, '?', '|'])) $j++;
        if (($tokens[$j] ?? null)?->is(T_VARIABLE)) $this->isolate = true;
      }

      if (in_array($kind, [T_INCLUDE, T_INCLUDE_ONCE, T_REQUIRE, T_REQUIRE_ONCE], true)) {
        $includesOnce = !$runsAgain || $kind === T_INCLUDE_ONCE || $kind === T_REQUIRE_ONCE;

        // the file can be analyzed if its name is written out in full: a string, or __DIR__ joined to one, either of which can be in brackets
        $written = implode('', array_column(array_slice($tokens, $i + 1, 5), 'text'));
        if (preg_match('~^(\()?(__DIR__\.)?([\'"])([^\'"$]+)\3(?(1)\)|(?:;|\)|\?>))~i', $written, $match)) {
          $this->add(($match[2] ? dirname($file) : '') . strtr($match[4], ['\\\\' => '\\']), dirname($file), $includesOnce);
        } else {
          $this->readsAnything = true;
          if ($includesOnce) $this->isolate = true; // other files are analyzed after they run, which is too late for one that will not run again
        }
      }
    }
  }
}

// everything here is private to the class, because the model's keys and the template's variables are globals
final class PhpRunnerWorker {
  // starts every reply, to tell it apart from anything else php prints
  private const MARK = "\0php-runner ";

  private static $in;
  private static $out;

  // the request being rendered, or null between renders
  private static ?object $request = null;

  // how many files php had pulled in after the last render
  private static int $included;

  // how things were before the first render, which is what they are put back to after each one
  private static array $globals;
  private static array $ini;
  private static array $settings;
  private static array $autoloaders;
  private static string $locale;
  private static int $bufferLevel;

  static function start(): void {
    self::$in = fopen('php://stdin', 'rb');
    self::$out = fopen('php://stdout', 'wb');

    // the page is collected in a buffer that a template cannot remove or flush, so that it cannot end up among the replies
    ob_start(null, 0, PHP_OUTPUT_HANDLER_CLEANABLE);
    register_shutdown_function([self::class, 'shutdown']);

    $mentioned = [$_SERVER, $_ENV, $_REQUEST]; // php does not create these until something mentions them
    self::$globals = $GLOBALS;
    self::$ini = ini_get_all(null, false);
    self::$autoloaders = spl_autoload_functions();
    self::$locale = setlocale(LC_ALL, 0);
    self::$bufferLevel = ob_get_level();
    self::$included = count(get_included_files());

    // settings that are not in ini_get_all(), by the function that changes each one
    self::$settings = ['date_default_timezone_set' => date_default_timezone_get(), 'chdir' => getcwd()];
    foreach (['mb_internal_encoding', 'mb_regex_encoding', 'mb_regex_set_options', 'mb_substitute_character', 'mb_detect_order', 'mb_http_output', 'libxml_use_internal_errors', 'umask'] as $function) {
      if (function_exists($function)) self::$settings[$function] = $function(); // these return the setting when called with nothing
    }
  }

  // the next template to render, or null once node has closed the pipe
  static function next(): ?string {
    while (($length = fgets(self::$in)) !== false) {
      $request = json_decode(stream_get_contents(self::$in, (int) $length));
      if ($request === null) {
        self::reply('err', 'The model could not be decoded as JSON: ' . json_last_error_msg());
        continue;
      }
      if ($request->analyze) {
        self::reply('analyzed', '', false, new PhpRunnerAnalysis($request));
        continue;
      }

      self::$request = $request;
      set_include_path($request->viewsPath);
      ob_clean();
      error_clear_last();
      clearstatcache();
      $_SERVER['REQUEST_TIME_FLOAT'] = microtime(true);
      $_SERVER['REQUEST_TIME'] = (int) $_SERVER['REQUEST_TIME_FLOAT'];

      // the whole model under one name, and then a variable for each of its keys
      $GLOBALS['model'] = $request->model;
      if ($request->registerGlobalModel) {
        foreach ($request->model as $key => $value) {
          if ($key !== 'this') $GLOBALS[$key] = $value; // php does not allow $this to be assigned
        }
      }
      return $request->template;
    }
    return null;
  }

  // called once the template has run, with what it threw if it failed
  static function finish(?Throwable $error = null): void {
    $page = self::page();
    if ($error !== null) $page = get_class($error) . ": {$error->getMessage()} in {$error->getFile()} on line {$error->getLine()}";

    // php only shows a handler by replacing it, so each turn of the loop puts one on top to look, and takes off both
    foreach (['error', 'exception'] as $type) {
      $set = "set_{$type}_handler";
      $restore = "restore_{$type}_handler";
      while ($set(null) !== null) {
        $restore();
        $restore();
      }
      $restore();
    }

    // files that were not analyzed before the render, because their names were worked out during it, are analyzed now. this process ends if one of them would get in the way of another render, or if the template left a buffer that cannot be closed
    $included = count(get_included_files());
    $analysis = $included > self::$included && self::$request->readsAnything ? self::analysis() : null;
    $retire = ob_get_level() > self::$bufferLevel || $analysis?->isolate;
    self::reply($error === null ? 'ok' : 'err', $page, $retire, $analysis);
    self::$request = null;
    self::$included = $included;
    if ($retire) exit;

    // put back the settings. node already has the page, so it does not wait for this
    foreach (array_diff_assoc(ini_get_all(null, false), self::$ini) as $name => $value) ini_restore($name);
    foreach (self::$settings as $function => $value) @$function($value);
    setlocale(LC_ALL, self::$locale);
    mt_srand();
    foreach (spl_autoload_functions() as $autoloader) {
      if (!in_array($autoloader, self::$autoloaders, true)) spl_autoload_unregister($autoloader);
    }
  }

  // runs when the process ends, which is in the middle of a render if the template called exit or hit an error that php cannot continue after
  static function shutdown(): void {
    @ini_set('memory_limit', '-1'); // there is no memory left to reply with if that was the error
    if (self::$request !== null) {
      $error = error_get_last();
      if ($error !== null && $error['type'] & (E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR)) {
        self::reply('err', "PHP Fatal error: {$error['message']} in {$error['file']} on line {$error['line']}", true, self::analysis());
      } else {
        // the page ends here. a template that does this is given its own process from now on, so that it does not end a worker each time
        $page = self::page();
        $analysis = self::analysis();
        $analysis->isolate = true;
        self::reply('exit', $page, true, $analysis);
      }
    }

    // php prints whatever is still in a buffer when it ends. it has already closed them all if it ran out of memory
    while (ob_get_level() > self::$bufferLevel && @ob_end_clean());
    @ob_clean();
  }

  // clears away what the template left in memory and returns its page
  private static function page(): string {
    // the variables go first, starting with the last one as php does, because their destructors can add to the page
    foreach (array_reverse(array_keys(array_diff_key($GLOBALS, self::$globals))) as $name) unset($GLOBALS[$name]);
    foreach (self::$globals as $name => $value) $GLOBALS[$name] = $value;
    gc_collect_cycles(); // objects that refer to each other

    // add the contents of any buffers the template left open
    while (ob_get_level() > self::$bufferLevel && @ob_end_flush());
    return ob_get_contents();
  }

  // analyzes the template together with every file it pulled in
  private static function analysis(): PhpRunnerAnalysis {
    $analysis = new PhpRunnerAnalysis(self::$request);
    foreach (array_slice(get_included_files(), self::$included) as $file) {
      if (!isset($analysis->files[$file])) $analysis->add($file, '', false);
    }
    return $analysis;
  }

  // sends a line of json followed by the page, which is not part of the json because it can have bytes in it that json cannot
  private static function reply(string $status, string $page = '', bool $retire = false, ?PhpRunnerAnalysis $analysis = null): void {
    $header = json_encode(['status' => $status, 'length' => strlen($page), 'retire' => $retire, 'analysis' => $analysis], JSON_INVALID_UTF8_SUBSTITUTE);
    fwrite(self::$out, self::MARK . $header . "\n" . $page);
  }
}

PhpRunnerWorker::start();

while (($phpRunnerTemplate = PhpRunnerWorker::next()) !== null) {
  try {
    require $phpRunnerTemplate;
    PhpRunnerWorker::finish();
  } catch (Throwable $phpRunnerError) {
    PhpRunnerWorker::finish($phpRunnerError);
  }
}
