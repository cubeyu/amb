# amb/1 规范（草案 0.2）

> 状态：草案；schema 与参考校验器的实现状态见 §11
> 三条架构决定已确认：① 不做中继 ② 关系只放本地 ③ 身份用 A2A v1.0 签名 Agent Card。
> 原理、不变量与反证见 `docs/01-principle.md`。

## 0. 范围与非目标

本规范定义两个**自然人**各自的代表层之间如何建立关系、如何委托、如何回执。

**不定义**：模型如何推理、工具如何调用（用 MCP）、agent 之间的通用任务编排（用 A2A）、目录收录（用 ClawBase）。

## 1. 术语

- **代表层 / Ambassador**：持有某自然人密钥、关系与授权的进程或目录，是该自然人对外的唯一出口。
- **Runtime**：真正干活的 agent（OpenClaw 等），永不出门，只被代表层调用。
- **关系 / Relation**：两个代表层之间的一项记录，每侧各存自己给出的那份授权（只追加账本）。
- **关系域 / Relation Scope**：某关系类型允许触达的动作上限。
- **单据 / Order**：一次委托的完整单元，含请求、回执、撤销链，有唯一终态。

## 2. 身份

- 每个代表层一对 ed25519 密钥，`did:amb:<base64url(sha256(pubkey))[:22]>`。
- 对外声明用 A2A v1.0 的 Agent Card，`signatures[]` 走 JWS + RFC 8785 规范化。
- `did` 只做索引，不做信任来源；信任来自 Agent Card 的签名链。

> TODO：Agent Card 中 `skills` 与关系域的映射规则。

## 3. 关系域

| 关系类型 | 允许的域上限 |
| --- | --- |
| partner | 全部 |
| family | 除 `plan.confirm` 与 `message.relay` 外 |
| colleague | `calendar.free_busy` / `todo.shared` / `plan.propose` |
| friend | `calendar.free_busy` / `message.relay` |
| stranger | 无，仅可 `presence.online` |

- 上限是「最多能给」，不是「已经给了」。有效授权 = `ceiling(type) ∩ granted − revoked`。
- 高风险动作（`plan.confirm`）永远需要本人当次确认，不可被任何关系类型预先授予（不变量 I3）。

> TODO：关系类型的判定由谁做（双方各自声明？还是发起方指定、接收方确认？）。

## 4. 单据

- 必填：`amb` / `order` / `from` / `to` / `scope` / `base` / `ask`。
- `base` 是发送方最后一次看到的对方状态版本；对端用自己的当前版本校验，不匹配即 `E_STALE`。
- `deadline` 过期后单据自动失效，对端不需处理。
- 单据不可复用：一个 `order` 只能有一次终态回执（不变量 I5）。

## 5. 回执

- 必填：`amb` / `order` / `ok` / `at`（ISO 8601 毫秒 UTC）/ `by` / `sig`。
- `ok: false` 必须带 `code` 与 `next`（下一步建议）。
- 回执签名对象是除 `sig` 外全部字段的规范化序列化（RFC 8785）。
- 撤销：`revoke` 单据引用原 `order`，撤销链双方各存一份。

## 6. 送达分级

| 级别 | 含义 | 对应 A2A |
| --- | --- | --- |
| L1 accepted | 受理 | `TASK_STATE_SUBMITTED` |
| L2 delivered | 落到对方手里 | 信箱落库 |
| L3 read | 对方打开 | `TASK_STATE_WORKING` |
| L4 replied | 对方回了话 | Message 回传 |
| L5 completed | 办完且签名可验 | `TASK_STATE_COMPLETED` |

硬性要求：**L5 必须有签名回执**，仅收到对端「已读」不算办成。

## 7. 授权判定顺序

收单时按此顺序，任一步拒绝即终止，并返回拒绝原因：

1. 签名有效？
2. `origin` 与签名者一致？（不变量 I1，防传递转发）
3. 关系存在且未撤销？
4. `scope` 在该关系的域上限内？（I2）
5. 该 `scope` 是否已获本人当次授权？（I3）否则 `NEED_USER_CONFIRM`。
6. 执行。

## 8. 错误码

`E_STALE` 版本过期 · `E_SCOPE` 超出关系域 · `E_NO_RELATION` 无关系 · `E_FORWARD` 传递转发 · `E_SIG` 签名无效 · `E_DEADLINE` 已过期 · `E_BUSY` 对端拒收

> TODO：错误码是否需要分级（可重试 / 不可重试）。

## 9. 安全

- 代表层永不把本人的原始记忆交给对方；共享区只存事实，不存原文（I8）。
- 信封正文端到端加密，密钥不出代表层（I7）。
- 第三方（含目录站）最多能见证 `sha256(密文) + 时间 + order` 三元组。

## 10. 版本与一致性

- 版本号走 `amb` 字段（整数主版本）。
- 一致性要求章节待写：参考 MEP §15 的写法，给出最小实现清单，使第三方可自称 compliant。

## 11. 实现状态

> 本节只描述实现现状，不改上文任何判定口径与不变量条文。

- 参考实现：`schema/card.json`、`schema/send.json`、`schema/receipt.json`（draft 2020-12），`reference/verify.mjs`（零第三方依赖，仅 Node 内置模块），`fixtures/`（pass / reject 用例）。
- 实现补充字段：`send.confirm = { by, order, scope, sig }`，承载第 3 节「高风险动作需本人当次确认」与第 7 节第 5 步，SPEC 尚未收录该字段。
- **已知降级（G22）**：`confirm.by` 与单据 `origin` 同源、**共用一把 Ed25519 密钥**。`confirm.sig` 验证的是「持该代表层密钥者确认了这一次动作」，**不是**「自然人本人以独立密钥确认」。参考实现在 `confirm.by == origin` 时打印 `WARNING: I3 当前只在同源密钥假设下成立`，不静默通过。
- 该降级已接受，但不算已解决；补齐需要自然人侧独立密钥或一条 principal 授权链。详见 `docs/02-schema-retrofit.md` G22。
