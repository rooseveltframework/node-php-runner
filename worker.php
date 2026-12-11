<?php
// a php process that stays alive and renders one template per request
//
// starting php costs several milliseconds, which is far more than rendering a typical template costs, so a process that renders one template and exits spends most of its life starting up. this one is spawned once and then reads requests for as long as node keeps it open, which also lets the opcode cache do its job: a template is compiled the first time it is rendered rather than every time
//
// requests and responses are length prefixed. a response body is written as raw bytes rather than as json, because a template is entitled to emit anything at all and json cannot carry bytes that are not valid utf-8
//
// a template is rendered at the top level of this script, as loader.php renders one, so that what it assigns is a global and a function it declares can reach it with `global`. whatever a render leaves behind is cleared away before the next one starts, and a template that would leave behind something that cannot be cleared away is not rendered here at all: see phpRunnerAnalyze

// every reply starts with this, so anything else php prints, a startup warning or a template writing straight to STDOUT, can be told apart from a reply rather than being read as one
const PHP_RUNNER_MARK = "\0php-runner ";

// functions that read the variables of whatever called them, by name. a template naming one of these as a string can reach a part of the model without ever writing a variable for it
const PHP_RUNNER_READS_SCOPE = ['compact', 'get_defined_vars'];

// the above, plus the ones that write names into the caller's scope. those cannot smuggle a read past this on their own, since the template still has to name what they created, but a template using one is doing something this would rather not reason about
const PHP_RUNNER_TOUCHES_SCOPE = ['compact', 'get_defined_vars', 'extract', 'parse_str'];

// calls a file included with include_once or require_once can make at its top level without doing anything a later render would miss when php skips that file
const PHP_RUNNER_PURE_CALLS = ['define', 'defined', 'function_exists', 'class_exists', 'interface_exists', 'trait_exists', 'enum_exists'];

// functions that change php's settings, which a worker puts back after a render. checking every setting after every render costs more than most renders do, so it is only done for a template that calls one of these, or that calls something this cannot see into
const PHP_RUNNER_CHANGES_SETTINGS = ['ini_set', 'ini_alter', 'ini_restore', 'set_include_path', 'error_reporting', 'set_time_limit', 'assert_options', 'ignore_user_abort', 'ob_implicit_flush', 'mb_internal_encoding', 'mb_regex_encoding', 'mb_substitute_character', 'mb_detect_order', 'mb_language', 'mb_http_output', 'iconv_set_encoding', 'dl', 'call_user_func', 'call_user_func_array', 'forward_static_call', 'forward_static_call_array'];

// the errors that end the process, as opposed to ones a template carries on after
const PHP_RUNNER_FATAL = E_ERROR | E_PARSE | E_CORE_ERROR | E_COMPILE_ERROR | E_USER_ERROR;

// the index of the next token that is not whitespace or a comment, looking forwards for a step of 1 and backwards for -1
function phpRunnerSkip(array $tokens, int $i, int $step): int {
  $count = count($tokens);
  for ($i += $step; $i >= 0 && $i < $count; $i += $step) {
    $token = $tokens[$i];
    if (is_array($token) && in_array($token[0], [T_WHITESPACE, T_COMMENT, T_DOC_COMMENT], true)) continue;
    return $i;
  }
  return $i;
}

// what kind of token sits at an index: its id, the character itself for one php does not give an id, or null past either end
function phpRunnerKind(array $tokens, int $i) {
  if (!isset($tokens[$i])) return null;
  return is_array($tokens[$i]) ? $tokens[$i][0] : $tokens[$i];
}

// finds the file an include names the way php does, or null when there is none
//
// a path that starts with ./ or ../ is relative to the working directory. any other relative path is looked for along the include path first, which is where the views live, then beside the file doing the including, and then in the working directory
function phpRunnerResolve(string $path, string $fromDir): ?string {
  if (preg_match('~^([a-z]:)?[\\\\/]|^[a-z][a-z0-9+.-]*://~i', $path)) return $path;
  if (preg_match('~^\.\.?[\\\\/]~', $path)) return getcwd() . DIRECTORY_SEPARATOR . $path;
  $dirs = array_merge(explode(PATH_SEPARATOR, get_include_path()), [$fromDir, getcwd()]);
  foreach ($dirs as $dir) {
    if ($dir === '') continue;
    $candidate = $dir . DIRECTORY_SEPARATOR . $path;
    if (is_file($candidate)) return $candidate;
  }
  return null;
}

