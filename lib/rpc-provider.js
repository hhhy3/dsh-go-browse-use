import fs from 'node:fs'

/* B1: Chromix hosts the RPC server inside Chrome. One loopback port per
 * Chrome channel keeps Stable/Beta/Dev instances from colliding. 8792 is
 * taken by dsh-go-workbuddy, so Beta/Dev use 8794/8795. */
export function rpcPortForPackage(pkg) {
  if (pkg === 'com.chrome.beta') return 8794
  if (pkg === 'com.chrome.dev') return 8795
  return 8791
}

/* Must match the bridge's BB_TOKEN_GRACE_MS default. Within this window an
 * expired token is still visible to the plugin and can be rotated by Chrome. */
export const TOKEN_ROTATE_GRACE_MS = 7 * 24 * 60 * 60 * 1000

/* Find the full token for Chromix in the bridge token store. Only tokens that
 * Chromix created/rotated with its new identity metadata count: old A1 tokens
 * stay on the polling transport until Chromix rotates them once. */
export function findChromixToken(tokensFile, now = Date.now()) {
  let store = null
  try { store = JSON.parse(fs.readFileSync(tokensFile, 'utf8')) } catch { return null }
  if (!store || typeof store !== 'object' || Array.isArray(store)) return null
  let best = null
  for (const [token, meta] of Object.entries(store)) {
    if (!meta || typeof meta !== 'object') continue
    if (meta.browser !== 'Chromix') continue
    const pkg = typeof meta.pkg === 'string' && /^[A-Za-z0-9_.]{1,80}$/.test(meta.pkg)
      ? meta.pkg
      : ''
    if (!pkg) continue
    const exp = Number(meta.exp) || 0
    /* Keep an expired token visible during the grace window: Chromix still
     * owns it and can renew it through /rotate; hiding it would make the
     * plugin claim the phone is unpaired. */
    if (exp && now > exp + TOKEN_ROTATE_GRACE_MS) continue
    const createdAt = Date.parse(meta.createdAt || '') || 0
    const isExpired = exp > 0 && exp <= now
    /* Prefer a still-valid token; the newest expired one is only a fallback so
     * Chrome can renew it while it is inside the grace window. */
    if (best) {
      if (best.expired !== isExpired) {
        if (best.expired && !isExpired) {
          // current entry is valid and beats the expired fallback
        } else {
          continue
        }
      } else if (createdAt < best.createdAtMs) {
        continue
      }
    }
    best = {
      token,
      pkg,
      port: rpcPortForPackage(pkg),
      ver: String(meta.ver || ''),
      label: String(meta.label || 'Chromix'),
      createdAt: meta.createdAt || '',
      createdAtMs: createdAt,
      exp,
      appVer: String(meta.appVer || ''),
      expired: isExpired,
      sid: String(meta.sid || ''),
    }
  }
  return best
}

