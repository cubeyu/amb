// amb/1 远程信箱客户端（阶段二）：把单据 / 回执端到端加密后交给 ClawBase 的密文信箱中转。
// 信箱只看得见路由头（kind/orderId/scope/收发方 did）与哈希；明文只在两端代表层出现。
// 传输语义是「至少一次」：sent.json 记下已投信箱 id，重跑 sync 不会重复投同一张单 / 同一张回执。
import { createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seal, open, b64u, unb64u } from './envelope.mjs';
import { canonical, signDetached, verifyCard } from './identity.mjs';
import { receive, holdForUser, confirmAndRun, settleReceipt } from './agent.mjs';
import { Store } from './store.mjs';
import { handleFriendRequest, handleFriendDecision, FRIEND_SCOPE, FRIEND_KINDS } from './friends.mjs';

export const MAILBOX_MAX_PLAIN = 64 * 1024;
const nowSec = () => Math.floor(Date.now() / 1000);

function signRaw(text, privPkcs8) {
  return b64u(sign(null, Buffer.from(text, 'utf8'), createPrivateKey({ key: privPkcs8, format: 'der', type: 'pkcs8' })));
}

async function call(base, path, init, { retries = 0 } = {}) {
  const root = String(base).replace(/\/+$/, '');
  let res;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await fetch(root + path, { ...init, signal: AbortSignal.timeout(30000) });
      break;
    } catch (e) {
      // 长时间 runtime 执行后，复用的 keep-alive 连接可能已被服务端关掉；只对幂等调用重试。
      if (attempt < retries) { await new Promise((r) => setTimeout(r, 500)); continue; }
      const err = new Error(`信箱不可达 ${root}${path}：${e.message}`);
      err.code = 'E_NET';
      throw err;
    }
  }
  let j;
  try { j = await res.json(); } catch { throw new Error(`信箱返回非 JSON（HTTP ${res.status}）`); }
  if (!res.ok || j.ok === false) {
    const e = new Error(`${j.error || 'E_HTTP'}: ${j.message || res.status}`);
    e.code = j.error; e.status = res.status;
    throw e;
  }
  return j;
}