// the file an include at index $i names, when the name is written out in full: a plain string, or __DIR__ joined to one
//
// returns false for a name that is worked out at render time and so cannot be known here, and null for one that is written out but does not lead to a file
function phpRunnerIncludeTarget(array $tokens, int $i, string $dir) {
  $j = phpRunnerSkip($tokens, $i, 1);
  // include and require are not functions, but they are commonly written as though they were
  $parens = phpRunnerKind($tokens, $j) === '(';
  if ($parens) $j = phpRunnerSkip($tokens, $j, 1);

  $fromDir = false;
  if (phpRunnerKind($tokens, $j) === T_DIR) {
    $j = phpRunnerSkip($tokens, $j, 1);
    if (phpRunnerKind($tokens, $j) !== '.') return false;
    $j = phpRunnerSkip($tokens, $j, 1);
    $fromDir = true;
  }

  if (phpRunnerKind($tokens, $j) !== T_CONSTANT_ENCAPSED_STRING) return false;
  $literal = $tokens[$j][1];
  $quote = $literal[0];
  if ($quote !== "'" && $quote !== '"') return false;
  $inner = substr($literal, 1, -1);
  $path = $quote === "'" ? strtr($inner, ['\\\\' => '\\', "\\'" => "'"]) : stripcslashes($inner);

  // the string has to be the whole of the name. 'partials/' . $name is a name worked out at render time that happens to start with a string
  $end = phpRunnerKind($tokens, phpRunnerSkip($tokens, $j, 1));
  if (!in_array($end, $parens ? [')'] : [';', ')', T_CLOSE_TAG], true)) return false;

  if ($fromDir) return $dir . $path;
  return phpRunnerResolve($path, $dir);
}

