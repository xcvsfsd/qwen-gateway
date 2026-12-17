// mihomo / Clash Verge 控制口：节点查询、换节点、测速、订阅刷新。
// 从 muse-proxy 迁移；去掉了后台预探活与旧面板告警统计，只保留换线与节点显示需要的部分。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const asList = (v) => (Array.isArray(v) ? v : []);

export function initClash(opts) {
  const cfg = {
    ctl: opts.ctl || '',
    secretFile: opts.secretFile || path.join(os.homedir(), '.config', 'clash-ctl', 'secret'),
    upstream: opts.upstream || 'opencode.ai',
    proxy: opts.proxy || '',
    preferredNodes: opts.preferredNodes || [],
    blockedKeywords: opts.blockedKeywords || [],
    testUrl: opts.testUrl || 'http://cp.cloudflare.com/generate_204',
    testTimeoutMs: opts.testTimeoutMs || 4000,
    topN: opts.topN || 5,
    skipNodes: opts.skipNodes || ['DIRECT', 'REJECT', 'GLOBAL', '自动选择', '故障转移'],
    autoswitch: opts.autoswitch !== false,
    log: opts.log || (() => {}),
  };
  let group = '';
  let now = '';
  let ts = 0;

  const ctlSecret = () => {
    if (process.env.MUSE_PROXY_CTL_SECRET) return process.env.MUSE_PROXY_CTL_SECRET;
    try { return readFileSync(cfg.secretFile, 'utf8').trim(); } catch { return ''; }
  };
  const ctlBase = () => {
    const [host, port] = `${cfg.ctl || ''}:9097`.split(':');
    return `http://${host}:${port}`;
  };
  async function ctlRequest(method, rawPath, payload, timeoutMs = 5000) {
    if (!cfg.ctl) throw new Error('MUSE_PROXY_CTL 未配置');
    const headers = { Accept: 'application/json' };
    const sec = ctlSecret();
    if (sec) headers.Authorization = `Bearer ${sec}`;
    let body;
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(payload);
    }
    const r = await fetch(ctlBase() + rawPath, {
      method, headers, body, signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text().catch(() => '');
    if (!r.ok) throw new Error(`HTTP ${r.status}${text ? ' ' + text.slice(0, 100) : ''}`);
    if (!text) return {};
    try { return JSON.parse(text); } catch { return {}; }
  }
  const ctlCall = (p, payload, timeoutMs) => ctlRequest(payload !== undefined ? 'PUT' : 'GET', encodeURI(p), payload, timeoutMs);

  async function findGroup() {
    try {
      const conns = asList((await ctlCall('/connections')).connections);
      for (const c of conns) {
        const host = String(c?.metadata?.host || '');
        const chains = asList(c?.chains);
        if (host.includes(cfg.upstream) && chains.length >= 2) return chains[chains.length - 1];
      }
    } catch { /* fallthrough */ }
    let proxies;
    try {
      proxies = (await ctlCall('/proxies'))?.proxies || {};
    } catch (e) {
      cfg.log(`换节点跳过：控制口 ${cfg.ctl || '(未配置)'} 不可达(${e.message || e})`);
      return null;
    }
    for (const [name, p] of Object.entries(proxies)) {
      if (p?.type !== 'Selector' || name === 'GLOBAL') continue;
      const alln = asList(p.all);
      const cur = p.now;
      if (!cur || ['DIRECT', 'REJECT', 'GLOBAL'].includes(cur)) continue;
      if (cfg.preferredNodes.filter((n) => alln.includes(n)).length < 2) continue;
      return name;
    }
    return null;
  }

  async function refreshGroup() {
    const g = await findGroup();
    let n = '';
    if (g) {
      try { n = String((await ctlCall(`/proxies/${g}`))?.now || ''); } catch { n = ''; }
    }
    group = g || '';
    now = n;
    ts = Date.now();
    return { group, now };
  }

  async function currentGroup(force = false) {
    if (!force && ts && Date.now() - ts < 5000) return { group, now };
    return refreshGroup();
  }

  const nodeBlocked = (name) => {
    if (!name) return false;
    const low = String(name).toLowerCase();
    return cfg.blockedKeywords.some((k) => low.includes(k));
  };

  async function switchNode(exclude = []) {
    if (!cfg.autoswitch) return '';
    const cur = await currentGroup(true);
    if (!cur.group) {
      cfg.log('换节点跳过：找不到承载 muse 的策略组（控制口不可达或组内没有候选节点）');
      return '';
    }
    let alln;
    try { alln = asList((await ctlCall(`/proxies/${cur.group}`))?.all); } catch (e) {
      cfg.log(`换节点跳过：读组 ${cur.group} 失败(${e.message || e})`);
      return '';
    }
    for (const node of cfg.preferredNodes) {
      if (!alln.includes(node) || node === cur.now || exclude.includes(node) || nodeBlocked(node)) continue;
      try {
        await ctlCall(`/proxies/${cur.group}`, { name: node });
        cfg.log(`换节点 ${cur.group}: ${cur.now} → ${node}`);
        now = node;
        ts = Date.now();
        return node;
      } catch (e) {
        cfg.log(`换节点 ${node} 失败：${e.message || e}`);
      }
    }
    return '';
  }

  async function clashDelay(name) {
    const q = encodeURIComponent(name);
    const u = encodeURIComponent(cfg.testUrl);
    const ms = cfg.testTimeoutMs;
    try {
      const r = await ctlRequest('GET', `/proxies/${q}/delay?timeout=${ms}&url=${u}`, undefined, ms + 3000);
      return Number.isInteger(r?.delay) ? r.delay : null;
    } catch {
      return null;
    }
  }

  const isRealNode = (name) => {
    if (!name || cfg.skipNodes.includes(name)) return false;
    return !(name.startsWith('剩余流量') || name.startsWith('套餐到期'));
  };

  async function clashRefresh() {
    const t0 = Date.now();
    let providers;
    try {
      providers = (await ctlRequest('GET', '/providers/proxies', undefined, 8000))?.providers || {};
    } catch (e) {
      const msg = `控制口 ${cfg.ctl || '(未配置)'} 不可达：${e.message || e}`;
      cfg.log(`Clash 刷新失败：${msg}`);
      return { ok: false, error: msg };
    }
    const snap = (ps) => {
      const out = {};
      for (const [pname, p] of Object.entries(ps || {})) {
        const names = asList(p?.proxies).map((x) => String(x?.name || '')).sort();
        out[pname] = [names.length, createHash('md5').update(names.join('|')).digest('hex').slice(0, 12)];
      }
      return out;
    };
    const before = snap(providers);
    const updated = [];
    const updFail = [];
    for (const pname of Object.keys(providers)) {
      try {
        await ctlRequest('PUT', `/providers/proxies/${encodeURIComponent(pname)}`, undefined, 10000);
        updated.push(pname);
      } catch (e) {
        updFail.push(`${pname}：${e.message || e}`);
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
    let afterProviders = {};
    try {
      afterProviders = (await ctlRequest('GET', '/providers/proxies', undefined, 8000))?.providers || {};
    } catch { /* ignore */ }
    const after = snap(afterProviders);
    const changed = [];
    const same = [];
    for (const pname of updated) {
      const b = before[pname] || [0, ''];
      const a = after[pname] || [0, ''];
      if (pname in after && (b[0] !== a[0] || b[1] !== a[1])) changed.push({ name: pname, before: b[0], after: a[0] });
      else same.push(pname);
    }
    let subNote = '';
    if (changed.length) subNote = '订阅已更新：' + changed.map((c) => `${c.name}${c.before}→${c.after}个`).join('、');
    else if (updated.length) subNote = '订阅内容无变化（源站无更新，或节点内联在 Verge profile 里，只能去 Verge 点更新）';
    try {
      const u = encodeURIComponent(cfg.testUrl);
      await ctlRequest('GET', `/providers/proxies/default/healthcheck?url=${u}&timeout=5000`, undefined, 5000);
    } catch { /* ignore */ }
    const cur = await currentGroup(true);
    if (!cur.group) {
      return { ok: false, error: '控制口不可达或组内无候选，找不到承载 muse 的策略组',
        providers_updated: updated, providers_failed: updFail, sub_note: subNote };
    }
    let alln;
    try { alln = asList((await ctlCall(`/proxies/${cur.group}`))?.all); } catch (e) {
      return { ok: false, error: `读组 ${cur.group} 失败：${e.message || e}`,
        providers_updated: updated, providers_failed: updFail, sub_note: subNote };
    }
    const candidates = alln.filter(isRealNode);
    const results = [];
    let idx = 0;
    const worker = async () => {
      for (;;) {
        const i = idx++;
        if (i >= candidates.length) return;
        const name = candidates[i];
        results.push([name, await clashDelay(name)]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(10, candidates.length) }, () => worker()));
    const scored = results.filter(([, d]) => d !== null).sort((a, b) => a[1] - b[1]);
    const failedN = results.filter(([, d]) => d === null).length;
    const usable = scored.filter(([n]) => !nodeBlocked(n));
    const top = usable.slice(0, cfg.topN).map(([name, delay]) => ({ name, delay_ms: delay, blocked: false }));
    let switchedTo = '';
    let switchError = '';
    if (top.length) {
      const want = top[0].name;
      if (cur.now !== want) {
        try {
          await ctlRequest('PUT', `/proxies/${encodeURIComponent(cur.group)}`, { name: want }, 5000);
          now = want;
          ts = Date.now();
          switchedTo = want;
          cfg.log(`Clash 刷新后自动切到最快节点 ${cur.group}: ${cur.now} → ${want}`);
        } catch (e) {
          switchError = `${e?.name || 'Error'}: ${e.message || e}`;
          cfg.log(`自动切最快节点 ${want} 失败(${switchError})，保持 ${cur.now}`);
        }
      }
    }
    const elapsed = Math.round((Date.now() - t0) / 100) / 10;
    cfg.log(`Clash 刷新完成（${elapsed}s）：${subNote}；测速 ${results.length}/${candidates.length}，Top${top.length} ${usable.slice(0, cfg.topN).map(([n, d]) => `${n} ${d}ms`).join(', ') || '无'}${switchedTo ? '，已切 ' + switchedTo : ''}`);
    return {
      ok: true, group: cur.group, now: switchedTo || now, elapsed,
      providers_updated: updated, providers_failed: updFail,
      tested: results.length, failed_n: failedN,
      blocked_skipped: scored.length - usable.length,
      providers_changed: changed, providers_same: same, sub_note: subNote,
      top, switched_to: switchedTo, switch_error: switchError,
    };
  }

  return {
    ctlRequest, ctlCall, findGroup, refreshGroup, currentGroup, switchNode,
    nodeBlocked, clashDelay, clashRefresh,
    snapshot: () => ({ group, now, nowBlocked: nodeBlocked(now), ts }),
    configured: () => !!cfg.ctl,
    proxy: () => cfg.proxy,
  };
}