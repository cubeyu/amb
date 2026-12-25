// amb/1 参考实现的回归测试：node --test reference/*.test.mjs
// 覆盖：Agent Card 自签名与 did 绑定、JCS 规范化、关系账本折叠、授权判定、收单六步、回执验证、撤销。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newIdentity, verifyCard, canonical, signDetached, verifyDetached, didFromPub, b64u } from './identity.mjs';
import { emptyLedger, append, fold, effective, judge, confirmGrant, setRelation, CEILING } from './relation.mjs';
import { makeOrder, sealOrder, receiveOrder, makeReceipt, sealReceipt, verifyReceipt, makeRevoke } from './order.mjs';

function pair() {
  const A = newIdentity('A'), B = newIdentity('B');
  const ledger = emptyLedger();
  setRelation(ledger, B.did, 'colleague', 'A本人');
  confirmGrant(ledger, B.did, 'calendar.free_busy', 'A本人');
  const peers = { [B.did]: B };
  const ctx = { ledger, me: A.did, myRev: 'rev-0', peers };
  const send = (scope, extra = {}) => sealOrder(makeOrder({ from: B.did, to: A.did, scope, base: 'rev-0', ask: { kind: scope }, ...extra }), B.privPkcs8);
  return { A, B, ledger, peers, ctx, send };
}

test('Agent Card 自签名有效，且 did 与公钥指纹一致', () => {
  const { A } = pair();
  assert.equal(verifyCard(A.card), true);
  assert.equal(A.card.did, didFromPub(A.pubRaw));
  assert.match(A.card.did, /^did:amb:[A-Za-z0-9_-]{22}$/);
  assert.equal(b64u(A.pubRaw).length, 43);
});

test('Agent Card 被篡改（改 name 或换 publicKey）后验签失败', () => {
  const { A } = pair();
  assert.equal(verifyCard({ ...A.card, name: '冒充' }), false);
  const C = newIdentity('C');
  assert.equal(verifyCard({ ...A.card, publicKey: C.card.publicKey }), false);
});

test('JCS：键按 UTF-16 码元排序，中文与空值保持稳定', () => {
  assert.equal(canonical({ b: 1, a: [2, { d: null, c: '中' }] }), '{"a":[2,{"c":"中","d":null}],"b":1}');
  // 签名对象只含除 sig 外的字段
  const { A } = pair();
  const o = { amb: 1, z: 1, a: 2 };
  const s = signDetached(o, A.privPkcs8);
  assert.equal(verifyDetached({ ...o, sig: s }, A.pubRaw), true);
  assert.equal(verifyDetached({ ...o, a: 3, sig: s }, A.pubRaw), false);
});

test('账本折叠：grant 后又 revoke，有效授权为空；再 grant 恢复', () => {
  const { B, ledger } = pair();
  let r = fold(ledger).get(B.did);
  assert.equal(r.type, 'colleague');
  assert.deepEqual([...effective(r.type, r.granted, r.revoked)], ['calendar.free_busy']);
  append(ledger, B.did, 'revoke', { scope: 'calendar.free_busy' });
  r = fold(ledger).get(B.did);
  assert.deepEqual([...effective(r.type, r.granted, r.revoked)], []);
  confirmGrant(ledger, B.did, 'calendar.free_busy', 'A本人');
  r = fold(ledger).get(B.did);
  assert.deepEqual([...effective(r.type, r.granted, r.revoked)], ['calendar.free_busy']);
  // seq 单调递增，历史不被删除
  const seqs = ledger.entries.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
  assert.equal(new Set(seqs).size, seqs.length);
});

