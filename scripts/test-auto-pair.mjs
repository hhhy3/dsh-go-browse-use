import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const core = require('../bridge/bridge.cjs')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-autopair-ci-'))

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

function postJson(port, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* leave null */ }
        resolve({ status: res.statusCode, json })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

let bridge = null
try {
  const port = await freePort()
  bridge = await core.startBridge({
    port, host: '127.0.0.1', dataDir: WORK, unref: true, log: () => {},
  })
  const origin = 'chrome-extension://chromix-ci'
  const auto = { sid: 'ci', auto: true }
  const pair = (code = '') => postJson(port, '/pair', { ...auto, code }, { origin })

  const denied = await pair()
  assert.equal(denied.status, 403, 'auto-pair must require a user-opened window')

  bridge.openAutoPairWindow(5000)
  const allowed = await pair()
  assert.equal(allowed.status, 200)
  assert.ok(allowed.json?.token, 'window pairing must return a token')

  const poll = await new Promise((resolve, reject) => {
    const probe = http.request({
      host: '127.0.0.1', port,
      path: '/poll?sid=ci&v=1.16.0&n=Chromix&fg=1&pkg=com.chrome.beta',
      method: 'GET',
      headers: { origin, 'x-bb-token': allowed.json.token },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve({ status: res.statusCode }))
    })
    probe.on('error', reject)
    probe.setTimeout(600, () => { probe.destroy(); resolve({ timeout: true }) })
    probe.end()
  })
  assert.equal(poll.timeout, true, 'poll should stay pending when no command is queued')
  const health = await new Promise((resolve, reject) => {
    const probe = http.request({
      host: '127.0.0.1', port, path: '/health', method: 'GET',
      headers: { origin, 'x-bb-token': allowed.json.token },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve(JSON.parse(text)))
    })
    probe.on('error', reject)
    probe.end()
  })
  assert.equal(health.extPackage, 'com.chrome.beta')

  /* B1: Chromix reports its channel on /rotate; the new token must keep
   * identity metadata so the plugin can route to the matching RPC port. */
  const rotated = await new Promise((resolve, reject) => {
    const payload = JSON.stringify({ name: 'Chromix', ver: '1.16.0', appVer: '0.4.126', pkg: 'com.chrome.beta' })
    const req = http.request({
      host: '127.0.0.1', port, path: '/rotate', method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-bb-token': allowed.json.token,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(payload)
  })
  assert.equal(rotated.status, 200)
  const tokensAfterRotate = JSON.parse(fs.readFileSync(path.join(WORK, 'tokens.json'), 'utf8'))
  assert.equal(tokensAfterRotate[allowed.json.token], undefined, 'old token is revoked by rotation')
  const meta = tokensAfterRotate[rotated.json.token]
  assert.equal(meta.browser, 'Chromix')
  assert.equal(meta.ver, '1.16.0')
  assert.equal(meta.pkg, 'com.chrome.beta')
  /* Application version is stored separately from the protocol capability
   * version so the panel can show "Chromix 0.4.126" without changing the
   * minimum-extension-version check. */
  assert.equal(meta.appVer, '0.4.126')
  assert.match(meta.label, /^Chromix 0\.4\.126 · /, 'token label shows the app version, not the protocol version')

  /* B1 recovery: a token whose TTL elapsed while the phone was off can be
   * exchanged for a new one during the grace window, without re-pairing. */
  const expiredToken = rotated.json.token
  const tokenPath = path.join(WORK, 'tokens.json')
  assert.equal(bridge.__expireToken(expiredToken, Date.now() - 60_000), true)
  /* An ordinary authenticated request with an expired token is rejected with
   * token-expired, but the entry must remain so the client can still rotate. */
  const staleHealth = await new Promise((resolve) => {
    const probe = http.request({
      host: '127.0.0.1', port, path: '/tokens', method: 'GET',
      headers: { 'x-bb-token': expiredToken },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
    })
    probe.end()
  })
  assert.equal(staleHealth.status, 403)
  assert.equal(staleHealth.json.error, 'token-expired')
  assert.ok(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))[expiredToken], 'expired token is kept for rotation during grace')

  const renew = await new Promise((resolve) => {
    const payload = JSON.stringify({ name: 'Chromix', ver: '1.16.0', pkg: 'com.chrome.beta' })
    const req = http.request({
      host: '127.0.0.1', port, path: '/rotate', method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-bb-token': expiredToken,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
    })
    req.end(payload)
  })
  assert.equal(renew.status, 200, 'expired token inside the grace window may rotate')
  const afterRenew = JSON.parse(fs.readFileSync(tokenPath, 'utf8'))
  assert.equal(afterRenew[expiredToken], undefined)
  assert.equal(afterRenew[renew.json.token].pkg, 'com.chrome.beta')
  assert.ok(afterRenew[renew.json.token].exp > Date.now())


  /* Chromix uses this marker to self-heal tokens minted by older plugins. */
  const listing = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/tokens', method: 'GET',
      headers: { 'x-bb-token': renew.json.token },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve(JSON.parse(text)))
    })
    req.on('error', reject)
    req.end()
  })
  const current = listing.tokens.find((t) => t.current === true)
  assert.ok(current, 'listing marks the calling token')
  assert.equal(current.pkg, 'com.chrome.beta')

  /* Past the grace window the token is purged and even /rotate refuses it. */
  const victim = renew.json.token
  assert.equal(bridge.__expireToken(victim, Date.now() - 8 * 24 * 3600_000), true)
  const tooOld = await new Promise((resolve) => {
    const payload = JSON.stringify({ name: 'Chromix', ver: '1.16.0', pkg: 'com.chrome.beta' })
    const req = http.request({
      host: '127.0.0.1', port, path: '/rotate', method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        'x-bb-token': victim,
      },
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(text) }))
    })
    req.end(payload)
  })
  assert.equal(tooOld.status, 403)
  assert.equal(tooOld.json.error, 'token-expired')
  assert.equal(JSON.parse(fs.readFileSync(tokenPath, 'utf8'))[victim], undefined, 'token past grace is purged')

  const second = await pair()
  assert.equal(second.status, 403, 'a successful window pairing must close the window')

  /* B1: the plugin sanitizer is exported so direct Chromix RPC results go
   * through the same cookie-jar absorption as A1 bridge results. */
  const sanitized = bridge.sanitizeResult('cookies.jar', {
    url: 'https://example.test/', pairs: [{ name: 'sid', value: 'top-secret' }],
  }, {})
  assert.equal('pairs' in sanitized, false)
  assert.deepEqual(sanitized.jar.names, ['sid'])
  assert.equal(JSON.stringify(sanitized).includes('top-secret'), false)
} finally {
  if (bridge) await bridge.close()
  fs.rmSync(WORK, { recursive: true, force: true })
}

console.log('auto-pair CI passed')
