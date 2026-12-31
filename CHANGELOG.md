## 2.0.2

- Added warnings for `configureWorkers` options that are unknown or have the wrong type.
- Fixed a security issue where a model could run PHP code or another file through keys named `phpRunnerSource` and `phpRunnerTemplate`. It affected `runWithData`, `runCodeWithData`, and Express renders that were not done by a worker.
- Fixed edits to files pulled in with `include_once` or `require_once` not showing up until the app restarted.
- Fixed static variables, static properties and constants from such files carrying over to the next render in the same worker. Templates that use them now get a PHP process of their own. See CONFIGURATION.md.
- Fixed templates failing or showing the wrong content when their `include_once` or `require_once` files declare the same function, class or constant as those of another template.
- Fixed templates that call `exit` failing in a worker.
- Fixed templates that read `STDIN`, or start a program that does, hanging their worker.
- Fixed sessions, `register_shutdown_function`, `putenv`, and output buffer functions such as `ob_get_level` working differently in a worker.
- Fixed the output of destructors showing up in the next page.
- Fixed `class_alias`, functions that return by reference, and functions declared inside other functions failing from the second render in a worker onwards.
- Fixed `mbstring`, `libxml` and `umask` settings, random seeds, `error_get_last()` and `$_SERVER['REQUEST_TIME']` carrying over to the next render in the same worker.
- Fixed templates rendered in a PHP process of their own ignoring `memoryLimit` and `size`.
- Fixed Node crashing when PHP cannot be started because too many files are open.
- Fixed renders that were waiting for a worker being run twice when that worker ended.
- Fixed renders failing when the model has a key named `this` or text that was cut in the middle of an emoji.
- Fixed model trimming sending a template less than it reads when several views folders share it.
- Fixed `runWithData` returning PHP's warning instead of throwing when the script does not exist.
- Fixed errors not including PHP's own message when PHP has no `php.ini`.
- Fixed the TypeScript definitions rejecting `php.__express` and models typed with an interface.
- Updated dependencies.

## 2.0.1

- Fixed a crash of the whole Node process when a PHP worker died while larger renders were still being sent to it. Renders queued behind a worker that dies are now sent to another worker instead of failing with it.
- Fixed templates that declare a function or class failing with "Cannot redeclare" on their second render in a worker. They are now rendered in a PHP process of their own. See CONFIGURATION.md.
- Fixed files pulled in with `include_once` or `require_once` that set variables doing nothing from the second render in a worker onwards.
- Fixed templates rendered by a worker running in a function scope rather than the global scope, so `global` could not find variables the template set.
- Fixed settings a template changes, such as the timezone or `ini_set` values, carrying over to the next render in the same worker.
- Fixed model trimming sending a template less than it reads when a partial could be found in more than one place. Partials are now found the way PHP finds them.
- Fixed Express `views` given as a list of folders failing every render.
- Fixed `run` resolving a relative script path against this module's folder rather than the working directory, which also broke absolute paths.
- Fixed the synchronous methods failing on output larger than 1 MB.
- Fixed a template that writes straight to STDOUT or ends its output buffer garbling the reply from its worker.
- Fixed fatal errors in a worker, such as running out of memory, being reported only as an exit code rather than with PHP's own message.
- Fixed renders queuing behind a slow render while another worker sat idle. A render now goes to the worker with the least waiting on it.
- Fixed Express renders blocking Node while PHP runs when the worker pool is switched off.
- Fixed circular models failing to render through a worker.
- Fixed `configureWorkers` leaving no workers at all when given a `size` that is not a number.
- Fixed the TypeScript definitions requiring an argument for `configureWorkers`.
- Updated dependencies.

## 2.0.0

- Improved performance considerably in several places.
- Added `configureWorkers` to set how many PHP processes to keep, whether PHP rechecks a template on disk before reusing its compiled form, and whether to use worker processes at all. Added `stopWorkers` to stop them. See CONFIGURATION.md.
- Added `trimModel` param, on by default. Model trimming is a performance optimization, but you can turn it off if you see buggy behavior.
- Added a memory limit for the PHP processes, defaulting to 256 MB. PHP's command line runtime has none of its own, so a template that ran away would keep taking memory until the operating system killed something, which need not have been PHP. It is now the render that fails, and the worker is replaced. Added `memoryLimit` to `configureWorkers` to change it or turn it off.
- Fixed some ambiguous errors and improved stability.
- Fixed overly aggressive handling of circular references in model data.
- Updated various dependencies.

## 1.2.0

- Added `runCode` and `runCodeWithData` methods so PHP code can be executed from memory instead of from a file.
- Hardened input handling to prevent command injection.
- Altered thrown error message to include PHP error output instead of being written directly to stderr.
- Altered error thrown when failing to start PHP at all. It now reports the underlying spawn error instead of `PHP process exited with code undefined`.
- Added TypeScript definitions for `run` and `runWithData`, which were previously missing.
- Updated various dependencies.

## 1.1.0

- Added `run` and `runWithData` methods so this module can be used as a general purpose PHP runner.
- Updated various dependencies.

## 1.0.2

- Added TypeScript definitions.
- Various dependencies bumped.

## 1.0.1

- Renamed package from `express-php-view-engine` to `php`. Thanks to Elmer Bulthuis for transferring the package name.
- Various dependencies bumped.

## 1.0.0

- Initial version of superseding project.
  - `express-php-view-engine` notably does not attempt to finish the work of the old `php` module. Instead it allows the native PHP parser to execute as a child process within Express applications.

## 0.0.1

- Initial version of original project.
  - Originally the `php` module on npm was used by a separate project that attempted to implement a PHP parser in JavaScript for Node.js, but was never finished. One work in progress version was published, then the project remained stale for 8 years.
