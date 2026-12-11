// WorkBuddy（CodeBuddy 国内版）直连客户端，内置在网关里。
//
// 为什么自己实现：原来它是一个独立的 Python FastAPI 服务（3247 行，跑在 8789），
// 只为代理一条 deepseek 对话。这里只移植实际用到的那条路——
// POST /v2/chat/completions（OpenAI chat 形状）——省掉一个进程与一个 systemd 单元。
//
// 没有移植的部分（明确取舍，不是遗漏）：
//   · /v1/responses、/v1/messages 两种协议转换（网关内部只用 chat）
//   · 熔断器、限流器、重试换模型（出问题由网关的重试链兜）
//   · 脱敏、模型列表装饰
// 剩余额度（credits 查询）：已接，见下文 wbQuota。用的是官方计费端点（只读），
// 与官网/App 显示一致：个人号走 /billing/meter/get-user-resource-summary，
// 剩余 = 各积分包 CycleRemainCapacity 之和；企业号走 /billing/meter/get-enterprise-user-usage。
//
// 鉴权与指纹来自官方客户端的实测抓包：本地 ~/.codebuddy-session.json 存 accessToken，
// 请求必须带一套 IDE 指纹头，否则上游直接拒。

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, unlinkSync, chmodSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

// 国内 CodeBuddyIDE 版本（与官方客户端一致，改错会被上游识别为异常客户端）
const IDE_VERSION = process.env.WB_IDE_VERSION || '4.12.0'
const ENDPOINT = process.env.WB_ENDPOINT || 'https://copilot.tencent.com'
const SESSION_FILE = process.env.WB_SESSION_FILE || path.join(os.homedir(), '.codebuddy-session.json')
// 多账号目录：一号一文件 `wb-<uid>.json`（社区通行做法：auths/ 目录自发现）。
// 老的单文件 SESSION_FILE 照读（不强制迁移），同 uid 在目录里已有则目录优先。
const SESSION_DIR = process.env.WB_SESSION_DIR || path.join(os.homedir(), '.codebuddy-sessions')

// WB 侧模型名。注意 [1M] 只是 /v1/models 里的**展示后缀**，上游不认，
// 转发前必须剥掉（实测带后缀会 400 code 11102 "service info not found"）。
export const WB_DEFAULT_MODEL = process.env.WB_MODEL || 'deepseek-v4.1-flash'

/**
 * 剥掉展示用后缀：上下文标记 [1M] / [256k] 与倍率 (x0.34)。
 * 客户端会把 /v1/models 里的 id 原样回传，两者可能叠加，
 * 所以循环剥到稳定为止（最多 4 轮，防死循环）。
 */
export function normalizeWbModel(model) {
  if (typeof model !== 'string' || !model) return model
  let cleaned = model
  for (let i = 0; i < 4; i++) {
    const next = cleaned
      .replace(/\s*\(x[\d.]+\)\s*$/i, '')
      .replace(/\s*\[(?:\d+[kKmM])\]\s*$/, '')
      .trim()
    if (next === cleaned) break
    cleaned = next
  }
  return cleaned || model
}

/** 读 accessToken；file 省略时读老单文件（兼容）。多账号走 getWbSession 拿各文件的 token。 */
export function readWbToken(file) {
  try {
    const j = JSON.parse(readFileSync(file || SESSION_FILE, 'utf8'))
    const t = j?.auth?.accessToken || j?.accessToken || j?.token
    return typeof t === 'string' && t ? t : null
  } catch {
    return null
  }
}

export function wbConfigured() {
  return listWbSessions().length > 0
}

/** 从 JWT 里解出 sub / preferred_username（不验签，只做身份识别）。 */
function jwtClaims(tok) {
  try {
    const parts = String(tok || '').split('.')
    if (parts.length < 2) return {}
    const p = parts[1] + '='.repeat((4 - (parts[1].length % 4)) % 4)
    return JSON.parse(Buffer.from(p, 'base64url').toString('utf8'))
  } catch {
    return {}
  }
}

