// 好友握手（应用层控制消息）：邀请 / 公开好友码 → friend.request → 本人 accept/decline → friend.accept/decline。
// 只有本人明确同意才 addPeer + 账本记 friend；不会自动授予 message.relay / calendar 等资源权限。
import { randomBytes } from 'node:crypto';
import { b64u, unb64u, signDetached, verifyDetached, verifyCard } from './identity.mjs';
import { fold } from './relation.mjs';
import { inspectInvite, encodeInviteToken, isDid, INVITE_PREFIX } from './invite.mjs';
import { decodeFriendCode } from './friend-code.mjs';

export const FRIEND_SCOPE = 'message.friend';
export const FRIEND_KINDS = ['friend.request', 'friend.accept', 'friend.decline'];
export const FRIEND_NOTE_MAX_CHARS = 200;
export const FRIEND_NOTE_MAX_BYTES = 600;
const nowSec = () => Math.floor(Date.now() / 1000);
const HANDSHAKE_ID_RE = /^([fad])-[A-Za-z0-9_-]{22}$/;
const FRIEND_REQUEST_ID_RE = /^f-[A-Za-z0-9_-]{22}$/;
const INVITE_ID_RE = /^i-[A-Za-z0-9_-]{22}$/;
const NOTE_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const PREFIX = { f: 'friend.request', a: 'friend.accept', d: 'friend.decline' };

export class FriendError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function fail(code, message) { throw new FriendError(code, message); }

/** 附言规范化：trim；空视为无附言（null）；限制 200 个 Unicode 码点 / UTF-8 600 字节，拒绝 C0/C1。 */
export function normalizeFriendNote(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('E_FRIEND_NOTE', '好友附言必须是字符串');
  const s = value.trim();
  if (!s) return null;
  if (NOTE_CONTROL_RE.test(s)) fail('E_FRIEND_NOTE', '好友附言不能包含控制字符');
  if (typeof s.isWellFormed === 'function' && !s.isWellFormed()) fail('E_FRIEND_NOTE', '好友附言包含无效 Unicode');
  if ([...s].length > FRIEND_NOTE_MAX_CHARS) fail('E_FRIEND_NOTE', `好友附言最多 ${FRIEND_NOTE_MAX_CHARS} 个 Unicode 码点`);
  if (Buffer.byteLength(s, 'utf8') > FRIEND_NOTE_MAX_BYTES) fail('E_FRIEND_NOTE', `好友附言 UTF-8 编码不能超过 ${FRIEND_NOTE_MAX_BYTES} 字节`);
  return s;
}

const hasInviteIdField = (obj) => Object.prototype.hasOwnProperty.call(obj, 'inviteId') && obj.inviteId !== undefined;

function viaOf(rec) {
  if (rec.via === 'card') return 'card';
  if (rec.via === 'invite') return 'invite';
  return rec.inviteId ? 'invite' : 'card';
}

function noteOf(rec) {
  return rec.note ?? rec.request?.note ?? null;
}

/** 校验签名控制消息；任何外层字段被改都会 E_FRIEND_SIG。签名通过后再校验 note 内容。 */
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
    if (obj.via !== undefined && obj.via !== 'card' && obj.via !== 'invite') return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息 via 无效' };
    if (obj.via === 'card') {
      if (hasInviteIdField(obj)) return { ok: false, code: 'E_FRIEND_FORMAT', message: '直连好友消息不能带 inviteId' };
    } else if (!INVITE_ID_RE.test(obj.inviteId || '')) {
      return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息缺少邀请 id' };
    }
    if (obj.kind !== 'friend.request' && !FRIEND_REQUEST_ID_RE.test(obj.requestId || '')) return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友回复缺少 requestId' };
    if (!verifyCard(obj.card) || obj.card.did !== obj.from) return { ok: false, code: 'E_FRIEND_SIG', message: '好友消息的 Agent Card 签名无效' };
    if (!verifyDetached(obj, unb64u(obj.card.publicKey))) return { ok: false, code: 'E_FRIEND_SIG', message: '好友消息签名无效' };
    if (obj.note !== undefined) {
      if (typeof obj.note !== 'string') return { ok: false, code: 'E_FRIEND_NOTE', message: '好友附言必须是字符串' };
      try { normalizeFriendNote(obj.note); } catch (e) {
        return { ok: false, code: e.code || 'E_FRIEND_NOTE', message: e.message };
      }
    }
    return { ok: true, kind: obj.kind, card: obj.card };
  } catch (e) {
    return { ok: false, code: 'E_FRIEND_FORMAT', message: '好友消息解析失败：' + e.message };
  }
}

function outgoingId(kind) {
  return (kind === 'friend.request' ? 'f-' : kind === 'friend.accept' ? 'a-' : 'd-') + b64u(randomBytes(16));
}

