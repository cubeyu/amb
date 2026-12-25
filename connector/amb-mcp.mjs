// amb MCP 连接器：把 amb 代表层的「发单 / 收信 / 回执」暴露成 MCP tools，供任意 MCP 客户端（如 DSH、豆包工作）调用。
// 传输：默认 stdio（每行一个 JSON-RPC 2.0 消息，日志只写 stderr）；`--http` 或 AMB_MCP_TRANSPORT=http 时启动本机 Streamable HTTP 端点。
// 配置：AMB_HOME（身份与本地状态根目录，里面是 .amb/）、AMB_MAILBOX（信箱地址）。
// HTTP 配置：AMB_MCP_HOST（默认 127.0.0.1）、AMB_MCP_PORT（默认 8788）、AMB_MCP_TOKEN（可选 Bearer）。
// 安全边界：本进程只读写 AMB_HOME；私钥不出进程；sync 不带 runtime，收到的新单只进本地 inbox，不会自动执行。
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Store } from '../reference/store.mjs';
import { judge } from '../reference/relation.mjs';
import { send, confirmAndRun } from '../reference/agent.mjs';
import { register, sync, witness } from '../reference/mailbox.mjs';
import { inspectInvite } from '../reference/invite.mjs';
import { listFriendRequests, listFriendOutgoing } from '../reference/friends.mjs';
import { createInviteOnline, acceptInviteOnline, respondToFriendRequestOnline } from '../reference/friends-net.mjs';
import { writeQrPng, renderQrBlocks } from '../reference/qr.mjs';

const HOME = process.env.AMB_HOME || homedir();
const BASE = (process.env.AMB_MAILBOX || 'http://127.0.0.1:8799').replace(/\/+$/, '');
const MAX_CHAT_CHARS = 12000;
const DID_RE = /^did:amb:[A-Za-z0-9_-]{22}$/;
const ORDER_RE = /^[A-Za-z0-9_-]{4,64}$/;

function openStore() {
  const store = Store.open(HOME);
  if (!existsSync(store.cardPath)) {
    throw new Error(`AMB_HOME=${HOME} 还没有 amb 身份：请先运行 amb init / register / pair / grant`);
  }
  return store;
}

function briefReport(report) {
  // 报告里已经有 receiptDetails 的明文回复；这里原样返回，模型可直接读到。
  return report;
}

