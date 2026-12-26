import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { b64u, unb64u, canonical, verifyCard, verifyDetached, signDetached } from './identity.mjs';
import {
  INVITE_PREFIX, INVITE_PREFIX_V2, INVITE_REASON_MAX_CHARS, INVITE_REASON_MAX_BYTES,
  normalizeInviteReason, createInvite, encodeInviteToken, decodeInviteToken,
  extractInviteToken, inspectInvite, inviteStatus,
} from './invite.mjs';
import { acceptInvite, handleFriendRequest } from './friends.mjs';

// 这是本次改动之前用旧版 invite.mjs 现场生成并落盘的 v1 令牌（身份为一次性随机密钥，已过期）。
const LEGACY_V1_TOKEN = 'ambinv1.Aa0_FbvubRgN-SAiAEbNORJlU_EAZVP_EDfjQrb46R0uc8LfSgn9bBGhEBQFk8xZaAfHYpRRfrtDzjY7lu93qAeminrk70jofaCj3ZmvrSsFM3dXa7eojGAAD-aXp-S7pOeJjOWbnuW9kgAYMjAyNi0xMi0yNlQwODoxODoyOC42Mzda93NkmjvczTMdksTeLgrEpHGngOaetV12H1pdlXrti76KMZ1zt2JD1mNomT2mobA1hKXq6cxeZxBLtAfoYjmaBlnYWgbWpZcSuXl81xmKIpgeZO8et8CEwy328YQcWcod7rcElnk4d06U0JIor3OFycqd8m02osUDqOYbYyqzLgk';
const LEGACY_V1 = {
  id: 'i-rT8Vu-5tGA35ICIARs05Eg',
  did: 'did:amb:1Q0vj8jQ_-Yfzu0yOzvSnx',
  iat: 1700000000,
  exp: 1700003600,
  name: '旧令牌回归',
};

