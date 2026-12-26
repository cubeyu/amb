// 邀请链接：邀请对象由发起者 Ed25519 签名，紧凑编码进 URL fragment。
// 二维码/链接只携带公开信息（名字、DID、公钥、有效期、签名），绝不带私钥或好友关系。
import { randomBytes } from 'node:crypto';
import { b64u, unb64u, canonical, didFromPub, signDetached, verifyDetached, verifyCard } from './identity.mjs';

export const INVITE_PREFIX = 'ambinv1.';
export const INVITE_PREFIX_V2 = 'ambinv2.';
export const INVITE_DEFAULT_TTL = 24 * 60 * 60;
export const INVITE_MAX_TTL = 7 * 24 * 60 * 60;
export const INVITE_MIN_TTL = 60;
export const INVITE_REASON_MAX_CHARS = 200;
export const INVITE_REASON_MAX_BYTES = 600;
const DID_RE = /^did:amb:[A-Za-z0-9_-]{22}$/;
const ID_RE = /^i-[A-Za-z0-9_-]{22}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
const PROTECTED = b64u(Buffer.from(JSON.stringify({ alg: 'EdDSA', b64: false }), 'utf8'));

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function isDid(v) { return typeof v === 'string' && DID_RE.test(v); }

/** 规范化邀请理由：trim；空值返回 null；仅允许单个字符串，拒绝控制字符，最多 200 码点 / 600 UTF-8 字节。 */
export function normalizeInviteReason(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw fail('E_INVITE_REASON', '邀请理由必须是字符串');
  const s = value.trim();
  if (s === '') return null;
  if (CONTROL_RE.test(s)) throw fail('E_INVITE_REASON', '邀请理由不能包含控制字符');
  if ([...s].length > INVITE_REASON_MAX_CHARS) throw fail('E_INVITE_REASON', `邀请理由最多 ${INVITE_REASON_MAX_CHARS} 个字符`);
  if (Buffer.byteLength(s, 'utf8') > INVITE_REASON_MAX_BYTES) throw fail('E_INVITE_REASON', `邀请理由 UTF-8 编码最多 ${INVITE_REASON_MAX_BYTES} 字节`);
  return s;
}

function encodeInviteV2(invite, reason) {
  const card = invite.card;
  if (!card || !verifyCard(card)) throw fail('E_INVITE_SIG', '邀请里的 Agent Card 签名无效');
  if (!verifyDetached(invite, unb64u(card.publicKey))) throw fail('E_INVITE_SIG', '邀请签名无效');
  const idBytes = unb64u(invite.id.slice(2));
  const pub = unb64u(card.publicKey);
  const box = unb64u(card.boxKey || '');
  const name = Buffer.from(String(card.name), 'utf8');
  const createdAt = Buffer.from(String(card.createdAt), 'utf8');
  const reasonBytes = Buffer.from(reason, 'utf8');
  const cardSig = unb64u(card.signatures[0].signature);
  const invSig = unb64u(invite.sig);
  if (idBytes.length !== 16 || pub.length !== 32 || box.length !== 32 || cardSig.length !== 64 || invSig.length !== 64) throw fail('E_INVITE_FORMAT', '邀请字段长度无效');
  if (!name.length || name.length > 255 || !createdAt.length || createdAt.length > 255) throw fail('E_INVITE_FORMAT', '邀请里的名字或创建时间过长');
  if (!reasonBytes.length || reasonBytes.length > INVITE_REASON_MAX_BYTES) throw fail('E_INVITE_REASON', '邀请理由长度无效');
  if (!Number.isInteger(invite.iat) || !Number.isInteger(invite.exp) || invite.iat < 0 || invite.exp <= invite.iat || invite.exp > 0xffffffff) throw fail('E_INVITE_FORMAT', '邀请有效期无效');
  const b = Buffer.alloc(223 + name.length + createdAt.length + reasonBytes.length);
  let o = 0;
  b.writeUInt8(2, o); o += 1;
  idBytes.copy(b, o); o += 16;
  b.writeUInt32BE(invite.iat, o); o += 4;
  b.writeUInt32BE(invite.exp, o); o += 4;
  pub.copy(b, o); o += 32;
  box.copy(b, o); o += 32;
  b.writeUInt16BE(name.length, o); o += 2;
  name.copy(b, o); o += name.length;
  b.writeUInt16BE(createdAt.length, o); o += 2;
  createdAt.copy(b, o); o += createdAt.length;
  b.writeUInt16BE(reasonBytes.length, o); o += 2;
  reasonBytes.copy(b, o); o += reasonBytes.length;
  cardSig.copy(b, o); o += 64;
  invSig.copy(b, o); o += 64;
  const token = INVITE_PREFIX_V2 + b64u(b);
  const decoded = decodeInviteToken(token);
  if (canonical(decoded) !== canonical(invite)) throw fail('E_INVITE_FORMAT', '邀请对象与编码结果不一致');
  return token;
}

