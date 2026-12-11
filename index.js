const pool = require('./pool')
const loader = require('./loader')
const settings = {}
// whether a model's keys become variables the template can read. stored as what it is rather than as its opposite, so that reading it does not need untangling
settings.registerGlobalModel = true

// the script is handed to php as it was given, so a relative path means the same thing here that it means to every other method: relative to the working directory. -f stops a name that starts with a dash being read as one of php's own options
function run (script) {
  return loader.runSync(['-f', script])
}

function runCode (code) {
  // php reads the script from stdin when it is given no file argument
  return loader.runSync([], code)
}

function runWithData (template, model) {
  return runLoader(model, { template })
}

function runCodeWithData (code, model) {
  return runLoader(model, { source: code })
}

function runLoader (model, what) {
  model = model || {}
  return loader.runSync([loader.LOADER], loader.request(model, what, registerGlobalModel(model), model?.settings?.views))
}

// express hands a view engine a callback rather than expecting a return value, so a render can be answered by a php process that is already running instead of by one started for the occasion
//
// that is worth a great deal: starting php costs several milliseconds and rendering a template costs a fraction of one, so most of what a render used to cost was not the render. the workers also keep php's opcode cache warm, so a template is compiled once rather than once per render
function __express (template, model, callback) {
  if (!model) model = {}
  const views = model?.settings?.views
  const register = registerGlobalModel(model)
  let rendering
  try {
    rendering = pool.settings.enabled
      ? pool.render(template, model, loader.viewsPath(views), register)
      : loader.runAsync([loader.LOADER], loader.request(model, { template }, register, views))
  } catch (err) {
    rendering = Promise.reject(err)
  }
  // the callback is called outside the promise, so that an error thrown by the callback itself surfaces as one rather than being caught here and handed back to the same callback a second time
  rendering.then(
    markup => process.nextTick(callback, null, markup),
    err => process.nextTick(callback, err)
  )
}

// whether the model's keys should become variables the template can read, which the model may decide for itself and otherwise follows the module wide setting
function registerGlobalModel (model) {
  if (typeof model._REGISTER_GLOBAL_MODEL !== 'undefined') return !!model._REGISTER_GLOBAL_MODEL
  return settings.registerGlobalModel
}

function disableRegisterGlobalModel () {
  settings.registerGlobalModel = false
}

function enableRegisterGlobalModel () {
  settings.registerGlobalModel = true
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
