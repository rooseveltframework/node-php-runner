const path = require('path')
const { spawn, spawnSync } = require('child_process')

// the php script that renders one template and exits, used by the synchronous methods, by express when the worker pool is switched off, and for a template that cannot be rendered by a worker
const LOADER = path.join(__dirname, 'loader.php')

function failure (code, signal, stderr) {
  const how = signal ? `was killed by ${signal}` : `exited with code ${code}`
  stderr = stderr.toString().trim()
  return new Error(`PHP process ${how}${stderr ? `\n${stderr}` : ''}`)
}

function runSync (args, input) {
  // spawnSync gives up on a process that prints more than 1 MB unless told otherwise, and a page is entitled to be bigger than that
  const result = spawnSync('php', args, { input, maxBuffer: Infinity })

  // php could not be started at all, e.g. it is not installed or not in the PATH
  if (result.error) throw result.error

  // on failure fold php's diagnostics into the error rather than letting them leak to stderr
  if (result.status !== 0) throw failure(result.status, result.signal, result.stderr)

  // on success php may still have emitted warnings or notices, so pass those along
  if (result.stderr.length) process.stderr.write(result.stderr)

  return result.stdout.toString()
}

// the same, without holding up everything else node is doing while php runs
function runAsync (args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('php', args)
    const stdout = []
    const stderr = []
    child.stdout.on('data', chunk => stdout.push(chunk))
    child.stderr.on('data', chunk => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (code, signal) => {
      const errors = Buffer.concat(stderr)
      if (code !== 0) return reject(failure(code, signal, errors))
      if (errors.length) process.stderr.write(errors)
      resolve(Buffer.concat(stdout).toString())
    })
    // php can stop reading before it has been sent everything, and an error nobody listens for would take node down with it. the close handler reports what went wrong
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

// express accepts a list of folders to find views in, and php wants them as one string
function viewsPath (views) {
  if (Array.isArray(views)) return views.join(path.delimiter)
  return views || './'
}

// a request for loader.php: one template and one model, with the model wrapped rather than added to
//
// what the loader needs to know used to be written into the model itself, which meant a caller got their own object back with three of this module's keys added to it, and meant a model with a key of its own called `model` took the loader down with it. it now travels beside the model instead
function request (model, what, registerGlobalModel, views) {
  return stringify({ ...what, registerGlobalModel, viewsPath: viewsPath(views), model })
}

// writes a value as json, replacing anything that contains itself
//
// the replacer that does that is called once for every value in the model, which costs more than a typical render does, so it is only brought in for a model that turns out to need it. JSON.stringify refuses a circular value outright rather than writing part of it, so trying without it first loses nothing
function stringify (value) {
  try {
    return JSON.stringify(value)
  } catch (err) {
    if (!(err instanceof TypeError) || !/circular/i.test(err.message)) throw err
    return JSON.stringify(value, circular())
  }
}

// json cannot describe a value that contains itself, so one that does is replaced rather than followed
//
// what makes a value circular is that it is already on the path from the root down to where it is being written, which is not the same as it having been written somewhere before. a model is perfectly entitled to hold the same object in two places, and both of those should be written out in full: a featured product that also appears in a list of products is one object, not a loop
//
// this used to remember every object it had ever written and replace any repeat, so the second place a shared object appeared received the replacement string instead of the object. keeping only the ancestors also means the check is against the depth of the model rather than its size
function circular () {
  const ancestors = []
  return function (key, val) {
    if (!val || typeof val !== 'object') {
      return val
    }
    // `this` is the object val is being written into, so anything still on the stack below it belongs to a branch that has already been finished and is no longer an ancestor of val
    while (ancestors.length && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop()
    }
    if (ancestors.includes(val)) {
      return '[Circular]'
    }
    ancestors.push(val)
    return val
  }
}

module.exports = { LOADER, runSync, runAsync, request, viewsPath, stringify }