/** 把已签名邀请对象压成可放进二维码的紧凑 token。 */
export function encodeInviteToken(invite) {
  if (!invite || invite.amb !== 1 || invite.type !== 'invite' || !ID_RE.test(invite.id || '')) throw fail('E_INVITE_FORMAT', '邀请对象格式无效');
  const normReason = normalizeInviteReason(invite.reason);
  if (normReason !== null) {
    if (invite.reason !== normReason) throw fail('E_INVITE_REASON', '邀请理由不是规范化后的字符串');
    return encodeInviteV2(invite, normReason);
  }
  // 理由为空/未提供：v1 结构不携带 reason 字段；带空值字段的副本先去掉再验签，避免签出无法还原的对象。
  let v1Invite = invite;
  if (Object.prototype.hasOwnProperty.call(invite, 'reason')) {
    v1Invite = { ...invite };
    delete v1Invite.reason;
  }
  const card = v1Invite.card;
  if (!card || !verifyCard(card)) throw fail('E_INVITE_SIG', '邀请里的 Agent Card 签名无效');
  if (!verifyDetached(v1Invite, unb64u(card.publicKey))) throw fail('E_INVITE_SIG', '邀请签名无效');
  const idBytes = unb64u(v1Invite.id.slice(2));
  const pub = unb64u(card.publicKey);
  const box = unb64u(card.boxKey || '');
  const name = Buffer.from(String(card.name), 'utf8');
  const createdAt = Buffer.from(String(card.createdAt), 'utf8');
  const cardSig = unb64u(card.signatures[0].signature);
  const invSig = unb64u(v1Invite.sig);
  if (idBytes.length !== 16 || pub.length !== 32 || box.length !== 32 || cardSig.length !== 64 || invSig.length !== 64) throw fail('E_INVITE_FORMAT', '邀请字段长度无效');
  if (!name.length || name.length > 255 || !createdAt.length || createdAt.length > 255) throw fail('E_INVITE_FORMAT', '邀请里的名字或创建时间过长');
  if (!Number.isInteger(v1Invite.iat) || !Number.isInteger(v1Invite.exp) || v1Invite.iat < 0 || v1Invite.exp <= v1Invite.iat || v1Invite.exp > 0xffffffff) throw fail('E_INVITE_FORMAT', '邀请有效期无效');
  const b = Buffer.alloc(221 + name.length + createdAt.length);
  let o = 0;
  b.writeUInt8(1, o); o += 1;
  idBytes.copy(b, o); o += 16;
  b.writeUInt32BE(v1Invite.iat, o); o += 4;
  b.writeUInt32BE(v1Invite.exp, o); o += 4;
  pub.copy(b, o); o += 32;
  box.copy(b, o); o += 32;
  b.writeUInt16BE(name.length, o); o += 2;
  name.copy(b, o); o += name.length;
  b.writeUInt16BE(createdAt.length, o); o += 2;
  createdAt.copy(b, o); o += createdAt.length;
  cardSig.copy(b, o); o += 64;
  invSig.copy(b, o); o += 64;
  return INVITE_PREFIX + b64u(b);
}