/** 会话的稳定身份：account.uid 优先，其次 token 的 sub。 */
export function uidOfSession(sess) {
  const u = sess?.account?.uid
  if (u) return String(u)
  const at = sess?.auth?.accessToken
  if (typeof at === 'string' && at.startsWith('eyJ')) return String(jwtClaims(at).sub || '')
  return ''
}

/**
 * 面板显示名：优先手机号后四位（JWT preferred_username），
 * 其次 uin 后四位，再其次昵称，最后 uid（分不清的那种）。
 * 返回 {tail, nickname, source}；tail 就是要拼在「腾讯-」后面的部分。
 */
export function wbDisplayName(meta) {
  let phone = '', nickname = meta?.nickname || ''
  const sess = meta?.file ? readWbSessionFile(meta.file) : null
  const at = sess?.auth?.accessToken
  if (typeof at === 'string' && at.startsWith('eyJ')) {
    const c = jwtClaims(at)
    phone = String(c.preferred_username || '').replace(/\D/g, '')
    if (!nickname) nickname = String(c.nickname || '')
  }
  if (phone.length >= 4) return { tail: phone.slice(-4), nickname, source: 'phone' }
  const uin = String(meta?.uin || '').replace(/\D/g, '')
  if (uin.length >= 4) return { tail: uin.slice(-4), nickname, source: 'uin' }
  if (nickname) return { tail: nickname, nickname, source: 'nickname' }
  const uid = String(meta?.uid || '')
  return { tail: uid.replace(/[^0-9a-z]/gi, '').slice(-4), nickname, source: 'uid' }
}

function readWbSessionFile(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (!j || typeof j !== 'object') return null
    return j
  } catch {
    return null
  }
}

/**
 * 列出全部 WB 会话：目录 `wb-*.json` + 老单文件（同 uid 去重，目录优先）。
 * 返回 [{uid, nickname, uin, enterpriseId, file, legacy}]，只含元信息、不含 token。
 */
export function listWbSessions() {
  const out = []
  const seen = new Set()
  let dirFiles = []
  try {
    dirFiles = readdirSync(SESSION_DIR)
      .filter((f) => f.endsWith('.json') && !f.includes('.bak') && !f.includes('.tmp'))
      .sort()
  } catch {}
  for (const f of dirFiles) {
    const file = path.join(SESSION_DIR, f)
    const sess = readWbSessionFile(file)
    const uid = uidOfSession(sess)
    if (!uid || seen.has(uid)) continue
    seen.add(uid)
    out.push({
      uid,
      nickname: sess?.account?.nickname || '',
      uin: sess?.account?.uin ? String(sess.account.uin) : '',
      enterpriseId: sess?.account?.enterpriseId || '',
      file,
      legacy: false,
    })
  }
  const legacy = readWbSessionFile(SESSION_FILE)
  const luid = uidOfSession(legacy)
  if (luid && !seen.has(luid)) {
    out.push({
      uid: luid,
      nickname: legacy?.account?.nickname || '',
      uin: legacy?.account?.uin ? String(legacy.account.uin) : '',
      enterpriseId: legacy?.account?.enterpriseId || '',
      file: SESSION_FILE,
      legacy: true,
    })
  }
  return out
}

/** 取指定会话（{sess, file}）；uid 为空取第一个；找不到返回 null。 */
export function getWbSession(uid) {
  const all = listWbSessions()
  if (!all.length) return null
  if (uid) {
    const hit = all.find((s) => s.uid === String(uid))
    if (!hit) return null
    const sess = readWbSessionFile(hit.file)
    if (!sess) return null
    return { sess, meta: hit }
  }
  const first = all[0]
  const sess = readWbSessionFile(first.file)
  if (!sess) return null
  return { sess, meta: first }
}

const hex = (n) => randomBytes(n).toString('hex')

/**
 * 官方 IDE 指纹头。这些字段不是可选的——上游按它们判断请求是否来自官方客户端。
 * 保留与 Python 版完全相同的键名与取值来源，避免行为漂移。
 */
