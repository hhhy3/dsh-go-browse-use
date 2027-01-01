/* End-to-end simulation of the expired-token recovery flow without a phone:
 * a real bridge (token store + /rotate) and a fake Chromix RPC server on an
 * ephemeral port. It covers both ways the plugin can see an expired token:
 * the store already marks it expired, and the store still looks valid but
 * Chromix answers 403 auth=token-expired. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { createRpcProvider, findChromixToken } from '../lib/rpc-provider.js'
import { isExpiredTokenError, waitForRenewedToken } from '../lib/token-renewal.js'

const require = createRequire(import.meta.url)
const core = require('../bridge/bridge.cjs')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-expired-flow-ci-'))
const tokensFile = path.join(WORK, 'tokens.json')
const identity = { name: 'Chromix', ver: '1.16.0', appVer: '0.4.126', pkg: 'com.chrome.beta' }

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port
      probe.close(() => resolve(port))
    })
  })
}

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* keep null */ }
        resolve({ status: res.statusCode, json })
      })
    })
    req.on('error', reject)
    if (payload) req.end(payload); else req.end()
  })
}

let bridge = null
let rpcServer = null
try {
  const bridgePort = await freePort()
  bridge = await core.startBridge({ port: bridgePort, dataDir: WORK, unref: true, log: () => {} })

  /* A first pairing with identity metadata, as Chromix does over B1. */
  bridge.openAutoPairWindow(5000)
  const paired = await request(bridgePort, 'POST', '/pair', {
    body: { ...identity, sid: 'chromix-flow', auto: true, code: '' },
    headers: { origin: 'chrome-extension://chromix-flow' },
  })
  assert.equal(paired.status, 200)
  const t0 = paired.json.token
  assert.ok(t0)

  /* Fake Chromix RPC server. It owns the authoritative token state: when it
   * is "woken" after expiry it calls the real bridge /rotate with the old
   * token, exactly like Chromix's control loop does on foreground/resume. */
  let serverToken = t0
  let expired = false
  let executes = 0
  const rpcPort = await freePort()
  rpcServer = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const send = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      const token = req.headers['x-bb-token']
      if (req.url === '/health') {
        if (token !== serverToken) return send(200, { authorized: false, auth: 'bad-token', ...identity })
        if (expired) return send(200, { authorized: false, auth: 'token-expired', ...identity })
        return send(200, { authorized: true, foreground: true, served: 0, version: identity.ver, appVersion: identity.appVer, pkg: identity.pkg })
      }
      if (req.url === '/cancel') return send(200, { ok: true })
      if (req.url === '/rpc') {
        if (token !== serverToken) return send(403, { ok: false, code: 'AUTH', error: 'bad-token', auth: 'bad-token' })
        if (expired) return send(403, { ok: false, code: 'AUTH', error: 'token-expired', auth: 'token-expired' })
        executes++
        const body = JSON.parse(raw)
        return send(200, { ok: true, id: body.id, data: { url: 'https://example.test/', title: 'ok', token: token === serverToken ? 'fresh' : 'old' } })
      }
      send(404, { ok: false, error: 'not found' })
    })
  })
  await new Promise((resolve) => rpcServer.listen(rpcPort, '127.0.0.1', resolve))

  async function simulateWakeAndRotate() {
    if (!expired) return true
    const r = await request(bridgePort, 'POST', '/rotate', {
      body: identity, headers: { 'x-bb-token': serverToken },
    })
    assert.equal(r.status, 200, 'fake Chromix must be able to rotate its expired token')
    serverToken = r.json.token
    expired = false
    return true
  }

  const provider = createRpcProvider({ tokensFile, sanitize: (_cmd, d) => d, portFor: () => rpcPort })

  /* --- Case A: tokens.json itself is past expiry (phone was idle for 24h). */
  expired = true
  bridge.__expireToken(t0, Date.now() - 60_000)
  const off = await provider.rpc('page.info', {}, 1000)
  assert.equal(off.ok, false)
  assert.equal(off.code, 'AUTH')
  assert.equal(off.needsRenewal, true)
  assert.equal(off.failedToken, t0)
  assert.equal(isExpiredTokenError(off), true)
  assert.equal(executes, 0, 'expired token must not reach the command executor')

  let renewed = await waitForRenewedToken({
    oldToken: off.failedToken,
    readToken: () => findChromixToken(tokensFile),
    wake: simulateWakeAndRotate,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    timeoutMs: 3000, intervalMs: 100,
  })
  assert.equal(renewed.ok, true)
  assert.notEqual(renewed.token, t0)
  const fresh = await provider.rpc('page.info', {}, 1000)
  assert.equal(fresh.ok, true)
  assert.equal(fresh.data.token, 'fresh')
  assert.equal(executes, 1)

  /* --- Case B: file still looks valid, Chromix itself says token-expired
   * (clock/rotation race). The failed command is not executed; after wake +
   * rotate the retry runs exactly once. */
  expired = true
  const stale = await provider.rpc('page.info', {}, 1000)
  assert.equal(stale.ok, false)
  assert.equal(stale.needsRenewal, true)
  assert.equal(stale.failedToken, renewed.token)
  assert.equal(executes, 1, 'token-expired rejection happens before execution')

  renewed = await waitForRenewedToken({
    oldToken: stale.failedToken,
    readToken: () => findChromixToken(tokensFile),
    wake: simulateWakeAndRotate,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    timeoutMs: 3000, intervalMs: 100,
  })
  assert.equal(renewed.ok, true)
  const retried = await provider.rpc('page.info', {}, 1000)
  assert.equal(retried.ok, true)
  assert.equal(executes, 2)

  /* --- The renewed token is stored with app/protocol metadata preserved. */
  const latest = findChromixToken(tokensFile)
  assert.equal(latest.token, renewed.token)
  assert.equal(latest.pkg, 'com.chrome.beta')
  assert.equal(latest.appVer, '0.4.126')

  /* --- Past the grace window the provider no longer picks the token. */
  bridge.__expireToken(latest.token, Date.now() - 8 * 24 * 3600_000)
  const gone = await provider.rpc('page.info', {}, 1000)
  assert.equal(gone.ok, false)
  assert.equal(gone.code, 'NO_EXTENSION')
  assert.equal(findChromixToken(tokensFile), null)
  assert.equal(executes, 2)
} finally {
  if (rpcServer) await new Promise((r) => rpcServer.close(r))
  if (bridge) await bridge.close()
  fs.rmSync(WORK, { recursive: true, force: true })
}

console.log('expired-flow CI passed')
