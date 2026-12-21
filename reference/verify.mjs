#!/usr/bin/env node
// amb/1 参考校验器。
//
// 零第三方依赖：只用 Node 内置模块（crypto / fs / path），无网络。
//
// 用法：node reference/verify.mjs [fixtures 目录]
//
// 判定顺序与拒收码见 docs/02-schema-retrofit.md 第 8 节。任一步失败即拒，不再往下判。
//
// 签名对象（JCS = RFC 8785 规范化 JSON）：
//   身份卡   = JWS 扁平序列化：ASCII(base64url(protected) || '.' || base64url(JCS(card − signatures)))
//              protected 头必须可解析且 alg === "EdDSA"（A2A v1.0 §4.4.7、§8.4.2）
//   单据     = 直签：Ed25519(JCS(order − sig))（schema 里 sig 只是字符串，无 protected 位，见 G12）
//   当次确认 = 直签：Ed25519(JCS(confirm − sig))
//
// 结构检查是手写的，覆盖三份 schema 的 required 与枚举；不实现 schema 的
// additionalProperties / pattern 校验（缺口 G24：schema 是入口闸门，verify 假设输入已过 schema）。
//
// 覆盖的不变量：I1 不可传递、I2 不可越权、I3 不可预授、I6 版本不覆盖。

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// G22 已知降级：confirm.by 与 origin 同源、共用一把 Ed25519 密钥，不得静默通过
const WARN_I3_SAME_ORIGIN =
  'WARNING: I3 当前只在同源密钥假设下成立（confirm.by == send.origin，共用一把 Ed25519 密钥；G22 已知降级）';

// ---------------------------------------------------------------- JCS（RFC 8785）

function canonicalize(value) {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('JCS 不支持非有限数');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  if (typeof value === 'object') {
    // RFC 8785：成员按键的 UTF-16 码元序列排序，JS 默认字符串排序即此语义
    const keys = Object.keys(value).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
  }
  throw new Error('JCS 不支持的类型：' + typeof value);
}

// ---------------------------------------------------------------- 密码学原语

const b64u = (s) => Buffer.from(s, 'base64url');

const B64URL_PUBKEY = /^[A-Za-z0-9_-]{43}$/;
// RFC3339：必须带时区（Z 或 ±hh:mm），不接受裸日期与无时区串
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;

// 公钥非法（长度/编码不对）返回 null，由调用方转成 E_SIG，绝不让异常穿透进程
function publicKeyOf(rawB64u) {
  if (!B64URL_PUBKEY.test(rawB64u)) return null;
  const raw = b64u(rawB64u);
  if (raw.length !== 32) return null;
  try {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: rawB64u }, format: 'jwk' });
  } catch {
    return null;
  }
}

// 直签：签名对象是 JCS(payload)
function verifyDirect(payload, sigB64u, pubKeyObj) {
  try {
    return cryptoVerify(null, Buffer.from(canonicalize(payload), 'utf8'), pubKeyObj, b64u(sigB64u));
  } catch {
    return false;
  }
}

// 解析 JWS Protected Header（base64url JSON 对象）；不可解析即拒
function parseProtected(protectedB64u) {
  try {
    const header = JSON.parse(b64u(protectedB64u).toString('utf8'));
    return isObj(header) ? header : null;
  } catch {
    return null;
  }
}

// JWS 扁平序列化验签：protected 必须参与签名输入，且 alg 只接受 EdDSA
function verifyJwsFlattened(payload, protectedB64u, sigB64u, pubKeyObj) {
  const header = parseProtected(protectedB64u);
  if (header === null) return false;
  if (header.alg !== 'EdDSA') return false;
  const payloadB64u = Buffer.from(canonicalize(payload), 'utf8').toString('base64url');
  const signingInput = Buffer.from(`${protectedB64u}.${payloadB64u}`, 'ascii');
  try {
    return cryptoVerify(null, signingInput, pubKeyObj, b64u(sigB64u));
  } catch {
    return false;
  }
}

// did:amb:<base64url(sha256(pubkey))[:22]>（SPEC §2 第 23 行）
function didOf(rawPubKey) {
  return 'did:amb:' + createHash('sha256').update(b64u(rawPubKey)).digest('base64url').slice(0, 22);
}

