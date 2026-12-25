// amb 信箱信封（端到端加密）：代表层在本地封，收件代表层在本地拆，信箱服务端只见密文。
//   临时 X25519 密钥对（每封信一把） × 收件人长期 X25519 公钥 → ECDH shared
//   HKDF-SHA256(ikm=shared, salt=epk||recipientPub, info="amb1/seal") → 32 字节 key
//   AES-256-GCM(key, nonce=12B)  → 信封 0x01 || epk(32) || nonce(12) || ct || tag(16)
// 只用 node:crypto，零外部依赖。ed25519 负责签名，这把 X25519 钥匙只管加密，互不混用。
import {
  generateKeyPairSync, createPrivateKey, createPublicKey, diffieHellman, hkdfSync,
  randomBytes, createCipheriv, createDecipheriv,
} from 'node:crypto';

const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex'); // 12 字节头 + 32 raw 公钥
const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex'); // 16 字节头 + 32 raw 私钥
const INFO = Buffer.from('amb1/seal', 'utf8');
const VERSION = 0x01;
const OVERHEAD = 1 + 32 + 12 + 16;

export const b64u = (buf) => Buffer.from(buf).toString('base64url');

/** 严格解码 base64url：非法字符或长度直接抛，不静默吞。 */
export function unb64u(s) {
  if (typeof s !== 'string' || !s || s.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(s)) throw new Error('E_B64U');
  const out = Buffer.from(s, 'base64url');
  if (out.toString('base64url') !== s) throw new Error('E_B64U');
  return out;
}

/** 新信箱钥匙对：返回 32 字节 raw 公钥与 32 字节 raw 私钥。 */
export function newBoxKey() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKey: Buffer.from(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)),
    privateKey: Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32)),
  };
}

export function boxPrivFromRaw(raw) {
  if (!raw || raw.length !== 32) throw new Error('E_BOX_KEY');
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519, Buffer.from(raw)]), format: 'der', type: 'pkcs8' });
}

/** raw 32 字节私钥 → PKCS8 DER（落盘用）。 */
export function boxPrivToPkcs8(raw) {
  return boxPrivFromRaw(raw).export({ format: 'der', type: 'pkcs8' });
}

/** PKCS8 DER → raw 32 字节私钥。 */
export function boxPrivFromPkcs8(der) {
  const buf = Buffer.from(der);
  if (buf.length !== 48) throw new Error('E_BOX_KEY_FILE');
  return buf.subarray(-32);
}

export function boxPubFromRaw(raw) {
  if (!raw || raw.length !== 32) throw new Error('E_BOX_KEY');
  return createPublicKey({ key: Buffer.concat([SPKI_X25519, Buffer.from(raw)]), format: 'der', type: 'spki' });
}

function deriveKey(shared, epk, recipientPubRaw) {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([epk, recipientPubRaw]), INFO, 32));
}

/**
 * 封信。recipientBoxPub 可以是 Agent Card 里的 base64url 字符串，也可以是 32 字节 Buffer。
 * @returns {Buffer} 信封
 */
export function seal(recipientBoxPub, plaintext) {
  const pubRaw = typeof recipientBoxPub === 'string' ? unb64u(recipientBoxPub) : Buffer.from(recipientBoxPub);
  if (pubRaw.length !== 32) throw new Error('E_BOX_PUB');
  const eph = generateKeyPairSync('x25519');
  const epk = Buffer.from(eph.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32));
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: boxPubFromRaw(pubRaw) });
  const key = deriveKey(shared, epk, pubRaw);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const pt = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
  const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
  return Buffer.concat([Buffer.of(VERSION), epk, nonce, ct, cipher.getAuthTag()]);
}

/**
 * 拆信。boxPrivRaw 是收件人自己的 32 字节 X25519 私钥。
 * 版本不对 / 长度不对 / 密钥不对 / 密文被改 / 标签不对，一律抛错，绝不返回半截明文。
 * @returns {Buffer} 明文
 */
export function open(boxPrivRaw, envelope) {
  const buf = Buffer.from(envelope);
  if (buf.length < OVERHEAD || buf[0] !== VERSION) throw new Error('E_ENVELOPE');
  const epk = buf.subarray(1, 33);
  const nonce = buf.subarray(33, 45);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(45, buf.length - 16);
  const privKey = boxPrivFromRaw(boxPrivRaw);
  const recipientPubRaw = Buffer.from(createPublicKey(privKey).export({ format: 'der', type: 'spki' }).subarray(-32));
  let shared;
  try {
    shared = diffieHellman({ privateKey: privKey, publicKey: boxPubFromRaw(epk) });
  } catch {
    throw new Error('E_ENVELOPE');
  }
  const key = deriveKey(shared, epk, recipientPubRaw);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new Error('E_ENVELOPE');
  }
}

export const envelopeOverhead = OVERHEAD;
