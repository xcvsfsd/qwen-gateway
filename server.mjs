// QwenWork Gateway — 千问办公 → OpenAI 兼容网关
// 基于 tianyn1990/qwenwork-magpie (MIT) 的 lib/ 实现，去掉 Magpie 宿主依赖，改为独立服务 + 管理后台。
import http from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, statSync, chmodSync } from 'node:fs'
import { randomUUID, randomBytes, createHash } from 'node:crypto'
import path from 'node:path'
import os from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

import { GATEWAY, MODELS, FALLBACK_VERSION, FALLBACK_RELEASE } from './lib/constants.mjs'
import { startLogin, pollLogin, finishLogin, getAccount, renewAuth } from './lib/account.mjs'
import { chatResponse } from './lib/chat.mjs'
import { prepareQwenworkInfer } from './lib/wasm.mjs'
import { deriveMachineId, deviceProfile, newSalt } from './lib/fingerprint.mjs'
import { fetchBalance, fetchWallets, today } from './lib/earn.mjs'
import { ProviderError, errorResponse, redact } from './lib/errors.mjs'
import {
  createModelCooldowns, pickAccount as pickAccountFor, finalError,
} from './lib/cooldown.mjs'
import { priceOf, DEFAULT_FX, creditCnyOf, qwPriceCnyOf } from './lib/pricing.mjs'
import { judgeCache, rememberFingerprint } from './lib/cache-guard.mjs'
import { initClash } from './lib/clash.mjs'
import { passthroughHeaders, responseHeaders, readAll, requestUpstream } from './lib/proxy-upstream.mjs'
import { isRegionError, explainUpstream } from './lib/proxy-errors.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const DATA = path.join(ROOT, 'data')
const STATE_FILE = path.join(DATA, 'state.json')
const LOG_FILE = path.join(DATA, 'logs.jsonl')
const WASM_FILE = process.env.QWENWORK_WASM_PATH || path.join(ROOT, 'qoder_auth_wasm_bg.wasm')
const PORT = Number(process.env.PORT || 8788)

// 本网关只做 DeepSeek Flash 的反代：对外名 deepseek-v4.1-flash（兼容旧名 deepseek-flash），
// 映射到上游键 deepseek-flash（DeepSeek 官方没改名，1017 是快照版本号）。
// 其它模型不再经过网关：muse/beam 走 muse-proxy 出口代理，其余直接连 opencode.ai。
const PUBLIC_MODELS = {
  'deepseek-v4.1-flash': 'deepseek-flash',
  'deepseek-flash': 'deepseek-flash',
}
// 大小写不敏感解析：上游调用常用 DeepSeek-V4.1-Flash 这种写法
const PUBLIC_LOWER = new Map(Object.keys(PUBLIC_MODELS).map(k => [k.toLowerCase(), k]))

function resolveModel(name) {
  if (!name || typeof name !== 'string') return null
  let n = name.trim()
  // 客户端可能带 provider 前缀（opencode-go/deepseek-v4.1-flash）。
  // 直连的客户端可能带 provider 前缀，这里兜一层。
  const slash = n.indexOf('/')
  if (slash > 0) {
    const short = n.slice(slash + 1)
    if (PUBLIC_MODELS[short] || PUBLIC_LOWER.has(short.toLowerCase())) n = short
  }
  if (PUBLIC_MODELS[n]) return { publicModel: n, upstream: PUBLIC_MODELS[n] }
  const hit = PUBLIC_LOWER.get(n.toLowerCase())
  return hit ? { publicModel: hit, upstream: PUBLIC_MODELS[hit] } : null
}

mkdirSync(DATA, { recursive: true })

// ---------- 存储 ----------
function loadState() {
  if (!existsSync(STATE_FILE)) return { accounts: [], keys: [], settings: {}, primaryId: null, backend: 'qwenwork' }
  try {
    const s = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
    // backend 允许 qwenwork / opencode（opencode 需手动点卡切换，永不自动选中）。
    const be = ['qwenwork', 'opencode'].includes(s.backend) ? s.backend : 'qwenwork'
    return { accounts: s.accounts ?? [], keys: s.keys ?? [], settings: s.settings ?? {}, primaryId: s.primaryId ?? null, backend: be }
  } catch { return { accounts: [], keys: [], settings: {}, primaryId: null, backend: 'qwenwork' } }
}
let state = loadState()
function saveState() {
  const tmp = STATE_FILE + '.tmp'
  // 0o600：state.json 里有千问 access/refresh token 与网关 key 明文，
  // 不能给同机其他用户读（原来是 664，nobody 都能 cat 走）。
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  writeFileSync(STATE_FILE, readFileSync(tmp), { mode: 0o600 })
  try { chmodSync(tmp, 0o600); chmodSync(STATE_FILE, 0o600) } catch {}
}
function log(entry) {
  try {
    // 轮转：>8MB 就清空，避免无限增长。
    try {
      const st = statSync(LOG_FILE)
      if (st.size > 8 * 1024 * 1024) writeFileSync(LOG_FILE, '')
    } catch {}
    appendFileSync(LOG_FILE, JSON.stringify({ ts: Date.now(), ...entry }) + '\n')
  } catch {}
}

// 服务只绑 127.0.0.1；/v1/* 只认 Bearer key，/admin/api/* 不给非回环来源使用。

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
  // 平台跟着 machineId 走：登录时用来取账号信息的请求头也是按这个 machineId
  // 算出来的平台，两边一致；老账号已有 acc.device 则原样保留。
  const base = acc.device && acc.device.platform ? acc.device : deviceProfile(acc.machineId || acc.uid)
  // 平台/架构一期固定（等于「这台机器没变」），客户端版本永远跟运行时一致
  acc.device = { ...base, version: rt.version, releaseVersion: rt.releaseVersion }
  const derived = deriveMachineId(acc.uid, acc.fpSalt)
  // 登录时拿到的 machineId 不动（可能已绑在 refresh token 上），只补缺失的
  if (!acc.machineId) acc.machineId = derived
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
// 同一账号的刷新合流：并发 401 / 手动刷新 / 反代选号可能同时触发同一账号的
// renewAuth。refresh token 往往是一次性的，两个并发刷新会让后一个拿着已失效的
// 旧 token 去换，轻则刷新失败，重则被上游判定为异常登录。这里按账号只跑一份。
const refreshInflight = new Map()
function refreshAccount(acc, opts = {}) {
  if (!acc) return Promise.reject(new ProviderError('账号不存在', 404))
  const key = String(acc.id || acc.uid || 'unknown')
  const cur = refreshInflight.get(key)
  if (cur) return cur
  const p = doRefreshAccount(acc, opts).finally(() => {
    if (refreshInflight.get(key) === p) refreshInflight.delete(key)
  })
  refreshInflight.set(key, p)
  return p
}

