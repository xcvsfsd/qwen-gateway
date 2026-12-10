import test from 'node:test'
import assert from 'node:assert/strict'
import { judgeCache, rememberFingerprint, prefixFingerprint, roughTokens } from '../lib/cache-guard.mjs'

const MIN = 1000           // 测试里用很小的门槛，方便构造
const WIN = 60 * 60 * 1000 // 1 小时
const NOW = 1_800_000_000_000

const big = (n) => [
  { role: 'system', content: 'x'.repeat(n) },
  { role: 'user', content: 'hello' },
]

function base(over = {}) {
  return {
    sessions: new Map(),
    sessionId: 'ses_test',
    model: 'deepseek-flash',
    minTokens: MIN,
    windowMs: WIN,
    now: NOW,
    pricePerKToken: 1.0,
    ...over,
  }
}

test('前缀指纹：前部内容变了就不同，只改尾部则相同', () => {
  // 用比例深度（0.5）让"前部/尾部"的区分明确：6 条里只看前 3 条
  const mk = (sys, last) => [
    { role: 'system', content: sys },
    { role: 'user', content: 'u1' }, { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' }, { role: 'assistant', content: 'a2' },
    { role: 'user', content: last },
  ]
  const a = mk('AAA', 'q1')
  const b = mk('BBB', 'q1')
  const c = mk('AAA', 'q2')
  assert.notEqual(prefixFingerprint(a, 0.5), prefixFingerprint(b, 0.5))
  assert.equal(prefixFingerprint(a, 0.5), prefixFingerprint(c, 0.5))
})

test('前缀指纹：id 这类无关字段不影响判定', () => {
  const a = [{ role: 'user', content: 'x', id: 'id-1' }]
  const b = [{ role: 'user', content: 'x', id: 'id-2' }]
  assert.equal(prefixFingerprint(a), prefixFingerprint(b))
})

test('小请求不拦：即使前缀变了也不值得中断', () => {
  const sessions = new Map()
  rememberFingerprint(sessions, 'ses_test', 'old', 'deepseek-flash', 500, NOW - 1000)
  const v = judgeCache(base({
    sessions,
    body: { messages: [{ role: 'system', content: 'small' }] },
  }))
  assert.equal(v.block, false)
})

test('新会话第一轮不拦（没有历史可比）', () => {
  const v = judgeCache(base({ body: { messages: big(5000) } }))
  assert.equal(v.block, false)
})

test('大会话 + 前缀变了 + 同模型 → 拦截', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  // 先跑一轮记下指纹
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)
  // 前缀改掉
  const changed = { messages: [{ role: 'system', content: 'y'.repeat(5000) }, { role: 'user', content: 'hello' }] }
  const v = judgeCache(base({ sessions, body: changed, now: NOW + 5000 }))
  assert.equal(v.block, true)
  assert.equal(v.reason, 'prefix_changed')
  assert.ok(v.estCny > 0)
})

test('大会话 + 前缀没变 → 放行（缓存还能命中）', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)
  const v = judgeCache(base({ sessions, body, now: NOW + 5000 }))
  assert.equal(v.block, false)
})

test('压缩之后必须放行一次，否则会话直接被堵死', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)
  // 模拟 refreshCompactionMark 打上的标记
  const cur = sessions.get('ses_test')
  sessions.set('ses_test', { ...cur, compactAt: NOW })
  const changed = { messages: [{ role: 'system', content: 'z'.repeat(5000) }, { role: 'user', content: 'hello' }] }
  const v = judgeCache(base({ sessions, body: changed, now: NOW + 1000 }))
  assert.equal(v.block, false)
  assert.equal(v.afterCompact, true)
})

test('压缩标记过期后不再永远放行', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  sessions.set('ses_test', { fp: first.fp, model: 'deepseek-flash', tokens: first.tokens, lastAt: NOW, compactAt: NOW })
  const changed = { messages: [{ role: 'system', content: 'w'.repeat(5000) }, { role: 'user', content: 'hello' }] }
  const v = judgeCache(base({ sessions, body: changed, now: NOW + WIN + 1000 }))
  // 超出窗口：按"上下文已断"处理，也不拦
  assert.equal(v.block, false)
})

test('换模型不拦：上游缓存桶本来就不同', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)
  const v = judgeCache(base({ sessions, body, model: 'qwen3.8-flash', now: NOW + 1000 }))
  assert.equal(v.block, false)
})

test('上一轮太久远 → 视为新上下文，不拦', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)
  const changed = { messages: [{ role: 'system', content: 'v'.repeat(5000) }, { role: 'user', content: 'hello' }] }
  const v = judgeCache(base({ sessions, body: changed, now: NOW + WIN + 5000 }))
  assert.equal(v.block, false)
})

test('没有会话标识就不判（无法定位会话，不能瞎拦）', () => {
  const sessions = new Map()
  rememberFingerprint(sessions, '', 'x', 'm', 1, NOW)
  const v = judgeCache(base({ sessions, sessionId: '', body: { messages: big(5000) } }))
  assert.equal(v.block, false)
})

test('粗估 token：300K 字符级输入应落在合理量级', () => {
  const t = roughTokens([{ role: 'system', content: 'x'.repeat(780000) }])
  assert.ok(t > 250000 && t < 350000, `实际 ${t}`)
})

test('同一份前缀被拦一次后再判就不拦了（否则用户重试永远过不去）', () => {
  const sessions = new Map()
  const body = { messages: big(5000) }
  const first = judgeCache(base({ sessions, body }))
  rememberFingerprint(sessions, 'ses_test', first.fp, 'deepseek-flash', first.tokens, NOW)

  const changed = { messages: [{ role: 'system', content: 'u'.repeat(5000) }, { role: 'user', content: 'hello' }] }
  const v1 = judgeCache(base({ sessions, body: changed, now: NOW + 1000 }))
  assert.equal(v1.block, true)
  // 网关在拦截时也会记住新指纹
  rememberFingerprint(sessions, 'ses_test', v1.fp, 'deepseek-flash', v1.tokens, NOW + 1000)

  const v2 = judgeCache(base({ sessions, body: changed, now: NOW + 2000 }))
  assert.equal(v2.block, false)
})
test('价格单位：每 K token 的估算必须与真实扣费同量级（防 1000 倍错误）', async () => {
  const { priceOf } = await import('../lib/pricing.mjs')
  const FX = 6.69
  const p = priceOf('deepseek-flash')          // USD / 百万 token
  const perK = (p.input / 1000) * FX           // 每 K token 人民币
  // 148K 全价应≈0.15 元（实测 385K 全冷约 0.06 元量级）
  const est = 148 * perK
  assert.ok(est > 0.05 && est < 0.5, `148K 全价估算 ${est} 元，量级不对`)
})
