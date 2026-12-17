// 上游转发：直连 / 经 HTTP 代理 CONNECT 隧道，流式边收边发。
// 只做建连与响应流，不做协议翻译（合并后 flash 的 qwenwork 直接走进程内 handleChat）。
import https from 'node:https';
import tls from 'node:tls';
import net from 'node:net';

const HOP = new Set([
  'host', 'connection', 'proxy-connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-authorization', 'te', 'trailer', 'upgrade',
]);

export function passthroughHeaders(clientHeaders, upstreamHost, bodyLen) {
  const out = {};
  for (const [k, v] of Object.entries(clientHeaders || {})) {
    const lk = k.toLowerCase();
    if (HOP.has(lk)) continue;
    if (v === undefined) continue;
    out[k] = v;
  }
  out.Host = upstreamHost;
  if (bodyLen > 0) out['Content-Length'] = String(bodyLen);
  return out;
}

export function responseHeaders(upstreamHeaders) {
  const out = {};
  for (const [k, v] of Object.entries(upstreamHeaders || {})) {
    const lk = k.toLowerCase();
    if (['transfer-encoding', 'connection', 'content-length', 'keep-alive'].includes(lk)) continue;
    out[k] = v;
  }
  return out;
}

export function readAll(stream, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    };
    stream.on('data', (c) => {
      if (done) return;
      const b = Buffer.from(c);
      const room = limit - size;
      if (room > 0) {
        chunks.push(b.subarray(0, room));
        size += Math.min(room, b.length);
      }
      if (size >= limit) {
        finish();
        stream.destroy();
      }
    });
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', (e) => { if (!done) reject(e); });
  });
}

export function openTunnel(proxy, targetHost, targetPort, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!proxy) return reject(new Error('未配置 MUSE_PROXY_HTTP'));
    const [ph, pp] = `${proxy}:7897`.split(':');
    const socket = net.connect({ host: ph, port: Number(pp) });
    let buf = Buffer.alloc(0);
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };
    const timer = setTimeout(() => fail(new Error(`连接代理 ${proxy} 超时`)), timeoutMs || 8000);
    socket.on('connect', () => {
      socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nProxy-Connection: keep-alive\r\n\r\n`);
    });
    const onData = (chunk) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) {
        if (buf.length > 64 * 1024) fail(new Error('代理 CONNECT 响应头过大'));
        return;
      }
      socket.off('data', onData);
      const head = buf.subarray(0, idx).toString('utf8');
      const status = Number((head.split('\r\n')[0] || '').split(' ')[1]);
      if (status !== 200) {
        fail(new Error(`代理 CONNECT 失败：HTTP ${status}`));
        return;
      }
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const tlsSock = tls.connect({ socket, servername: targetHost, rejectUnauthorized: true });
      const tlsTimer = setTimeout(() => {
        tlsSock.destroy(new Error('代理隧道 TLS 握手超时'));
      }, timeoutMs || 8000);
      tlsSock.once('secureConnect', () => {
        clearTimeout(tlsTimer);
        resolve(tlsSock);
      });
      tlsSock.once('error', (e) => {
        clearTimeout(tlsTimer);
        reject(e);
      });
    };
    socket.on('data', onData);
    socket.on('error', (e) => { clearTimeout(timer); fail(e); });
    socket.on('close', () => {
      if (!settled) { clearTimeout(timer); fail(new Error('代理连接已关闭')); }
    });
  });
}

/**
 * 发一次上游 HTTPS 请求。返回 { response, abort, viaProxy }（拿到响应头后 resolve）。
 * 失败（建连/首字节超时）时 reject；不会自动重试。
 */
export async function requestUpstream(opts) {
  const {
    host, port = 443, method, path, headers, body,
    viaProxy, proxy, connectTimeoutMs = 8000, firstByteTimeoutMs = 60000, idleTimeoutMs = 180000,
  } = opts;
  let tlsSock = null;
  let agent = undefined;
  if (viaProxy) {
    tlsSock = await openTunnel(proxy, host, port, connectTimeoutMs);
    agent = new https.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => tlsSock;
  }
  return await new Promise((resolve, reject) => {
    let settled = false;
    let connectTimer = null;
    let firstTimer = null;
    const cleanup = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
      if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
    };
    const req = https.request({
      host, port, path, method, headers, agent,
      servername: host,
    });
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { req.destroy(); } catch { /* ignore */ }
      if (tlsSock) { try { tlsSock.destroy(); } catch { /* ignore */ } }
      reject(err);
    };
    if (!viaProxy) {
      connectTimer = setTimeout(() => fail(new Error(`连接上游超时（${connectTimeoutMs}s）`)), connectTimeoutMs);
      req.on('socket', (sock) => {
        const ev = sock.encrypted ? 'secureConnect' : 'connect';
        if (typeof sock.connecting === 'boolean' && !sock.connecting) {
          if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
          return;
        }
        sock.once(ev, () => {
          if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
        });
      });
    }
    firstTimer = setTimeout(() => fail(new Error(`等待上游首字节超时（${firstByteTimeoutMs}s）`)), firstByteTimeoutMs);
    req.on('response', (res) => {
      if (settled) { res.resume(); return; }
      settled = true;
      cleanup();
      const sock = res.socket || tlsSock;
      if (sock) {
        sock.setTimeout(idleTimeoutMs, () => {
          try { res.destroy(new Error(`流空闲超时（${idleTimeoutMs}s）`)); } catch { /* ignore */ }
        });
      }
      resolve({
        response: res,
        abort: () => {
          try { res.destroy(); } catch { /* ignore */ }
          try { req.destroy(); } catch { /* ignore */ }
        },
      });
    });
    req.on('error', (e) => fail(e));
    if (body && body.length) req.write(body);
    req.end();
  });
}