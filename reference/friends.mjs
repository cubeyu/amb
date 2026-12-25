// 好友握手（应用层控制消息）：邀请 → friend.request → 本人 accept/decline → friend.accept/decline。
// 只有本人明确同意才 addPeer + 账本记 friend；不会自动授予 message.relay / calendar 等资源权限。
import { randomBytes } from 'node:crypto';
import { b64u, unb64u, signDetached, verifyDetached, verifyCard } from './identity.mjs';
import { fold } from './relation.mjs';
import { inspectInvite, encodeInviteToken, isDid, INVITE_PREFIX } from './invite.mjs';

export const FRIEND_SCOPE = 'message.friend';
export const FRIEND_KINDS = ['friend.request', 'friend.accept', 'friend.decline'];
const nowSec = () => Math.floor(Date.now() / 1000);
const HANDSHAKE_ID_RE = /^([fad])-[A-Za-z0-9_-]{22}$/;
const FRIEND_REQUEST_ID_RE = /^f-[A-Za-z0-9_-]{22}$/;
const INVITE_ID_RE = /^i-[A-Za-z0-9_-]{22}$/;
const PREFIX = { f: 'friend.request', a: 'friend.accept', d: 'friend.decline' };

export class FriendError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function fail(code, message) { throw new FriendError(code, message); }

/** 校验签名控制消息；任何外层字段被改都会 E_FRIEND_SIG。 */
export function verifyHandshakeMessage(obj, expectedKind) {
  try {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息不是对象' };
    if (obj.amb !== 1 || !FRIEND_KINDS.includes(obj.kind)) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息类型无效' };
    if (expectedKind && obj.kind !== expectedKind) return { ok: false, code: 'E_FRIEND_FORMAT', message: `期望 ${expectedKind}，收到 ${obj.kind}` };
    const m = HANDSHAKE_ID_RE.exec(obj.id || '');
    if (!m || PREFIX[m[1]] !== obj.kind) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息 id 与类型不符' };
    if (obj.order !== obj.id || obj.scope !== FRIEND_SCOPE) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息路由头不符' };
    if (!isDid(obj.from) || !isDid(obj.to) || obj.from === obj.to) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息收发方无效' };
    if (!Number.isInteger(obj.iat) || obj.iat <= 0) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息时间无效' };
    if (!INVITE_ID_RE.test(obj.inviteId || '')) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息缺少邀请 id' };
    if (obj.kind !== 'friend.request' && !FRIEND_REQUEST_ID_RE.test(obj.requestId || '')) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友回复缺少 requestId' };
    if (!verifyCard(obj.card) || obj.card.did !== obj.from) return { ok: false, code: 'E_FRIEND_SIG', message: '好友消息的 Agent Card 签名无效' };
    if (!verifyDetached(obj, unb64u(obj.card.publicKey))) return { ok: false, code: 'E_FRIEND_SIG', message: '好友消息签名无效' };
    return { ok: true, kind: obj.kind, card: obj.card };
  } catch (e) {
    return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息解析失败：' + e.message };
  }
}

function outgoingId(kind) {
  return (kind === 'friend.request' ? 'f-' : kind === 'friend.accept' ? 'a-' : 'd-') + b64u(randomBytes(16));
}

function makeMessage(me, kind, fields) {
  const id = fields.id || outgoingId(kind);
  const obj = { amb: 1, kind, id, ...fields, scope: FRIEND_SCOPE, order: fields.order || id, iat: nowSec(), card: me.card };
  obj.sig = signDetached(obj, me.privPkcs8);
  return obj;
}

function ensureFriendRelation(store, did) {
  const rel = fold(store.ledger()).get(did);
  if (!rel || rel.type === 'stranger') store.appendLedger(did, 'relation', { type: 'friend', confirmedBy: '本人' });
}

function queueOutbox(store, msg, to, toCard) {
  store.put('friendOutbox', msg.id, { amb: 1, kind: msg.kind, order: msg.id, scope: FRIEND_SCOPE, to, toCard, body: msg, queuedAt: new Date().toISOString() });
}

