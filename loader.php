<?php
// runs one template, or source code held in a string, and exits. node sends the request as JSON on stdin

$phpRunnerRequest = json_decode(stream_get_contents(STDIN));
if ($phpRunnerRequest === null) throw new Exception('The model could not be decoded as JSON: ' . json_last_error_msg());

// constants, because the model's keys become variables below, and one of those must not be able to replace what is about to run
define('PHP_RUNNER_SOURCE', $phpRunnerRequest->source ?? null);
define('PHP_RUNNER_TEMPLATE', $phpRunnerRequest->template ?? null);

set_include_path($phpRunnerRequest->viewsPath);

// the whole model under one name, and then a variable for each of its keys
$model = $phpRunnerRequest->model;
if ($phpRunnerRequest->registerGlobalModel) {
  foreach ($phpRunnerRequest->model as $phpRunnerKey => $phpRunnerValue) {
    if ($phpRunnerKey !== 'this') $$phpRunnerKey = $phpRunnerValue; // php does not allow $this to be assigned
  }
}

if (PHP_RUNNER_SOURCE !== null) {
  // the closing tag makes php read the source the way it reads a file, starting out as html. php skips a newline that follows a closing tag, so one is added for it to skip
  eval("?>\n" . PHP_RUNNER_SOURCE);
} else {
  require PHP_RUNNER_TEMPLATE;
}
