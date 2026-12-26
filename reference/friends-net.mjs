// 好友握手的网络编排：先生成并落盘签名控制消息，再登记公钥并同步信箱。
// 纯协议状态机在 friends.mjs；这里只把「本人已经同意」的动作接上网络。
import { register, sync } from './mailbox.mjs';
import { acceptInvite, respondToFriendRequest, sendFriendRequest } from './friends.mjs';
import { createInvite } from './invite.mjs';

/** 生成邀请前先把自己的公钥登记到信箱：否则对方连 friend.request 都投不进来。 */
export async function createInviteOnline(store, base, opts = {}) {
  if (!base) { const e = new Error('缺少信箱/邀请基地址'); e.code = 'E_BASE'; throw e; }
  await register(store, base);
  return createInvite(store, { ...opts, base });
}

export async function acceptInviteOnline(store, base, input, { note } = {}) {
  if (!base) { const e = new Error('缺少信箱/邀请基地址'); e.code = 'E_BASE'; throw e; }
  const queued = acceptInvite(store, input, { note });
  if (queued.alreadyContact) return { ...queued, pushed: false };
  await register(store, base);
  const report = await sync(store, base);
  return { ...queued, pushed: true, sync: report };
}

/** 凭公开好友码直接发请求：先落 friendOutgoing/friendOutbox，再登记公钥并同步信箱；失败时队列保留可重试。 */
export async function sendFriendRequestOnline(store, base, friendCode, { note } = {}) {
  if (!base) { const e = new Error('缺少信箱基地址'); e.code = 'E_BASE'; throw e; }
  const queued = sendFriendRequest(store, friendCode, { note });
  if (queued.alreadyContact) return { ...queued, pushed: false };
  await register(store, base);
  const report = await sync(store, base);
  return { ...queued, pushed: true, sync: report };
}

export async function respondToFriendRequestOnline(store, base, requestId, accept) {
  if (!base) { const e = new Error('缺少信箱基地址'); e.code = 'E_BASE'; throw e; }
  const response = respondToFriendRequest(store, requestId, accept);
  await register(store, base);
  const report = await sync(store, base);
  return { ...response, pushed: true, sync: report };
}
