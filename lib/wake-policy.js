/* Chromix is the Android virtual extension that reports Chrome's foreground
 * state and can be woken through the DSH Go socket. Firefox/desktop
 * extensions never report fg, so treating their missing fg as "Chrome is in
 * background" would open a Chrome window on every command. Extensions built
 * before Chrome identity reporting are treated as wakeable to keep old builds
 * working. */
export function isNonChromixExtension(health) {
  if (health?.online !== true || !health.extName) return false
  return health.extName !== 'Chromix'
}

/** Only Chromix reports the Android Chrome foreground and can be woken here. */
export function canAutoWake(health) {
  return !isNonChromixExtension(health)
}

/* The browser plugin pre-wakes Chrome unless it is already polling AND its
 * Chrome-side Activity is actually resumed. */
export function shouldPreWake(health) {
  if (!canAutoWake(health)) return false
  return !(health?.polling === true && health?.foreground === true)
}

/* After waking a Chrome that is already polling, wait at most timeoutMs for
 * the bridge to report the foreground Activity. Now and sleep are injectable
 * so the policy test can drive the clock without real timers. */
export async function waitForForeground({
  health,
  sleep,
  now = () => Date.now(),
  timeoutMs = 250,
  intervalMs = 25,
}) {
  const deadline = now() + timeoutMs
  let current = await health()
  while (current?.foreground !== true && now() < deadline) {
    await sleep(intervalMs)
    current = await health()
  }
  return current
}
