// amb/1 身份：ed25519 密钥对 + did:amb + RFC 8785 规范化 + 签名/验签
// 零依赖，只用 node:crypto。公钥指纹做 did，did 只做索引不做信任来源。
import { generateKeyPairSync, createPrivateKey, createPublicKey, sign, verify, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { newBoxKey, b64u as envB64u } from './envelope.mjs';

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const unb64u = (s) => Buffer.from(s, 'base64url');

/** 规范化 JSON（RFC 8785 JCS）：键按 UTF-16 码元排序，无空白。 */
export function canonical(obj) {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'number' && !Number.isFinite(obj)) throw new Error('JCS: non-finite number');
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) return '[' + obj.map(canonical).join(',') + ']';
  const keys = Object.keys(obj).sort((a, b) => {
    const ua = Buffer.from(a, 'utf16le'), ub = Buffer.from(b, 'utf16le');
    for (let i = 0; i < Math.max(ua.length, ub.length); i += 2) {
      const x = i < ua.length ? ua.readUInt16LE(i) : 0;
      const y = i < ub.length ? ub.readUInt16LE(i) : 0;
      if (x !== y) return x - y;
    }
    return 0;
  });
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(obj[k])).join(',') + '}';
}

/** did:amb:<base64url(sha256(pubkey))[:22]> */
export function didFromPub(pubRaw) {
  return 'did:amb:' + b64u(createHash('sha256').update(pubRaw).digest()).slice(0, 22);
}

export function nowMs() {
  return new Date().toISOString();
}

const SPKI_HEAD = Buffer.from('302a300506032b6570032100', 'hex');

/** raw 32 字节公钥 → spki DER */
export function rawToSpki(pubRaw) {
  return Buffer.concat([SPKI_HEAD, pubRaw]);
}

/** 从 Agent Card 里的 base64url publicKey 还原 32 字节 raw 公钥。 */
export function pubFromCard(card) {
  return unb64u(card.publicKey);
}

/**
 * 新建身份。返回 { did, pubRaw, privPkcs8, boxKey, card }。
 * card 是自签名的 Agent Card：signatures[] 为 JWS，签名对象是除 signatures 外的全部字段。
 * boxKey 是独立的 X25519 信箱钥匙（card.boxKey 只放公钥）；ed25519 只管签名，不管加密。
 */
export function newIdentity(name) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const boxKey = newBoxKey();
  // ed25519 的 SPKI DER 固定是 12 字节头 + 32 字节 raw 公钥
  const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const privPkcs8 = privateKey.export({ format: 'der', type: 'pkcs8' });
  const did = didFromPub(pubRaw);
  const body = { amb: 1, did, name, publicKey: b64u(pubRaw), boxKey: envB64u(boxKey.publicKey), createdAt: nowMs() };
  const card = { ...body, signatures: [jws(body, privPkcs8)] };
  return { did, pubRaw, privPkcs8, boxKey, card };
}

/** JWS 扁平式：protected 头 + payload + sig，签名内容是 canonical(payload)。 */
export function jws(payload, privPkcs8, protect = { alg: 'EdDSA', b64: false }) {
  const h = b64u(Buffer.from(JSON.stringify(protect), 'utf8'));
  const p = b64u(Buffer.from(canonical(payload), 'utf8'));
  const signingInput = h + '.' + p;
  const sig = sign(null, Buffer.from(signingInput), createPrivateKey({ key: privPkcs8, format: 'der', type: 'pkcs8' }));
  return { protected: h, payload: p, signature: b64u(sig) };
}

/** 验证 Agent Card 自签名。 */
export function verifyCard(card) {
  if (!card || !Array.isArray(card.signatures) || card.signatures.length !== 1) return false;
  const s = card.signatures[0];
  const { signatures, ...body } = card;
  const signingInput = s.protected + '.' + b64u(Buffer.from(canonical(body), 'utf8'));
  const pub = createPublicKey({ key: rawToSpki(unb64u(card.publicKey)), format: 'der', type: 'spki' });
  const ok = verify(null, Buffer.from(signingInput), pub, unb64u(s.signature));
  if (!ok) return false;
  // did 必须与公钥指纹一致，否则 card 里的 did 是伪造的
  return didFromPub(unb64u(card.publicKey)) === card.did;
}

/** 对除 sig 外全部字段规范化后签名（单据与回执用）。 */
export function signDetached(obj, privPkcs8) {
  return b64u(sign(null, Buffer.from(canonical(obj), 'utf8'), createPrivateKey({ key: privPkcs8, format: 'der', type: 'pkcs8' })));
}

/** 对除 sig 外全部字段规范化后验签；pubRaw 为 32 字节 raw 公钥。 */
export function verifyDetached(obj, pubRaw) {
  if (!obj || typeof obj.sig !== 'string') return false;
  const { sig, ...rest } = obj;
  const pub = createPublicKey({ key: rawToSpki(pubRaw), format: 'der', type: 'spki' });
  return verify(null, Buffer.from(canonical(rest), 'utf8'), pub, unb64u(sig));
}

/** 从 ~/.amb/agent-card.json 加载身份；没有则新建。ESM 里没有 require，用 createRequire。 */
export function loadOrCreate(name = 'me', home) {
  const req = createRequire(import.meta.url);
  const fs = req('node:fs');
  const os = req('node:os');
  const path = req('node:path');
  const dir = path.join(home || os.homedir(), '.amb');
  const file = path.join(dir, 'agent-card.json');
  if (fs.existsSync(file)) {
    const card = JSON.parse(fs.readFileSync(file, 'utf8'));
    const pubRaw = unb64u(card.publicKey);
    const pkf = path.join(dir, 'private.key');
    const privPkcs8 = fs.existsSync(pkf) ? fs.readFileSync(pkf) : null;
    return { card, pubRaw, privPkcs8 };
  }
  const id = newIdentity(name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(id.card, null, 2));
  const pf = path.join(dir, 'private.key');
  fs.writeFileSync(pf, id.privPkcs8, { mode: 0o600 });
  return id;
}
