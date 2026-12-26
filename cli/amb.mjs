#!/usr/bin/env node
// amb/1 命令行：操作 ~/.amb 目录，不跑 daemon。
//   amb init [--name 小布] [--home DIR]        建身份，打印 Agent Card（给对端）
//   amb card                                    打印自己的 Agent Card
//   amb pair <card.json>                        导入对端 Agent Card（本人核对后）
//   amb peers                                   列出已配对对端
//   amb relate <did> <type>                     设关系类型 partner/family/colleague/friend/stranger
//   amb grant <did> <scope>                     授权一个域
//   amb revoke <did> <scope>                    撤销一个域
//   amb send <did> <scope> '<ask-json>'         发单
//   amb inbox                                   列出收到的单（含 needUser 标记）
//   amb receive <order.json>                    收单（验签+判权+版本），结果落 inbox 或回执
//   amb confirm <order-id> '<answer-json>'      本人确认后执行（answer 由本人给）
//   amb run <order-id> -- <cmd...>              已授权的单交给 Runtime 命令执行，stdout 的 JSON 作为 answer
//   amb outbox                                  列出已发未回执的单
//   amb receipt <receipt.json>                  发送方收回执
//   amb ledger                                  打印账本
//   amb register [base-url]                     把 ed25519 公钥登记到 ClawBase 信箱（默认 AMB_MAILBOX 或 http://127.0.0.1:8799）
//   amb sync [base-url] [--runtime <cmd...>]    取信→解封→收单/执行→ack→投出 outbox 与回执
//   amb witness <order-id> [base-url]           查某单号的哈希见证链
//   amb invite [--ttl 86400] [--reason 理由] [--base URL] [--json]  生成签名邀请链接 + 二维码（默认 24h，最多 7 天）
//   amb invite-info <url|token>                  只验签查看邀请（姓名 / DID / 理由 / 是否过期）
//   amb invite-accept <url|token> --yes [--reason 附言] [--base URL]  同意加对方为好友（发 friend.request 并同步）
//   amb friend-code                              打印自己的公开好友码（已安装 amb 的人可直接凭码发请求）
//   amb friend-request <好友码> [--reason 理由] [--base URL]  凭公开好友码直接发请求并同步
//   amb friend-requests [--pending]              查看收到的好友请求
//   amb friend-outgoing                          查看自己发出的好友请求状态
//   amb friend-respond <requestId> --accept|--decline [--base URL]  本人表态并同步回执
//   amb demo                                    两个临时目录跑一遍完整往返
import { readFileSync } from 'node:fs';
import { Store } from '../reference/store.mjs';
import { send, receive, holdForUser, confirmAndRun, settleReceipt } from '../reference/agent.mjs';
import { fold, effective, CEILING } from '../reference/relation.mjs';
import { verifyCard } from '../reference/identity.mjs';
import { register, sync, witness } from '../reference/mailbox.mjs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { inspectInvite } from '../reference/invite.mjs';
import { encodeFriendCode } from '../reference/friend-code.mjs';
import { listFriendRequests, listFriendOutgoing } from '../reference/friends.mjs';
import { createInviteOnline, acceptInviteOnline, sendFriendRequestOnline, respondToFriendRequestOnline } from '../reference/friends-net.mjs';
import { writeQrPng, renderQrBlocks, renderQrAnsi } from '../reference/qr.mjs';

const HOME = process.env.AMB_HOME || process.env.USERPROFILE || process.env.HOME;
const [, , cmd, ...rest] = process.argv;
const out = (o) => console.log(JSON.stringify(o, null, 2));
const die = (m) => { console.error(m); process.exit(1); };
const J = (s) => { try { return JSON.parse(s); } catch { die(`不是合法 JSON：${s}`); } };
const flag = (args, name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const option = (args, name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (i + 1 >= args.length) die(`${name} 缺少参数值`);
  return args[i + 1];
};
const positionalArgs = (args, valueFlags = []) => {
  const vals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueFlags.includes(a)) {
      if (i + 1 >= args.length) die(`${a} 缺少参数值`);
      i++; continue;
    }
    if (a.startsWith('--')) continue;
    vals.push(a);
  }
  return vals;
};
const withReason = (o) => (o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, 'note') && !Object.prototype.hasOwnProperty.call(o, 'reason'))
  ? { ...o, reason: o.note } : o;
const baseOf = (args) => flag(args, '--base') || process.env.AMB_INVITE_BASE || process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';

