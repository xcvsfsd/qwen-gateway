// QwenWork Gateway — 千问办公 → OpenAI 兼容网关
// 基于 tianyn1990/qwenwork-magpie (MIT) 的 lib/ 实现，去掉 Magpie 宿主依赖，改为独立服务 + 管理后台。
import http from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, statSync, openSync, closeSync } from 'node:fs'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { GATEWAY, MODELS, FALLBACK_VERSION, FALLBACK_RELEASE, registerCatalogModel } from './lib/constants.mjs'
import { fetchCatalog } from './lib/catalog-sync.mjs'
import { startLogin, pollLogin, finishLogin, getAccount, renewAuth, quotaForMagpie } from './lib/account.mjs'
import { chatResponse } from './lib/chat.mjs'
import { prepareQwenworkInfer } from './lib/wasm.mjs'
import { deriveMachineId, deviceProfile, newSalt } from './lib/fingerprint.mjs'
import { fetchBalance, fetchWallets, today } from './lib/earn.mjs'
import { ProviderError, errorResponse, redact } from './lib/errors.mjs'
import {
  createModelCooldowns, pickAccount as pickAccountFor, finalError,
} from './lib/cooldown.mjs'
import { costOf, priceOf, sessionCost, windowCost, DEFAULT_FX, FX_URL, FX_TTL_MS, creditCnyOf } from './lib/pricing.mjs'
import { judgeCache, rememberFingerprint, prefixFingerprint, roughTokens } from './lib/cache-guard.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const DATA = path.join(ROOT, 'data')
const STATE_FILE = path.join(DATA, 'state.json')
const LOG_FILE = path.join(DATA, 'logs.jsonl')
const WASM_FILE = process.env.QWENWORK_WASM_PATH || path.join(ROOT, 'qoder_auth_wasm_bg.wasm')
const PORT = Number(process.env.PORT || 4021)

// 对外模型名 = 上游键（1:1）。以客户端「模型设置」实测 13 个为准（2026-12-10）：
// qwen4-max / qwen3.8-max-preview / qwen3.8-flash / minimax-m4 / step-5 / glm-5.4 /
// ling-3.1-flash / deepseek-flash / deepseek-v4-pro / glm-5.3 / glm-5.3-flash /
// kimi-k3.1-pro / minimax-m3.1-flash。旧别名（qwen3.8max/qwenwork-*/flash/pro/
// deepseek-v4.1-flash/step-5-preview 等）已删，误调回 400 并列出可用名。
// 目录同步只会追加官方新增键，不会复活旧别名。
const PUBLIC_MODELS = {
  'qwen4-max': 'qwen4-max',
  'qwen3.8-max-preview': 'qwen3.8-max-preview',
  'qwen3.8-flash': 'qwen3.8-flash',
  'minimax-m4': 'minimax-m4',
  'step-5': 'step-5',
  'glm-5.4': 'glm-5.4',
  'ling-3.1-flash': 'ling-3.1-flash',
  'deepseek-flash': 'deepseek-flash',
  'deepseek-v4-pro': 'deepseek-v4-pro',
  'glm-5.3': 'glm-5.3',
  'glm-5.3-flash': 'glm-5.3-flash',
  'kimi-k3.1-pro': 'kimi-k3.1-pro',
  'minimax-m3.1-flash': 'minimax-m3.1-flash',
}
// 大小写不敏感解析：上游调用常用 Qwen3.8-Max 这种写法
const PUBLIC_LOWER = new Map(Object.keys(PUBLIC_MODELS).map(k => [k.toLowerCase(), k]))
function resolveModel(name) {
  if (!name || typeof name !== 'string') return null
  if (PUBLIC_MODELS[name]) return { publicModel: name, upstream: PUBLIC_MODELS[name] }
  const hit = PUBLIC_LOWER.get(name.trim().toLowerCase())
  return hit ? { publicModel: hit, upstream: PUBLIC_MODELS[hit] } : null
}

mkdirSync(DATA, { recursive: true })

// ---------- 存储 ----------
function loadState() {
  if (!existsSync(STATE_FILE)) return { accounts: [], keys: [], settings: {}, primaryId: null }
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    return { accounts: s.accounts ?? [], keys: s.keys ?? [], settings: s.settings ?? {}, primaryId: s.primaryId ?? null }
  } catch { return { accounts: [], keys: [], settings: {}, primaryId: null } }
}
let state = loadState()
function saveState() {
  const tmp = STATE_FILE + '.tmp'
  writeFileSync(tmp, JSON.stringify(state, null, 2))
  writeFileSync(STATE_FILE, readFileSync(tmp))
}
function log(entry) {
  try { appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n') } catch {}
}

// 本机管理页不设密码：服务只绑 127.0.0.1，能连上本机的人本来就能看 token 文件。

// ---------- 签名组件 ----------
function runtimeInfo() {
  if (!existsSync(WASM_FILE)) return { ok: false, error: `未找到签名组件：${WASM_FILE}` }
  const st = statSync(WASM_FILE)
  const bytes = readFileSync(WASM_FILE)
  return {
    ok: true,
    wasmPath: WASM_FILE,
    version: process.env.QWENWORK_CLIENT_VERSION || FALLBACK_VERSION,
    releaseVersion: process.env.QWENWORK_RELEASE_VERSION || FALLBACK_RELEASE,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: st.size,
  }
}

// ---------- 工具 ----------
const json = (res, code, body) => {
  const buf = Buffer.from(JSON.stringify(body))
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store' })
  res.end(buf)
}
const text = (res, code, body, type = 'text/plain; charset=utf-8') => {
  const buf = Buffer.from(body)
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store' })
  res.end(buf)
}
async function readBody(req, limit = 32 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new ProviderError('请求体过大', 413)
    chunks.push(c)
  }
  const raw = Buffer.concat(chunks).toString('utf8')
  if (!raw) return {}
  try { return JSON.parse(raw) } catch { throw new ProviderError('请求体不是有效 JSON', 400) }
}
// 积分 → 人民币：按套餐把「月费 ÷ 当月积分」折出来。
// 积分不是 token 计价的（按任务复杂度扣），只能用买它的价格折算，
// 这样账号卡上的钱和会话卡上的钱才是同一个口径。
const creditCny = a => creditCnyOf(a?.plan)
const creditsToCny = (a, v) => (v == null ? null : Math.round(Number(v) * creditCny(a) * 1e4) / 1e4)

const publicAccount = a => ({
  id: a.id, email: a.email, name: a.name, uid: a.uid, plan: a.plan,
  organizationId: a.organizationId, status: a.status, quota: a.quota ?? null,
  // 换算后的金额，面板直接显示，避免前端再算一遍导致口径漂移
  creditCnyPerUnit: creditCny(a),
  quotaCny: a.quota ? {
    remaining: creditsToCny(a, a.quota.remaining),
    used: creditsToCny(a, a.quota.used),
    total: creditsToCny(a, a.quota.total),
  } : null,
  createdAt: a.createdAt, lastRefresh: a.lastRefresh, accessExpires: a.accessExpires,
  refreshExpires: a.refreshExpires, hasRefresh: !!a.refresh,
  balance: a.balance ?? null, wallets: a.wallets ?? null,
  fingerprint: {
    machineId: a.machineId ? `${a.machineId.slice(0, 8)}…${a.machineId.slice(-4)}` : '',
    platform: a.device?.platform ?? '', arch: a.device?.arch ?? '',
    version: a.device?.version ?? '', release: a.device?.releaseVersion ?? '',
    saltRot: a.fpRotated ?? 0,
  },
})

// ---------- 设备指纹（参考 WB 反代：一账号一台固定设备，可换指纹） ----------
function ensureDevice(acc) {
  const rt = runtimeInfo()
  if (!acc.fpSalt) acc.fpSalt = newSalt()
  const base = acc.device && acc.device.platform ? acc.device : deviceProfile(acc.uid)
  // 平台/架构一期固定（等于「这台机器没变」），客户端版本永远跟运行时一致
  acc.device = { ...base, version: rt.version, releaseVersion: rt.releaseVersion }
  const derived = deriveMachineId(acc.uid, acc.fpSalt)
  // 登录时拿到的 machineId 不动（可能已绑在 refresh token 上），只补缺失的
  if (!acc.machineId) acc.machineId = derived
  return acc
}
function rotateFingerprint(acc) {
  acc.fpSalt = newSalt()
  acc.fpRotated = (acc.fpRotated ?? 0) + 1
  acc.device = null
  ensureDevice(acc)
  acc.machineId = deriveMachineId(acc.uid, acc.fpSalt)
  return acc
}

// ---------- 领取已下线 ----------
// prod 主栈没有每日领取接口（claimDaily 实测 404，两个号都是 unsupported），
// 领取按钮/定时/后端接口全部删除，只保留余额查询（fetchBalance/fetchWallets）。

// 账号可派单状态：额度真实耗尽 / 低于上游预扣线，都算不可用（选号直接跳过）
function accountStatus(q) {
  if (q?.exceeded) return 'quota_exhausted'
  const rem = q?.remaining
  if (typeof rem === 'number' && rem < QUOTA_RESERVE) return 'quota_low'
  return 'ok'
}