function stores(t) {
  const root = mkdtempSync(join(tmpdir(), 'amb-invite-v2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = Store.open(join(root, 'A')), b = Store.open(join(root, 'B'));
  a.identity('小布');
  b.identity('豆包');
  return { a, b };
}

function expectCode(fn, code, messageRe) {
  let thrown;
  try { fn(); } catch (e) { thrown = e; }
  assert.ok(thrown, `应当抛出 ${code}`);
  assert.equal(thrown.code, code, thrown.message);
  assert.match(thrown.message, /[\u4e00-\u9fff]/, '错误消息应为中文');
  if (messageRe) assert.match(thrown.message, messageRe);
  return thrown;
}

/** 按 v2 布局切出 reason 在二进制里的偏移，供篡改测试使用。 */
function v2Parts(token) {
  const b = Buffer.from(token.slice(INVITE_PREFIX_V2.length), 'base64url');
  let o = 1 + 16 + 4 + 4 + 32 + 32; // ver + id + iat + exp + pub + box
  const nlen = b.readUInt16BE(o); o += 2 + nlen;
  const clen = b.readUInt16BE(o); o += 2 + clen;
  const reasonLenOffset = o;
  const rlen = b.readUInt16BE(o); o += 2;
  return { b, reasonLenOffset, reasonOffset: o, rlen };
}

test('normalizeInviteReason：trim、空值、类型、控制字符与 200 码点 / 600 字节边界', () => {
  assert.equal(INVITE_REASON_MAX_CHARS, 200);
  assert.equal(INVITE_REASON_MAX_BYTES, 600);
  assert.equal(normalizeInviteReason(undefined), null);
  assert.equal(normalizeInviteReason(null), null);
  assert.equal(normalizeInviteReason(''), null);
  assert.equal(normalizeInviteReason(' \t\n '), null);
  assert.equal(normalizeInviteReason('  一起核对 行程🚀  '), '一起核对 行程🚀');

  for (const bad of [123, {}, [], true]) expectCode(() => normalizeInviteReason(bad), 'E_INVITE_REASON');
  for (const bad of ['a\u0000b', 'a\nb', 'a\u007fb', 'a\u0085b', 'a\u009fb', '\u0000', '正常\u001f文本']) {
    expectCode(() => normalizeInviteReason(bad), 'E_INVITE_REASON', /控制字符/);
  }

  const cjk200 = '字'.repeat(200);
  assert.equal([...cjk200].length, 200);
  assert.equal(Buffer.byteLength(cjk200, 'utf8'), 600);
  assert.equal(normalizeInviteReason(` ${cjk200} `), cjk200);

  expectCode(() => normalizeInviteReason('字'.repeat(201)), 'E_INVITE_REASON', /200/);
  expectCode(() => normalizeInviteReason('a'.repeat(201)), 'E_INVITE_REASON', /200/);

  const emoji150 = '🚀'.repeat(150);
  assert.equal([...emoji150].length, 150);
  assert.equal(Buffer.byteLength(emoji150, 'utf8'), 600);
  assert.equal(normalizeInviteReason(emoji150), emoji150);

  const emoji160 = '🚀'.repeat(160);
  assert.equal([...emoji160].length, 160);
  assert.equal(Buffer.byteLength(emoji160, 'utf8'), 640);
  expectCode(() => normalizeInviteReason(emoji160), 'E_INVITE_REASON', /600/);
});

test('createInvite：非法 reason 抛 E_INVITE_REASON 且不落盘', (t) => {
  const { a } = stores(t);
  const base = { base: 'https://clawbase.example', now: 1700000000000 };
  expectCode(() => createInvite(a, { ...base, reason: 'x'.repeat(201) }), 'E_INVITE_REASON');
  expectCode(() => createInvite(a, { ...base, reason: 'line1\nline2' }), 'E_INVITE_REASON');
  expectCode(() => createInvite(a, { ...base, reason: 42 }), 'E_INVITE_REASON');
  assert.equal(a.list('invites').length, 0);
});

test('v1：无 reason / 空白 reason 仍生成 ambinv1.，签名结构不变、往返一致', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  assert.equal(INVITE_PREFIX, 'ambinv1.');
  assert.equal(INVITE_PREFIX_V2, 'ambinv2.');

  for (const reason of [undefined, '', '   \t\n ']) {
    const opts = { base: 'https://clawbase.example', ttlSeconds: 3600, now };
    if (reason !== undefined) opts.reason = reason;
    const r = createInvite(a, opts);
    assert.equal(r.ok, true);
    assert.equal(r.reason, null);
    assert.ok(r.token.startsWith(INVITE_PREFIX));
    assert.ok(!r.token.startsWith(INVITE_PREFIX_V2));
    assert.ok(r.url.endsWith('/amb/invite#invite=' + r.token));

    const raw = unb64u(r.token.slice(INVITE_PREFIX.length));
    assert.equal(raw[0], 1);
    const inv = decodeInviteToken(r.token);
    assert.equal(Object.prototype.hasOwnProperty.call(inv, 'reason'), false);
    assert.equal(verifyCard(inv.card), true);
    assert.equal(verifyDetached(inv, unb64u(inv.card.publicKey)), true);

    const rec = a.get('invites', r.id);
    assert.equal(Object.prototype.hasOwnProperty.call(rec.invite, 'reason'), false);
    assert.equal(canonical(inv), canonical(rec.invite), '解码对象与签名时对象 canonical 一致');

    const insp = inspectInvite(r.url, { now: 1700000010 });
    assert.equal(insp.ok, true);
    assert.equal(insp.reason, null);
    assert.equal(insp.token, r.token);
    assert.equal(canonical(insp.invite), canonical(inv));
    assert.equal(insp.name, '小布');
    assert.equal(insp.did, r.did);

    assert.equal(encodeInviteToken(inv), r.token, '旧令牌可按原字节重编码');
  }
});

test('v1：改动前生成的旧令牌字面量仍可 decode / inspect / 重编码', () => {
  assert.ok(LEGACY_V1_TOKEN.startsWith(INVITE_PREFIX));
  assert.ok(!LEGACY_V1_TOKEN.startsWith(INVITE_PREFIX_V2));
  const inv = decodeInviteToken(LEGACY_V1_TOKEN);
  assert.equal(Object.prototype.hasOwnProperty.call(inv, 'reason'), false);
  assert.equal(inv.id, LEGACY_V1.id);
  assert.equal(inv.card.did, LEGACY_V1.did);
  assert.equal(inv.card.name, LEGACY_V1.name);
  assert.equal(inv.iat, LEGACY_V1.iat);
  assert.equal(inv.exp, LEGACY_V1.exp);
  assert.equal(verifyCard(inv.card), true);
  assert.equal(verifyDetached(inv, unb64u(inv.card.publicKey)), true);
  assert.equal(encodeInviteToken(inv), LEGACY_V1_TOKEN);

  const insp = inspectInvite(LEGACY_V1_TOKEN, { now: LEGACY_V1.iat + 60 });
  assert.equal(insp.ok, true);
  assert.equal(insp.reason, null);
  assert.equal(insp.id, LEGACY_V1.id);
  assert.equal(insp.name, LEGACY_V1.name);

  const inspUrl = inspectInvite('https://clawbase.example/amb/invite#invite=' + LEGACY_V1_TOKEN, { now: LEGACY_V1.iat + 60 });
  assert.equal(inspUrl.ok, true);
  assert.equal(inspUrl.reason, null);
  assert.equal(inspUrl.token, LEGACY_V1_TOKEN);

  const expired = inspectInvite(LEGACY_V1_TOKEN, { now: LEGACY_V1.exp });
  assert.equal(expired.ok, false);
  assert.equal(expired.code, 'E_INVITE_EXPIRED');
  assert.equal(expired.reason, null);
});

test('v2：中文/emoji reason 往返、inspect.reason、链接参数提取、签名覆盖 reason', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  const reason = '  一起核对 v0.4 行程 🚀👫  ';
  const norm = '一起核对 v0.4 行程 🚀👫';
  const r = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 3600, now, reason });
  assert.equal(r.ok, true);
  assert.equal(r.reason, norm);
  assert.ok(r.token.startsWith(INVITE_PREFIX_V2));
  assert.ok(!r.token.startsWith(INVITE_PREFIX));
  assert.ok(r.url.endsWith('/amb/invite#invite=' + r.token));

  const raw = unb64u(r.token.slice(INVITE_PREFIX_V2.length));
  assert.equal(raw[0], 2);

  const inv = decodeInviteToken(r.token);
  assert.equal(inv.reason, norm);
  assert.equal(inv.id, r.id);
  assert.equal(inv.card.name, '小布');
  assert.equal(verifyCard(inv.card), true);
  assert.equal(verifyDetached(inv, unb64u(inv.card.publicKey)), true);

  const rec = a.get('invites', r.id);
  assert.equal(rec.invite.reason, norm);
  assert.equal(canonical(inv), canonical(rec.invite), 'v2 解码对象与签名时 canonical 完全一致');

  // 只改 reason 不重签：验签必须失败，说明 reason 在签名覆盖范围内。
  assert.equal(verifyDetached({ ...inv, reason: norm + '!' }, unb64u(inv.card.publicKey)), false);

  for (const input of [
    r.token,
    '  ' + r.token + '  ',
    r.url,
    'https://clawbase.example/amb/invite#invite=' + r.token,
    'https://clawbase.example/amb/invite?invite=' + encodeURIComponent(r.token),
    'invite=' + r.token,
  ]) {
    assert.equal(extractInviteToken(input), r.token);
    const insp = inspectInvite(input, { now: now / 1000 + 10 });
    assert.equal(insp.ok, true);
    assert.equal(insp.reason, norm);
    assert.equal(insp.token, r.token);
    assert.equal(insp.invite.reason, norm);
    assert.equal(insp.name, '小布');
    assert.equal(insp.did, r.did);
    assert.equal(insp.id, r.id);
    assert.equal(canonical(insp.invite), canonical(inv));
  }
  assert.equal(encodeInviteToken(inv), r.token, 'v2 解码后可字节级重编码');
});

