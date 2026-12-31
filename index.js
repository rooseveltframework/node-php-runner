const path = require('node:path')
const pool = require('./pool')
const { LOADER, runSync, stringify } = require('./loader')

// whether a model's keys become variables the template can read, unless the model sets _REGISTER_GLOBAL_MODEL
let registerGlobalModel = true

function run (script) {
  return runSync(['-f', script]) // -f stops a name that starts with a dash from being read as an option
}

function runCode (code) {
  return runSync([], code) // php reads the script from stdin when it is not given a file
}

function runWithData (template, model) {
  return runSync([LOADER], stringify(request({ template }, model)))
}

function runCodeWithData (code, model) {
  return runSync([LOADER], stringify(request({ source: code }, model)))
}

function __express (template, model, callback) {
  // the callback runs on a later tick, so that an error it throws is not caught here
  pool.render(request({ template }, model), (err, markup) => process.nextTick(callback, err, markup))
}

// what loader.php and worker.php need to know to render something
function request (what, model) {
  model ||= {}
  const views = model.settings?.views // express puts its views folder here, or a list of them
  return {
    ...what,
    model,
    viewsPath: Array.isArray(views) ? views.join(path.delimiter) : views || './',
    registerGlobalModel: model._REGISTER_GLOBAL_MODEL === undefined ? registerGlobalModel : !!model._REGISTER_GLOBAL_MODEL
  }
}

function disableRegisterGlobalModel () {
  registerGlobalModel = false
}

function enableRegisterGlobalModel () {
  registerGlobalModel = true
}

module.exports.run = run
module.exports.runCode = runCode
module.exports.runWithData = runWithData
module.exports.runCodeWithData = runCodeWithData
module.exports.__express = __express
module.exports.disableRegisterGlobalModel = disableRegisterGlobalModel
module.exports.enableRegisterGlobalModel = enableRegisterGlobalModel
module.exports.configureWorkers = pool.configure
module.exports.stopWorkers = pool.shutdown
