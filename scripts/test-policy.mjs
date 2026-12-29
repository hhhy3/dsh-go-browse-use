import assert from 'node:assert/strict'
import { isStartupRetryable } from '../lib/startup-retry.js'
import { shouldPreWake } from '../lib/wake-policy.js'

assert.equal(isStartupRetryable({ ok: false, code: 'LOCAL_SCRIPT_SERVICE_UNAVAILABLE' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_FOREGROUND_WINDOW' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_ACTIVE_TAB' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'NO_TABS' }), true)
assert.equal(isStartupRetryable({ ok: false, error: 'Chrome 没有活动标签页' }), true)
assert.equal(isStartupRetryable({ ok: false, code: 'SUSPENDED' }), false)
assert.equal(isStartupRetryable({ ok: false, error: 'unknown error' }), false)
assert.equal(isStartupRetryable({ ok: true }), false)
assert.equal(isStartupRetryable(null), false)

assert.equal(shouldPreWake({ polling: true, foreground: true }), false)
assert.equal(shouldPreWake({ polling: true, foreground: false }), true)
assert.equal(shouldPreWake({ polling: false, foreground: true }), true)
assert.equal(shouldPreWake(null), true)

console.log('policy CI passed')
