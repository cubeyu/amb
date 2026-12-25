// amb/1 关系账本与授权判定（原理 §3、§6；SPEC §3、§7）
// 关系 = (type, ceiling, granted[], revoked[])；有效授权 = ceiling(type) ∩ granted − revoked
// 账本只追加；revoked 永不删除，所以永远能回答「当时他有没有权限」。

export const CEILING = {
  partner:   ['calendar.free_busy', 'todo.shared', 'plan.propose', 'plan.confirm', 'message.relay', 'presence.online'],
  family:    ['calendar.free_busy', 'todo.shared', 'plan.propose', 'presence.online'],
  colleague: ['calendar.free_busy', 'todo.shared', 'plan.propose'],
  friend:    ['calendar.free_busy', 'message.relay'],
  stranger:  ['presence.online'],
};
/** I3：高风险动作永远需要本人当次确认，任何关系类型都不能预先授予。 */
export const HIGH_RISK = new Set(['plan.confirm']);

/** 新建一本空账本（本地 JSON，只追加）。 */
export function emptyLedger() {
  return { amb: 1, entries: [] };
}

/** 追加一条记录；seq 单调递增，不可改历史。 */
export function append(ledger, peer, act, fields = {}) {
  const seq = ledger.entries.length ? ledger.entries[ledger.entries.length - 1].seq + 1 : 1;
  ledger.entries.push({ amb: 1, seq, at: new Date().toISOString(), peer, act, ...fields });
  return ledger;
}

/** 把账本折叠成每个对端的关系状态。 */
export function fold(ledger) {
  const rel = new Map();
  for (const e of ledger.entries) {
    const r = rel.get(e.peer) || { type: 'stranger', granted: new Set(), revoked: new Set() };
    if (e.act === 'relation') { r.type = e.type; }
    if (e.act === 'grant') { r.granted.add(e.scope); r.revoked.delete(e.scope); }
    if (e.act === 'revoke') { r.revoked.add(e.scope); }
    rel.set(e.peer, r);
  }
  return rel;
}

/** 有效授权 = ceiling(type) ∩ granted − revoked。 */
export function effective(type, granted, revoked) {
  const c = new Set(ceilingOf(type));
  const out = new Set();
  for (const s of granted) if (c.has(s) && !revoked.has(s)) out.add(s);
  return out;
}

/** 关系类型 → 该类型的域上限；未知类型按最严处理（空）。 */
export function ceilingOf(type) {
  return CEILING[type] || [];
}

/**
 * SPEC §7 第 3–5 步，任一步拒绝即终止。
 *  3. 关系存在且未撤销？        → 否则 E_NO_RELATION
 *  4. scope 在该关系的域上限内？ → 否则 E_SCOPE
 *  5. 本人已当次授权？          → 否则 NEED_USER_CONFIRM（不是错误，是待办）
 * @returns {{ok:true}|{ok:false, code:'E_NO_RELATION'|'E_SCOPE'|'NEED_USER_CONFIRM', askUser?:boolean}}
 */
export function judge(ledger, peer, scope) {
  const rel = fold(ledger).get(peer);
  if (!rel) return { ok: false, code: 'E_NO_RELATION' };
  if (!ceilingOf(rel.type).includes(scope)) return { ok: false, code: 'E_SCOPE' };
  const eff = effective(rel.type, rel.granted, rel.revoked);
  if (!eff.has(scope)) return { ok: false, code: 'NEED_USER_CONFIRM', askUser: true };
  // I3：高风险动作即使有授权也要本人当次确认
  if (HIGH_RISK.has(scope)) return { ok: false, code: 'NEED_USER_CONFIRM', askUser: true };
  return { ok: true };
}

/** 本人确认后把授权写进账本（代表层不能自造 confirmedBy）。 */
export function confirmGrant(ledger, peer, scope, who) {
  return append(ledger, peer, 'grant', { scope, confirmedBy: who });
}

/** 本人确认关系类型。 */
export function setRelation(ledger, peer, type, who) {
  return append(ledger, peer, 'relation', { type, confirmedBy: who });
}
