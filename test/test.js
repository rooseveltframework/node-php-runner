const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { after, before, beforeEach, test } = require('node:test')
const php = require('../index')
const app = require('./lib/_expressSetup')

const templates = path.join(__dirname, 'lib', 'templates')
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'php-'))
let server

before(() => {
  server = app.listen(0) // any port that is free
})

// every test starts with the default settings
beforeEach(() => {
  workers()
  php.enableRegisterGlobalModel()
})

after(() => {
  server.close()
  php.stopWorkers()
  fs.rmSync(scratch, { recursive: true, maxRetries: 5 }) // windows can keep a file open for a moment
})

// asks the running server for a page
async function get (route) {
  const res = await fetch(`http://localhost:${server.address().port}${route}`)
  return res.text()
}

// writes a template to a temporary folder and returns its path
function write (name, source) {
  const file = path.join(scratch, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, source)
  return file
}

// renders a template through the express view engine, and gives the page or the error. a relative path starts from the templates folder
function direct (name, model = {}, views = templates) {
  return new Promise(resolve => php.__express(path.resolve(templates, name), { settings: { views }, ...model }, (err, html) => resolve(err || html)))
}

// replaces the pool with one that has every setting at its default except for the ones given. it has one worker, so that every render lands in the same php process
function workers (options = {}) {
  php.configureWorkers({ enabled: true, size: 1, memoryLimit: '256M', trimModel: true, validateTimestamps: true, ...options })
}

// the process id that a template printed, which tells whether two pages were rendered by the same worker
const pid = html => String(html).match(/<i>(\d+)<\/i>/)?.[1]

test('Executing a PHP script with `run`', () => {
  const res = php.run('./test/lib/templates/selfContainedTest.php')
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing a PHP script with `runWithData` and passing it some data', () => {
  const res = php.runWithData('./test/lib/templates/basicTest.php', { hello: 'world' })
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing a PHP script that has a coding error with `run`', () => {
  assert.throws(() => php.run('./test/lib/templates/codingError.php'), /PHP process exited with code 255/)
})

test('Shell metacharacters in the script path are not executed as shell commands', () => {
  assert.throws(() => php.run('./test/lib/templates/selfContainedTest.php; echo pwned'), /PHP process exited with code/)
})

test('Executing a PHP script that has a coding error with `runWithData`', () => {
  assert.throws(() => php.runWithData('./test/lib/templates/codingError.php'), /PHP process exited with code 255/)
})

test('Executing PHP code from memory with `runCode`', () => {
  const res = php.runCode('<?php echo "<p>world</p>"; ?>')
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing PHP code from memory with `runCode` that mixes html and PHP', () => {
  const res = php.runCode('<?php $hello = "world"; ?><p><?=$hello?></p>')
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing PHP code from memory with `runCode` that has a coding error', () => {
  assert.throws(() => php.runCode('<?php this is not php ;;; ?>'), /PHP process exited with code/)
})

test('Executing PHP code from memory with `runCodeWithData` and passing it some data', () => {
  const res = php.runCodeWithData('<p><?=$hello?></p>', { hello: 'world' })
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing PHP code from memory with `runCodeWithData` that mixes html and PHP', () => {
  const res = php.runCodeWithData('<p><?=$hello?></p><?php echo "<b>ok</b>"; ?>', { hello: 'world' })
  assert.ok(res.includes('<p>world</p><b>ok</b>'))
})

test('Executing PHP code from memory with `runCodeWithData` and reading the model without registered globals', () => {
  const res = php.runCodeWithData('<p><?=$model->hello?></p>', { hello: 'world', _REGISTER_GLOBAL_MODEL: false })
  assert.ok(res.includes('<p>world</p>'))
})

test('Executing PHP code from memory with `runCodeWithData` preserves leading whitespace in the source', () => {
  const res = php.runCodeWithData('\n\n<p><?=$hello?></p>', { hello: 'world' })
  assert.strictEqual(res, '\n\n<p>world</p>')
})

test('Executing PHP code from memory with `runCodeWithData` renders identically to the same source in a file', () => {
  const template = './test/lib/templates/leadingWhitespaceTest.php'
  const source = fs.readFileSync(template, 'utf8')
  const fromMemory = php.runCodeWithData(source, { hello: 'world' })
  const fromFile = php.runWithData(template, { hello: 'world' })
  assert.strictEqual(fromMemory, fromFile)
})

test('Executing PHP code from memory with `runCodeWithData` that has a coding error', () => {
  assert.throws(() => php.runCodeWithData('<?php this is not php ;;; ?>'), /PHP process exited with code/)
})

test('Executing a PHP script with `runWithData` while registering the model as globals is disabled', () => {
  php.disableRegisterGlobalModel()
  const res = php.runWithData('./test/lib/templates/registerGlobalModelTest.php', { hello: 'world' })
  assert.ok(res.includes('<p></p><p>world</p>'))
})

