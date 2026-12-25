// 两端往返测试：两个临时 ~/.amb，跑通 原理 §7 走查，外加负例。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { send, receive, holdForUser, confirmAndRun, settleReceipt } from './agent.mjs';
import { makeOrder, sealOrder } from './order.mjs';

function twoSides(t) {
  const homeA = mkdtempSync(join(tmpdir(), 'amb-A-')), homeB = mkdtempSync(join(tmpdir(), 'amb-B-'));
  t.after(() => { rmSync(homeA, { recursive: true, force: true }); rmSync(homeB, { recursive: true, force: true }); });
  const A = Store.open(homeA), B = Store.open(homeB);
  const a = A.identity('小布'), b = B.identity('豆包');
  A.addPeer(b.card); B.addPeer(a.card);
  return { A, B, a, b };
}

test('走查：B 查 A 周末空闲 → A 已授权 calendar.free_busy → 回执带 rev-1', (t) => {
  const { A, B, a, b } = twoSides(t);
  A.appendLedger(b.did, 'relation', { type: 'colleague', confirmedBy: '小布本人' });
  A.appendLedger(b.did, 'grant', { scope: 'calendar.free_busy', confirmedBy: '小布本人' });

  const order = send(B, a.did, 'calendar.free_busy', { kind: 'free_busy', range: ['2026-12-27', '2026-12-28'] });
  assert.equal(order.base, 'rev-0');

  const inbox = receive(A, order);
  assert.equal(inbox.accept, true);
  assert.equal(A.list('inbox').length, 1);

  const receipt = confirmAndRun(A, order.order, (ask) => ({ free: ['周六上午', '周日下午'], range: ask.range }));
  assert.equal(receipt.ok, true);
  assert.equal(receipt.rev, 'rev-1');
  assert.equal(A.rev('calendar'), 'rev-1');
  assert.equal(A.list('inbox').length, 0);

  assert.equal(settleReceipt(B, receipt).ok, true);
  assert.equal(B.list('outbox').length, 0);
  assert.equal(B.get('receipts', order.order), null); // 回执留在 A 的 receipts/，B 清掉 outbox
});

test('I3：plan.confirm 即使 partner 且预授权，也停在 NEED_USER_CONFIRM，本人确认后才执行', (t) => {
  const { A, B, a, b } = twoSides(t);
  A.appendLedger(b.did, 'relation', { type: 'partner', confirmedBy: '小布本人' });
  A.appendLedger(b.did, 'grant', { scope: 'plan.confirm', confirmedBy: '小布本人' });

  const order = send(B, a.did, 'plan.confirm', { kind: 'confirm', plan: 'p-1' });
  const r = receive(A, order);
  assert.equal(r.accept, false);
  assert.equal(r.code, 'NEED_USER_CONFIRM');
  assert.equal(r.receipt.ok, false); // 一单一次终态：先回「需要确认」
  assert.equal(A.list('inbox').length, 0);
  // 本人确认：把单挂进 inbox 再执行
  holdForUser(A, order);
  const receipt = confirmAndRun(A, order.order, () => ({ confirmed: true }));
  assert.equal(receipt.ok, true);
  assert.equal(receipt.rev, 'rev-1');
});

test('E_STALE：B 拿旧 base 发单，A 拒绝并告知当前版本', (t) => {
  const { A, B, a, b } = twoSides(t);
  A.appendLedger(b.did, 'relation', { type: 'colleague', confirmedBy: '小布本人' });
  A.appendLedger(b.did, 'grant', { scope: 'calendar.free_busy', confirmedBy: '小布本人' });
  A.bump('calendar', 'rev-3');

  const order = send(B, a.did, 'calendar.free_busy', { kind: 'free_busy' });
  const r = receive(A, order);
  assert.equal(r.accept, false);
  assert.equal(r.code, 'E_STALE');
  assert.match(r.next, /rev-3/);
  assert.equal(r.receipt.code, 'E_STALE');
});

test('E_SCOPE：stranger 关系发 calendar.free_busy 被拒，回执落盘', (t) => {
  const { A, B, a, b } = twoSides(t);
  // 没有任何账本条目 → 视为 stranger，上限只有 presence.online
  const order = send(B, a.did, 'calendar.free_busy', { kind: 'free_busy' });
  const r = receive(A, order);
  assert.equal(r.code, 'E_NO_RELATION');
  assert.equal(A.get('receipts', order.order).code, 'E_NO_RELATION');
  // 回到 B 那边验证这张拒绝回执
  assert.equal(settleReceipt(B, r.receipt).ok, true);
});

test('E_SIG：签名被改的单，不回执', (t) => {
  const { A, B, a, b } = twoSides(t);
  const order = send(B, a.did, 'presence.online', { kind: 'ping' });
  const r = receive(A, { ...order, ask: { kind: '改了' } });
  assert.equal(r.code, 'E_SIG');
  assert.equal(r.receipt, null);
  assert.equal(A.list('receipts').length, 0);
});

test('E_FORWARD：C 冒充 B 的 from 字段，但用 C 的密钥签，A 拒绝', (t) => {
  const { A, B, a, b } = twoSides(t);
  const C = Store.open(mkdtempSync(join(tmpdir(), 'amb-C-')));
  const c = C.identity('路人');
  const forged = sealOrder(makeOrder({ from: b.did, to: a.did, scope: 'presence.online', base: 'rev-0', ask: {} }), c.privPkcs8);
  const r = receive(A, forged);
  assert.equal(r.code, 'E_SIG'); // A 用 B 的公钥验，验不过
});

test('账本坏行不影响判定；版本不能回退', (t) => {
  const { A, B, a, b } = twoSides(t);
  A.appendLedger(b.did, 'relation', { type: 'friend', confirmedBy: '小布本人' });
  appendFileSync(join(A.dir, 'grants.jsonl'), '{坏的 json\n');
  const l = A.ledger();
  assert.equal(l.entries.length, 1);
  assert.equal(l.bad, 1);
  assert.throws(() => A.bump('calendar', 'rev-0'), /版本不能回退/);
});