// works out, from a template and every partial it pulls in, two things node needs to know
//
// which names it can read, so that it can be sent only those parts of the model. a template that can reach a name this cannot see coming sets reads to false, and is sent the whole model
//
// whether rendering it in a process that stays alive would give a different page from rendering it in a fresh one, which sets isolate. php keeps a declared function or class for the life of the process, so a template declaring one would fail the second time it ran with "Cannot redeclare". php also remembers what include_once and require_once have already pulled in, so a file pulled in that way which sets a variable, prints something, or calls something would quietly do nothing the second time. a file pulled in once that only declares things is fine: they are still there next time
//
// $mode says how the file was reached: 'plain' for include and require, 'once' for include_once and require_once, which also covers anything such a file pulls in, since php skips all of it together
//
// php's own tokenizer is used rather than a search through the text, so a $variable written inside a string or a comment is not mistaken for one the template reads
function phpRunnerAnalyze(?string $file, string $mode, array &$state): void {
  $real = $file === null ? false : realpath($file);
  // a file that cannot be found or read is one this can say nothing about, and saying it reads nothing would mean a template being sent less of the model than it needs. php caches what it resolved a path to, so a path can still resolve after the file behind it has gone
  $contents = $real === false ? false : @file_get_contents($real);
  if ($contents === false) {
    $state['reads'] = false;
    $state['complete'] = false;
    return;
  }

  // a file already looked at in this mode contributes nothing this does not know about
  if (isset($state['seen'][$mode . ':' . $real])) return;
  $state['seen'][$mode . ':' . $real] = true;
  $state['files'][$real] = true;

  $tokens = token_get_all($contents);
  $count = count($tokens);

  // what each open brace belongs to: 'class', 'function', or '' for anything else. code inside a class or a function does not run when the file is included, and code inside an if or a loop does
  $stack = [];
  $opening = '';
  $bodies = 0;
  $classes = 0;
  $declares = false;
  $effects = false;

  for ($i = 0; $i < $count; $i++) {
    $token = $tokens[$i];
    $kind = is_array($token) ? $token[0] : $token;
    $topLevel = $bodies === 0 && $opening === '';

    if ($kind === '{') {
      $stack[] = $opening;
      if ($opening !== '') $bodies++;
      if ($opening === 'class') $classes++;
      $opening = '';
      continue;
    }
    if ($kind === T_CURLY_OPEN) {
      $stack[] = '';
      continue;
    }
    if ($kind === '}') {
      $closed = array_pop($stack);
      if ($closed !== null && $closed !== '') $bodies--;
      if ($closed === 'class') $classes--;
      continue;
    }
    if ($kind === ';') {
      // an abstract method or an interface's, which has no body
      $opening = '';
      continue;
    }

    // a bare $ is a variable whose name is worked out at render time: $$name
    if ($kind === '$') {
      $state['reads'] = false;
      continue;
    }

    // ${expression} is the same thing written differently. "{$foo}" is not: the name is right there
    if ($kind === T_DOLLAR_OPEN_CURLY_BRACES) {
      $state['reads'] = false;
      $stack[] = '';
      continue;
    }

    if ($kind === T_VARIABLE) {
      // a function called through a variable could be any function at all
      if (phpRunnerKind($tokens, phpRunnerSkip($tokens, $i, 1)) === '(') $state['settings'] = true;
      $name = substr($token[1], 1);
      // the whole model is readable under this name, and so is everything through the globals array
      if ($name === 'model' || $name === 'GLOBALS') $state['reads'] = false;
      elseif ($name !== 'this') $state['names'][$name] = true;
      if ($topLevel) $effects = true;
      continue;
    }

    // code made up at render time can do anything at all, including everything that would make the next render come out differently
    if ($kind === T_EVAL) {
      $state['reads'] = false;
      $state['complete'] = false;
      $state['isolate'] = true;
      continue;
    }

    if (in_array($kind, [T_ECHO, T_PRINT, T_OPEN_TAG_WITH_ECHO, T_NEW, T_RETURN, T_EXIT], true)) {
      if ($topLevel) $effects = true;
      // a constructor is a method, and a method can be defined somewhere this never sees, such as a file an autoloader pulls in
      if ($kind === T_NEW) $state['settings'] = true;
      continue;
    }

    if ($kind === T_INLINE_HTML) {
      if ($topLevel && trim($token[1]) !== '') $effects = true;
      continue;
    }

    if ($kind === T_FUNCTION) {
      // `use function` imports a name rather than declaring one
      if (phpRunnerKind($tokens, phpRunnerSkip($tokens, $i, -1)) === T_USE) continue;
      $opening = 'function';
      $next = phpRunnerSkip($tokens, $i, 1);
      if (phpRunnerKind($tokens, $next) === '&') $next = phpRunnerSkip($tokens, $next, 1);
      // a function with a name, as opposed to a closure. one inside a class is a method, which belongs to the class
      if (phpRunnerKind($tokens, $next) === T_STRING && $classes === 0) $declares = true;
      continue;
    }

    if (in_array($kind, [T_CLASS, T_INTERFACE, T_TRAIT, T_ENUM], true)) {
      $before = phpRunnerSkip($tokens, $i, -1);
      // Foo::class names a class rather than declaring one
      if ($kind === T_CLASS && phpRunnerKind($tokens, $before) === T_DOUBLE_COLON) continue;
      $opening = 'class';
      if (phpRunnerKind($tokens, $before) === T_READONLY) $before = phpRunnerSkip($tokens, $before, -1);
      // new class { } is anonymous, and declares nothing that lasts
      if (phpRunnerKind($tokens, $before) !== T_NEW && $classes === 0) $declares = true;
      continue;
    }

    if ($kind === T_CONST) {
      if ($classes === 0) $declares = true;
      continue;
    }

    // a function that reads the caller's variables by name, written as a string rather than as a variable. php will not let one of these be called through a variable, but it will let one be called through a name written out in full, as call_user_func('compact', ...) does
    //
    // only a name being passed to something counts. php refuses a name that arrived by any other route, so "compact" sitting in an array or assigned to a variable can reach nothing
    // a function named in a string can be called through it, by array_map('ini_set', ...) or by way of a variable
    if ($kind === T_CONSTANT_ENCAPSED_STRING && in_array(strtolower(trim($token[1], "'\"")), PHP_RUNNER_CHANGES_SETTINGS, true)) $state['settings'] = true;

    if ($kind === T_CONSTANT_ENCAPSED_STRING && in_array(strtolower(trim($token[1], "'\"")), PHP_RUNNER_READS_SCOPE, true)) {
      $before = phpRunnerKind($tokens, phpRunnerSkip($tokens, $i, -1));
      if ($before === '(' || $before === ',') $state['reads'] = false;
      continue;
    }

    // a call. the name may be written plainly, or qualified as \compact(). $flags->compact reads a property that happens to share a name with a function, and Foo::compact() is a method
    if (in_array($kind, [T_STRING, T_NAME_FULLY_QUALIFIED, T_NAME_QUALIFIED, T_NAME_RELATIVE], true)) {
      if (phpRunnerKind($tokens, phpRunnerSkip($tokens, $i, 1)) !== '(') continue;
      $before = phpRunnerKind($tokens, phpRunnerSkip($tokens, $i, -1));
      if (in_array($before, [T_FUNCTION, T_NEW], true)) continue;
      $isMember = in_array($before, [T_OBJECT_OPERATOR, T_NULLSAFE_OBJECT_OPERATOR, T_DOUBLE_COLON], true);
      $called = strtolower(substr(strrchr('\\' . $token[1], '\\'), 1));
      if (!$isMember && in_array($called, PHP_RUNNER_TOUCHES_SCOPE, true)) $state['reads'] = false;
      if (!$isMember && $called === 'define') $declares = true;
      if ($isMember || in_array($called, PHP_RUNNER_CHANGES_SETTINGS, true) || str_starts_with($called, 'session_')) $state['settings'] = true;
      if ($topLevel && ($isMember || !in_array($called, PHP_RUNNER_PURE_CALLS, true))) $effects = true;
      continue;
    }

    // a partial is part of the template, so whatever it reads counts too, and so does whatever it declares
    if (in_array($kind, [T_INCLUDE, T_INCLUDE_ONCE, T_REQUIRE, T_REQUIRE_ONCE], true)) {
      $once = $kind === T_INCLUDE_ONCE || $kind === T_REQUIRE_ONCE;
      $nested = ($mode === 'once' || $once) ? 'once' : 'plain';
      $target = phpRunnerIncludeTarget($tokens, $i, dirname($real));
      if ($target === false) {
        // named at render time, so this cannot follow it. node keeps an eye on what such a template actually pulls in instead
        $state['reads'] = false;
        $state['complete'] = false;
        // what a file named this way does cannot be checked before it runs, and if it is pulled in once, after it runs is too late
        if ($nested === 'once') $state['isolate'] = true;
        continue;
      }
      phpRunnerAnalyze($target, $nested, $state);
    }
  }

  if ($mode === 'plain' && $declares) $state['isolate'] = true;
  if ($mode === 'once' && $effects) $state['isolate'] = true;
}

