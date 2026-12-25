// 本机 TLS 隧道观察代理：只转发 CONNECT 的原始字节，不解密、不改写。
// 用于验收「线上密文」：记录目标主机、双向字节数、首字节与明文字符串命中数。
// 用法：CAPTURE_LOG=<jsonl> CAPTURE_PORT=8899 [CAPTURE_MARKERS=a,b] node connector/capture-proxy.mjs
import net from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';

const port = Number(process.env.CAPTURE_PORT || 8899);
const logPath = process.env.CAPTURE_LOG;
if (!logPath) throw new Error('CAPTURE_LOG is required');
writeFileSync(logPath, '');
const markers = String(process.env.CAPTURE_MARKERS || '')
  .split(',').map((s) => s.trim()).filter(Boolean).map((s) => Buffer.from(s, 'utf8'));

function log(record) {
  appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
}
function hits(buf) {
  return markers.map((m, i) => ({ i, hit: buf.includes(m) })).filter((x) => x.hit).map((x) => x.i);
}

const server = net.createServer((client) => {
  let header = Buffer.alloc(0);
  let remote = null;
  let target = null;
  let clientBuf = [];
  let serverBuf = [];
  let clientBytes = 0;
  let serverBytes = 0;
  let idleTimer = null;
  let finished = false;

  const finish = (why) => {
    if (finished) return;
    finished = true;
    if (idleTimer) clearTimeout(idleTimer);
    try { client.destroy(); } catch {}
    try { remote?.destroy(); } catch {}
    if (target) {
      const c = Buffer.concat(clientBuf);
      const s = Buffer.concat(serverBuf);
      log({
        event: 'tunnel', target, why, clientBytes, serverBytes,
        clientFirst16Hex: c.subarray(0, 16).toString('hex'),
        serverFirst16Hex: s.subarray(0, 16).toString('hex'),
        clientMarkerHits: hits(c), serverMarkerHits: hits(s),
        markerCount: markers.length,
      });
    }
  };
  const arm = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => finish('idle'), 1800);
  };

  client.on('error', () => finish('client-error'));
  client.on('close', () => finish('client-close'));
  client.on('data', (chunk) => {
    arm();
    if (target) {
      clientBytes += chunk.length;
      if (clientBytes <= 8 * 1024 * 1024) clientBuf.push(chunk);
      try { remote.write(chunk); } catch { finish('remote-write-error'); }
      return;
    }
    header = Buffer.concat([header, chunk]);
    const end = header.indexOf('\r\n\r\n');
    if (end < 0) {
      if (header.length > 65536) finish('header-too-large');
      return;
    }
    const first = header.subarray(0, header.indexOf('\r\n')).toString('latin1');
    const m = /^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.[01]$/.exec(first);
    if (!m) { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); finish('not-connect'); return; }
    target = m[1] + ':' + m[2];
    const rest = header.subarray(end + 4);
    remote = net.connect({ host: m[1], port: Number(m[2]) }, () => {
      log({ event: 'connect', target });
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (rest.length) {
        clientBytes += rest.length;
        if (clientBytes <= 8 * 1024 * 1024) clientBuf.push(rest);
        remote.write(rest);
      }
    });
    remote.on('data', (chunk) => {
      arm();
      serverBytes += chunk.length;
      if (serverBytes <= 8 * 1024 * 1024) serverBuf.push(chunk);
      try { client.write(chunk); } catch { finish('client-write-error'); }
    });
    remote.on('error', () => finish('remote-error'));
    remote.on('close', () => finish('remote-close'));
    remote.on('connect', arm);
  });
});
server.on('error', (e) => { log({ event: 'proxy-error', message: e.message }); process.exit(1); });
server.listen(port, '127.0.0.1', () => log({ event: 'listening', port }));