const tools = [
  {
    name: 'amb_status',
    description: '查看 amb 连接器状态：当前身份 DID、信箱地址、已配对助理、message.relay 授权是否可用、本地 inbox/outbox/receipts 与 message 资源版本。开始对话或排查投递前先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'amb_register',
    description: '把本机 amb 身份公钥登记到信箱（幂等）。首次使用或换信箱地址后调用一次。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'amb_send_message',
    description: '通过端到端加密信箱给已配对的对方个人助理发送一条聊天消息（scope=message.relay，ask.kind=chat）。发送后会尝试立即同步投递；若网络失败消息会留在 outbox，下次 amb_sync 重试。对方的回复不会立刻出现，需要稍后调用 amb_sync，回复正文在 report.receiptDetails。',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: '对方 DID，从 amb_status 的 peers 里取' },
        text: { type: 'string', minLength: 1, maxLength: MAX_CHAT_CHARS, description: '要发给对方助理的消息正文' },
      },
      required: ['to', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'amb_sync',
    description: '同步一次信箱：拉取密文并解密验签，把合法的聊天单放进本地 inbox（不自动执行），确认已处理的信，并投出 outbox 里待发的消息与 receipts 里待发的回执。对方已回复时，返回的 report.receiptDetails 里含回复正文与 rev。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'amb_inbox',
    description: '列出本地 inbox 中尚未回复/处理的聊天请求（含单号、发件人、消息正文、base）。用 amb_reply 回复对应单号。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'amb_reply',
    description: '回复本地 inbox 里的一张聊天单：执行 Runtime 生成 answer={reply}、推进 message 资源版本、签发回执并尝试立即投递。只接受 scope=message.relay 且 ask.kind=chat 的单。',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'inbox 里的单号，如 o-xxxx' },
        reply: { type: 'string', minLength: 1, maxLength: MAX_CHAT_CHARS, description: '要回复对方的正文' },
      },
      required: ['orderId', 'reply'],
      additionalProperties: false,
    },
  },
  {
    name: 'amb_witness',
    description: '查询某张单在信箱服务端的公开哈希见证链（deposited/fetched/replied 事件），用于核对投递与收取记录；不返回明文。',
    inputSchema: {
      type: 'object',
      properties: { orderId: { type: 'string', description: '单号，如 o-xxxx' } },
      required: ['orderId'],
      additionalProperties: false,
    },
  },
  {
    name: 'amb_invite_create',
    description: '生成一条一次性好友邀请链接和本地二维码 PNG（白底黑块，可扫码）。链接只含你的公开资料与签名，不含私钥；默认 24 小时有效、最多 7 天。生成后把 url 或 qrPngPath 发给想添加你的人；对方接受后你还需要调用 amb_sync 收到请求，再由本人 amb_friend_respond 同意，才真正成为好友。',
    inputSchema: {
      type: 'object',
      properties: { ttlSeconds: { type: 'integer', minimum: 60, maximum: 604800, description: '有效期秒数，默认 86400，最大 604800（7 天）' } },
      additionalProperties: false,
    },
  },
  {
    name: 'amb_invite_inspect',
    description: '只验签查看邀请链接或二维码指向的内容：显示邀请者姓名、DID、有效期；不发送任何请求、不添加联系人。链接格式错误、签名无效或过期时 ok=false 并带 code。',
    inputSchema: {
      type: 'object',
      properties: { link: { type: 'string', minLength: 1, maxLength: 4096, description: '完整邀请链接（#invite=...）或 ambinv1. token' } },
      required: ['link'],
      additionalProperties: false,
    },
  },
  {
    name: 'amb_invite_accept',
    description: '接受别人的邀请链接：向邀请者发送端到端加密的好友请求。必须先调用 amb_invite_inspect 并把姓名/DID 告知用户、得到用户明确同意，才传 confirm=true。仅当对方之后本人同意，双边才互为好友；不会自动授予 message.relay / calendar 等权限。',
    inputSchema: {
      type: 'object',
      properties: {
        link: { type: 'string', minLength: 1, maxLength: 4096, description: '完整邀请链接或 ambinv1. token' },
        confirm: { type: 'boolean', description: '用户已明确确认添加该邀请者为好友后传 true' },
      },
      required: ['link', 'confirm'],
      additionalProperties: false,
    },
  },
  {
    name: 'amb_friend_requests',
    description: '查看好友握手状态：incoming 是收到的好友请求（pending 才可表态），outgoing 是自己发出的邀请请求及其 accepted/declined/pending 状态。',
    inputSchema: {
      type: 'object',
      properties: { pendingOnly: { type: 'boolean', description: 'incoming 只列 pending' } },
      additionalProperties: false,
    },
  },
  {
    name: 'amb_friend_respond',
    description: '本人对一条收到的好友请求表态：decision=accept 才建立本地 friend 关系并发送 friend.accept，decline 只回拒绝。调用前先把对方姓名、DID、请求 id 给用户看并取得明确同意，才传 confirm=true。接受好友不会自动 grant 任何资源权限，仍需 amb_grant 或 CLI grant 显式授权。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', pattern: '^f-[A-Za-z0-9_-]{22}$', description: 'amb_friend_requests 的 incoming[].requestId，形如 f-xxxx' },
        decision: { type: 'string', enum: ['accept', 'decline'], description: '同意或拒绝' },
        confirm: { type: 'boolean', description: '用户已明确确认该决定后传 true' },
      },
      required: ['requestId', 'decision', 'confirm'],
      additionalProperties: false,
    },
  },
];

