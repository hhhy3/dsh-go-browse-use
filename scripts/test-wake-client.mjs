import assert from 'node:assert/strict'
import net from 'node:net'
import { probeWakeChannel, requestWake, wakeChrome } from '../lib/wake-client.js'

const name = `chromix.wake.ci.${process.pid}.${Date.now()}`
const socketPath = '\0' + name
const server = net.createServer((socket) => {
  socket.setEncoding('utf8')
  let buffer = ''
  socket.on('data', (chunk) => {
    buffer += chunk
    if (!buffer.includes('\n')) return
    const command = buffer.trim()
    if (command === 'ping') socket.end('{"ok":true,"pong":true}\n')
    else if (command === 'wake' || command.startsWith('wake ')) socket.end('{"ok":true}\n')
    else socket.end('{"ok":false,"error":"unknown"}\n')
  })
})

await new Promise((resolve, reject) => {
  server.once('error', reject)
  server.listen(socketPath, resolve)
})

try {
  const ping = await requestWake('ping', { socketPath, timeoutMs: 1000 })
  assert.equal(ping.ok, true)
  assert.equal(ping.pong, true)
  assert.equal(await probeWakeChannel({ socketPath, timeoutMs: 1000 }), true)
  assert.equal(await wakeChrome({ socketPath, timeoutMs: 1000 }), true)
  assert.equal(await wakeChrome({ socketPath, timeoutMs: 1000, packageName: 'com.chrome.beta' }), true)
  assert.equal(await wakeChrome({ socketPath, timeoutMs: 1000, packageName: 'bad\nvalue' }), true)

  const missing = '\0chromix.wake.ci.missing.' + process.pid + '.' + Date.now()
  const absent = await requestWake('ping', { socketPath: missing, timeoutMs: 300 })
  assert.equal(absent.ok, false)
  assert.ok(typeof absent.error === 'string' && absent.error.length > 0)
  assert.equal(await probeWakeChannel({ socketPath: missing, timeoutMs: 300 }), false)
} finally {
  await new Promise((resolve) => server.close(resolve))
}

console.log('wake client CI passed')
