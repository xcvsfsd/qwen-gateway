import test from 'node:test'
import assert from 'node:assert/strict'
import { priceOf, costOf, sessionCost, windowCost, creditCnyOf, DEFAULT_FX, DEFAULT_CREDIT_CNY } from '../lib/pricing.mjs'

test('价格：已知模型取到官方标价，未知返回 null', () => {
  const p = priceOf('deepseek-flash')
  assert.equal(p.input, 0.15)
  assert.equal(p.output, 0.6)
  assert.equal(p.cache, 0.003)
  assert.equal(priceOf('完全没有这个模型'), null)
})

test('价格：带 provider 前缀和大小写都能查到', () => {
  assert.ok(priceOf('opencode-go/DeepSeek-V4.1-Flash'))
  assert.equal(priceOf('qwen/qwen3.8-flash').input, 0.15)
})

test('价格：*-free 档位按 0 计费，不是查不到', () => {
  const p = priceOf('muse-ember-1.1-free')
  assert.deepEqual(p, { input: 0, output: 0, cache: 0, write: 0 })
  assert.equal(costOf('muse-ember-1.1-free', 100000, 0, 500).cny, 0)
})

test('成本：写入按 input、缓存按 cache、写出按 output，三者相加', () => {
  // 1000 未命中 ×0.15 + 9000 命中 ×0.003 + 500 输出 ×0.6 = 0.00015+0.000027+0.0003
  const c = costOf('deepseek-flash', 10000, 9000, 500, 1)
  assert.equal(c.miss, 1000)
  assert.equal(c.hit, 9000)
  assert.equal(c.out, 500)
  assert.equal(Number(c.usd.toFixed(8)), 0.000477)
})

test('成本：全冷比全命中贵一个数量级（缓存确实省钱）', () => {
  const cold = costOf('deepseek-v4.1-flash', 100000, 0, 0)
  const warm = costOf('deepseek-v4.1-flash', 100000, 100000, 0)
  assert.ok(cold.usd / warm.usd > 40, `冷/温应 >40 倍，实际 ${cold.usd / warm.usd}`)
})

test('成本：命中数超过输入时按输入封顶，不会算出负的未命中', () => {
  const c = costOf('deepseek-flash', 1000, 5000, 0)
  assert.equal(c.miss, 0)
  assert.equal(c.hit, 1000)
  assert.ok(c.usd >= 0)
})

test('成本：没有 token 数据返回 null，面板显示「—」而不是 ¥0', () => {
  assert.equal(costOf('deepseek-flash', null, null, null), null)
  assert.equal(costOf('deepseek-flash', 0, 0, 0), null)
  assert.equal(costOf('未知模型', 1000, 0, 10), null)
})

test('成本：汇率按倍数直接作用在人民币上', () => {
  const a = costOf('deepseek-flash', 100000, 0, 0, 1)
  const b = costOf('deepseek-flash', 100000, 0, 0, DEFAULT_FX)
  assert.equal(Number((b.cny / a.cny).toFixed(6)), Number(DEFAULT_FX.toFixed(6)))
})

test('会话累计：QW 模型按人民币价、直连模型按美元价×汇率，两条账各算各的', () => {
  const byModel = {
    'deepseek-v4.1-flash': { miss: 1000000, hit: 10000000, out: 50000, write: 0 },
    'qwen3.8-flash': { miss: 1000000, hit: 10000000, out: 100000, write: 0 },
  }
  const r = sessionCost(byModel, 1)
  // 直连 deepseek（美元价）: 1M×0.15 + 10M×0.003 + 50K×0.6 = 0.15+0.03+0.03 = 0.21 → ×1 = 0.21
  // QW qwen3.8-flash（人民币价，不用汇率）: 1M×0.8 + 10M×0.1 + 100K×2.7 = 0.8+1+0.27 = 2.07
  assert.equal(Number(r.cny.toFixed(8)), Number((0.21 + 2.07).toFixed(8)))
  assert.equal(r.priced, 2)
  assert.equal(r.unpriced, 0)
  // QW 那个应该带 qw 标记，价格来源不同便于排查
  assert.equal(r.parts.find(p => p.model === 'qwen3.8-flash').qw, true)
  assert.equal(r.parts.find(p => p.model === 'deepseek-v4.1-flash').qw, undefined)
})

test('积分换算：按套餐把积分折成人民币，认不出的套餐用默认价', () => {
  assert.equal(creditCnyOf('个人基础版'), 0.049)
  assert.equal(creditCnyOf('企业标准版'), 0.099)
  assert.equal(creditCnyOf('积分包'), 0.10)
  // 未知套餐回落默认，不能返回 undefined 让面板算成 NaN
  assert.equal(creditCnyOf('不存在的套餐'), DEFAULT_CREDIT_CNY)
  assert.equal(creditCnyOf(null), DEFAULT_CREDIT_CNY)
})

