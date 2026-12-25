// 真实 DSH 运行时往返：用 `dsh headless --json` 启动带 amb-mcp-bundle 的 profile，
// 让模型实际调用 mcp__amb__amb_send_message → 豆包 CLI sync --runtime → DSH 再调 amb_sync / amb_witness。
// 前置：目标 profile 已安装 connector/dsh-bundle；DSH 与豆包身份已配对并授予 message.relay；豆包 CLI 已登录。
// 用法：node connector/e2e-headless-dsh.mjs --base https://<mailbox-host> [--profile headless] [--text "消息"]
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(here, '..');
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
const profile = String(args.profile || 'headless');
const dshHome = args.dsh || process.env.AMB_E2E_DSH_HOME || join(homedir(), '.amb-e2e', 'dsh');
const doubaoHome = args.doubao || process.env.AMB_E2E_DOUBAO_HOME || join(homedir(), '.amb-e2e', 'doubao');
const text = String(args.text || `来自 DSH 实际运行时（${profile}）的连通性测试 ${new Date().toISOString()}，请简短回复确认收到。`);
const dshCmd = args['dsh-cmd'] || 'dsh';

function fail(message) {
  console.error('DSH-E2E FAIL: ' + message);
  process.exit(1);
}
if (!base) fail('缺少 --base 或 AMB_MAILBOX');
if (!existsSync(join(dshHome, '.amb', 'agent-card.json'))) fail(`DSH 身份不存在：${dshHome}`);
if (!existsSync(join(doubaoHome, '.amb', 'agent-card.json'))) fail(`豆包身份不存在：${doubaoHome}`);

function runDsh(prompt) {
  const r = spawnSync(dshCmd, ['--profile', profile, '--json', '--approval-policy', 'never', '-'], {
    input: prompt, encoding: 'utf8', timeout: 240000, maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === 'win32', env: { ...process.env },
  });
  if (r.error) throw new Error(`启动 dsh 失败：${r.error.message}`);
  if (r.status !== 0) throw new Error(`dsh 退出码 ${r.status}：${(r.stderr || r.stdout || '').slice(-800)}`);
  const events = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith('{')) continue;
    try { events.push(JSON.parse(s)); } catch {}
  }
  const calls = new Map();
  for (const e of events) if (e.type === 'tool_call') calls.set(e.callId, e.tool);
  const results = [];
  for (const e of events) {
    if (e.type !== 'tool_result') continue;
    let parsed = null;
    if (e.result && typeof e.result === 'object') parsed = e.result;
    else { try { parsed = JSON.parse(e.result); } catch {} }
    results.push({ tool: calls.get(e.callId), status: e.status, parsed, raw: e.result });
  }
  const final = events.find((e) => e.type === 'final');
  return { events, calls: [...calls.values()], results, finalText: final?.text || '' };
}

function toolResult(run, name, { exactlyOne = false } = {}) {
  const matches = run.results.filter((x) => x.tool === name);
  if (exactlyOne && matches.length !== 1) throw new Error(`${name} 调用次数应为 1，实际 ${matches.length}`);
  if (!matches.length) throw new Error(`${name} 未被调用；实际调用：${run.calls.join(', ') || '(none)'}`);
  const last = matches[matches.length - 1];
  if (last.status !== 'completed') throw new Error(`${name} 未完成：${JSON.stringify(last.raw).slice(0, 500)}`);
  if (!last.parsed) throw new Error(`${name} 返回不是 JSON：${String(last.raw).slice(0, 300)}`);
  if (last.parsed.ok === false || last.parsed.isError) throw new Error(`${name} 返回失败：${JSON.stringify(last.parsed).slice(0, 500)}`);
  return last.parsed;
}