function makeMessage(me, kind, fields) {
  const clean = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  const id = clean.id || outgoingId(kind);
  const obj = { amb: 1, kind, id, ...clean, scope: FRIEND_SCOPE, order: clean.order || id, iat: nowSec(), card: me.card };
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

/** 接受邀请：生成并排队 friend.request。只排队，网络投递由 mailbox.sync / acceptInviteOnline 做。 */
export function acceptInvite(store, input, { note } = {}) {
  const insp = inspectInvite(input);
  if (!insp.ok) fail(insp.code, insp.message);
  const normNote = normalizeFriendNote(note);
  const me = store.identity();
  if (insp.invite.card.did === me.did) fail('E_SELF_INVITE', '这是你自己的邀请，不能加自己为好友');
  const rel = fold(store.ledger()).get(insp.did);
  if (rel && rel.type !== 'stranger') {
    const out = { ok: true, alreadyContact: true, did: insp.did, name: insp.name, relation: rel.type, via: 'invite', inviteId: insp.id, note: null };
    if (insp.reason !== undefined) out.reason = insp.reason;
    return out;
  }
  const existing = store.list('friendOutgoing').find((o) => o.inviteId === insp.id && o.to === insp.did);
  if (existing) {
    const out = {
      ok: true, alreadySent: true, status: existing.status, requestId: existing.request.id, to: insp.did, name: insp.name,
      via: viaOf(existing), inviteId: existing.inviteId ?? insp.id, note: noteOf(existing),
    };
    const reason = existing.reason ?? insp.reason;
    if (reason !== undefined) out.reason = reason;
    return out;
  }
  const id = outgoingId('friend.request');
  const fields = { id, inviteId: insp.id, from: me.did, to: insp.did };
  if (normNote !== null) fields.note = normNote;
  const msg = makeMessage(me, 'friend.request', fields);
  const rec = {
    amb: 1, kind: 'friend.request', inviteId: insp.id, via: 'invite', to: insp.did, name: insp.name, toCard: insp.invite.card,
    note: normNote ?? null, request: msg, status: 'pending', createdAt: new Date().toISOString(),
  };
  if (insp.reason !== undefined) rec.reason = insp.reason;
  store.put('friendOutgoing', id, rec);
  queueOutbox(store, msg, insp.did, insp.invite.card);
  const out = { ok: true, requestId: id, status: 'pending', via: 'invite', inviteId: insp.id, to: insp.did, name: insp.name, note: normNote ?? null };
  if (insp.reason !== undefined) out.reason = insp.reason;
  return out;
}

/** 凭公开好友码（或已解码的 Agent Card）直接发 friend.request；不依赖邀请。只排队，不自动建立关系。 */
export function sendFriendRequest(store, friendCode, { note } = {}) {
  let card;
  if (typeof friendCode === 'string') card = decodeFriendCode(friendCode);
  else if (friendCode && typeof friendCode === 'object' && !Array.isArray(friendCode)) {
    let ok = false;
    try { ok = verifyCard(friendCode); } catch { ok = false; }
    if (!ok) fail('E_FRIEND_CODE_SIG', '好友 Agent Card 签名无效');
    card = friendCode;
  } else fail('E_FRIEND_CODE_FORMAT', '好友码或 Agent Card 格式无效');

  const me = store.identity();
  if (card.did === me.did) fail('E_SELF_FRIEND', '这是你自己的好友码，不能加自己为好友');
  const normNote = normalizeFriendNote(note);
  const rel = fold(store.ledger()).get(card.did);
  if (rel && rel.type !== 'stranger') {
    return {
      ok: true, alreadyContact: true, alreadyFriend: rel.type === 'friend', did: card.did, to: card.did, name: card.name,
      relation: rel.type, via: 'card', inviteId: null, note: normNote ?? null,
    };
  }
  const existing = store.list('friendOutgoing').find((o) => o.to === card.did && o.status === 'pending');
  if (existing) {
    return {
      ok: true, alreadySent: true, status: existing.status, requestId: existing.request.id, to: existing.to, name: existing.name,
      via: viaOf(existing), inviteId: existing.inviteId ?? null, note: noteOf(existing),
    };
  }
  const id = outgoingId('friend.request');
  const fields = { id, from: me.did, to: card.did, via: 'card' };
  if (normNote !== null) fields.note = normNote;
  const msg = makeMessage(me, 'friend.request', fields);
  const rec = {
    amb: 1, kind: 'friend.request', inviteId: null, via: 'card', to: card.did, name: card.name, toCard: card,
    note: normNote ?? null, request: msg, status: 'pending', createdAt: new Date().toISOString(),
  };
  store.put('friendOutgoing', id, rec);
  queueOutbox(store, msg, card.did, card);
  return {
    ok: true, requestId: id, status: 'pending', to: card.did, name: card.name, via: 'card', inviteId: null, note: normNote ?? null,
  };
}

/** 收到 friend.request：验签、匹配本地邀请或识别直连好友码、幂等落库；不自动加联系人。 */
export function handleFriendRequest(store, obj, me) {
  const v = verifyHandshakeMessage(obj, 'friend.request');
  if (!v.ok) return v;
  if (obj.to !== me.did) return { ok: false, code: 'E_NOT_FOR_ME', message: '好友请求不是发给自己的' };
  const messageNote = normalizeFriendNote(obj.note) ?? null;

  if (obj.via === 'card') {
    const already = store.get('friendRequests', obj.id);
    if (already) {
      return {
        ok: true, duplicate: true, status: already.status, requestId: obj.id, from: obj.from, name: obj.card.name,
        inviteId: null, via: 'card', note: noteOf(already) ?? messageNote, inviteReason: null,
      };
    }
    const rel = fold(store.ledger()).get(obj.from);
    if (rel && rel.type !== 'stranger') {
      return {
        ok: true, alreadyContact: true, alreadyFriend: rel.type === 'friend', relation: rel.type, requestId: obj.id,
        from: obj.from, name: obj.card.name, inviteId: null, via: 'card', note: messageNote, inviteReason: null,
      };
    }
    const at = new Date().toISOString();
    store.put('friendRequests', obj.id, {
      amb: 1, request: obj, status: 'pending', receivedAt: at, inviteId: null, via: 'card', note: messageNote, inviteReason: null, from: obj.from, name: obj.card.name,
    });
    return { ok: true, requestId: obj.id, status: 'pending', from: obj.from, name: obj.card.name, inviteId: null, via: 'card', note: messageNote, inviteReason: null };
  }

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
    return {
      ok: true, duplicate: true, status: already.status, requestId: obj.id, from: obj.from, name: obj.card.name,
      inviteId: obj.inviteId, via: 'invite', note: noteOf(already) ?? messageNote, inviteReason: already.inviteReason ?? rec.invite.reason ?? null,
    };
  }
  if (rec.status === 'requested') {
    if (rec.requestId === obj.id && rec.requesterDid === obj.from) {
      return {
        ok: true, duplicate: true, status: 'pending', requestId: obj.id, from: obj.from, name: obj.card.name,
        inviteId: obj.inviteId, via: 'invite', note: messageNote, inviteReason: rec.invite.reason ?? null,
      };
    }
    return { ok: false, code: 'E_INVITE_USED', message: '这个邀请已被使用' };
  }
  if (rec.status !== 'open') return { ok: false, code: 'E_INVITE_USED', message: `邀请状态为 ${rec.status}，不能再次使用` };
  if (reinsp.code === 'E_INVITE_EXPIRED') return { ok: false, code: 'E_INVITE_EXPIRED', message: '邀请已过期' };
  const at = new Date().toISOString();
  store.put('friendRequests', obj.id, {
    amb: 1, request: obj, status: 'pending', receivedAt: at, inviteId: obj.inviteId, via: 'invite', note: messageNote,
    inviteReason: rec.invite.reason ?? null, from: obj.from, name: obj.card.name,
  });
  store.put('invites', rec.invite.id, { ...rec, status: 'requested', requestId: obj.id, requesterDid: obj.from, requestedAt: at });
  return {
    ok: true, requestId: obj.id, status: 'pending', from: obj.from, name: obj.card.name, inviteId: obj.inviteId, via: 'invite', note: messageNote,
    inviteReason: rec.invite.reason ?? null,
  };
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
  const isCard = req.via === 'card';
  const via = isCard ? 'card' : 'invite';
  const note = noteOf(rec);
  if (rec.status === 'accepted') {
    return {
      ok: true, alreadyResolved: true, status: 'accepted', requestId, responseId: rec.responseId, to: req.from, name: req.card.name,
      via, inviteId: isCard ? null : req.inviteId, note, inviteReason: rec.inviteReason ?? null,
    };
  }
  if (rec.status === 'declined') {
    if (!accept) {
      return {
        ok: true, alreadyResolved: true, status: 'declined', requestId, responseId: rec.responseId, to: req.from, name: req.card.name,
        via, inviteId: isCard ? null : req.inviteId, note, inviteReason: rec.inviteReason ?? null,
      };
    }
    fail('E_FRIEND_DECLINED', '这条好友请求已经拒绝；请让对方重新发起好友请求');
  }
  if (rec.status !== 'pending') fail('E_FRIEND_BAD', `未知好友请求状态 ${rec.status}`);
  const kind = accept ? 'friend.accept' : 'friend.decline';
  const id = outgoingId(kind);
  const fields = { id };
  if (isCard) fields.via = 'card'; else fields.inviteId = req.inviteId;
  fields.requestId = requestId;
  fields.from = me.did;
  fields.to = req.from;
  const msg = makeMessage(me, kind, fields);
  const at = new Date().toISOString();
  if (accept) {
    store.addPeer(req.card);
    ensureFriendRelation(store, req.from);
  }
  store.put('friendRequests', requestId, { ...rec, status: accept ? 'accepted' : 'declined', resolvedAt: at, responseId: id });
  if (!isCard) {
    const inv = store.get('invites', req.inviteId);
    if (inv && inv.requestId === requestId) store.put('invites', req.inviteId, { ...inv, status: accept ? 'accepted' : 'declined', resolvedAt: at });
  }
  queueOutbox(store, msg, req.from, req.card);
  return {
    ok: true, responseId: id, kind, accepted: !!accept, status: accept ? 'accepted' : 'declined', requestId, to: req.from, name: req.card.name,
    via, inviteId: isCard ? null : req.inviteId, note, inviteReason: rec.inviteReason ?? null,
  };
}