// ---------- 账号刷新 ----------
async function refreshAccount(acc, { force = false } = {}) {
  const rt = runtimeInfo()
  if (!rt.ok) throw new ProviderError(rt.error, 503)
  const now = Date.now()
  if (acc.accessExpires && acc.accessExpires - now < 5 * 60 * 1000 && acc.refresh) {
    const next = await renewAuth(acc, rt)
    Object.assign(acc, next)
  }
  const ctx = await getAccount(acc, rt)
  const q = ctx.quota ?? {}
  // 上游余额有「预扣冻结」：请求进行中会把一笔（实测 ~5）划进 freeze_credit，
  // balance 与 account-context 的 remaining 同步降低，结算后再退回。
  // 因此真实的可用额度 = balance + freeze_credit；只读 remaining 会在请求中
  // 采到偏低的数，下一次刷新又涨回去（看起来「越用越多」）。
  const bal = await fetchBalance(acc).catch(() => null)
  if (bal) acc.balance = bal
  const frozen = typeof bal?.freeze === 'number' ? bal.freeze : 0
  const available = typeof bal?.balance === 'number' ? +(bal.balance + frozen).toFixed(4)
    : (typeof q.remaining === 'number' ? q.remaining : null)
  acc.quota = {
    remaining: available,
    total: typeof q.total === 'number' ? q.total : null,
    used: typeof q.used === 'number' ? q.used : null,
    frozen: frozen > 0 ? +frozen.toFixed(4) : 0,
    exceeded: q.exceeded === true || (typeof available === 'number' && available <= 0),
  }
  // 上游只给 remaining，不给 used/total（个人版一贯如此）：本地按
  // “今日首次剩余 - 当前剩余”推算今日已用，只做展示用，不影响额度判断；
  // 领取/到账导致剩余上涨时基线跟涨跨天自动重设。
  try {
    const day = today()
    if (!acc.usageDaily || acc.usageDaily.date !== day) acc.usageDaily = { date: day, baseline: null, used: 0 }
    const rem = acc.quota.remaining
    if (typeof rem === 'number') {
      if (typeof acc.usageDaily.baseline !== 'number') acc.usageDaily.baseline = rem
      else if (rem > acc.usageDaily.baseline) acc.usageDaily.baseline = rem
      acc.usageDaily.used = Math.max(0, +(acc.usageDaily.baseline - rem).toFixed(4))
      acc.quota.total = acc.usageDaily.baseline
      acc.quota.used = acc.usageDaily.used
    }
  } catch {}
  acc.plan = ctx.plan?.name ?? acc.plan ?? ''
  acc.status = accountStatus(acc.quota)
  // 钱包明细：/user/wallets，失败不影响刷新结果
  const ws = await fetchWallets(acc).catch(() => null)
  if (ws) acc.wallets = ws
  acc.lastRefresh = now
  saveState()
  return acc
}

// 面板自动刷新余额的节流：默认 20 秒内最多打一次上游，多开标签也只打一次。
const QUOTA_TOUCH_MS = Math.max(10000, Number(process.env.QW_PANEL_QUOTA_MS || 60000))
let quotaTouch = { at: 0, inflight: null }

async function touchQuota() {
  const now = Date.now()
  if (quotaTouch.inflight) return quotaTouch.inflight
  if (now - quotaTouch.at < QUOTA_TOUCH_MS) return null
  quotaTouch.at = now
  quotaTouch.inflight = (async () => {
    const out = []
    for (const acc of state.accounts) {
      try { if (await refreshQuota(acc)) out.push(acc.name || acc.id) } catch {}
    }
    if (out.length) saveState()
    return out
  })().finally(() => { quotaTouch.inflight = null })
  return quotaTouch.inflight
}

// 只刷余额（一个上游请求）：面板每 20 秒用它让账号卡自动动起来。
// 不做 account-context / wallets，不换令牌，代价最小。
async function refreshQuota(acc) {
  const bal = await fetchBalance(acc).catch(() => null)
  if (!bal) return false
  acc.balance = bal
  const frozen = typeof bal.freeze === 'number' ? bal.freeze : 0
  const available = typeof bal.balance === 'number' ? +(bal.balance + frozen).toFixed(4) : null
  if (available === null) return false
  const q = { ...(acc.quota ?? {}) }
  q.remaining = available
  q.frozen = frozen > 0 ? +frozen.toFixed(4) : 0
  q.exceeded = available <= 0
  try {
    const day = today()
    if (!acc.usageDaily || acc.usageDaily.date !== day) acc.usageDaily = { date: day, baseline: null, used: 0 }
    if (typeof acc.usageDaily.baseline !== 'number') acc.usageDaily.baseline = available
    else if (available > acc.usageDaily.baseline) acc.usageDaily.baseline = available
    acc.usageDaily.used = Math.max(0, +(acc.usageDaily.baseline - available).toFixed(4))
    q.total = acc.usageDaily.baseline
    q.used = acc.usageDaily.used
  } catch {}
  acc.quota = q
  acc.status = accountStatus(q)
  acc.lastRefresh = Date.now()
  return true
}

// ---------- 授权流程（内存态） ----------
const flows = new Map()

// ---------- 令牌 ----------
function checkKey(authHeader) {
  const raw = (authHeader || '').replace(/^Bearer\s+/i, '').trim()
  if (!raw) return null
  const k = state.keys.find(x => x.key === raw)
  if (!k) return null
  if (k.disabled) return null
  k.lastUsed = Date.now()
  k.requests = (k.requests ?? 0) + 1
  return k
}

// ---------- 业务：OpenAI 端点 ----------
// ---------- 重试策略（类比 WB：换号重试 + 首字节超时 + 流式空闲超时） ----------
const MAX_RETRIES = Number(process.env.QW_MAX_RETRIES || 2)               // 首次之外的额外尝试次数
const HEADER_TIMEOUT = Number(process.env.QW_HEADER_TIMEOUT_MS || 45000)  // 首字节超时
const STREAM_IDLE = Number(process.env.QW_STREAM_IDLE_MS || 60000)        // 流式空闲超时
// 429 的冷却时长：只冷却「该账号 × 该上游模型」，不把整个账号标成额度耗尽。
// 上游对单档位的限流与「账号积分用尽」是两件事，后者由 refreshAccount 的 quota 判定。
const MODEL_COOLDOWN_MS = Number(process.env.QW_MODEL_COOLDOWN_MS || 60000)
// 上游预扣线：一次请求进行中会冻结约 5 积分（实测 4.9994）。
// 剩余低于这个数时上游对所有模型统一回 402「Error in upstream response」，
// 表面上「还有余额」其实一个请求都发不出去，所以选号阶段就要跳过。
// 阈值留 0.05 余量，抵消结算后的零星到账。
const QUOTA_RESERVE = Number(process.env.QW_QUOTA_RESERVE || 5.05)
const modelCooldowns = createModelCooldowns({ defaultMs: MODEL_COOLDOWN_MS })
const sleep = ms => new Promise(r => setTimeout(r, ms))

// 有效主力：手动指定的优先（面板点击账号名切换），不可用时回落到列表顺序第一个可用
function usableAccount(a) {
  return a && a.access && !a.claimOnly && a.status !== 'quota_exhausted' && a.status !== 'quota_low'
}

function effectivePrimary() {
  const manual = state.primaryId ? state.accounts.find(a => a.id === state.primaryId) : null
  if (usableAccount(manual)) return manual
  return state.accounts.find(usableAccount) || null
}

function pickAccount(exclude = new Set(), model = '') {
  // 手动主力排到最前，冷却/重试排除仍由 pickAccountFor 处理
  const manual = state.primaryId ? state.accounts.find(a => a.id === state.primaryId) : null
  const ordered = manual ? [manual, ...state.accounts.filter(a => a.id !== manual.id)] : state.accounts
  return pickAccountFor(ordered, { exclude, model, cooldowns: modelCooldowns })
}

// 首字节超时：真正中断底层 fetch，而不是只在表面 reject
async function upstreamWithTimeout(body, acc, rt) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('header timeout')), HEADER_TIMEOUT)
  try {
    return await chatResponse(body, acc, rt, { signer: prepareQwenworkInfer, signal: ctrl.signal })
  } catch (e) {
    if (ctrl.signal.aborted) throw new ProviderError(`千问办公 ${Math.round(HEADER_TIMEOUT / 1000)}s 未返回首字节`, 504, 'upstream_timeout')
    throw e
  } finally { clearTimeout(timer) }
}

// 流式读一帧，带空闲超时（对应 WB 的 stream idle timeout）
async function readWithTimeout(reader) {
  let timer
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new ProviderError(`千问办公流式 ${Math.round(STREAM_IDLE / 1000)}s 无数据`, 504, 'stream_idle_timeout')), STREAM_IDLE) })
    ])
  } finally { clearTimeout(timer) }
}

