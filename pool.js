const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const loader = require('./loader')

const WORKER = path.join(__dirname, 'worker.php')

// every reply from a worker starts with this, so anything else php prints, such as a startup warning or a template writing straight to STDOUT, can be told apart from a reply rather than being read as one
const MARK = Buffer.from('\0php-runner ')
const STATUSES = new Set(['ok', 'err', 'isolate'])

const settings = {
  enabled: true,

  // one worker is enough while every page is about the same size, and is not enough as soon as one of them is not: a heavy page holds its worker for as long as it takes, and every page behind it waits. four is where the throughput of a mixed workload stops improving much, and each one is a php process worth about 24 MB, so this does not go higher on its own
  size: Math.min(4, Math.max(1, os.cpus().length)),

  // php checks whether a template has changed on disk before reusing its compiled form. leaving that on is what makes an edit to a template show up on the next render, and turning it off is faster but means a restart is needed before an edit is picked up
  validateTimestamps: true,

  // whether to send a template only the parts of the model it reads. the model has to reach php as JSON, so this is the difference between paying for the model a page uses and paying for the whole of whatever the app happened to pass
  trimModel: true,

  // php's command line runtime has no memory limit of its own, so a template that runs away — one that includes itself, say — would take the machine down with it rather than failing the render it belongs to. with a limit, php stops that render, the worker dies, and node reports it and starts another. set it to '-1' to go back to no limit
  memoryLimit: '256M'
}

// what a worker found out about each template, along with the files that answer came from and what they looked like at the time
//
// settings is set for a template that may change php's settings, which a worker has to check for and put back after it renders. reads is the list of names the template can read, or null when it can reach a name that cannot be known ahead of time. isolate is set for a template that has to be rendered in a php process of its own, because it would leave something behind in a worker that the next render would trip over. complete is unset for a template that pulls in partials whose names are worked out at render time, which the worker then checks after each render instead of before
//
// this is kept here rather than in a worker because there is more than one worker: an answer left with whichever one happened to work it out is an answer the next request probably will not reach
const analyses = new Map()

// what the files behind an analysis look like now, so an edit can be noticed before a template is sent less than it needs. an edit changes what a template reads, and the old answer would leave the new part out
function stamp (files) {
  let out = ''
  for (const file of files) {
    try {
      const info = fs.statSync(file)
      out += file + ':' + info.mtimeMs + ':' + info.size + '\n'
    } catch (e) {
      out += file + ':gone\n'
    }
  }
  return out
}

// what is known about a template, or undefined when nothing is or what was known is no longer trustworthy
function known (template) {
  const entry = analyses.get(template)
  if (!entry) return undefined
  // php stops looking at the files when it is told templates will not change, and so does this
  if (settings.validateTimestamps && stamp(entry.files) !== entry.stamp) {
    analyses.delete(template)
    return undefined
  }
  return entry
}

function remember (template, meta) {
  if (Array.isArray(meta.files)) {
    analyses.set(template, {
      reads: Array.isArray(meta.reads) ? meta.reads : null,
      complete: !!meta.complete,
      isolate: !!meta.isolate,
      settings: meta.settings !== false,
      files: meta.files,
      stamp: stamp(meta.files)
    })
  } else if (meta.isolate) {
    // found out after the fact, by a render that pulled in something it could not have been checked for beforehand
    const entry = analyses.get(template)
    if (entry) entry.isolate = true
    else analyses.set(template, { reads: null, complete: false, isolate: true, files: [template], stamp: stamp([template]) })
  }
}

let pool = []
let next = 0