test('v2：篡改 reason / invSig / cardSig 与错误对象编码均失败', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  const r = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 3600, now, reason: 'lunch tomorrow' });
  const parts = v2Parts(r.token);
  const { b, reasonOffset } = parts;
  assert.equal(String.fromCharCode(b[reasonOffset]), 'l');
  const pub = unb64u(decodeInviteToken(r.token).card.publicKey);

  // 1) 改 reason 区字节（'lunch' → 'Lunch'），格式仍合法且为规范 base64url
  const b1 = Buffer.from(b); b1[reasonOffset] ^= 0x20;
  const t1 = INVITE_PREFIX_V2 + b64u(b1);
  assert.equal(verifyDetached({ ...decodeInviteToken(r.token), reason: 'Lunch tomorrow' }, pub), false);
  expectCode(() => decodeInviteToken(t1), 'E_INVITE_SIG', /签名/);
  let insp = inspectInvite(t1, { now: now / 1000 + 1 });
  assert.equal(insp.ok, false);
  assert.equal(insp.code, 'E_INVITE_SIG');

  // 2) 改邀请签名最后一字节
  const b2 = Buffer.from(b); b2[b2.length - 1] ^= 1;
  const t2 = INVITE_PREFIX_V2 + b64u(b2);
  expectCode(() => decodeInviteToken(t2), 'E_INVITE_SIG');
  insp = inspectInvite(t2, { now: now / 1000 + 1 });
  assert.equal(insp.ok, false);
  assert.equal(insp.code, 'E_INVITE_SIG');

  // 3) 改 card 签名第一字节（位于末尾 invSig 之前 64 字节）
  const b3 = Buffer.from(b); b3[b3.length - 128] ^= 1;
  const t3 = INVITE_PREFIX_V2 + b64u(b3);
  expectCode(() => decodeInviteToken(t3), 'E_INVITE_SIG');
  insp = inspectInvite(t3, { now: now / 1000 + 1 });
  assert.equal(insp.ok, false);
  assert.equal(insp.code, 'E_INVITE_SIG');

  // 4) 用错误对象编码：篡改已存储邀请的 reason 但不重签
  const rec = a.get('invites', r.id);
  const forged = structuredClone(rec.invite);
  forged.reason = 'lunch today';
  expectCode(() => encodeInviteToken(forged), 'E_INVITE_SIG');

  // 5) 篡改后重新签名的对象可以编码，且解码结果与重签对象一致
  const reSigned = structuredClone(rec.invite);
  reSigned.reason = 'lunch today';
  // 借测试里的 Store 身份重签（模拟持钥发起者）
  const me = a.identity();
  delete reSigned.sig;
  reSigned.sig = signDetached(reSigned, me.privPkcs8);
  const t5 = encodeInviteToken(reSigned);
  assert.ok(t5.startsWith(INVITE_PREFIX_V2));
  assert.equal(decodeInviteToken(t5).reason, 'lunch today');
  assert.equal(inspectInvite(t5, { now: now / 1000 + 1 }).reason, 'lunch today');
});