// 服务异常时诊断：请求失败（尤其是 402/403/额度类）说明我们对这个号的余额认知
// 可能已经过期，这时才去上游查一次真实余额，把结论记下来给面板看。
//
// 为什么放在失败后而不是请求前：请求前补刷是「每轮都赌一次准确度」，空转多；
// 失败后补刷只在真出问题时发生，既能查清原因，又不制造无谓的探测。
const DIAG_COOLDOWN_MS = Math.max(0, Number(process.env.QW_DIAG_COOLDOWN_MS || 60 * 1000))
const diagAt = new Map()   // accId -> 上次诊断时间，避免一个号连续失败时反复查
let lastDiagnosis = null   // 面板据此提示「上次异常的原因」

// 哪些错误值得花一次上游请求去确认余额
function worthDiagnosing(status, message) {
  if (status === 402 || status === 403) return true
  return /额度|积分|余额|quota|balance|insufficient|exceed/i.test(String(message || ''))
}

async function diagnoseOnFailure(acc, status, message, model) {
  if (!acc || !worthDiagnosing(status, message)) return null
  const now = Date.now()
  if (now - (diagAt.get(acc.id) || 0) < DIAG_COOLDOWN_MS) return null
  diagAt.set(acc.id, now)
  const before = acc.quota?.remaining ?? null
  let after = null, err = null
  try {
    await refreshAccount(acc, { force: true })
    after = acc.quota?.remaining ?? null
  } catch (e) {
    err = redact(e.message || String(e))
  }
  const diag = {
    at: new Date().toISOString(),
    account: acc.name || acc.email || acc.id,
    model,
    status,
    error: String(message || '').slice(0, 200),
    before, after, refreshError: err,
    // 结论文案：让人一眼知道「是没额度了」还是「余额够但上游拒绝」
    verdict: err ? 'refresh_failed'
      : (after != null && after < QUOTA_RESERVE) ? 'quota_low'
      : (after != null && before != null && after < before - 0.5) ? 'quota_dropped'
      : 'quota_ok',
  }
  lastDiagnosis = diag
  log({ type: 'diagnose', ...diag })
  // 余额确实低于预扣线：立刻把状态标对，后续选号会跳过它
  if (diag.verdict === 'quota_low' && acc.status !== 'quota_exhausted') {
    acc.status = 'quota_low'
    saveState()
  }
  return diag
}

// 单次尝试：拿到响应就转发；开始写字节后置标，供上层判断能否重试。
//
// 请求前**不再补刷余额**：选号用的是 state.json 里现有的额度（可能陈旧），
// 旧了就旧了——宁可偶尔选到一个没额度的号、由上游 402 拒绝，也不为了「选号更准」
// 在每轮请求前多打一次上游。风控风险优先于这点准确度。
// 真正需要查余额的场景是「服务异常」，那由 handleChat 的失败分支触发（见 diagnoseOnFailure）。
async function serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started) {
  const upstream = await upstreamWithTimeout(body, acc, rt)
  const headers = Object.fromEntries(upstream.headers.entries())
  headers['X-Gateway-Account'] = acc.name || acc.email || acc.uid
  headers['X-Gateway-Attempts'] = String(res._qwAttempts || 1)
  delete headers['content-length']
  const rename = (buf) => Buffer.from(
    buf.toString('utf8')
      .replaceAll(`"model":"${upstreamModel}"`, `"model":"${publicModel}"`)
      .replaceAll(`"model": "${upstreamModel}"`, `"model": "${publicModel}"`)
  )
  res.writeHead(upstream.status, headers)
  res._qwStarted = true
  if (upstream.body) {
    const reader = upstream.body.getReader()
    try {
      while (true) {
        const { value, done } = await readWithTimeout(reader)
        if (done) break
        res.write(rename(Buffer.from(value)))
      }
    } finally { res.end() }
  } else res.end()
  // 不再逐条记账：上游只给 remaining，差值既含并发噪声也含赠送到账，算不准。
  log({ type: 'chat', key: key.name, account: acc.email || acc.uid, model: publicModel, stream: !!body.stream, ms: Date.now() - started, status: upstream.status, attempts: res._qwAttempts || 1 })
}

function readSessionId(req) {
  return req.headers['x-opencode-session-id'] || req.headers['x-opencode-session'] || ''
}

async function handleChat(req, res, key) {
  let body = await readBody(req)
  const hit = resolveModel(body?.model)
  if (!hit) {
    return json(res, 400, { error: { message: `模型 ${body?.model} 不存在，可用模型：${Object.keys(PUBLIC_MODELS).join(', ')}`, type: 'invalid_request_error' } })
  }
  const { publicModel, upstream: upstreamModel } = hit
  body = { ...body, model: upstreamModel }
  const rt = runtimeInfo()
  if (!rt.ok) return json(res, 503, { error: { message: rt.error, type: 'provider_unavailable' } })

  // ---- 大会话缓存失效拦截 ----
  const sessionId = readSessionId(req)
  if (sessionId) refreshCompactionMark(sessionId)
  if (CACHE_GUARD_MODE !== 'off' && CACHE_GUARD_MIN_TOKENS > 0) {
    const verdict = judgeCache({
      body: { messages: body?.messages },
      sessions: cacheSessions,
      sessionId,
      model: upstreamModel,
      minTokens: CACHE_GUARD_MIN_TOKENS,
      windowMs: CACHE_GUARD_WINDOW_MS,
      now: Date.now(),
      pricePerKToken: priceCnyPerK(publicModel),
    })
    if (verdict.block) {
      cacheGuardHits++
      const est = verdict.estCny != null ? `约 ${verdict.estCny.toFixed(3)} 元` : '全价'
      const msg = `检测到大会话缓存已失效（${Math.round(verdict.tokens / 1000)}K token 前缀变了），` +
        `这一轮会按全价计费（${est}），已按设置中止。` +
        `若这是压缩后或换了话题的正常情况，把 QW_CACHE_GUARD 设为 warn 后重启网关再试。`
      cacheGuardLast = {
        at: new Date().toISOString(), atMs: Date.now(), session: sessionId, model: publicModel,
        tokens: verdict.tokens, estCny: verdict.estCny, message: msg,
      }
      log({ type: 'cache_guard_block', key: key.name, model: publicModel, session: sessionId.slice(-8),
        tokens: verdict.tokens, est: verdict.estCny, mode: CACHE_GUARD_MODE })
      if (CACHE_GUARD_MODE === 'block') {
        // 关键：拦截时也要更新指纹并清掉压缩标记。
        // 否则同一份前缀会一直被拦（每次都比对到"上一轮保存的旧指纹"），
        // 用户重试多少次都过不去，等于把会话彻底堵死。
        rememberFingerprint(cacheSessions, sessionId, verdict.fp, upstreamModel, verdict.tokens, Date.now())
        return json(res, 409, { error: { message: msg, type: 'cache_stale', code: 'cache_stale',
          tokens: verdict.tokens, est_cny: verdict.estCny } })
      }
      // warn 模式：照常发，只是记下提示
    }
    if (verdict.fp) rememberFingerprint(cacheSessions, sessionId, verdict.fp, upstreamModel, verdict.tokens, Date.now())
  }

  const started = Date.now()
  const tried = new Set()
  let lastErr = null

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const acc = body?.accountId
      ? state.accounts.find(a => a.id === body.accountId)
      : pickAccount(tried, upstreamModel)
    if (!acc) break
    tried.add(acc.id)
    res._qwAttempts = attempt + 1
    res._qwStarted = false
    try {
      await serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started)
      // 出字即证明这个「账号 × 模型」可用：清掉可能残留的冷却，避免成功后被旧冷却挡住
      modelCooldowns.clear(acc.id, upstreamModel)
      return
    } catch (error) {
      const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '千问办公连接失败'), 503)
      lastErr = e
      // 已经向客户端吐过内容，再重试会重复输出，直接收尾
      if (res._qwStarted || res.headersSent) { res.end(); return }
      const retryable = e.status >= 500 || e.status === 429 || e.status === 401 || e.status === 402
      if (!retryable || attempt >= MAX_RETRIES) break
      log({ type: 'retry', key: key.name, account: acc.email || acc.uid, model: publicModel, attempt: attempt + 1, error: e.message })
      // 401：先续期再试
      if (e.status === 401) { await refreshAccount(acc, { force: true }).catch(() => {}) }
      // 429/402：只冷却「这个账号 × 这个上游模型」，不再把整号标成 quota_exhausted。
      // 402（如主号 step-5 额度见底）同样只冷却是号内其它模型不受影响，
      // 且靠重试链自动切到下一个可用账号；冷却到期后自动回探恢复。
      // 旧行为（acc.status='quota_exhausted'）会让 pickAccount 永久排除该号，
      // 单档位限流即演变成整站 503，且状态要等下次余额刷新才复位。
      if (e.status === 429 || e.status === 402) {
        modelCooldowns.note(acc.id, upstreamModel)
        log({ type: 'model_cooldown', key: key.name, account: acc.email || acc.uid, model: publicModel, upstream: upstreamModel, ms: MODEL_COOLDOWN_MS, error: e.message })
      }
      // 异常时去查一次真实余额，把「到底是没额度还是别的原因」弄明白。
      // 只在失败路径触发，且每号每分钟最多一次（DIAG_COOLDOWN_MS）。
      await diagnoseOnFailure(acc, e.status, e.message, publicModel)
      await sleep(Math.min(2000, 500 * (attempt + 1)))
    }
  }

  const e = finalError(lastErr, state.accounts,
    { model: upstreamModel, modelLabel: publicModel, cooldowns: modelCooldowns })
  log({ type: 'chat_error', key: key.name, model: publicModel, ms: Date.now() - started, error: e.message })
  if (!res.headersSent) {
    const r = errorResponse(e)
    json(res, e.status, await r.json())
  } else res.end()
}