// one php process, and everything needed to talk to it
//
// requests are answered in the order they were sent, so the pending list is a queue rather than a map: there is no request id to match on and none is needed. the first entry is the one being rendered, and the rest have been written to the worker but not yet read by it
function createWorker () {
  const args = [
    // the cli runtime ships with its opcode cache switched off, so a process that did not ask for it would recompile every template on every render and throw away most of the reason to stay alive
    '-d', 'opcache.enable_cli=1',
    '-d', `opcache.validate_timestamps=${settings.validateTimestamps ? 1 : 0}`,

    // php only rechecks a template's timestamp every couple of seconds by default, so without this an edit could take that long to show up rather than appearing on the next render
    '-d', 'opcache.revalidate_freq=0',
    '-d', `memory_limit=${settings.memoryLimit}`,
    WORKER
  ]

  const worker = {
    child: spawn('php', args, { stdio: ['pipe', 'pipe', 'inherit'] }),
    pending: [],
    // what has arrived and not yet been read, kept as the chunks it arrived in so that a large reply is joined up once rather than once per chunk
    chunks: [],
    buffered: 0,
    header: null,
    gone: false,
    failure: null
  }

  worker.child.stdout.on('data', chunk => {
    worker.chunks.push(chunk)
    worker.buffered += chunk.length
    read(worker)
  })

  // a worker that has died cannot take what is still being written to it, and node reports that as an error on the pipe. an error nobody listens for takes the whole app down, so it is listened for here and left to the close handler, which knows what to do with whatever was waiting
  worker.child.stdin.on('error', () => {})

  // a template can still bring php down in ways it cannot catch, and the process can be killed from outside, so whatever was in flight has to be told rather than left waiting forever. close rather than exit, because exit can arrive before the last of what the process wrote has been read
  worker.child.on('close', (code, signal) => {
    remove(worker)
    const [current, ...queued] = worker.pending.splice(0)
    if (current) {
      const reason = signal ? `was killed by ${signal}` : `exited with code ${code}`
      current.reject(worker.failure || new Error(`PHP worker process ${reason} while rendering "${current.template}"`))
    }
    // these never started, so they can go to a worker that is still alive rather than failing along with this one
    for (const request of queued) dispatch(request)
  })

  worker.child.on('error', error => {
    remove(worker)
    for (const request of worker.pending.splice(0)) request.reject(error)
  })

  // an idle worker should not be a reason for node to stay running
  worker.child.unref()
  worker.child.stdin.unref()
  worker.child.stdout.unref()

  return worker
}

// everything that has arrived so far, as one buffer
function collect (worker) {
  if (worker.chunks.length > 1) worker.chunks = [Buffer.concat(worker.chunks)]
  return worker.chunks[0] || Buffer.alloc(0)
}

function consume (worker, length) {
  const rest = collect(worker).subarray(length)
  worker.chunks = rest.length ? [rest] : []
  worker.buffered = rest.length
}

// pulls whole replies out of whatever has arrived so far
function read (worker) {
  while (!worker.gone) {
    if (worker.header === null) {
      const buffer = collect(worker)
      const start = buffer.indexOf(MARK)

      // anything before a reply was not one, so it is passed along as the diagnostic it most likely is. the tail is kept back in case it is the start of a mark that has not finished arriving
      const stray = start === -1 ? Math.max(0, buffer.length - MARK.length + 1) : start
      if (stray) {
        process.stderr.write(buffer.subarray(0, stray))
        consume(worker, stray)
      }
      if (start === -1) return

      const current = collect(worker)
      const newline = current.indexOf(10, MARK.length)
      if (newline === -1) return
      const [status, body, meta] = current.subarray(MARK.length, newline).toString().split(' ')
      if (!STATUSES.has(status) || !/^\d+$/.test(body) || !/^\d+$/.test(meta)) return fail(worker, 'sent a reply that could not be read')
      worker.header = { status, body: Number(body), meta: Number(meta) }
      consume(worker, newline + 1)
    }

    const { status, body: bodyLength, meta: metaLength } = worker.header
    if (worker.buffered < bodyLength + metaLength) return
    const buffer = collect(worker)
    const body = buffer.subarray(0, bodyLength).toString()
    let meta
    try {
      meta = JSON.parse(buffer.subarray(bodyLength, bodyLength + metaLength).toString() || '{}') || {}
    } catch (e) {
      return fail(worker, 'sent a reply that could not be read')
    }
    consume(worker, bodyLength + metaLength)
    worker.header = null

    const request = worker.pending.shift()
    if (!worker.pending.length) idle(worker)
    if (request) settle(worker, request, status, body, meta)
  }
}

// a worker that has stopped making sense is stopped, and the close handler deals with what it was doing
function fail (worker, why) {
  const current = worker.pending[0]
  worker.failure = new Error(`PHP worker process ${why}${current ? ` while rendering "${current.template}"` : ''}`)
  remove(worker)
  worker.child.kill()
}