function phpRunnerNewAnalysis(): array {
  return ['seen' => [], 'files' => [], 'names' => [], 'reads' => true, 'complete' => true, 'isolate' => false, 'settings' => false];
}

// everything the loop needs lives in here rather than in global variables, because a template runs at the top level, where every name it assigns is a global, and where a model with a key that matched one of this script's own variables would overwrite it
final class PhpRunnerWorker {
  private static $in;
  private static $out;

  // the globals that exist between renders, and what they held, so that each render starts from the same place
  private static $globals = [];

  // the request being rendered, or null between renders, so that a template that takes the process down can still be answered
  private static $request = null;

  // what node is to be told about the request alongside the markup
  private static $meta = [];

  // whatever a render may change that the next one should not inherit, as it was before the first render. each render is put back to this, so it is the same before every render and is only taken once
  private static $settings = [];

  // what is particular to the render in progress
  private static $render = [];

  static function start(): void {
    self::$in = fopen('php://stdin', 'rb');
    self::$out = fopen('php://stdout', 'wb');

    // the superglobals are made on first mention, so they are mentioned here: one that first appeared during a render would otherwise be cleared away as something that render left behind
    $mention = [$_SERVER, $_ENV, $_REQUEST];
    unset($mention);
    foreach ($GLOBALS as $name => $value) self::$globals[$name] = $value;

    // the one buffer every render prints into. it cannot be removed or flushed, so a template calling ob_end_flush() or ob_flush() one time too many cannot push its output past it and into the replies
    ob_start(null, 0, PHP_OUTPUT_HANDLER_CLEANABLE);

    register_shutdown_function([self::class, 'shutdown']);

    self::$settings = [
      'ini' => ini_get_all(null, false),
      'timezone' => date_default_timezone_get(),
      'locale' => setlocale(LC_ALL, 0),
      'cwd' => getcwd(),
      'autoloaders' => spl_autoload_functions(),
      'level' => ob_get_level()
    ];
    // each request sets its own
    unset(self::$settings['ini']['include_path']);
  }