async function doRefreshAccount(acc, { force = false } = {}) {
  const rt = runtimeInfo()
  if (!rt.ok) throw new ProviderError(rt.error, 503)
  // 这个账号自己的设备画像：版本/平台/架构要和 chat 请求、Cosy-* 头一致
  const dev = acc.device || {}
  const drt = {
    ...rt,
    version: dev.version || rt.version,
    releaseVersion: dev.releaseVersion || rt.releaseVersion,
    platform: dev.platform || process.platform,
    arch: dev.arch || process.arch,
  }
  const now = Date.now()
  if (acc.accessExpires && acc.accessExpires - now < 5 * 60 * 1000 && acc.refresh) {
    const next = await renewAuth(acc, drt)
    Object.assign(acc, next)
  }
  const ctx = await getAccount(acc, drt)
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
  // 钱包明细：/user/wallets，失败不影响刷新结果
  const ws = await fetchWallets(acc).catch(() => null)
  if (ws) acc.wallets = ws
  acc.status = accountStatus(acc.quota)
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
// 客户端调 /v1 用的 Bearer：优先用网关自己的 sk-qw-* 列表；
// 没有（或传的是 OpenCode 自己的 opencode-go key）就跟随 OpenCode 的凭据——
// 这样把 3001 当 OpenAI 兼容端用时不一定要先建 key，和面板"跟随 OpenCode"一套口径。
function checkKey(authHeader) {
  const raw = (authHeader || '').replace(/^Bearer\s+/i, '').trim()
  if (!raw) return null
  const k = state.keys.find(x => x.key === raw)
  if (k) {
    if (k.disabled) return null
    k.lastUsed = Date.now()
    k.requests = (k.requests ?? 0) + 1
    return k
  }
  const ocKey = openCodeGoKey()
  if (ocKey && raw === ocKey) {
    opencodeKeyHits.n++
    return { id: 'opencode-go', name: 'opencode (跟随)', key: ocKey, requests: opencodeKeyHits.n, disabled: false }
  }
  return null
}
const opencodeKeyHits = { n: 0 }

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
async function upstreamWithTimeout(body, acc, rt, signal, onDispatch) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error('header timeout')), HEADER_TIMEOUT)
  const combined = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal
  try {
    return await chatResponse(body, acc, rt, { signer: prepareQwenworkInfer, signal: combined, onDispatch })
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
    account: shortAccName(acc) || acc.email || acc.id,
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
// HTTP 头值只能是 ASCII(Latin-1)；中文账号名会触发 Node ERR_INVALID_CHAR。
// 统一百分号编码，客户端(muse-proxy)按需 unquote/decodeURIComponent 还原。
const hsafe = (v) => encodeURIComponent(String(v ?? ''))

// 账号显示名：左栏和请求表共用，太长会把两行卡片挤变形。
// 国内手机号账号本身就是 4 位数字；其他名字只留一个单词。
function shortAccName(acc) {
  const raw = String(acc?.name || '').trim()
  if (!raw) return String(acc?.email || acc?.uid || '').slice(0, 8) || '—'
  if (/^\d{4}$/.test(raw)) return raw
  if (/^phone_/i.test(raw)) {
    const m = raw.match(/^phone_([0-9a-f-]{8})/i)
    if (m) return m[1].slice(0, 8)
  }
  const word = raw.split(/\s+/)[0]
  return word.length > 8 ? word.slice(0, 8) : word
}
const accLabel = acc => '千问-' + shortAccName(acc)

async function serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started, signal, req) {
  const upstream = await upstreamWithTimeout(body, acc, rt, signal, () => { res._qwDispatched = true })
  const headers = Object.fromEntries(upstream.headers.entries())
  headers['X-Gateway-Account'] = hsafe(acc.name || acc.email || acc.uid)
  headers['X-Gateway-Account-Name'] = hsafe(accLabel(acc))
  headers['X-Gateway-Attempts'] = String(res._qwAttempts || 1)
  delete headers['content-length']
  // 用 latin1 做「字节保真」的模型名替换：toString('utf8') 会把跨 chunk 的
  // 中文半个字符替换成 U+FFFD，再编码回去就破坏了那一帧。latin1 里每个字节
  // 对应一个字符，替换只动 ASCII 的模型名，其余字节原样还原。
  const rename = (buf) => Buffer.from(
    buf.toString('latin1')
      .replaceAll(`"model":"${upstreamModel}"`, `"model":"${publicModel}"`)
      .replaceAll(`"model": "${upstreamModel}"`, `"model": "${publicModel}"`),
    'latin1'
  )
  res.writeHead(upstream.status, headers)
  res._qwStarted = true
  if (upstream.body) {
    const reader = upstream.body.getReader()
    let finished = false
    // 客户端断开（OpenCode 里按 Esc/切换会话很常见）必须取消上游流：
    // 不取消的话上游会继续把整段回复生成完，token/积分照扣，而用户什么也没拿到。
    const cancelUpstream = () => {
      if (!finished) { try { reader.cancel(new Error('client closed')) } catch {} }
    }
    res.once('close', cancelUpstream)
    try {
      while (true) {
        const { value, done } = await readWithTimeout(reader)
        if (done) { finished = true; break }
        const buf = Buffer.from(value)
        res.write(rename(buf))
      }
    } catch (e) {
      try { await reader.cancel(e) } catch {}
      throw e
    } finally {
      finished = true
      res.off('close', cancelUpstream)
      res.end()
    }
  } else res.end()
  // 不再逐条记账：上游只给 remaining，差值既含并发噪声也含赠送到账，算不准。
  log({ type: 'chat', key: key.name, account: acc.email || acc.uid, model: publicModel, stream: !!body.stream, ms: Date.now() - started, status: upstream.status, attempts: res._qwAttempts || 1 })
}

function readSessionId(req) {
  return req.headers['x-opencode-session-id'] || req.headers['x-opencode-session'] || ''
}

// 当前主力档（deepseek-v4.1-flash）走哪条线：唯一真相是网关自己的 state.backend。
//   qwenwork  → 千问办公积分池
//   opencode  → 直连 opencode.ai 的 go 订阅额度
// muse-proxy 只把 flash 透传过来，不参与选路。
const FLASH_MODEL = 'deepseek-v4.1-flash'
// 对外两个名字指向同一个上游：deepseek-v4.1-flash 是 OpenChamber 里显示的主名，
// deepseek-flash 是旧客户端/网关上游键写法。
const FLASH_MODELS = new Set(['deepseek-v4.1-flash', 'deepseek-flash'])
const isFlash = (publicModel) => FLASH_MODELS.has(publicModel)
const ocSelectedForFlash = () => state.backend === 'opencode'

/**
 * opencode 线路：把主力档转发到 opencode.ai 的 go 订阅接口，用 OpenCode 自己的 key。
 * 纯透传（流式原样转发），不翻译协议——客户端发什么形状就发什么形状。
 *
 * 注意：**不能**再发回本机 8788——8788 会把 deepseek-v4.1-flash 再转回本网关，
 * 形成环（实测一直转到超时）。这里直连 opencode.ai；
 * DeepSeek 在 opencode go 里不需要网络代理（需要出口代理的只有 muse 模型）。
 */