async function callTool(name, args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments 必须是对象');

  if (name === 'amb_status') {
    const store = Store.open(HOME);
    if (!existsSync(store.cardPath)) {
      return { ok: true, initialized: false, home: HOME, mailbox: BASE, hint: 'AMB_HOME 还没有 amb 身份：先运行 amb init / register / pair / grant' };
    }
    const me = store.identity();
    const peers = store.peers().map((p) => {
      const v = judge(store.ledger(), p.did, 'message.relay');
      return { did: p.did, name: p.card.name, messageRelay: { ok: v.ok, code: v.code || null } };
    });
    const inbox = store.list('inbox').map((o) => ({ order: o.order, from: o.from, scope: o.scope, kind: o.ask?.kind, text: o.ask?.text, base: o.base, needUser: !!o.needUser }));
    const outbox = store.list('outbox').map((o) => ({ order: o.order, to: o.to, scope: o.scope, base: o.base, kind: o.ask?.kind }));
    const receipts = store.list('receipts').map((r) => ({ order: r.order, to: r.to, scope: r.scope, ok: r.ok, rev: r.rev, answer: r.answer }));
    return {
      ok: true, initialized: true, home: HOME, mailbox: BASE, identity: { did: me.did, name: me.name }, messageRev: store.rev('message'), peers, inbox, outbox, receipts,
      friendRequests: listFriendRequests(store, { pendingOnly: true }), friendOutgoing: listFriendOutgoing(store),
    };
  }

  if (name === 'amb_register') {
    const store = openStore();
    const me = store.identity();
    const r = await register(store, BASE);
    return { ok: true, did: me.did, registered: !!r.ok };
  }

  if (name === 'amb_send_message') {
    if (typeof args.to !== 'string' || !DID_RE.test(args.to)) throw new Error('to 必须是 did:amb:... 形式的对端 DID');
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text 不能为空');
    if (args.text.length > MAX_CHAT_CHARS) throw new Error(`text 超过 ${MAX_CHAT_CHARS} 字符上限`);
    const store = openStore();
    if (!store.peer(args.to)) throw new Error(`未配对：${args.to}`);
    const order = send(store, args.to, 'message.relay', { kind: 'chat', text: args.text });
    try {
      const report = await sync(store, BASE, {});
      const pushErr = report.errors.some((e) => e.stage === 'push-order' && e.order === order.order);
      return { ok: true, order: order.order, base: order.base, queued: true, delivered: report.pushedOrders > 0 && !pushErr, report: briefReport(report) };
    } catch (e) {
      // 已落 outbox；不把网络失败伪装成发送失败，下次 sync 会重试投递。
      return { ok: true, order: order.order, base: order.base, queued: true, delivered: false, syncError: { code: e.code || 'E_SYNC', message: e.message } };
    }
  }

  if (name === 'amb_sync') {
    const store = openStore();
    const report = await sync(store, BASE, {});
    return { ok: report.errors.length === 0, report: briefReport(report), messageRev: store.rev('message') };
  }

  if (name === 'amb_inbox') {
    const store = openStore();
    const items = store.list('inbox').map((o) => ({ order: o.order, from: o.from, scope: o.scope, kind: o.ask?.kind, text: o.ask?.text, ask: o.ask, base: o.base, needUser: !!o.needUser }));
    return { ok: true, items };
  }

  if (name === 'amb_reply') {
    if (typeof args.orderId !== 'string' || !ORDER_RE.test(args.orderId)) throw new Error('orderId 格式不合法');
    if (typeof args.reply !== 'string' || !args.reply.trim()) throw new Error('reply 不能为空');
    if (args.reply.length > MAX_CHAT_CHARS) throw new Error(`reply 超过 ${MAX_CHAT_CHARS} 字符上限`);
    const store = openStore();
    const order = store.get('inbox', args.orderId);
    if (!order) throw new Error(`inbox 里没有 ${args.orderId}`);
    if (order.scope !== 'message.relay' || order.ask?.kind !== 'chat') throw new Error('amb_reply 只处理 message.relay 聊天单');
    const receipt = confirmAndRun(store, args.orderId, () => ({ reply: args.reply }));
    const summary = { order: receipt.order, to: receipt.to, scope: receipt.scope, ok: receipt.ok, rev: receipt.rev, answer: receipt.answer, at: receipt.at };
    try {
      const report = await sync(store, BASE, {});
      const pushErr = report.errors.some((e) => e.stage === 'push-receipt' && e.order === args.orderId);
      return { ok: true, order: args.orderId, rev: receipt.rev, queued: true, delivered: report.pushedReceipts > 0 && !pushErr, receipt: summary, report: briefReport(report), messageRev: store.rev('message') };
    } catch (e) {
      return { ok: true, order: args.orderId, rev: receipt.rev, queued: true, delivered: false, receipt: summary, syncError: { code: e.code || 'E_SYNC', message: e.message } };
    }
  }

  if (name === 'amb_witness') {
    if (typeof args.orderId !== 'string' || !ORDER_RE.test(args.orderId)) throw new Error('orderId 格式不合法');
    return { ok: true, ...(await witness(BASE, { orderId: args.orderId })) };
  }

  if (name === 'amb_invite_create') {
    if (args.ttlSeconds !== undefined && (!Number.isInteger(args.ttlSeconds) || args.ttlSeconds < 60 || args.ttlSeconds > 604800)) throw new Error('ttlSeconds 必须是 60..604800 的整数');
    const store = openStore();
    const r = await createInviteOnline(store, BASE, args.ttlSeconds !== undefined ? { ttlSeconds: args.ttlSeconds } : {});
    const qrPngPath = join(store.dir, 'invites', `${r.id}.png`);
    writeQrPng(r.url, qrPngPath);
    return { ...r, qrPngPath, qrText: renderQrBlocks(r.url), nextStep: '把 url 或 qrPngPath 发给对方；收到好友请求后运行 amb_sync / amb_friend_requests，再用 amb_friend_respond 由本人表态。' };
  }

  if (name === 'amb_invite_inspect') {
    if (typeof args.link !== 'string' || !args.link.trim() || args.link.length > 4096) throw new Error('link 必须是非空字符串且不超过 4096 字符');
    const r = inspectInvite(args.link.trim());
    if (r.ok) { const { invite, token, ...summary } = r; return summary; }
    return r;
  }

  if (name === 'amb_invite_accept') {
    if (typeof args.link !== 'string' || !args.link.trim() || args.link.length > 4096) throw new Error('link 必须是非空字符串且不超过 4096 字符');
    if (typeof args.confirm !== 'boolean') throw new Error('confirm 必须是布尔值');
    const insp = inspectInvite(args.link.trim());
    if (!insp.ok) return insp;
    if (!args.confirm) return { ok: false, code: 'NEED_USER_CONFIRM', id: insp.id, name: insp.name, did: insp.did, expiresAt: insp.expiresAt, message: '向用户展示姓名和 DID 并取得明确同意后，以 confirm=true 重试发送好友请求' };
    const store = openStore();
    return await acceptInviteOnline(store, BASE, args.link.trim());
  }

  if (name === 'amb_friend_requests') {
    if (args.pendingOnly !== undefined && typeof args.pendingOnly !== 'boolean') throw new Error('pendingOnly 必须是布尔值');
    const store = openStore();
    return { ok: true, incoming: listFriendRequests(store, { pendingOnly: args.pendingOnly === true }), outgoing: listFriendOutgoing(store) };
  }

  if (name === 'amb_friend_respond') {
    if (typeof args.requestId !== 'string' || !/^f-[A-Za-z0-9_-]{22}$/.test(args.requestId)) throw new Error('requestId 格式不合法');
    if (args.decision !== 'accept' && args.decision !== 'decline') throw new Error('decision 只能是 accept 或 decline');
    if (typeof args.confirm !== 'boolean') throw new Error('confirm 必须是布尔值');
    const store = openStore();
    const rec = store.get('friendRequests', args.requestId);
    if (!rec) throw new Error(`没有收到好友请求 ${args.requestId}`);
    if (!args.confirm) return { ok: false, code: 'NEED_USER_CONFIRM', requestId: args.requestId, from: rec.from, name: rec.name, status: rec.status, message: '请用户明确同意或拒绝后，以 confirm=true 重试' };
    return await respondToFriendRequestOnline(store, BASE, args.requestId, args.decision === 'accept');
  }

  throw new Error(`未知工具：${name}`);
}