/** 接受邀请：生成并排队 friend.request。只排队，网络投递由 mailbox.sync / friendAcceptAndSync 做。 */
export function acceptInvite(store, input) {
  const insp = inspectInvite(input);
  if (!insp.ok) fail(insp.code, insp.message);
  const me = store.identity();
  if (insp.invite.card.did === me.did) fail('E_SELF_INVITE', '这是你自己的邀请，不能加自己为好友');
  const rel = fold(store.ledger()).get(insp.did);
  if (rel && rel.type !== 'stranger') return { ok: true, alreadyContact: true, did: insp.did, name: insp.name, relation: rel.type };
  const existing = store.list('friendOutgoing').find((o) => o.inviteId === insp.id && o.to === insp.did);
  if (existing) return { ok: true, alreadySent: true, status: existing.status, requestId: existing.request.id, to: insp.did, name: insp.name, inviteId: insp.id };
  const id = outgoingId('friend.request');
  const msg = makeMessage(me, 'friend.request', { id, inviteId: insp.id, from: me.did, to: insp.did });
  const rec = { amb: 1, kind: 'friend.request', inviteId: insp.id, to: insp.did, name: insp.name, toCard: insp.invite.card, request: msg, status: 'pending', createdAt: new Date().toISOString() };
  store.put('friendOutgoing', id, rec);
  queueOutbox(store, msg, insp.did, insp.invite.card);
  return { ok: true, requestId: id, status: 'pending', inviteId: insp.id, to: insp.did, name: insp.name };
}

/** 收到 friend.request：验签、匹配本地邀请、幂等落库；不自动加联系人。 */
export function handleFriendRequest(store, obj, me) {
  const v = verifyHandshakeMessage(obj, 'friend.request');
  if (!v.ok) return v;
  if (obj.to !== me.did) return { ok: false, code: 'E_NOT_FOR_ME', message: '好友请求不是发给自己的' };
  const rec = store.get('invites', obj.inviteId);
  if (!rec || rec.invite?.id !== obj.inviteId) return { ok: false, code: 'E_UNKNOWN_INVITE', message: '好友请求对应的邀请不存在' };
  if (rec.invite.card?.did !== me.did) return { ok: false, code: 'E_INVITE_BAD', message: '本地邀请不属于当前身份' };
  const reinsp = inspectInvite(encodeInviteToken(rec.invite), { now: nowSec() });
  if (!reinsp.ok && reinsp.code !== 'E_INVITE_EXPIRED') return { ok: false, code: 'E_INVITE_BAD', message: reinsp.message };
  if (reinsp.code === 'E_INVITE_EXPIRED' && (rec.status === 'open' || rec.status === 'requested')) {
    store.put('invites', rec.invite.id, { ...rec, status: 'expired' });
    return { ok: false, code: 'E_INVITE_EXPIRED', message: '邀请已过期' };
  }
  const already = store.get('friendRequests', obj.id);
  if (already) {
    // 崩溃恢复：请求已落盘但 invites 状态还没来得及改，这里补齐。
    if (rec.status === 'open' && rec.requestId == null) store.put('invites', rec.invite.id, { ...rec, status: 'requested', requestId: obj.id, requesterDid: obj.from, requestedAt: new Date().toISOString() });
    return { ok: true, duplicate: true, status: already.status, requestId: obj.id, from: obj.from, name: obj.card.name };
  }
  if (rec.status === 'requested') {
    if (rec.requestId === obj.id && rec.requesterDid === obj.from) return { ok: true, duplicate: true, status: 'pending', requestId: obj.id, from: obj.from, name: obj.card.name };
    return { ok: false, code: 'E_INVITE_USED', message: '这个邀请已被使用' };
  }
  if (rec.status !== 'open') return { ok: false, code: 'E_INVITE_USED', message: `邀请状态为 ${rec.status}，不能再次使用` };
  if (reinsp.code === 'E_INVITE_EXPIRED') return { ok: false, code: 'E_INVITE_EXPIRED', message: '邀请已过期' };
  const at = new Date().toISOString();
  store.put('friendRequests', obj.id, { amb: 1, request: obj, status: 'pending', receivedAt: at, inviteId: obj.inviteId, from: obj.from, name: obj.card.name });
  store.put('invites', rec.invite.id, { ...rec, status: 'requested', requestId: obj.id, requesterDid: obj.from, requestedAt: at });
  return { ok: true, requestId: obj.id, status: 'pending', from: obj.from, name: obj.card.name, inviteId: obj.inviteId };
}

