import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { findChromixToken, rpcPortForPackage, createRpcProvider } from '../lib/rpc-provider.js'

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-rpc-ci-'))
const tokensFile = path.join(WORK, 'tokens.json')
fs.writeFileSync(tokensFile, JSON.stringify({
  old: { sid: 'chromix-old', browser: 'Chromix', ver: '1.16.0', createdAt: '2026-12-29T00:00:00.000Z' },
  stable: {
    sid: 'chromix-stable', browser: 'Chromix', ver: '1.16.0', appVer: '0.4.126', pkg: 'com.android.chrome',
    createdAt: '2026-12-30T00:00:00.000Z', exp: Date.now() + 3600_000,
  },
  beta: {
    sid: 'chromix-beta', browser: 'Chromix', ver: '1.16.0', pkg: 'com.chrome.beta',
    createdAt: '2026-12-30T01:00:00.000Z', exp: Date.now() + 3600_000,
  },
  ff: { sid: 'ff-1', browser: 'Firefox 139', ver: '1.15.0', createdAt: '2026-12-30T02:00:00.000Z' },
}))

assert.equal(rpcPortForPackage('com.android.chrome'), 8791)
assert.equal(rpcPortForPackage('com.chrome.beta'), 8794)
assert.equal(rpcPortForPackage('com.chrome.dev'), 8795)

const picked = findChromixToken(tokensFile)
assert.equal(picked.pkg, 'com.chrome.beta', 'newest Chromix token with channel metadata is used')
assert.equal(picked.port, 8794)
assert.equal(picked.token, 'beta')
/* An expired token stays visible during the 7-day renewal grace, marked so
 * the UI can say Chrome will renew it rather than claiming "not paired". */
const expired = findChromixToken(tokensFile, Date.now() + 7200_000)
assert.equal(expired.pkg, 'com.chrome.beta')
assert.equal(expired.expired, true)
assert.equal(findChromixToken(tokensFile, Date.now() + 8 * 24 * 3600_000), null, 'tokens past the grace window are ignored')

/* An old A1 token without pkg must not switch the plugin to RPC. */
const legacyFile = path.join(WORK, 'legacy.json')
fs.writeFileSync(legacyFile, JSON.stringify({
  old: { sid: 'chromix-old', browser: 'Chromix', ver: '1.16.0', createdAt: '2026-12-29T00:00:00.000Z' },
}))
assert.equal(findChromixToken(legacyFile), null)

const seen = []
let health = { authorized: true, pkg: 'com.chrome.beta', version: '1.16.0', appVersion: '0.4.126', foreground: true, served: 3, lastCommand: 'tabs.list', lastCommandAt: Date.now(), sid: 'chromix-beta' }
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => { body += chunk })
  req.on('end', () => {
    seen.push({ url: req.url, token: req.headers['x-bb-token'], body: body ? JSON.parse(body) : null })
    const send = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/health') return send(200, health)
    if (req.url === '/cancel') return send(200, { ok: true, cancelled: true })
    if (req.url === '/rpc') {
      const { id, cmd, args, timeout } = JSON.parse(body)
      if (cmd === 'page.text') {
        if (args?.slow) {
          /* Caller aborts its fetch and sends /cancel; answer after that. */
          const timer = setTimeout(() => send(200, { ok: true, id, data: { text: 'late' } }), 500)
          res.on('close', () => clearTimeout(timer))
          return
        }
        return send(200, { ok: true, id, data: { text: 'hello', base64: 'QUJD' } })
      }
      if (cmd === 'page.auth') {
        const current = req.headers['x-bb-token']
        if (current === 'beta') {
          /* Simulate Chromix rotating its bridge token while this request is
           * in flight: the old token is already gone from the file. */
          const store = JSON.parse(fs.readFileSync(tokensFile, 'utf8'))
          delete store.beta
          store.beta2 = {
            sid: 'chromix-beta', browser: 'Chromix', ver: '1.16.0', pkg: 'com.chrome.beta',
            createdAt: '2026-12-30T03:00:00.000Z', exp: Date.now() + 3600_000,
          }
          fs.writeFileSync(tokensFile, JSON.stringify(store))
          return send(403, { ok: false, code: 'AUTH', error: 'bad-token', auth: 'bad-token' })
        }
        if (current === 'beta2') return send(200, { ok: true, id, data: { text: 'retried' } })
        return send(403, { ok: false, code: 'AUTH', error: 'bad-token', auth: 'bad-token' })
      }
      if (cmd === 'page.wait') {
        const timer = setTimeout(() => send(504, { ok: false, id, code: 'TIMEOUT', error: 'timeout' }), timeout)
        res.on('close', () => clearTimeout(timer))
        return
      }
      return send(403, { ok: false, code: 'AUTH', error: 'bad-token', auth: 'bad-token' })
    }
    send(404, { ok: false, error: 'not found' })
  })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

let sanitized = 0
const provider = createRpcProvider({
  tokensFile,
  sanitize: (cmd, data) => {
    sanitized++
    const out = { ...data }
    delete out.base64
    return out
  },
  portFor: () => port,
  fetchImpl: fetch,
})