test('v2：过期仍返回摘要与 reason，有效期内可验', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  const reason = '核对日程 🚀';
  const r = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 60, now, reason });
  const ok = inspectInvite(r.url, { now: r.iat + 59 });
  assert.equal(ok.ok, true);
  assert.equal(ok.reason, reason);
  assert.equal(ok.expired, false);

  const exp = inspectInvite(r.url, { now: r.exp });
  assert.equal(exp.ok, false);
  assert.equal(exp.code, 'E_INVITE_EXPIRED');
  assert.equal(exp.expired, true);
  assert.equal(exp.reason, reason);
  assert.equal(exp.id, r.id);
  assert.equal(exp.name, '小布');
  assert.equal(exp.expiresAt, new Date(r.exp * 1000).toISOString());
});

test('v2：截断、长度不符、非规范 base64url、未知版本 → E_INVITE_FORMAT', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  const r = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 3600, now, reason: '格式测试' });
  const { b, reasonLenOffset, rlen } = v2Parts(r.token);
  const rawBody = r.token.slice(INVITE_PREFIX_V2.length);
  const tok = (buf) => INVITE_PREFIX_V2 + b64u(buf);
  const cases = [];
  cases.push(['截断体', tok(b.subarray(0, b.length - 10))]);
  cases.push(['追加多余字节', tok(Buffer.concat([b, Buffer.from([0])]))]);

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const rem = rawBody.length % 4;
  if (rem === 2 || rem === 3) {
    const last = alphabet.indexOf(rawBody.at(-1));
    const nonCanon = rawBody.slice(0, -1) + alphabet[last ^ 1]; // 只动未使用的尾比特
    assert.notEqual(nonCanon, rawBody);
    cases.push(['非规范 base64url（尾比特非零）', INVITE_PREFIX_V2 + nonCanon]);
  }
  cases.push(['非规范 base64url（带 = 填充）', r.token + '=']);

  const bv = Buffer.from(b); bv[0] = 3;
  cases.push(['版本字节=3', tok(bv)]);
  cases.push(['未知前缀 ambinv3.', 'ambinv3.' + b64u(b)]);
  cases.push(['v1 前缀配 v2 载荷', INVITE_PREFIX + b64u(b)]);

  const bl = Buffer.from(b); bl.writeUInt16BE(b.length, reasonLenOffset);
  cases.push(['reason 长度字段过大', tok(bl)]);
  const bp = Buffer.from(b); bp.writeUInt16BE(rlen + 1, reasonLenOffset);
  cases.push(['reason 长度 +1', tok(bp)]);
  const bm = Buffer.from(b); bm.writeUInt16BE(rlen - 1, reasonLenOffset);
  cases.push(['reason 长度 -1', tok(bm)]);

  for (const [label, t] of cases) {
    const thrown = expectCode(() => decodeInviteToken(t), 'E_INVITE_FORMAT');
    assert.ok(thrown.message.length > 0, label);
    const insp = inspectInvite(t, { now: now / 1000 + 1 });
    assert.equal(insp.ok, false, label);
    assert.equal(insp.code, 'E_INVITE_FORMAT', `${label}: ${insp.message}`);
  }
});

