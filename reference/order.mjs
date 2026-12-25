// amb/1 单据与回执：构造、签名、六步判定、base 校验、回执验证、撤销
import { signDetached, verifyDetached, b64u } from './identity.mjs';
import { judge } from './relation.mjs';

/** 生成单号 o-<base36 ms>-<4 位随机>。 */
export function newOrderId() {
  const rnd = Buffer.from(Array.from({ length: 3 }, () => Math.floor(Math.random() * 256)));
  return 'o-' + Date.now().toString(36) + '-' + b64u(rnd).slice(0, 4);
}

export function makeOrder({ from, to, scope, base, ask, deadline }) {
  const order = { amb: 1, order: newOrderId(), from, to, scope, base, ask };
  if (deadline) order.deadline = deadline;
  return order;
}

/** 发送方对除 sig 外全部字段签名。 */
export function sealOrder(order, priv) {
  const { sig, ...rest } = order;
  return { ...rest, sig: signDetached(rest, priv) };
}

function reject(code, next) { return { accept: false, code, next }; }

/**
 * 对端收单：SPEC §7 六步判定，任一步失败即拒绝并给出 next。
 * 返回 {accept:true} 或 {accept:false, code, next}。
 *  E_SIG / E_FORWARD / E_NO_RELATION / E_SCOPE 属于终态拒绝；
 *  NEED_USER_CONFIRM 属于待办：单据挂在 inbox，本人确认后由 resume 处理。
 */
export function receiveOrder(order, { ledger, me, myRev, peers }) {
  // 1. 签名有效？（公钥取 from 对应的已配对公钥）
  if (!peers?.[order.from] || !verifyDetached(order, peers[order.from].pubRaw)) return reject('E_SIG', '签名无效，请对端重新签名');
  // 2. origin 与签名者一致？（I1）— 公钥按 from 查表，所以签名者就是 from；再确认这张单确实是发给我的
  if (order.to !== me) return reject('E_FORWARD', '这张单不是发给我的，拒绝代收转发');
  // 3–5. 关系 / 域上限 / 当次授权
  const v = judge(ledger, order.from, order.scope);
  if (!v.ok) return reject(v.code, v.code === 'NEED_USER_CONFIRM' ? '等本人确认后再执行' : '请对端调整关系或授权后重发');
  // deadline 过期后对端不需处理
  if (order.deadline && Date.parse(order.deadline) < Date.now()) return reject('E_DEADLINE', '已过期，对端不需处理');
  // base 校验（I6）：不匹配即 E_STALE，绝不静默合并
  if (order.base !== myRev) return reject('E_STALE', `你的 base=${order.base}，我的当前版本 ${myRev}，请刷新后重发`);
  return { accept: true };
}

/** 对端执行后写回执。ok:true 必须带 rev；ok:false 必须带 code 与 next。 */
export function makeReceipt(order, { ok, answer, code, next, by, rev }) {
  if (ok && !rev) throw new Error('ok:true 的回执必须带 rev');
  const r = { amb: 1, order: order.order, ok, at: new Date().toISOString(), by, to: order.from, scope: order.scope };
  if (rev) r.rev = rev;
  if (answer !== undefined) r.answer = { ...answer };
  if (!ok) { r.code = code; r.next = next; }
  return r;
}

/** 签名回执。 */
export function sealReceipt(r, priv) {
  const { sig, ...rest } = r;
  return { ...rest, sig: signDetached(rest, priv) };
}

/** 发送方验证回执：by 必须是 order.to，签名必须能被其公钥验过；ok:true 时 rev 必须存在且不早于 base。 */
export function verifyReceipt(r, order, peers) {
  if (!r || r.order !== order.order) return { ok: false, code: 'E_SIG', next: '回执与单据对不上' };
  if (r.by !== order.to) return { ok: false, code: 'E_SIG', next: '回执不是收单方签的' };
  if (!peers?.[r.by] || !verifyDetached(r, peers[r.by].pubRaw)) return { ok: false, code: 'E_SIG', next: '回执签名无效' };
  const n = (s) => (typeof s === 'string' && s.startsWith('rev-') ? Number(s.slice(4)) : NaN);
  if (r.ok && !(n(r.rev) > n(order.base))) return { ok: false, code: 'E_STALE', next: '回执 rev 没有前进' };
  return { ok: true };
}

/** 撤销单：引用原单，本身是一张新单据。 */
export function makeRevoke(order, from, to) {
  return { amb: 1, order: newOrderId(), from, to, scope: order.scope, base: order.base, ask: { kind: 'revoke', target: order.order } };
}
