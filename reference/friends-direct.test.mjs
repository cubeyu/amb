import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { fold } from './relation.mjs';
import { signDetached } from './identity.mjs';
import { createInvite, inviteStatus } from './invite.mjs';
import { FRIEND_CODE_PREFIX, encodeFriendCode, decodeFriendCode } from './friend-code.mjs';
import {
  FriendError, normalizeFriendNote, acceptInvite, sendFriendRequest, handleFriendRequest,
  respondToFriendRequest, handleFriendDecision, verifyHandshakeMessage, listFriendRequests, listFriendOutgoing,
} from './friends.mjs';
import { acceptInviteOnline, sendFriendRequestOnline } from './friends-net.mjs';

function stores(t, names = ['小布', '豆包']) {
  const root = mkdtempSync(join(tmpdir(), 'amb-friends-direct-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = Store.open(join(root, 'A'));
  const b = Store.open(join(root, 'B'));
  const idA = a.identity(names[0]);
  const idB = b.identity(names[1]);
  return { root, a, b, idA, idB };
}

function signedWith(obj, me, patch) {
  const copy = structuredClone(obj);
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete copy[k]; else copy[k] = v;
  }
  delete copy.sig;
  copy.sig = signDetached(copy, me.privPkcs8);
  return copy;
}

test('公开好友码：编解码、链接/JSON 输入与无效码拒绝', (t) => {
  const { idA } = stores(t);
  assert.equal(FRIEND_CODE_PREFIX, 'ambcard1.');
  const code = encodeFriendCode(idA.card);
  assert.ok(code.startsWith(FRIEND_CODE_PREFIX));
  assert.deepEqual(decodeFriendCode(code), idA.card);
  assert.deepEqual(decodeFriendCode('  ' + code + '\n'), idA.card);
  assert.deepEqual(decodeFriendCode('https://example.test/amb/friend#friend=' + code), idA.card);
  assert.deepEqual(decodeFriendCode('https://example.test/f?x=1&card=' + encodeURIComponent(code)), idA.card);
  assert.deepEqual(decodeFriendCode('card=' + code), idA.card);
  assert.deepEqual(decodeFriendCode(JSON.stringify(idA.card)), idA.card);

  for (const bad of [
    '', 'ambinv1.' + 'A'.repeat(20), 'ambcard2.' + code.slice(FRIEND_CODE_PREFIX.length),
    'https://example.test/friend#invite=' + code, 'not-a-code', FRIEND_CODE_PREFIX,
  ]) {
    assert.throws(() => decodeFriendCode(bad), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  }
  assert.throws(() => decodeFriendCode(code + '='), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  assert.throws(() => decodeFriendCode(FRIEND_CODE_PREFIX + '***'), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  assert.throws(() => decodeFriendCode(FRIEND_CODE_PREFIX + Buffer.from([0xff, 0xfe]).toString('base64url')), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  assert.throws(() => decodeFriendCode(FRIEND_CODE_PREFIX + Buffer.from('{bad', 'utf8').toString('base64url')), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  assert.throws(() => decodeFriendCode(123), (e) => e.code === 'E_FRIEND_CODE_FORMAT');
  assert.throws(() => decodeFriendCode(FRIEND_CODE_PREFIX + 'A'.repeat(8192)), (e) => e.code === 'E_FRIEND_CODE_FORMAT');

  const badCard = structuredClone(idA.card);
  badCard.name = '冒充者';
  assert.throws(() => decodeFriendCode(FRIEND_CODE_PREFIX + Buffer.from(JSON.stringify(badCard), 'utf8').toString('base64url')), (e) => e.code === 'E_FRIEND_CODE_SIG');
  assert.throws(() => decodeFriendCode(JSON.stringify(badCard)), (e) => e.code === 'E_FRIEND_CODE_SIG');
  assert.throws(() => decodeFriendCode(JSON.stringify({})), (e) => e.code === 'E_FRIEND_CODE_SIG');
  assert.throws(() => encodeFriendCode(badCard), (e) => e.code === 'E_FRIEND_CODE_SIG');
  assert.throws(() => encodeFriendCode(null), (e) => e.code === 'E_FRIEND_CODE_SIG');
});

test('附言规范：trim、空、码点/字节上限与控制字符', () => {
  assert.equal(normalizeFriendNote(undefined), null);
  assert.equal(normalizeFriendNote(null), null);
  assert.equal(normalizeFriendNote('   \n\t'), null);
  assert.equal(normalizeFriendNote('  你好  '), '你好');
  assert.equal(normalizeFriendNote('é'.repeat(200)), 'é'.repeat(200));
  assert.equal(normalizeFriendNote('😀'.repeat(150)), '😀'.repeat(150));

  const reject = (value) => assert.throws(
    () => normalizeFriendNote(value),
    (e) => e instanceof FriendError && e.code === 'E_FRIEND_NOTE',
  );
  reject('a'.repeat(201));
  reject('é'.repeat(201));
  reject('😀'.repeat(151));
  reject('😀'.repeat(200));
  reject(123);
  reject({});
  reject(['x']);
  for (const bad of ['a\x00b', 'a\nb', 'a\rb', 'a\tb', 'a\x7fb', 'a\x85b', '\x07']) reject(bad);
});

test('邀请流程附言：签名覆盖、往返保存、篡改拒绝与去重', (t) => {
  const { a, b, idA, idB } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const acc = acceptInvite(b, inv.url, { note: '  你好，交个朋友  ' });
  assert.equal(acc.ok, true);
  assert.equal(acc.status, 'pending');
  assert.equal(acc.via, 'invite');
  assert.equal(acc.note, '你好，交个朋友');
  assert.equal(acc.inviteId, inv.id);

  const msg = b.list('friendOutbox')[0].body;
  assert.equal(msg.note, '你好，交个朋友');
  assert.equal(Object.hasOwn(msg, 'via'), false);
  assert.ok(Object.values(msg).every((v) => v !== undefined));
  assert.equal(verifyHandshakeMessage(msg).ok, true);

  const again = acceptInvite(b, inv.url, { note: '第二条附言' });
  assert.equal(again.alreadySent, true);
  assert.equal(again.requestId, acc.requestId);
  assert.equal(again.note, '你好，交个朋友');
  assert.equal(b.list('friendOutbox').length, 1);
  assert.equal(b.list('friendOutgoing').length, 1);

  const inv2 = createInvite(a, { base: 'https://clawbase.example' });
  assert.throws(
    () => acceptInvite(b, inv2.url, { note: 'a'.repeat(201) }),
    (e) => e instanceof FriendError && e.code === 'E_FRIEND_NOTE',
  );
  assert.throws(
    () => acceptInvite(b, inv2.url, { note: '好\x00坏' }),
    (e) => e instanceof FriendError && e.code === 'E_FRIEND_NOTE',
  );
  assert.equal(b.list('friendOutbox').length, 1);

  for (const tamperedNote of ['别的附言', 'x'.repeat(201)]) {
    const tampered = structuredClone(msg);
    tampered.note = tamperedNote;
    assert.equal(verifyHandshakeMessage(tampered).code, 'E_FRIEND_SIG');
  }
  const longNote = signedWith(msg, b.identity(), { note: 'x'.repeat(201) });
  assert.equal(verifyHandshakeMessage(longNote).code, 'E_FRIEND_NOTE');
  const typeNote = signedWith(msg, b.identity(), { note: 123 });
  assert.equal(verifyHandshakeMessage(typeNote).code, 'E_FRIEND_NOTE');
  const nullNote = signedWith(msg, b.identity(), { note: null });
  assert.equal(verifyHandshakeMessage(nullNote).code, 'E_FRIEND_NOTE');
  const ctrlNote = signedWith(msg, b.identity(), { note: '好\x00坏' });
  assert.equal(verifyHandshakeMessage(ctrlNote).code, 'E_FRIEND_NOTE');

  const req = handleFriendRequest(a, msg, a.identity());
  assert.equal(req.ok, true);
  assert.equal(req.status, 'pending');
  assert.equal(req.via, 'invite');
  assert.equal(req.inviteId, inv.id);
  assert.equal(req.note, '你好，交个朋友');
  assert.equal(req.from, idB.did);
  assert.equal(listFriendRequests(a)[0].note, '你好，交个朋友');
  assert.equal(listFriendRequests(a)[0].via, 'invite');
  assert.equal(listFriendRequests(a)[0].inviteId, inv.id);
  assert.equal(listFriendOutgoing(b)[0].note, '你好，交个朋友');
  assert.equal(listFriendOutgoing(b)[0].via, 'invite');
  assert.equal(listFriendOutgoing(b)[0].inviteId, inv.id);
  assert.equal(inviteStatus(a, inv.id).status, 'requested');

  const dup = handleFriendRequest(a, msg, a.identity());
  assert.equal(dup.duplicate, true);
  assert.equal(dup.note, '你好，交个朋友');
  assert.equal(a.list('friendRequests').length, 1);

  const ans = respondToFriendRequest(a, req.requestId, true);
  assert.equal(ans.accepted, true);
  assert.equal(ans.via, 'invite');
  assert.equal(ans.note, '你好，交个朋友');
  const resp = a.list('friendOutbox')[0].body;
  assert.equal(Object.hasOwn(resp, 'via'), false);
  assert.ok(resp.inviteId);
  assert.equal(Object.hasOwn(resp, 'note'), false);
  const done = handleFriendDecision(b, resp, b.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'accepted');
  assert.equal(done.friend, idA.did);
  assert.deepEqual(done.granted, []);
});

test('邀请流程无附言保持旧格式；带 via:invite 走邀请分支不误判', (t) => {
  const { a, b } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const acc = acceptInvite(b, inv.url);
  assert.equal(acc.note, null);
  assert.equal(acc.via, 'invite');
  const oldMsg = b.list('friendOutbox')[0].body;
  assert.equal(Object.hasOwn(oldMsg, 'note'), false);
  assert.equal(Object.hasOwn(oldMsg, 'via'), false);
  assert.ok(Object.values(oldMsg).every((v) => v !== undefined));
  assert.equal(verifyHandshakeMessage(oldMsg).ok, true);

  const withVia = signedWith(oldMsg, b.identity(), { via: 'invite' });
  assert.equal(verifyHandshakeMessage(withVia).ok, true);
  const req = handleFriendRequest(a, withVia, a.identity());
  assert.equal(req.ok, true);
  assert.equal(req.via, 'invite');
  assert.equal(req.inviteId, inv.id);
  assert.equal(req.status, 'pending');
  assert.equal(req.note, null);
  assert.equal(inviteStatus(a, inv.id).status, 'requested');

  const dup = handleFriendRequest(a, oldMsg, a.identity());
  assert.equal(dup.duplicate, true);
  assert.equal(dup.via, 'invite');
  assert.equal(dup.note, null);
  const listedIn = listFriendRequests(a, { pendingOnly: true });
  assert.equal(listedIn.length, 1);
  assert.equal(listedIn[0].note, null);
  assert.equal(listedIn[0].via, 'invite');
  assert.equal(listedIn[0].inviteReason, null);
  const listedOut = listFriendOutgoing(b);
  assert.equal(listedOut.length, 1);
  assert.equal(listedOut[0].note, null);
  assert.equal(listedOut[0].via, 'invite');
  assert.equal(listedOut[0].inviteReason, null);
});

test('v2 邀请的 reason 保存为 inviteReason，与附言 note 语义互不污染', (t) => {
  const { a, b } = stores(t);
  const reason = '一起核对行程 🚀';
  const inv = createInvite(a, { base: 'https://clawbase.example', reason: '  一起核对行程 🚀  ' });
  assert.equal(inv.reason, reason);
  const acc = acceptInvite(b, inv.url, { note: '  我是豆包  ' });
  assert.equal(acc.note, '我是豆包');
  assert.equal(acc.reason, reason);
  assert.equal(listFriendOutgoing(b)[0].note, '我是豆包');
  assert.equal(listFriendOutgoing(b)[0].inviteReason, reason);

  const msg = b.list('friendOutbox')[0].body;
  assert.equal(msg.note, '我是豆包');
  assert.equal(Object.hasOwn(msg, 'inviteReason'), false);
  const req = handleFriendRequest(a, msg, a.identity());
  assert.equal(req.ok, true);
  assert.equal(req.via, 'invite');
  assert.equal(req.note, '我是豆包');
  assert.equal(req.inviteReason, reason);
  const listed = listFriendRequests(a, { pendingOnly: true });
  assert.equal(listed[0].note, '我是豆包');
  assert.equal(listed[0].inviteReason, reason);
  const stored = a.get('friendRequests', req.requestId);
  assert.equal(stored.note, '我是豆包');
  assert.equal(stored.inviteReason, reason);

  const dup = handleFriendRequest(a, msg, a.identity());
  assert.equal(dup.duplicate, true);
  assert.equal(dup.note, '我是豆包');
  assert.equal(dup.inviteReason, reason);
  const dupAgain = acceptInvite(b, inv.url, { note: '第二条附言' });
  assert.equal(dupAgain.alreadySent, true);
  assert.equal(dupAgain.note, '我是豆包');
  assert.equal(dupAgain.reason, reason);
  const ans = respondToFriendRequest(a, req.requestId, true);
  assert.equal(ans.note, '我是豆包');
  assert.equal(ans.inviteReason, reason);
});

test('公开好友码直连：发请求、收 pending、同意后双方 friend 且不授予权限', (t) => {
  const { a, b, idA, idB } = stores(t);
  const bCard = b.identity().card;
  const sent = sendFriendRequest(a, encodeFriendCode(bCard), { note: '  通过好友码认识  ' });
  assert.equal(sent.ok, true);
  assert.equal(sent.status, 'pending');
  assert.equal(sent.to, idB.did);
  assert.equal(sent.name, bCard.name);
  assert.equal(sent.via, 'card');
  assert.equal(sent.inviteId, null);
  assert.equal(sent.note, '通过好友码认识');
  assert.match(sent.requestId, /^f-[A-Za-z0-9_-]{22}$/);

  const ord = a.list('friendOutgoing')[0];
  assert.equal(ord.kind, 'friend.request');
  assert.equal(ord.inviteId, null);
  assert.equal(ord.via, 'card');
  assert.equal(ord.to, idB.did);
  assert.equal(ord.name, bCard.name);
  assert.equal(ord.toCard.did, idB.did);
  assert.equal(ord.note, '通过好友码认识');
  assert.equal(ord.status, 'pending');
  const msg = ord.request;
  assert.equal(msg.kind, 'friend.request');
  assert.equal(msg.id, sent.requestId);
  assert.equal(msg.from, idA.did);
  assert.equal(msg.to, idB.did);
  assert.equal(msg.via, 'card');
  assert.equal(msg.note, '通过好友码认识');
  assert.equal(Object.hasOwn(msg, 'inviteId'), false);
  assert.equal(msg.scope, 'message.friend');
  assert.equal(msg.order, msg.id);
  assert.equal(msg.card.did, idA.did);
  assert.ok(Object.values(msg).every((v) => v !== undefined));
  assert.equal(verifyHandshakeMessage(msg).ok, true);
  assert.equal(a.list('friendOutbox').length, 1);
  assert.equal(a.list('friendOutbox')[0].order, msg.id);
  assert.equal(a.peer(idB.did), null);
  assert.equal(fold(a.ledger()).get(idB.did), undefined);

  const again = sendFriendRequest(a, decodeFriendCode(encodeFriendCode(bCard)), { note: '不会覆盖' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadySent, true);
  assert.equal(again.requestId, sent.requestId);
  assert.equal(again.note, '通过好友码认识');
  assert.equal(again.via, 'card');
  assert.equal(a.list('friendOutbox').length, 1);
  assert.equal(a.list('friendOutgoing').length, 1);
  assert.throws(
    () => sendFriendRequest(a, encodeFriendCode(a.identity().card)),
    (e) => e instanceof FriendError && e.code === 'E_SELF_FRIEND',
  );

  const tampered = structuredClone(msg);
  tampered.note = '被改的附言';
  assert.equal(verifyHandshakeMessage(tampered).code, 'E_FRIEND_SIG');
  const longTampered = structuredClone(msg);
  longTampered.note = 'x'.repeat(201);
  assert.equal(verifyHandshakeMessage(longTampered).code, 'E_FRIEND_SIG');

  const req = handleFriendRequest(b, msg, b.identity());
  assert.equal(req.ok, true);
  assert.equal(req.status, 'pending');
  assert.equal(req.via, 'card');
  assert.equal(req.inviteId, null);
  assert.equal(req.note, '通过好友码认识');
  assert.equal(req.from, idA.did);
  assert.equal(req.name, idA.card.name);
  assert.equal(b.peer(idA.did), null);
  assert.equal(fold(b.ledger()).get(idA.did), undefined);
  assert.equal(b.list('invites').length, 0);

  const incoming = listFriendRequests(b, { pendingOnly: true });
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].requestId, sent.requestId);
  assert.equal(incoming[0].from, idA.did);
  assert.equal(incoming[0].note, '通过好友码认识');
  assert.equal(incoming[0].via, 'card');
  assert.equal(incoming[0].inviteId, null);
  const dup = handleFriendRequest(b, msg, b.identity());
  assert.equal(dup.ok, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.note, '通过好友码认识');
  assert.equal(b.list('friendRequests').length, 1);

  const ans = respondToFriendRequest(b, sent.requestId, true);
  assert.equal(ans.ok, true);
  assert.equal(ans.accepted, true);
  assert.equal(ans.kind, 'friend.accept');
  assert.equal(ans.via, 'card');
  assert.equal(ans.inviteId, null);
  assert.equal(ans.note, '通过好友码认识');
  assert.deepEqual(ans.granted ?? [], []);
  const resp = b.list('friendOutbox')[0].body;
  assert.equal(resp.kind, 'friend.accept');
  assert.equal(resp.via, 'card');
  assert.equal(Object.hasOwn(resp, 'inviteId'), false);
  assert.equal(resp.requestId, sent.requestId);
  assert.equal(resp.from, idB.did);
  assert.equal(resp.to, idA.did);
  assert.ok(Object.values(resp).every((v) => v !== undefined));
  assert.equal(verifyHandshakeMessage(resp).ok, true);
  assert.ok(b.peer(idA.did));
  assert.equal(fold(b.ledger()).get(idA.did).type, 'friend');
  assert.equal(fold(b.ledger()).get(idA.did).scopes, undefined);
  assert.ok(b.ledger().entries.every((e) => e.act === 'relation'));
  assert.equal(b.list('invites').length, 0);
  const ansDup = respondToFriendRequest(b, sent.requestId, true);
  assert.equal(ansDup.alreadyResolved, true);
  assert.equal(b.list('friendOutbox').length, 1);

  const done = handleFriendDecision(a, resp, a.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'accepted');
  assert.equal(done.friend, idB.did);
  assert.equal(done.relation, 'friend');
  assert.deepEqual(done.granted, []);
  assert.ok(a.peer(idB.did));
  assert.equal(fold(a.ledger()).get(idB.did).type, 'friend');
  assert.equal(fold(a.ledger()).get(idB.did).scopes, undefined);
  assert.ok(a.ledger().entries.every((e) => e.act === 'relation'));
  const outList = listFriendOutgoing(a);
  assert.equal(outList.length, 1);
  assert.equal(outList[0].status, 'accepted');
  assert.equal(outList[0].via, 'card');
  assert.equal(outList[0].inviteId, null);
  assert.equal(outList[0].note, '通过好友码认识');
  const doneDup = handleFriendDecision(a, resp, a.identity());
  assert.equal(doneDup.ok, true);
  assert.equal(doneDup.duplicate, true);
  assert.equal(doneDup.status, 'accepted');

  const contact = sendFriendRequest(a, encodeFriendCode(bCard));
  assert.equal(contact.ok, true);
  assert.equal(contact.alreadyContact, true);
  assert.equal(contact.alreadyFriend, true);
  assert.equal(a.list('friendOutbox').length, 1);
});

test('公开好友码直连拒绝路径与幂等；无附言不写 note 字段', (t) => {
  const { a, b, idA, idB } = stores(t);
  const sent = sendFriendRequest(a, b.identity().card);
  assert.equal(sent.ok, true);
  assert.equal(sent.note, null);
  assert.equal(sent.via, 'card');
  const msg = a.list('friendOutgoing')[0].request;
  assert.equal(Object.hasOwn(msg, 'note'), false);
  assert.ok(Object.values(msg).every((v) => v !== undefined));
  assert.equal(verifyHandshakeMessage(msg).ok, true);

  const req = handleFriendRequest(b, msg, b.identity());
  assert.equal(req.ok, true);
  assert.equal(req.note, null);
  assert.equal(req.via, 'card');
  assert.equal(listFriendRequests(b, { pendingOnly: true })[0].note, null);

  const ans = respondToFriendRequest(b, req.requestId, false);
  assert.equal(ans.ok, true);
  assert.equal(ans.accepted, false);
  assert.equal(ans.kind, 'friend.decline');
  assert.equal(ans.via, 'card');
  assert.equal(ans.inviteId, null);
  const resp = b.list('friendOutbox')[0].body;
  assert.equal(resp.kind, 'friend.decline');
  assert.equal(resp.via, 'card');
  assert.equal(Object.hasOwn(resp, 'inviteId'), false);
  assert.equal(resp.requestId, req.requestId);
  assert.equal(verifyHandshakeMessage(resp).ok, true);
  assert.equal(b.peer(idA.did), null);
  assert.equal(fold(b.ledger()).get(idA.did), undefined);
  assert.equal(b.list('invites').length, 0);

  const ansDup = respondToFriendRequest(b, req.requestId, false);
  assert.equal(ansDup.alreadyResolved, true);
  assert.equal(b.list('friendOutbox').length, 1);
  assert.throws(
    () => respondToFriendRequest(b, req.requestId, true),
    (e) => e instanceof FriendError && e.code === 'E_FRIEND_DECLINED',
  );

  const done = handleFriendDecision(a, resp, a.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'declined');
  assert.equal(a.peer(idB.did), null);
  assert.equal(fold(a.ledger()).get(idB.did), undefined);
  assert.equal(listFriendOutgoing(a)[0].status, 'declined');
  assert.equal(listFriendOutgoing(a)[0].note, null);
  const doneDup = handleFriendDecision(a, resp, a.identity());
  assert.equal(doneDup.ok, true);
  assert.equal(doneDup.duplicate, true);
  assert.equal(doneDup.status, 'declined');

  const second = sendFriendRequest(a, b.identity().card, { note: '再试一次' });
  assert.equal(second.ok, true);
  assert.notEqual(second.requestId, sent.requestId);
  assert.equal(second.note, '再试一次');
});

test('via 组合校验与直连回复不匹配返回 E_FRIEND_MISMATCH', (t) => {
  const { a, b, idB } = stores(t);
  const sent = sendFriendRequest(a, encodeFriendCode(b.identity().card), { note: '直连' });
  const reqMsg = a.list('friendOutgoing')[0].request;
  assert.equal(verifyHandshakeMessage(reqMsg).ok, true);
  assert.equal(verifyHandshakeMessage(signedWith(reqMsg, b.identity(), { inviteId: 'i-' + 'A'.repeat(22) })).code, 'E_FRIEND_FORMAT');
  assert.equal(verifyHandshakeMessage(signedWith(reqMsg, b.identity(), { inviteId: null })).code, 'E_FRIEND_FORMAT');

  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const accB = acceptInvite(b, inv.url);
  const invMsg = b.list('friendOutbox').find((o) => o.order === accB.requestId).body;
  assert.equal(verifyHandshakeMessage(signedWith(invMsg, b.identity(), { via: 'invite' })).ok, true);
  assert.equal(verifyHandshakeMessage(signedWith(invMsg, b.identity(), { via: 'email' })).code, 'E_FRIEND_FORMAT');
  assert.equal(verifyHandshakeMessage(signedWith(invMsg, b.identity(), { via: 'invite', inviteId: undefined })).code, 'E_FRIEND_FORMAT');
  assert.equal(verifyHandshakeMessage(signedWith(invMsg, b.identity(), { inviteId: undefined })).code, 'E_FRIEND_FORMAT');

  const reqDirect = handleFriendRequest(b, reqMsg, b.identity());
  assert.equal(reqDirect.ok, true);
  const ansB = respondToFriendRequest(b, reqDirect.requestId, true);
  assert.equal(ansB.accepted, true);
  const respB = b.list('friendOutbox').find((o) => o.kind === 'friend.accept' && o.body.requestId === reqDirect.requestId).body;
  assert.equal(verifyHandshakeMessage(respB).ok, true);
  assert.equal(verifyHandshakeMessage(signedWith(respB, b.identity(), { inviteId: 'i-' + 'B'.repeat(22) })).code, 'E_FRIEND_FORMAT');

  const wrongInvite = signedWith(respB, b.identity(), { via: undefined, inviteId: 'i-' + 'B'.repeat(22) });
  assert.equal(verifyHandshakeMessage(wrongInvite).ok, true);
  const mism = handleFriendDecision(a, wrongInvite, a.identity());
  assert.equal(mism.ok, false);
  assert.equal(mism.code, 'E_FRIEND_MISMATCH');
  assert.equal(a.peer(idB.did), null);

  const done = handleFriendDecision(a, respB, a.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'accepted');
  assert.equal(done.friend, idB.did);
});

test('邀请回复 inviteId 不匹配返回 E_FRIEND_MISMATCH，正确回复仍可结算', (t) => {
  const { a, b, idB } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example' });
  const acc = acceptInvite(b, inv.url);
  const msg = b.list('friendOutbox')[0].body;
  assert.equal(msg.id, acc.requestId);
  const req = handleFriendRequest(a, msg, a.identity());
  assert.equal(req.ok, true);
  const ans = respondToFriendRequest(a, req.requestId, true);
  assert.equal(ans.accepted, true);
  const resp = a.list('friendOutbox')[0].body;
  const wrong = signedWith(resp, a.identity(), { inviteId: 'i-' + 'C'.repeat(22) });
  assert.equal(verifyHandshakeMessage(wrong).ok, true);
  const mism = handleFriendDecision(b, wrong, b.identity());
  assert.equal(mism.ok, false);
  assert.equal(mism.code, 'E_FRIEND_MISMATCH');
  assert.equal(b.peer(idB.did), null);
  const done = handleFriendDecision(b, resp, b.identity());
  assert.equal(done.ok, true);
  assert.equal(done.status, 'accepted');
});

test('网络编排（离线 fetch stub）：附言透传、直连先排队再推送、失败保留队列可重试', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'amb-friends-net-stub-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const originalFetch = globalThis.fetch;
  let calls = [];
  let fail = false;
  const fakeResponse = (body) => ({ ok: true, status: 200, async json() { return body; } });
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = init.method || 'GET';
    calls.push({ path: u.pathname, method, body: init.body ? JSON.parse(init.body) : null });
    if (fail) throw new Error('offline');
    if (u.pathname === '/api/amb/identity' && method === 'POST') return fakeResponse({ ok: true });
    if (u.pathname === '/api/amb/mailbox' && method === 'GET') return fakeResponse({ ok: true, items: [] });
    if (u.pathname === '/api/amb/mailbox' && method === 'POST') return fakeResponse({ ok: true, id: 'mb-' + calls.length });
    throw new Error('unexpected request ' + method + ' ' + u.pathname);
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const A = Store.open(join(root, 'A'));
  const B = Store.open(join(root, 'B'));
  const C = Store.open(join(root, 'C'));
  const D = Store.open(join(root, 'D'));
  A.identity('小布'); B.identity('豆包');
  const idC = C.identity('阿布');
  const idD = D.identity('小豆');

  const inv = createInvite(A, { base: 'https://clawbase.example' });
  calls = [];
  const onlineAccept = await acceptInviteOnline(B, 'https://mailbox.test', inv.url, { note: ' 线上邀请附言 ' });
  assert.equal(onlineAccept.ok, true);
  assert.equal(onlineAccept.note, '线上邀请附言');
  assert.equal(onlineAccept.pushed, true);
  assert.equal(onlineAccept.sync.pushedFriend, 1);
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['POST /api/amb/identity', 'GET /api/amb/mailbox', 'POST /api/amb/mailbox']);
  const outB = B.list('friendOutgoing')[0];
  assert.equal(outB.request.note, '线上邀请附言');
  assert.equal(outB.via, 'invite');
  assert.equal(B.list('friendOutbox').length, 0);

  calls = [];
  const codeD = encodeFriendCode(D.identity().card);
  const online = await sendFriendRequestOnline(C, 'https://mailbox.test', codeD, { note: ' 线上直连附言 ' });
  assert.equal(online.ok, true);
  assert.equal(online.pushed, true);
  assert.equal(online.via, 'card');
  assert.equal(online.note, '线上直连附言');
  assert.equal(online.sync.pushedFriend, 1);
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.path), ['POST /api/amb/identity', 'GET /api/amb/mailbox', 'POST /api/amb/mailbox']);
  const outC = C.list('friendOutgoing')[0];
  assert.equal(outC.request.id, online.requestId);
  assert.equal(outC.inviteId, null);
  assert.equal(outC.via, 'card');
  assert.equal(outC.note, '线上直连附言');
  assert.equal(outC.request.note, '线上直连附言');
  assert.equal(Object.hasOwn(outC.request, 'inviteId'), false);
  assert.equal(C.list('friendOutbox').length, 0);
  const deposit = calls.find((c) => c.method === 'POST' && c.path === '/api/amb/mailbox');
  assert.equal(deposit.body.kind, 'friend.request');
  assert.equal(deposit.body.orderId, online.requestId);
  assert.equal(deposit.body.scope, 'message.friend');
  assert.equal(deposit.body.senderDid, idC.did);
  assert.equal(deposit.body.recipientDid, idD.did);

  calls = [];
  const again = await sendFriendRequestOnline(C, 'https://mailbox.test', codeD, { note: '第二条' });
  assert.equal(again.ok, true);
  assert.equal(again.alreadySent, true);
  assert.equal(again.requestId, online.requestId);
  assert.equal(again.note, '线上直连附言');
  assert.equal(again.pushed, true);
  assert.equal(again.sync.pushedFriend, 0);
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/amb/mailbox').length, 0);
  assert.equal(C.list('friendOutgoing').length, 1);

  const E = Store.open(join(root, 'E'));
  const F = Store.open(join(root, 'F'));
  E.identity('发起');
  const idF = F.identity('接收');
  const codeF = encodeFriendCode(F.identity().card);
  fail = true;
  calls = [];
  await assert.rejects(
    sendFriendRequestOnline(E, 'https://mailbox.test', codeF, { note: ' 待重试 ' }),
    (e) => e.code === 'E_NET' || /offline|信箱不可达/.test(e.message),
  );
  assert.equal(E.list('friendOutgoing').length, 1);
  assert.equal(E.list('friendOutgoing')[0].status, 'pending');
  assert.equal(E.list('friendOutgoing')[0].note, '待重试');
  assert.equal(E.list('friendOutbox').length, 1);
  assert.equal(E.list('friendOutbox')[0].body.note, '待重试');
  assert.equal(E.list('friendOutbox')[0].to, idF.did);
  const queuedId = E.list('friendOutgoing')[0].request.id;

  fail = false;
  calls = [];
  const retried = await sendFriendRequestOnline(E, 'https://mailbox.test', codeF, { note: '忽略这条' });
  assert.equal(retried.ok, true);
  assert.equal(retried.alreadySent, true);
  assert.equal(retried.requestId, queuedId);
  assert.equal(retried.note, '待重试');
  assert.equal(retried.pushed, true);
  assert.equal(retried.sync.pushedFriend, 1);
  assert.equal(E.list('friendOutbox').length, 0);
  assert.equal(E.list('friendOutgoing').length, 1);
  assert.equal(calls.filter((c) => c.method === 'POST' && c.path === '/api/amb/mailbox').length, 1);

  await assert.rejects(
    sendFriendRequestOnline(E, '', codeF, { note: 'x' }),
    (e) => e.code === 'E_BASE',
  );
  await assert.rejects(
    acceptInviteOnline(B, '', inv.url, { note: 'x' }),
    (e) => e.code === 'E_BASE',
  );
});
