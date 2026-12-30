import net from 'node:net'
import { wakeTarget } from './wake-target.js'

export const WAKE_SOCKET = '\0chromix.wake.dshgo'

/** Send one command to the DSH Go wake channel and parse the single JSON reply. */
export function requestWake(command, options = {}) {
  const socketPath = options.socketPath || WAKE_SOCKET
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 1500
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    let buffer = ''
    const socket = net.createConnection({ path: socketPath })
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { socket.destroy() } catch { /* noop */ }
      resolve(result)
    }
    timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => {
      try { socket.write(`${String(command)}\n`) } catch { finish({ ok: false, error: 'write-failed' }) }
    })
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      let parsed = null
      try { parsed = JSON.parse(buffer.slice(0, newline).trim()) } catch { /* malformed */ }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ ok: false, error: 'bad-reply' })
        return
      }
      finish({ ...parsed, ok: parsed.ok === true })
    })
    socket.on('error', (error) => finish({ ok: false, error: error?.code || 'socket-error' }))
    socket.on('close', () => {
      if (!settled) finish({ ok: false, error: 'closed' })
    })
  })
}

export async function wakeChrome(options = {}) {
  const target = wakeTarget({ extPackage: options.packageName })
  const response = await requestWake(target ? `wake ${target}` : 'wake', options)
  if (response.ok === true) return true
  /* Chromix builds before channel support only understood the bare `wake`
   * command. Keep those working when the plugin is upgraded first. */
  if (target && response.error === 'unknown command') {
    const legacy = await requestWake('wake', options)
    return legacy.ok === true
  }
  return false
}

export async function probeWakeChannel(options = {}) {
  const timeoutMs = options.timeoutMs ?? 500
  const response = await requestWake('ping', { ...options, timeoutMs })
  return response.ok === true && response.pong === true
}