  // the next template to render, or null once node has closed the pipe
  static function next(): ?string {
    while (true) {
      $header = fgets(self::$in);
      if ($header === false) return null;
      $header = trim($header);
      if ($header === '') continue;

      $length = (int) $header;
      $payload = '';
      while (strlen($payload) < $length) {
        $chunk = fread(self::$in, $length - strlen($payload));
        // the pipe closed mid request, so this render can never be completed
        if ($chunk === false || $chunk === '') return null;
        $payload .= $chunk;
      }

      $request = json_decode($payload);
      if (!is_object($request)) {
        self::reply('err', 'the model could not be decoded as JSON');
        continue;
      }

      set_include_path($request->viewsPath);
      $meta = [];

      // node asks about a template the first time it sends it, and remembers the answer along with the files it came from, so that it can notice an edit and ask again
      if (!empty($request->analyze)) {
        $analysis = phpRunnerNewAnalysis();
        phpRunnerAnalyze($request->template, 'plain', $analysis);
        $meta = [
          'reads' => $analysis['reads'] ? array_keys($analysis['names']) : null,
          'files' => array_keys($analysis['files']),
          'complete' => $analysis['complete'],
          'isolate' => $analysis['isolate'],
          'settings' => $analysis['settings']
        ];
        $request->settings = $analysis['settings'];
        // node renders this one in a php process of its own instead
        if ($analysis['isolate']) {
          self::reply('isolate', '', $meta);
          continue;
        }
        if (!$analysis['complete']) $request->watch = true;
      }

      self::$request = $request;
      self::$meta = $meta;
      self::begin($request);
      return $request->template;
    }
  }

  private static function begin(object $request): void {
    self::$render = [
      // whether this template may have changed php's settings. one that pulls in partials this could not follow may have done anything
      'settings' => !empty($request->settings) || !empty($request->watch),
      // a template that pulls in partials this could not follow before it ran is checked after it has run instead
      'included' => empty($request->watch) ? null : count(get_included_files())
    ];

    // the whole model under one name, and then a name per key if the request asked for that, in the same order loader.php does it
    $GLOBALS['model'] = $request->model;
    if (!empty($request->registerGlobalModel)) {
      foreach ($request->model as $key => $value) $GLOBALS[$key] = $value;
    }
  }

