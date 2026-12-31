const path = require('node:path')
const { spawnSync } = require('node:child_process')

// the php script that renders one template and exits
const LOADER = path.join(__dirname, 'loader.php')

// the error for a php process that failed
function failure ({ name = 'PHP process', template, code, signal, stdout = '', stderr = '' }) {
  // depending on its settings, php prints errors to stderr, or to stdout after the script's own output
  const detail = stderr.trim() || /(?:Fatal|Parse) error: [^]*/.exec(stdout)?.[0].trim()
  const how = signal ? `was killed by ${signal}` : `exited with code ${code}`
  return new Error(`${name} ${how}${template ? ` while rendering "${template}"` : ''}${detail ? `\n${detail}` : ''}`)
}

function runSync (args, input) {
  const { error, status, signal, stdout, stderr } = spawnSync('php', args, { input, encoding: 'utf8', maxBuffer: Infinity })
  if (error) throw error // php could not be started
  if (status !== 0) throw failure({ code: status, signal, stdout, stderr })
  if (stderr) process.stderr.write(stderr) // warnings and notices
  return stdout
}

// writes a value as json that php can read
function stringify (value) {
  let json
  try {
    json = JSON.stringify(value)
  } catch (err) {
    if (!/circular/i.test(err.message)) throw err

    // replace anything that contains itself. an object that is only in more than one place is written out in each of them
    const ancestors = []
    json = JSON.stringify(value, function (key, val) {
      if (!val || typeof val !== 'object') return val
      while (ancestors.length && ancestors.at(-1) !== this) ancestors.pop() // `this` is the object that val is in
      if (ancestors.includes(val)) return '[Circular]'
      ancestors.push(val)
      return val
    })
  }

  // php rejects half of a surrogate pair, which is what text cut in the middle of an emoji ends with, so it is replaced by the character for unknown text. escaped backslashes are matched too, so that text which only looks like one is left alone
  return json.includes('\\ud') ? json.replace(/\\(?:\\|ud[89a-f]..)/g, match => match === '\\\\' ? match : '\\ufffd') : json
}

module.exports = { LOADER, failure, runSync, stringify }
