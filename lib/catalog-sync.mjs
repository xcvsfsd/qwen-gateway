// 官方 chat-modes-v2 目录同步（思路参考 AlaIchhe/dsh-qwenwork-connect 的“目录驱动”做法）：
// 上游改名/加模型（比如 step-5-preview → step-5）不再需要改网关代码，
// 目录里 enable 的键会自动补进放行名单。只增不减，本地别名不受影响。
// 账号维度的可用与否仍由上游按套餐实时判定（403 照常返回）。
import { GATEWAY, clientHeaders } from './constants.mjs'

export const CHAT_MODES_PATH = '/api/desktop/chat-modes'

export async function fetchCatalog({ token, runtime, fetchImpl = fetch, base = GATEWAY } = {}) {
  if (!token) throw new Error('no token')
  const r = await fetchImpl(base + CHAT_MODES_PATH, {
    headers: { ...clientHeaders(runtime || {}), Accept: 'application/json', Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(20000),
  })
  if (!r.ok) throw new Error('chat-modes HTTP ' + r.status)
  const d = await r.json()
  const list = Array.isArray(d) ? d : d.catalog || []
  return list.filter(m => m && typeof m.key === 'string' && m.enable !== false)
}
