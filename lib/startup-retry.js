import { shouldPreWake } from './wake-policy.js'

/* Startup failures that happen before any page action can be retried safely.
 * Chromix sends stable codes; the text fallback keeps older Chromix builds working. */
const STARTUP_RETRY_CODES = new Set([
  'LOCAL_SCRIPT_SERVICE_UNAVAILABLE',
  'NO_FOREGROUND_WINDOW',
  'NO_ACTIVE_TAB',
  'NO_TABS',
])

const STARTUP_RETRY_TEXT = /本地脚本预注册服务不可用|没有可用的前台窗口|没有活动标签页|没有可用的标签页/
export const STARTUP_RETRY_DELAYS = Object.freeze([200, 400, 600, 800])

export function isStartupRetryable(out) {
  if (!out || out.ok) return false
  return STARTUP_RETRY_CODES.has(out.code) || STARTUP_RETRY_TEXT.test(String(out.error || ''))
}

export function shouldWakeForStartupRetry(out, health) {
  return isStartupRetryable(out) && shouldPreWake(health)
}