// hands one reply back to whoever asked for it
function settle (worker, request, status, body, meta) {
  remember(request.template, meta)
  if (status === 'isolate') renderAlone(request)
  else if (status === 'ok') request.resolve(body)
  else request.reject(new Error(body))

  // the worker has been left holding something a later render would trip over, or is about to exit. what was queued behind this request goes elsewhere
  if (meta.retire) {
    remove(worker)
    const queued = worker.pending.splice(0)
    worker.child.kill()
    for (const queuedRequest of queued) dispatch(queuedRequest)
  }
}

function remove (worker) {
  worker.gone = true
  pool = pool.filter(entry => entry !== worker)
}

// only the parts of a model a template was found to read
function trim (model, keys) {
  const trimmed = {}
  for (const key of keys) {
    if (key in model) trimmed[key] = model[key]
  }
  return trimmed
}

// node should wait for a render that is still running, and should not wait for one that is not
function busy (worker) {
  worker.child.ref()
  worker.child.stdout.ref()
}

function idle (worker) {
  worker.child.unref()
  worker.child.stdout.unref()
}

function ensurePool () {
  while (pool.length < settings.size) pool.push(createWorker())
  return pool
}

// the worker with the least waiting on it. taking turns regardless would queue a render behind a slow one while another worker sat idle. the starting point moves round so that workers which are equally free share the load
function pick () {
  const workers = ensurePool()
  let best = null
  for (let i = 0; i < workers.length; i++) {
    const worker = workers[(next + i) % workers.length]
    if (!best || worker.pending.length < best.pending.length) best = worker
  }
  next = (next + 1) % workers.length
  return best
}

// a template that cannot be rendered by a worker is rendered in a php process started for it, as every template was before workers existed
function renderAlone (request) {
  loader
    .runAsync([loader.LOADER], loader.request(request.model, { template: request.template }, request.registerGlobalModel, request.viewsPath))
    .then(request.resolve, request.reject)
}

// sends one render to wherever it should go
//
// the first render of a template sends the whole model and asks the worker about the template. after that only the parts it reads are sent, which is most of what makes this faster than the first render: the model has to be written as JSON here and read back as JSON there, and neither cost has anything to do with how much of it the page actually uses
function dispatch (request) {
  const entry = known(request.template)
  if (entry && entry.isolate) return renderAlone(request)

  let payload
  try {
    payload = loader.stringify({
      template: request.template,
      model: settings.trimModel && entry && Array.isArray(entry.reads) ? trim(request.model, entry.reads) : request.model,
      viewsPath: request.viewsPath,
      registerGlobalModel: request.registerGlobalModel,
      analyze: entry === undefined,
      // a template with partials that could not be followed ahead of time is checked after each render instead
      watch: !!entry && !entry.complete,
      // whether the template may change php's settings, which the worker then has to put back
      settings: !entry || entry.settings
    })
  } catch (err) {
    return request.reject(err)
  }

  const worker = pick()
  worker.pending.push(request)
  busy(worker)
  worker.child.stdin.write(Buffer.byteLength(payload) + '\n' + payload)
}

function render (template, model, viewsPath, registerGlobalModel) {
  return new Promise((resolve, reject) => dispatch({ template, model, viewsPath, registerGlobalModel, resolve, reject }))
}

// stops every worker, which an app only needs to do if it wants php gone before it exits. a worker finishes what it was already sent before it stops
function shutdown () {
  for (const worker of pool.splice(0)) worker.child.stdin.end()
  // what a worker learned about a template went with it
  analyses.clear()
}

function configure (options = {}) {
  if (typeof options.enabled === 'boolean') settings.enabled = options.enabled
  if (Number.isFinite(options.size)) settings.size = Math.max(1, Math.floor(options.size))
  if (typeof options.validateTimestamps === 'boolean') settings.validateTimestamps = options.validateTimestamps
  if (typeof options.trimModel === 'boolean') settings.trimModel = options.trimModel
  if (typeof options.memoryLimit === 'string') settings.memoryLimit = options.memoryLimit

  // anything already running was started under the old settings
  shutdown()
}

module.exports = { render, shutdown, configure, settings }
