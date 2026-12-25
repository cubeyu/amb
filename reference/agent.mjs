// amb/1 代表层：把 SPEC §7 六步接到落盘层。代表层不是 Runtime——它只做验签、判权、记版本、
// 把「要不要执行」交给本人或已授权的自动路径，执行本身由 Runtime 完成（Runtime 永不出门）。
import { makeOrder, sealOrder, receiveOrder, makeReceipt, sealReceipt, verifyReceipt } from './order.mjs';
import { judge } from './relation.mjs';
import { resourceOf } from './store.mjs';

/** 发单：落 outbox，等回执。base 取本地该资源的当前版本。 */
export function send(store, toDid, scope, ask, { deadline } = {}) {
  const me = store.identity();
  if (!store.peer(toDid)) throw new Error(`未配对：${toDid}`);
  const order = sealOrder(
    makeOrder({ from: me.did, to: toDid, scope, base: store.rev(resourceOf(scope)), ask, deadline }),
    me.privPkcs8,
  );
  store.put('outbox', order.order, order);
  return order;
}

/**
 * 收单：验签 + 判权 + 版本。通过则进 inbox 等执行；拒绝则立刻回一张 ok:false 的回执。
 * E_SIG 例外：连谁发的都不能确认，不回执。
 */
export function receive(store, order) {
  const me = store.identity();
  const peers = Object.fromEntries(store.peers().map((p) => [p.did, p]));
  const v = receiveOrder(order, {
    ledger: store.ledger(),
    me: me.did,
    myRev: store.rev(resourceOf(order.scope)),
    peers,
  });
  if (v.accept) {
    store.put('inbox', order.order, { ...order, needUser: false });
    return { accept: true, order };
  }
  if (v.code === 'E_SIG') return { ...v, receipt: null };
  const receipt = sealReceipt(makeReceipt(order, { ok: false, by: me.did, code: v.code, next: v.next }), me.privPkcs8);
  store.put('receipts', order.order, receipt);
  return { ...v, receipt };
}

/** 需要本人确认的单：进 inbox 并标记 needUser，本人点确认后走 confirmAndRun。 */
export function holdForUser(store, order) {
  const me = store.identity();
  store.put('inbox', order.order, { ...order, needUser: true });
  return { accept: false, code: 'NEED_USER_CONFIRM', next: '等本人确认', held: order.order };
}

/** 本人确认后执行：把 inbox 里的单交给 Runtime，产生新版本并写回执。 */
export function confirmAndRun(store, orderId, runtime) {
  const order = store.get('inbox', orderId);
  if (!order) throw new Error(`inbox 里没有 ${orderId}`);
  const me = store.identity();
  const v = judge(store.ledger(), order.from, order.scope);
  // 超上限 / 无关系是终态拒绝，本人确认也救不回来；只有「需要当次授权」才轮到本人
  if (!v.ok && !v.askUser) throw new Error(`这张单不能执行：${v.code}`);
  const resource = resourceOf(order.scope);
  const base = store.rev(resource);
  const answer = runtime(order.ask, base);
  const rev = store.bump(resource, nextRev(base));
  const receipt = sealReceipt(makeReceipt(order, { ok: true, by: me.did, rev, answer }), me.privPkcs8);
  store.put('receipts', orderId, receipt);
  store.settle('inbox', orderId);
  return receipt;
}

/**
 * 发送方收回执：验签 + rev 前进，然后清 outbox。
 * 对端执行成功后会把资源版本推进到 receipt.rev；发送方必须同步记下这个版本，
 * 下一轮 send 的 base 才是对端当前版本（否则多轮对话第二轮必然 E_STALE）。
 * 若本地版本已经更新（例如同时处理了对方的单），只前进不回退。
 */
export function settleReceipt(store, receipt) {
  const order = store.get('outbox', receipt?.order);
  if (!order) return { ok: false, code: 'E_ORDER_UNKNOWN', next: 'outbox 里没有这张单' };
  const peers = Object.fromEntries(store.peers().map((p) => [p.did, p]));
  const v = verifyReceipt(receipt, order, peers);
  if (v.ok) {
    if (receipt.ok && receipt.rev) {
      const resource = resourceOf(order.scope);
      const cur = store.rev(resource);
      if (Number(String(receipt.rev).slice(4)) > Number(String(cur).slice(4))) store.bump(resource, receipt.rev);
    }
    store.settle('outbox', order.order);
  }
  return v;
}

export function nextRev(rev) {
  return `rev-${Number(String(rev).slice(4)) + 1}`;
}
