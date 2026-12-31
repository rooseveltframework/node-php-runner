const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFile, spawn } = require('node:child_process')
const { inspect } = require('node:util')
const { LOADER, failure, stringify } = require('./loader')

const WORKER = path.join(__dirname, 'worker.php')
const MARK = '\0php-runner ' // starts every reply from a worker, to tell it apart from anything else php prints

const settings = {
  enabled: true,
  size: Math.min(4, Math.max(1, os.cpus().length)), // each worker uses about 24 MB, and more than four rarely help
  validateTimestamps: true,
  trimModel: true,
  memoryLimit: '256M'
}

const workers = new Set()

// what workers found out about each template, kept here so that all of them can use it. see PhpRunnerAnalysis in worker.php
const analyses = new Map()

// the file that each function, class and constant in the workers comes from, or null for one that must not be there
const origins = new Map()

// how many renders are running in a php process of their own, and the ones waiting to
let alone = 0
const waiting = []

// a template can pull in different files for each views folder it is rendered with
function analysisKey ({ template, viewsPath }) {
  return `${viewsPath}\n${template}`
}

// changes whenever one of the files does
function stamp (files) {
  return Object.keys(files).map(file => {
    try {
      const { mtimeMs, size } = fs.statSync(file)
      return `${mtimeMs}:${size}`
    } catch {
      return 'gone'
    }
  }).join()
}