let exitCode = 0;
try {
  // 1) 实际 DSH 运行时先读状态，找到已授权对端。
  const statusRun = runDsh([
    '这是内部自动化验证。不要生成 HTML，不要读写文件。',
    '只调用 mcp__amb__amb_status 一次，不要调用其他工具。',
    '然后输出一行 JSON，包含 initialized、messageRev，以及 peers 中 messageRelay.ok 为 true 的 did 和 name。',
  ].join('\n'));
  const status = toolResult(statusRun, 'mcp__amb__amb_status', { exactlyOne: true });
  if (!status.initialized) throw new Error('DSH 连接器尚未初始化身份');
  const peer = (status.peers || []).find((p) => p.messageRelay?.ok);
  if (!peer) throw new Error('没有已授权的 message.relay 对端');
  const revBefore = status.messageRev;
  if (!/^rev-\d+$/.test(String(revBefore || ''))) throw new Error(`无法解析 messageRev：${revBefore}`);

  // 2) 实际 DSH 运行时调用发送工具。
  const sendRun = runDsh([
    '这是内部自动化验证。不要生成 HTML，不要读写文件。',
    `只调用 mcp__amb__amb_send_message 一次，参数为：to="${peer.did}"，text=${JSON.stringify(text)}。`,
    '不要调用其他工具。拿到结果后输出一行 JSON，包含 order 和 delivered。',
  ].join('\n'));
  const sent = toolResult(sendRun, 'mcp__amb__amb_send_message', { exactlyOne: true });
  if (!sent.delivered) throw new Error(`投递未完成：${JSON.stringify(sent).slice(0, 500)}`);
  const order = sent.order;
  if (!order) throw new Error('发送结果缺少 order');

  // 3) 豆包 CLI 作为另一侧 Runtime 拉取并执行。
  const r = spawnSync(process.execPath, [cli, 'sync', '--runtime', process.execPath, adapter], {
    cwd: repoRoot, env: { ...process.env, AMB_HOME: doubaoHome, AMB_MAILBOX: base },
    encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw new Error('豆包 sync 启动失败：' + r.error.message);
  if (r.status !== 0) throw new Error(`豆包 sync 退出码 ${r.status}：${(r.stderr || r.stdout || '').slice(-800)}`);
  let report;
  try { report = JSON.parse(r.stdout); } catch { throw new Error('豆包 sync 输出不是 JSON：' + r.stdout.slice(0, 300)); }
  if (report.errors?.length) throw new Error('豆包 sync 报错：' + JSON.stringify(report.errors).slice(0, 800));
  const executed = (report.executed || []).some((e) => (typeof e === 'string' ? e : e.order) === order);
  if (!executed && !(report.alreadyHandled || []).includes(order)) {
    throw new Error(`豆包未执行该单：${JSON.stringify({ accepted: report.accepted, held: report.held, rejected: report.rejected }).slice(0, 500)}`);
  }

  // 4) 实际 DSH 运行时再调 amb_sync 收回执。
  let after = null;
  const toolCalls = [...new Set([...statusRun.calls, ...sendRun.calls])];
  let receipt = null;
  for (let attempt = 1; attempt <= 8 && !receipt; attempt++) {
    const syncRun = runDsh([
      '这是内部自动化验证。不要生成 HTML，不要读写文件。',
      '只调用 mcp__amb__amb_sync 一次，不要调用其他工具。',
      `然后输出一行 JSON，包含 messageRev 和 report.receiptDetails 中 order 为 ${order} 的 reply。`,
    ].join('\n'));
    after = toolResult(syncRun, 'mcp__amb__amb_sync', { exactlyOne: true });
    toolCalls.push(...syncRun.calls.filter((x) => !toolCalls.includes(x)));
    receipt = (after.report?.receiptDetails || []).find((x) => x.order === order);
    if (!receipt && attempt < 8) await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  if (!receipt) throw new Error('8 次 amb_sync 后仍未收回回执');
  if (!receipt.ok) throw new Error('回执 ok=false：' + JSON.stringify(receipt).slice(0, 500));
  const reply = receipt.answer?.reply;
  if (typeof reply !== 'string' || !reply.trim()) throw new Error('回执缺少 reply 正文');
  const revAfter = after.messageRev;
  if (!/^rev-\d+$/.test(String(revAfter || '')) || Number(revAfter.slice(4)) <= Number(revBefore.slice(4))) {
    throw new Error(`messageRev 未推进：${revBefore} -> ${revAfter}`);
  }

  // 5) 实际 DSH 运行时查见证事件。
  const witnessRun = runDsh([
    '这是内部自动化验证。不要生成 HTML，不要读写文件。',
    `只调用 mcp__amb__amb_witness 一次，参数为：orderId="${order}"。不要调用其他工具。`,
    '然后输出一行 JSON，包含 events 数组中每个事件的 event 字段。',
  ].join('\n'));
  const w = toolResult(witnessRun, 'mcp__amb__amb_witness', { exactlyOne: true });
  toolCalls.push(...witnessRun.calls.filter((x) => !toolCalls.includes(x)));
  const events = (w.events || []).map((e) => (typeof e === 'string' ? e : e.event));
  const deposited = events.filter((e) => e === 'deposited').length;
  const fetched = events.filter((e) => e === 'fetched').length;
  if (deposited !== 2 || fetched !== 2) throw new Error(`见证事件异常：${events.join(',')}`);

  console.log(JSON.stringify({
    ok: true,
    runtime: `dsh headless (profile=${profile})`,
    order,
    peer: peer.name,
    revBefore,
    revAfter,
    replyPreview: reply.slice(0, 120),
    witnessEvents: events,
    toolCalls,
  }, null, 2));
} catch (e) {
  exitCode = 1;
  console.error('DSH-E2E FAIL: ' + (e?.message || e));
}
process.exit(exitCode);
