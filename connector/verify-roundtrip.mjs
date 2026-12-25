// 验收用：读取生产 D1 查询结果与本地 TLS 隧道观察日志，做机械核对。
// 不读取密钥、不解密；只证明「服务端存的是密文且哈希一致」「传输侧只见 TLS 字节」。
// 用法：node connector/verify-roundtrip.mjs --d1 <d1.json> --proxy <tls-capture.jsonl> [--order <id>]
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));
const orderId = args.order || process.env.AMB_ORDER;
if (!orderId) {
  console.error('用法：node connector/verify-roundtrip.mjs --d1 <d1.json> --proxy <tls-capture.jsonl> --order <order-id> --markers <a,b>');
  process.exit(2);
}
const bodyMarkers = String(args.markers || process.env.VERIFY_MARKERS || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!bodyMarkers.length) {
  console.error('缺少 --markers（或 VERIFY_MARKERS）：给出不应出现在密文里的明文片段，逗号分隔');
  process.exit(2);
}
const d1 = JSON.parse(readFileSync(args.d1, 'utf8').replace(/^\uFEFF/, ''));
const rows = d1[0].results.filter((r) => r.order_id === orderId);
const witness = d1[1].results;
const proxy = readFileSync(args.proxy, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
const tunnels = proxy.filter((e) => e.event === 'tunnel');

const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail });

for (const row of rows) {
  const bytes = Buffer.from(row.cipher_hex, 'hex');
  const hash = createHash('sha256').update(bytes).digest('hex');
  const text = bytes.toString('utf8');
  const leaks = bodyMarkers.filter((m) => text.includes(m));
  check(`row:${row.kind}:ciphertext-hash`, hash === row.body_hash, `${bytes.length} bytes sha256=${hash.slice(0, 16)}…`);
  check(`row:${row.kind}:envelope-v1`, bytes[0] === 0x01, `first byte=0x${bytes[0].toString(16).padStart(2, '0')}`);
  check(`row:${row.kind}:no-body-marker-leak`, leaks.length === 0, leaks.length ? leaks.join(',') : '0 marker hits');
  check(`row:${row.kind}:not-plain-json`, !text.trimStart().startsWith('{'), 'ciphertext is not a JSON document');
}
const kinds = rows.map((r) => r.kind).sort();
check('order-row-present', kinds.includes('order'), kinds.join(',') || 'none');
check('receipt-row-present', kinds.includes('receipt'), kinds.join(',') || 'none');
const events = witness.map((w) => `${w.event}:${w.body_hash.slice(0, 8)}`);
check('witness-has-deposited-and-fetched', witness.some((w) => w.event === 'deposited') && witness.some((w) => w.event === 'fetched'), events.join(', '));
const totalLeak = d1[2]?.results?.[0]?.leak_hits;
check('d1-global-body-leak-hits', totalLeak === 0, `rows=${d1[2]?.results?.[0]?.total_rows} leak_hits=${totalLeak}`);

check('proxy-tunnels-present', tunnels.length >= 1, `${tunnels.length} tunnel(s)`);
for (const [i, t] of tunnels.entries()) {
  check(`proxy-tunnel-${i + 1}:tls-client-hello`, String(t.clientFirst16Hex || '').startsWith('16'), t.clientFirst16Hex);
  check(`proxy-tunnel-${i + 1}:tls-server`, String(t.serverFirst16Hex || '').startsWith('16'), t.serverFirst16Hex);
  check(`proxy-tunnel-${i + 1}:no-marker-on-wire`, (t.clientMarkerHits || []).length === 0 && (t.serverMarkerHits || []).length === 0, `client=${JSON.stringify(t.clientMarkerHits)} server=${JSON.stringify(t.serverMarkerHits)} markers=${t.markerCount}`);
  check(`proxy-tunnel-${i + 1}:bidirectional-bytes`, t.clientBytes > 0 && t.serverBytes > 0, `client=${t.clientBytes} server=${t.serverBytes} target=${t.target}`);
}
const ok = checks.every((c) => c.ok);
console.log(JSON.stringify({ ok, orderId, checks }, null, 2));
process.exit(ok ? 0 : 1);
