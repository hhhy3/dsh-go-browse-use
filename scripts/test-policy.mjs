import assert from 'node:assert/strict'
import { STARTUP_RETRY_DELAYS, isStartupRetryable, shouldWakeForStartupRetry } from '../lib/startup-retry.js'
import { shouldPreWake, waitForForeground } from '../lib/wake-policy.js'
import { wakeTarget } from '../lib/wake-target.js'

assert.equal(isStartupRetryable({ ok: false, code: 'LOCAL_SCRIPT_SERVICE_UNAVAILABLE' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_FOREGROUND_WINDOW' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_ACTIVE_TAB' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_TABS' }), true)
assert.equal(isStartupRetryable({ ok: false, error: 'Chrome 没有活动标签页' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'SUSPENDED' }), false)
assert.equal(isStartupRetryable({ ok: false, error: 'unknown error' }), false)
assert.equal(isStartupRetryable({ ok: true }), false)
assert.equal(isStartupRetryable(null), false)

assert.equal(shouldWakeForStartupRetry({ ok: false, code: 'NO_TABS' }, { polling: true, foreground: true }), false)
assert.equal(shouldWakeForStartupRetry({ ok: false, code: 'NO_TABS' }, { polling: true, foreground: false }), true)
assert.equal(shouldWakeForStartupRetry({ ok: false, code: 'LOCAL_SCRIPT_SERVICE_UNAVAILABLE' }, null), true)
assert.equal(shouldWakeForStartupRetry({ ok: true }, { polling: false, foreground: false }), false)
assert.deepEqual(STARTUP_RETRY_DELAYS, [200, 400, 600, 800])
assert.equal(STARTUP_RETRY_DELAYS.reduce((sum, delay) => sum + delay, 0), 2000)
assert.equal(wakeTarget({ extPackage: 'com.chrome.beta' }), 'com.chrome.beta')
assert.equal(wakeTarget({ extPackage: 'bad package' }), '')
assert.equal(wakeTarget(null), '')

assert.equal(shouldPreWake({ polling: true, foreground: true }), false)
assert.equal(shouldPreWake({ polling: true, foreground: false }), true)
assert.equal(shouldPreWake({ polling: false, foreground: true }), true)
assert.equal(shouldPreWake(null), true)

let simulated = 0
const waits = []
const ready = await waitForForeground({
  health: async () => ({ foreground: simulated >= 50 }),
  sleep: async (ms) => { waits.push(ms); simulated += ms },
  now: () => simulated,
})
assert.equal(ready.foreground, true)
assert.deepEqual(waits, [25, 25])

simulated = 0
waits.length = 0
const notReady = await waitForForeground({
  health: async () => ({ foreground: false }),
  sleep: async (ms) => { waits.push(ms); simulated += ms },
  now: () => simulated,
})
assert.equal(notReady.foreground, false)
assert.equal(waits.length, 10)

console.log('policy CI passed')