// ---------- 模型代理层（muse-proxy，127.0.0.1:8788）----------
// 只做只读聚合 + 两个运维动作，代理本身仍是独立进程（重写运行时代价大）。
const MUSE_BASE = process.env.MUSE_PROXY_BASE || 'http://127.0.0.1:8788'
// WorkBuddy 网关（CodeBuddy 国内版）：go 订阅线 step-5 的另一条后端。
// 和 QW 一样用积分，但单价/耐用度不同，面板上可以点着切换。
const WB_BASE = process.env.WB_GATEWAY_BASE || 'http://127.0.0.1:8789'
let wbCache = { at: 0, data: null }

async function wbInfo() {
  if (wbCache.data && Date.now() - wbCache.at < 3000) return wbCache.data
  let info
  try {
    const r = await fetch(WB_BASE + '/health', { signal: AbortSignal.timeout(3000) })
    const j = await r.json()
    info = {
      ok: j.status === 'ok',
      base: WB_BASE,
      authenticated: j.authenticated === true,
      tokenValid: j.token_valid === true,
      uptime: j.uptime_seconds ?? null,
      rate: j.rate_limiter || null,
    }
  } catch (e) {
    info = { ok: false, base: WB_BASE, error: redact(e.message || String(e)) }
  }
  wbCache = { at: Date.now(), data: info }
  return info
}

// 会话标题：面板需要「这条请求属于哪个会话」，而 OpenCode 的 x-opencode-session-id
// 是一串 ses_xxx。标题只在会话库里有，且几乎不变，所以按 id 缓存，命中就不查库。
const sessionTitles = new Map()
const SESSION_TITLE_MISS_MS = 60 * 1000
const sessionMissAt = new Map()

// 会话累计 token（按模型分组），面板组头的总价用它。
// 缓存 30 秒：库是只读查询，几十毫秒，但没必要每秒都算一遍。
const sessionTotals = new Map() // id -> { at, byModel }
const SESSION_TOTALS_MS = 30 * 1000

function lookupSessionTotals(ids) {
  const want = [...new Set(ids.filter(Boolean))].filter(id => {
    const c = sessionTotals.get(id)
    return !c || Date.now() - c.at > SESSION_TOTALS_MS
  })
  if (!want.length) return
  let db = null
  try {
    db = new DatabaseSync(OC_DB, { readOnly: true })
    // 一次查全部要的会话。用 json_extract 在库内聚合，比拉出几万行再算快得多。
    // assistant 与 compaction 都计费：压缩本身也是一次完整补全，漏掉会少算一大截
    // （实测某个会话压缩 12 次、占 2.5M 未命中）。
    const ph = want.map(() => '?').join(',')
    const rows = db.prepare(`
      select session_id,
             json_extract(data,'$.model.id') as model,
             sum(coalesce(json_extract(data,'$.tokens.input'),0)) as miss,
             sum(coalesce(json_extract(data,'$.tokens.cache.read'),0)) as hit,
             sum(coalesce(json_extract(data,'$.tokens.cache.write'),0)) as cw,
             sum(coalesce(json_extract(data,'$.tokens.output'),0)
                 + coalesce(json_extract(data,'$.tokens.reasoning'),0)) as out
      from session_message
      where type in ('assistant','compaction') and session_id in (${ph})
      group by session_id, model
    `).all(...want)
    const acc = new Map()
    for (const r of rows) {
      if (!r.model) continue
      let m = acc.get(r.session_id)
      if (!m) { m = {}; acc.set(r.session_id, m) }
      m[r.model] = { miss: r.miss || 0, hit: r.hit || 0, out: r.out || 0, write: r.cw || 0 }
    }
    // 「今天」口径：同一批会话，只统计今天 00:00 之后落库的记录。
    // 用库里的 time_created（毫秒），按本机时区算当天起点，和面板上的日期一致。
    const dayStart = new Date()
    dayStart.setHours(0, 0, 0, 0)
    const dayRows = db.prepare(`
      select session_id,
             json_extract(data,'$.model.id') as model,
             sum(coalesce(json_extract(data,'$.tokens.input'),0)) as miss,
             sum(coalesce(json_extract(data,'$.tokens.cache.read'),0)) as hit,
             sum(coalesce(json_extract(data,'$.tokens.cache.write'),0)) as cw,
             sum(coalesce(json_extract(data,'$.tokens.output'),0)
                 + coalesce(json_extract(data,'$.tokens.reasoning'),0)) as out
      from session_message
      where type in ('assistant','compaction') and time_created >= ?
        and session_id in (${ph})
      group by session_id, model
    `).all(dayStart.getTime(), ...want)
    const dayAcc = new Map()
    for (const r of dayRows) {
      if (!r.model) continue
      let m = dayAcc.get(r.session_id)
      if (!m) { m = {}; dayAcc.set(r.session_id, m) }
      m[r.model] = { miss: r.miss || 0, hit: r.hit || 0, out: r.out || 0, write: r.cw || 0 }
    }
    const now = Date.now()
    for (const id of want) {
      sessionTotals.set(id, {
        at: now,
        byModel: acc.get(id) || {},
        dayByModel: dayAcc.get(id) || {},
      })
    }
  } catch {
    // 库忙/不存在：这一轮先不给总价，面板显示「—」，下一轮再试
  } finally {
    try { db?.close() } catch {}
  }
}

function lookupSessionTitles(ids) {
  const want = [...new Set(ids.filter(Boolean))].filter(id => {
    if (sessionTitles.has(id)) return false
    const last = sessionMissAt.get(id) || 0
    return Date.now() - last > SESSION_TITLE_MISS_MS
  })
  if (!want.length) return
  let db = null
  try {
    db = new DatabaseSync(OC_DB, { readOnly: true })
    const stmt = db.prepare('select title, slug, directory from session_v2 where id = ?')
    for (const id of want) {
      let row = null
      try { row = stmt.get(id) } catch {}
      if (row && row.title) sessionTitles.set(id, row.title)
      else sessionMissAt.set(id, Date.now())
    }
  } catch {
    // 库被占用/不存在：这轮先不标会话名，下一轮再试
    for (const id of want) sessionMissAt.set(id, Date.now())
  } finally {
    try { db?.close() } catch {}
  }
}
// ---------- OpenCode Go 额度（直连 opencode.ai 的订阅窗口）----------
// 凭据以 OpenCode 的 credential 表为准（auth.json 是旧格式，可能已过期）。
const OC_DB = process.env.OPENCODE_DB || path.join(os.homedir(), '.local/share/opencode/opencode.db')
const OC_AUTH = process.env.OPENCODE_AUTH || path.join(os.homedir(), '.local/share/opencode/auth.json')
// ---------- 大会话缓存失效拦截（prefix-guard）----------
// 思路见 lib/cache-guard.mjs：拿前缀指纹跟同会话上一轮比，判断这一轮是否注定全冷。
//
// 必要性：QW 按积分计费，一次 300K 全冷约 0.06 元，一晚上几十次就是十几块。
// 上游要流末才回传 usage，等知道没命中钱已经花了，所以只能靠前缀预测提前拦。
const CACHE_GUARD_MIN_TOKENS = Math.max(0, Number(process.env.QW_CACHE_GUARD_MIN_TOKENS || 120000))
const CACHE_GUARD_WINDOW_MS = Math.max(0, Number(process.env.QW_CACHE_GUARD_WINDOW_MS || 120 * 60 * 1000))
// 默认动作：block 拦截 / warn 只记日志与面板提示 / off 关闭
const CACHE_GUARD_MODE = String(process.env.QW_CACHE_GUARD || 'block').toLowerCase()
// 会话表：sessionId -> { fp, model, tokens, lastAt, compactAt }
const cacheSessions = new Map()
// 最近一次拦截，面板据此弹框（只保留最近一条）
let cacheGuardLast = null
let cacheGuardHits = 0

