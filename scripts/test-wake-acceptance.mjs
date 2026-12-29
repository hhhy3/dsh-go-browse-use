import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, 'wake-acceptance.mjs')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-ci-'))
const TOKEN = 'ci-token-must-not-be-printed'
const TOKENS = path.join(WORK, 'tokens.json')
fs.writeFileSync(TOKENS, JSON.stringify({ [TOKEN]: { exp: Date.now() + 60000 } }))

const state = { online: false, polling: false, foreground: false }
let rpcSeen = false
let listener
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      version: 'test', online: state.online, polling: state.polling,
      foreground: state.foreground, extName: 'Fake', extVer: '1.0.0', served: 0,
    }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/rpc') {
    let text = ''
    for await (const chunk of req) text += chunk
    if (req.headers['x-bb-token'] !== TOKEN) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'bad-token' }))
      return
    }
    rpcSeen = true
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, data: { pong: true } }))
    return
  }
  res.writeHead(404)
  res.end()
})

function spawnAcceptance(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], {
      cwd: HERE,
      env: { ...process.env, DSH_HOME: WORK },
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  listener = server.address().port
  const socketName = `chromix.wake.ci.${process.pid}.${Date.now()}`
  const socketServer = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk
      if (!buf.includes('\n')) return
      if (buf.includes('wake')) {
        state.online = true
        state.polling = true
        socket.end('{"ok":true}\n')
      } else {
        socket.end('{"ok":false}\n')
      }
    })
  })
  await new Promise((resolve, reject) => {
    socketServer.once('error', reject)
    socketServer.listen('\0' + socketName, resolve)
  })

  const ok = await spawnAcceptance([
    '--port', String(listener), '--socket', socketName, '--tokens', TOKENS,
    '--timeout', '2000', '--cold', '--command', 'ping',
  ])
  assert.equal(ok.code, 0, `${ok.stdout}\n${ok.stderr}`)
  assert.match(ok.stdout, /结果：通过/)
  assert.match(ok.stdout, /命令 ping: ok/)
  assert.ok(!ok.stdout.includes(TOKEN) && !ok.stderr.includes(TOKEN), 'token leaked')
  assert.equal(rpcSeen, true)

  state.online = true
  state.polling = false
  const badCold = await spawnAcceptance([
    '--port', String(listener), '--socket', socketName, '--tokens', TOKENS,
    '--timeout', '1000', '--cold', '--command', '',
  ])
  assert.notEqual(badCold.code, 0)
  assert.match(badCold.stderr, /仍在线/)

  await new Promise((resolve) => socketServer.close(resolve))
  console.log('wake acceptance CI passed')
} finally {
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(WORK, { recursive: true, force: true })
}
