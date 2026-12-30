/** Returns a safe Chrome channel package name reported by the extension, or ''. */
export function wakeTarget(health) {
  const value = String(health?.extPackage || '')
  return /^[A-Za-z0-9_.]{1,80}$/.test(value) ? value : ''
}