function decodeInviteV2(token) {
  const raw = token.slice(INVITE_PREFIX_V2.length);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw fail('E_INVITE_FORMAT', '邀请编码无效');
  let b;
  try { b = unb64u(raw); } catch { throw fail('E_INVITE_FORMAT', '邀请编码无效'); }
  if (b64u(b) !== raw) throw fail('E_INVITE_FORMAT', '邀请编码不是规范 base64url');
  if (b.length < 1 || b[0] !== 2) throw fail('E_INVITE_FORMAT', '不支持的邀请版本');
  if (b.length < 226) throw fail('E_INVITE_FORMAT', '邀请被截断');
  let o = 1;
  const idBytes = b.subarray(o, o + 16); o += 16;
  const iat = b.readUInt32BE(o); o += 4;
  const exp = b.readUInt32BE(o); o += 4;
  const pub = b.subarray(o, o + 32); o += 32;
  const box = b.subarray(o, o + 32); o += 32;
  const nlen = b.readUInt16BE(o); o += 2;
  if (nlen < 1 || nlen > 255) throw fail('E_INVITE_FORMAT', '邀请里的名字长度无效');
  if (o + nlen + 2 > b.length) throw fail('E_INVITE_FORMAT', '邀请被截断');
  const nameBytes = b.subarray(o, o + nlen);
  const name = nameBytes.toString('utf8');
  if (!Buffer.from(name, 'utf8').equals(nameBytes)) throw fail('E_INVITE_FORMAT', '邀请里的名字不是合法 UTF-8');
  o += nlen;
  const clen = b.readUInt16BE(o); o += 2;
  if (clen < 1 || clen > 255) throw fail('E_INVITE_FORMAT', '邀请里的创建时间长度无效');
  if (o + clen + 2 > b.length) throw fail('E_INVITE_FORMAT', '邀请被截断');
  const createdAtBytes = b.subarray(o, o + clen);
  const createdAt = createdAtBytes.toString('utf8');
  if (!Buffer.from(createdAt, 'utf8').equals(createdAtBytes)) throw fail('E_INVITE_FORMAT', '邀请里的创建时间不是合法 UTF-8');
  o += clen;
  const rlen = b.readUInt16BE(o); o += 2;
  if (rlen < 1 || rlen > INVITE_REASON_MAX_BYTES) throw fail('E_INVITE_FORMAT', '邀请理由长度无效');
  if (o + rlen + 128 > b.length) throw fail('E_INVITE_FORMAT', '邀请被截断');
  if (o + rlen + 128 !== b.length) throw fail('E_INVITE_FORMAT', '邀请长度不符');
  const reasonBytes = b.subarray(o, o + rlen); o += rlen;
  const reason = reasonBytes.toString('utf8');
  if (!Buffer.from(reason, 'utf8').equals(reasonBytes)) throw fail('E_INVITE_FORMAT', '邀请理由不是合法 UTF-8');
  let normalized;
  try { normalized = normalizeInviteReason(reason); } catch { throw fail('E_INVITE_FORMAT', '邀请理由格式无效'); }
  if (normalized === null || normalized !== reason) throw fail('E_INVITE_FORMAT', '邀请理由格式无效');
  const cardSig = b.subarray(o, o + 64); o += 64;
  const invSig = b.subarray(o, o + 64); o += 64;
  if (o !== b.length) throw fail('E_INVITE_FORMAT', '邀请长度不符');
  const id = 'i-' + b64u(idBytes);
  const cardBase = { amb: 1, did: didFromPub(pub), name, publicKey: b64u(pub), boxKey: b64u(box), createdAt };
  const card = { ...cardBase, signatures: [{ protected: PROTECTED, payload: b64u(Buffer.from(canonical(cardBase), 'utf8')), signature: b64u(cardSig) }] };
  const invite = { amb: 1, type: 'invite', id, iat, exp, reason, card };
  invite.sig = b64u(invSig);
  if (!verifyCard(card)) throw fail('E_INVITE_SIG', '邀请里的 Agent Card 签名无效');
  if (!verifyDetached(invite, pub)) throw fail('E_INVITE_SIG', '邀请签名无效');
  return invite;
}

