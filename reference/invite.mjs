// 邀请链接：邀请对象由发起者 Ed25519 签名，紧凑编码进 URL fragment。
// 二维码/链接只携带公开信息（名字、DID、公钥、有效期、签名），绝不带私钥或好友关系。
import { randomBytes } from 'node:crypto';
import { b64u, unb64u, canonical, didFromPub, signDetached, verifyDetached, verifyCard } from './identity.mjs';

export const INVITE_PREFIX = 'ambinv1.';
export const INVITE_DEFAULT_TTL = 24 * 60 * 60;
export const INVITE_MAX_TTL = 7 * 24 * 60 * 60;
export const INVITE_MIN_TTL = 60;
const DID_RE = /^did:amb:[A-Za-z0-9_-]{22}$/;
const ID_RE = /^i-[A-Za-z0-9_-]{22}$/;
const PROTECTED = b64u(Buffer.from(JSON.stringify({ alg: 'EdDSA', b64: false }), 'utf8'));

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function isDid(v) { return typeof v === 'string' && DID_RE.test(v); }

/** 把已签名邀请对象压成可放进二维码的紧凑 token。 */
export function encodeInviteToken(invite) {
  if (!invite || invite.amb !== 1 || invite.type !== 'invite' || !ID_RE.test(invite.id || '')) throw fail('E_INVITE_FORMAT', '邀请对象格式无效');
  const card = invite.card;
  if (!card || !verifyCard(card)) throw fail('E_INVITE_SIG', '邀请里的 Agent Card 签名无效');
  if (!verifyDetached(invite, unb64u(card.publicKey))) throw fail('E_INVITE_SIG', '邀请签名无效');
  const idBytes = unb64u(invite.id.slice(2));
  const pub = unb64u(card.publicKey);
  const box = unb64u(card.boxKey || '');
  const name = Buffer.from(String(card.name), 'utf8');
  const createdAt = Buffer.from(String(card.createdAt), 'utf8');
  const cardSig = unb64u(card.signatures[0].signature);
  const invSig = unb64u(invite.sig);
  if (idBytes.length !== 16 || pub.length !== 32 || box.length !== 32 || cardSig.length !== 64 || invSig.length !== 64) throw fail('E_INVITE_FORMAT', '邀请字段长度无效');
  if (!name.length || name.length > 255 || !createdAt.length || createdAt.length > 255) throw fail('E_INVITE_FORMAT', '邀请里的名字或创建时间过长');
  if (!Number.isInteger(invite.iat) || !Number.isInteger(invite.exp) || invite.iat < 0 || invite.exp <= invite.iat || invite.exp > 0xffffffff) throw fail('E_INVITE_FORMAT', '邀请有效期无效');
  const b = Buffer.alloc(221 + name.length + createdAt.length);
  let o = 0;
  b.writeUInt8(1, o); o += 1;
  idBytes.copy(b, o); o += 16;
  b.writeUInt32BE(invite.iat, o); o += 4;
  b.writeUInt32BE(invite.exp, o); o += 4;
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

/** 紧凑 token → 与创建时完全一致的对象（含原 Agent Card 的 JWS）。 */
export function decodeInviteToken(token) {
  if (typeof token !== 'string' || !token.startsWith(INVITE_PREFIX)) throw fail('E_INVITE_FORMAT', '不是 ambinv1 邀请');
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
  if (s.startsWith(INVITE_PREFIX)) return s;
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
    };
    if (summary.expired) return { ok: false, code: 'E_INVITE_EXPIRED', message: '邀请已过期，请对方重新生成', ...summary };
    return { ok: true, invite, token, ...summary };
  } catch (e) {
    return { ok: false, code: e.code || 'E_INVITE_FORMAT', message: e.message };
  }
}

export function createInvite(store, { base, ttlSeconds = INVITE_DEFAULT_TTL, now = Date.now() } = {}) {
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < INVITE_MIN_TTL || ttlSeconds > INVITE_MAX_TTL) throw fail('E_INVITE_TTL', `邀请有效期必须在 ${INVITE_MIN_TTL}..${INVITE_MAX_TTL} 秒`);
  let root;
  try { root = new URL(String(base || '')); } catch { throw fail('E_INVITE_BASE', '缺少邀请落地页基地址（--base 或 AMB_INVITE_BASE/AMB_MAILBOX）'); }
  if (!['http:', 'https:'].includes(root.protocol)) throw fail('E_INVITE_BASE', '邀请基地址必须是 http(s)');
  const me = store.identity();
  const iat = Math.floor(now / 1000);
  const id = 'i-' + b64u(randomBytes(16));
  const invite = { amb: 1, type: 'invite', id, iat, exp: iat + ttlSeconds, card: me.card };
  invite.sig = signDetached(invite, me.privPkcs8);
  const token = encodeInviteToken(invite);
  const url = root.toString().replace(/\/+$/, '') + '/amb/invite#invite=' + token;
  const rec = { amb: 1, invite, status: 'open', createdAt: new Date(iat * 1000).toISOString(), base: root.origin };
  store.put('invites', id, rec);
  return { ok: true, id, name: me.card.name, did: me.did, url, token, iat, exp: invite.exp, expiresAt: new Date(invite.exp * 1000).toISOString() };
}

export function inviteStatus(store, id) {
  const rec = store.get('invites', id);
  if (!rec) return null;
  return { id, status: rec.status, expiresAt: new Date(rec.invite.exp * 1000).toISOString(), expired: Math.floor(Date.now() / 1000) >= rec.invite.exp, requestId: rec.requestId || null, requesterDid: rec.requesterDid || null };
}

export { fail as inviteFail };