// 压缩检测：OpenCode 的压缩会写一条 type='compaction' 到 session_message。
// 压缩后前缀本来就该变、必须放行一次，否则会话直接跑不动——用户明确要求的例外。
const compactionSeen = new Map() // sessionId -> 已看到的最大 time_created
function refreshCompactionMark(sessionId) {
  if (!sessionId) return
  let db = null
  try {
    db = new DatabaseSync(OC_DB, { readOnly: true })
    const row = db.prepare(
      "select max(time_created) t from session_message where session_id = ? and type = 'compaction'"
    ).get(sessionId)
    const t = Number(row?.t) || 0
    if (!t) return
    const seen = compactionSeen.get(sessionId) || 0
    if (t > seen) {
      compactionSeen.set(sessionId, t)
      const s = cacheSessions.get(sessionId) || {}
      // 标记「刚压缩过」，让 judgeCache 放行这一轮；放过一次后由 rememberFingerprint 清掉
      cacheSessions.set(sessionId, { ...s, compactAt: Date.now() })
      log({ type: 'cache_guard_compact', session: sessionId.slice(-8), at: new Date(t).toISOString() })
    }
  } catch {
    // 库忙/不存在：这轮不做压缩放行，下一轮再试
  } finally {
    try { db?.close() } catch {}
  }
}

// 每 K token 的全价（人民币）。
// 注意：PRICES 里的单价单位是「美元 / 百万 token」，
// 所以要先除 1000 再乘汇率，否则会算成实际金额的 1000 倍。
function priceCnyPerK(publicModel) {
  const p = priceOf(publicModel)
  return p ? (p.input / 1000) * DEFAULT_FX : null
}
const GO_USAGE_URL = process.env.OPENCODE_GO_USAGE_URL || 'https://opencode.ai/zen/go/v1/usage'
const GO_QUOTA_MS = Math.max(0, Number(process.env.QW_GO_QUOTA_MS || 5 * 60 * 1000))
let goQuotaCache = { at: 0, data: null }

// 汇率：按小时缓存，取不到就沿用上一次（再不行用 DEFAULT_FX）。
// 价格是按美元标价再折算的，汇率错一点不影响量级，但不能每次请求都去拉一次。
let fxCache = { at: 0, value: DEFAULT_FX, source: 'fallback' }
async function currentFx() {
  if (fxCache.at && Date.now() - fxCache.at < FX_TTL_MS) return fxCache
  try {
    const r = await fetch(FX_URL, { signal: AbortSignal.timeout(8000) })
    const j = await r.json()
    const v = Number(j?.rates?.CNY)
    if (Number.isFinite(v) && v > 1 && v < 30) fxCache = { at: Date.now(), value: v, source: 'er-api' }
  } catch {
    // 网络断/接口挂了：保留旧值，只是不再刷新时间，下一轮还会试
    if (!fxCache.at) fxCache = { at: Date.now(), value: DEFAULT_FX, source: 'fallback' }
  }
  return fxCache
}

function openCodeGoKey() {
  try {
    const db = new DatabaseSync(OC_DB, { readOnly: true })
    try {
      const row = db.prepare("select value from credential where integration_id='opencode-go' and active=1 order by time_updated desc limit 1").get()
      if (row && row.value) {
        const v = JSON.parse(row.value)
        const k = v.key || v.token
        if (k) return k
      }
    } finally { db.close() }
  } catch {}
  try {
    const j = JSON.parse(readFileSync(OC_AUTH, 'utf8'))
    const k = j['opencode-go'] && (j['opencode-go'].key || j['opencode-go'].token)
    if (k) return k
  } catch {}
  return null
}

// 直连可能偶发断（跨境线路），失败时退回走 muse-proxy 的同一路径（它经出口代理转发）
async function fetchGoUsage(key) {
  const headers = { Accept: 'application/json', Authorization: 'Bearer ' + key, 'User-Agent': 'qw-gateway' }
  let lastErr = null
  for (const url of [GO_USAGE_URL, MUSE_BASE + '/zen/go/v1/usage']) {
    for (let i = 0; i < 2; i++) {
      try {
        const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) })
        if (!r.ok) throw new Error('HTTP ' + r.status)
        return await r.json()
      } catch (e) { lastErr = e }
    }
  }
  throw lastErr || new Error('fetch failed')
}

async function goQuota(force = false) {
  // 不加 force 时**永远**只返回缓存，哪怕已经过期。
  // 原来这里是「缓存未过期就返回」，过期就顺着往下打上游——于是刷新页面时
  // 只要距上次拉取超过 GO_QUOTA_MS，GET /admin/api/go 就会偷偷打一次上游，
  // 和「只有点按钮才查」的约定矛盾。
  // 过期由前端在卡片上标「多久前刷新」，让用户自己决定要不要点。
  if (!force) {
    if (goQuotaCache.data) return { ...goQuotaCache.data, stale: true, cachedAt: goQuotaCache.at }
    return { ok: false, stale: true, error: '还没拉取过，点「刷新」获取' }
  }
  const key = openCodeGoKey()
  if (!key) {
    goQuotaCache = { at: Date.now(), data: { ok: false, error: '未找到 opencode-go 凭据', at: Date.now() } }
    return goQuotaCache.data
  }
  try {
    const u = (await fetchGoUsage(key))?.usage || {}
    const windows = [['5h', '5 小时', u.rolling], ['week', '本周', u.weekly], ['month', '本月', u.monthly]]
      .filter(([, , w]) => w && typeof w.percent === 'number')
      .map(([id, label, w]) => ({
        id, label,
        percent: Math.max(0, Math.min(100, Number(w.percent))),
        resetAt: Date.parse(w.resetsAt) || null,
        status: w.status || '',
      }))
    if (!windows.length) throw new Error('响应里没有额度窗口')
    goQuotaCache = { at: Date.now(), data: { ok: true, windows, at: Date.now(), cachedAt: Date.now() } }
  } catch (e) {
    goQuotaCache = { at: Date.now(), data: { ok: false, error: redact(e.message || String(e)), at: Date.now() } }
  }
  return goQuotaCache.data
}

// 托管 muse-proxy：一个 systemd 单元管两个进程。
// 代理是 OpenCode 的唯一入口（8788），网关只负责拉起/重拉；健康检查以 /__health 为准。
const MUSE_BIN = process.env.MUSE_PROXY_BIN || path.join(os.homedir(), '.local/bin/muse-proxy')
const MUSE_ENV_FILE = process.env.MUSE_PROXY_ENV_FILE || path.join(os.homedir(), '.config/muse-proxy/env')
const MUSE_LOG = process.env.MUSE_PROXY_LOG || path.join(os.homedir(), '.local/share/muse-proxy.log')
let museChild = null
let museStopping = false

function readEnvFile(file) {
  const out = {}
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const t = line.trim()
      if (!t || t.startsWith('#')) continue
      const i = t.indexOf('=')
      if (i < 1) continue
      out[t.slice(0, i).trim()] = t.slice(i + 1).trim().replace(/^['"]|['"]$/g, '')
    }
  } catch {}
  return out
}

async function museUp(ms = 2000) {
  try {
    const r = await fetch(MUSE_BASE + '/__health', { signal: AbortSignal.timeout(ms) })
    return r.ok
  } catch { return false }
}

function startMuse() {
  if (museStopping || museChild) return
  if (!existsSync(MUSE_BIN)) { log({ type: 'muse_spawn', ok: false, error: '缺少 ' + MUSE_BIN }); return }
  let fd = 'ignore'
  try { fd = openSync(MUSE_LOG, 'a') } catch {}
  let child
  try {
    child = spawn(MUSE_BIN, [], { env: { ...process.env, ...readEnvFile(MUSE_ENV_FILE) }, stdio: ['ignore', fd, fd] })
  } catch (e) {
    log({ type: 'muse_spawn', ok: false, error: redact(e.message) })
    return
  }
  museChild = child
  log({ type: 'muse_spawn', pid: child.pid })
  child.on('error', e => log({ type: 'muse_spawn', ok: false, error: redact(e.message) }))
  child.on('exit', (code, signal) => {
    museChild = null
    if (fd !== 'ignore') { try { closeSync(fd) } catch {} }
    if (museStopping) return
    log({ type: 'muse_exit', code, signal })
    setTimeout(startMuse, 3000).unref()
  })
}

async function restartMuse(waitMs = 10000) {
  if (museChild) {
    museChild.kill('SIGTERM')
    for (let i = 0; i < 25 && museChild; i++) await new Promise(r => setTimeout(r, 200))
    if (museChild) museChild.kill('SIGKILL')
  }
  museStopping = false
  startMuse()
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    if (await museUp(1500)) { proxyCache = { at: 0, data: null }; clashDelay = { at: 0, value: null }; return true }
    await new Promise(r => setTimeout(r, 400))
  }
  return false
}

// 看门狗：代理没起来就补拉（systemd 只有一个单元，进程由这里托管）
setInterval(async () => {
  if (museStopping || museChild) return
  if (!(await museUp(2000))) startMuse()
}, 15000).unref()

let proxyCache = { at: 0, data: null }
let clashDelay = { at: 0, value: null }