/** 紧凑 token → 与创建时完全一致的对象（含原 Agent Card 的 JWS）。 */
export function decodeInviteToken(token) {
  if (typeof token !== 'string') throw fail('E_INVITE_FORMAT', '不是 ambinv1/ambinv2 邀请');
  if (token.startsWith(INVITE_PREFIX_V2)) return decodeInviteV2(token);
  if (!token.startsWith(INVITE_PREFIX)) {
    if (/^ambinv\d+\./.test(token)) throw fail('E_INVITE_FORMAT', '不支持的邀请版本');
    throw fail('E_INVITE_FORMAT', '不是 ambinv1 邀请');
  }
  const raw = token.slice(INVITE_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw fail('E_INVITE_FORMAT', '邀请编码无效');
  let b;
  try { b = unb64u(raw); } catch { throw fail('E_INVITE_FORMAT', '邀请编码无效'); }
  if (b64u(b) !== raw) throw fail('E_INVITE_FORMAT', '邀请编码不是规范 base64url');
  if (b.length < 223 || b[0] !== 1) throw fail('E_INVITE_FORMAT', '不支持的邀请版本');
  let o = 1;
  const idBytes = b.subarray(o, o + 16); o += 16;
  const iat = b.readUInt32BE(o); o += 4;
  const exp = b.readUInt32BE(o); o += 4;
  const pub = b.subarray(o, o + 32); o += 32;
  const box = b.subarray(o, o + 32); o += 32;
  const nlen = b.readUInt16BE(o); o += 2;
  if (o + nlen + 2 > b.length) throw fail('E_INVITE_FORMAT', '邀请被截断');
  const name = b.subarray(o, o + nlen).toString('utf8'); o += nlen;
  const clen = b.readUInt16BE(o); o += 2;
  if (o + clen + 128 !== b.length) throw fail('E_INVITE_FORMAT', '邀请长度不符');
  const createdAt = b.subarray(o, o + clen).toString('utf8'); o += clen;
  const cardSig = b.subarray(o, o + 64); o += 64;
  const invSig = b.subarray(o, o + 64); o += 64;
  const id = 'i-' + b64u(idBytes);
  const cardBase = { amb: 1, did: didFromPub(pub), name, publicKey: b64u(pub), boxKey: b64u(box), createdAt };
  const card = { ...cardBase, signatures: [{ protected: PROTECTED, payload: b64u(Buffer.from(canonical(cardBase), 'utf8')), signature: b64u(cardSig) }] };
  const invite = { amb: 1, type: 'invite', id, iat, exp, card };
  invite.sig = b64u(invSig);
  return invite;
}

/** 从完整链接（#invite= 或 ?invite=）或裸 token 中取出 token。 */
export function extractInviteToken(input) {
  const s = String(input || '').trim();
  if (s.startsWith(INVITE_PREFIX) || s.startsWith(INVITE_PREFIX_V2) || /^ambinv\d+\./.test(s)) return s;
  let m = s.match(/[#?&]invite=([^&#\s]+)/);
  if (!m && s.startsWith('invite=')) m = [null, s.slice(7)];
  if (!m) throw fail('E_INVITE_FORMAT', '链接里没有 invite= 邀请参数');
  let v = m[1];
  try { v = decodeURIComponent(v); } catch { throw fail('E_INVITE_FORMAT', '邀请参数编码无效'); }
  return v;
}

/** 验签 + 有效期；返回结构化结果，不抛异常，方便 CLI/MCP 原样回报。 */
export function inspectInvite(input, { now = Math.floor(Date.now() / 1000) } = {}) {
  try {
    const token = extractInviteToken(input);
    const invite = decodeInviteToken(token);
    const pub = unb64u(invite.card.publicKey);
    if (!verifyCard(invite.card)) return { ok: false, code: 'E_INVITE_SIG', message: '邀请里的 Agent Card 签名无效' };
    if (!verifyDetached(invite, pub)) return { ok: false, code: 'E_INVITE_SIG', message: '邀请签名无效' };
    if (invite.exp - invite.iat > INVITE_MAX_TTL || invite.exp <= invite.iat) return { ok: false, code: 'E_INVITE_FORMAT', message: '邀请有效期超出上限' };
    const summary = {
      id: invite.id, name: invite.card.name, did: invite.card.did, iat: invite.iat, exp: invite.exp,
      expiresAt: new Date(invite.exp * 1000).toISOString(), expired: now >= invite.exp,
      reason: invite.reason === undefined ? null : invite.reason,
    };
    if (summary.expired) return { ok: false, code: 'E_INVITE_EXPIRED', message: '邀请已过期，请对方重新生成', ...summary };
    return { ok: true, invite, token, ...summary };
  } catch (e) {
    return { ok: false, code: e.code || 'E_INVITE_FORMAT', message: e.message };
  }
}

export function createInvite(store, { base, ttlSeconds = INVITE_DEFAULT_TTL, now = Date.now(), reason } = {}) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < INVITE_MIN_TTL || ttlSeconds > INVITE_MAX_TTL) throw fail('E_INVITE_TTL', `邀请有效期必须在 ${INVITE_MIN_TTL}..${INVITE_MAX_TTL} 秒`);
  let root;
  try { root = new URL(String(base || '')); } catch { throw fail('E_INVITE_BASE', '缺少邀请落地页基地址（--base 或 AMB_INVITE_BASE/AMB_MAILBOX）'); }
  if (!['http:', 'https:'].includes(root.protocol)) throw fail('E_INVITE_BASE', '邀请基地址必须是 http(s)');
  const normReason = normalizeInviteReason(reason);
  const me = store.identity();
  const iat = Math.floor(now / 1000);
  const id = 'i-' + b64u(randomBytes(16));
  const invite = { amb: 1, type: 'invite', id, iat, exp: iat + ttlSeconds, card: me.card };
  if (normReason !== null) invite.reason = normReason;
  invite.sig = signDetached(invite, me.privPkcs8);
  const token = encodeInviteToken(invite);
  const url = root.toString().replace(/\/+$/, '') + '/amb/invite#invite=' + token;
  const rec = { amb: 1, invite, status: 'open', createdAt: new Date(iat * 1000).toISOString(), base: root.origin };
  store.put('invites', id, rec);
  return { ok: true, id, name: me.card.name, did: me.did, url, token, iat, exp: invite.exp, expiresAt: new Date(invite.exp * 1000).toISOString(), reason: normReason };
}

export function inviteStatus(store, id) {
  const rec = store.get('invites', id);
  if (!rec) return null;
  return { id, status: rec.status, expiresAt: new Date(rec.invite.exp * 1000).toISOString(), expired: Math.floor(Date.now() / 1000) >= rec.invite.exp, requestId: rec.requestId || null, requesterDid: rec.requesterDid || null };
}

export { fail as inviteFail };