/** 本人对某条好友请求表态：同意才建立 friend 关系并回签 friend.accept；拒绝只回 decline。 */
export function respondToFriendRequest(store, requestId, accept) {
  if (!FRIEND_REQUEST_ID_RE.test(requestId || '')) fail('E_FRIEND_REQUEST', '好友请求 id 无效');
  const rec = store.get('friendRequests', requestId);
  if (!rec) fail('E_NO_FRIEND_REQUEST', `没有收到好友请求 ${requestId}`);
  const v = verifyHandshakeMessage(rec.request, 'friend.request');
  if (!v.ok) fail('E_FRIEND_BAD', '本地保存的好友请求验签失败：' + v.message);
  const me = store.identity();
  const req = rec.request;
  if (req.id !== requestId || req.to !== me.did) fail('E_FRIEND_BAD', '好友请求与本地状态不符');
  if (rec.status === 'accepted') return { ok: true, alreadyResolved: true, status: 'accepted', requestId, responseId: rec.responseId, to: req.from, name: req.card.name };
  if (rec.status === 'declined') {
    if (!accept) return { ok: true, alreadyResolved: true, status: 'declined', requestId, responseId: rec.responseId, to: req.from, name: req.card.name };
    fail('E_FRIEND_DECLINED', '这条好友请求已经拒绝；请让对方重新生成邀请');
  }
  if (rec.status !== 'pending') fail('E_FRIEND_BAD', `未知好友请求状态 ${rec.status}`);
  const kind = accept ? 'friend.accept' : 'friend.decline';
  const id = outgoingId(kind);
  const msg = makeMessage(me, kind, { id, inviteId: req.inviteId, requestId, from: me.did, to: req.from });
  const at = new Date().toISOString();
  if (accept) {
    store.addPeer(req.card);
    ensureFriendRelation(store, req.from);
  }
  store.put('friendRequests', requestId, { ...rec, status: accept ? 'accepted' : 'declined', resolvedAt: at, responseId: id });
  const inv = store.get('invites', req.inviteId);
  if (inv && inv.requestId === requestId) store.put('invites', req.inviteId, { ...inv, status: accept ? 'accepted' : 'declined', resolvedAt: at });
  queueOutbox(store, msg, req.from, req.card);
  return { ok: true, responseId: id, kind, accepted: !!accept, status: accept ? 'accepted' : 'declined', requestId, to: req.from, name: req.card.name };
}

/** 收到 friend.accept / friend.decline：匹配自己挂起的 outgoing；accept 才把邀请者加入联系人。 */
export function handleFriendDecision(store, obj, me) {
  if (obj?.kind !== 'friend.accept' && obj?.kind !== 'friend.decline') return { ok: false, code: 'E_FRIEND_FORMAT', message: '不是好友回复消息' };
  const v = verifyHandshakeMessage(obj, obj.kind);
  if (!v.ok) return v;
  if (obj.to !== me.did) return { ok: false, code: 'E_NOT_FOR_ME', message: '好友回复不是发给自己的' };
  if (!FRIEND_REQUEST_ID_RE.test(obj.requestId || '')) return { ok: false, code: 'E_FRIEND_FORMAT', message: 'requestId 无效' };
  const out = store.get('friendOutgoing', obj.requestId);
  if (!out) return { ok: false, code: 'E_NO_PENDING_FRIEND', message: '没有对应的挂起好友请求' };
  if (out.to !== obj.from || out.inviteId !== obj.inviteId || out.request?.id !== obj.requestId) return { ok: false, code: 'E_FRIEND_MISMATCH', message: '好友回复与挂起请求不匹配' };
  const at = new Date().toISOString();
  if (obj.kind === 'friend.decline') {
    if (out.status === 'accepted') return { ok: false, code: 'E_ALREADY_FRIEND', message: '已经是好友，拒绝回执被忽略' };
    if (out.status === 'declined') return { ok: true, duplicate: true, status: 'declined', requestId: out.request.id, from: obj.from, name: obj.card.name };
    store.put('friendOutgoing', out.request.id, { ...out, status: 'declined', resolvedAt: at, responseId: obj.id });
    return { ok: true, requestId: out.request.id, status: 'declined', from: obj.from, name: obj.card.name };
  }
  if (out.status === 'accepted') return { ok: true, duplicate: true, status: 'accepted', requestId: out.request.id, friend: obj.from, name: obj.card.name };
  if (out.status === 'declined') return { ok: false, code: 'E_FRIEND_DECLINED', message: '这条邀请之前已被拒绝' };
  store.addPeer(obj.card);
  ensureFriendRelation(store, obj.from);
  store.put('friendOutgoing', out.request.id, { ...out, status: 'accepted', resolvedAt: at, responseId: obj.id });
  return { ok: true, requestId: out.request.id, status: 'accepted', friend: obj.from, name: obj.card.name, relation: 'friend', granted: [] };
}

export function listFriendRequests(store, { pendingOnly = false } = {}) {
  return store.list('friendRequests').filter((r) => !pendingOnly || r.status === 'pending').map((r) => ({
    requestId: r.request.id, from: r.from, name: r.name, status: r.status, inviteId: r.inviteId, receivedAt: r.receivedAt,
  }));
}

export function listFriendOutgoing(store) {
  return store.list('friendOutgoing').map((r) => ({ requestId: r.request.id, to: r.to, name: r.name, status: r.status, inviteId: r.inviteId, createdAt: r.createdAt || null }));
}

export { INVITE_PREFIX };