// ---------------------------------------------------------------- 规范常量

// SPEC §3 第 31-37 行：关系类型 → 域上限（是「最多能给」，不是「已经给了」）
const SCOPE_ALL = ['calendar.free_busy', 'todo.shared', 'plan.propose', 'message.relay', 'presence.online', 'plan.confirm'];
const CEILING = {
  partner: SCOPE_ALL,
  family: ['calendar.free_busy', 'todo.shared', 'plan.propose', 'presence.online'],
  colleague: ['calendar.free_busy', 'todo.shared', 'plan.propose'],
  friend: ['calendar.free_busy', 'message.relay'],
  stranger: ['presence.online'],
};

const SCOPES = SCOPE_ALL;

// 高风险动作：文档只点名 plan.confirm（SPEC §3 第 40 行）
const HIGH_RISK = 'plan.confirm';

// ---------------------------------------------------------------- 判定

function judge({ card, order, ledger, now, warnings }) {
  // ---- 步 0：结构（等价于 schema 的 required 与枚举；拒收码为实现诊断码）
  if (!isObj(card) || !isObj(order) || !isObj(ledger)) return 'E_SCHEMA';
  const amb = card.amb_ext;
  if (!isObj(amb) || !isStr(amb.did) || !isStr(amb.publicKey)) return 'E_SCHEMA';
  if (!Array.isArray(card.signatures) || card.signatures.length === 0) return 'E_SCHEMA';
  const cardSig = card.signatures[0];
  if (!isObj(cardSig) || !isStr(cardSig.protected) || !isStr(cardSig.signature)) return 'E_SCHEMA';
  for (const f of ['amb', 'order', 'from', 'to', 'scope', 'base', 'ask', 'origin', 'sig', 'deadline']) {
    if (!(f in order)) return 'E_SCHEMA';
  }
  if (!Number.isInteger(order.amb) || order.amb < 1) return 'E_SCHEMA';
  if (!isStr(order.order) || !isStr(order.from) || !isStr(order.to)) return 'E_SCHEMA';
  if (!isStr(order.scope) || !SCOPES.includes(order.scope)) return 'E_SCHEMA';
  if (!isStr(order.base) || !isStr(order.sig) || !isStr(order.origin)) return 'E_SCHEMA';
  if (!isObj(order.ask)) return 'E_SCHEMA';
  // D5：deadline 必须是带时区的 RFC3339，裸日期与无时区串一律不接受
  if (!isStr(order.deadline) || !RFC3339.test(order.deadline) || Number.isNaN(Date.parse(order.deadline))) {
    return 'E_SCHEMA';
  }
  if (!isStr(ledger.relation) || !isStr(ledger.rev)) return 'E_SCHEMA';

  // D4：公钥编码/长度不合法时在验签前就判 E_SIG，不让 createPublicKey 抛穿进程
  const pubKeyObj = publicKeyOf(amb.publicKey);
  if (pubKeyObj === null) return 'E_SIG';

  // ---- 步 1：被验方身份自洽（did ↔ 公钥指纹 ↔ from）
  if (order.from !== amb.did) return 'E_SIG';
  if (amb.did !== didOf(amb.publicKey)) return 'E_SIG';

  // ---- 步 2：身份卡签名（JWS 扁平：protected 参与输入且 alg 必须是 EdDSA）
  const { signatures: _s, ...cardBody } = card;
  if (!verifyJwsFlattened(cardBody, cardSig.protected, cardSig.signature, pubKeyObj)) return 'E_SIG';

  // ---- 步 3：单据验签（SPEC §7 第 73 行判定第 1 步）
  const { sig, ...orderBody } = order;
  if (!verifyDirect(orderBody, sig, pubKeyObj)) return 'E_SIG';

  // ---- 步 4：I1 不可传递——签名者身份与 origin 必须一致（SPEC §7 第 75 行）
  // 签名者身份由「能用哪把公钥验过」确定（即 from），origin 自称的授权来源必须与之一致。
  if (order.origin !== order.from) return 'E_FORWARD';

  // ---- 步 5：关系存在且未撤销（§7 第 3 步）
  // 注意：ledger.revoked 缺省视为未撤销（fail-open），见缺口 G25；granted 不参与判定，见 G4。
  if (ledger.revoked !== false && ledger.revoked !== undefined) return 'E_NO_RELATION';
  if (!(ledger.relation in CEILING)) return 'E_NO_RELATION';

  // ---- 步 6：I2 不可越权——scope 必须在该关系类型的 ceiling 内（§7 第 77 行）
  if (!CEILING[ledger.relation].includes(order.scope)) return 'E_SCOPE';

  // ---- 步 7：I6 一半——now > deadline 才失效；恰好等于当前时刻按有效处理（半开区间）
  if (now > Date.parse(order.deadline)) return 'E_DEADLINE';

  // ---- 步 8：I6 另一半——base 不匹配即拒，绝不静默合并（SPEC §4 第 47 行）
  if (order.base !== ledger.rev) return 'E_STALE';

  // ---- 步 9：I3 不可预授——高风险动作必须有本人当次确认，且确认要独立验签
  if (order.scope === HIGH_RISK) {
    const c = order.confirm;
    if (!isObj(c) || !isStr(c.by) || !isStr(c.order) || !isStr(c.scope) || !isStr(c.sig)) return 'NEED_USER_CONFIRM';
    // G22 已知降级：同源密钥假设，必须显式告警，不许静默通过（不影响 pass/fail）
    if (c.by === order.origin && Array.isArray(warnings)) warnings.push(WARN_I3_SAME_ORIGIN);
    // 确认只对这一单、这一次动作、这一个人有效
    if (c.by !== order.origin || c.order !== order.order || c.scope !== order.scope) return 'NEED_USER_CONFIRM';
    const { sig: confirmSig, ...confirmBody } = c;
    if (!verifyDirect(confirmBody, confirmSig, pubKeyObj)) return 'NEED_USER_CONFIRM';
  }

  return 'OK';
}

