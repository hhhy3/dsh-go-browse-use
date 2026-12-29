#!/usr/bin/env node
/*
 * 设备端验收：发送 DSH Go wake → 等 Chromix 虚拟扩展恢复轮询 → 可选跑一条
 * 扩展命令。只测桥接/唤醒层，不经过模型，也不会输出配对令牌。
 *
 * 用法：
 *   node scripts/wake-acceptance.mjs --cold --wait-offline 120000
 *   node scripts/wake-acceptance.mjs --command tabs.list
 *
 * --cold 要求开始前桥接完全离线；--wait-offline 会先等 Chrome 的心跳过期。
 * --command 默认 ping；ping 不需要前台标签页，tabs.list 会额外验证 Chrome 窗口可用。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(`用法: node scripts/wake-acceptance.mjs [选项]
  --port <端口>            浏览器桥接端口，默认 8790
  --socket <名字>          DSH Go 唤醒 socket，默认 chromix.wake.dshgo
  --timeout <毫秒>         单次唤醒/轮询超时，默认 15000
  --runs <次数>            重复次数，默认 1
  --cold                   要求开始前桥接完全离线
  --wait-offline <毫秒>    等 online/polling 变成离线，默认 0
  --command <命令>         轮询恢复后执行的扩展命令，默认 ping；传空字符串跳过
  --tokens <路径>          覆盖桥接 tokens.json 路径
  -h, --help               显示帮助`)
  process.exit(0)
}

const PORT = Number(args.port || process.env.BB_PORT || 8790)
const SOCKET = String(args.socket || 'chromix.wake.dshgo')
const TIMEOUT = Number(args.timeout || 15000)
const RUNS = Math.max(1, Number(args.runs || 1))
const COLD = Boolean(args.cold)
const WAIT_OFFLINE = Math.max(0, Number(args['wait-offline'] || 0))
const COMMAND = args.command === undefined ? 'ping' : String(args.command)
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const TOKENS_FILE = args.tokens || path.join(DSH_HOME, 'dsh-go', 'browser-bridge', 'tokens.json')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const nowMs = () => Number(process.hrtime.bigint() / 1000000n)

async function health(timeout = 5000) {
  const response = await httpJson({ method: 'GET', path: '/health', timeout })
  if (response.status !== 200 || !response.json) {
    throw new Error(`/health 返回 HTTP ${response.status}`)
  }
  return response.json
}

function httpJson({ method, path: requestPath, headers = {}, body, timeout = 5000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path: requestPath, headers, timeout,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { text += chunk })
      res.on('end', () => {
        let json = null
        try { json = text ? JSON.parse(text) : null } catch { /* keep text for error */ }
        resolve({ status: res.statusCode, json, text })
      })
    })
    req.on('timeout', () => req.destroy(new Error('HTTP 请求超时')))
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function wakeSocket() {
  return new Promise((resolve, reject) => {
    const started = nowMs()
    let settled = false
    let buf = ''
    const sock = net.createConnection({ path: '\0' + SOCKET })
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch { /* noop */ }
      if (error) reject(error)
      else resolve({ ms: nowMs() - started })
    }
    const timer = setTimeout(() => finish(new Error('唤醒 socket 超时')), TIMEOUT)
    sock.setEncoding('utf8')
    sock.on('connect', () => { try { sock.write('wake\n') } catch { finish(new Error('写 socket 失败')) } })
    sock.on('data', (chunk) => {
      buf += chunk
      if (!buf.includes('\n')) return
      try {
        const reply = JSON.parse(buf.trim().split('\n').pop())
        if (reply?.ok === true) finish(null)
        else finish(new Error(`wake 被拒绝：${reply?.error || 'unknown'}`))
      } catch {
        finish(new Error('wake 响应不是 JSON'))
      }
    })
    sock.on('error', (error) => finish(error))
    sock.on('end', () => { if (!settled) finish(new Error('socket 在收到响应前关闭')) })
  })
}

async function waitForPolling(timeout) {
  const started = nowMs()
  while (nowMs() - started <= timeout) {
    const h = await health(Math.min(3000, timeout))
    if (h?.polling) return { ms: nowMs() - started, health: h }
    await sleep(100)
  }
  throw new Error(`等待 polling 超时（${timeout}ms）`)
}

async function waitForOffline(timeout) {
  const started = nowMs()
  while (nowMs() - started <= timeout) {
    const h = await health()
    if (!h.online && !h.polling) return h
    await sleep(1000)
  }
  throw new Error(`等待 Chrome 离线超时（${timeout}ms）；请先从最近任务划掉 Chrome`)
}

function readToken() {
  try {
    const tokens = JSON.parse(fs.readFileSync(TOKENS_FILE, 'utf8'))
    const now = Date.now()
    for (const [token, meta] of Object.entries(tokens)) {
      if (!token) continue
      if (typeof meta?.exp === 'number' && meta.exp <= now) continue
      return token
    }
  } catch { /* absent tokens file */ }
  return null
}

async function extensionRpc(command) {
  const token = readToken()
  if (!token) throw new Error('没有可用的桥接配对令牌')
  const started = nowMs()
  const response = await httpJson({
    method: 'POST',
    path: '/rpc',
    headers: { 'content-type': 'application/json', 'x-bb-token': token },
    body: JSON.stringify({ cmd: command, args: {}, timeout: Math.min(TIMEOUT, 90000) }),
    timeout: Math.max(15000, TIMEOUT + 5000),
  })
  const out = response.json || {}
  return {
    ok: out.ok === true,
    code: out.code || null,
    error: out.ok === true ? null : (out.error || `HTTP ${response.status}`),
    ms: nowMs() - started,
  }
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') { out.help = true; continue }
    if (!arg.startsWith('--')) throw new Error(`未知参数：${arg}`)
    const key = arg.slice(2)
    if (key === 'cold') { out.cold = true; continue }
    const value = argv[++i]
    if (value === undefined) throw new Error(`${arg} 缺少值`)
    out[key] = value
  }
  return out
}

let failed = false
try {
  if (COLD) {
    if (WAIT_OFFLINE > 0) {
      console.log(`等待 Chrome 离线（最多 ${WAIT_OFFLINE}ms）…`)
      await waitForOffline(WAIT_OFFLINE)
    }
    const h = await health()
    if (h.online || h.polling) {
      throw new Error('开始前 Chrome 仍在线；请先划掉 Chrome，或加 --wait-offline')
    }
  }
  for (let i = 1; i <= RUNS; i++) {
    const before = await health()
    console.log(`[${i}/${RUNS}] 初始: online=${before.online} polling=${before.polling} ext=${before.extName || '-'}`)
    const wakeStarted = nowMs()
    const wake = await wakeSocket()
    console.log(`  wake: ok, ${wake.ms}ms`)
    const polling = await waitForPolling(TIMEOUT)
    console.log(`  连通: polling=true, ${nowMs() - wakeStarted}ms（自发送 wake 起）`)
    if (COMMAND) {
      const rpc = await extensionRpc(COMMAND)
      if (!rpc.ok) {
        failed = true
        console.log(`  命令 ${COMMAND}: 失败 ${rpc.code || ''} ${rpc.error || ''}`.trimEnd())
      } else {
        console.log(`  命令 ${COMMAND}: ok, ${rpc.ms}ms`)
      }
    }
  }
  console.log(failed ? '结果：失败' : '结果：通过')
  process.exit(failed ? 1 : 0)
} catch (error) {
  console.error(`结果：失败 — ${error?.message || error}`)
  process.exit(1)
}