test('Executing a PHP script with `run` given an absolute path', () => {
  assert.ok(php.run(path.join(templates, 'selfContainedTest.php')).includes('<p>world</p>'))
})

test('A script name that starts with a dash is not read as one of php\'s own options', () => {
  assert.throws(() => php.run('-v'), /PHP process exited with code/)
})

test('A script that does not exist is reported as an error', () => {
  assert.throws(() => php.runWithData(path.join(scratch, 'missing.php')), /PHP process exited with code 255[^]*missing\.php/)
})

test('An error contains PHP\'s own message', () => {
  assert.throws(() => php.runCodeWithData('<p>page</p><?php throw new Exception("the reason"); ?>'), /PHP process exited with code 255\n[^]*the reason/)
})

test('Executing PHP code that prints more than a megabyte', () => {
  const res = php.runCodeWithData('<?= str_repeat("x", 3 * 1024 * 1024) ?>', {})
  assert.strictEqual(res.length, 3 * 1024 * 1024)
})

test('Passing a model leaves the caller\'s own object alone', () => {
  const mine = { hello: 'world' }
  php.runWithData('./test/lib/templates/basicTest.php', mine)
  assert.deepStrictEqual(Object.keys(mine), ['hello'], 'this module wrote its own keys into an object that belongs to the caller')
})

test('Passing a model with a key of its own called model still renders', () => {
  const res = php.runWithData('./test/lib/templates/basicTest.php', { model: 'a value of my own', hello: 'world' })
  assert.ok(res.includes('<p>world</p>'))
})

test('Passing a model with a key called this still renders', async () => {
  const model = { this: 'not allowed in php', hello: 'world' }
  assert.ok(php.runWithData('./test/lib/templates/basicTest.php', model).includes('<p>world</p>'))
  assert.ok(String(await direct(write('wholeModel.php', '<p><?= $model->hello ?></p>'), model)).includes('<p>world</p>'))
})

test('A model cannot replace the code that is run', async () => {
  const model = { hello: 'world', phpRunnerSource: '<?php echo "code from the model"; ?>', phpRunnerTemplate: write('other.php', 'another file'), phpRunnerRequest: { source: '<?php echo "code from the model"; ?>' } }
  const page = write('page.php', '<p><?= $hello ?></p>')
  assert.strictEqual(php.runWithData(page, model), '<p>world</p>')
  assert.strictEqual(php.runCodeWithData('<p><?= $hello ?></p>', model), '<p>world</p>')
  for (const enabled of [true, false]) {
    workers({ enabled })
    assert.strictEqual(await direct(page, model), '<p>world</p>')
  }
})

test('A template sees only the model it was given, not what this module needed to run it', () => {
  const res = php.runCodeWithData('<?= implode(",", array_keys((array) $model)) ?>', { hello: 'world', count: 1 })
  assert.strictEqual(res.trim(), 'hello,count')
})

test('Passing a model that holds the same object in two places sends both copies, not a circular reference marker', () => {
  const shared = { name: 'world' }
  const res = php.runCodeWithData('<p><?=$a->name?></p><p><?=$b->name?></p>', { a: shared, b: shared })
  assert.strictEqual(res, '<p>world</p><p>world</p>')
})

test('Passing a model that holds the same object several times in an array sends every copy', () => {
  const shared = { name: 'world' }
  const res = php.runCodeWithData('<?php foreach ($list as $item) { ?><p><?=$item->name?></p><?php } ?>', { list: [shared, shared, shared] })
  assert.strictEqual(res, '<p>world</p><p>world</p><p>world</p>')
})

test('Passing a model whose separate branches share a nested object sends both copies', () => {
  const shared = { name: 'world' }
  const res = php.runCodeWithData('<p><?=$one->inner->name?></p><p><?=$two->inner->name?></p>', { one: { inner: shared }, two: { inner: shared } })
  assert.strictEqual(res, '<p>world</p><p>world</p>')
})

test('Passing a model that contains itself replaces the circular reference rather than following it', () => {
  const model = { hello: 'world' }
  model.self = model
  const res = php.runCodeWithData('<p><?=$hello?></p><p><?=$self?></p>', model)
  assert.strictEqual(res, '<p>world</p><p>[Circular]</p>')
})

test('Passing a model with a longer cycle in it replaces only the reference that closes the cycle', () => {
  const parent = { name: 'parent' }
  parent.child = { name: 'child', parent }
  const res = php.runCodeWithData('<p><?=$root->name?></p><p><?=$root->child->name?></p><p><?=$root->child->parent?></p>', { root: parent })
  assert.strictEqual(res, '<p>parent</p><p>child</p><p>[Circular]</p>')
})