async function museGet(path, ms = 3000) {
  const r = await fetch(MUSE_BASE + path, { signal: AbortSignal.timeout(ms) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}

async function proxyInfo() {
  if (proxyCache.data && Date.now() - proxyCache.at < 800) return proxyCache.data
  let info
  try {
    const h = await museGet('/__health')
    if (!clashDelay.value || Date.now() - clashDelay.at > 60000) {
      try {
        const r = await fetch(MUSE_BASE + '/__clash-delay', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
          signal: AbortSignal.timeout(8000),
        })
        const j = await r.json()
        if (r.ok && typeof j.delay_ms === 'number') clashDelay = { at: Date.now(), value: { ms: j.delay_ms, node: j.node || '' } }
      } catch {}
    }
    const t = h.traffic || {}
    // 先把会话 id 批量补上标题与累计用量（查不到的下一轮再试，不阻塞本次响应）
    const sessionIds = (h.requests?.recent || []).map(r => r.session)
    lookupSessionTitles(sessionIds)
    lookupSessionTotals(sessionIds)
    const fx = (await currentFx()).value
    info = {
      ok: true,
      base: MUSE_BASE,
      upstream: h.upstream || '',
      proxy: h.proxy || '',
      node: h.autoswitch?.now || '',
      nodeBlocked: !!h.autoswitch?.now_blocked,
      delayMs: clashDelay.value?.ms ?? null,
      traffic: { up: t.up_bytes || 0, down: t.down_bytes || 0, rate: (t.up_rate || 0) + (t.down_rate || 0) },
      active: (h.requests?.active || []).length,
      preflight: h.preflight ? { ok: h.preflight.ok, failures: h.preflight.failures || 0, lastRun: h.preflight.last_run || '', err: h.preflight.err || '' } : null,
      lastError: h.last_error?.error || '',
      routes: {
        musePrefixes: h.model_prefixes || [],
        goStep5Route: h.go?.step5_route || '',
        goStep5Model: h.go?.qw_step5_model || '',
        goFlashTarget: h.go?.qwen38_target || '',
        qwGateway: h.go?.qw_gateway || '',
      },
      // 两条后端的状态并排给面板：当前在用哪条、另一条通不通
      backends: {
        // 切的是 qwen3.8-flash 转 deepseek 那条线（日常主力），不是 step-5
        current: h.go?.qwen38_route || 'qwenwork',
        target: h.go?.qwen38_target || '',
        qwenwork: { ok: true, base: h.go?.qw_gateway || '', label: '千问办公' },
        workbuddy: { ...(await wbInfo()), label: 'WorkBuddy' },
      },
      recent: (h.requests?.recent || []).slice(0, 200).map(r => {
        // 走 QW 网关的按人民币直计，直连的按美元标价 × 汇率。
        // 两者价目表完全不同，混用会差好几倍（QW 实际跑 qwen3.8-flash 的人民币价）。
        const isQw = r.route === 'go-qwenwork' || r.route === 'step-qwenwork'
        const cost = costOf(r.model, r.prompt_tokens, r.cached_tokens, r.completion_tokens, fx, { qw: isQw })
        return {
          sid: r.sid, at: r.at, atMs: Number(r.at_ms) || Date.parse(String(r.at || '').replace(' ', 'T')) || 0, path: r.path || '', model: r.model || '', clientModel: r.client_model || r.model || '',
          account: r.account || '', route: r.route || '', outcome: r.outcome || '',
          ms: Math.round((r.total_s || 0) * 1000), firstMs: r.first_ms ?? null, bytes: r.bytes || 0, size: r.size || 0, error: r.error || '',
          // token 与缓存命中：面板据此判断「这条到底吃上缓存没有」
          promptTokens: r.prompt_tokens ?? null, cachedTokens: r.cached_tokens ?? null, completionTokens: r.completion_tokens ?? null,
          // 人民币成本（按官网标准价折汇率）；无 token 或未知模型时为 null
          cny: cost ? Math.round(cost.cny * 1e6) / 1e6 : null,
          usd: cost ? cost.usd : null,
          missTokens: cost ? cost.miss : null,
          sessionId: r.session || '',
          sessionTitle: sessionTitles.get(r.session) || '',
        }
      }),
      fx: Math.round(fx * 100) / 100,
      // 每个会话在库里的全部累计（不只是窗口内 200 条），组头总价用它。
      // tokens 是整段累计，total 是按该会话涉及的各模型单价分别算再相加。
      // 近 30 分钟花费：逐条按标价计价，返回金额 + 条数 + 冷启动数
      window30: windowCost(h.requests?.recent, 30, fx),
      // 大会话缓存拦截：面板据此弹常驻提示。hits 是进程内累计次数。
      cacheGuard: {
        mode: CACHE_GUARD_MODE,
        minTokens: CACHE_GUARD_MIN_TOKENS,
        hits: cacheGuardHits,
        last: cacheGuardLast,
      },
      sessions: Object.fromEntries([...new Set(sessionIds.filter(Boolean))].map(id => {
        const t = sessionTotals.get(id)
        const has = !!t && Object.keys(t.byModel || {}).length > 0
        const cost = has ? sessionCost(t.byModel, fx) : null
        // 「今天」：同口径只算今天的记录。没有今天的记录就给 0（而不是 null），
        // 因为「今天没花」是确定的事实，和「查不到会话」是两回事。
        const dayHas = !!t && Object.keys(t.dayByModel || {}).length > 0
        const dayCost = dayHas ? sessionCost(t.dayByModel, fx) : null
        return [id, {
          title: sessionTitles.get(id) || '',
          // 库里查不到这个会话（hash 形式的外部会话、或被清理过）时给 null，
          // 让面板回退到「窗口内求和」，而不是谎报 0 元。
          cny: has ? Math.round(cost.cny * 1e6) / 1e6 : null,
          dayCny: has ? Math.round((dayCost ? dayCost.cny : 0) * 1e6) / 1e6 : null,
          dayRequests: dayHas ? 1 : 0,
          unpriced: has ? cost.unpriced : 0,
          models: has ? cost.parts.map(p => p.model) : [],
        }]
      })),
      usage: h.usage || null,
    }
  } catch (e) {
    info = { ok: false, base: MUSE_BASE, error: redact(e.message) }
  }
  proxyCache = { at: Date.now(), data: info }
  return info
}

async function proxyAction(op) {
  if (op === 'speedtest') {
    const r = await fetch(MUSE_BASE + '/__clash-refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      signal: AbortSignal.timeout(120000),
    }).catch(e => ({ ok: false, status: 0, text: async () => String(e.message) }))
    const body = await r.text().catch(() => '')
    if (!r.ok) return { ok: false, error: `测速失败 HTTP ${r.status} ${body.slice(0, 120)}` }
    let j = null
    try { j = JSON.parse(body) } catch {}
    const c = j?.clash || null
    clashDelay = { at: 0, value: null }
    proxyCache = { at: 0, data: null }
    return { ok: true, message: c?.switched_to ? `已切到最快 ${c.switched_to}` : (c?.top?.length ? `已是最快 ${c.top[0].name}` : '测速完成') }
  }
  if (op === 'restart') {
    const ok = await restartMuse()
    return ok ? { ok: true, message: '代理已重启' } : { ok: false, error: '重启后 8788 仍不可达，见 ~/.local/share/muse-proxy.log' }
  }
  return { ok: false, error: '未知操作' }
}

