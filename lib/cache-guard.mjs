// 大会话「缓存必然失效」的本地预测。
//
// 为什么能预测：上游前缀缓存按内容前缀匹配。只要请求前部的 message 序列
// 有一处变化，从变化点往后全部不能命中——后面的内容再一样也没用。
// 所以拿「前 N 条的指纹链」跟同一会话上一轮比，就能判断这一轮注定全冷。
//
// 为什么必须预测而不能事后判断：上游 usage 要到流末尾才回传，那时预填已经
// 付过钱了。事后中断只省输出 token，反而把已付费的输入白扔。
//
// 已知误报来源（都在 prefix-guard 里按规则放行）：
//   · 新会话第一轮（没有历史可比）
//   · 压缩后（前缀本就该变，且必须放行一次）
//   · 切换模型（上游缓存桶不同）

import { createHash } from 'node:crypto'

/**
 * 前缀前部指纹：取前 N 条消息做规范化后哈希。
 * 只取前部是因为越靠后的改动影响越小（能命中大部分就是好的），
 * 而前部一动就是全冷——这正是我们要抓的。
 *
 * depth 可以给具体条数，也可以给小数（按总条数比例取）。
 * 默认 4 条：前 4 条覆盖 system + 前几轮，是缓存命中的关键区。
 */
export function prefixFingerprint(messages, depth = 4) {
  if (!Array.isArray(messages) || !messages.length) return ''
  const n = depth > 0 && depth < 1
    ? Math.max(1, Math.floor(messages.length * depth))
    : Math.max(1, Math.floor(depth))
  const head = messages.slice(0, n).map(m => {
    if (!m || typeof m !== 'object') return ''
    // 只取 role + content 的实质内容；忽略 id 之类会随机变化但无关的字段
    const role = m.role || ''
    let content = m.content
    if (Array.isArray(content)) {
      content = content.map(p => (typeof p === 'string' ? p : p?.text ?? p?.type ?? '')).join('\u0001')
    } else if (typeof content === 'object' && content !== null) {
      content = JSON.stringify(content)
    }
    const toolCalls = Array.isArray(m.tool_calls)
      ? m.tool_calls.map(c => `${c?.function?.name || ''}:${c?.id || ''}`).join(',')
      : ''
    return `${role}\u0000${String(content ?? '')}\u0000${toolCalls}`
  })
  return createHash('sha1').update(head.join('\u0002')).digest('hex')
}

/** 粗估 token：中文约 1 token/字，英文约 4 字符/token。取折中，只用于判断量级。 */
export function roughTokens(messages) {
  let chars = 0
  if (!Array.isArray(messages)) return 0
  for (const m of messages) {
    if (!m) continue
    let c = m.content
    if (Array.isArray(c)) c = c.map(p => (typeof p === 'string' ? p : p?.text ?? '')).join('')
    else if (typeof c === 'object' && c !== null) c = JSON.stringify(c)
    chars += String(c ?? '').length
    if (Array.isArray(m.tool_calls)) chars += JSON.stringify(m.tool_calls).length
  }
  return Math.round(chars / 2.6)
}

/**
 * 判断这次请求是否「大会话 + 前缀已变 = 注定全冷」。
 *
 * @param {object} o
 * @param {object} o.body         本次请求体（含 messages）
 * @param {Map}    o.sessions     会话表：sessionId -> { fp, compactAt, model, lastAt }
 * @param {string} o.sessionId    客户端会话标识（没有就不判，直接放行）
 * @param {string} o.model        实际上游模型（换模型不判：缓存桶不同）
 * @param {number} o.minTokens    触发门槛：低于这个规模不拦（小请求冷启动也不贵）
 * @param {number} o.windowMs     上一轮多久之内才算「同一个上下文」（过期视为新会话）
 * @param {number} o.now
 * @param {number} o.pricePerKToken  每 K token 的全价（用于估算这次要花多少）
 * @returns {{block:boolean, reason?:string, fp?:string, tokens?:number, prevFp?:string}}
 */
export function judgeCache({ body, sessions, sessionId, model, minTokens, windowMs, now, pricePerKToken }) {
  const messages = body?.messages
  if (!Array.isArray(messages) || !messages.length) return { block: false }
  if (!sessionId) return { block: false }

  const tokens = roughTokens(messages)
  if (tokens < minTokens) return { block: false, tokens }

  const fp = prefixFingerprint(messages)
  const prev = sessions?.get?.(sessionId)

  // 没有历史：这是该会话第一轮（或网关刚重启），放了
  if (!prev || !prev.fp) return { block: false, fp, tokens }

  // 上一轮太久远：上下文已经不该按「连续会话」看，放行
  if (now - (prev.lastAt || 0) > windowMs) return { block: false, fp, tokens }

  // 换了模型：上游缓存桶不同，本来就不通，不是「过期」
  if (prev.model && model && prev.model !== model) return { block: false, fp, tokens }

  // 刚压缩过：前缀本该变，放行一次（压缩后必须能继续跑，否则会话就废了）
  if (prev.compactAt && now - prev.compactAt < windowMs) return { block: false, fp, tokens, afterCompact: true }

  if (prev.fp === fp) return { block: false, fp, tokens }

  // 到这里：大会话 + 同一会话 + 同模型 + 前缀变了 → 命中率必然接近 0
  const estCny = pricePerKToken ? (tokens / 1000) * pricePerKToken : null
  return { block: true, reason: 'prefix_changed', fp, prevFp: prev.fp, tokens, estCny }
}

/** 记下这一轮的前缀指纹，供下一轮比对。 */
export function rememberFingerprint(sessions, sessionId, fp, model, tokens, now) {
  if (!sessions || !sessionId || !fp) return
  const prev = sessions.get(sessionId)
  sessions.set(sessionId, {
    fp,
    model,
    tokens,
    lastAt: now,
    // 压缩标记只保留到被消费一次
    compactAt: prev?.compactAt || 0,
  })
}