test('授权判定：无关系 / 超上限 / 高风险 / 已授权 四种结果', () => {
  const { B, ledger } = pair();
  assert.equal(judge(ledger, 'did:amb:nonexistent000000000000', 'presence.online').code, 'E_NO_RELATION');
  assert.equal(judge(ledger, B.did, 'plan.confirm').code, 'E_SCOPE'); // colleague 上限不含 plan.confirm
  relconfirm: {
    setRelation(ledger, B.did, 'partner', 'A本人');
    assert.equal(judge(ledger, B.did, 'plan.confirm').code, 'NEED_USER_CONFIRM'); // I3：partner 也要当次确认
    confirmGrant(ledger, B.did, 'plan.confirm', 'A本人');
    assert.equal(judge(ledger, B.did, 'plan.confirm').code, 'NEED_USER_CONFIRM'); // 预授权对高风险无效
    assert.equal(judge(ledger, B.did, 'message.relay').code, 'NEED_USER_CONFIRM');
    confirmGrant(ledger, B.did, 'message.relay', 'A本人');
    assert.equal(judge(ledger, B.did, 'message.relay').ok, true);
  }
  assert.deepEqual(CEILING.stranger, ['presence.online']);
});

test('收单六步：已授权通过；过期 / 版本不匹配 / 篡改 分别拒绝', () => {
  const { B, ctx, send } = pair();
  assert.deepEqual(receiveOrder(send('calendar.free_busy'), ctx), { accept: true });
  const past = new Date(Date.now() - 1000).toISOString();
  assert.equal(receiveOrder(send('calendar.free_busy', { deadline: past }), ctx).code, 'E_DEADLINE');
  assert.equal(receiveOrder(send('calendar.free_busy', { base: 'rev-9' }), ctx).code, 'E_STALE');
  const sealed = send('calendar.free_busy');
  assert.equal(receiveOrder({ ...sealed, ask: { kind: '篡改' } }, ctx).code, 'E_SIG');
  assert.equal(receiveOrder({ ...sealed, to: 'did:amb:someoneelse000000000000' }, ctx).code, 'E_SIG');
});

test('收单六步：未授权与高风险都停在 NEED_USER_CONFIRM，不执行', () => {
  const { B, ctx, ledger, send } = pair();
  assert.equal(receiveOrder(send('todo.shared'), ctx).code, 'NEED_USER_CONFIRM');
  setRelation(ledger, B.did, 'partner', 'A本人');
  assert.equal(receiveOrder(send('plan.confirm'), ctx).code, 'NEED_USER_CONFIRM');
});

test('回执：ok 必须带 rev 且 rev 前进；签名与 by 都要校验', () => {
  const { A, B, ctx, send } = pair();
  const order = send('calendar.free_busy');
  assert.deepEqual(receiveOrder(order, ctx), { accept: true });
  assert.throws(() => makeReceipt(order, { ok: true, by: A.did }), /必须带 rev/);
  const good = sealReceipt(makeReceipt(order, { ok: true, by: A.did, rev: 'rev-1', answer: { slots: ['周六上午'] } }), A.privPkcs8);
  assert.equal(verifyReceipt(good, order, { [A.did]: A }).ok, true);
  const badRev = sealReceipt(makeReceipt(order, { ok: true, by: A.did, rev: 'rev-0', answer: {} }), A.privPkcs8);
  assert.equal(verifyReceipt(badRev, order, { [A.did]: A }).ok, false);
  assert.equal(verifyReceipt({ ...good, answer: { slots: ['被改'] } }, order, { [A.did]: A }).code, 'E_SIG');
  assert.equal(verifyReceipt(good, order, { [A.did]: B }).code, 'E_SIG'); // by 的公钥不对
});

test('撤销单是一张新单据，引用原单号，scope 与 base 不变', () => {
  const { A, B, send } = pair();
  const order = send('calendar.free_busy');
  const rv = makeRevoke(order, B.did, A.did);
  assert.notEqual(rv.order, order.order);
  assert.equal(rv.ask.kind, 'revoke');
  assert.equal(rv.ask.target, order.order);
  assert.equal(rv.scope, order.scope);
  assert.equal(rv.base, order.base);
});