async function main() {
  const store = cmd === 'init' ? null : Store.open(HOME);
  switch (cmd) {
    case 'init': {
      const i = rest.indexOf('--name'); const name = i >= 0 ? rest[i + 1] : 'me';
      const h = rest.indexOf('--home'); const home = h >= 0 ? rest[h + 1] : HOME;
      const s = Store.open(home); const id = s.identity(name);
      out(id.card); return;
    }
    case 'card': out(store.identity().card); return;
    case 'pair': {
      if (!rest[0]) die('用法：amb pair <card.json>');
      const card = J(readFileSync(rest[0], 'utf8'));
      if (!verifyCard(card)) die('对端 Agent Card 自签名无效');
      out({ paired: store.addPeer(card), name: card.name }); return;
    }
    case 'peers': out(store.peers().map((p) => ({ did: p.did, name: p.name }))); return;
    case 'relate': case 'grant': case 'revoke': {
      const [did, x] = rest; if (!did || !x) die(`用法：amb ${cmd} <did> <${cmd === 'relate' ? 'type' : 'scope'}>`);
      if (cmd === 'relate') { if (!CEILING[x]) die(`关系类型只能是 ${Object.keys(CEILING).join('/')}`); out(store.appendLedger(did, 'relation', { type: x, confirmedBy: '本人' })); }
      else out(store.appendLedger(did, cmd, { scope: x, confirmedBy: '本人' }));
      return;
    }
    case 'ledger': out(store.ledger()); return;
    case 'whoami': {
      const me = store.identity(); const f = fold(store.ledger()).get(me.did);
      out({ did: me.did, name: me.name }); return;
    }
    case 'send': {
      const [did, scope, ask] = rest; if (!did || !scope || !ask) die('用法：amb send <did> <scope> \'<ask-json>\'');
      out(send(store, did, scope, J(ask))); return;
    }
    case 'receive': {
      if (!rest[0]) die('用法：amb receive <order.json>');
      const order = J(readFileSync(rest[0], 'utf8'));
      const r = receive(store, order);
      if (r.code === 'NEED_USER_CONFIRM') { const h = holdForUser(store, order); out({ ...r, held: h.held }); return; }
      out(r); return;
    }
    case 'inbox': out(store.list('inbox')); return;
    case 'outbox': out(store.list('outbox')); return;
    case 'confirm': {
      const [id, answer] = rest; if (!id || !answer) die('用法：amb confirm <order-id> \'<answer-json>\'');
      out(confirmAndRun(store, id, () => J(answer))); return;
    }
    case 'run': {
      const i = rest.indexOf('--'); if (i < 0) die('用法：amb run <order-id> -- <cmd...>');
      const [id] = rest; const argv = rest.slice(i + 1);
      const order = store.get('inbox', id); if (!order) die(`inbox 里没有 ${id}`);
      out(confirmAndRun(store, id, (ask) => {
        const stdout = execFileSync(argv[0], argv.slice(1), { input: JSON.stringify(ask), encoding: 'utf8' });
        return stdout.trim() ? JSON.parse(stdout) : {};
      })); return;
    }
    case 'receipt': {
      if (!rest[0]) die('用法：amb receipt <receipt.json>');
      out(settleReceipt(store, J(readFileSync(rest[0], 'utf8')))); return;
    }
    case 'register': {
      const base = rest[0] || process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
      out(await register(store, base)); return;
    }
    case 'sync': {
      const i = rest.indexOf('--runtime');
      const positional = i >= 0 ? rest.slice(0, i) : rest;
      const base = positional[0] || process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
      let runtime;
      if (i >= 0) {
        const argv = rest.slice(i + 1);
        if (!argv.length) die('用法：amb sync [base-url] --runtime <cmd...>');
        runtime = (ask) => {
          const stdout = execFileSync(argv[0], argv.slice(1), { input: JSON.stringify(ask), encoding: 'utf8' });
          return stdout.trim() ? JSON.parse(stdout) : {};
        };
      }
      const report = await sync(store, base, runtime ? { runtime } : {});
      if (Array.isArray(report.friendRequests)) report.friendRequests = report.friendRequests.map(withReason);
      out(report); return;
    }
    case 'witness': {
      if (!rest[0]) die('用法：amb witness <order-id> [base-url]');
      const base = rest[1] || process.env.AMB_MAILBOX || 'http://127.0.0.1:8799';
      out(await witness(base, { orderId: rest[0] })); return;
    }
    case 'invite': {
      const ttlRaw = flag(rest, '--ttl');
      const ttlSeconds = ttlRaw === undefined ? undefined : Number(ttlRaw);
      if (ttlRaw !== undefined && !Number.isInteger(ttlSeconds)) die('用法：amb invite [--ttl 秒数] [--base URL] [--json]');
      const reason = option(rest, '--reason');
      const opts = {};
      if (ttlSeconds !== undefined) opts.ttlSeconds = ttlSeconds;
      if (reason !== undefined) opts.reason = reason;
      const r = await createInviteOnline(store, baseOf(rest), opts);
      const png = join(store.dir, 'invites', `${r.id}.png`);
      writeQrPng(r.url, png);
      const result = { ...r, qrPngPath: png };
      if (process.stdout.isTTY && !rest.includes('--json')) {
        console.log(`邀请：${r.name}（${r.did}）`);
        if (r.reason) console.log(`邀请理由：${r.reason}`);
        console.log(`有效期至：${r.expiresAt}（一次性使用）`);
        console.log(r.url);
        console.log(renderQrAnsi(r.url));
        console.log(`二维码图片：${png}`);
      } else out({ ...result, qrText: renderQrBlocks(r.url) });
      return;
    }
    case 'invite-info': {
      if (!rest[0]) die('用法：amb invite-info <邀请链接或 token>');
      const r = inspectInvite(rest[0]);
      if (r.ok) { const { invite, token, ...summary } = r; out(summary); }
      else out(r);
      return;
    }
    case 'invite-accept': {
      const input = positionalArgs(rest, ['--base', '--reason'])[0];
      if (!input) die('用法：amb invite-accept <邀请链接或 token> --yes [--base URL]');
      const reason = option(rest, '--reason');
      const insp = inspectInvite(input);
      if (!insp.ok) die(`${insp.code}: ${insp.message}`);
      if (!rest.includes('--yes')) { out({ ok: false, code: 'NEED_USER_CONFIRM', name: insp.name, did: insp.did, reason: insp.reason, expiresAt: insp.expiresAt, message: '请向用户展示邀请者姓名、DID 和邀请理由并取得确认；加 --yes 才发送好友请求' }); return; }
      out(await acceptInviteOnline(store, baseOf(rest), input, reason !== undefined ? { note: reason } : {})); return;
    }
    case 'friend-code': {
      const me = store.identity();
      out({ ok: true, name: me.name, did: me.did, friendCode: encodeFriendCode(me.card) }); return;
    }
    case 'friend-request': {
      const code = positionalArgs(rest, ['--base', '--reason'])[0];
      if (!code) die('用法：amb friend-request <好友码> [--reason 理由] [--base URL]');
      const reason = option(rest, '--reason');
      out(withReason(await sendFriendRequestOnline(store, baseOf(rest), code, reason !== undefined ? { note: reason } : {}))); return;
    }
    case 'friend-requests': out(listFriendRequests(store, { pendingOnly: rest.includes('--pending') }).map(withReason)); return;
    case 'friend-outgoing': out(listFriendOutgoing(store).map(withReason)); return;
    case 'friend-respond': {
      const requestId = positionalArgs(rest, ['--base'])[0];
      const accept = rest.includes('--accept');
      const decline = rest.includes('--decline');
      if (!requestId || accept === decline) die('用法：amb friend-respond <requestId> --accept|--decline [--base URL]');
      out(withReason(await respondToFriendRequestOnline(store, baseOf(rest), requestId, accept))); return;
    }
    case 'demo': return demo();
    default: die(readFileSync(new URL('./USAGE.txt', import.meta.url), 'utf8'));
  }
}

