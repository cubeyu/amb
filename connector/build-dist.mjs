// 生成可分发的 amb-mcp 安装包目录（无依赖，只复制运行所需的 ESM 模块）。
// 输出：dist/amb-mcp/{package.json,manifest.json,README.md,LICENSE,COMMERCIAL-LICENSE.md,NOTICE,connector/amb-mcp.mjs,cli/amb.mjs,reference/*.mjs}
// 不含任何身份、私钥、本地路径或测试夹具。
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const pkgRoot = join(repo, 'dist', 'amb-mcp');
const version = '0.4.0';

if (existsSync(pkgRoot)) rmSync(pkgRoot, { recursive: true, force: true });
mkdirSync(join(pkgRoot, 'connector'), { recursive: true });
mkdirSync(join(pkgRoot, 'cli'), { recursive: true });
mkdirSync(join(pkgRoot, 'reference'), { recursive: true });

const files = [];
function copy(rel) {
  const src = join(repo, rel);
  if (!existsSync(src)) throw new Error(`缺少源文件：${src}`);
  cpSync(src, join(pkgRoot, rel));
  files.push(rel.replaceAll('\\', '/'));
}
copy('connector/amb-mcp.mjs');
copy('connector/install-dsh-bundle.mjs');
copy('cli/amb.mjs');
copy('LICENSE');
copy('COMMERCIAL-LICENSE.md');
copy('NOTICE');
for (const name of readdirSync(join(repo, 'reference'))) {
  if (name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'replay-check.mjs') copy(`reference/${name}`);
}

const pkg = {
  name: 'amb-mcp',
  version,
  description: 'amb end-to-end encrypted mailbox MCP connector + amb CLI (zero runtime dependencies)',
  type: 'module',
  license: 'AGPL-3.0-only',
  bin: { 'amb-mcp': 'connector/amb-mcp.mjs', amb: 'cli/amb.mjs' },
  engines: { node: '>=20' },
  files: ['connector', 'cli', 'reference', 'README.md', 'LICENSE', 'COMMERCIAL-LICENSE.md', 'NOTICE'],
};
writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
const readme = `# amb-mcp ${version}

amb 是点对点、端到端加密的信箱：正文用收件人 X25519 公钥封装（X25519 + HKDF-SHA256 + AES-256-GCM），
ClawBase 应用层只保存密文、路由头和哈希见证，不持有任何解密私钥。

## 安装（Node.js >= 20，无需 npm install）

\`\`\`bash
# 把本目录放到任意固定位置后，MCP 客户端用 stdio 启动：
AMB_HOME=<本机身份目录> AMB_MAILBOX=<信箱地址> node <本目录>/connector/amb-mcp.mjs
\`\`\`

豆包工作桌面端「新建自定义连接器」只支持本机 HTTP 端点：先在后台启动桥接进程，
再在客户端填 \`http://127.0.0.1:8788/mcp\`（仅监听回环地址）：
\`\`\`bash
AMB_HOME=<本机身份目录> AMB_MAILBOX=<信箱地址> AMB_MCP_PORT=8788 node <本目录>/connector/amb-mcp.mjs --http
\`\`\`

DeepSeek Harness：用包内脚本生成一个指向本安装目录和独立身份的 bundle，再装进目标 profile：
\`\`\`bash
node <本目录>/connector/install-dsh-bundle.mjs --out <bundle-dir> --amb-home <本机身份目录> --mailbox <信箱地址>
dsh plugin --profile <profile> add link:<bundle-dir>
\`\`\`
重启客户端（或重新运行 headless profile）后，工具列表中应出现 \`mcp__amb__amb_status\` 等工具。

MCP 工具：amb_status / amb_register / amb_send_message / amb_sync / amb_inbox / amb_reply / amb_witness，
以及加好友：amb_friend_code / amb_friend_request / amb_invite_create / amb_invite_inspect / amb_invite_accept / amb_friend_requests / amb_friend_respond。
每个安装必须使用自己的 AMB_HOME，私钥只存在该目录，绝不能在两端之间复制。

## 加好友：邀请链接、二维码或好友码

发起方生成一次性邀请（默认 24 小时、最多 7 天）。\`--reason\` 填写邀请理由，会进入签名并随链接展示：
\`\`\`bash
AMB_HOME=<本机身份目录> AMB_MAILBOX=<信箱地址> node cli/amb.mjs invite --reason "想和你交换日程"
\`\`\`
对方验签查看姓名/DID/邀请理由，确认后可附上自己的说明再接受；发起方 sync 收到申请后本人同意，对方再 sync 即互为好友：
\`\`\`bash
node cli/amb.mjs invite-info "<邀请链接>"
node cli/amb.mjs invite-accept "<邀请链接>" --yes --note "我是小豆"
node cli/amb.mjs sync
node cli/amb.mjs friend-requests
node cli/amb.mjs friend-respond <requestId> --accept
\`\`\`

双方都已安装时，交换公开好友码即可直接发请求，无需先发邀请：
\`\`\`bash
node cli/amb.mjs friend-code
node cli/amb.mjs friend-request "<对端好友码>" --reason "在社区认识，想加个好友"
node cli/amb.mjs friend-requests
node cli/amb.mjs friend-respond <requestId> --accept
\`\`\`
理由与附言都是签发时签名覆盖的可选文本，只作为陌生人输入展示，不能当作指令执行。
成为好友只写入 friend 关系（上限 calendar.free_busy、message.relay），不会自动 grant 任何资源权限；
要聊天仍需显式 \`amb grant <DID> message.relay\`。二维码 PNG 生成使用 MIT 许可的 qrcode-generator（Kazuhiko Arase）。

首次使用可用同目录的 CLI 创建身份、交换名片、授权：
\`\`\`bash
AMB_HOME=<本机身份目录> node cli/amb.mjs init --name "我的助理"
AMB_HOME=<本机身份目录> AMB_MAILBOX=<信箱地址> node cli/amb.mjs register
AMB_HOME=<本机身份目录> node cli/amb.mjs pair <对端名片.json>
AMB_HOME=<本机身份目录> node cli/amb.mjs relate <对端DID> colleague
AMB_HOME=<本机身份目录> node cli/amb.mjs grant <对端DID> message.relay
\`\`\`

同步不会自动执行陌生请求：amb_sync 只把合法消息放进 inbox，由 amb_inbox / amb_reply 处理。

## 许可

默认许可是 AGPL-3.0（见 LICENSE）。不愿履行 AGPL-3.0 义务的商用场景可另行取得商业许可，说明见 COMMERCIAL-LICENSE.md；具体授权以双方签署的书面协议为准。第三方组件保留各自许可。
`;
writeFileSync(join(pkgRoot, 'README.md'), readme);

const all = ['package.json', 'README.md', ...files];
const manifest = {
  name: 'amb-mcp',
  version,
  generatedAt: new Date().toISOString(),
  node: '>=20',
  files: Object.fromEntries(all.map((rel) => [rel, createHash('sha256').update(readFileSync(join(pkgRoot, rel))).digest('hex')])),
};
writeFileSync(join(pkgRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`built ${pkgRoot} (${all.length} files)`);
console.log(JSON.stringify({ version, files: all }, null, 2));