function writeMessage(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function processMessage(msg) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const reply = (result) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id: msg.id, error: { code, message } });

  try {
    if (msg.method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : null;
      // 本连接器只用 tools 的基础能力，2025-06-18 足够；客户端请求较旧版本时回它自己的版本。
      const protocolVersion = requested && requested < '2025-06-18' ? requested : '2025-06-18';
      return reply({
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'amb-mailbox', version: '0.3.0' },
        instructions: 'amb 是点对点端到端加密信箱。加新好友：amb_invite_create 生成一次性链接/二维码 → 对方 amb_invite_accept（须本人确认）→ 自己 amb_sync 后看 amb_friend_requests → 本人 amb_friend_respond 同意 → 对方 amb_sync 后互为好友。接受好友不自动授权任何 scope，仍须显式 grant。消息：amb_status 查看已配对助理 DID；amb_send_message 发送，稍后 amb_sync 读取 report.receiptDetails；对方来信在 amb_inbox，用 amb_reply 回复。同步不会自动执行陌生请求。',
      });
    }
    if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') return null;
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({ tools });
    if (msg.method === 'resources/list') return reply({ resources: [] });
    if (msg.method === 'prompts/list') return reply({ prompts: [] });
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      const args = msg.params?.arguments ?? {};
      try {
        const result = await callTool(name, args);
        return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result, isError: false });
      } catch (e) {
        const errorResult = { ok: false, error: { code: e.code || 'E_TOOL', message: e.message } };
        return reply({ content: [{ type: 'text', text: JSON.stringify(errorResult, null, 2) }], structuredContent: errorResult, isError: true });
      }
    }
    return fail(-32601, `Method not found: ${msg.method}`);
  } catch (e) {
    return fail(-32603, e.message || 'Internal error');
  }
}

