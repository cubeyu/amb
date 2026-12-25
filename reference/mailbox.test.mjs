// 离线单测：信封加解密、身份里的信箱钥匙、以及「不用 HTTP，只用信封」的完整单据+回执往返。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newBoxKey, seal, open } from './envelope.mjs';
import { newIdentity, verifyCard, b64u } from './identity.mjs';
import { Store } from './store.mjs';
import { send, receive, confirmAndRun, settleReceipt } from './agent.mjs';

test('信封：收件人私钥能解；换错钥匙、改密文、改标签都解不开', () => {
  const alice = newBoxKey(), bob = newBoxKey();
  const env = seal(alice.publicKey, Buffer.from('{"hello":"小布"}', 'utf8'));
  assert.equal(open(alice.privateKey, env).toString('utf8'), '{"hello":"小布"}');
  assert.throws(() => open(bob.privateKey, env), /E_ENVELOPE/);
  const tampered = Buffer.from(env); tampered[tampered.length - 1] ^= 0x01;
  assert.throws(() => open(alice.privateKey, tampered), /E_ENVELOPE/);
  const badVersion = Buffer.from(env); badVersion[0] = 0x02;
  assert.throws(() => open(alice.privateKey, badVersion), /E_ENVELOPE/);
  assert.notDeepEqual(seal(alice.publicKey, 'same'), seal(alice.publicKey, 'same'), '每封信的临时密钥与 nonce 都不同');
});

test('身份：Agent Card 带 X25519 boxKey 公钥且被自签名覆盖；改 boxKey 验签失败', () => {
  const id = newIdentity('小布');
  assert.equal(id.card.boxKey, b64u(id.boxKey.publicKey));
  assert.equal(verifyCard(id.card), true);
  const forged = { ...id.card, boxKey: b64u(newBoxKey().publicKey) };
  assert.equal(verifyCard(forged), false);
});

test('只走信封不走 HTTP：B 发单 → 封给 A 公钥 → A 解封收单执行 → 回执封回 → B 结算', () => {
  const root = mkdtempSync(join(tmpdir(), 'amb-mailbox-unit-'));
  try {
    const A = Store.open(join(root, 'A')), B = Store.open(join(root, 'B'));
    const a = A.identity('小布'), b = B.identity('豆包');
    A.addPeer(b.card); B.addPeer(a.card);
    A.appendLedger(b.did, 'relation', { type: 'colleague', confirmedBy: '小布本人' });
    A.appendLedger(b.did, 'grant', { scope: 'calendar.free_busy', confirmedBy: '小布本人' });

    const order = send(B, a.did, 'calendar.free_busy', { kind: 'free_busy', range: ['周六', '周日'] });
    // 发件人只拿到对端 Card 里的 boxKey 公钥；收件人用自己 ~/.amb/box.key 的私钥拆
    const toA = seal(a.card.boxKey, JSON.stringify(order));
    const got = JSON.parse(open(A.identity().boxPriv, toA).toString('utf8'));
    const r = receive(A, got);
    assert.equal(r.accept, true);
    const receipt = confirmAndRun(A, order.order, (ask) => ({ free: ['周六 09:00-12:00'], range: ask.range }));
    const toB = seal(b.card.boxKey, JSON.stringify(receipt));
    const rec = JSON.parse(open(B.identity().boxPriv, toB).toString('utf8'));
    assert.equal(rec.to, b.did, '回执带路由头 to=原发件人');
    assert.equal(rec.scope, 'calendar.free_busy');
    const settled = settleReceipt(B, rec);
    assert.equal(settled.ok, true);
    assert.equal(B.list('outbox').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('多轮对话：回执把对端 rev 同步回发送方，连续三轮 message.relay 不 E_STALE', () => {
  const root = mkdtempSync(join(tmpdir(), 'amb-multiturn-'));
  try {
    const A = Store.open(join(root, 'A')), B = Store.open(join(root, 'B'));
    const a = A.identity('个人助理'), b = B.identity('豆包');
    A.addPeer(b.card); B.addPeer(a.card);
    for (const [s, peer] of [[A, b.did], [B, a.did]]) {
      s.appendLedger(peer, 'relation', { type: 'friend', confirmedBy: '本人' });
      s.appendLedger(peer, 'grant', { scope: 'message.relay', confirmedBy: '本人' });
    }
    const turns = [
      [A, B, '你好，小豆', '你好，我在'],
      [A, B, '明天上午十点提醒我', '记下了：明天上午十点提醒你'],
      [B, A, '收到，需要我帮你准备材料吗', '好的，请帮我列个清单'],
    ];
    for (const [from, to, text, reply] of turns) {
      const peerDid = to === A ? a.did : b.did;
      const order = send(from, peerDid, 'message.relay', { kind: 'chat', text });
      const got = receive(to, order);
      assert.equal(got.accept, true, `base ${order.base} 应被接受`);
      const receipt = confirmAndRun(to, order.order, (ask) => ({ reply: ask.text === text ? reply : '?' }));
      assert.equal(receipt.ok, true);
      assert.equal(settleReceipt(from, receipt).ok, true);
    }
    assert.equal(A.rev('message'), 'rev-3');
    assert.equal(B.rev('message'), 'rev-3');
    assert.equal(A.list('outbox').length + B.list('outbox').length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
