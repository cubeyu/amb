// 公开好友码：自签名 Agent Card 的可复制编码，不是邀请，也不代表已建立信任关系。
import { b64u, unb64u, verifyCard } from './identity.mjs';

export const FRIEND_CODE_PREFIX = 'ambcard1.';
export const FRIEND_CODE_MAX_LENGTH = 8192;
const utf8 = new TextDecoder('utf-8', { fatal: true });

function codeError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function formatError(message) {
  return codeError('E_FRIEND_CODE_FORMAT', message);
}

function verifyFriendCard(card) {
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw codeError('E_FRIEND_CODE_SIG', '好友码里的 Agent Card 无效');
  }
  let ok = false;
  try { ok = verifyCard(card); } catch { ok = false; }
  if (!ok) throw codeError('E_FRIEND_CODE_SIG', '好友码里的 Agent Card 签名无效');
  return card;
}

/** 把已验签的公开 Agent Card 编成 ambcard1.<base64url(JSON)>。 */
export function encodeFriendCode(card) {
  verifyFriendCard(card);
  let json;
  try { json = JSON.stringify(card); } catch { throw formatError('Agent Card 无法编码'); }
  if (typeof json !== 'string') throw formatError('Agent Card 无法编码');
  const code = FRIEND_CODE_PREFIX + b64u(Buffer.from(json, 'utf8'));
  if (code.length > FRIEND_CODE_MAX_LENGTH) throw formatError(`好友码不能超过 ${FRIEND_CODE_MAX_LENGTH} 字符`);
  return code;
}

function extractToken(input) {
  const s = input.trim();
  if (!s) throw formatError('好友码为空');
  if (s.length > FRIEND_CODE_MAX_LENGTH) throw formatError(`好友码不能超过 ${FRIEND_CODE_MAX_LENGTH} 字符`);
  if (s.startsWith(FRIEND_CODE_PREFIX)) return s;
  let m = s.match(/[#?&](?:friend|card)=([^&#\s]+)/);
  if (!m) m = s.match(/^(?:friend|card)=([^&\s]+)/);
  if (!m) throw formatError('不是 ambcard1 好友码，链接里也没有 friend= / card= 参数');
  let token;
  try { token = decodeURIComponent(m[1]); } catch { throw formatError('好友码参数编码无效'); }
  if (token.length > FRIEND_CODE_MAX_LENGTH) throw formatError(`好友码不能超过 ${FRIEND_CODE_MAX_LENGTH} 字符`);
  if (!token.startsWith(FRIEND_CODE_PREFIX)) throw formatError('好友码前缀无效，只接受 ambcard1.');
  return token;
}

function decodeCardJson(json) {
  let card;
  try { card = JSON.parse(json); } catch { throw formatError('好友码里的 Agent Card JSON 无效'); }
  return verifyFriendCard(card);
}

/** 解码裸好友码、含 friend=/card= 的链接，或直接传入的 Agent Card JSON 字符串。 */
export function decodeFriendCode(input) {
  if (typeof input !== 'string') throw formatError('好友码必须是字符串');
  const s = input.trim();
  if (!s) throw formatError('好友码为空');
  if (s.length > FRIEND_CODE_MAX_LENGTH) throw formatError(`好友码不能超过 ${FRIEND_CODE_MAX_LENGTH} 字符`);
  if (s.startsWith('{')) return decodeCardJson(s);

  const token = extractToken(s);
  const raw = token.slice(FRIEND_CODE_PREFIX.length);
  if (!raw) throw formatError('好友码缺少编码内容');
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw formatError('好友码编码无效');
  let bytes;
  try { bytes = unb64u(raw); } catch { throw formatError('好友码编码无效'); }
  if (b64u(bytes) !== raw) throw formatError('好友码不是规范 base64url');
  let json;
  try { json = utf8.decode(bytes); } catch { throw formatError('好友码不是有效 UTF-8'); }
  return decodeCardJson(json);
}