async function handle(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  const response = await processMessage(msg);
  if (response) writeMessage(response);
}

const httpMode = process.argv.includes('--http') || process.env.AMB_MCP_TRANSPORT === 'http';

if (httpMode) {
  const host = process.env.AMB_MCP_HOST || '127.0.0.1';
  const port = Number(process.env.AMB_MCP_PORT || 8788);
  const token = process.env.AMB_MCP_TOKEN || '';
  const MAX_HTTP_BODY = 1024 * 1024;
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
      if (pathname !== '/mcp') { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('amb MCP endpoint is /mcp'); return; }
      if (token && req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST' });
        res.end(JSON.stringify({ error: 'method not allowed; use POST /mcp' }));
        return;
      }
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > MAX_HTTP_BODY) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } }));
          return;
        }
      }
      let msg;
      try { msg = JSON.parse(body); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      let response;
      if (Array.isArray(msg)) {
        const responses = [];
        for (const item of msg) {
          const r = await processMessage(item);
          if (r) responses.push(r);
        }
        response = responses.length ? responses : null;
      } else {
        response = await processMessage(msg);
      }
      if (response === null) { res.writeHead(202); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(response));
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: e.message || 'Internal error' } }));
    }
  });
  server.listen(port, host, () => {
    console.error(`[amb-mcp] Streamable HTTP MCP listening at http://${host}:${port}/mcp (AMB_HOME=${HOME}, AMB_MAILBOX=${BASE})`);
  });
  server.on('error', (e) => { console.error('[amb-mcp] http server error', e); process.exit(1); });
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} else {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    chain = chain.then(() => handle(text)).catch((e) => { console.error('[amb-mcp] fatal', e); });
  });
  rl.on('close', () => { chain.finally(() => process.exit(0)); });
}
process.on('uncaughtException', (e) => { console.error('[amb-mcp] uncaught', e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.error('[amb-mcp] unhandled', e); process.exit(1); });
