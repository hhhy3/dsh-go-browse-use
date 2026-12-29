/* The browser plugin pre-wakes Chrome unless it is already polling AND its
 * Chrome-side Activity is actually resumed. */
export function shouldPreWake(health) {
  return !(health?.polling === true && health?.foreground === true)
}
