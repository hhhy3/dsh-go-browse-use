/* The browser plugin pre-wakes Chrome unless it is already polling AND its
 * Chrome-side Activity is actually resumed. */
export function shouldPreWake(health) {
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