/** 收到 friend.accept / friend.decline：匹配自己挂起的 outgoing；accept 才把对方加入联系人。 */
export function handleFriendDecision(store, obj, me) {
  if (obj?.kind !== 'friend.accept' && obj?.kind !== 'friend.decline') return { ok: false, code: 'E_FRIEND_FORMAT', message: '不是好友回复消息' };
  const v = verifyHandshakeMessage(obj, obj.kind);
  if (!v.ok) return v;
  if (obj.to !== me.did) return { ok: false, code: 'E_NOT_FOR_ME', message: '好友回复不是发给自己的' };
  if (!FRIEND_REQUEST_ID_RE.test(obj.requestId || '')) return { ok: false, code: 'E_FRIEND_FORMAT', message: 'requestId 无效' };
  const out = store.get('friendOutgoing', obj.requestId);
  if (!out) return { ok: false, code: 'E_NO_PENDING_FRIEND', message: '没有对应的挂起好友请求' };

  const replyVia = obj.via === 'card' ? 'card' : 'invite';
  const outVia = out.via === undefined || out.via === 'invite' ? 'invite' : out.via === 'card' ? 'card' : 'invalid';
  let matches = outVia !== 'invalid' && outVia === replyVia && out.to === obj.from && out.request?.id === obj.requestId;
  if (matches && replyVia === 'card') {
    matches = out.via === 'card' && obj.via === 'card' && !hasInviteIdField(obj) && out.inviteId == null;
  } else if (matches) {
    matches = out.inviteId === obj.inviteId;
  }
  if (!matches) return { ok: false, code: 'E_FRIEND_MISMATCH', message: '好友回复与挂起请求不匹配' };

  const at = new Date().toISOString();
  if (obj.kind === 'friend.decline') {
    if (out.status === 'accepted') return { ok: false, code: 'E_ALREADY_FRIEND', message: '已经是好友，拒绝回执被忽略' };
    if (out.status === 'declined') return { ok: true, duplicate: true, status: 'declined', requestId: out.request.id, from: obj.from, name: obj.card.name };
    store.put('friendOutgoing', out.request.id, { ...out, status: 'declined', resolvedAt: at, responseId: obj.id });
    return { ok: true, requestId: out.request.id, status: 'declined', from: obj.from, name: obj.card.name };
  }
  if (out.status === 'accepted') return { ok: true, duplicate: true, status: 'accepted', requestId: out.request.id, friend: obj.from, name: obj.card.name };
  if (out.status === 'declined') return { ok: false, code: 'E_FRIEND_DECLINED', message: '这条好友请求之前已被拒绝' };
  store.addPeer(obj.card);
  ensureFriendRelation(store, obj.from);
  store.put('friendOutgoing', out.request.id, { ...out, status: 'accepted', resolvedAt: at, responseId: obj.id });
  return { ok: true, requestId: out.request.id, status: 'accepted', friend: obj.from, name: obj.card.name, relation: 'friend', granted: [] };
}

export function listFriendRequests(store, { pendingOnly = false } = {}) {
  return store.list('friendRequests').filter((r) => !pendingOnly || r.status === 'pending').map((r) => ({
    requestId: r.request.id, from: r.from, name: r.name, status: r.status, inviteId: r.inviteId ?? null, via: viaOf(r),
    note: noteOf(r), inviteReason: r.inviteReason ?? null, receivedAt: r.receivedAt,
  }));
}

export function listFriendOutgoing(store) {
  return store.list('friendOutgoing').map((r) => ({
    requestId: r.request.id, to: r.to, name: r.name, status: r.status, inviteId: r.inviteId ?? null, via: viaOf(r),
    note: noteOf(r), inviteReason: r.reason ?? null, createdAt: r.createdAt || null,
  }));
}

export { INVITE_PREFIX };
