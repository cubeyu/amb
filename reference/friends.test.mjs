import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { fold } from './relation.mjs';
import { createInvite, inspectInvite, inviteStatus } from './invite.mjs';
import { acceptInvite, handleFriendRequest, respondToFriendRequest, handleFriendDecision, verifyHandshakeMessage, listFriendRequests, listFriendOutgoing } from './friends.mjs';
import { qrMatrix, qrPng, writeQrPng, renderQrBlocks } from './qr.mjs';

function stores(t) {
  const root = mkdtempSync(join(tmpdir(), 'amb-friends-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = Store.open(join(root, 'A')), b = Store.open(join(root, 'B'));
  const idA = a.identity('小布'), idB = b.identity('豆包');
  return { root, a, b, idA, idB };
}

test('邀请链接：验签、过期、篡改与二维码 PNG', (t) => {
  const { root, a, idA } = stores(t);
  const r = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 3600 });
  assert.equal(r.ok, true);
  assert.match(r.url, /\/amb\/invite#invite=ambinv1\./);
  const v = inspectInvite(r.url);
  assert.equal(v.ok, true);
  assert.equal(v.name, '小布');
  assert.equal(v.did, idA.did);
  assert.equal(v.exp - v.iat, 3600);
  assert.equal(inviteStatus(a, r.id).status, 'open');
  const expired = inspectInvite(r.url, { now: r.exp + 1 });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'E_INVITE_EXPIRED');
  const raw = Buffer.from(r.token.slice('ambinv1.'.length), 'base64url');
  raw[raw.length - 1] ^= 1;
  const tampered = inspectInvite('ambinv1.' + raw.toString('base64url'));
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'E_INVITE_SIG');
  assert.equal(inspectInvite('https://example.com/no-token').code, 'E_INVITE_FORMAT');
  assert.throws(() => createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 59 }), /E_INVITE_TTL|60/);
  const pngPath = join(root, 'invite.png');
  writeQrPng(r.url, pngPath);
  const png = readFileSync(pngPath);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(png.length > 1000);
  assert.equal(qrMatrix(r.url).count, qrMatrix(r.url).count);
  assert.ok(renderQrBlocks(r.url).split('\n').length > 20);
  assert.ok(qrPng(r.url).equals(png));
});

test('好友握手：同意才互加联系人，授权仍为空；拒绝不加入', (t) => {
  const { a, b, idA, idB } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const acc = acceptInvite(b, inv.url);
  assert.equal(acc.ok, true);
  assert.equal(acc.status, 'pending');
  assert.equal(acc.to, idA.did);
  const outMsg = b.list('friendOutbox')[0].body;
  assert.equal(outMsg.kind, 'friend.request');
  assert.equal(verifyHandshakeMessage(outMsg).ok, true);

  const tampered = structuredClone(outMsg); tampered.inviteId = tampered.inviteId.replace(/.$/, (c) => c === 'A' ? 'B' : 'A');
  assert.equal(verifyHandshakeMessage(tampered).code, 'E_FRIEND_SIG');

  const req = handleFriendRequest(a, outMsg, a.identity());
  assert.equal(req.ok, true);
  assert.equal(req.status, 'pending');
  assert.equal(a.peer(idB.did), null, '收到请求不自动加好友');
  assert.equal(fold(a.ledger()).get(idB.did), undefined);
  assert.equal(listFriendRequests(a, { pendingOnly: true }).length, 1);
  assert.equal(inviteStatus(a, inv.id).status, 'requested');
  assert.equal(handleFriendRequest(a, outMsg, a.identity()).duplicate, true, '重复投递幂等');
  assert.equal(a.list('friendRequests').length, 1);

  assert.equal(handleFriendDecision(b, outMsg, b.identity()).ok, false, 'accept 之前不存在可结算的响应');
  const ans = respondToFriendRequest(a, req.requestId, true);
  assert.equal(ans.accepted, true);
  assert.equal(ans.kind, 'friend.accept');
  assert.ok(a.peer(idB.did));
  const relA = fold(a.ledger()).get(idB.did);
  assert.equal(relA.type, 'friend');
  assert.equal(relA.scopes, undefined);
  assert.deepEqual(ans.granted ?? [], []);
  const respMsg = a.list('friendOutbox')[0].body;
  assert.equal(verifyHandshakeMessage(respMsg).ok, true);
  assert.equal(respondToFriendRequest(a, req.requestId, true).alreadyResolved, true);
  assert.equal(a.list('friendOutbox').length, 1, '重复同意不重复排队');

  const done = handleFriendDecision(b, respMsg, b.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'accepted');
  assert.equal(done.friend, idA.did);
  assert.deepEqual(done.granted, []);
  assert.ok(b.peer(idA.did));
  assert.equal(fold(b.ledger()).get(idA.did).type, 'friend');
  assert.equal(listFriendOutgoing(b)[0].status, 'accepted');
  assert.equal(handleFriendDecision(b, respMsg, b.identity()).duplicate, true);
});

test('好友拒绝路径', (t) => {
  const { a, b, idA } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const acc = acceptInvite(b, inv.url);
  const msg = b.list('friendOutbox')[0].body;
  const req = handleFriendRequest(a, msg, a.identity());
  assert.equal(req.ok, true);
  const dec = respondToFriendRequest(a, req.requestId, false);
  assert.equal(dec.accepted, false);
  assert.equal(dec.kind, 'friend.decline');
  assert.equal(a.peer(b.identity().did), null);
  assert.equal(fold(a.ledger()).get(b.identity().did), undefined);
  const final = handleFriendDecision(b, a.list('friendOutbox')[0].body, b.identity());
  assert.equal(final.ok, true);
  assert.equal(final.status, 'declined');
  assert.equal(b.peer(idA.did), null);
  assert.equal(inviteStatus(a, inv.id).status, 'declined');
});
