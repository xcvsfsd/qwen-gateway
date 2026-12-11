// 单条请求的人民币成本：按模型官网标准价（USD / 百万 token）× 汇率。
//
// 口径（与上游计费一致）：
//   写入 = 未命中的 prompt token，按 input 单价
//   缓存 = 命中的 prompt token，按 cache.read 单价
//   写出 = completion token，按 output 单价
// 总价 = (写入×input + 缓存×cache + 写出×output) / 1e6 × 汇率
//
// 价格来源 models.dev 目录里的官方标价（2026-12-10 快照）。找不到的模型返回 null，
// 面板显示「—」而不是猜一个数——宁可空着，也不让人以为算过。

// USD / 百万 token
const PRICES = {
  // DeepSeek 官方 V4.1-Flash（QW 的 deepseek-flash 与 opencode-go 的 deepseek-v4.1-flash 同一个上游模型）
  'deepseek-v4.1-flash': { input: 0.15, output: 0.6, cache: 0.003, write: 0 },
  'deepseek-v4-flash': { input: 0.15, output: 0.6, cache: 0.003, write: 0 },
  'deepseek-flash': { input: 0.15, output: 0.6, cache: 0.003, write: 0 },
  'deepseek-v4-flash-0731': { input: 0.15, output: 0.3, cache: 0, write: 0 },
  'deepseek-v4-pro': { input: 0.6, output: 2.4, cache: 0.012, write: 0 },
  // 通义
  'qwen3.8-flash': { input: 0.15, output: 0.47, cache: 0.016, write: 0.2 },
  'qwen3.8-max-preview': { input: 1.6, output: 6.4, cache: 0.16, write: 0 },
  'qwen4-max': { input: 1.6, output: 6.4, cache: 0.16, write: 0 },
  // Muse
  'muse-spark-1.3': { input: 1.25, output: 4.25, cache: 0.15, write: 0 },
  'muse-spark-1.3-contributor': { input: 0.1, output: 0.2, cache: 0.002, write: 0 },
  'muse-spark-1.2': { input: 1.25, output: 4.25, cache: 0.15, write: 0 },
  'muse-spark-1.2-contributor': { input: 0.1, output: 0.2, cache: 0.002, write: 0 },
  'muse-spark-open': { input: 1.25, output: 4.25, cache: 0.15, write: 0 },
  // Step
  // step-5 有两份标价：stepfun 官网直连 1.05/3.00，opencode-go 转售 1/2.7。
  // 这里取官网直连价（实测全库用它算出的 86.46 USD 与 OpenCode 记账的 86.456 逐位吻合）。
  'step-5': { input: 1.05043, output: 3.00124, cache: 0.10504, write: 0 },
  'step-5-preview': { input: 1.04613, output: 2.98895, cache: 0.10461, write: 0 },
  'step-3.7-flash': { input: 0.1, output: 0.3, cache: 0.02, write: 0 },
  // 混元
  hy4: { input: 0.834, output: 2.501, cache: 0.042, write: 0 },
  'hy4-flash': { input: 0.07, output: 0.281, cache: 0.003, write: 0 },
  // 其他常见档位
  'glm-5.4': { input: 0.6, output: 2.2, cache: 0.11, write: 0 },
  'glm-5.3': { input: 0.6, output: 2.2, cache: 0.11, write: 0 },
  'glm-5.3-flash': { input: 0.07, output: 0.27, cache: 0.01, write: 0 },
  'kimi-k3.1-pro': { input: 0.6, output: 2.5, cache: 0.15, write: 0 },
  'minimax-m4': { input: 0.3, output: 1.2, cache: 0.03, write: 0 },
  'minimax-m3.1-flash': { input: 0.07, output: 0.28, cache: 0.007, write: 0 },
  'ling-3.1-flash': { input: 0.07, output: 0.28, cache: 0.007, write: 0 },
}

export const DEFAULT_FX = 6.69 // 取不到汇率时的兜底（2026-12-10 实测 6.6855~6.69）
export const FX_URL = process.env.QW_FX_URL || 'https://open.er-api.com/v6/latest/USD'
export const FX_TTL_MS = Math.max(0, Number(process.env.QW_FX_TTL_MS || 6 * 3600 * 1000))

// 免费档位（*-free）：上游按 0 计费
const FREE = { input: 0, output: 0, cache: 0, write: 0 }