async function handleViaOpencode(req, res, key, body, publicModel) {
  const started = Date.now()
  const sendModel = FLASH_MODEL
  const goBase = process.env.OPENCODE_GO_BASE || 'https://opencode.ai'
  const ocKey = openCodeGoKey()
  if (!ocKey) {
    return json(res, 503, { error: { type: 'provider_unavailable',
      message: 'opencode 线路需要 OpenCode Go 凭据：先在 OpenCode 里登录 Go 订阅' } })
  }
  // opencode.ai 认的是它自己的模型 id（deepseek-v4.1-flash），不是 QW 的 deepseek-flash
  // accountId 是网关自己的扩展字段，上游不认识，透传过去可能 400
  const { accountId: _ignoredAccountId, ...clientBody } = body
  const outBody = { ...clientBody, model: sendModel }
  const sessionId = readSessionId(req)
  // 只走 /v1/chat/completions；opencode 侧对应 /zen/go/v1/chat/completions。
  const url = goBase + '/zen/go/v1/chat/completions'
  // 客户端断开就取消上游：否则 opencode 会继续生成，订阅额度照扣。
  const clientCtrl = new AbortController()
  const onClose = () => { if (!res.writableEnded) clientCtrl.abort(new Error('client closed')) }
  res.once('close', onClose)
  try {
    const signal = AbortSignal.any([
      AbortSignal.timeout(Number(process.env.QW_OPENCODE_TIMEOUT_MS || 300000)),
      clientCtrl.signal,
    ])
    const headers = {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + ocKey,
      ...(sessionId ? { 'x-opencode-session': sessionId } : {}),
      Accept: body.stream === false ? 'application/json' : 'text/event-stream',
    }
    let upstream
    try {
      upstream = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(outBody),
        signal,
      })
    } catch (e) {
      if (clientCtrl.signal.aborted) { log({ type: 'oc_chat_cancel', key: key?.name, ms: Date.now() - started }); return res.end() }
      const msg = redact(e.message || String(e))
      log({ type: 'oc_chat_error', key: key?.name, error: msg, ms: Date.now() - started })
      return json(res, 502, { error: { type: 'upstream_error', message: 'opencode 线路不可达：' + msg } })
    }
    if (!upstream.ok) {
      const txt = await upstream.text().catch(() => '')
      log({ type: 'oc_chat_error', key: key?.name, status: upstream.status, error: txt.slice(0, 200), ms: Date.now() - started })
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('content-type') || 'application/json' })
      return res.end(txt)
    }
    // 原样透传（含 SSE），边收边发
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || (body.stream === false ? 'application/json' : 'text/event-stream'),
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Gateway-Account': 'opencode',
    })
    res._qwStarted = true
    // 非流式就整包回（否则客户端拿不到合法 JSON）
    if (body.stream === false) {
      const txt = await upstream.text().catch(() => '')
      res.end(txt)
      log({ type: 'oc_chat', key: key?.name, model: publicModel, stream: false, ms: Date.now() - started, bytes: txt.length })
      return
    }
    const reader = upstream.body.getReader()
    let bytes = 0
    let cancelled = false
    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        bytes += value.length
        res.write(Buffer.from(value))
      }
    } catch (e) {
      try { await reader.cancel(e) } catch {}
      if (clientCtrl.signal.aborted) cancelled = true
      else log({ type: 'oc_chat_stream_error', key: key?.name, error: redact(e.message || String(e)) })
    } finally {
      try { reader.releaseLock() } catch {}
      res.end()
    }
    log({ type: cancelled ? 'oc_chat_cancel' : 'oc_chat', key: key?.name, model: publicModel, stream: body.stream !== false,
      ms: Date.now() - started, bytes })
  } finally {
    res.off('close', onClose)
  }
}