function ideHeaders(model, conversationId) {
  return {
    'user-agent': `CodeBuddyIDE/${IDE_VERSION} CodeBuddy/${IDE_VERSION}`,
    accept: '*/*',
    'accept-language': '*',
    'sec-fetch-mode': 'cors',
    'x-requested-with': 'XMLHttpRequest',
    'x-ide-name': 'CodeBuddyIDE',
    'x-ide-type': 'CodeBuddyIDE',
    'x-ide-version': IDE_VERSION,
    'x-product': 'SaaS',
    'x-product-code': 'codebuddy',
    'x-product-version': IDE_VERSION,
    'x-env-id': 'production',
    'x-domain': 'www.codebuddy.cn',
    'x-agent-intent': 'craft',
    'x-model-id': model,
    'x-conversation-id': conversationId,
  }
}

/**
 * 调 WorkBuddy 的对话接口，返回原始 Response（流式）。
 *
 * 上游始终以 stream 方式调用，即使客户端要非流式——这样 usage/credit
 * 能稳定拿到（上游的 usage 只出现在流末尾的帧里）。
 *
 * @param {object} body  客户端请求体（OpenAI chat 形状）
 * @param {object} o
 * @param {string} [o.model]     要用的上游模型名，默认 WB_DEFAULT_MODEL
 * @param {string} [o.sessionId] 会话标识，用于固定 conversation-id
 * @param {string} [o.token]     直接给 token（多账号：按选中会话取）；不给则读老单文件
 * @param {string} [o.tokenHint] token 拿不到时报错里提示哪个文件
 * @returns {Promise<Response>}
 */
export async function wbChatResponse(body, { model, sessionId, token, tokenHint, signal } = {}) {
  const tk = token || readWbToken()
  if (!tk) {
    throw new Error(`WorkBuddy 未登录：缺少 ${tokenHint || SESSION_FILE}（在 CodeBuddy IDE 里登录一次即可生成）`)
  }
  const upstreamModel = normalizeWbModel(String(model || body?.model || WB_DEFAULT_MODEL))
  // conversation-id 在同一个网关会话内保持稳定，上游据此串联多轮上下文
  const convId = sessionId && String(sessionId).length >= 8
    ? String(sessionId).slice(-32).padEnd(32, '0')
    : hex(16)

  const payload = { ...body, model: upstreamModel }
  // 上游对大 body 要求 gzip，否则会被拒或很慢
  payload.stream = true
  if (!payload.stream_options) payload.stream_options = { include_usage: true }
  else if (payload.stream_options.include_usage !== true) payload.stream_options.include_usage = true
  if (!payload.max_tokens) payload.max_tokens = 393216
  // 上游限制工具数量（约 30~50 个），超出会整单被拒
  if (Array.isArray(payload.tools) && payload.tools.length > 30) payload.tools = payload.tools.slice(0, 30)
  delete payload.model_config
  delete payload.stream_to_upstream
  delete payload.accountId

  const headers = {
    ...ideHeaders(upstreamModel, convId),
    Authorization: `Bearer ${tk}`,
    'content-type': 'application/json',
    'x-request-id': hex(16),
  }
  const res = await fetch(ENDPOINT + '/v2/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    // 客户端断开时由调用方 abort（signal）：上游收到断连会停止生成，少扣 credit
    signal: signal
      ? AbortSignal.any([AbortSignal.timeout(Number(process.env.WB_TIMEOUT_MS || 300000)), signal])
      : AbortSignal.timeout(Number(process.env.WB_TIMEOUT_MS || 300000)),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`WorkBuddy 上游 HTTP ${res.status}：${text.slice(0, 300) || '无响应体'}`)
  }
  return res
}

/** 从 WB 的 SSE 帧里取 usage（它带 credit 字段，是真实的单条扣分）。 */
export function wbUsageOf(frame) {
  if (!frame || typeof frame !== 'object') return null
  const u = frame.usage
  if (u && typeof u === 'object' && Object.keys(u).length) return u
  const r = frame.response
  if (r && typeof r === 'object' && r.usage) return r.usage
  return null
}

