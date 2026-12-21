#!/usr/bin/env node
// amb/1 参考校验器（零依赖，只用 Node 内置 crypto）。
//
// 用法：node reference/verify.mjs [fixtures 目录]
//
// 判定顺序与拒收码见 docs/02-schema-retrofit.md 第 8 节。任一步失败即拒，不再往下判。
// 三处签名对象（JCS = RFC 8785 规范化 JSON）：
//   单据     = JCS(order  - sig)
//   身份卡   = JCS(card   - signatures)
//   当次确认 = JCS(confirm - sig)
//
// 结构检查是手写的，覆盖三份 schema 的 required 与枚举（不引入 JSON Schema 依赖）。
// 覆盖的不变量：I1 不可传递、I2 不可越权、I3 不可预授、I6 版本不覆盖。

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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

function publicKeyOf(rawB64u) {
  return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: rawB64u }, format: 'jwk' });
}

// payload 是对象：按 JCS 规范化后验签；sigB64u 是被验签名
function verifyObject(payload, sigB64u, rawPubKey, fieldPath) {
  try {
    const ok = cryptoVerify(null, Buffer.from(canonicalize(payload), 'utf8'), publicKeyOf(rawPubKey), b64u(sigB64u));
    return ok;
  } catch (err) {
    throw new Error(`${fieldPath} 验签无法执行：${err.message}`);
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

// SPEC §3 第 31-37 行出现的全部 scope 取值
const SCOPES = SCOPE_ALL;

// 高风险动作：文档只点名 plan.confirm（SPEC §3 第 40 行）
const HIGH_RISK = 'plan.confirm';

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v) => typeof v === 'string' && v.length > 0;

// ---------------------------------------------------------------- 判定

function judge({ card, order, ledger, now = Date.now() }) {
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
  if (!isStr(order.deadline) || Number.isNaN(Date.parse(order.deadline))) return 'E_SCHEMA';
  if (!isStr(ledger.relation) || !isStr(ledger.rev)) return 'E_SCHEMA';

  // ---- 步 1：被验方身份自洽（did ↔ 公钥指纹 ↔ from）
  if (order.from !== amb.did) return 'E_SIG';
  if (amb.did !== didOf(amb.publicKey)) return 'E_SIG';

  // ---- 步 2：身份卡自签（signatures[] 是唯一信任来源）
  const { signatures: _s, ...cardBody } = card;
  if (!verifyObject(cardBody, cardSig.signature, amb.publicKey, 'card.signatures[0]')) return 'E_SIG';

  // ---- 步 3：单据验签（SPEC §7 第 73 行判定第 1 步）
  const { sig, ...orderBody } = order;
  if (!verifyObject(orderBody, sig, amb.publicKey, 'order.sig')) return 'E_SIG';

  // ---- 步 4：I1 不可传递——签名者身份与 origin 必须一致（SPEC §7 第 75 行）
  // 签名者身份由「能用哪把公钥验过」确定（即 from），origin 自称的授权来源必须与之一致。
  if (order.origin !== order.from) return 'E_FORWARD';

  // ---- 步 5：关系存在且未撤销（§7 第 3 步）
  if (ledger.revoked !== false && ledger.revoked !== undefined) return 'E_NO_RELATION';
  if (!(ledger.relation in CEILING)) return 'E_NO_RELATION';

  // ---- 步 6：I2 不可越权——scope 必须在该关系类型的 ceiling 内（§7 第 77 行）
  if (!CEILING[ledger.relation].includes(order.scope)) return 'E_SCOPE';

  // ---- 步 7：I6 一半——deadline 过期则单据失效（SPEC §4 第 48 行）
  if (Date.parse(order.deadline) < now) return 'E_DEADLINE';

  // ---- 步 8：I6 另一半——base 不匹配即拒，绝不静默合并（SPEC §4 第 47 行）
  if (order.base !== ledger.rev) return 'E_STALE';

  // ---- 步 9：I3 不可预授——高风险动作必须有本人当次确认，且确认要独立验签
  if (order.scope === HIGH_RISK) {
    const c = order.confirm;
    if (!isObj(c) || !isStr(c.by) || !isStr(c.order) || !isStr(c.scope) || !isStr(c.sig)) return 'NEED_USER_CONFIRM';
    // 确认只对这一单、这一次动作、这一个人有效
    if (c.by !== order.origin || c.order !== order.order || c.scope !== order.scope) return 'NEED_USER_CONFIRM';
    const { sig: confirmSig, ...confirmBody } = c;
    if (!verifyObject(confirmBody, confirmSig, amb.publicKey, 'confirm.sig')) return 'NEED_USER_CONFIRM';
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
    const names = readdirSync(groupDir).sort();
    for (const name of names) {
      const result = loadCase(join(groupDir, name));
      const code = judge(result);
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
    }
  }

  console.log('');
  console.log(`pass:   ${passOk}/${passTotal}`);
  console.log(`reject: ${rejectOk}/${rejectTotal}`);

  const allOk = passOk === passTotal && rejectOk === rejectTotal && passTotal > 0 && rejectTotal > 0;
  console.log(allOk ? 'RESULT: OK' : 'RESULT: FAILED');
  return allOk ? 0 : 1;
}

process.exit(main(process.argv));