const h = await provider.health()
assert.equal(h.mode, 'rpc')
assert.equal(h.online, true)
assert.equal(h.polling, true, 'connected RPC maps to polling for the wake policy')
assert.equal(h.foreground, true)
assert.equal(h.extName, 'Chromix')
assert.equal(h.extPackage, 'com.chrome.beta')
assert.equal(h.extVer, '1.16.0')
assert.equal(h.appVer, '0.4.126', 'real Chromix version is reported separately from protocol version')
assert.equal(h.rpcPort, port)
assert.equal(h.sid, 'chromix-beta')

const out = await provider.rpc('page.text', { tab: 7 }, 5000)
assert.equal(out.ok, true)
assert.equal(out.data.text, 'hello')
assert.equal('base64' in out.data, false, 'plugin-side sanitizer runs on RPC data')
assert.equal(sanitized, 1)
assert.equal(seen.find((x) => x.url === '/rpc').token, 'beta')
assert.equal(seen.find((x) => x.url === '/health').token, 'beta')

const timedOut = await provider.rpc('page.wait', {}, 1000)
assert.equal(timedOut.ok, false)
assert.equal(timedOut.code, 'TIMEOUT')
assert.equal(timedOut.retryable, false)

const unauthorized = await provider.rpc('unknown', {}, 1000)
assert.equal(unauthorized.code, 'AUTH')

const retried = await provider.rpc('page.auth', {}, 1000)
assert.equal(retried.ok, true)
assert.equal(retried.data.text, 'retried', 'AUTH after token rotation is retried once with the new token')
assert.equal(seen.filter((x) => x.url === '/rpc').slice(-2).map((x) => x.token).join(','), 'beta,beta2')

/* Cancellation: aborting the caller sends /cancel to Chromix. */
const controller = new AbortController()
const cancelSeen = new Promise((resolve) => {
  const timer = setInterval(() => {
    if (seen.some((x) => x.url === '/cancel')) { clearInterval(timer); resolve() }
  }, 20)
})
const cancelledPromise = provider.rpc('page.text', { slow: true }, 5000, { signal: controller.signal })
setTimeout(() => controller.abort(), 100)
const cancelled = await cancelledPromise
assert.equal(cancelled.code, 'CANCELLED')
await cancelSeen
const cancelBody = seen.find((x) => x.url === '/cancel').body
assert.equal(cancelBody.id.startsWith('r'), true)

health = { authorized: false, auth: 'token-expired', pkg: 'com.chrome.beta', version: '1.16.0' }
const needsRenewal = await provider.health()
assert.equal(needsRenewal.online, false)
assert.equal(needsRenewal.needsRenewal, true)
assert.equal(needsRenewal.paired, 1)

health = { authorized: false, auth: 'bad-token', pkg: 'com.chrome.beta', version: '1.16.0' }
const bad = await provider.health()
assert.equal(bad.online, false)
assert.equal(bad.error, 'bad-token')
assert.equal(bad.paired, 1, 'offline RPC with an existing token stays paired')
assert.equal(bad.polling, false)

/* A background-frozen Chrome accepts no health reply; the plugin must treat
 * it as an offline paired Chromix (wakeable), not as an unpaired browser. */
const frozen = createRpcProvider({
  tokensFile,
  sanitize: () => ({ ok: true }),
  fetchImpl: async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) },
  portFor: () => port,
})
const frozenHealth = await frozen.health()
assert.equal(frozenHealth.online, false)
assert.equal(frozenHealth.paired, 1)
assert.equal(frozenHealth.polling, false)
assert.equal(frozenHealth.error, 'timeout')
assert.equal(frozenHealth.extPackage, 'com.chrome.beta')

/* If Chromix's RPC is reachable and says token-expired while the token file
 * entry is still inside the grace window, the provider must advertise renewal
 * (and not let rpc() even try a doomed request). */
const expiringFile = path.join(WORK, 'expiring.json')
const expiredTok = 'expired-1'
fs.writeFileSync(expiringFile, JSON.stringify({ [expiredTok]: {
  sid: 'chromix-expired', browser: 'Chromix', ver: '1.16.0', pkg: 'com.android.chrome',
  createdAt: '2026-12-01T00:00:00.000Z', exp: Date.now() - 60_000,
} }))
const expiredFetch = []
const expiredProvider = createRpcProvider({
  tokensFile: expiringFile,
  sanitize: () => ({}),
  portFor: () => port,
  fetchImpl: async (url, opts) => {
    expiredFetch.push(url)
    return { status: 200, text: async () => JSON.stringify({ authorized: false, auth: 'token-expired', foreground: false }) }
  },
})
const expiredHealth = await expiredProvider.health()
assert.equal(expiredHealth.needsRenewal, true)
assert.equal(expiredHealth.paired, 1)
const expiredRpc = await expiredProvider.rpc('page.info', {}, 1000)
assert.equal(expiredRpc.ok, false)
assert.equal(expiredRpc.code, 'AUTH')
assert.equal(expiredRpc.failedToken, expiredTok, 'failed token lets the tool detect an already-finished rotation')
assert.equal(expiredFetch.some((u) => u.endsWith('/rpc')), false, 'expired token is not sent to /rpc')
const renewed = findChromixToken(expiringFile, Date.now() + 8 * 24 * 3600_000)
assert.equal(renewed, null)

/* Without a B1 token the provider reports offline instead of crashing. */
fs.writeFileSync(tokensFile, JSON.stringify({}))
const none = await provider.health()
assert.equal(none.online, false)

await new Promise((resolve) => server.close(resolve))
fs.rmSync(WORK, { recursive: true, force: true })
console.log('rpc-provider CI passed')