// ---------- 剩余额度（官方计费端点，只读）----------
//
// 个人号：POST {base}/billing/meter/get-user-resource-summary {}
//   → data.Packages[]，只算 CapacityUnit==='credits' 的包，
//   剩余 = Σ CycleRemainCapacity（与官网/App 顶部"剩余积分"一致，实测对得上）。
// 企业号（account.enterpriseId 非空）：POST {base}/billing/meter/get-enterprise-user-usage {}
//   → 剩余 = limitNum - credit（注意 credit 是已用，不是余额）。
// base 取会话文件 auth.domain（客户端自己连的就是对的），
// 打不通才回退 copilot.tencent.com。
const WB_BILLING_FALLBACK = process.env.WB_BILLING_BASE || 'https://copilot.tencent.com'

function wbBillingBases(domain) {
  const bases = []
  const d = String(domain || '').replace(/\/+$/, '')
  if (d) bases.push('https://' + d)
  if (!bases.includes(WB_BILLING_FALLBACK)) bases.push(WB_BILLING_FALLBACK)
  return bases
}

const wbNum = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const wbRound = (v) => Math.round(Number(v) * 1e4) / 1e4

async function wbBillingPost(url, token, uid, domain, body, ms = 15000, extraHeaders = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      ...(uid ? { 'X-User-Id': uid } : {}),
      ...(domain ? { 'X-Domain': domain } : {}),
      ...extraHeaders,
      'User-Agent': `CodeBuddyIDE/${IDE_VERSION} CodeBuddy/${IDE_VERSION}`,
    },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(ms),
  })
  const j = await r.json().catch(() => null)
  if (!r.ok) {
    const e = new Error(`WB 计费 HTTP ${r.status}`)
    e.status = r.status
    e.body = j
    throw e
  }
  if (!j || !['0', '200', 0, 200].includes(j.code)) {
    const e = new Error(`WB 计费 code=${j?.code} ${String(j?.msg || '').slice(0, 80)}`)
    e.body = j
    throw e
  }
  return j
}

/** accessToken 过期（401）时用 refreshToken 续一次，并回写同一个会话文件。 */
async function wbRefreshSession(sess, file) {
  const rt = sess?.auth?.refreshToken
  if (!rt) throw new Error('WB 登录态过期且无 refreshToken，需去 CodeBuddy IDE 重新登录')
  const uid = sess?.account?.uid || ''
  const domain = sess?.auth?.domain || ''
  let lastErr = null
  for (const base of wbBillingBases(domain)) {
    try {
      const r = await fetch(base + '/v2/plugin/auth/token/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'X-Refresh-Token': rt,
          'X-Auth-Refresh-Source': 'plugin',
          ...(uid ? { 'X-User-Id': uid } : {}),
          ...(domain ? { 'X-Domain': domain } : {}),
          'User-Agent': `CodeBuddyIDE/${IDE_VERSION} CodeBuddy/${IDE_VERSION}`,
        },
        body: '{}',
        signal: AbortSignal.timeout(15000),
      })
      const j = await r.json().catch(() => null)
      const inner = j?.data || {}
      if (r.ok && ['0', 0].includes(j?.code) && inner.accessToken) {
        sess.auth.accessToken = inner.accessToken
        if (inner.refreshToken) sess.auth.refreshToken = inner.refreshToken
        try {
          writeFileSync(file || SESSION_FILE, JSON.stringify(sess, null, 2))
        } catch {}
        return sess
      }
      lastErr = new Error(`WB 续期失败 HTTP ${r.status} ${String(j?.msg || '').slice(0, 60)}`)
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr || new Error('WB 续期失败')
}

function parseWbSummary(j) {
  const data = j?.data
  if (!data || !Array.isArray(data.Packages)) throw new Error('WB 计费响应结构无法识别')
  const pkgs = data.Packages.filter((p) => !p?.CapacityUnit || p.CapacityUnit === 'credits')
  let remain = 0, frozen = 0, total = 0
  for (const p of pkgs) {
    remain += Math.max(0, wbNum(p.CycleRemainCapacity))
    frozen += Math.max(0, wbNum(p.CycleFrozenCapacity))
    total += Math.max(0, wbNum(p.CycleTotalCapacity))
  }
  return { remaining: wbRound(remain), frozen: wbRound(frozen), total: wbRound(total), packages: pkgs.length, fetchedAt: Date.now() }
}