async function handleChat(req, res, key, bodyOverride) {
  let body = bodyOverride !== undefined ? bodyOverride : await readBody(req)
  req._gwSize = JSON.stringify(body || {}).length
  const hit = resolveModel(body?.model)
  // 本网关只做 DeepSeek Flash 的反代；其它模型一律由 muse-proxy 直连/走出口代理。
  if (!hit) {
    return json(res, 400, { error: { message: '本网关只支持 deepseek-v4.1-flash / deepseek-flash', type: 'invalid_request_error' } })
  }
  const { publicModel, upstream: upstreamModel } = hit
  if (!isFlash(publicModel)) {
    return json(res, 400, { error: { message: '本网关只支持 deepseek-v4.1-flash / deepseek-flash', type: 'invalid_request_error' } })
  }
  body = { ...body, model: upstreamModel }

  // 主力档按面板选定的线路分流：opencode 走 Go 订阅直连，其余走下面的千问账号池。
  if (ocSelectedForFlash()) return await handleViaOpencode(req, res, key, body, publicModel)

  // QW 上游的真实模型名：客户端叫 deepseek-v4.1-flash，上游 modelKey 只认 deepseek-flash。
  // （PUBLIC_MODELS 已把它映射到 deepseek-flash，这里不用再改写；保留判断是为了
  //  兼容仍直接传 deepseek-flash 的老客户端。）
  if (publicModel === 'deepseek-flash') body = { ...body, model: 'deepseek-flash' };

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
      const est = verdict.estCny != null ? `约 ${verdict.estCny.toFixed(3)} 元` : '全价'
      const msg = `检测到大会话缓存已失效（${Math.round(verdict.tokens / 1000)}K token 前缀变了），` +
        `这一轮会按全价计费（${est}），已按设置中止。` +
        `若这是压缩后或换了话题的正常情况，把 QW_CACHE_GUARD 设为 warn 后重启网关再试。`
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
  // 客户端断开（Esc / 切会话 / 关窗口）时立刻取消上游。否则这一轮既会继续
  // 生成并扣额度，还可能被后面的重试逻辑当成 5xx 再换号发一遍。
  const clientCtrl = new AbortController()
  const onClientClose = () => { if (!res.writableEnded) clientCtrl.abort(new Error('client closed')) }
  res.once('close', onClientClose)

  try {
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (clientCtrl.signal.aborted) return
      const acc = body?.accountId
        ? state.accounts.find(a => a.id === body.accountId)
        : pickAccount(tried, upstreamModel)
      // 固定 accountId 的请求也不能重复试同一个号；每个号每次请求最多试一次。
      if (!acc || tried.has(acc.id)) break
      tried.add(acc.id)
      res._qwAttempts = attempt + 1
      res._qwStarted = false
      res._qwDispatched = false
      try {
        await serveOnce(res, key, body, rt, acc, publicModel, upstreamModel, started, clientCtrl.signal, req)
        // 出字即证明这个「账号 × 模型」可用：清掉可能残留的冷却，避免成功后被旧冷却挡住
        modelCooldowns.clear(acc.id, upstreamModel)
        return
      } catch (error) {
        const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || '千问办公连接失败'), 503)
        lastErr = e
        // 客户端已断开：不重试、不写错误（没人收），直接收尾
        if (clientCtrl.signal.aborted) return
        // 已经向客户端吐过内容，再重试会重复输出，直接收尾
        if (res._qwStarted || res.headersSent) { res.end(); return }
        // 5xx 只有在请求还没发出去时才重试。首字节超时/流中断时上游很可能
        // 已经在跑这段上下文，换号重发等于同一段 prompt 扣两次额度。
        const retryable = e.status === 401 || e.status === 402 || e.status === 403 || e.status === 429
          || (e.status >= 500 && !res._qwDispatched)
        if (!retryable || attempt >= MAX_RETRIES) break
        log({ type: 'retry', key: key.name, account: acc.email || acc.uid, model: publicModel, attempt: attempt + 1, error: e.message })
        // 401：先续期再试
        if (e.status === 401) { await refreshAccount(acc, { force: true }).catch(() => {}) }
        // 429/402：只冷却「这个账号 × 这个上游模型」，不再把整号标成 quota_exhausted。
        // 402（如主号 step-5 额度见底）同样只冷却是号内其它模型不受影响，
        // 且靠重试链自动切到下一个可用账号；冷却到期后自动回探恢复。
        // 旧行为（acc.status='quota_exhausted'）会让 pickAccount 永久排除该号，
        // 单档位限流即演变成整站 503，且状态要等下次余额刷新才复位。
        if (e.status === 429 || e.status === 402 || e.status === 403) {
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
    if (clientCtrl.signal.aborted) return
    if (!res.headersSent) {
      const r = errorResponse(e)
      json(res, e.status, await r.json())
    } else res.end()
  } finally {
    res.off('close', onClientClose)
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
  // 千问线按人民币标价直计（元/百万 token）；其他线按美元标价 × 汇率。
  // 之前一律按美元价算，拦截提示里的「约 X 元」会比实际贵一截。
  if (state.backend === 'qwenwork') {
    const q = qwPriceCnyOf(publicModel)
    if (q) return q.input / 1000
  }
  const p = priceOf(publicModel)
  return p ? (p.input / 1000) * DEFAULT_FX : null
}
function openCodeGoKey() {
  // Go 额度用的 key 一律跟随 OpenCode 自己的凭据（sqlite credential 表，兜底 auth.json）：
  // OpenCode 续期/换 key 时这张表就更新，网关不用另存一份，也没有"用户忘了同步"的分叉。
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

// ---------- 合并后的模型代理（原 muse-proxy）----------
// 单一进程同时提供 8788 代理入口与 /admin/api；不再有独立 Python 子进程或 3001 端口。
const MUSE_ENV_FILE = process.env.MUSE_PROXY_ENV_FILE || path.join(os.homedir(), '.config/muse-proxy/env')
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

/**
 * 改 env 文件里的某几项：保留注释与原有行，只替换/追加白名单内的键。
 * file 不存在则新建（0600，里面是秘钥）。
 */
function writeEnvPatch(file, patch) {
  let lines = []
  try {
    lines = readFileSync(file, 'utf8').split('\n')
  } catch {}
  const done = new Set()
  const out = lines.map((line) => {
    const t = line.trim()
    if (!t || t.startsWith('#')) return line
    const i = t.indexOf('=')
    if (i < 1) return line
    const k = t.slice(0, i).trim()
    if (!(k in patch)) return line
    done.add(k)
    return `${k}=${patch[k]}`
  })
  for (const [k, v] of Object.entries(patch)) {
    if (!done.has(k)) out.push(`${k}=${v}`)
  }
  try { mkdirSync(path.dirname(file), { recursive: true }) } catch {}
  writeFileSync(file, out.join('\n').replace(/\n{3,}/g, '\n\n') + '\n', { mode: 0o600 })
}

const PROXY_ENV = readEnvFile(MUSE_ENV_FILE)
const penv = (k, d = '') => {
  const v = process.env[k] ?? PROXY_ENV[k]
  return v === undefined || v === '' ? d : v
}
const penvInt = (k, d) => {
  const n = Number(penv(k, ''))
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : d
}
const penvList = (k, d) => String(penv(k, d)).split(',').map((s) => s.trim()).filter(Boolean)
const penvFlag = (k, d) => {
  const v = penv(k, '')
  if (!v) return d
  return !['0', 'false', 'no', 'off'].includes(String(v).trim().toLowerCase())
}


const UPSTREAM_HOST = penv('MUSE_PROXY_UPSTREAM', 'opencode.ai')
const PROXY_PREFIXES = penvList('MUSE_PROXY_MODEL_PREFIXES', 'muse,beam')
const HIDE_MODELS = penvList('MUSE_PROXY_HIDE_MODELS', 'qwen3.8-flash')
const PROXY_TIMEOUTS = {
  connect: penvInt('MUSE_PROXY_CONNECT_TIMEOUT', 8),
  firstByte: penvInt('MUSE_PROXY_FIRST_TIMEOUT', 60),
  streamIdle: penvInt('MUSE_PROXY_IDLE_TIMEOUT', 180),
}
const proxyRuntime = {
  http: penv('MUSE_PROXY_HTTP', ''),
  ctl: penv('MUSE_PROXY_CTL', ''),
  ctlSecretFile: penv('MUSE_PROXY_CTL_SECRET_FILE', path.join(os.homedir(), '.config', 'clash-ctl', 'secret')),
  preferredNodes: penvList('MUSE_PROXY_NODES', '🇺🇸美国01|流媒体|0.1x,🇬🇧英国伦敦01|流媒体|0.1x,🇸🇬新加坡专线01|BGP|流媒体,🇯🇵日本高速01|BGP|CUCM'),
  blockedKeywords: penvList('MUSE_PROXY_BLOCK_NODES', '香港,hong kong,hongkong,台湾,taiwan').map((s) => s.toLowerCase()),
  autoswitch: penvFlag('MUSE_PROXY_AUTOSWITCH', true),
  testUrl: penv('MUSE_PROXY_CLASH_TEST_URL', 'http://cp.cloudflare.com/generate_204'),
  testTimeoutMs: penvInt('MUSE_PROXY_CLASH_TEST_TIMEOUT', 4) * 1000,
  topN: penvInt('MUSE_PROXY_CLASH_TOP_N', 5),
}
function makeClash() {
  return initClash({
    ctl: proxyRuntime.ctl,
    secretFile: proxyRuntime.ctlSecretFile,
    upstream: UPSTREAM_HOST,
    proxy: proxyRuntime.http,
    preferredNodes: proxyRuntime.preferredNodes,
    blockedKeywords: proxyRuntime.blockedKeywords,
    testUrl: proxyRuntime.testUrl,
    testTimeoutMs: proxyRuntime.testTimeoutMs,
    topN: proxyRuntime.topN,
    autoswitch: proxyRuntime.autoswitch,
    log: (m) => log({ type: 'proxy', message: m }),
  })
}
let clash = makeClash()
let proxyCache = { at: 0, data: null }
let LAST_PROXY_ERROR = null
function noteProxyError(route, p, message) {
  LAST_PROXY_ERROR = { time: new Date().toISOString(), route, path: p, error: String(message).slice(0, 500) }
}
function reloadProxyConfig() {
  const env = readEnvFile(MUSE_ENV_FILE)
  const get = (k, d) => { const v = process.env[k] ?? env[k]; return v === undefined || v === '' ? d : v }
  const getList = (k, d) => String(get(k, d)).split(',').map((s) => s.trim()).filter(Boolean)
  proxyRuntime.http = get('MUSE_PROXY_HTTP', proxyRuntime.http)
  proxyRuntime.ctl = get('MUSE_PROXY_CTL', proxyRuntime.ctl)
  proxyRuntime.preferredNodes = getList('MUSE_PROXY_NODES', proxyRuntime.preferredNodes.join(','))
  proxyRuntime.blockedKeywords = getList('MUSE_PROXY_BLOCK_NODES', proxyRuntime.blockedKeywords.join(',')).map((s) => s.toLowerCase())
  proxyRuntime.autoswitch = get('MUSE_PROXY_AUTOSWITCH', proxyRuntime.autoswitch ? '1' : '0').trim().toLowerCase() !== '0'
  clash = makeClash()
  proxyCache = { at: 0, data: null }
}

async function proxyInfo() {
  if (proxyCache.data && Date.now() - proxyCache.at < 800) return proxyCache.data
  let info
  try {
    await clash.currentGroup(false)
    const snap = clash.snapshot()
    info = {
      ok: true,
      base: `http://127.0.0.1:${PORT}`,
      upstream: UPSTREAM_HOST,
      proxy: proxyRuntime.http,
      node: snap.now || '',
      nodeBlocked: !!snap.nowBlocked,
      ctl: proxyRuntime.ctl,
    }
  } catch (e) {
    info = { ok: false, base: `http://127.0.0.1:${PORT}`, error: redact(e.message || String(e)) }
  }
  proxyCache = { at: Date.now(), data: info }
  return info
}

async function proxyAction(op) {
  if (op === 'speedtest') {
    const r = await clash.clashRefresh()
    proxyCache = { at: 0, data: null }
    if (!r.ok) return { ok: false, error: r.error || '测速失败' }
    return {
      ok: true,
      message: r.switched_to ? `已切到最快 ${r.switched_to}`
        : (r.top?.length ? `已是最快 ${r.top[0].name}` : '测速完成'),
    }
  }
  if (op === 'restart') {
    reloadProxyConfig()
    await clash.refreshGroup().catch(() => {})
    return { ok: true, message: '代理配置已重新加载' }
  }
  return { ok: false, error: '未知操作' }
}

function sendProxyError(res, status, message) {
  if (res.headersSent) { try { res.end() } catch {} return }
  const payload = Buffer.from(JSON.stringify({ error: {
    type: 'muse_proxy_error', code: `muse_proxy_${status}`, message,
  } }))
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    Connection: 'close',
  })
  res.end(payload)
}

