// 可重复的真实往返：DSH MCP 连接器（stdio）→ 生产/指定密文信箱 → 豆包 CLI 助理 → 回执回 DSH。
// 用法：
//   node connector/e2e-live.mjs --base https://<mailbox-host> [--text "测试消息"] [--dsh <home>] [--doubao <home>]
// 需要：DSH 与豆包两侧已 init/register/pair/relate/grant；豆包 CLI 已登录。
// 输出只包含状态摘要，不打印私钥或明文信封。
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..');
const connector = join(here, 'amb-mcp.mjs');
const cli = join(repoRoot, 'cli', 'amb.mjs');
const adapter = join(repoRoot, 'adapters', 'doubao.mjs');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const k = argv[i].slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[k] = v;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const base = String(args.base || process.env.AMB_MAILBOX || '').replace(/\/+$/, '');
const dshHome = args.dsh || process.env.AMB_E2E_DSH_HOME || join(homedir(), '.amb-e2e', 'dsh');
const doubaoHome = args.doubao || process.env.AMB_E2E_DOUBAO_HOME || join(homedir(), '.amb-e2e', 'doubao');
const text = String(args.text || `来自 DSH 个人助理的连通性测试 ${new Date().toISOString()}，请简短回复。`);

function fail(message) {
  console.error('E2E FAIL: ' + message);
  process.exit(1);
}
if (!base) fail('缺少 --base 或 AMB_MAILBOX');
if (!existsSync(join(dshHome, '.amb', 'agent-card.json'))) fail(`DSH 身份不存在：${dshHome}`);
if (!existsSync(join(doubaoHome, '.amb', 'agent-card.json'))) fail(`豆包身份不存在：${doubaoHome}`);

function mcpClient() {
  const child = spawn(process.execPath, [connector], {
    cwd: repoRoot,
    env: { ...process.env, AMB_HOME: dshHome, AMB_MAILBOX: base },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += String(d); });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    const p = pending.get(msg.id);
    if (p) { pending.delete(msg.id); p.resolve(msg); }
  });
  child.once('exit', (code) => {
    for (const p of pending.values()) p.reject(new Error(`MCP server exited ${code}: ${stderr.slice(0, 500)}`));
    pending.clear();
  });
  const rpc = (method, params, timeoutMs = 120000) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP timeout: ${method}`)); }, timeoutMs);
    pending.set(id, {
      resolve: (msg) => { clearTimeout(timer); resolve(msg); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return { child, rpc };
}

const { child, rpc } = mcpClient();
let exitCode = 0;
try {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'amb-live-e2e', version: '1' },
  }, 30000);
  if (init.error) throw new Error('initialize: ' + JSON.stringify(init.error));
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const listed = await rpc('tools/list', {}, 30000);
  const names = (listed.result?.tools || []).map((t) => t.name);
  const expected = ['amb_status', 'amb_register', 'amb_send_message', 'amb_sync', 'amb_inbox', 'amb_reply', 'amb_witness'];
  for (const n of expected) if (!names.includes(n)) throw new Error(`缺少 MCP 工具：${n}`);

  async function tool(name, arguments_ = {}) {
    const r = await rpc('tools/call', { name, arguments: arguments_ }, 120000);
    if (r.error) throw new Error(`${name}: ${JSON.stringify(r.error)}`);
    const result = r.result?.structuredContent ?? JSON.parse(r.result?.content?.[0]?.text || '{}');
    if (r.result?.isError || result.ok === false) throw new Error(`${name}: ${JSON.stringify(result).slice(0, 500)}`);
    return result;
  }

  const before = await tool('amb_status');
  if (!before.initialized) throw new Error('DSH 连接器尚未初始化身份');
  const peer = (before.peers || []).find((p) => p.messageRelay?.ok);
  if (!peer) throw new Error('没有已授权的 message.relay 对端');
  const revNum = (s) => Number(String(s || '').replace(/^rev-/, ''));
  const revBefore = revNum(before.messageRev);
  if (!Number.isFinite(revBefore)) throw new Error(`无法解析 messageRev：${before.messageRev}`);

  const sent = await tool('amb_send_message', { to: peer.did, text });
  if (!sent.delivered) throw new Error(`投递未完成：${JSON.stringify(sent).slice(0, 500)}`);
  const order = sent.order;

  const out = execFileSync(process.execPath, [cli, 'sync', '--runtime', process.execPath, adapter], {
    cwd: repoRoot,
    env: { ...process.env, AMB_HOME: doubaoHome, AMB_MAILBOX: base },
    encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  let report;
  try { report = JSON.parse(out); } catch { throw new Error('豆包 sync 输出不是 JSON：' + out.slice(0, 300)); }
  if (report.errors?.length) throw new Error('豆包 sync 报错：' + JSON.stringify(report.errors).slice(0, 800));
  if (!report.executed?.some((e) => e.order === order)) {
    if (!report.alreadyHandled?.includes(order)) {
      throw new Error(`豆包未执行该单：${JSON.stringify({ accepted: report.accepted, held: report.held, rejected: report.rejected }).slice(0, 500)}`);
    }
  }

  let receipt = null;
  let after = null;
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    after = await tool('amb_sync');
    receipt = (after.report?.receiptDetails || []).find((r) => r.order === order);
    if (receipt) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!receipt) throw new Error('90 秒内未收回回执');
  if (!receipt.ok) throw new Error('回执 ok=false：' + JSON.stringify(receipt).slice(0, 500));
  const reply = receipt.answer?.reply;
  if (typeof reply !== 'string' || !reply.trim()) throw new Error('回执缺少 reply 正文');
  const revAfter = revNum(after.messageRev);
  if (!Number.isFinite(revAfter) || revAfter <= revBefore) throw new Error(`messageRev 未推进：${before.messageRev} -> ${after.messageRev}`);

  const w = await tool('amb_witness', { orderId: order });
  const events = (w.events || []).map((e) => e.event);
  const deposited = events.filter((e) => e === 'deposited').length;
  const fetched = events.filter((e) => e === 'fetched').length;
  if (deposited !== 2 || fetched !== 2) throw new Error(`见证事件异常：${events.join(',')}`);

  console.log(JSON.stringify({
    ok: true,
    order,
    tools: names.length,
    peer: peer.name,
    revBefore,
    revAfter,
    replyPreview: reply.slice(0, 120),
    witnessEvents: events,
  }, null, 2));
} catch (e) {
  exitCode = 1;
  console.error('E2E FAIL: ' + (e?.message || e));
} finally {
  try { child.stdin.end(); } catch {}
  await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill(); } catch {} resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}
process.exit(exitCode);