function parseWbEnterprise(j) {
  // 兼容多层信封：data / data.Data / data.data
  let d = j?.data || {}
  if (d.Data && typeof d.Data === 'object') d = d.Data.data && typeof d.Data.data === 'object' ? d.Data.data : d.Data
  if (d.data && typeof d.data === 'object') d = d.data
  const limit = d.limit_num ?? d.limitNum
  const used = d.used_num ?? d.usedNum
  const credit = d.credit
  const lim = limit != null ? wbNum(limit) : null
  if (lim === -1) return { remaining: null, unlimited: true, used: used != null ? wbRound(used) : null, fetchedAt: Date.now() }
  if (lim != null && used != null) {
    return { remaining: wbRound(Math.max(0, lim - wbNum(used))), total: wbRound(lim), used: wbRound(used), fetchedAt: Date.now() }
  }
  // 该端点的 credit 是已用：剩余 = limitNum - credit
  if (lim != null && credit != null) {
    return { remaining: wbRound(Math.max(0, lim - wbNum(credit))), total: wbRound(lim), used: wbRound(credit), fetchedAt: Date.now() }
  }
  throw new Error('WB 企业用量响应结构无法识别')
}

/**
 * 查指定会话文件的 WB 剩余额度。401 自动续期一次并重试；其他错误按 base 逐个试。
 * 同一文件的并发查询会合流——WB 的 refreshToken 也是轮换式的，两个并发 401
 * 同时去续期，后一个会拿着已作废的 token 被拒，账号容易被判异常。
 * 返回 { remaining, frozen?, total?, unlimited?, packages?, fetchedAt }。
 */
const wbQuotaInflight = new Map()
export function wbQuotaForFile(file) {
  const key = path.resolve(String(file || SESSION_FILE))
  const cur = wbQuotaInflight.get(key)
  if (cur) return cur
  const p = doWbQuotaForFile(file).finally(() => {
    if (wbQuotaInflight.get(key) === p) wbQuotaInflight.delete(key)
  })
  wbQuotaInflight.set(key, p)
  return p
}

async function doWbQuotaForFile(file) {
  let sess = readWbSessionFile(file)
  if (!sess?.auth?.accessToken) throw new Error(`WorkBuddy 未登录：缺少 ${file}（在 CodeBuddy IDE 登录一次生成）`)
  const uid = sess?.account?.uid || ''
  const domain = sess?.auth?.domain || ''
  const enterpriseId = sess?.account?.enterpriseId || ''
  const attempt = async () => {
    let lastErr = null
    for (const base of wbBillingBases(domain)) {
      try {
        if (enterpriseId) {
          const entHeaders = { 'X-Enterprise-Id': enterpriseId };
          // 企业口径无 /v2 前缀；404 才试 /v2 变体
          try {
            const j = await wbBillingPost(base + '/billing/meter/get-enterprise-user-usage',
              sess.auth.accessToken, uid, domain, {}, 15000, entHeaders)
            return { ...parseWbEnterprise(j), enterprise: true }
          } catch (e) {
            if (e?.status === 404) {
              const j = await wbBillingPost(base + '/v2/billing/meter/get-enterprise-user-usage',
                sess.auth.accessToken, uid, domain, {}, 15000, entHeaders)
              return { ...parseWbEnterprise(j), enterprise: true }
            }
            throw e
          }
        }
        const j = await wbBillingPost(base + '/billing/meter/get-user-resource-summary',
          sess.auth.accessToken, uid, domain, {})
        return parseWbSummary(j)
      } catch (e) {
        if (e?.status === 401) throw e
        lastErr = e
      }
    }
    throw lastErr || new Error('WB 计费用尽所有入口')
  }
  try {
    return await attempt()
  } catch (e) {
    if (e?.status === 401) {
      sess = await wbRefreshSession(readWbSessionFile(file) || sess, file)
      return await attempt()
    }
    throw e
  }
}

