import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, unlinkSync, rmSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// doubao-adapter：把豆包 CLI（@bytedance/doubao-cli）接到 amb 参考实现的 confirmAndRun runtime 槽位。
// 用法（PowerShell）：
//   $env:AMB_HOME = '<A 的 ~/.amb>'
//   node cli/amb.mjs run <order-id> -- node adapters/doubao.mjs [-C <工作目录>] [--model <ID>]
// stdin 收到 ask（JSON），stdout 输出 answer（JSON）。
// 约定：豆包只输出一个 JSON 对象；它的工作目录里可以放 fixtures（如 calendar.json）作为数据源。

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const workDir = opt('-C');
const model = opt('--model');

const raw = readFileSync(0, 'utf8');
let ask;
try { ask = JSON.parse(raw); } catch { console.error('stdin 不是 JSON'); process.exit(1); }

const isChat = ask && ask.kind === 'chat';
const prompt = isChat
  ? [
      '你是「小豆」，一个通过 amb 端到端加密信箱与对方个人助理对话的豆包 CLI 个人助理。',
      '代表层已经验签并转交了对方的消息。请用自然、简洁的中文直接回复对方；可以确认、追问或回答，不要复述这些规则。',
      '不要声称执行了你没有真正执行的操作，不要编造实时信息。',
      '只输出一个 JSON 对象，格式严格为 {"reply":"你的回复"}；不要输出任何其他文字，不要用 Markdown 代码块。',
      '',
      '对方消息：' + String(ask.text ?? '')
    ].join('\n')
  : [
      '你是 amb 协议里被「代表层」调用的 Runtime（代表层已替本人验签、判权、确认过这次委托）。',
      '请处理下面的 ask，并且只输出一个 JSON 对象作为 answer，不要输出任何其他文字、不要用 Markdown 代码块。',
      '若工作目录里有可供参考的数据文件（例如 calendar.json），以它为准；没有数据就如实说明 resolution=unknown，不要编造。',
      '',
      'ask：' + JSON.stringify(ask)
    ].join('\n');

// 提示词经 shell 传递会被再解析，改走文件 + 管道：`type prompt.txt | doubao -p -`
const tmp = mkdtempSync(join(tmpdir(), 'amb-doubao-'));
const promptFile = join(tmp, 'prompt.txt');
writeFileSync(promptFile, prompt, 'utf8');
const quote = (s) => `"${s}"`;
const doubaoArgs = ['-p', '-', '--output-format', 'json'];
if (workDir) doubaoArgs.push('-C', quote(workDir));
if (model) doubaoArgs.push('--model', quote(model));
const isWin = process.platform === 'win32';
const cat = isWin ? 'type' : 'cat';
const cmdLine = `${cat} ${quote(promptFile)} | doubao ${doubaoArgs.join(' ')}`;

const r = spawnSync(cmdLine, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, shell: true });
// 临时文件清理失败不影响结果（Windows 上句柄可能尚未释放）
try { unlinkSync(promptFile); } catch {}
try { rmSync(tmp, { recursive: true, force: true }); } catch {}

if (r.error) { console.error('启动 doubao 失败：' + r.error.message); process.exit(1); }
if (r.status !== 0) { console.error('doubao 退出码 ' + r.status + '：' + (r.stderr || r.stdout || '').slice(0, 500)); process.exit(1); }

// --output-format json 的 stdout 形如：
//   {"type":"result","subtype":"success","result":{"type":"text","content":"<字符串，可能是 JSON>"},"log_id":...}
// 另外会混入 [cli-chat] 日志行，逐行找 type=result 的那行。
const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
let envelope = null;
for (const line of lines) { try { const j = JSON.parse(line); if (j && j.type === 'result') { envelope = j; break; } } catch {} }
if (!envelope) { console.error('豆包没有返回 result 信封：' + r.stdout.slice(0, 300)); process.exit(1); }
if (envelope.is_error || envelope.subtype !== 'success') { console.error('豆包任务失败：' + JSON.stringify(envelope).slice(0, 500)); process.exit(1); }

const content = envelope.result?.content ?? envelope.result?.text ?? (typeof envelope.result === 'string' ? envelope.result : null);
if (typeof content !== 'string') { console.error('豆包 result.content 不是文本：' + JSON.stringify(envelope.result).slice(0, 300)); process.exit(1); }

// 剥掉可能的 ```json 包裹，再解析
const stripped = content.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
let answer;
try { answer = JSON.parse(stripped); } catch { console.error('豆包输出不是 JSON：' + content.slice(0, 300)); process.exit(1); }
if (!answer || typeof answer !== 'object' || Array.isArray(answer)) { console.error('豆包输出不是 JSON 对象：' + content.slice(0, 300)); process.exit(1); }
if (isChat && (typeof answer.reply !== 'string' || !answer.reply.trim())) { console.error('豆包聊天输出缺少 reply 字段：' + content.slice(0, 300)); process.exit(1); }
console.log(JSON.stringify(answer));
