// ack 幂等回归：别人不能确认我的信；重复 id 或同一秒重复 ack 只记一次 fetched 见证。
// 运行：先起本地 wrangler dev，或设置 AMB_MAILBOX 指向目标环境；服务不可达时 skip。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { register, deposit, fetchInbox, ack, witness } from './mailbox.mjs';

const BASE = process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
const reachable = await fetch(`${BASE}/api/amb/witness`).then(() => true).catch(() => false);

test('ack：他人不能确认；重复 id 与重复请求不重复记 fetched 见证', { skip: !reachable }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amb-mailbox-ack-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const A = Store.open(join(root, 'A')), B = Store.open(join(root, 'B')), C = Store.open(join(root, 'C'));
  const a = A.identity('qa-a'), b = B.identity('qa-b'), c = C.identity('qa-c');
  A.addPeer(b.card);
  await register(A, BASE); await register(B, BASE); await register(C, BASE);

  const orderId = 'o-ack' + Date.now().toString(36);
  const d = await deposit(A, BASE, b.did, 'order', orderId, 'calendar.free_busy', { hello: 'ack-idempotency' });
  assert.equal(d.ok, true);

  const mine = async () => (await fetchInbox(B, BASE)).filter((x) => x.orderId === orderId);
  const before = await mine();
  assert.equal(before.length, 1);
  const id = before[0].id;

  // 丙拿自己的钥匙签 ack，只能得到 acked:0，不能动 B 的信。
  const byC = await ack(C, BASE, [id]);
  assert.equal(byC.ok, true);
  assert.equal(byC.acked, 0);
  assert.equal((await mine()).length, 1);

  // 同一请求里重复 id：实际只确认一次，只写一条 fetched。
  const first = await ack(B, BASE, [id, id]);
  assert.equal(first.ok, true);
  assert.equal(first.acked, 1);
  let w = await witness(BASE, { orderId });
  assert.equal(w.events.filter((e) => e.event === 'deposited').length, 1);
  assert.equal(w.events.filter((e) => e.event === 'fetched').length, 1);

  // 紧接着重复 ack：acked:0，见证不增加。
  const second = await ack(B, BASE, [id]);
  assert.equal(second.ok, true);
  assert.equal(second.acked, 0);
  w = await witness(BASE, { orderId });
  assert.equal(w.events.filter((e) => e.event === 'fetched').length, 1);
});
