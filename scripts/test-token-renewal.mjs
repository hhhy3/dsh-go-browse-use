import assert from 'node:assert/strict'
import { isExpiredTokenError, waitForRenewedToken } from '../lib/token-renewal.js'

assert.equal(isExpiredTokenError({ ok: false, code: 'AUTH', needsRenewal: true }), true)
assert.equal(isExpiredTokenError({ ok: false, code: 'AUTH', needsRenewal: false }), false)
assert.equal(isExpiredTokenError({ ok: false, code: 'AUTH' }), false)
assert.equal(isExpiredTokenError({ ok: false, code: 'NO_EXTENSION' }), false)
assert.equal(isExpiredTokenError({ ok: true }), false)
assert.equal(isExpiredTokenError(null), false)

/* No token renewal yet: keeps waking and watching until the timeout. */
let clock = 0
const waits = []
let token = { token: 'old', expired: true }
let wakes = 0
const timedOut = await waitForRenewedToken({
  oldToken: 'old',
  readToken: () => token,
  wake: () => { wakes++; token = { token: 'still-old', expired: true } },
  sleep: async (ms) => { waits.push(ms); clock += ms },
  now: () => clock,
  timeoutMs: 3000,
  intervalMs: 500,
  wakeAgainAfterMs: 1000,
})
assert.equal(timedOut.ok, false)
assert.equal(timedOut.token, undefined)
assert.ok(wakes >= 2, 'wakes again while waiting so Chrome can enter foreground')
assert.ok(waits.every((ms) => ms >= 50))
assert.ok(waits.reduce((a, b) => a + b, 0) >= 3000)

/* A fresh non-expired token replaced the old one: stop waiting and return it. */
clock = 0
let reads = 0
const renewed = await waitForRenewedToken({
  oldToken: 'old',
  readToken: () => {
    reads++
    return reads >= 2 ? { token: 'new', expired: false } : { token: 'old', expired: true }
  },
  wake: async () => {},
  sleep: async (ms) => { clock += ms },
  now: () => clock,
  timeoutMs: 2000,
  intervalMs: 100,
  wakeAgainAfterMs: 10000,
})
assert.equal(renewed.ok, true)
assert.equal(renewed.token, 'new')
assert.equal(reads, 2)

/* Same token or still-marked-expired token does not count as renewal. */
clock = 0
const notRenewed = await waitForRenewedToken({
  oldToken: 'old',
  readToken: () => ({ token: 'old', expired: false }),
  wake: async () => {},
  sleep: async (ms) => { clock += ms },
  now: () => clock,
  timeoutMs: 1000,
  intervalMs: 100,
  wakeAgainAfterMs: 60000,
})
assert.equal(notRenewed.ok, false)

/* A wake failure is not fatal; the wait still observes the renewal. */
clock = 0
const recover = await waitForRenewedToken({
  oldToken: 'old',
  readToken: () => ({ token: 'new', expired: false }),
  wake: async () => { throw new Error('no wake socket') },
  sleep: async (ms) => { clock += ms },
  now: () => clock,
  timeoutMs: 500,
})
assert.equal(recover.ok, true)

console.log('token-renewal CI passed')