test('Passing text that was cut in the middle of an emoji replaces the half that is left', () => {
  const res = php.runCodeWithData('<?= $text ?>|<?= $escaped ?>', { text: 'wave 👋'.slice(0, 6), escaped: '\\ud83d' })
  assert.strictEqual(res, 'wave \ufffd|\\ud83d')
})

test('Passing a model variable down from Express to PHP and getting it to render as a registered global', async () => {
  const res = await get('/defaults')
  assert.ok(res.includes('<p>world</p>'))
})

test('Passing a model variable down from Express to PHP and getting it to render as a registered global, then calling a callback function', async () => {
  const res = await get('/defaultsWithCallbackFunction')
  assert.ok(res.includes('<p>world</p>'))
})

test('Passing a model variable down from Express to a PHP template that has a coding error', async () => {
  const res = await get('/codingError')
  assert.ok(res.includes('ParseError'))
  assert.ok(res.includes('codingError.php'))
})

test('A template that fails to render leaves the worker able to render the next one', async () => {
  await get('/codingError')
  const res = await get('/defaults')
  assert.ok(res.includes('<p>world</p>'))
})

test('Rendering through Express produces the same markup as rendering the same template on its own', async () => {
  const res = await get('/defaults')
  const alone = php.runWithData('./test/lib/templates/basicTest.php', { hello: 'world' })
  assert.strictEqual(res, alone)
})

test('Rendering the same template many times through Express keeps giving the same markup', async () => {
  const seen = new Set()
  for (let i = 0; i < 25; i++) {
    const res = await get('/defaults')
    seen.add(res)
  }
  assert.strictEqual(seen.size, 1)
  assert.ok([...seen][0].includes('<p>world</p>'))
})

test('A template cannot see variables left behind by the render before it', async () => {
  await get('/leakSetter')
  const res = await get('/leakReader')
  assert.ok(res.includes('<p>not set</p>'))
})

test('A template that takes the whole PHP process down is reported rather than left hanging', async () => {
  const res = await get('/killsTheWorker')
  assert.ok(res.includes('PHP worker process exited with code 3'))
  assert.ok(res.includes('killsTheWorker'))
})

test('A worker that died is replaced, so the next render still works', async () => {
  await get('/killsTheWorker')
  const res = await get('/defaults')
  assert.ok(res.includes('<p>world</p>'))
})

test('Editing a template shows up on the next render rather than after a delay', async () => {
  const template = path.join(scratch, 'edited.php')

  // php does not keep a compiled copy of a file that was written in the last two seconds, so each version is given an earlier date
  const edit = (contents, secondsAgo) => {
    const when = new Date(Date.now() - secondsAgo * 1000)
    fs.utimesSync(write('edited.php', contents), when, when)
  }

  edit('<p>before</p>\n', 10)
  assert.ok(String(await direct(template)).includes('<p>before</p>'))
  edit('<p>after</p>\n', 5)
  assert.ok(String(await direct(template)).includes('<p>after</p>'), 'the edit was not picked up, so a stale compiled copy was served')
})

test('Editing a file pulled in with require_once shows up on the next render of every page that uses it', async () => {
  const pages = ['a', 'b'].map(name => write(`shared/${name}.php`, `${name} <?php require_once 'helpers.php'; echo greet(); ?>`))
  for (const greeting of ['before', 'after']) {
    write('shared/helpers.php', `<?php function greet() { return '${greeting}'; }`)
    assert.strictEqual(await direct(pages[0]), `a ${greeting}`)
    assert.strictEqual(await direct(pages[1]), `b ${greeting}`)
  }
})

test('With validateTimestamps off, an edit shows up once the workers are stopped', async () => {
  workers({ validateTimestamps: false })
  const template = write('unchecked.php', '<?php require_once "uncheckedHelper.php"; echo unchecked();')
  write('uncheckedHelper.php', '<?php function unchecked() { return "before"; }')
  assert.strictEqual(await direct(template), 'before')
  write('uncheckedHelper.php', '<?php function unchecked() { return "after"; }')
  assert.strictEqual(await direct(template), 'before')
  php.stopWorkers()
  assert.strictEqual(await direct(template), 'after')
})

const trimModel = { one: 'first', two: 'second' }

// renders a template twice and gives the second page, which is the one that uses what is already known about the template
async function renderTwice (name) {
  await direct(name, trimModel)
  return String(await direct(name, trimModel))
}

test('A template is rendered the same whether or not the model is trimmed to what it reads', async () => {
  php.configureWorkers({ trimModel: false })
  const whole = await renderTwice('trimReadsOne.php')
  php.configureWorkers({ trimModel: true })
  const trimmed = await renderTwice('trimReadsOne.php')
  assert.strictEqual(trimmed, whole)
  assert.ok(trimmed.includes('<p>first</p>'))
})

