import assert from 'node:assert/strict'
import { summarizeTabs } from '../lib/tabs-summary.js'

const tabs = Array.from({ length: 207 }, (_, i) => ({ id: i + 1, title: 't' + i, url: 'https://x/' + i }))
const full = { count: 207, agentTabId: 9, tabs }
const def = summarizeTabs(full, undefined, 'tabs')
assert.equal(def.count, 207)
assert.equal(def.shown, 30)
assert.equal(def.truncated, true)
assert.equal(def.tabs.length, 30)
assert.equal(def.tabs[0].id, 1)
assert.equal(def.agentTabId, 9)
assert.match(def.hint, /30/)

const custom = summarizeTabs(full, 50, 'tabs')
assert.equal(custom.tabs.length, 50)
assert.equal(custom.shown, 50)

const capped = summarizeTabs(full, 9999, 'tabs')
assert.equal(capped.tabs.length, 207, 'cap at 500 means all 207 fit')
assert.equal(capped.truncated, undefined)

assert.equal(summarizeTabs(full, 30, 'raw'), full, 'raw tabs.list is not rewritten')
assert.equal(summarizeTabs({ count: 3, tabs: tabs.slice(0, 3) }, 30, 'tabs').truncated, undefined)

console.log('tabs-summary CI passed')