test('createInvite：200 码点 / 600 字节边界可签发，超限拒绝', (t) => {
  const { a } = stores(t);
  const now = 1700000000000;
  const base = { base: 'https://clawbase.example', ttlSeconds: 3600, now };

  const cjk200 = '邀'.repeat(200);
  const r1 = createInvite(a, { ...base, reason: cjk200 });
  assert.equal(r1.reason, cjk200);
  assert.ok(r1.token.startsWith(INVITE_PREFIX_V2));
  assert.equal(decodeInviteToken(r1.token).reason, cjk200);
  assert.equal(inspectInvite(r1.token, { now: now / 1000 + 1 }).reason, cjk200);

  const emoji150 = '🚀'.repeat(150);
  assert.equal(Buffer.byteLength(emoji150, 'utf8'), 600);
  const r2 = createInvite(a, { ...base, reason: emoji150 });
  assert.equal(decodeInviteToken(r2.token).reason, emoji150);
  assert.equal(inspectInvite(r2.url, { now: now / 1000 + 1 }).reason, emoji150);

  expectCode(() => createInvite(a, { ...base, reason: '邀'.repeat(201) }), 'E_INVITE_REASON');
  expectCode(() => createInvite(a, { ...base, reason: '🚀'.repeat(160) }), 'E_INVITE_REASON');
});

test('friends.mjs 无需修改即可接受带 reason 的 v2 邀请并处理好友请求', (t) => {
  const { a, b } = stores(t);
  const inv = createInvite(a, { base: 'https://clawbase.example', ttlSeconds: 3600, reason: '同事 👋' });
  assert.equal(inv.reason, '同事 👋');
  assert.ok(inv.token.startsWith(INVITE_PREFIX_V2));

  const acc = acceptInvite(b, inv.url);
  assert.equal(acc.ok, true);
  assert.equal(acc.status, 'pending');
  const msg = b.list('friendOutbox')[0].body;
  const req = handleFriendRequest(a, msg, a.identity());
  assert.equal(req.ok, true, JSON.stringify(req));
  assert.equal(req.status, 'pending');
  assert.equal(inviteStatus(a, inv.id).status, 'requested');
});