async function readRawBody(req, limit = 64 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

const modelShort = (m) => String(m || '').trim().split('/').pop().toLowerCase()
const isFlashModel = (m) => {
  const s = modelShort(m)
  return s === 'deepseek-v4.1-flash' || s === 'deepseek-flash'
}
const wantsProxyModel = (m) => {
  const full = String(m || '').trim().toLowerCase()
  const short = modelShort(m)
  return PROXY_PREFIXES.some((p) => {
    const lp = p.toLowerCase()
    return full.startsWith(lp) || short.startsWith(lp)
  })
}
const isModelsPath = (p) => String(p || '').split('?')[0].replace(/\/+$/, '').endsWith('/models')

async function handleLocalProxyEndpoint(req, res, url, method) {
  const p = url.pathname
  if (p === '/__health') {
    await clash.currentGroup(false).catch(() => {})
    const snap = clash.snapshot()
    return json(res, 200, {
      ok: true,
      upstream: UPSTREAM_HOST,
      proxy: proxyRuntime.http,
      muse_prefix: PROXY_PREFIXES[0] || 'muse',
      model_prefixes: PROXY_PREFIXES,
      go: {
        qwen38_prefixes: ['deepseek-v4.1-flash', 'deepseek-flash', 'opencode-go/deepseek-v4.1-flash', 'opencode-go/deepseek-flash'],
        qwen38_route: state.backend,
        qwen38_target: 'deepseek-flash',
        note: 'merged: flash qwenwork 走进程内千问池；backend=opencode 时直连透传 opencode.ai；muse/beam 走出口代理；其余直连',
        qw_gateway: `http://127.0.0.1:${PORT}`,
        qw_flash_model: 'deepseek-flash',
        backend: state.backend,
      },
      timeouts: {
        connect: PROXY_TIMEOUTS.connect,
        body: 60,
        first_byte: PROXY_TIMEOUTS.firstByte,
        stream_idle: PROXY_TIMEOUTS.streamIdle,
      },
      preflight: { enabled: false, mode: 'disabled', timeout: 0, interval: 0, ok: true, err: '', runs: 0, failures: 0, last_run: '' },
      autoswitch: {
        enabled: proxyRuntime.autoswitch,
        ctl: proxyRuntime.ctl,
        nodes: proxyRuntime.preferredNodes,
        blocked_keywords: proxyRuntime.blockedKeywords,
        group: snap.group,
        now: snap.now,
        now_blocked: !!snap.nowBlocked,
      },
      last_error: LAST_PROXY_ERROR,
      requests: { active: [], recent: [] },
      usage: { day: '', requests: 0, cold: 0, prompt: 0, cached: 0, completion: 0 },
      traffic: { up: 0, down: 0, rate: 0, up_muse: 0, down_muse: 0 },
    })
  }
  if (p === '/__switch' && method === 'POST') {
    let body = {}
    try { body = await readBody(req) } catch {}
    const want = String(body?.node || '')
    const cur = await clash.currentGroup(true)
    if (!cur.group) return json(res, 502, { ok: false, error: '控制口不可达，找不到策略组' })
    if (want) {
      try {
        const alln = (await clash.ctlCall(`/proxies/${cur.group}`))?.all || []
        if (!alln.includes(want)) return json(res, 400, { ok: false, error: `组 ${cur.group} 里没有节点 ${want}` })
        if (clash.nodeBlocked(want)) return json(res, 400, { ok: false, error: `节点 ${want} 已禁用（香港/台湾不可用于 muse）` })
        await clash.ctlCall(`/proxies/${cur.group}`, { name: want })
        await clash.refreshGroup().catch(() => {})
        log({ type: 'proxy_switch', group: cur.group, from: cur.now, to: want })
        return json(res, 200, { ok: true, from: cur.now, to: want, group: cur.group })
      } catch (e) {
        return json(res, 502, { ok: false, error: `换节点失败：${e.message || e}` })
      }
    }
    const node = await clash.switchNode()
    if (node) return json(res, 200, { ok: true, from: cur.now, to: node, group: cur.group })
    return json(res, 502, { ok: false, error: '没有可用候选节点', from: cur.now, group: cur.group })
  }
  if (p === '/__probe-now' && method === 'POST') {
    const r = await clash.refreshGroup()
    return json(res, 200, { ok: true, error: '', group: r.group, now: r.now, blocked: clash.nodeBlocked(r.now), elapsed: 0 })
  }
  if (p === '/__clash-refresh' && method === 'POST') {
    const r = await clash.clashRefresh()
    proxyCache = { at: 0, data: null }
    return json(res, r.ok ? 200 : 502, r)
  }
  if (p === '/__clash-delay' && method === 'POST') {
    let body = {}
    try { body = await readBody(req) } catch {}
    let name = String(body?.node || '')
    if (!name) {
      const cur = await clash.currentGroup(false)
      name = cur.now || ''
    }
    if (!name) return json(res, 502, { ok: false, error: '当前无节点可测' })
    const delay = await clash.clashDelay(name)
    if (delay === null) return json(res, 502, { ok: false, node: name, error: '测速失败或超时' })
    return json(res, 200, { ok: true, node: name, delay_ms: delay })
  }
  return false
}

async function handleProxyRequest(req, res, url) {
  const method = req.method || 'GET'
  let pathStr = req.url || '/'
  let forceDirect = false
  if (pathStr.startsWith('/__upstream/')) {
    forceDirect = true
    pathStr = pathStr.slice('/__upstream'.length)
  }
  const t0 = Date.now()
  let bodyBuf = Buffer.alloc(0)
  if (!['GET', 'HEAD'].includes(method)) {
    try {
      bodyBuf = await readRawBody(req, 64 * 1024 * 1024)
    } catch (e) {
      const msg = `读取请求体失败：${e.message || e}`
      noteProxyError('-', pathStr, msg)
      return sendProxyError(res, 400, msg)
    }
  }
  let parsed = null
  if (bodyBuf.length) {
    try { parsed = JSON.parse(bodyBuf.toString('utf8')) } catch { parsed = null }
  }
  const model = parsed && typeof parsed.model === 'string' ? parsed.model : ''
  if (method === 'POST' && model && HIDE_MODELS.length) {
    const short = modelShort(model)
    if (HIDE_MODELS.some((h) => h.toLowerCase() === model.toLowerCase() || h.toLowerCase() === short)) {
      const msg = `模型 ${model} 已下线，请改用 deepseek-v4.1-flash`
      noteProxyError('blocked-model', pathStr, msg)
      return sendProxyError(res, 400, msg)
    }
  }
  const isGoPath = pathStr.startsWith('/zen/go')
  const isChatPath = /\/chat\/completions(\?|$)/.test(pathStr)
  const isOtherChatPath = /\/(responses|messages)(\?|$)/.test(pathStr)
  const isGoChat = isGoPath && method === 'POST' && (isChatPath || isOtherChatPath)
  const flash = isGoPath && isFlashModel(model)
  // 1) deepseek flash + qwenwork：直接在本进程走千问池（只支持 chat/completions，不做协议翻译）
  if (flash && state.backend === 'qwenwork' && isGoChat && !forceDirect) {
    if (isChatPath) {
      const out = parsed && typeof parsed === 'object' ? { ...parsed } : {}
      if (out.stream) {
        const so = out.stream_options && typeof out.stream_options === 'object' ? out.stream_options : {}
        so.include_usage = true
        out.stream_options = so
      }
      const key = state.keys.find((k) => k.name === 'muse-proxy' && !k.disabled) || { name: 'muse-proxy' }
      log({ type: 'proxy_chat', route: 'go-qwenwork', model, bytes: bodyBuf.length })
      const oldUrl = req.url
      req.url = '/v1/chat/completions'
      try {
        await handleChat(req, res, key, out)
      } finally {
        req.url = oldUrl
      }
      return
    }
    const msg = `当前是千问反代线路，deepseek flash 只支持 /zen/go/v1/chat/completions；${url.pathname} 请切到 opencode 线路`
    noteProxyError('go-qwenwork', pathStr, msg)
    return sendProxyError(res, 400, msg)
  }
  // 2) 其余：直连或 muse/beam 走出口代理；flash + opencode 原样透传原生协议
  let viaProxy = !forceDirect && wantsProxyModel(model) && !!proxyRuntime.http
  const headers = passthroughHeaders(req.headers, UPSTREAM_HOST, bodyBuf.length)
  log({ type: 'proxy_req', method, path: pathStr, bytes: bodyBuf.length, route: viaProxy ? 'proxy' : 'direct', model })
  let switched = ''
  let autoswitched = false
  let directRetried = false
  let proxyFallbackTried = false
  for (;;) {
    let up
    try {
      up = await requestUpstream({
        host: UPSTREAM_HOST,
        port: 443,
        method,
        path: pathStr,
        headers,
        body: bodyBuf.length ? bodyBuf : undefined,
        viaProxy,
        proxy: proxyRuntime.http,
        connectTimeoutMs: PROXY_TIMEOUTS.connect * 1000,
        firstByteTimeoutMs: PROXY_TIMEOUTS.firstByte * 1000,
        idleTimeoutMs: PROXY_TIMEOUTS.streamIdle * 1000,
      })
    } catch (e) {
      const msg = e?.message || String(e)
      log({ type: 'proxy_error', route: viaProxy ? 'proxy' : 'direct', path: pathStr, error: msg })
      if (viaProxy) {
        if (!autoswitched) {
          const node = await clash.switchNode(switched ? [switched] : [])
          if (node) {
            autoswitched = true
            switched = node
            log({ type: 'proxy_switch', reason: 'connect-fail', to: node, path: pathStr })
            continue
          }
        }
        if (!proxyFallbackTried) {
          proxyFallbackTried = true
          viaProxy = false
          log({ type: 'proxy_fallback', path: pathStr, error: msg })
          continue
        }
        noteProxyError('direct', pathStr, msg)
        return sendProxyError(res, /超时/.test(msg) ? 504 : 502, `muse-proxy 连不上上游（代理不可用，直连 ${UPSTREAM_HOST} 也失败）：${msg}；检查 Clash 是否运行、节点是否可用`)
      }
      if (!directRetried) {
        directRetried = true
        log({ type: 'proxy_retry', route: 'direct', path: pathStr, error: msg })
        await new Promise((r) => setTimeout(r, 1000))
        continue
      }
      noteProxyError('direct', pathStr, msg)
      const isTimeout = /超时/.test(msg)
      return sendProxyError(res, isTimeout ? 504 : 502, `muse-proxy ${isTimeout ? '等待上游首字节' : '直连上游'}失败：${msg}（请求可能已发出，未自动重试）`)
    }
    const upRes = up.response
    const onClose = () => { if (!res.writableEnded) { try { up.abort() } catch {} } }
    res.once('close', onClose)
    if (viaProxy && upRes.statusCode === 403) {
      const raw = await readAll(upRes, 65536).catch(() => Buffer.alloc(0))
      res.off('close', onClose)
      if (isRegionError(raw) && !autoswitched) {
        const node = await clash.switchNode(switched ? [switched] : [])
        if (node) {
          autoswitched = true
          switched = node
          log({ type: 'proxy_switch', reason: 'region-403', to: node, path: pathStr })
          continue
        }
      }
      const msg = explainUpstream(403, raw)
      noteProxyError('proxy', pathStr, msg)
      return sendProxyError(res, 403, msg)
    }
    if (viaProxy && upRes.statusCode >= 400) {
      const raw = await readAll(upRes, 65536).catch(() => Buffer.alloc(0))
      res.off('close', onClose)
      const msg = explainUpstream(upRes.statusCode, raw)
      noteProxyError('proxy', pathStr, msg)
      return sendProxyError(res, upRes.statusCode, msg)
    }
    if (method === 'GET' && isModelsPath(url.pathname) && upRes.statusCode === 200) {
      const raw = await readAll(upRes, 4 * 1024 * 1024).catch(() => Buffer.alloc(0))
      res.off('close', onClose)
      let out = raw
      try {
        const j = JSON.parse(raw.toString('utf8'))
        if (j && Array.isArray(j.data)) {
          const hide = new Set(HIDE_MODELS.map((x) => x.toLowerCase()))
          j.data = j.data.filter((m) => {
            if (!m || typeof m !== 'object') return true
            const id = String(m.id || '')
            return !hide.has(id.toLowerCase()) && !hide.has(id.split('/').pop().toLowerCase())
          })
          out = Buffer.from(JSON.stringify(j))
        }
      } catch { /* 原样返回 */ }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': out.length })
      res.end(out)
      return
    }
    res.writeHead(upRes.statusCode, responseHeaders(upRes.headers))
    upRes.on('error', () => { try { res.end() } catch {} })
    res.on('error', () => { try { up.abort() } catch {} })
    upRes.pipe(res)
    res.once('finish', () => {
      log({ type: 'proxy_done', method, path: pathStr, status: upRes.statusCode, ms: Date.now() - t0, route: viaProxy ? 'proxy' : 'direct' })
    })
    return
  }
}

// ---------- 路由 ----------
function isLoopback(req) {
  const a = req.socket.remoteAddress || ''
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const p = url.pathname
  try {
    // 管理 API 和 /health 只允许本机回环访问（无密码）；/v1/* 走各自 Bearer
    if (!p.startsWith('/v1/') && !isLoopback(req)) {
      return json(res, 403, { error: { message: '仅本机回环可访问', type: 'forbidden' } })
    }

    // CSRF 防护：服务只绑 127.0.0.1，但浏览器里任意网页都能向
    // 127.0.0.1:3001 发写请求（text/plain 还能绕过 CORS preflight）。
    // 写操作（非 GET/HEAD）+ 带 Origin 且不是本服务自己 → 一律拒绝。
    // curl / 脚本不发 Origin，不受影响；浏览器表单/跨站 fetch 一定带 Origin。
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && p.startsWith('/admin/api/')) {
      const origin = req.headers.origin || ''
      const ref = req.headers.referer || ''
      const site = req.headers['sec-fetch-site'] || ''
      let bad = false
      if (origin) {
        try {
          const o = new URL(origin)
          const selfHost = req.headers.host || ''
          bad = o.host !== selfHost
        } catch { bad = true }
      } else if (site && site !== 'same-origin' && site !== 'none') {
        // 有 Sec-Fetch-Site 但明确是跨站/同站非同源
        bad = true
      } else if (ref) {
        try {
          const r = new URL(ref)
          bad = r.host !== (req.headers.host || '')
        } catch { bad = true }
      }
      if (bad) {
        log({ type: 'csrf_block', path: p, origin: origin || ref || site })
        return json(res, 403, { ok: false, error: '跨站请求已拒绝（Origin 不匹配）。请在 OpenChamber 面板操作。' })
      }
    }

    // 管理 API
    if (p.startsWith('/admin/api/')) {
      const action = p.slice('/admin/api/'.length)

      if (action === 'state' && req.method === 'GET') {
        // 余额不再随面板轮询自动刷新（避免被上游风控当成高频探测）。
        // 只有面板显式带 refresh=1（点「刷新余额」按钮）才碰上游。
        if (url.searchParams.get('refresh') === '1') touchQuota().catch(() => {})
        // 主力号 = 手动指定优先否则列表顺序第一个可用
        const primary = effectivePrimary()
        return json(res, 200, {
          // 主力档 deepseek-v4.1-flash 走哪家：点哪张卡切哪家并落盘。
          backend: state.backend,
          primaryId: primary ? primary.id : null,
          manualPrimary: !!state.primaryId,
          // 手动指定的号还在但暂时不可用（额度低/用尽）时，让面板说清「是它被跳过」，
          // 而不是让人以为主力选择又被重置了。
          manualPrimaryId: state.primaryId || null,
          manualPrimaryStatus: state.primaryId
            ? (state.accounts.find(a => a.id === state.primaryId)?.status ?? null)
            : null,
          // 主力号始终排第一位（面板按这个顺序渲染，避免手动切换后看起来“又切回去了”）
          accounts: [...state.accounts].sort((a, b) =>
            (a.id === (primary?.id) ? -1 : 0) - (b.id === (primary?.id) ? -1 : 0)
          ).map(publicAccount),
          // 手动主力被跳过时给出原因：该号在该模型上正被上游限流（429 短时冷却）
          cooling: modelCooldowns.active().map(c => ({
            account: state.accounts.find(a => a.id === c.accId)?.name || '',
            model: c.model, waitSec: c.waitSec,
          })),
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
        // 登录窗口里的 machine_id 是随机的；让请求头（平台/架构）按这个
        // machine_id 派生，和登录后 ensureDevice 保留下来的设备画像一致。
        flow.runtime = { ...deviceProfile(flow.machineId), ...rt }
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
        if (item.flow.origin && item.flow.origin !== GATEWAY) {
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

      if (action === 'account/primary' && req.method === 'POST') {
        // 面板点击账号名切换主力：传 id 设为手动主力，传空恢复自动顺序。
        // 点任一 QW 账号 = 切回 QW 线（主力档走该号所在池），所以一并把后端切回 qwenwork。
        const { id } = await readBody(req)
        if (!id) state.primaryId = null
        else {
          const acc = state.accounts.find(a => a.id === id)
          if (!acc) return json(res, 404, { error: '账号不存在' })
          state.primaryId = id
        }
        state.backend = 'qwenwork'
        saveState()
        const primary = effectivePrimary()
        return json(res, 200, { ok: true, backend: state.backend, primaryId: primary ? primary.id : null, manual: !!state.primaryId })
      }

      if (action === 'account/delete' && req.method === 'POST') {
        const { id } = await readBody(req)
        state.accounts = state.accounts.filter(a => a.id !== id)
        if (state.primaryId === id) state.primaryId = null
        saveState()
        return json(res, 200, { ok: true })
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

      if (action === 'backend/switch' && req.method === 'POST') {
        // 点卡切换：点千问卡→qwenwork，点 opencode 卡→opencode。
        // 只保留 qwenwork / opencode 两条线。
        const { backend } = await readBody(req)
        const want = String(backend || '').trim().toLowerCase()
        if (!['qwenwork', 'opencode'].includes(want)) {
          return json(res, 400, { ok: false, error: '只支持 qwenwork / opencode' })
        }
        // 切到 opencode：必须能读到 OpenCode Go 凭据，否则切过去全 503
        if (want === 'opencode' && !openCodeGoKey()) {
          return json(res, 400, { ok: false, error: 'opencode 线路需要 OpenCode Go 凭据：先在 OpenCode 里登录 Go 订阅' })
        }
        const before = state.backend
        state.backend = want
        saveState()
        log({ type: 'backend_switch', from: before, to: want })
        return json(res, 200, { ok: true, before, now: want })
      }

      if (action === 'quota/refresh-all' && req.method === 'POST') {
        // 节点栏「刷新」：并发查一遍所有千问账号余额（打上游）。
        // 绕过 touchQuota 的最小间隔与 in-flight 合流——这是用户显式点击，不该被吞。
        const out = []
        for (const acc of state.accounts) {
          try {
            await refreshAccount(acc, { force: true })
            out.push({ id: acc.id, name: acc.name || acc.uid, ok: true, remaining: acc.quota?.remaining ?? null })
          } catch (e) {
            out.push({ id: acc.id, name: acc.name || acc.uid, ok: false, error: redact(e.message || String(e)) })
          }
        }
        saveState()
        log({ type: 'quota_refresh_all', ok: out.filter(x => x.ok).length, fail: out.filter(x => !x.ok).length })
        return json(res, 200, { ok: true, results: out })
      }

      if (action === 'account/pick-richest' && req.method === 'POST') {
        // 节点栏「反代」/默认：只在千问账号里挑「折合人民币剩余」最多的那个。
        // 永不自动选 opencode（opencode 只接受手动点卡）。
        const body = await readBody(req).catch(() => ({}))
        if (body && body.fresh !== false) {
          for (const acc of state.accounts) {
            try { await refreshAccount(acc, { force: true }) } catch {}
          }
          saveState()
        }
        const cands = []
        for (const acc of state.accounts) {
          if (!acc.access || acc.claimOnly) continue
          const rem = Number(acc.quota?.remaining) || 0
          cands.push({
            kind: 'qw', id: acc.id, label: accLabel(acc),
            credit: rem, cny: +(rem * creditCny(acc)).toFixed(2),
          })
        }
        if (!cands.length) return json(res, 400, { ok: false, error: '没有可用的千问账号' })
        const ranked = cands.sort((a, b) => b.cny - a.cny)
        const best = ranked[0]
        state.primaryId = best.id
        state.backend = 'qwenwork'
        saveState()
        log({ type: 'pick_richest', kind: best.kind, target: best.label, cny: best.cny, credit: best.credit })
        return json(res, 200, {
          ok: true, kind: best.kind, account: best.label, remaining: best.credit, cny: best.cny,
          ranked: ranked.map(x => ({ kind: x.kind, name: x.label, credit: x.credit, cny: x.cny })),
        })
      }

      if (action === 'secrets/set' && req.method === 'POST') {
        // 代理出口/控制口：只允许这两个键，写 ~/.config/muse-proxy/env 后重启代理生效。
        const { k, v } = await readBody(req).catch(() => ({}))
        const key = String(k || '').trim()
        const val = String(v ?? '').trim()
        if (!['MUSE_PROXY_HTTP', 'MUSE_PROXY_CTL'].includes(key)) {
          return json(res, 400, { ok: false, error: '只允许 MUSE_PROXY_HTTP / MUSE_PROXY_CTL' })
        }
        if (val && !/^[^:\s]+:\d+$/.test(val)) {
          return json(res, 400, { ok: false, error: '格式应为 host:port（清空则留空直连）' })
        }
        try {
          writeEnvPatch(MUSE_ENV_FILE, { [key]: val })
        } catch (e) { return json(res, 500, { ok: false, error: redact(e.message || String(e)) }) }
        reloadProxyConfig()
        await clash.refreshGroup().catch(() => {})
        log({ type: 'proxy_env', key, ok: true });
        return json(res, 200, { ok: true, message: '已写入并生效' })
      }

      if (action === 'gateway/restart' && req.method === 'POST') {
        // 重启自己：延迟 1 秒执行，让本次响应先回去。只在 systemd 下有效。
        log({ type: 'gateway_restart', by: 'panel' });
        try {
          const { spawn } = await import('node:child_process')
          spawn('bash', ['-c', 'sleep 1; systemctl --user restart qw-gateway'], { detached: true, stdio: 'ignore' }).unref()
        } catch (e) { return json(res, 500, { ok: false, error: '拉起重启失败（可能不在 systemd 下）' }) }
        return json(res, 200, { ok: true, message: '网关约 1 秒后重启，稍后刷新页面' })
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
      return json(res, 200, {
        ok: true, wasm: rt.ok, accounts: state.accounts.length,
        models: Object.keys(PUBLIC_MODELS),
        backend: state.backend,
      })
    }

    // 原 muse-proxy 的本地运维端点
    if (p.startsWith('/__')) {
      if (p === '/__health' || p === '/__switch' || p === '/__probe-now' || p === '/__clash-refresh' || p === '/__clash-delay') {
        const handled = await handleLocalProxyEndpoint(req, res, url, req.method || 'GET')
        if (handled !== false) return
      }
      return sendProxyError(res, 404, `未知本地端点：${p}`)
    }

    // 其余路径（/zen/go/*、/models 等）全部按原 muse-proxy 规则转发上游
    return await handleProxyRequest(req, res, url)
  } catch (error) {
    const e = error instanceof ProviderError ? error : new ProviderError(redact(error.message || 'internal error'), 500)
    if (!res.headersSent) json(res, e.status ?? 500, { error: { message: e.message, type: e.code } })
    else res.end()
  }
})

const HOST = process.env.HOST || '127.0.0.1'

// muse-proxy 专用网关 Key 自检：state 里必须有一把启用的 'muse-proxy' key，
// 且 ~/.config/muse-proxy/qw-gateway.key 文件内容与之完全一致（代理靠它调网关 /v1）。
// 对不上代理全挂，所以开机自愈、删了也自动重建；改用明文 env（MUSE_PROXY_QW_API_KEY）时跳过文件同步。
const GW_KEY_FILE = process.env.MUSE_PROXY_QW_API_KEY_FILE || path.join(os.homedir(), '.config/muse-proxy/qw-gateway.key')
function ensureMuseProxyKey() {
  if (process.env.MUSE_PROXY_QW_API_KEY) return
  let k = state.keys.find(x => x.name === 'muse-proxy' && !x.disabled)
  if (!k) {
    k = { id: randomUUID(), name: 'muse-proxy', key: 'sk-qw-' + randomBytes(24).toString('hex'), createdAt: Date.now(), requests: 0, disabled: false }
    state.keys.push(k)
    saveState()
    log({ type: 'gw_key', op: 'auto-create', name: 'muse-proxy' })
  }
  let cur = null
  try { cur = readFileSync(GW_KEY_FILE, 'utf8').trim() } catch {}
  if (cur !== k.key) {
    try {
      mkdirSync(path.dirname(GW_KEY_FILE), { recursive: true })
      writeFileSync(GW_KEY_FILE, k.key + '\n', { mode: 0o600 })
      log({ type: 'gw_key', op: 'sync-file' })
    } catch (e) { log({ type: 'gw_key', op: 'sync-file-fail', error: redact(e.message || String(e)) }) }
  }
}

// 合并后无需再拉起 muse-proxy：代理分流已在本进程内处理。
ensureMuseProxyKey()
if (proxyRuntime.ctl) {
  clash.refreshGroup().catch(() => {})
  setInterval(() => { clash.currentGroup(false).catch(() => {}) }, 15000).unref()
}
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { setTimeout(() => process.exit(0), 200) })
}

server.listen(PORT, HOST, () => {
  const rt = runtimeInfo()
  console.log(`[qwen-gateway] listening :${PORT} (merged proxy + gateway, upstream ${UPSTREAM_HOST})`)
  console.log(`[qwen-gateway] wasm   ${rt.ok ? 'OK ' + rt.sha256.slice(0, 16) + ' ' + rt.bytes + 'B' : 'MISSING ' + rt.error}`)
})

// 启动时补齐设备画像与指纹盐值（老账号没有这两个字段）
for (const acc of state.accounts) { try { ensureDevice(acc) } catch {} }
saveState()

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

// 内存 Map 定期清理：这些表按会话/账号累积，长跑会缓慢上涨。
// 每 10 分钟扫一遍，删掉 6 小时没再出现过的条目（会话早已结束，指纹也没用了）。
const SWEEP_MS = 10 * 60 * 1000
const STALE_MS = 6 * 60 * 60 * 1000
function sweepMaps() {
  const now = Date.now()
  let n = 0
  for (const [k, v] of cacheSessions) {
    const at = Number(v?.lastAt || v?.compactAt || 0)
    if (!at || now - at > STALE_MS) { cacheSessions.delete(k); n++ }
  }
  for (const [k, v] of compactionSeen) {
    if (!v || now - Number(v) > STALE_MS) { compactionSeen.delete(k); n++ }
  }
  for (const [k, v] of diagAt) {
    if (!v || now - Number(v) > STALE_MS) { diagAt.delete(k); n++ }
  }
  for (const [k, v] of flows) {
    if (!v?.createdAt || now - v.createdAt > 30 * 60 * 1000) { flows.delete(k); n++ }
  }
  if (n) log({ type: 'map_sweep', removed: n })
}
setInterval(sweepMaps, SWEEP_MS).unref()


// 余额刷新口径（以风控优先）：
//   ① 定时全量刷新默认关闭（QW_BALANCE_REFRESH_MS=0），需要时显式开；
//   ② 请求前不补刷余额——选号用现有 state，过期就过期，宁可偶发撞一次 402；
//   ③ 只有失败后才诊断一次（每号每分钟最多一次），以及面板手动刷新 / 全部刷新。
// 单条消息的积分消耗不再计算：上游只返回 remaining，差值受并发与赠送到账干扰，算不准。
