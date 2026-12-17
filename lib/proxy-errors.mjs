// 上游错误识别与翻译（muse 出口代理链路用）
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null);

export function isRegionError(raw) {
  const t = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '');
  const low = t.toLowerCase();
  return low.includes('regionerror') || low.includes('not available in your country');
}

export function explainUpstream(status, raw) {
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw || '')).trim();
  let detail = '';
  let code = '';
  try {
    const data = JSON.parse(text);
    const err = asObj(data) ? data.error : null;
    if (asObj(err)) {
      code = String(err.code || err.type || '');
      detail = String(err.message || '');
    } else if (typeof err === 'string') {
      detail = err;
    }
    if (!detail && asObj(data)) detail = String(data.message || data.detail || '');
  } catch {
    detail = text;
  }
  const blob = `${code} ${detail}`.toLowerCase();
  const region = blob.includes('region') || blob.includes('not available in your country');
  let why;
  let hint;
  if (status === 401) { why = 'Go key 失效或订阅异常'; hint = '；去 OpenCode Console 重建 API key'; }
  else if (status === 403 && region) { why = '当前节点出口地区不被 muse 接受（RegionError）'; hint = '；自动换节点也没成功，去 Verge 手动换：美国01 → 伦敦01 → 新加坡专线01'; }
  else if (status === 403) { why = '上游拒绝访问'; hint = ''; }
  else if (status === 404) { why = '接口路径不存在'; hint = ''; }
  else if (status === 429) { why = '限流或超量'; hint = '；查 opencode console 用量，或等窗口重置'; }
  else if (status >= 500 && status < 600) { why = '上游服务故障'; hint = '；稍后重试，或换节点'; }
  else if (status === 400) { why = '请求被上游拒绝'; hint = ''; }
  else { why = '上游返回异常'; hint = ''; }
  const tail = detail ? `：${detail.slice(0, 200)}` : '';
  return `muse 上游 ${status} ${why}${hint}${tail}`;
}