/** 登记自己的 ed25519 公钥（自证持有私钥；幂等）。 */
export async function register(store, base) {
  const me = store.identity();
  const ts = nowSec();
  const body = { amb: 1, did: me.did, publicKey: b64u(me.pubRaw), ts };
  body.sig = signDetached(body, me.privPkcs8);
  return call(base, '/api/amb/identity', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/** 取出自己未确认的信（密文信封），不改变服务器状态。 */
export async function fetchInbox(store, base) {
  const me = store.identity();
  const ts = nowSec();
  const sig = signRaw(`amb1/inbox?did=${me.did}&ts=${ts}`, me.privPkcs8);
  const q = new URLSearchParams({ did: me.did, ts: String(ts), sig });
  const j = await call(base, `/api/amb/mailbox?${q}`, { method: 'GET' }, { retries: 2 });
  return j.items || [];
}

/** 确认已处理哪些信（幂等）；服务器标 fetched 并记 fetched 见证。 */
export async function ack(store, base, ids) {
  if (!ids.length) return { ok: true, acked: 0 };
  const me = store.identity();
  const ts = nowSec();
  const sig = signRaw(canonical({ amb: 1, op: 'ack', did: me.did, ts, ids: [...ids].sort() }), me.privPkcs8);
  return call(base, '/api/amb/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ did: me.did, ts, ids, sig }) }, { retries: 2 });
}

async function depositWithCard(store, base, recipientDid, kind, orderId, scope, card, bodyObj) {
  const me = store.identity();
  if (!verifyCard(card) || card.did !== recipientDid) throw new Error(`对端 ${recipientDid} 的 Agent Card 无效`);
  if (!card.boxKey) throw new Error(`对端 ${recipientDid} 的 Agent Card 没有 boxKey，请让对端用新版重新 init 并重新交换卡片`);
  const pt = Buffer.from(typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), 'utf8');
  if (pt.length > MAILBOX_MAX_PLAIN) throw new Error(`明文超过 ${MAILBOX_MAX_PLAIN} 字节上限`);
  const env = seal(card.boxKey, pt);
  const ts = nowSec();
  const body = { amb: 1, senderDid: me.did, recipientDid, kind, orderId, scope, ts, ciphertext: b64u(env) };
  body.sig = signDetached(body, me.privPkcs8);
  const j = await call(base, '/api/amb/mailbox', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { ...j, size: env.length };
}

/** 用对端 Agent Card 里的 X25519 公钥封信并投递。bodyObj 可以是对象或字符串。 */
export async function deposit(store, base, recipientDid, kind, orderId, scope, bodyObj) {
  const peer = store.peer(recipientDid);
  if (!peer) throw new Error(`未配对：${recipientDid}`);
  return depositWithCard(store, base, recipientDid, kind, orderId, scope, peer.card, bodyObj);
}

/** 尚未把对方加入 peers 时（好友请求 / 回复）使用已验签的邀请内 Agent Card 投递。 */
export async function depositCard(store, base, recipientDid, kind, orderId, scope, card, bodyObj) {
  return depositWithCard(store, base, recipientDid, kind, orderId, scope, card, bodyObj);
}

/** 查某个单号的哈希见证链。 */
export async function witness(base, { orderId, id } = {}) {
  const q = new URLSearchParams(orderId ? { orderId } : { id: id || '' });
  return call(base, `/api/amb/witness?${q}`, { method: 'GET' });
}

function readSent(store) {
  const p = join(store.dir, 'sent.json');
  if (!existsSync(p)) return {};
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; }
}
function writeSent(store, sent) {
  writeFileSync(join(store.dir, 'sent.json'), JSON.stringify(sent, null, 2));
}

/**
 * 一次同步：取信 → 解封 → 交代表层（收单 / 执行 / 收回执）→ ack → 投出 outbox 尚未投的单与 receipts 里尚未投的回执。
 * runtime 可选：(ask, base) => answer 的同步函数；只在单据已通过验签判权（accept）时调用。
 * NEED_USER_CONFIRM 的单只挂起，不会调用 runtime。
 */
export async function sync(store, base, { runtime } = {}) {
  const me = store.identity();
  const report = {
    fetched: 0, opened: 0, acked: 0, accepted: [], held: [], rejected: [], executed: [],
    receipts: [], receiptDetails: [], alreadyHandled: [], pushedOrders: 0, pushedReceipts: 0, pushedFriend: 0,
    friends: [], friendRequests: [], friendRejected: [], friendErrors: [], errors: [],
  };

  const items = await fetchInbox(store, base);
  report.fetched = items.length;
  const ackIds = [];

  for (const item of items) {
    try {
      if (item.senderDid === me.did) throw new Error('信箱里出现了自己发的信，拒收');
      const pt = open(me.boxPriv, unb64u(item.ciphertext));
      const obj = JSON.parse(pt.toString('utf8'));
      report.opened++;
      // 路由头必须与密文内签名对象一致，否则可能是被换了信封头
      if (obj.amb !== 1 || obj.order !== item.orderId || obj.scope !== item.scope) throw new Error('路由头与密文内容不一致');
      if (item.kind === 'order') {
        if (obj.from !== item.senderDid || obj.to !== me.did) throw new Error('密文里的收 / 发件人与信封头不一致');
        // at-least-once：上次可能已执行并签了回执，但 ack 前网络断了。已有回执就不再执行 runtime。
        if (store.get('receipts', obj.order)) {
          ackIds.push(item.id); report.alreadyHandled.push(obj.order); continue;
        }
        const r = receive(store, obj);
        if (r.code === 'NEED_USER_CONFIRM') {
          holdForUser(store, obj);
          ackIds.push(item.id); report.held.push(obj.order);
        } else if (r.accept) {
          ackIds.push(item.id); report.accepted.push(obj.order);
          if (runtime) {
            try {
              const rec = confirmAndRun(store, obj.order, runtime);
              report.executed.push({ order: obj.order, ok: rec.ok, rev: rec.rev });
            } catch (e) {
              report.errors.push({ id: item.id, order: obj.order, stage: 'runtime', message: e.message });
            }
          }
        } else if (r.code === 'E_SIG') {
          report.errors.push({ id: item.id, stage: 'receive', code: r.code, message: r.next });
        } else {
          // 已写拒绝回执（E_STALE / E_DEADLINE / E_FORWARD 等）；可以 ack
          ackIds.push(item.id);
          report.rejected.push({ order: obj.order, code: r.code, receipt: !!r.receipt });
        }
      } else if (item.kind === 'receipt') {
        if (obj.by !== item.senderDid || obj.to !== me.did) throw new Error('回执里的签名人与信封头不一致');
        const v = settleReceipt(store, obj);
        if (v.ok) {
          ackIds.push(item.id); report.receipts.push(obj.order);
          report.receiptDetails.push({ order: obj.order, by: obj.by, ok: obj.ok, rev: obj.rev, answer: obj.answer, at: obj.at, ...(obj.ok ? {} : { code: obj.code, next: obj.next }) });
        }
        else report.errors.push({ id: item.id, order: obj.order, stage: 'receipt', code: v.code, message: v.next });
      } else if (FRIEND_KINDS.includes(item.kind)) {
        if (obj.kind !== item.kind || obj.from !== item.senderDid || obj.to !== me.did || item.scope !== FRIEND_SCOPE) throw new Error('好友消息与信封头不一致');
        const r = item.kind === 'friend.request' ? handleFriendRequest(store, obj, me) : handleFriendDecision(store, obj, me);
        ackIds.push(item.id); // 已验签的好友控制消息无论同意/拒绝/过期都消费掉，避免毒消息卡信箱
        if (!r.ok) report.friendRejected.push({ id: item.id, kind: item.kind, requestId: obj.requestId || obj.id || null, code: r.code, message: r.message });
        else if (item.kind === 'friend.request') report.friendRequests.push(r);
        else report.friends.push(r);
      } else {
        throw new Error(`未知信件类型：${item.kind}`);
      }
    } catch (e) {
      // 解不开 / 验不过的信不 ack，保留在信箱里等人工排查；明文绝不落进回执或报告
      report.errors.push({ id: item.id, stage: 'open', message: e.message });
    }
  }

  if (ackIds.length) {
    const a = await ack(store, base, ackIds);
    report.acked = a.acked ?? 0;
  }

  // 投出 outbox 里尚未投递的单
  const sent = readSent(store);
  for (const order of store.list('outbox')) {
    const key = `order:${order.order}`;
    if (sent[key]) continue;
    try {
      const r = await deposit(store, base, order.to, 'order', order.order, order.scope, order);
      sent[key] = r.id; writeSent(store, sent);
      report.pushedOrders++;
    } catch (e) {
      report.errors.push({ stage: 'push-order', order: order.order, code: e.code, message: e.message });
    }
  }

  // 投出好友握手控制消息（friend.request / friend.accept / friend.decline）；邀请内 card 即可加密，不必先配对。
  for (const f of store.list('friendOutbox')) {
    const key = `friend:${f.order}`;
    if (sent[key]) continue;
    try {
      const r = await depositCard(store, base, f.to, f.kind, f.order, f.scope, f.toCard, f.body);
      sent[key] = r.id; writeSent(store, sent);
      store.settle('friendOutbox', f.order);
      report.pushedFriend++;
    } catch (e) {
      report.errors.push({ stage: 'push-friend', order: f.order, kind: f.kind, code: e.code, message: e.message });
    }
  }

  // 投出本代表层签发的回执（含 ok:false 的拒绝回执）。回执长期留在 receipts/，sent.json 防重投。
  for (const r of store.list('receipts')) {
    if (r.by !== me.did || !r.to || !r.scope) continue;
    const key = `receipt:${r.order}`;
    if (sent[key]) continue;
    try {
      const res = await deposit(store, base, r.to, 'receipt', r.order, r.scope, r);
      sent[key] = res.id; writeSent(store, sent);
      report.pushedReceipts++;
    } catch (e) {
      report.errors.push({ stage: 'push-receipt', order: r.order, code: e.code, message: e.message });
    }
  }

  return report;
}

export { Store };