export function createRpcProvider({ tokensFile, sanitize, jar, fetchImpl = fetch, healthTimeoutMs = 1500, portFor = rpcPortForPackage }) {
  const tokenInfo = () => {
    const found = findChromixToken(tokensFile)
    if (found) found.port = portFor(found.pkg)
    return found
  }

  function headers(info) {
    return { 'content-type': 'application/json', 'x-bb-token': info.token }
  }

  async function sendCancel(info, id) {
    try {
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 1500)
      try {
        await fetchImpl(`http://127.0.0.1:${info.port}/cancel`, {
          method: 'POST', headers: headers(info),
          body: JSON.stringify({ id }), signal: ctl.signal,
        })
      } finally { clearTimeout(timer) }
    } catch { /* the command may already be gone */ }
  }

  function normalizeHealth(json, info) {
    const authorized = json?.authorized === true
    const health = {
      ...(json || {}),
      mode: 'rpc',
      rpc: authorized,
      online: authorized,
      /* Wake policy and startup retries look at polling to mean "Chrome-side
       * client is connected". A reachable RPC server with a valid token is
       * that same signal. */
      polling: authorized,
      foreground: json?.foreground === true,
      sid: info.sid,
      rpcPort: info.port,
      extName: 'Chromix',
      extPackage: json?.pkg || json?.channel || info.pkg,
      extVer: json?.version || info.ver,
      appVer: json?.appVersion || info.appVer || '',
      paired: 1,
      lastCmd: json?.lastCommand
        ? { cmd: json.lastCommand, at: new Date(json.lastCommandAt || Date.now()).toISOString() }
        : null,
    }
    if (!authorized) {
      health.auth = json?.auth || 'unauthorized'
      health.error = health.auth
      if (health.auth === 'token-expired' || info.expired) health.needsRenewal = true
    }
    return health
  }

  const provider = {
    mode: 'rpc',
    get port() { return tokenInfo()?.port ?? 8791 },
    async health() {
      const info = tokenInfo()
      if (!info) return { mode: 'rpc', rpc: false, online: false, paired: 0, error: '尚未找到 Chromix 令牌' }
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), healthTimeoutMs)
      try {
        const r = await fetchImpl(`http://127.0.0.1:${info.port}/health`, {
          headers: headers(info), signal: ctl.signal,
        })
        const text = await r.text()
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* invalid body */ }
        if (!json || typeof json !== 'object') {
          return { mode: 'rpc', rpc: false, online: false, paired: 1, polling: false,
            rpcPort: info.port, extName: 'Chromix', extPackage: info.pkg, extVer: info.ver,
            appVer: info.appVer || '',
            needsRenewal: info.expired === true, error: `HTTP ${r.status}` }
        }
        return normalizeHealth(json, info)
      } catch (e) {
        const timedOut = e?.name === 'AbortError' || e?.name === 'TimeoutError'
        return { mode: 'rpc', rpc: false, online: false, paired: 1, polling: false,
          rpcPort: info.port, extName: 'Chromix', extPackage: info.pkg, extVer: info.ver,
          appVer: info.appVer || '',
          needsRenewal: info.expired === true,
          error: timedOut ? 'timeout' : (e?.cause?.code || e?.name || 'connect-failed') }
      } finally { clearTimeout(timer) }
    },
    async rpc(cmd, args, timeout, opts = {}) {
      const info = tokenInfo()
      if (!info) {
        return { ok: false, error: 'Chromix 尚未配对', code: 'NO_EXTENSION', retryable: true }
      }
      if (info.expired) {
        return { ok: false, error: 'Chromix 令牌已过期；Chrome 打开后会自动续期（超过 7 天需重新配对）',
          code: 'AUTH', needsRenewal: true, failedToken: info.token, retryable: false }
      }
      const id = opts.id || ('r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8))
      const ctl = new AbortController()
      let aborted = false
      const onAbort = () => {
        aborted = true
        ctl.abort()
        void sendCancel(info, id)
      }
      if (opts.signal) {
        if (opts.signal.aborted) return { ok: false, error: '命令已取消', code: 'CANCELLED', retryable: false, cancelled: true }
        opts.signal.addEventListener('abort', onAbort, { once: true })
      }
      const timeoutMs = Math.max(1000, Math.min(Number(timeout) || 30000, 90000))
      /* The server enforces the command timeout and answers 504; this timer is
       * only a last-resort guard against a dead socket. */
      let fetchTimedOut = false
      const guard = setTimeout(() => { fetchTimedOut = true; ctl.abort() }, timeoutMs + 5000)
      try {
        const r = await fetchImpl(`http://127.0.0.1:${info.port}/rpc`, {
          method: 'POST', headers: headers(info),
          body: JSON.stringify({ id, cmd, args: args || {}, timeout: timeoutMs }),
          signal: ctl.signal,
        })
        const text = await r.text()
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* invalid body */ }
        if (r.status === 403 || json?.code === 'AUTH') {
          /* Token rotation of the A1 bridge token happens in Chromix; a
           * request that raced with rotation can safely be resent with the
           * freshly written token because it was rejected before execution. */
          const fresh = tokenInfo()
          const tries = Number(opts._authTries) || 0
          if (tries < 2 && fresh && fresh.token !== info.token) {
            clearTimeout(guard)
            if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
            /* Chromix writes the new token on its side a moment after the
             * bridge store changes; wait briefly before the one safe retry. */
            await new Promise((resolve) => setTimeout(resolve, tries === 0 ? 60 : 180))
            return provider.rpc(cmd, args, timeout, { ...opts, _authTries: tries + 1 })
          }
          const why = json?.auth || json?.error || r.status
          return { ok: false, error: `本地 RPC 鉴权失败（${why}）`, code: 'AUTH',
            needsRenewal: why === 'token-expired', failedToken: info.token, retryable: false }
        }
        if (!json || typeof json !== 'object') {
          return { ok: false, error: `本地 RPC 返回 HTTP ${r.status}`, code: 'TRANSPORT', retryable: true }
        }
        if (r.status === 504 || json.code === 'TIMEOUT') {
          return { ...json, ok: false, code: 'TIMEOUT', retryable: false }
        }
        if (json.ok && json.data !== undefined && typeof sanitize === 'function') {
          try { json.data = sanitize(cmd, json.data, args || {}) }
          catch { /* keep the unsanitized payload out of the model */ return { ok: false, error: '结果脱敏失败', code: 'SANITIZE', retryable: false } }
        }
        return json
      } catch (e) {
        if (aborted || opts.signal?.aborted) {
          return { ok: false, error: '命令已取消', code: 'CANCELLED', retryable: false, cancelled: true }
        }
        const cause = e?.cause?.code || e?.code || ''
        if (cause === 'ECONNREFUSED' || cause === 'EADDRNOTAVAIL') {
          return { ok: false, error: 'Chromix 本地 RPC 未启动（Chrome 未运行或尚未就绪）', code: 'NO_EXTENSION', retryable: true }
        }
        if (fetchTimedOut) {
          return { ok: false, error: '本地 RPC 连接超时；命令可能已经执行，不要盲目重试', code: 'TIMEOUT', retryable: false }
        }
        return { ok: false, error: `本地 RPC 连接失败：${e?.message ?? e}`, code: 'TRANSPORT', retryable: false }
      } finally {
        clearTimeout(guard)
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
      }
    },
    jar,
    close: async () => {},
  }
  return provider
}