  // called once the template has run, with whatever it threw if it failed
  static function finish(?Throwable $error): void {
    $saved = self::$settings;
    $meta = self::$meta;
    $retire = false;

    // buffers the template opened and left open hold output it meant to send, as they would have in a process that ended there. if one of them cannot be removed, this process is in a state it cannot clear up
    while (ob_get_level() > $saved['level']) {
      if (!($error ? @ob_end_clean() : @ob_end_flush())) {
        $retire = true;
        break;
      }
    }
    $body = (string) ob_get_contents();
    @ob_clean();

    if ($error) $body = get_class($error) . ': ' . $error->getMessage() . ' in ' . $error->getFile() . ' on line ' . $error->getLine();

    // the partials this template turned out to pull in are checked the way the template itself would have been, had they been written out. php lists files in the order it opened them, so a file is always reached after whatever pulled it in, and is looked at in the mode that file reached it in
    if (self::$render['included'] !== null) {
      $analysis = phpRunnerNewAnalysis();
      foreach (array_slice(get_included_files(), self::$render['included']) as $file) {
        if (!isset($analysis['files'][$file])) phpRunnerAnalyze($file, 'plain', $analysis);
      }
      if ($analysis['isolate']) {
        // too late for this render, which went fine, but this process now holds something a later render would trip over
        $meta['isolate'] = true;
        $retire = true;
      }
    }

    self::reset($saved);
    self::$request = null;
    if ($retire) $meta['retire'] = true;
    self::reply($error ? 'err' : 'ok', $body, $meta);
  }

  // puts back whatever a render changed, so that the next one sees a process that looks like a fresh one
  private static function reset(array $saved): void {
    foreach (array_keys($GLOBALS) as $name) {
      if (!array_key_exists($name, self::$globals)) unset($GLOBALS[$name]);
    }
    foreach (self::$globals as $name => $value) $GLOBALS[$name] = $value;

    if (self::$render['settings']) {
      foreach (ini_get_all(null, false) as $name => $value) {
        if (array_key_exists($name, $saved['ini']) && $saved['ini'][$name] !== $value) @ini_set($name, (string) $saved['ini'][$name]);
      }
    }
    if (date_default_timezone_get() !== $saved['timezone']) date_default_timezone_set($saved['timezone']);
    if ($saved['locale'] !== false && setlocale(LC_ALL, 0) !== $saved['locale']) setlocale(LC_ALL, $saved['locale']);
    if ($saved['cwd'] !== false && getcwd() !== $saved['cwd']) chdir($saved['cwd']);

    // set_error_handler hands back the handler it replaced, which is the only way php offers of seeing whether there is one. each turn of this pushes a null to look, takes it off again, and then takes off the handler it found
    while (set_error_handler(null) !== null) {
      restore_error_handler();
      restore_error_handler();
    }
    restore_error_handler();
    while (set_exception_handler(null) !== null) {
      restore_exception_handler();
      restore_exception_handler();
    }
    restore_exception_handler();

    foreach (spl_autoload_functions() as $autoloader) {
      if (!in_array($autoloader, $saved['autoloaders'], true)) spl_autoload_unregister($autoloader);
    }
  }

  // runs when the process ends, which mid render means the template called exit or hit an error php cannot carry on from
  static function shutdown(): void {
    // whatever was printed is not a reply, and php would otherwise write it out on its way down
    while (ob_get_level() > 1 && @ob_end_clean());
    if (ob_get_level() > 0) @ob_clean();

    if (self::$request === null) return;
    $error = error_get_last();

    // a template that called exit is reported by node from the exit code
    if ($error === null || !($error['type'] & PHP_RUNNER_FATAL)) return;

    // a render that ran out of memory has left that memory in use, and the reply still has to be written
    @ini_set('memory_limit', '-1');
    self::reply('err', 'PHP Fatal error: ' . $error['message'] . ' in ' . $error['file'] . ' on line ' . $error['line'], self::$meta + ['retire' => true]);
  }

  static function reply(string $status, string $body, array $meta = []): void {
    $json = json_encode((object) $meta, JSON_INVALID_UTF8_SUBSTITUTE);
    fwrite(self::$out, PHP_RUNNER_MARK . $status . ' ' . strlen($body) . ' ' . strlen($json) . "\n" . $body . $json);
    fflush(self::$out);
  }
}

PhpRunnerWorker::start();

// the template is included here, at the top level, rather than from inside a function, so that it runs in the global scope exactly as it would in a process of its own
while (($phpRunnerTemplate = PhpRunnerWorker::next()) !== null) {
  try {
    include $phpRunnerTemplate;
    PhpRunnerWorker::finish(null);
  } catch (Throwable $phpRunnerError) {
    PhpRunnerWorker::finish($phpRunnerError);
  }
}