// renders a template and gives the callback the page
function render (request, callback) {
  try {
    let analysis = analyses.get(analysisKey(request))
    if (analysis && settings.validateTimestamps && stamp(analysis.files) !== analysis.stamp) {
      if (Object.values(analysis.files).some(modes => modes[1])) shutdown() // running workers would skip the new version of a file that php only loads once
      analysis = undefined
    }

    // render in a php process of its own
    if (!settings.enabled || analysis?.isolate) {
      if (alone >= settings.size) return waiting.push({ request, callback })
      const payload = stringify(request)
      const child = execFile('php', ['-d', `memory_limit=${settings.memoryLimit}`, LOADER], { maxBuffer: Infinity }, (err, stdout, stderr) => {
        alone--
        while (waiting.length && alone < settings.size) {
          const next = waiting.shift()
          render(next.request, next.callback)
        }
        if (typeof err?.code === 'string') return callback(err) // php could not be started
        if (err) return callback(failure({ template: request.template, code: err.code, signal: err.signal, stdout, stderr }))
        if (stderr) process.stderr.write(stderr) // warnings and notices
        callback(null, stdout)
      })
      alone++
      child.stdin?.on('error', () => {}) // php can end before it has read everything
      child.stdin?.end(payload)
      return
    }

    // a template is analyzed before it is first rendered, which does not take its model. after that only the parts of the model it reads are sent
    let model
    if (analysis) {
      model = settings.trimModel && !analysis.readsAnything
        ? Object.fromEntries(Object.keys(request.model).filter(key => Object.hasOwn(analysis.names, key)).map(key => [key, request.model[key]]))
        : request.model
    }
    const payload = stringify({ ...request, model, analyze: !analysis, readsAnything: analysis?.readsAnything })

    while (workers.size < settings.size) {
      const child = spawn('php', [
        '-d', 'opcache.enable_cli=1', // off by default on the command line
        '-d', `opcache.validate_timestamps=${Number(settings.validateTimestamps)}`,
        '-d', 'opcache.revalidate_freq=0', // look for edits on every render
        '-d', `memory_limit=${settings.memoryLimit}`,
        WORKER
      ], { stdio: ['pipe', 'pipe', 'inherit'] })

      // replies come in the order the requests were sent, so the first pending request is the one being answered
      const worker = { child, pending: [] }
      workers.add(worker)

      // what has arrived but not been read, and how much more it takes to complete the reply it starts with
      let unread = []
      let missing = 0

      // a child that could not be started for want of file descriptors has no pipes
      child.stdout?.on('data', chunk => {
        unread.push(chunk)
        missing -= chunk.length
        while (unread.length && missing <= 0) {
          let buffer = unread.length > 1 ? Buffer.concat(unread) : unread[0]

          // pass on anything that is not part of a reply, except for an ending that could be the start of one
          const start = buffer.indexOf(MARK)
          const stray = start === -1 ? Math.max(0, buffer.length - MARK.length + 1) : start
          if (stray) process.stderr.write(buffer.subarray(0, stray))
          buffer = buffer.subarray(stray)
          unread = [buffer]

          // a reply is a line of json followed by the page
          const end = buffer.indexOf('\n')
          if (start === -1 || end === -1) return
          let reply
          try {
            reply = JSON.parse(buffer.subarray(MARK.length, end))
          } catch {
            return child.kill() // the template printed something that looks like a reply
          }
          missing = end + 1 + reply.length - buffer.length
          if (missing > 0) return
          const page = buffer.toString('utf8', end + 1, end + 1 + reply.length)
          unread = missing < 0 ? [buffer.subarray(missing)] : []

          const answered = worker.pending.shift()
          const { status, analysis } = reply
          let clash = false
          if (analysis) {
            // a worker can only hold one version of a function, class or constant, so a template that needs another one is given a process of its own
            const needed = Object.entries(analysis.origins)
            clash = needed.some(([name, file]) => origins.has(name) && origins.get(name) !== file)
            if (clash) analysis.isolate = true
            if (clash && status !== 'analyzed') shutdown() // this worker has loaded the other version
            if (!analysis.isolate) for (const [name, file] of needed) origins.set(name, file)
            analyses.set(analysisKey(answered.request), { ...analysis, stamp: stamp(analysis.files) })
          }

          // the worker is ending, so the renders it has not started go to other workers
          if (reply.retire) {
            workers.delete(worker)
            for (const next of worker.pending.splice(0)) render(next.request, next.callback)
          }

          if (status === 'analyzed' || clash) render(answered.request, answered.callback)
          else if (status === 'ok') answered.callback(null, page)
          else if (status === 'err') answered.callback(new Error(page))
          else worker.pending.push({ ...answered, page }) // the template called exit, so wait for the exit code

          // node only stays running for workers that are rendering
          if (!worker.pending.length) {
            child.unref()
            child.stdout.unref()
          }
        }
      })

      // a worker can die while it is being written to. what it was rendering is dealt with once it closes
      child.stdin?.on('error', () => {})

      child.on('close', (code, signal) => {
        workers.delete(worker)
        if (missing <= 0) process.stderr.write(Buffer.concat(unread))
        const [current, ...queued] = worker.pending.splice(0)
        if (code === 0 && current?.page !== undefined) current.callback(null, current.page)
        else current?.callback(failure({ name: 'PHP worker process', template: current.request.template, code, signal }))
        for (const next of queued) render(next.request, next.callback)
      })

      // php could not be started
      child.on('error', err => {
        workers.delete(worker)
        for (const failed of worker.pending.splice(0)) failed.callback(err)
      })

      child.unref()
      child.stdin?.unref()
      child.stdout?.unref()
    }

    // use the worker with the least to do
    const worker = [...workers].reduce((least, candidate) => candidate.pending.length < least.pending.length ? candidate : least)
    worker.pending.push({ request, callback })
    worker.child.ref()
    worker.child.stdout?.ref()
    worker.child.stdin?.write(`${Buffer.byteLength(payload)}\n${payload}`)
  } catch (err) {
    callback(err)
  }
}

// stops every worker once it has finished what it was sent
function shutdown () {
  for (const { child } of workers) child.stdin?.end()
  workers.clear()

  // what is known about templates goes too, so that the next workers start from their current versions
  analyses.clear()
  origins.clear()
}

function configure (options = {}) {
  for (const [name, value] of Object.entries(options)) {
    if (value === undefined) continue
    const type = typeof settings[name]
    if (!Object.hasOwn(settings, name)) console.warn(`php: unknown option '${name}' given to configureWorkers; valid options are: ${Object.keys(settings).join(', ')}.`)
    else if (name === 'size' ? !Number.isFinite(value) : typeof value !== typeof settings[name]) console.warn(`php: the configureWorkers option '${name}' has to be a ${type}, so ${inspect(value)} is ignored.`)
    else settings[name] = name === 'size' ? Math.max(1, Math.floor(value)) : value
  }

  // workers that are already running were started with the old settings
  shutdown()
}

module.exports = { render, shutdown, configure }