// ---------- 路由 ----------
// 局域网访问防护：本机（回环）免验证；其他来源要 HTTP Basic 密码（QW_PANEL_PASS，未设置则不启用）。
// /v1/* 用各自的 Bearer key，不套 Basic，免得客户端配置变复杂。
const PANEL_PASS = process.env.QW_PANEL_PASS || ''
const isLoopback = req => {
  const a = req.socket.remoteAddress || ''
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}
function panelAllowed(req) {
  if (!PANEL_PASS || isLoopback(req)) return true
  const raw = String(req.headers.authorization || '')
  if (!raw.startsWith('Basic ')) return false
  const decoded = Buffer.from(raw.slice(6), 'base64').toString('utf8')
  const i = decoded.indexOf(':')
  return i >= 0 && decoded.slice(i + 1) === PANEL_PASS
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const p = url.pathname
  try {
    if (!p.startsWith('/v1/') && !panelAllowed(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="qw-gateway"', 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end('需要密码')
    }

    // 管理页（单页控制台）
    if (p === '/' || p === '/admin' || p === '/admin/') {
      return text(res, 200, readFileSync(path.join(ROOT, 'panel.html')), 'text/html; charset=utf-8')
    }

    // 管理 API
    if (p.startsWith('/admin/api/')) {
      const action = p.slice('/admin/api/'.length)

      if (action === 'state' && req.method === 'GET') {
        // 余额不再随面板轮询自动刷新（避免被上游风控当成高频探测）。
        // 只有面板显式带 refresh=1（点「刷新余额」按钮）才碰上游。
        if (url.searchParams.get('refresh') === '1') touchQuota().catch(() => {})
        const rt = runtimeInfo()
        // 主力号 = 手动指定优先否则列表顺序第一个可用
        const primary = effectivePrimary()
        return json(res, 200, {
          primaryId: primary ? primary.id : null,
          manualPrimary: !!state.primaryId,
          // 手动指定的号还在但暂时不可用（额度低/用尽）时，让面板说清「是它被跳过」，
          // 而不是让人以为主力选择又被重置了。
          manualPrimaryId: state.primaryId || null,
          manualPrimaryStatus: state.primaryId
            ? (state.accounts.find(a => a.id === state.primaryId)?.status ?? null)
            : null,
          runtime: { ok: rt.ok, error: rt.error, version: rt.version, releaseVersion: rt.releaseVersion, sha256: rt.sha256, bytes: rt.bytes, wasmPath: rt.wasmPath },
          // 上次请求异常时的余额诊断（只在失败后触发，不是轮询）。没有就是 null。
          diagnosis: lastDiagnosis,
          // 上次真的向 QW 查余额的时间（0 = 本次启动还没查过）。
          // 面板据此显示「N 分钟前刷新」，页面刷新后也不会丢。
          quotaCheckedAt: quotaTouch.at || 0,
          // 主力号始终排第一位（面板按这个顺序渲染，避免手动切换后看起来“又切回去了”）
          accounts: [...state.accounts].sort((a, b) =>
            (a.id === (primary?.id) ? -1 : 0) - (b.id === (primary?.id) ? -1 : 0)
          ).map(publicAccount),
          keys: state.keys.map(k => ({ ...k, key: k.key.slice(0, 8) + '…' + k.key.slice(-4) })),
          models: Object.entries(PUBLIC_MODELS).map(([id, upstream]) => ({ id, name: MODELS[upstream]?.name ?? id, limit: MODELS[upstream]?.limit })),
          // 手动主力被跳过时给出原因：该号在该模型上正被上游限流（429 短时冷却）
          cooling: modelCooldowns.active().map(c => ({
            account: state.accounts.find(a => a.id === c.accId)?.name || '',
            model: c.model, waitSec: c.waitSec,
          })),
          stats: {
            accounts: state.accounts.length,
            // 与选号逻辑同口径：有令牌、非 claimOnly、且不在 quota_low/quota_exhausted。
            // 之前只数 status==='ok'，会把 quota_low 算成可用，面板「没有可用账号」永远不触发。
            usable: state.accounts.filter(usableAccount).length,
            remaining: state.accounts.reduce((s, a) => s + (a.quota?.remaining ?? 0), 0),
            usedToday: +state.accounts.reduce((s, a) => s + (a.quota?.used ?? 0), 0).toFixed(4),
            requests: state.keys.reduce((s, k) => s + (k.requests ?? 0), 0),
          },
        })
      }

      if (action === 'login/start' && req.method === 'POST') {
        const rt = runtimeInfo()
        if (!rt.ok) return json(res, 400, { error: rt.error })
        // origin 可选：'daily' 走 daily.gateway.qwenwork.cn（那个环境有每日领取接口）
        const body = await readBody(req).catch(() => ({}))
        const origin = body?.origin === 'daily'
          ? (process.env.QWENWORK_DAILY_ORIGIN || 'https://daily.gateway.qwenwork.cn')
          : undefined
        const flow = startLogin(rt, origin)
        const id = randomUUID()
        flows.set(id, { flow, createdAt: Date.now() })
        return json(res, 200, { flowId: id, url: flow.url, origin: flow.origin || null, expiresIn: 300 })
      }

      if (action === 'login/poll' && req.method === 'GET') {
        const id = url.searchParams.get('flowId')
        const item = flows.get(id)
        if (!item) return json(res, 404, { error: '授权流程不存在或已过期' })
        if (Date.now() - item.createdAt > 10 * 60 * 1000) { flows.delete(id); return json(res, 408, { error: '授权超时，请重新生成链接' }) }
        const tokens = await pollLogin(item.flow)
        if (!tokens) return json(res, 200, { status: 'pending' })
        const auth = await finishLogin(item.flow, tokens)
        flows.delete(id)
        let acc = state.accounts.find(a => a.uid === auth.uid)
        if (!acc) {
          acc = { id: randomUUID(), createdAt: Date.now() }
          state.accounts.push(acc)
        }
        Object.assign(acc, auth, { status: 'ok' })
        // daily 环境授权的号：领取要回 daily 打（prod 没有那条路由）
        if (item.flow.origin && item.flow.origin !== 'https://gateway.qwenwork.cn') {
          acc.claimOrigin = item.flow.origin
          acc.claimOnly = true
        }
        ensureDevice(acc)
        saveState()
        await refreshAccount(acc, { force: true }).catch(() => {})
        log({ type: 'login', account: acc.email || acc.uid })
        return json(res, 200, { status: 'ok', account: publicAccount(acc) })
      }

      if (action === 'account/refresh' && req.method === 'POST') {
        const { id } = await readBody(req)
        const acc = state.accounts.find(a => a.id === id)
        if (!acc) return json(res, 404, { error: '账号不存在' })
        await refreshAccount(acc, { force: true })
        return json(res, 200, { account: publicAccount(acc) })
      }

      if (action === 'account/fingerprint' && req.method === 'POST') {
        const { id } = await readBody(req)
        const acc = state.accounts.find(a => a.id === id)
        if (!acc) return json(res, 404, { error: '账号不存在' })
        rotateFingerprint(acc)
        saveState()
        log({ type: 'fingerprint', account: acc.email || acc.uid, rot: acc.fpRotated })
        return json(res, 200, { ok: true, account: publicAccount(acc) })
      }

      if (action === 'account/primary' && req.method === 'POST') {
        // 面板点击账号名切换主力：传 id 设为手动主力传空恢复自动顺序
        const { id } = await readBody(req)
        if (!id) state.primaryId = null
        else {
          const acc = state.accounts.find(a => a.id === id)
          if (!acc) return json(res, 404, { error: '账号不存在' })
          state.primaryId = id
        }
        saveState()
        const primary = effectivePrimary()
        return json(res, 200, { ok: true, primaryId: primary ? primary.id : null, manual: !!state.primaryId })
      }

      if (action === 'account/delete' && req.method === 'POST') {
        const { id } = await readBody(req)
        state.accounts = state.accounts.filter(a => a.id !== id)
        if (state.primaryId === id) state.primaryId = null
        saveState()
        return json(res, 200, { ok: true })
      }

      if (action === 'keys' && req.method === 'POST') {
        const { name, disabled, id } = await readBody(req)
        if (id) {
          const k = state.keys.find(x => x.id === id)
          if (!k) return json(res, 404, { error: '令牌不存在' })
          if (typeof disabled === 'boolean') k.disabled = disabled
          if (typeof name === 'string' && name) k.name = name
          saveState()
          return json(res, 200, { ok: true })
        }
        const key = 'sk-qw-' + randomBytes(24).toString('hex')
        const item = { id: randomUUID(), name: name || '默认令牌', key, createdAt: Date.now(), requests: 0, disabled: false }
        state.keys.push(item)
        saveState()
        return json(res, 200, { key, item: { ...item, key: item.key } })
      }

      if (action === 'keys/full' && req.method === 'GET') {
        const k = state.keys.find(x => x.id === url.searchParams.get('id'))
        if (!k) return json(res, 404, { error: '令牌不存在' })
        return json(res, 200, { key: k.key })
      }

      if (action === 'keys/delete' && req.method === 'POST') {
        const { id } = await readBody(req)
        state.keys = state.keys.filter(k => k.id !== id)
        saveState()
        return json(res, 200, { ok: true })
      }

      if (action === 'go' && req.method === 'GET') {
        // 只有显式 force=1（点「刷新」按钮）才真的打上游；
        // 否则 goQuota 只回缓存（过期也回，由前端标「多久前刷新」）。
        return json(res, 200, await goQuota(url.searchParams.get('force') === '1'))
      }

      if (action === 'proxy' && req.method === 'GET') {
        return json(res, 200, await proxyInfo())
      }

      if (action === 'proxy/action' && req.method === 'POST') {
        const { op } = await readBody(req)
        const r = await proxyAction(op)
        log({ type: 'proxy_action', op, ok: !!r.ok, message: r.message || r.error || '' })
        return json(res, r.ok ? 200 : 502, r)
      }

      // 切换 go 订阅线 step-5 的后端（QW 积分 ↔ WorkBuddy 积分）
      if (action === 'backend/switch' && req.method === 'POST') {
        const { backend } = await readBody(req)
        const want = String(backend || '').trim().toLowerCase()
        if (!['qwenwork', 'workbuddy'].includes(want)) {
          return json(res, 400, { ok: false, error: '只支持 qwenwork / workbuddy' })
        }
        // 切到 workbuddy 前先确认它真的活着，否则切过去就是全挂
        if (want === 'workbuddy') {
          const wb = await wbInfo()
          if (!wb.ok) return json(res, 400, { ok: false, error: 'WorkBuddy 网关不可用：' + (wb.error || '无响应') })
        }
        try {
          const r = await fetch(MUSE_BASE + '/__go-backend', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ backend: want }),
            signal: AbortSignal.timeout(8000),
          })
          const j = await r.json().catch(() => ({}))
          proxyCache = { at: 0, data: null }
          log({ type: 'backend_switch', to: want, ok: r.ok && j.ok !== false })
          return json(res, r.ok && j.ok !== false ? 200 : 502, j)
        } catch (e) {
          return json(res, 502, { ok: false, error: redact(e.message || String(e)) })
        }
      }

      if (action === 'logs' && req.method === 'GET') {
        const n = Math.min(Number(url.searchParams.get('n') || 100), 1000)
        if (!existsSync(LOG_FILE)) return json(res, 200, { logs: [] })
        const lines = readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-n).reverse()
        return json(res, 200, { logs: lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) })
      }


      if (action === 'bulk' && req.method === 'POST') {
        // 批量刷新余额（面板不要为每个号发一次请求）
        const { op } = await readBody(req)
        if (op === 'refresh') await syncCatalogFromUpstream().catch(() => null)
        if (op !== 'refresh') return json(res, 400, { error: '未知操作' })
        const out = []
        for (const acc of state.accounts) {
          try {
            await refreshAccount(acc, { force: true })
            out.push({ id: acc.id, email: acc.email || acc.uid, ok: true })
          } catch (e) {
            out.push({ id: acc.id, email: acc.email || acc.uid, ok: false, error: redact(e.message) })
          }
        }
        saveState()
        return json(res, 200, { ok: true, results: out })
      }



      if (action === 'import' && req.method === 'POST') {
        // 从本机客户端 / 手工粘贴导入账号：只要 access(+refresh) 就够，自带 uid/email 可选
        const body = await readBody(req)
        const access = String(body.access || '').trim()
        if (!access) return json(res, 400, { error: '缺少 access token' })
        let uid = String(body.uid || '').trim()
        if (!uid) {
          try {
            const payload = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
            uid = payload.user_id || payload.sub || ''
          } catch {}
        }
        if (!uid) return json(res, 400, { error: '无法确定 uid（token 不是 JWT？）' })
        const rt = runtimeInfo()
        if (!rt.ok) return json(res, 400, { error: rt.error })
        const existing = state.accounts.find(a => a.uid === uid)
        const acc = existing || {
          id: randomUUID(), uid,
          email: body.email || `phone_${uid}@phone.local`,
          name: body.name || '', plan: body.plan || '',
          createdAt: Date.now(), quota: {}, status: 'ok',
        }
        acc.access = access
        if (body.refresh) acc.refresh = String(body.refresh)
        try {
          const payload = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString('utf8'))
          if (payload.exp) acc.accessExpires = payload.exp * 1000
        } catch {}
        if (!existing) state.accounts.push(acc)
        ensureDevice(acc)
        await refreshAccount(acc, { force: true }).catch(() => null)
        saveState()
        log({ type: 'import', account: acc.email, ok: true })
        return json(res, 200, { ok: true, account: publicAccount(acc) })
      }

      if (action === 'test' && req.method === 'POST') {
        // 后台「试跑」：非流式打一条，回耗时与正文，用来验证新档位能否出字
        const { model = 'qwen3.8-flash', prompt = '用一句话介绍你自己', upstream } = await readBody(req)
        // upstream 直传：用来试还没收录的上游档位名（排障/挖新模型）
        const hit = upstream
          ? { publicModel: String(upstream), upstream: String(upstream) }
          : resolveModel(model)
        if (!hit) return json(res, 400, { error: '模型不存在' })
        const rt = runtimeInfo()
        if (!rt.ok) return json(res, 400, { error: rt.error })
        const acc = pickAccount()
        if (!acc) return json(res, 400, { error: '没有可用账号，请先授权' })
        const t0 = Date.now()
        try {
          const up = await chatResponse(
            { model: hit.upstream, allowUnknown: !!upstream, messages: [{ role: 'user', content: String(prompt).slice(0, 2000) }], max_tokens: 128, stream: false },
            acc, rt, { signer: prepareQwenworkInfer })
          const raw = await up.text()
          let out = raw
          try {
            const j = JSON.parse(raw)
            out = j?.choices?.[0]?.message?.content ?? j?.error?.message ?? raw
          } catch {}
          return json(res, 200, { ok: up.status === 200, status: up.status, model: hit.publicModel, upstream: hit.upstream, ms: Date.now() - t0, text: String(out).slice(0, 600) })
        } catch (e) {
          return json(res, 200, { ok: false, model: hit.publicModel, upstream: hit.upstream, ms: Date.now() - t0, error: redact(e.message || String(e)) })
        }
      }

      return json(res, 404, { error: 'not found' })
    }

    // OpenAI 兼容
    if (p === '/v1/models') {
      const k = checkKey(req.headers.authorization)
      if (!k) return json(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      return json(res, 200, {
        object: 'list',
        data: Object.entries(PUBLIC_MODELS).map(([id, upstream]) => ({
          id, object: 'model', created: 0, owned_by: 'qwenwork',
          name: MODELS[upstream]?.name ?? id,
          context_length: MODELS[upstream]?.limit?.context ?? null,
          max_output_tokens: MODELS[upstream]?.limit?.output ?? null,
        })),
      })
    }

    if (p === '/v1/chat/completions' && req.method === 'POST') {
      const k = checkKey(req.headers.authorization)
      if (!k) return json(res, 401, { error: { message: 'invalid api key', type: 'authentication_error' } })
      return await handleChat(req, res, k)
    }

    if (p === '/health') {
      const rt = runtimeInfo()
      return json(res, 200, { ok: true, wasm: rt.ok, accounts: state.accounts.length, models: Object.keys(MODELS) })
    }

    return json(res, 404, { error: 'not found' })
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || 'internal error'), 500)
    if (!res.headersSent) json(res, e.status ?? 500, { error: { message: e.message, type: e.code } })
    else res.end()
  }
})