test('会话累计：未定价的模型不静默算成 0，要能被发现', () => {
  const r = sessionCost({
    'deepseek-v4.1-flash': { miss: 1000, hit: 0, out: 0, write: 0 },
    '某个没见过的模型': { miss: 999999, hit: 0, out: 0, write: 0 },
  }, 1)
  assert.equal(r.unpriced, 1)
  assert.equal(r.priced, 1)
})

test('会话累计：空会话与全零 token 不算钱也不报未定价', () => {
  assert.equal(sessionCost({}, 1).cny, 0)
  assert.equal(sessionCost({ 'qwen3.8-flash': { miss: 0, hit: 0, out: 0, write: 0 } }, 1).unpriced, 0)
})

test('会话累计：仅输出 token 也要算钱（压缩/短问答会命中这种）', () => {
  const r = sessionCost({ 'deepseek-v4.1-flash': { miss: 0, hit: 0, out: 100000, write: 0 } }, 1)
  assert.equal(Number(r.cny.toFixed(6)), 0.06)
})
test('时间窗口：只算窗口内的请求，窗口外的不计', () => {
  const now = Date.now()
  const rows = [
    { at_ms: now - 5 * 60000, model: 'deepseek-flash', prompt_tokens: 100000, cached_tokens: 0, completion_tokens: 0 },
    { at_ms: now - 40 * 60000, model: 'deepseek-flash', prompt_tokens: 100000, cached_tokens: 0, completion_tokens: 0 },
  ]
  const w = windowCost(rows, 30, 1)
  assert.equal(w.requests, 1)
  assert.equal(Number(w.cny.toFixed(6)), Number((100000 * 0.15 / 1e6).toFixed(6)))
})

test('时间窗口：没有 at_ms 的老记录退回解析 at 字符串', () => {
  const d = new Date(Date.now() - 5 * 60000)
  const pad = n => String(n).padStart(2, '0')
  const at = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  const w = windowCost([{ at, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 0, completion_tokens: 0 }], 30, 1)
  assert.equal(w.requests, 1)
})

test('时间窗口：冷启动按「命中 0」计，命中过的不算冷', () => {
  const now = Date.now()
  const rows = [
    { at_ms: now - 1000, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 0, completion_tokens: 10 },
    { at_ms: now - 2000, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 900, completion_tokens: 10 },
    { at_ms: now - 3000, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 5, completion_tokens: 10 },
  ]
  assert.equal(windowCost(rows, 30, 1).cold, 1)
})

test('时间窗口：200 条被填满时要标 truncated，不能给看起来精确的错数', () => {
  const now = Date.now()
  // 全部落在窗口内且都很近，说明更早的请求已经不在保留列表里
  const rows = Array.from({ length: 200 }, (_, i) => ({
    at_ms: now - i * 1000, model: 'deepseek-flash',
    prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 10,
  }))
  assert.equal(windowCost(rows, 30, 1).truncated, true)
  // 有空档（最老的一条在窗口外）就不算截断
  const sparse = [{ at_ms: now - 60 * 60000, model: 'deepseek-flash', prompt_tokens: 1, cached_tokens: 0, completion_tokens: 0 },
                  { at_ms: now - 1000, model: 'deepseek-flash', prompt_tokens: 1, cached_tokens: 0, completion_tokens: 0 }]
  assert.equal(windowCost(sparse, 30, 1).truncated, false)
})

test('时间窗口：未知模型不计入金额也不计入条数，避免用 0 元冒充', () => {
  const now = Date.now()
  const w = windowCost([{ at_ms: now - 1000, model: '没见过的模型', prompt_tokens: 1000, cached_tokens: 0, completion_tokens: 0 }], 30, 1)
  assert.equal(w.requests, 0)
  assert.equal(w.cny, 0)
})

test('时间窗口：截断时给出实际覆盖分钟数，替代「窗口已满」这种看不懂的说法', () => {
  const now = Date.now()
  // 200 条全部落在最近 15 分钟内 → 截断，spanMin 应≈15
  const rows = Array.from({ length: 200 }, (_, i) => ({
    at_ms: now - i * 4500, model: 'deepseek-flash',
    prompt_tokens: 1000, cached_tokens: 500, completion_tokens: 10,
  }))
  const w = windowCost(rows, 30, 1)
  assert.equal(w.truncated, true)
  assert.ok(w.spanMin >= 14 && w.spanMin <= 16, `spanMin=${w.spanMin}，应约 15`)
})

test('时间窗口：没截断时 spanMin 就是请求的窗口长度', () => {
  const now = Date.now()
  const rows = [
    { at_ms: now - 60 * 60000, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 0, completion_tokens: 0 },
    { at_ms: now - 1000, model: 'deepseek-flash', prompt_tokens: 1000, cached_tokens: 0, completion_tokens: 0 },
  ]
  const w = windowCost(rows, 30, 1)
  assert.equal(w.truncated, false)
  assert.equal(w.spanMin, 30)
})
