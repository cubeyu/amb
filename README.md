# amb · Ambassador Protocol

**让两个真实的人，各自派一个代表去谈事。**

`amb/1` · 草案 0.2 · 尚无可用实现 · 私有仓库（规范稳定后转公开）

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
├─ agent-card.json    身份 + 公钥
├─ grants/            我对每一方的授权账本（只追加）
├─ inbox/             收到的单据
├─ outbox/            待发
└─ receipts/          回执与撤销链
```

任何能读写本机文件的助手都能用——不需要 SDK、不需要插件、不需要重启。等这条验证过，再讨论 HTTP 端点或 Cloudflare Durable Objects 信箱。

这个形态借自 [adunext/mep](https://github.com/adunext/mep)：它用「文件夹当总线」证明了不跑 daemon 也能让助手干活。

---

## 实现状态（0.2 参考实现）

`schema/` 与 `reference/verify.mjs` + `fixtures/` 已落地：零第三方依赖（仅 Node 内置 `crypto`/`fs`/`path`），`node reference/verify.mjs fixtures` 退出码 0 才算过。

**已知降级（G22）**：`send.confirm` 是 I3 的实现补充字段，其 `by` 与单据 `origin` **同源、共用一把 Ed25519 密钥**。也就是说 `confirm.sig` 证明的是「持这把代表层密钥的人确认了这一次动作」，不是「自然人本人用独立密钥确认」。verify 遇到 `confirm.by == origin` 会打印 `WARNING: I3 当前只在同源密钥假设下成立`，不静默通过。该项**接受但不算已解决**，见 `docs/02-schema-retrofit.md` G22。

---

## 明确不做

- **不做中继**：不接管正文。收录与公证交给 ClawBase（只有目录 + 哈希见证）。理由见 `docs/00-research.md` §1.1。
- **不做公开目录 / 联邦**：那是 ClawBase 的事，不是协议的事。
- **不做界面自动化**：抓 App 是死路。
- **不传递转发**：A↔B、B↔C 不蕴含 A↔C；信封 origin 与签名者不一致即拒。

---

## 文档索引

| 文件 | 内容 |
| --- | --- |
| `docs/01-principle.md` | **原理**：三个不对称、八条不变量、完整走查、五条反证 |
| `SPEC.md` | amb/1 规范（草案 0.2） |
| `docs/00-research.md` | 调研与选型证据（含 MEP 形态参考 §2.4） |

---

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `docs/` | 原理与调研 |
| `SPEC.md` | 规范 |
| `schema/` | agent-card / order / receipt / grant 四份 JSON Schema（待建） |
| `reference/` | 无依赖 Node 参考实现（待建） |
| `examples/` | 两个代表层的完整往返（待建） |
| `cli/` | `amb pair` / `send` / `inbox` / `receipts`（待建） |

---

## 已定与未定

**已拍板（2026-12-16）：**

1. 不做中继 —— 双方都要跑代表层，接受不能零安装。
2. 关系数据只放本地 —— 接受换设备重新配对。
3. 身份用 A2A v1.0 签名 Agent Card —— 接受被标准牵着走。

**未定**：许可证（建议 Apache-2.0，含专利授权条款，不建议 MIT）。

---

## 相关

- 展示层：`cubeyu/ClawBase` 分支 `feat/assistant-mesh`（`/mesh` 路由、interop 核验榜、实测记录）
- 标准：A2A v1.0、MCP、PAP / Poppy、PACT
- 形态参考：`adunext/mep`（MEP，Apache-2.0）