// QW 积分的人民币单价：按套餐把「月费 ÷ 当月积分」算出来。
// 这是唯一能把「积分」和「人民币」对上的方式——积分本身不是 token 计价的，
// 它按任务复杂度扣，和 token 成本没有固定换算关系，所以只能用套餐的购价折算。
//
// 官方定价（2026-12，人民币）：
//   个人标准版/基础版  98 元/月  → 2000 积分  → ¥0.049/积分
//                     连续包月 78 元        → ¥0.039/积分
//   个人高级版        198 元/月  → 4000 积分  → ¥0.0495/积分
//                     连续包月 158 元        → ¥0.0395/积分
//   企业标准版        198 元/席/月 → 2000 积分 → ¥0.099/积分
//   积分包            100 元      → 1000 积分 → ¥0.10/积分
export const CREDIT_PLANS = {
  '个人标准版': 0.049,
  '个人基础版': 0.049,
  '个人高级版': 0.0495,
  '企业标准版': 0.099,
  '积分包': 0.10,
}
// 默认按个人标准版算（最常见）。账号上有更具体的 plan 名就用它覆盖。
export const DEFAULT_CREDIT_CNY = 0.049

/** 按套餐名取积分人民币单价；认不出就用默认。 */
export function creditCnyOf(plan) {
  const p = String(plan || '').trim()
  return CREDIT_PLANS[p] ?? DEFAULT_CREDIT_CNY
}

// 走 QW 网关的请求，不能按 deepseek 的美元价算。
//
// 原因：QW 内部跑的是它自己的模型（客户端写 qwen3.8-flash，网关映射成
// deepseek-flash 发给上游），但**计费和扣积分都按 QW 自己的价目表**，
// 且是人民币计价。用 deepseek 的美元价会算高 3~4 倍。
//
// 官方人民币价（元 / 百万 token，2026-12）：
//   qwen3.8-flash  输入 0.8 · 输出 2.7 · 缓存命中 0.1
//   qwen3.8-max    输入 12  · 输出 36  · 缓存命中 1.5
//   qwen4-max      输入 10  · 输出 30  · 缓存命中 —
const QW_CNY_PRICES = {
  'qwen3.8-flash': { input: 0.8, output: 2.7, cache: 0.1 },
  'qwen3.7-flash': { input: 0.2, output: 0.8, cache: 0.02 },
  'qwen3.8-max': { input: 12, output: 36, cache: 1.5 },
  'qwen3.8-max-preview': { input: 12, output: 36, cache: 1.5 },
  'qwen4-max': { input: 10, output: 30, cache: 1.25 },
  'deepseek-flash': { input: 0.8, output: 2.7, cache: 0.1 },   // QW 里就是这个档
  // 主力档对外名（OpenChamber 显示 DeepSeek V4.1 Flash 1017），计费同 deepseek-flash 档
  'deepseek-v4.1-flash': { input: 0.8, output: 2.7, cache: 0.1 },
  'deepseek-v4-pro': { input: 4, output: 12, cache: 0.4 },
  'step-5': { input: 4, output: 12, cache: 0.4 },
  'glm-5.4': { input: 4, output: 12, cache: 0.4 },
  'kimi-k3.1-pro': { input: 4, output: 12, cache: 0.4 },
  'minimax-m4': { input: 2, output: 8, cache: 0.2 },
  'minimax-m3.1-flash': { input: 0.5, output: 2, cache: 0.05 },
  'ling-3.1-flash': { input: 0.5, output: 2, cache: 0.05 },
  'glm-5.3': { input: 4, output: 12, cache: 0.4 },
  'glm-5.3-flash': { input: 0.5, output: 2, cache: 0.05 },
}

/**
 * 走 QW 网关的模型单价（人民币 / 百万 token）；认不出返回 null。
 * 与 PRICES（美元）分开：QW 是人民币直计，不能混用汇率。
 */
export function qwPriceCnyOf(model) {
  const key = String(model || '').split('/').pop().toLowerCase()
  return QW_CNY_PRICES[key] || null
}

/** 模型单价；找不到返回 null（面板显示 —）。`*-free` 档位是免费额度，价格按 0 算。 */
export function priceOf(model) {
  const key = String(model || '').split('/').pop().toLowerCase()
  if (PRICES[key]) return PRICES[key]
  if (/(^|-)free$/.test(key)) return FREE
  return null
}

/**
 * 按「token 汇总行」算一笔钱。
 * tokens 形状：{ miss, hit, out, write }，都是整段累计量。
 * 写入分两种口径：上游有 cache.write 价的模型按 write 算，其余按 input 算
 * （多数渠道不单收写入费，但通义系要收，见 PRICES 里的 write）。
 */
export function costOfTotals(model, totals, fx = DEFAULT_FX, { qw = false } = {}) {
  const miss = Math.max(0, Number(totals?.miss) || 0)
  const hit = Math.max(0, Number(totals?.hit) || 0)
  const out = Math.max(0, Number(totals?.out) || 0)
  const write = Math.max(0, Number(totals?.write) || 0)
  // QW 网关按人民币直计，不走汇率；其它走美元标价 × 汇率
  if (qw) {
    const price = qwPriceCnyOf(model)
    if (!price) return null
    const cny = (miss * price.input + hit * price.cache + out * price.output) / 1e6
    return { usd: cny / fx, cny, qw: true }
  }
  const price = priceOf(model)
  if (!price) return null
  const usd = (miss * price.input + hit * price.cache + out * price.output + write * (price.write || 0)) / 1e6
  return { usd, cny: usd * fx }
}