test('A template that reads the model through $model is sent all of it', async () => {
  assert.ok((await renderTwice('trimUsesWholeModel.php')).includes('<p>second</p>'))
})

test('A template that names parts of the model as strings rather than as variables is sent all of it', async () => {
  const html = await renderTwice('trimUsesCompact.php')
  assert.ok(html.includes('<p>first,second</p>'), 'compact() read names the analysis cannot see, so the whole model has to be sent')
})

test('What a partial reads counts as what the template reads', async () => {
  const html = await renderTwice('trimIncludesPartial.php')
  assert.ok(html.includes('<p>first</p>'))
  assert.ok(html.includes('<p>second</p>'), 'the partial did not get the part of the model it reads')
})

test('A template reaching the model by an awkward route is still sent what it needs', async () => {
  const awkward = [
    ['trimCompactQualified', 'a fully qualified \\compact() call'],
    ['trimCompactCallUserFunc', 'compact() reached through call_user_func'],
    ['trimCompactComment', 'a comment between compact and its bracket'],
    ['trimGetDefinedVarsQualified', 'a fully qualified \\get_defined_vars() call']
  ]
  for (const [name, why] of awkward) {
    const html = await renderTwice(name + '.php')
    assert.ok(html.includes('first,second'), why + ' was not noticed, so the template was sent less than it reads')
  }
})

test('A partial pulled in with brackets around its name is followed like any other', async () => {
  const html = await renderTwice('trimIncludeParens.php')
  assert.ok(html.includes('<p>first</p>'))
  assert.ok(html.includes('<p>second</p>'))
})

test('A template that changes where partials are found is sent the whole model', async () => {
  write('moves/partial.php', 'one is <?= $one ?>')
  write('moves/theme/partial.php', 'two is <?= $two ?? "missing" ?>')
  const template = write('moves/page.php', '<?php set_include_path(__DIR__ . "/theme"); include "partial.php";')
  assert.strictEqual(await renderTwice(template), 'two is second')
})

test('A template that starts reading something new is sent it, rather than what it used to read', async () => {
  const template = write('trimEdited.php', '<p><?= $one ?></p>\n')
  assert.ok((await renderTwice(template)).includes('<p>first</p>'))
  write('trimEdited.php', '<p>now <?= $two ?></p>\n')
  assert.ok(String(await direct(template, trimModel)).includes('<p>now second</p>'), 'the template was still being sent only what it used to read')
})

test('A template whose partial has been deleted is worked out again rather than rendered from what it used to read', async () => {
  const partial = write('trimLostPartial.php', '<p><?= $two ?></p>\n')
  const template = write('trimLosesPartial.php', "<p><?= $one ?></p><?php include 'trimLostPartial.php' ?>\n")
  assert.ok((await renderTwice(template)).includes('<p>second</p>'))
  fs.rmSync(partial)
  const after = String(await direct(template, trimModel))
  assert.ok(after.includes('<p>first</p>'))
  assert.ok(!after.includes('<p>second</p>'))
})

test('A page shared by two views folders gets what the partials in each of them read', async () => {
  const views = ['one', 'two'].map(name => path.dirname(write(`themes/${name}/partial.php`, `<?= $${name} ?>`)))
  const template = write('themes/page.php', '<?php include "partial.php" ?>')
  assert.strictEqual(await direct(template, trimModel, views[0]), 'first')
  assert.strictEqual(await direct(template, trimModel, views[1]), 'second')
})

test('A model with an inherited getter renders the same every time', async () => {
  class Page { get one () { return 'inherited' } }
  const template = write('getter.php', '<?= $one ?? "none" ?>')
  for (let i = 0; i < 2; i++) assert.strictEqual(await new Promise(resolve => php.__express(template, new Page(), (err, html) => resolve(err || html))), 'none')
})