// ---------------------------------------------------------------- 用例装载与执行

const CASES = ['pass', 'reject'];

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'));
}

function loadCase(dir) {
  return {
    card: readJson(join(dir, 'card.json')),
    order: readJson(join(dir, 'order.json')),
    ledger: readJson(join(dir, 'ledger.json')),
    expect: readJson(join(dir, 'expect.json')),
  };
}

function main(argv) {
  const root = argv[2] ?? 'fixtures';
  if (!existsSync(root)) {
    console.error(`fixtures 目录不存在：${root}`);
    return 2;
  }

  let passOk = 0;
  let passTotal = 0;
  let rejectOk = 0;
  let rejectTotal = 0;

  for (const group of CASES) {
    const groupDir = join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const name of readdirSync(groupDir).sort()) {
      const result = loadCase(join(groupDir, name));
      const warnings = [];
      const code = judge({ ...result, now: Date.now(), warnings });
      const accepted = code === 'OK';
      const label = `${group}/${name}`;
      const want = result.expect.accept === true;
      const wantCode = result.expect.code;

      if (group === 'pass') passTotal++;
      else rejectTotal++;

      const codeOk = accepted ? want : want === false && (wantCode === undefined || wantCode === code);
      const ok = accepted === want && codeOk;

      if (ok) {
        if (group === 'pass') passOk++;
        else rejectOk++;
        console.log(`PASS ${label} → ${code}`);
      } else {
        const expectText = want ? 'OK' : wantCode ?? 'reject';
        console.log(`FAIL ${label} → 得到 ${code}，期望 ${expectText}`);
      }
      // D9：告警与判定结果分开打印，不影响 pass/fail
      for (const w of warnings) console.log(w);
    }
  }

  console.log('');
  console.log(`pass:   ${passOk}/${passTotal}`);
  console.log(`reject: ${rejectOk}/${rejectTotal}`);

  // D9：只要有用例就跑结论，不再要求 pass 目录非空
  const total = passTotal + rejectTotal;
  const allOk = total > 0 && passOk === passTotal && rejectOk === rejectTotal;
  console.log(allOk ? 'RESULT: OK' : 'RESULT: FAILED');
  return allOk ? 0 : 1;
}

process.exit(main(process.argv));