/** demo：两个临时 ~/.amb，B 向 A 查周末空闲，A 已授权 → 自动执行；再来一张 plan.confirm → 停下等本人。 */
async function demo() {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const homeA = mkdtempSync(join(tmpdir(), 'amb-demo-A-')), homeB = mkdtempSync(join(tmpdir(), 'amb-demo-B-'));
  try {
    const A = Store.open(homeA), B = Store.open(homeB);
    const a = A.identity('小布'), b = B.identity('豆包');
    A.addPeer(b.card); B.addPeer(a.card);
    A.appendLedger(b.did, 'relation', { type: 'colleague', confirmedBy: '小布本人' });
    A.appendLedger(b.did, 'grant', { scope: 'calendar.free_busy', confirmedBy: '小布本人' });

    const o1 = send(B, a.did, 'calendar.free_busy', { kind: 'free_busy', range: ['周六', '周日'] });
    console.log('① 豆包 → 小布  calendar.free_busy  base=' + o1.base);
    const r1 = receive(A, o1);
    console.log('   小布验签判权：', r1.accept ? '已授权，直接执行' : JSON.stringify(r1));
    const rec1 = confirmAndRun(A, o1.order, (ask) => ({ free: ['周六上午'], range: ask.range }));
    console.log('   小布回执：ok=' + rec1.ok + ' rev=' + rec1.rev + ' answer=' + JSON.stringify(rec1.answer));
    console.log('   豆包收回执：', JSON.stringify(settleReceipt(B, rec1)));

    A.appendLedger(b.did, 'relation', { type: 'partner', confirmedBy: '小布本人' });
    const o2 = send(B, a.did, 'plan.confirm', { kind: 'confirm', plan: '周六上午爬山' });
    const r2 = receive(A, o2);
    holdForUser(A, o2);
    console.log('② 豆包 → 小布  plan.confirm（partner 且预授权也不行）');
    console.log('   小布：', r2.code, '→ 挂起等本人确认');
    const rec2 = confirmAndRun(A, o2.order, () => ({ confirmed: true }));
    console.log('   本人确认后执行：ok=' + rec2.ok + ' rev=' + rec2.rev);
    console.log('   豆包收回执：', JSON.stringify(settleReceipt(B, rec2)));
  } finally {
    rmSync(homeA, { recursive: true, force: true }); rmSync(homeB, { recursive: true, force: true });
  }
}

main().catch((e) => die(e.stack || String(e)));
