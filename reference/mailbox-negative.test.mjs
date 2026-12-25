// 对着本地 wrangler dev 跑的信箱负例：签名、身份、时效、越权取信全部应在服务端被拒。
// 运行：先 `wrangler dev --port 8799 --local`，再 `node --test reference/mailbox-negative.test.mjs`。
// 服务器没起时自动 skip，不阻塞纯离线测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seal, b64u } from './envelope.mjs';
import { signDetached } from './identity.mjs';
import { Store } from './store.mjs';
import { register, deposit } from './mailbox.mjs';

const BASE = process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
const reachable = await fetch(`${BASE}/api/amb/witness`).then(() => true).catch(() => false);
const nowSec = () => Math.floor(Date.now() / 1000);

async function postJson(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

test('信箱负例（需本地 wrangler dev）', { skip: !reachable }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amb-mailbox-neg-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const A = Store.open(join(root, 'A')), B = Store.open(join(root, 'B')), C = Store.open(join(root, 'C'));
  const a = A.identity('小布'), b = B.identity('豆包'), c = C.identity('丙');
  assert.equal((await register(A, BASE)).ok, true);
  assert.equal((await register(B, BASE)).ok, true);
  assert.equal((await register(C, BASE)).ok, true);
  const orderId = 'o-neg' + Date.now().toString(36);

  // 构造一封合法签名但还没投递的信封，供各负例改字段
  const env = seal(b.card.boxKey, JSON.stringify({ hello: 'negative' }));
  const base = { amb: 1, senderDid: a.did, recipientDid: b.did, kind: 'order', orderId, scope: 'calendar.free_busy', ts: nowSec(), ciphertext: b64u(env) };
  const good = { ...base, sig: signDetached(base, a.privPkcs8) };

  await t.test('合法投递作为对照：200 并返回 bodyHash', async () => {
    const r = await postJson('/api/amb/mailbox', good);
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(r.json.bodyHash, /^[0-9a-f]{64}$/);
  });

  await t.test('伪造 sig：401 E_SIG', async () => {
    const bad = { ...good, sig: b64u(Buffer.alloc(64, 7)) };
    const r = await postJson('/api/amb/mailbox', bad);
    assert.equal(r.status, 401); assert.equal(r.json.error, 'E_SIG');
  });

  await t.test('冒名 senderDid：用 A 的签名却声称是 B 发的（收件人换成已登记的 C）→ 401 E_SIG', async () => {
    const r = await postJson('/api/amb/mailbox', { ...good, senderDid: b.did, recipientDid: c.did });
    assert.equal(r.status, 401); assert.equal(r.json.error, 'E_SIG');
  });

  await t.test('未登记的发件人：404 E_UNKNOWN_SENDER', async () => {
    const U = Store.open(join(root, 'U'));
    const u = U.identity('未登记');
    const fields = { ...base, senderDid: u.did, ts: nowSec() };
    const r = await postJson('/api/amb/mailbox', { ...fields, sig: signDetached(fields, u.privPkcs8) });
    assert.equal(r.status, 404); assert.equal(r.json.error, 'E_UNKNOWN_SENDER');
  });

  await t.test('ts 过期（一小时前）：400 E_TS', async () => {
    const fields = { ...base, ts: nowSec() - 3600 };
    const r = await postJson('/api/amb/mailbox', { ...fields, sig: signDetached(fields, a.privPkcs8) });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'E_TS');
  });

  await t.test('签名后篡改 scope：401 E_SIG', async () => {
    const r = await postJson('/api/amb/mailbox', { ...good, scope: 'plan.confirm' });
    assert.equal(r.status, 401); assert.equal(r.json.error, 'E_SIG');
  });

  await t.test('偷看他人信箱：拿 A 私钥签 B 的 did → 401 E_SIG', async () => {
    const ts = nowSec();
    const sig = signDetached({ amb: 1, did: b.did, ts }, a.privPkcs8); // 签名格式不对且钥匙也不对
    const q = new URLSearchParams({ did: b.did, ts: String(ts), sig });
    const r = await fetch(`${BASE}/api/amb/mailbox?${q}`);
    assert.equal(r.status, 401); assert.equal((await r.json()).error, 'E_SIG');
  });

  await t.test('未登记 did 取信：404 E_UNKNOWN_DID', async () => {
    const D = Store.open(join(root, 'D'));
    const d = D.identity('未登记');
    const ts = nowSec();
    const q = new URLSearchParams({ did: d.did, ts: String(ts), sig: b64u(Buffer.alloc(64, 1)) });
    const r = await fetch(`${BASE}/api/amb/mailbox?${q}`);
    assert.equal(r.status, 404); assert.equal((await r.json()).error, 'E_UNKNOWN_DID');
  });
});

test('明文不进服务端：DB 里只有密文与哈希（仅当本地 D1 可读，见 verify script）', { skip: true }, () => {});
