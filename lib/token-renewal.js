/* B1: when a Chromix token expires while the phone is idle, Chromix can
 * exchange it for a fresh one for up to 7 days (bridge grace window). The
 * exchange happens as soon as Chrome gets foreground; the plugin wakes it,
 * watches tokens.json for the new token, then safely resends the command that
 * failed before execution. */

export function isExpiredTokenError(out) {
  return !!out && out.ok === false && out.code === 'AUTH' && out.needsRenewal === true
}

/**
 * Wake Chrome and wait until the token store holds a fresh, non-expired
 * Chromix token different from oldToken. Returns {ok, token}. All time and IO
 * calls are injectable so tests don't need a phone or real timers.
 */
export async function waitForRenewedToken({
  oldToken,
  readToken,
  wake,
  sleep,
  now = () => Date.now(),
  timeoutMs = 25000,
  intervalMs = 500,
  wakeAgainAfterMs = 6000,
}) {
  const started = now()
  const deadline = started + Math.max(1000, Number(timeoutMs) || 0)
  let lastWake = started
  if (typeof wake === 'function') {
    try { await wake() } catch { /* the caller's error path handles a dead wake channel */ }
  }
  for (;;) {
    let fresh = null
    try { fresh = readToken() } catch { /* treat unreadable store as not renewed yet */ }
    if (fresh && fresh.token !== oldToken && !fresh.expired) {
      return { ok: true, token: fresh.token }
    }
    const t = now()
    if (t >= deadline) return { ok: false }
    if (typeof wake === 'function' && t - lastWake >= wakeAgainAfterMs) {
      lastWake = t
      try { await wake() } catch { /* ignore */ }
    }
    await sleep(Math.max(50, Math.min(intervalMs, deadline - t)))
  }
}
