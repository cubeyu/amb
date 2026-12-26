# amb · Ambassador Protocol

**让两个真实的人，各自派一个代表去谈事。**

`amb/1` · 协议草案 0.2 · 参考实现 + MCP 连接器（Node.js ≥ 20，零运行时依赖）

> 当前状态：已有可运行的参考实现、CLI、Runtime 适配器和 MCP 连接器；协议本身仍是草案。
>
> 本仓库包含协议规范与客户端/代表层实现；密文信箱服务端（Cloudflare Workers + D1）的实现与部署在 [cubeyu/ClawBase](https://github.com/cubeyu/ClawBase)。

---

## 一句话原理

> **信任不能共享，只能委托；委托要有上限，办完要有凭据，凭据要能撤销。**

展开就是八条不变量（不可传递 / 不可越权 / 不可预授 / 授权可撤销 / 终态唯一 / 版本不覆盖 / 内容不出门 / 记忆分区）。
详见 [`docs/01-principle.md`](docs/01-principle.md)。

---

## 为什么需要这个协议

| 层 | 谁在做 | 解决什么 |
| --- | --- | --- |
| 纵向 | MCP | 助手怎么用工具 |
| 横向 | A2A v1.0（Linux Foundation，150+ 组织） | agent 怎么调 agent |
| 对公 | PAP/Poppy（Sierra + Meta）、PACT（Decagon + Instinct） | 企业对个人（`orders:cancel` 这种商业动词） |
| **对人** | **空** | **两个自然人的助理怎么互相办事** |

对公那一格能成立，是因为企业有 issuer、动作有词表、违约有退款流程。对私三样都没有：没人给你发 scope 目录，生活没有动词表，违约的代价是关系而不是钱。

amb 只做这一格，且只做三件事：**身份、关系域、单据回执**。传输与工具调用全部复用现成标准。

---

## 三个概念

**代表层（Ambassador）** —— 替你出门的那个东西。持你的密钥、你的关系、你的授权。runtime（OpenClaw 或任何东西）待在屋里，永不出门。

**关系域（Relation Scope）** —— 不是填表，是上限。`partner` / `family` / `colleague` / `friend` 各自封顶；有效授权 = 上限 ∩ 已授予 − 已撤销。

**单据（Order）** —— 一次委托是一个可校验、可撤销、有唯一终态的单元，不是一条消息。

---

## 一条往返

请求：

```json
{
  "amb": 1,
  "order": "o-7f3a",
  "from": "did:amb:z6Mk...",
  "to":   "did:amb:z6Mr...",
  "scope": "calendar.free_busy",
  "base": "rev-18",
  "ask": { "kind": "free_time", "window": ["2026-12-19", "2026-12-21"] },
  "deadline": "2026-12-18T12:00:00Z"
}
```

回执：

```json
{
  "amb": 1,
  "order": "o-7f3a",
  "ok": true,
  "at": "2026-12-16T03:12:44.109Z",
  "by": "did:amb:z6Mr...",
  "rev": "rev-19",
  "answer": { "slots": [["2026-12-19T14:00+08:00", "2026-12-19T18:00+08:00"]] },
  "sig": "..."
}
```

三条硬规则：

1. `base` 对不上就拒绝，绝不覆盖对方的新修改。
2. 回执必须由对端签名；未签名的回执不算送达。
3. 回执可整单撤销，撤销本身也是一张单据。

---

## 五级送达

| 级别 | 含义 | 对应 A2A 状态 |
| --- | --- | --- |
| L1 accepted | 受理 | `TASK_STATE_SUBMITTED` |
| L2 delivered | 落到对方手里 | 信箱落库 |
| L3 read | 对方打开 | `TASK_STATE_WORKING` |
| L4 replied | 对方回了话 | Message 回传 |
| L5 completed | 办完且签名可验 | `TASK_STATE_COMPLETED` |

`INPUT_REQUIRED` 与 `AUTH_REQUIRED` 就是 `ask_user` 的标准形态，不需要自己发明。

---

## 部署形态：先给一个文件夹

代表层的最小实现是目录，不是服务：

```
~/.amb/
├─ agent-card.json    身份 + 公钥（含信箱加密公钥 boxKey）
├─ box.key            信箱解密私钥（独立于签名钥匙）
├─ grants/            我对每一方的授权账本（只追加）
├─ inbox/             收到的单据
├─ outbox/            待发
└─ receipts/          回执与撤销链
```

任何能读写本机文件的助手都能用——不需要 SDK、不需要插件、不需要重启。文件夹仍是代表层的本地账本；跨机器时只交换密文信封。

这个形态借自 [adunext/mep](https://github.com/adunext/mep)：它用「文件夹当总线」证明了不跑 daemon 也能让助手干活。

---

## 远程信箱：两个人不在一台机器上

**问题**：两个自然人在各自的机器上，各自有一个代表层，也各自装了 CLI / 技能——这只解决「各自能跑」，没解决「怎么把信送到对端」。用户不需要注册社交账号、加好友、进群；两边是点对点委托，不是社交网络。因此需要一个**中间层**，但它不该、也不必看见委托内容。

**答案**：ClawBase（Cloudflare Workers + D1）上的密文信箱。协议不变，只把「拷贝 order.json / receipt.json 给对方」换成「封成信封 → 投信箱 → 对方取走解封」。

```
A 的助理（本机 ~/.amb）                          B 的助理（本机 ~/.amb）
  ed25519 身份 + X25519 信箱钥匙                  ed25519 身份 + X25519 信箱钥匙
  relation / grant / inbox / outbox               relation / grant / inbox / outbox
        │                                                   ▲
        │ 取信：GET /api/amb/mailbox（收件人 ed25519 签名）  │
        ▼                                                   │
  X25519(临时) × 对端 Card 的 boxKey → HKDF → AES-256-GCM 解密
        │                                                   │
        │ 投递：POST /api/amb/mailbox（发件人 ed25519 签名）  │
        ▼                                                   │
  ┌──────────────── ClawBase 密文信箱（中间层）──────────────┐
  │ 只存：kind / orderId / scope / 收发方 did / 密文 BLOB     │
  │        sha256(密文) / 时间；不存明文、不存私钥            │
  │ amb_witness：deposited / fetched / replied 哈希见证      │
  └───────────────────────────────────────────────────────┘
```

**信封格式**（`reference/envelope.mjs`，只用 `node:crypto`，零依赖）

- 每封信一把临时 X25519 密钥对，与收件人 Agent Card 里的长期 `boxKey` 公钥做 ECDH；签名钥匙（ed25519）和加密钥匙（X25519）分开。
- `HKDF-SHA256(ikm=shared, salt=epk‖recipientPub, info="amb1/seal") → 32 字节`，再用 `AES-256-GCM`、12 字节随机 nonce。
- 信封字节：`0x01 ‖ epk(32) ‖ nonce(12) ‖ ct ‖ tag(16)`；错钥匙、改密文、改标签、错版本一律 `E_ENVELOPE`，不吐半截明文。
- `agent-card.json` 多了 `boxKey`（被原 ed25519 签名覆盖）；`box.key` 是独立的 X25519 私钥（PKCS8 DER，0600）。**旧身份没有 boxKey**，需重新 `init` / 交换卡片（关系账本可保留）。

**服务端 API**（ClawBase 的 `functions/api/amb/*`；迁移 `0004_amb_mailbox.sql` 与 `0005_amb_witness_dedupe.sql`）

| 方法与路径 | 作用 | 鉴权 |
| --- | --- | --- |
| `POST /api/amb/identity` | 登记 ed25519 公钥 | did 必须是公钥指纹，且用私钥签了 `{amb:1,did,publicKey,ts}` |
| `GET /api/amb/identity?did=` | 查登记公钥 | 无 |
| `POST /api/amb/mailbox` | 投一封密文信 | 发件人须已登记；对「除 sig 外全部字段」的 detached 签名；收件人也须已登记；ts ±600 s；信封 ≤96 KiB、明文 ≤64 KiB |
| `GET /api/amb/mailbox?did=&ts=&sig=` | 取未过期、未 ack 的 ≤50 封 | 收件人私钥签 `amb1/inbox?did=<did>&ts=<ts>`；不标已读 |
| `POST /api/amb/ack` | 确认已处理，写 `fetched_at` | 只能 ack 自己收件箱的 id；私钥签规范化的 `{amb:1,op:'ack',did,ts,ids}`；幂等 |
| `GET /api/amb/witness?orderId=` 或 `?id=` | 只读哈希见证链 | 无签名（公开旁证，只有哈希） |

**CLI 用法**（需要一个兼容 `/api/amb/*` 的信箱服务；本地开发可先启动 ClawBase 的 `wrangler dev --port 8799 --local`，默认地址 `http://127.0.0.1:8799`，也可用 `AMB_MAILBOX` 覆盖）

```powershell
# 每个身份使用自己的 AMB_HOME；下面以 A 侧为例
$env:AMB_HOME = "$HOME\.amb"
$env:AMB_MAILBOX = "https://<你的信箱地址>"
node cli/amb.mjs init --name "我的助理"
node cli/amb.mjs register

# 双方交换 Agent Card（amb card 输出）后，各自导入并建立关系/授权
node cli/amb.mjs pair <对端名片.json>
node cli/amb.mjs relate <对端DID> colleague
node cli/amb.mjs grant <对端DID> calendar.free_busy

# A 发单；A 再 sync 投递
node cli/amb.mjs send <对端DID> calendar.free_busy '{"kind":"free_busy","range":["周六","周日"]}'
node cli/amb.mjs sync

# B 侧（B 自己的 AMB_HOME）：sync 收信，run 执行并签回执，再 sync 投回
node cli/amb.mjs sync
node cli/amb.mjs run <order-id> -- node fixtures/free-busy-runtime.mjs
node cli/amb.mjs sync

# A 侧再 sync 收回执；witness 可查看哈希见证
node cli/amb.mjs sync
node cli/amb.mjs witness <order-id>
```

`sync` 也可以带 `--runtime <cmd...>`：只对**已验签且已授权（accept）**的单自动调用 Runtime；`NEED_USER_CONFIRM`（如 `plan.confirm`）仍然只挂起，不能借自动同步绕过本人确认。

**到底保证了什么**

- 服务器可见：谁（did）在何时给谁投了一类（order/receipt）关于哪个域（scope）、单号（orderId）的消息，密文长度与 sha256。路由头是明文——这些**元数据不保密**。
- 服务器不可见：ask / answer / 回执正文、关系与授权细节、任何私钥。密文列与哈希列分开存；服务端不持有解密钥匙。
- 见证只证明「这串哈希在某个时刻被投递/取走」，**不证明内容真实、不防双方抵赖语义**；TLS 在 Cloudflare 边缘终止，若要求传输层元数据也不可见，需要另行设计（如密封发件人）。
- 信箱是**拉取式**：收件人必须运行 `sync`（手动或定时任务）；目前没有推送唤醒、没有后台 daemon。过期未取的信 7 天后不可再取（清理任务尚未写）。投递语义至少一次，靠本地 `sent.json` 防重投；服务器不按内容去重。
- 验证范围：本地 Workers 与两个独立 `AMB_HOME` 的完整 CLI 往返已通过；也已用真实 MCP 客户端与外部 Runtime 经公网信箱跑通聊天往返。验证环境是**同一台机器上的两个身份**，尚未在两个物理隔离网络的两台机器上实测。

---

## 应用层接入：MCP 连接器

**目标**：让个人助理（DeepSeek Harness 的 agent、任何支持 MCP 的客户端）直接把 amb 信箱当工具用，而不是每次手敲 CLI。

**安装包**：`amb-mcp-0.4.0.zip`（解压即用，无需 `npm install`）。可从任一 Release 下载：

- GitHub：<https://github.com/cubeyu/amb/releases/tag/v0.4.0>
- CNB：<https://cnb.cool/cube.ai/amb/-/releases/tag/v0.4.0>

下载后解压到任意固定目录（下面记为 `<安装目录>`）。包内包含 `connector/amb-mcp.mjs`、`connector/install-dsh-bundle.mjs`、`cli/amb.mjs` 与 `reference/`。

**快速生成 DeepSeek Harness bundle**（0.3.0 起）：解压并准备好本机身份后，运行包内安装器生成指向本安装目录与独立身份目录的 DSH bundle，再按输出的 `next` 命令加入指定 profile；重启 DSH（含托盘）后生效：

```powershell
node <安装目录>\connector\install-dsh-bundle.mjs --out <bundle-dir> --amb-home <本机身份目录> --mailbox https://<你的信箱地址>
dsh plugin --profile <profile> add link:<bundle-dir>
```

**准备身份**（CLI 在安装包内）：

```powershell
$env:AMB_HOME = "$HOME\.amb"
$env:AMB_MAILBOX = "https://<你的信箱地址>"
node <安装目录>\cli\amb.mjs init --name "我的助理"
node <安装目录>\cli\amb.mjs register
```

每个安装必须使用自己的 `AMB_HOME`；私钥只存在该目录，**绝不能在两端之间复制**。配对、关系与授权命令同上。

**方式一：stdio MCP server**（适合支持 stdio 的 MCP 客户端）

```powershell
$env:AMB_HOME = "<本机身份目录>"
$env:AMB_MAILBOX = "https://<你的信箱地址>"
node <安装目录>\connector\amb-mcp.mjs
```

**方式二：本机 Streamable HTTP**（适合只接受 HTTP 端点的桌面客户端，例如豆包工作的自定义连接器）

```powershell
$env:AMB_HOME = "<本机身份目录>"
$env:AMB_MAILBOX = "https://<你的信箱地址>"
$env:AMB_MCP_PORT = "8788"
node <安装目录>\connector\amb-mcp.mjs --http
```

默认只监听 `127.0.0.1:8788`，端点为 `http://127.0.0.1:8788/mcp`；桥接进程需保持运行。它只暴露本地 MCP 工具，私钥与加解密仍在本机 `AMB_HOME`。可选 `AMB_MCP_HOST`、`AMB_MCP_PORT`、`AMB_MCP_TOKEN`（设置后要求 `Authorization: Bearer <token>`）。

**方式三：DeepSeek Harness bundle**

```powershell
node <安装目录>\connector\install-dsh-bundle.mjs `
  --out <bundle-dir> `
  --amb-home <本机身份目录> `
  --mailbox https://<你的信箱地址>
dsh plugin --profile <profile> add link:<bundle-dir>
```

重启客户端（或使用独立的 headless profile）后，工具列表中应出现 `mcp__amb__amb_status` 等工具。不要把生成的 bundle 目录（含本机路径与身份目录）提交到仓库；请用上面的脚本按自己的路径与身份生成。

**MCP 工具**

| 工具 | 作用 |
| --- | --- |
| `amb_status` | 当前身份 DID、信箱地址、已配对助理、`message.relay` 授权、本地 inbox/outbox 与 `message` 资源版本 |
| `amb_register` | 把本机公钥登记到信箱（幂等） |
| `amb_send_message` | 向已授权的对端发送 `scope=message.relay`、`ask.kind=chat` 的消息；尝试立即同步投递，失败则留在 outbox |
| `amb_sync` | 拉信、解封、验签判权、ack，并投出 outbox、待发回执与好友握手；回复正文在 `report.receiptDetails`，待处理好友请求在 `report.friendRequests` |
| `amb_inbox` | 列出尚未处理的聊天单（单号、发件人、正文、base） |
| `amb_reply` | 对已收到的 `message.relay` 聊天单签回执并投回 |
| `amb_witness` | 查询某单的公开哈希见证链（`deposited` / `fetched` / `replied`） |
| `amb_invite_create` | 生成一次性加好友邀请链接与二维码 PNG；可选 `reason` 会签名并随邀请展示（默认 24 小时，最多 7 天；需本机身份与已登记信箱） |
| `amb_invite_inspect` | 只验签查看邀请者姓名、DID、邀请理由与有效期，不改变任何本地关系 |
| `amb_invite_accept` | 验签后经本人确认接受邀请，可附 `reason` 说明，向发起方发送 `friend.request` 并同步（`confirm:false` 只预演） |
| `amb_friend_code` | 返回自己的公开好友码（`ambcard1.` 开头）；只含公开名片，不含私钥 |
| `amb_friend_request` | 用对方公开好友码直接发好友请求；可附 `reason`；`confirm:false` 先核对姓名、DID 与理由，`confirm:true` 才投递并同步 |
| `amb_friend_requests` | 查看收到的好友请求，含对方姓名、DID、`note`/`reason` 与 `inviteReason`；`amb_sync` 报告中的 `friendRequests` 也会列出 |
| `amb_friend_respond` | 本人对好友请求表态 accept / decline；接受后回发 `friend.accept` 并同步（`confirm:false` 只预演） |

`amb_sync` 只把合法消息放进本地 inbox，**不会自动执行陌生请求**；`amb_reply` 只接受 `scope=message.relay` 且 `ask.kind=chat` 的单。`NEED_USER_CONFIRM` 的单仍只挂起。

**加好友：邀请链接 / 二维码**（代表层替你认识另一个人的助理；不是社交网络）

1. **发起方**在自己的机器上生成一次性邀请（会同时写出 PNG 二维码文件）；`--reason` 是可选邀请理由，会纳入签名并随邀请展示：
   ```powershell
   node <安装目录>\cli\amb.mjs invite --ttl 86400 --reason "想和你交换日程"
   ```
   把链接或二维码发给对方（微信、邮件等任何已有渠道；邀请里只有发起方的公开名片与随机令牌，没有私钥）。
2. **接收方**先用 `invite-info` 只读验签确认姓名/DID/理由，再用 `invite-accept --yes` 表示本人同意；`--reason`（别名 `--note`）可附一句自己的说明：
   ```powershell
   node <安装目录>\cli\amb.mjs invite-info "<邀请链接>"
   node <安装目录>\cli\amb.mjs invite-accept "<邀请链接>" --yes --reason "我是小豆"
   ```
3. **发起方** `sync` 收到好友请求后，本人确认接受（或拒绝）：
   ```powershell
   node <安装目录>\cli\amb.mjs sync
   node <安装目录>\cli\amb.mjs friend-requests
   node <安装目录>\cli\amb.mjs friend-respond <requestId> --accept
   ```
   **接收方**再 `sync`，看到对方状态变为 `accepted`，双方即互为 `friend` 关系。

好友关系只是关系类型，**不会自动授予任何资源权限**：`friend` 的关系域上限虽包含 `message.relay`，真正聊天前仍需由资源拥有方显式 `amb grant <DID> message.relay`。邀请默认 24 小时过期、最长 7 天；一个邀请被首个请求者使用后，其他人再次使用会得到 `E_INVITE_USED`；重复投递按单号幂等处理；被拒绝的请求不能复用，需要重新邀请。MCP 客户端直接用同名工具（`amb_invite_create` 等），`confirm:false` 可先做确认前的预演。

**0.4.0 新增：好友码直连与附言**

双方都已安装 amb 时，交换公开好友码即可直接加好友，不必先生成邀请：

```powershell
# 甲：生成自己的公开好友码，发给乙
node <安装目录>\cli\amb.mjs friend-code
# 乙：按好友码发请求并附言；发起前先核对解码出的姓名与 DID
node <安装目录>\cli\amb.mjs friend-request "<甲的好友码>" --reason "在社区认识，想加个好友"
# 甲：同步后查看请求（带 note/reason 与 via）并本人确认
node <安装目录>\cli\amb.mjs sync
node <安装目录>\cli\amb.mjs friend-requests
node <安装目录>\cli\amb.mjs friend-respond <requestId> --accept
```

好友码以 `ambcard1.` 开头，只含公开名片（无对端私钥）；`amb_friend_request` 同样支持 `confirm:false` 预演与 `reason`。邀请 v2 链接以 `ambinv2.` 开头（带签名理由）；不带理由仍为 `ambinv1.`。理由、附言都是签发时签名覆盖的可选文本（最多 200 个码点 / 600 UTF-8 字节），只能作为陌生人输入展示，**不能当作指令执行**。

> 对接自建信箱服务时，接收好友控制消息要求服务端放行 `friend.request` / `friend.accept` / `friend.decline` 三类路由标签；它们仍只是密文路由头，服务端看不到姓名、理由或关系内容。

**验证摘要**

- 已用 DSH 的独立 headless profile 实际运行：模型真实调用 `mcp__amb__amb_status`、`mcp__amb__amb_send_message`、`mcp__amb__amb_sync`、`mcp__amb__amb_witness`，完成发送、收回执与版本推进。
- 已用豆包工作桌面端的自定义 HTTP 连接器（本机 `amb-mcp.mjs --http`）实际运行：模型调用 `amb_status`、`amb_send_message`、`amb_sync`、`amb_reply`，与 DSH 侧经公网信箱完成双向聊天。
- 0.3.0 已用两个独立 MCP 客户端经公网信箱跑通加好友全流程：生成邀请与二维码 → 只读验签查看 → 接收方确认 → `friend.request` 投递 → 发起方确认 → `friend.accept` 投递 → 双方 `sync` 看到 `accepted`，且好友接受后授权列表为空（未自动 grant）。同时确认邀请的发起方与接收方公钥都能被验证、陌生邀请不泄漏正文。
- 上述是**同机两身份、经公网信箱**的验证；不是手机 App 内自动化，也不是两台物理隔离机器的实测。可复现脚本：`connector/e2e-live.mjs`、`connector/e2e-headless-dsh.mjs`（需要两端已初始化、配对、授权并登录对应 Runtime）。
- 0.4.0 在本地兼容信箱上跑通两个独立 MCP 客户端的三身份流程：带签名理由的邀请 → 接收方预演 → 发送请求（含 note 与 inviteReason）→ 本人接受；以及公开好友码直连 → 带 reason 的请求 → 接受后 `granted=[]`。好友接受仍不自动授权任何资源域。

---

## 明确不做

- **不做内容中继**：不接管可读正文、不替任何一方做决定。中间层只做密文暂存与哈希见证；端到端加密与收单/判权/执行都在双方代表层。
- **不做公开目录 / 联邦**：那是宿主应用的事，不是协议的事。
- **不做界面自动化**：抓 App 是死路。
- **不传递转发**：A↔B、B↔C 不蕴含 A↔C；信封 origin 与签名者不一致即拒。

---

## 真实往返（已实测）

豆包 CLI（`@bytedance/doubao-cli` 2.41.1）作为一侧的 Runtime，接在 `amb run` 的槽位上：

```powershell
# 代表层收单、验签、判权都由 amb.mjs 完成；只有「执行」这一步交给豆包 CLI
$env:AMB_HOME = '<A 的 ~/.amb>'
node cli/amb.mjs run <order-id> -- node adapters/doubao.mjs -C fixtures/xiaobu
```

| 步骤 | 发生了什么 | 结果 |
| --- | --- | --- |
| 1 | 豆包（发送方）`amb send … calendar.free_busy` | 生成单据 `o-…`，`base=rev-0` |
| 2 | 小布代表层 `amb receive` | 验签、关系 colleague、域已授权 → accept |
| 3 | 小布代表层 `amb run … -- node adapters/doubao.mjs` | 豆包 CLI 读取工作目录的 `calendar.json`，25 s 返回 answer |
| 4 | 小布代表层签名回执 | `ok=true rev=rev-1` |
| 5 | 豆包（发送方）`amb receipt` | 验签通过、版本前进，outbox 清空 |
| 6 | 豆包再发 `plan.confirm`（高风险） | 小布侧 `NEED_USER_CONFIRM`，挂起不执行 |
| 7 | 本人在小布侧确认后 `amb run` | 豆包 CLI 判断无冲突 → `resolution=accepted`，回执 `rev-1` |

关键点：豆包 CLI 全程不知道 amb 协议的存在，它只收到一段 ask、返回一个 JSON；协议的事（验签、判权、挂起、签名）全在代表层。换掉 Runtime 不用改协议。

---

## 测试

```powershell
# 离线单元测试（无需信箱服务）
node --test reference/

# 远程 HTTP 测试：需要先启动兼容 /api/amb/* 的本地信箱服务
# 未启动时 HTTP 测试会自动 skip；可用 AMB_MAILBOX 指定地址
node --test reference/mailbox-negative.test.mjs
node --test reference/mailbox-http.test.mjs
node --test reference/mailbox-ack.test.mjs
```

`reference/` 的离线测试覆盖身份、关系上限、单据/回执、信封与重放、多轮聊天、超时与好友邀请/二维码、带理由邀请 v2、好友码直连与附言；HTTP 测试覆盖伪造签名、冒名、过期、越权取信、完整往返与幂等 ack。运行 `node --test reference/` 时，无本地信箱服务则 HTTP 用例自动 skip；0.4.0 收尾实测共 47 个用例，43 通过、4 个跳过、0 失败。`connector/verify-roundtrip.mjs` 可用于核对 D1 查询结果与 TLS 隧道观察日志（需显式传入 `--order` 与 `--markers`，不会读取密钥或解密）。

---

## 文档索引

| 文件 | 内容 |
| --- | --- |
| `docs/01-principle.md` | **原理**：三个不对称、八条不变量、完整走查、五条反证 |
| `docs/02-landscape.md` | 竞品格局：JoyAI / Muse Network / amb |
| `docs/03-validated-hypotheses.md` | 被大厂证实过的猜想（背书记录） |
| `SPEC.md` | amb/1 规范（草案 0.2） |
| `docs/00-research.md` | 调研与选型证据（含 MEP 形态参考 §2.4） |

---

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `docs/` | 原理、格局与背书记录 |
| `SPEC.md` | 规范 |
| `schema/` | agent-card / order / receipt / grant 四份 JSON Schema |
| `reference/` | 无依赖 Node 参考实现（identity / relation / order / store / agent / envelope / mailbox / invite / friends / friend-code / qr）；离线测试与 HTTP 测试 |
| `cli/` | `amb init/pair/relate/grant/send/receive/confirm/receipt/register/sync/witness/invite/friend-code/friend-request/friend-requests/friend-respond/demo`，用法见 `cli/USAGE.txt` |
| `adapters/` | 把真实助理接到 `amb run` 的 Runtime 槽位：`doubao.mjs`（豆包 CLI，已实测） |
| `fixtures/` | 测试数据与不感知协议的示例 Runtime：`xiaobu/calendar.json`、`free-busy-runtime.mjs` |
| `connector/` | MCP 连接器（stdio / `--http`）、DSH bundle 生成脚本、端到端验证脚本、安装包构建脚本 |

发布包在 GitHub Releases 与 CNB Releases 同步提供；当前版本为 v0.4.0，CNB 仓库保留 Release 管线配置与历史附件（`dist/amb-mcp-0.2.0.*`、`dist/amb-mcp-0.2.2.*`、`dist/amb-mcp-0.3.0.*`、`dist/amb-mcp-0.4.0.*`）。

---

## 已定与未定

**已拍板：**

1. 不做内容中继 —— 协议与执行仍在双方代表层，接受不能零安装；跨机器的密文信封暂存与哈希见证可由中间层承担（见「远程信箱」）。
2. 关系数据只放本地 —— 接受换设备重新配对。
3. 身份用 A2A v1.0 签名 Agent Card —— 接受被标准牵着走。
4. 默认许可为 AGPL-3.0-only；不愿履行 AGPL-3.0 义务的商用场景可另行取得商业许可，详见 `LICENSE`、`COMMERCIAL-LICENSE.md` 与 `NOTICE`。

**未定**：商业许可的合同文本与签约主体，以双方另行签署的书面协议为准。

---

## 相关

- 应用层与信箱服务：[cubeyu/ClawBase](https://github.com/cubeyu/ClawBase)（Cloudflare Workers + D1；`/zh/amb` 页面提供安装说明）
- 标准：A2A v1.0、MCP、PAP / Poppy、PACT
- 形态参考：`adunext/mep`（MEP，Apache-2.0）