/** 查 WB 剩余额度（兼容入口：默认第一个会话）。多账号走 wbQuotaForFile。 */
export async function wbQuota() {
  const hit = getWbSession()
  if (!hit) throw new Error(`WorkBuddy 未登录：缺少 ${SESSION_FILE}（在 CodeBuddy IDE 登录一次生成）`)
  return wbQuotaForFile(hit.meta.file)
}

/**
 * 粘贴导入 WB 会话：接受本机 `.codebuddy-session.json` 的完整内容
 * （嵌套形 {auth:{accessToken,...},account:{uid,...}}），也接受扁平形
 * {accessToken, refreshToken, uid, nickname}。
 * 拒绝 5.6.2+ 加密信封（{"$wbEncrypted":...}，密钥只在客户端内存，拿来也用不了）。
 * 落盘到 SESSION_DIR/wb-<uid>.json（0600，同 uid 覆盖=重新登录更新）。
 */
export function importWbSession(data) {
  let j = data
  if (typeof j === 'string') {
    try {
      j = JSON.parse(j)
    } catch {
      throw new Error('粘贴的内容不是合法 JSON')
    }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('会话内容形状不对')
  const flat = !j.auth && (j.accessToken || j.access_token || j.at)
  const auth = flat
    ? { accessToken: j.accessToken || j.access_token || j.at, refreshToken: j.refreshToken || j.refresh_token || j.rt || '', domain: j.domain || '' }
    : j.auth || {}
  const account = flat
    ? { uid: j.uid || '', nickname: j.nickname || '', uin: j.uin || '', enterpriseId: j.enterpriseId || '' }
    : j.account || {}
  const at = auth.accessToken
  if (!at || typeof at !== 'string') throw new Error('缺少 accessToken')
  if (at.includes('$wbEncrypted') || at.includes('envelope')) {
    throw new Error('这是 5.6.2+ 加密信封（$wbEncrypted），密钥只在客户端内存，导出来也用不了；请从旧版客户端或 web 登录拿明文 token')
  }
  if (!at.startsWith('eyJ')) throw new Error('accessToken 不是 JWT（应以 eyJ 开头），可能粘错了')
  let uid = account.uid ? String(account.uid) : ''
  if (!uid) uid = String(jwtClaims(at).sub || '')
  if (!uid) {
    const name = account.nickname || jwtClaims(at).preferred_username || ''
    if (!name) throw new Error('拿不到 uid（token 里无 sub），请用完整会话文件内容导入')
    uid = 'nick-' + String(name).replace(/[^\w-]+/g, '').slice(-12)
  }
  try {
    mkdirSync(SESSION_DIR, { recursive: true, mode: 0o700 })
  } catch {}
  const file = path.join(SESSION_DIR, `wb-${uid}.json`)
  const existed = existsSync(file)
  const sess = {
    account: { uid, nickname: account.nickname || '', uin: account.uin ? String(account.uin) : '', enterpriseId: account.enterpriseId || '' },
    auth: { accessToken: at, refreshToken: auth.refreshToken || '', domain: auth.domain || '', tokenType: 'Bearer' },
  }
  writeFileSync(file, JSON.stringify(sess, null, 2), { mode: 0o600 })
  try {
    chmodSync(file, 0o600)
  } catch {}
  return { uid, nickname: sess.account.nickname, file, updated: existed }
}

/** 删除指定 WB 会话：文件移入 .bak（可恢复）。 */
export function deleteWbSession(uid) {
  const hit = getWbSession(uid)
  if (!hit) throw new Error('找不到这个 WB 会话')
  const bak = hit.meta.file + '.bak.' + new Date().toISOString().slice(0, 10)
  try {
    writeFileSync(bak, readFileSync(hit.meta.file))
  } catch {}
  try {
    unlinkSync(hit.meta.file)
  } catch (e) {
    throw new Error('删除失败：' + (e.message || String(e)))
  }
  return { uid: hit.meta.uid, bak }
}