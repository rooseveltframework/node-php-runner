This module will register values from the data model you pass to the PHP script as global variables in your PHP script by default when you use PHP as an Express view engine or when you call `runWithData` or `runCodeWithData`. The whole model is also available as `$model`, e.g. `<?=$model->hello?>`, which works even if you disable registering globals in one of the following ways:

Disable registering globally:

```js
const php = require('php')
php.disableRegisterGlobalModel()
// can be reenabled by calling php.enableRegisterGlobalModel()
```

Disable registering on a per render basis in Express:

```js
app.get('/', (req, res) => {
  res.render('index.php', {
    _REGISTER_GLOBAL_MODEL: false,
    hello: 'world'
  })
})
```

Disable registering on a per render basis in `runWithData` (though if you're doing this, you probably should just use `php.run()` instead, as that method was written to use simpler logic that doesn't support passing data to PHP):

```js
const output = php.runWithData('some_php_script.php', {
  _REGISTER_GLOBAL_MODEL: false,
  hello: 'world'
})
```

## Configuring the PHP worker processes

When PHP is used as an Express view engine, renders are sent to PHP processes that are already running. `configureWorkers` changes how those are run, and takes any of these settings:

```js
const php = require('php')

php.configureWorkers({
  size: 4, // how many PHP processes to keep (default: 4, or the number of cores if that is fewer)
  validateTimestamps: false, // whether PHP rechecks a template on disk before reusing its compiled form (default: true)
  enabled: false, // false starts a PHP process for each render instead (default: true)
  trimModel: false, // false sends a template the whole model rather than the parts of it the template reads (default: true)
  memoryLimit: '256M' // how much memory one render may use before PHP stops it (default: '256M', '-1' for no limit)
})
```

Calling it stops any workers already running, so the next render starts them again under the new settings.

Some templates cannot be rendered by a worker the same way every time, so each of their renders gets a PHP process of its own, which is slower. Up to `size` of those run at once, alongside the workers, and `memoryLimit` applies to them too. This is the case for templates that:

- Declare functions, classes or constants, either themselves or in a file pulled in with `include` or `require`. To avoid it, declare them in a file pulled in with `include_once` or `require_once`.
- Pull in a file with `include_once` or `require_once` that does more than declare things, that has static variables or static properties, or whose name is put together at render time.
- Pull in a file with `include_once` or `require_once` that declares the same function, class or constant as one that another template pulls in, or check whether such a function, class or constant exists.
- Call `exit`, `eval`, `putenv`, `register_shutdown_function`, a session function, a function that asks about output buffers such as `ob_get_level`, or a function that starts a program such as `exec`.
- Read from `STDIN`.

## Stopping the PHP worker processes

Workers do not keep Node running: an app that is otherwise finished will exit and take them with it. `stopWorkers` stops them sooner, for a test suite or an app that wants PHP gone before it finishes its own shutdown:

```js
php.stopWorkers()
```

The next render starts them again.
