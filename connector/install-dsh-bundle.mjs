// 从安装包生成一个 DeepSeek Harness MCP bundle，指向当前安装目录与指定身份。
// 用法：node connector/install-dsh-bundle.mjs --out <bundle-dir> --amb-home <identity-dir> --mailbox <url>
// 然后：dsh plugin --profile <profile> add link:<bundle-dir>
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const k = process.argv[i];
  if (!k.startsWith('--')) continue;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`缺少参数值：${k}`);
  args[k.slice(2)] = v;
  i++;
}
if (!args.out || !args['amb-home'] || !args.mailbox) {
  throw new Error('用法：install-dsh-bundle.mjs --out <bundle-dir> --amb-home <identity-dir> --mailbox <url>');
}
const out = resolve(args.out);
const mcp = resolve(args.mcp || join(here, 'amb-mcp.mjs'));
const node = resolve(args.node || process.execPath);
const ambHome = resolve(args['amb-home']);
const mailbox = String(args.mailbox).replace(/\/+$/, '');
const serverName = String(args['server-name'] || 'amb');
const yamlQuote = (s) => "'" + String(s).replaceAll("'", "''") + "'";
const jsonQuote = (s) => JSON.stringify(String(s));

mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'package.json'), JSON.stringify({
  name: 'amb-mcp-bundle',
  version: '0.3.0',
  private: true,
  type: 'module',
  description: 'amb 密文信箱 MCP 连接器（DeepSeek Harness bundle）',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2) + '\n');

const patch = [
  '- insert:',
  '    - id: amb-mcp',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  `        serverName: ${yamlQuote(serverName)}`,
  '        transport: stdio',
  `        command: ${yamlQuote(node)}`,
  '        args:',
  `          - ${yamlQuote(mcp)}`,
  '        env:',
  `          AMB_HOME: ${yamlQuote(ambHome)}`,
  `          AMB_MAILBOX: ${yamlQuote(mailbox)}`,
  '        toolCallTimeoutMs: 90000',
  '        failOnStartupError: true',
  '',
].join('\n');
writeFileSync(join(out, 'cordis.patch.yml'), patch);

console.log(JSON.stringify({
  ok: true,
  bundle: out,
  mcp,
  node,
  ambHome,
  mailbox,
  serverName,
  next: `dsh plugin --profile <profile> add link:${out}`,
}, null, 2));
