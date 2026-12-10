// 千问办公余额/钱包查询 —— 逆向自官方客户端 2.1.0（app.asar）
// prod adapter 上可用：account-context / balance / wallets。
// 每日领取/兑换码已下线（prod 主栈无此路由，见 git 历史），本文件只保留余额相关。
import { GATEWAY, clientHeaders } from './constants.mjs'

const API_BASE = process.env.QWENWORK_API_BASE || GATEWAY
export const BALANCE_PATH = '/api/v1/adapter/user/balance'
export const WALLETS_PATH = '/api/v1/adapter/user/wallets'

const timeout = signal => signal || AbortSignal.timeout(20000)

function headers(acc, { json = true } = {}) {
  return {
    ...clientHeaders(acc.device || {}),
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    Authorization: `Bearer ${acc.access}`,
  }
}

async function call(acc, path, { fetchImpl = fetch, signal } = {}) {
  const response = await fetchImpl(API_BASE + path, {
    headers: headers(acc, { json: false }),
    signal: timeout(signal),
    redirect: 'error',
  })
  const text = await response.text()
  let data = null
  try { data = text ? JSON.parse(text) : null } catch { data = { raw: text.slice(0, 200) } }
  return { status: response.status, ok: response.ok, data, text: text.slice(0, 400) }
}

// 余额：prod adapter 返回 { code:'ok', data:{ balance, freeze_credit, admission:{...} } }
export async function fetchBalance(acc, { fetchImpl = fetch, signal } = {}) {
  if (!acc?.access) return null
  try {
    const r = await call(acc, BALANCE_PATH, { fetchImpl, signal })
    if (!r.ok) return null
    const d = r.data?.data ?? r.data ?? null
    if (!d || typeof d !== 'object') return null
    return {
      balance: typeof d.balance === 'number' ? d.balance : null,
      freeze: typeof d.freeze_credit === 'number' ? d.freeze_credit : null,
      raw: d,
    }
  } catch { return null }
}

// 钱包：各钱包余额 + 有效期（月度额度 / 赠送额度分开列）
export async function fetchWallets(acc, { fetchImpl = fetch, signal } = {}) {
  if (!acc?.access) return null
  try {
    const r = await call(acc, WALLETS_PATH, { fetchImpl, signal })
    if (!r.ok) return null
    const list = r.data?.data?.active_wallets?.wallets || r.data?.active_wallets?.wallets || []
    return list.map(w => ({ balance: w.balance ?? null, validTo: w.valid_to || null, kind: w.wallet_type || w.type || null }))
  } catch { return null }
}

export const today = (now = Date.now()) => new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
export { GATEWAY }