test('A template that runs away is stopped by the memory limit rather than being left to take the machine with it', async () => {
  php.configureWorkers({ memoryLimit: '32M' }) // a small limit is reached quickly
  const err = await direct('runsAwayForever.php')
  assert.ok(err instanceof Error, 'a template that never finishes should be reported, not waited on forever')
  assert.ok(err.message.includes('Allowed memory size'), err.message)

  // the pool has to be usable afterwards
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

test('Rendering through Express with more than one worker in the pool', async () => {
  php.configureWorkers({ size: 4 })
  const results = await Promise.all(Array.from({ length: 20 }, () => get('/defaults')))
  assert.ok(results.every(res => res.includes('<p>world</p>')))
})

test('Rendering through Express with the worker pool switched off falls back to one process per render', async () => {
  php.configureWorkers({ enabled: false })
  const res = await get('/defaults')
  assert.ok(res.includes('<p>world</p>'))
  const err = await get('/codingError')
  assert.ok(err.includes('PHP process exited with code 255'))
})

test('Passing a model down from Express to PHP with the _REGISTER_GLOBAL_MODEL feature disabled at the model level', async () => {
  const res = await get('/disableRegisterGlobalModelAtModelLevel')
  assert.ok(res.includes('<p></p><p>world</p>'))
})

test('Passing a model down from Express to PHP with the _REGISTER_GLOBAL_MODEL feature disabled globally', async () => {
  const res = await get('/disableRegisterGlobalModelGlobally')
  assert.ok(res.includes('<p></p><p>world</p>'))
})

test('Passing a model down from Express to PHP with the _REGISTER_GLOBAL_MODEL feature disabled globally then reenabled', async () => {
  const res = await get('/disableRegisterGlobalModelGloballyThenReenabled')
  assert.ok(res.includes('<p>world</p><p>world</p>'))
})

test('A worker that dies with renders queued behind it does not take node down, and the queued renders still complete', async () => {
  // the queued renders are big enough that they are still being written when the worker dies
  workers({ memoryLimit: '32M', trimModel: false })
  const big = { hello: 'world', blob: 'x'.repeat(4 * 1024 * 1024) }
  const [runaway, ...rest] = await Promise.all([
    direct('runsAwayForever.php'),
    ...Array.from({ length: 5 }, () => direct('basicTest.php', big))
  ])
  assert.ok(runaway instanceof Error)
  for (const html of rest) assert.ok(String(html).includes('<p>world</p>'), String(html))
})

test('Renders queued behind a worker that ends are only run once', async () => {
  write('counted/declares.php', '<?php function counted() { return "counted"; }')
  const ends = write('counted/ends.php', '<?php $file = "declares.php"; include $file; echo counted();')
  const counts = write('counted/counts.php', '<?php file_put_contents(__DIR__ . "/log", ".", FILE_APPEND); usleep(1000); ?>done')
  await direct(counts)
  const pages = await Promise.all([direct(ends), ...Array.from({ length: 30 }, () => direct(counts))])
  assert.deepStrictEqual(pages, ['counted', ...Array(30).fill('done')])
  assert.strictEqual(fs.statSync(path.join(scratch, 'counted', 'log')).size, 31)
})

test('A template that declares a function renders every time rather than failing the second time with "Cannot redeclare"', async () => {
  const renders = [await direct('declaresFunction.php'), await direct('declaresFunction.php'), await direct('declaresFunction.php')]
  for (const html of renders) assert.ok(String(html).includes('<p>helped</p>'), String(html))
  // each one was rendered by a php process of its own
  assert.strictEqual(new Set(renders.map(pid)).size, 3)
})

test('A template that declares a function through an include named at render time is caught after its first render', async () => {
  for (let i = 0; i < 3; i++) {
    const html = await direct('declaresThroughDynamicInclude.php')
    assert.ok(String(html).includes('<p>dynamic</p>'), String(html))
  }
})

// things that php does not allow to be declared twice, each as the files of a template
const declarations = {
  'a function that returns by reference': { page: '<?php function &refer() { $text = "declared"; return $text; } echo refer();' },
  'a function inside a helper function': { page: '<?php require_once "helper.php"; outer(); echo inner();', helper: '<?php function outer() { function inner() { return "declared"; } }' },
  'a function in a file that a helper function includes': { page: '<?php require_once "helper.php"; show();', helper: '<?php function show() { include "partial.php"; }', partial: '<?php function badge() { return "declared"; } echo badge();' },
  'another name for a class': { page: '<?php require_once "helper.php"; class_alias("Original", "Other"); echo Other::TEXT;', helper: '<?php class Original { const TEXT = "declared"; }' }
}
for (const [what, files] of Object.entries(declarations)) {
  test(`A template that declares ${what} renders every time`, async () => {
    const [template] = Object.entries(files).map(([name, source]) => write(`declares ${what}/${name}.php`, source))
    for (let i = 0; i < 3; i++) assert.strictEqual(await direct(template), 'declared')
  })
}

// how a helper file can declare something, and how a page then uses it
const helpers = {
  function: ['function title() { return "NAME"; }', 'title()'],
  'function if there is none yet': ['if (!function_exists("title")) { function title() { return "NAME"; } }', 'title()'],
  class: ['class Title { const TEXT = "NAME"; }', 'Title::TEXT'],
  'constant with define': ['define("TITLE", "NAME");', 'TITLE'],
  'constant with const': ['const TITLE = "NAME";', 'TITLE']
}
for (const [what, [declaration, use]] of Object.entries(helpers)) {
  const writePage = name => {
    write(`same ${what}/${name}/helpers.php`, `<?php ${declaration.replace('NAME', name)}`)
    return write(`same ${what}/${name}/page.php`, `<?php require_once __DIR__ . '/helpers.php'; echo ${use};`)
  }

  test(`Pages whose helper files declare the same ${what} each get their own`, async () => {
    const pages = ['admin', 'site'].map(writePage)
    for (let i = 0; i < 2; i++) assert.deepStrictEqual([await direct(pages[0]), await direct(pages[1])], ['admin', 'site'])
  })

  test(`Pages whose helper files declare the same ${what} each get their own through a layout that includes them by name`, async () => {
    const [admin] = ['admin', 'site'].map(writePage)
    const layout = write(`same ${what}/layout.php`, '<?php include __DIR__ . "/$page/page.php";')
    for (let i = 0; i < 2; i++) assert.deepStrictEqual([await direct(admin), await direct(layout, { page: 'site' })], ['admin', 'site'])
  })
}

test('A page cannot see what the helper file of another page defined', async () => {
  write('defined/admin.php', '<?php define("IS_ADMIN", true);')
  const admin = write('defined/adminPage.php', '<?php require_once "admin.php"; include "menu.php";')
  const site = write('defined/sitePage.php', '<?php include "menu.php";')
  write('defined/menu.php', '<?= defined("IS_ADMIN") ? "admin menu" : "site menu" ?>')
  for (let i = 0; i < 2; i++) {
    assert.strictEqual(await direct(admin), 'admin menu')
    assert.strictEqual(await direct(site), 'site menu')
  }
})

test('A file pulled in with require_once that sets a variable still sets it on every render', async () => {
  for (let i = 0; i < 3; i++) assert.ok(String(await direct('onceConfig.php')).includes('<p>Site</p>'))
})

test('A file pulled in with require_once that only declares functions keeps its template in the worker', async () => {
  const first = await direct('onceHelpers.php', { hello: 'world' })
  const second = await direct('onceHelpers.php', { hello: 'world' })
  assert.ok(String(first).includes('<p>WORLD</p>'), String(first))
  assert.ok(String(second).includes('<p>WORLD</p>'), String(second))
  assert.strictEqual(pid(first), pid(second), 'a template that is safe to render in a worker was rendered elsewhere')
})

test('Helper files that check for a constant or include partials by name keep their template in the worker', async () => {
  write('kept/config.php', '<?php defined("KEPT") || define("KEPT", "constant");')
  write('kept/helpers.php', '<?php defined("KEPT") || exit; function show($partial) { include __DIR__ . "/$partial.php"; }')
  write('kept/partial.php', 'partial')
  const template = write('kept/page.php', '<?php require_once "config.php"; require_once "helpers.php"; echo KEPT; show("partial"); ?><i><?= getmypid() ?></i>')
  const pages = [await direct(template), await direct(template)]
  assert.ok(pages[0].startsWith('constantpartial'), pages[0])
  assert.strictEqual(pages[0], pages[1])
})

test('What a file pulled in with require_once keeps in a static variable or property does not carry over to the next render', async () => {
  write('static/visitors.php', '<?php class Visitors { private static array $names = []; static function add($name) { self::$names[] = $name; return implode(",", self::$names); } }')
  write('static/count.php', '<?php function visits() { static $count = 0; return ++$count; }')
  const template = write('static/page.php', '<?php require_once "visitors.php"; require_once "count.php"; echo Visitors::add($name), visits();')
  assert.strictEqual(await direct(template, { name: 'alice' }), 'alice1')
  assert.strictEqual(await direct(template, { name: 'bob' }), 'bob1')
})

test('A constant defined by calling a helper function is different on every render', async () => {
  write('define/setup.php', '<?php function setup($user) { define("CURRENT_USER", $user); }')
  const template = write('define/page.php', '<?php require_once "setup.php"; setup($user); echo CURRENT_USER;')
  assert.strictEqual(await direct(template, { user: 'alice' }), 'alice')
  assert.strictEqual(await direct(template, { user: 'bob' }), 'bob')
})

test('A template renders in the global scope in a worker, as it does on its own', async () => {
  const viaWorker = await direct('globalInClosure.php')
  const alone = php.runWithData(path.join(templates, 'globalInClosure.php'), {})
  assert.strictEqual(String(viaWorker), alone)
  assert.ok(alone.includes('<p>from the template</p>'))
})

test('Settings a template changes do not carry over to the next render in the same worker', async () => {
  const before = await direct('readsSettings.php')
  await direct('changesSettings.php')
  assert.strictEqual(String(await direct('readsSettings.php')), String(before))
  // through a name put together at render time
  await direct('changesSettingsIndirectly.php')
  assert.strictEqual(String(await direct('readsSettings.php')), String(before))
})

test('Other things a template changes do not carry over to the next render in the same worker', async () => {
  const functions = '["mb_internal_encoding", "mb_substitute_character", "mb_regex_set_options", "libxml_use_internal_errors", "umask", "getenv"]'
  const reads = write('state/reads.php', `<?php foreach (${functions} as $function) echo function_exists($function) ? json_encode($function === "getenv" ? getenv("STATE_TEST") : $function()) : "", "|"; echo json_encode(error_get_last());`)
  const changes = write('state/changes.php', '<?php if (function_exists("mb_internal_encoding")) { mb_internal_encoding("ISO-8859-1"); mb_substitute_character("none"); } if (function_exists("mb_regex_set_options")) mb_regex_set_options("i"); if (function_exists("libxml_use_internal_errors")) libxml_use_internal_errors(true); umask(077); @file_get_contents("/missing"); mt_srand(1); mt_rand();')
  const environment = write('state/environment.php', '<?php putenv("STATE_TEST=changed");')
  const random = write('state/random.php', '<?= mt_rand() ?>')
  const before = await direct(reads)
  await direct(environment)
  await direct(changes)
  assert.notStrictEqual(await direct(random), '2141438069', 'the random numbers carried on from the seed that an earlier page set')
  await direct(changes)
  assert.strictEqual(await direct(reads), before)
})

test('A worker does not remember times from earlier renders', async () => {
  const asset = write('times/style.css', 'a {}')
  const template = write('times/page.php', '<?= filemtime(__DIR__ . "/style.css") ?> <?= $_SERVER["REQUEST_TIME_FLOAT"] ?>')
  fs.utimesSync(asset, 1000, 1000)
  const [, first] = (await direct(template)).split(' ')
  fs.utimesSync(asset, 2000, 2000)
  const [modified, second] = (await direct(template)).split(' ')
  assert.strictEqual(modified, '2000')
  assert.ok(Number(second) > Number(first), 'the second page was given the time of the first one')
})

test('A partial is found where php finds it, so trimming the model does not leave out what it reads', async () => {
  // this partial is both in the views folder and beside the template. php looks in the views folder first
  const views = path.join(templates, 'resolve')
  const template = path.join('resolve', 'pages', 'page.php')
  const first = await direct(template, { one: 1, two: 2 }, views)
  const second = await direct(template, { one: 1, two: 2 }, views)
  assert.ok(String(first).includes('<p>right 2</p>'), String(first))
  assert.ok(String(second).includes('<p>right 2</p>'), String(second))
})

test('Express views given as a list of folders render, through a worker and on their own', async () => {
  const views = [path.join(templates, 'resolve'), templates]
  assert.ok(String(await direct('basicTest.php', { hello: 'world' }, views)).includes('<p>world</p>'))
  const alone = php.runWithData(path.join(templates, 'basicTest.php'), { hello: 'world', settings: { views } })
  assert.ok(alone.includes('<p>world</p>'))
})

test('A template that ends the output buffer it is rendered into does not garble the reply', async () => {
  assert.ok(String(await direct('endsOutputBuffer.php')).includes('<p>still here</p>'))
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

test('A template that leaves an output buffer open still has that output sent', async () => {
  const viaWorker = await direct('leavesBufferOpen.php')
  assert.strictEqual(String(viaWorker), php.runWithData(path.join(templates, 'leavesBufferOpen.php'), {}))
})

test('A template that writes straight to STDOUT does not garble the reply', async () => {
  // trimmed because git may check the template out with windows line endings, which php then prints
  assert.strictEqual(String(await direct('writesToStdout.php')).trim(), '<p>ok</p>')
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

test('A template that prints something that looks like a reply from its worker is reported, and the next render still works', async t => {
  const template = write('forged.php', '<?php fwrite(STDOUT, "\\0php-runner forged\\n"); ?>page')
  const printed = t.mock.method(process.stderr, 'write', () => true)
  const err = await direct(template)
  printed.mock.restore()
  assert.match(String(err), /PHP worker process (was killed|exited)/)
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

// templates that depend on having a php process to themselves
const awkward = {
  'calls exit': 'page<?php exit; ?> after',
  'calls exit with text': 'page<?php exit("bye"); ?> after',
  'registers a shutdown function': 'page<?php register_shutdown_function(function () { echo " shutdown"; }); ?> end',
  'closes every output buffer': 'page<?php while (ob_get_level()) ob_end_clean(); ?> end',
  'asks how much is in the output buffer': 'page<?php if (ob_get_length()) ob_clean(); ?> end',
  'starts a program that reads its input': '<?php exec("php -r \\"echo strlen(stream_get_contents(STDIN));\\"", $output); echo implode($output); ?> end',
  'reads STDIN': '<?= json_encode(fgets(STDIN)) ?> end',
  'uses a session': '<?php session_save_path(__DIR__); session_id("test"); session_start(); $_SESSION["seen"] = "seen"; echo $_SESSION["seen"], session_status(); ?>',
  'leaves objects with destructors': '<?php require_once "says.php"; $first = new Says("first"); $second = new Says("second"); ?>page',
  'calls exit and leaves an object with a destructor': '<?php require_once "says.php"; $says = new Says("bye"); echo "page"; exit;',
  'leaves an object with a destructor that refers to itself': '<?php require_once "says.php"; $says = new Says("loop"); $says->self = $says; ?>page',
  'leaves an object whose destructor throws': '<?php require_once "throws.php"; $throws = new Throws; ?>page'
}
for (const [what, source] of Object.entries(awkward)) {
  test(`A template that ${what} gives the page it gives on its own, and leaves the next page alone`, async () => {
    write('awkward/says.php', '<?php class Says { public $self; public $what; function __construct($what) { $this->what = $what; } function __destruct() { echo " [$this->what]"; } }')
    write('awkward/throws.php', '<?php class Throws { function __destruct() { throw new Exception("from a destructor"); } }')
    const plain = write('awkward/plain.php', 'plain')
    const template = write(`awkward/${what}.php`, source)
    let alone
    try {
      alone = php.runWithData(template)
    } catch (err) {
      alone = err
    }
    for (let i = 0; i < 2; i++) {
      const page = await direct(template)
      if (alone instanceof Error) assert.match(String(page.message), /from a destructor/)
      else assert.strictEqual(page, alone)
      assert.strictEqual(await direct(plain), 'plain')
    }
  })
}

test('A model key that shares a name with one of the worker\'s own variables does not break it', async () => {
  for (const name of ['phpRunnerTemplate', 'phpRunnerError', 'phpRunnerState']) {
    assert.ok(String(await direct('basicTest.php', { [name]: 'mine', hello: 'world' })).includes('<p>world</p>'))
    assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
  }
})

test('A circular model renders through a worker', async () => {
  const model = { hello: 'world' }
  model.self = model
  assert.ok(String(await direct('basicTest.php', model)).includes('<p>world</p>'))
})

test('A model that cannot be written as JSON is reported, by a worker and without one', async () => {
  for (const enabled of [true, false]) {
    workers({ enabled })
    assert.match(String(await direct('basicTest.php', { hello: 1n })), /BigInt/)
    assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
  }
})

test('A model that is nested deeper than PHP can read is reported, by a worker and without one', async () => {
  let hello = 'world'
  for (let i = 0; i < 600; i++) hello = [hello]
  for (const enabled of [true, false]) {
    workers({ enabled })
    assert.match(String(await direct('basicTest.php', { hello })), /could not be decoded as JSON: Maximum stack depth exceeded/)
    assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
  }
})

test('Options that `configureWorkers` cannot use are ignored with a warning', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  workers({ size: NaN, memoryLimit: 512, trimModel: undefined, workers: 2 })
  const warnings = warn.mock.calls.map(call => call.arguments[0])
  assert.strictEqual(warnings.length, 3)
  assert.match(warnings[0], /'size' has to be a number, so NaN is ignored/)
  assert.match(warnings[1], /'memoryLimit' has to be a string, so 512 is ignored/)
  assert.match(warnings[2], /unknown option 'workers'.*enabled, size, validateTimestamps, trimModel, memoryLimit/)
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

test('PHP that cannot be started is reported, and the next render still works', async () => {
  const { PATH } = process.env
  process.env.PATH = scratch // a folder without php in it
  try {
    assert.throws(() => php.run('./test/lib/templates/selfContainedTest.php'), /ENOENT/)
    for (const enabled of [false, true]) {
      workers({ enabled })
      assert.match(String(await direct('basicTest.php', { hello: 'world' })), /ENOENT/)
    }
  } finally {
    process.env.PATH = PATH
  }
  assert.ok(String(await direct('basicTest.php', { hello: 'world' })).includes('<p>world</p>'))
})

test('A render is sent to a free worker rather than queued behind a slow one', async () => {
  workers({ size: 2 })
  let slowDone = false
  const slow = direct('slow.php').then(html => { slowDone = true; return html })
  await direct('basicTest.php', { hello: 'world' })
  const fast = await direct('basicTest.php', { hello: 'world' })
  assert.ok(String(fast).includes('<p>world</p>'))
  assert.strictEqual(slowDone, false, 'the render waited for the slow one to finish')
  assert.ok(String(await slow).includes('<p>slow</p>'))
})

test('Templates rendered in processes of their own follow the memory limit and the number of processes', async () => {
  workers({ enabled: false, size: 2, memoryLimit: '32M' })
  assert.match(String(await direct('runsAwayForever.php')), /Allowed memory size of 33554432 bytes/)
  const template = write('interval.php', '<?php $start = microtime(true); usleep(50000); echo $start, " ", microtime(true);')
  const intervals = await Promise.all(Array.from({ length: 8 }, async () => (await direct(template)).split(' ').map(Number)))
  const together = Math.max(...intervals.map(([start]) => intervals.filter(([from, to]) => from <= start && start < to).length))
  assert.ok(together <= 2, `${together} processes ran at the same time`)
})