const HOST = process.env.HOST || '0.0.0.0'

// 先确保 8788 没被别人占着（旧 systemd 单元若还开着会撞端口），再拉起代理
startMuse()
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    museStopping = true
    if (museChild) { try { museChild.kill('SIGTERM') } catch {} }
    setTimeout(() => process.exit(0), 400)
  })
}

server.listen(PORT, HOST, () => {
  const rt = runtimeInfo()
  console.log(`[qwenwork2api] listening :${PORT}`)
  console.log(`[qwenwork2api] panel  http://127.0.0.1:${PORT}/`)
  console.log(`[qwenwork2api] wasm   ${rt.ok ? 'OK ' + rt.sha256.slice(0, 16) + ' ' + rt.bytes + 'B' : 'MISSING ' + rt.error}`)
})

// 官方目录同步：把 chat-modes-v2 里新增的上游键补进放行名单（只增不减）。
// 解决客户端升级改名滞后问题（如 step-5-preview → step-5）；可用性仍由上游按套餐判定。
async function syncCatalogFromUpstream() {
  try {
    const acc = (state.accounts || []).find(a => a && a.access && !a.claimOnly)
    if (!acc) return { ok: false, reason: 'no account' }
    const list = await fetchCatalog({ token: acc.access })
    const added = []
    for (const m of list) {
      const key = m && m.key
      if (!key) continue
      let isNew = false
      if (!PUBLIC_MODELS[key]) { PUBLIC_MODELS[key] = key; isNew = true }
      const disp = m.i18n && m.i18n.display_name
      const display = (disp && (disp.zh || disp.en)) || key
      if (registerCatalogModel(key, { display, maxIn: m.max_input_tokens })) isNew = true
      if (isNew) added.push(key)
    }
    if (added.length) { saveState(); log({ type: 'catalog_sync', added }) }
    return { ok: true, added, total: list.length }
  } catch (e) { return { ok: false, reason: String((e && e.message) || e).slice(0, 120) } }
}


// 启动时补齐设备画像与指纹盐值（老账号没有这两个字段）
for (const acc of state.accounts) { try { ensureDevice(acc) } catch {} }
saveState()

setTimeout(() => { syncCatalogFromUpstream().catch(() => null) }, 45 * 1000).unref()

// 余额定时修正：**默认关闭**。
// 原因：这是进程自己空转去打上游，跟用户有没有操作无关，最容易被风控盯上。
// 需要恢复自动修正就显式设 QW_BALANCE_REFRESH_MS=1800000 之类（毫秒），
// 设 0 或不设都不跑。面板上的手动「刷新余额」随时可用。
const BALANCE_REFRESH_MS = Math.max(0, Number(process.env.QW_BALANCE_REFRESH_MS || 0))
if (BALANCE_REFRESH_MS > 0) {
  setInterval(async () => {
    for (const acc of state.accounts) {
      try { await refreshAccount(acc) } catch (e) { log({ type: 'refresh_error', account: acc.email || acc.uid, error: redact(e.message) }) }
    }
  }, BALANCE_REFRESH_MS).unref()
  log({ type: 'balance_autorefresh', ms: BALANCE_REFRESH_MS })
}


// 余额只做低频修正（默认 30 分钟一轮），避免频繁打上游被风控：
//   ① 定时全量刷新（QW_BALANCE_REFRESH_MS，0 关闭）；
//   ② 请求前仅在余额超过该间隔未更新时补刷一次（选号要看额度是否耗尽）；
//   ③ 面板手动刷新 / 全部刷新余额。
// 单条消息的积分消耗不再计算：上游只返回 remaining，差值受并发与赠送到账干扰，算不准。