/**
 * 一条请求的人民币成本。
 * prompt 是总输入（含命中），cached 是命中量；未命中 = prompt - cached。
 * 没有 token 数据（失败请求、老版本代理）返回 null。
 */
export function costOf(model, prompt, cached, completion, fx = DEFAULT_FX, { qw = false } = {}) {
  const p = Number(prompt)
  if (!Number.isFinite(p) || p <= 0) return null
  const hit = Math.min(Math.max(0, Number(cached) || 0), p)
  const miss = p - hit
  const out = Math.max(0, Number(completion) || 0)
  // QW：人民币直计，不用汇率
  if (qw) {
    const price = qwPriceCnyOf(model)
    if (!price) return null
    const cny = (miss * price.input + hit * price.cache + out * price.output) / 1e6
    return { usd: cny / fx, cny, miss, hit, out, qw: true }
  }
  const price = priceOf(model)
  if (!price) return null
  const usd = (miss * price.input + hit * price.cache + out * price.output) / 1e6
  return { usd, cny: usd * fx, miss, hit, out }
}

/**
 * 时间窗口内的花费统计。
 * rows 需要带 at_ms（毫秒时间戳）；老记录没有就退回解析 at 字符串。
 *
 * 注意：代理只保留最近 200 条。请求密集时（实测 30 分钟 190+ 条）窗口可能被
 * 截断——这时 sum 会偏小。返回 truncated 标记，让调用方能如实提示，而不是
 * 给一个看起来精确的错数。
 */
export function windowCost(rows, minutes, fx = DEFAULT_FX) {
  const now = Date.now()
  const cut = now - minutes * 60 * 1000
  let cny = 0, requests = 0, tokens = 0, cold = 0
  let oldest = Infinity
  for (const r of rows || []) {
    const ms = Number(r.at_ms) || Date.parse(String(r.at || '').replace(' ', 'T'))
    if (!Number.isFinite(ms)) continue
    if (ms < oldest && ms) oldest = ms
    if (ms < cut) continue
    const c = costOf(r.model, r.prompt_tokens, r.cached_tokens, r.completion_tokens, fx)
    if (!c) continue
    requests++
    cny += c.cny
    tokens += c.miss + c.hit + c.out
    if (c.hit <= 0) cold++
  }
  // 最老的一条还在窗口内 → 说明保留条数先被用完了，更早的请求已经看不到，
  // 金额只是下限。此时 spanMin 给出「实际覆盖了多少分钟」，比说「窗口已满」直观。
  const truncated = oldest !== Infinity && oldest >= cut
  const spanMin = truncated ? Math.max(1, Math.round((now - oldest) / 60000)) : minutes
  return { cny: Math.round(cny * 1e6) / 1e6, requests, tokens, cold, truncated, spanMin }
}

/**
 * 会话累计成本：把该会话在会话库里的**全部**记录按模型汇总后计价。
 * 面板组头的数字用它——窗口里只有最近 200 条，但那不是会话的全部开销。
 *
 * 每个模型单独按自己的单价算再相加，避免「不同单价混算」。
 * 未命中包含 cache.write（多数渠道不单收，通义系收 write 价，口径见 PRICES）。
 */
// 哪些模型名是「走 QW 网关」的。
// 在会话库里看不到 route，但能看到客户端请求的模型名：
// 现在主力档对外叫 deepseek-v4.1-flash，被 muse-proxy 转去 QW（网关再映射成
// deepseek-flash 发上游），所以按客户端模型名判断，不会和其它直连模型混淆。
// 保留 qwen3.8-flash：历史记录里那批请求也是走 QW 计费的，回算旧会话时口径不能变。
const QW_CLIENT_MODELS = new Set(['deepseek-v4.1-flash', 'qwen3.8-flash'])

export function sessionCost(byModel, fx = DEFAULT_FX) {
  let cny = 0
  let priced = 0
  let unpriced = 0
  const parts = []
  for (const [model, t] of Object.entries(byModel || {})) {
    const isQw = QW_CLIENT_MODELS.has(String(model || '').split('/').pop().toLowerCase())
    const c = costOfTotals(model, t, fx, { qw: isQw })
    const tokens = (Number(t?.miss) || 0) + (Number(t?.hit) || 0) + (Number(t?.out) || 0)
    if (!c) {
      if (tokens > 0) unpriced++
      continue
    }
    const write = Math.max(0, Number(t?.write) || 0)
    cny += c.cny
    priced++
    parts.push({ model, cny: c.cny, usd: c.usd, ...t, tokens, ...(c.qw ? { qw: true } : {}) })
    // 通义系的写入费单列：它的 write 价 = input 价，但不是所有渠道都收
    if (write) parts[parts.length - 1].write = write
  }
  return { cny, parts, priced, unpriced }
}