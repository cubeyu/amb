# amb 0.2 · schema 落地的字段 retrofit 说明

> 阶段：schema 已完成，`reference/verify.mjs` 与 `fixtures/` 为 verify 阶段的产物。本文件不改 `SPEC.md` 一个字。
> 交付物：`schema/card.json`（README 的 agent-card）、`schema/send.json`（README 的 order / 单据）、`schema/receipt.json`（回执）。
> 目标：让 I1 不可传递 / I2 不可越权 / I3 不可预授 / I6 版本不覆盖**能判**。判定顺序上的缺口只记录（第 6 节），不在 schema 阶段解决。

抽取来源：`SPEC.md`（§2 第 23-25 行、§3 第 31-40 行、§4 第 46-49 行、§5 第 53-56 行、§7 第 73-79 行、§8 第 83 行、§10 第 95 行）、`docs/01-principle.md`（§2、§4、§5 第 95-116 行、§6 第 120-135 行、§7 第 147-158 行）、`README.md`（第 47-73 行示例、第 102 行目录形态）、`docs/00-research.md`（§2.2 第 99 行：A2A v1.0 的 `supportedInterfaces[]` 等成员）。

---

## 1. 三份 schema 与文档语义的对应

| schema | README 语义 | 规范出处 | 根 `additionalProperties` |
| --- | --- | --- | --- |
| `schema/card.json` | agent-card（`~/.amb/agent-card.json`：身份 + 公钥） | SPEC §2 | `false`，但顶层显式白名单收入 **A2A v1.0 §4.4.1 的全部 AgentCard 成员**，amb 自有字段只允许出现在 `amb_ext`（2026-12-21 追加确认 + D6，见 G13/G21） |
| `schema/send.json` | order（一次委托的单据） | SPEC §4 | `false`，未知字段直接拒 |
| `schema/receipt.json` | receipt（L5 的唯一凭据） | SPEC §5 | `false`，未知字段直接拒 |

三份均为 `$schema: https://json-schema.org/draft/2020-12/schema`。card 的白名单内外两层都是拒：顶层白名单之外拒，`amb_ext` 内部非 `did`/`publicKey` 也拒。

---

## 2. 新增字段逐条：出处、为什么必须补、不补哪条不变量就判不了

第 2.1-2.8、2.10-2.11 属于「SPEC §4/§5 必填清单未含但判定必需」；第 2.9 属于「文档已有、必填性按不变量需要取定」；**第 2.11 `send.confirm` 是用户 2026-12-21 确认的实现补充，SPEC 与原则文档均无此字段**。

### 2.1 `card.amb_ext.did`（string，必填）

- 出处：SPEC §2 第 23 行（`did:amb:<base64url(sha256(pubkey))[:22]>`）、第 25 行（只做索引、不作信任来源）。缺口：G19（切片长度是否恒为 22）。
- 为什么必须补：接收方要先把「这张信封是谁发的」定位到一条可验的公钥记录，`did` 是唯一定位键（README 第 102 行）。
- 不补：**I1 判不了**——验签要知道「用哪把公钥」，没有索引键就只能相信 `from`/`origin` 里的字符串，而 SPEC §2 第 25 行明确信任来自签名链。

### 2.2 `card.amb_ext.publicKey`（string，必填，base64url 无填充 32 字节）

- 出处：SPEC §2 第 23 行只给语义「一对 ed25519 密钥」，未给字段名与编码；README 第 102 行只到「身份 + 公钥」。缺口：G17（字段名与编码自定）。
- 为什么必须补：schema 无法引用一个不存在的字段；验签必须有 ed25519 公钥。
- 不补：**I1 判不了**（§7 第 1 步验签直接断），且 `did = f(sha256(pubkey))` 的自洽性也无从校验。
- 自定取值：`^[A-Za-z0-9_-]{43}$`（32 字节 → base64url 无填充 43 字符）。

### 2.3 `card.signatures`（array，必填，minItems 1）

- 出处：SPEC §2 第 24 行（`signatures[]` 走 JWS + RFC 8785，是唯一信任来源）；A2A v1.0 §4.4.1 / §4.4.7 / §8.4.2 给出 `AgentCardSignature` 与签名输入的确切构造。
- 为什么必须补：没有它，`did` 与 `publicKey` 都只是自称。
- 不补：**I1 判不了**——信任锚缺席时，任何人可为任何 `did` 写任何公钥并自称是 A，`origin` 与签名者一致性检查退化成自证。

### 2.4 `card.signatures[].protected` / `.signature` / `.header`（前两者必填，`header` 可选）

- 出处：SPEC §2 第 24 行「JWS」；结构按 A2A v1.0 §4.4.7（`protected`/`signature` 必填、`header` 可选）与 §8.4.2（签名输入 = `ASCII(base64url(protected) || '.' || base64url(payload))`，protected 头 MUST 含 `alg`）。缺口：G18（`header` 不读、多签只验第 0 个）。
- 为什么必须补：只声明 `array of object` 时实现取不到签名值与受保护头，签名链不可验。
- 不补：**I1 判不了**（有元素但解不出算法与签名值）。
- **D1 修正后的语义**：`protected` 不是装饰——它必须能被解析成 JSON 对象、`alg` 必须是 `EdDSA`（其余一律 `E_SIG`），并且它是签名输入的前半段。实测见 `reject/I1_protected_alg_hs256`（签名本身是合法 Ed25519，只因 `alg` 不是 `EdDSA` 而拒）与 `reject/I1_protected_tampered`（`protected` 换成另一个合法头，签名就对不上）。
- payload 的构造按 A2A §8.4.2：去掉 `signatures`、用 RFC 8785 规范化；「去掉带默认值的成员」这一步在本实现是空操作（三份 schema 无 `default`），记入 G18。

### 2.5 `send.origin`（string，did，必填）

- 出处：SPEC §7 第 75 行（判定第 2 步「`origin` 与签名者一致？」）；§4 第 46 行必填清单漏列。缺口：G10（必填性）、G3（签名者是否由 `from` 派生）。
- 为什么必须补：I1 的比较对象就是它。
- 不补：**I1 判不了**——「B 转发 A 的信封」在结构上无法与「B 自己发的信封」区分，E_FORWARD 没有触发条件。

### 2.6 `send.sig`（string，必填）

- 出处：SPEC §7 第 73 行（判定第 1 步验签）、`docs/01-principle.md` §7 第 147 行（「验签发单」）；§4 必填清单与 README 示例都没有。缺口：G11（签名对象未规定）、G12（编码未定）、G23（必填性未定）。
- 为什么必须补：判定链第一步就要它。
- 不补：**I1 判不了**；并且 I2/I3 的拒绝回执会与「伪造单据」混在一起，无法区分「越权被拒」与「签名是假的」；I3 的高风险动作也可无签名发起，`by`/执行者追责断链。

### 2.7 `send.deadline`（string，date-time，本阶段设为必填）

- 出处：SPEC §4 第 48 行（过期后单据自动失效、对端不需处理）、§8 第 83 行（`E_DEADLINE`）。缺口：G9（归属与必填性未定）。
- 为什么必须补：I6 由两半构成——`base` 不匹配（E_STALE）与过期失效（E_DEADLINE）；有无 `deadline` 决定对端还能不能判「这单该不该处理」。
- 不补：**I6 一半判不了**——过期分支永不成立，被拖很久的单据仍会被当有效单据处理，I6 只守住并发写、守不住时间维度。

### 2.8 `receipt.rev`（string，声明但**不设为必填**）

- 出处：`docs/01-principle.md` §5 第 101 行（执行后的新版本，下一单靠它续接）、§7 第 155-156 行（校验 `rev` 从 rev-18 到 rev-19）；SPEC §5 第 53 行必填清单没有。缺口：G1（规范冲突）、G8（编号格式与单调规则未定）。
- 为什么必须补：发送方只能知道「我这单基于 rev-18」，需要回执告知「对端现在推进到哪」，下一单的 `base` 才有来源。
- 不补：**I6 在回执侧判不了**。
- 为什么不设为必填：G1 是规范冲突，本阶段不替规范裁决，只保证该字段不被 `additionalProperties: false` 误拒。

### 2.9 `receipt.answer`（声明但**不设为必填**，不约束类型）

- 出处：`docs/01-principle.md` §5 第 95 行、README 第 70 行。缺口：G1（冲突）、G16（类型未定）。
- 与不变量的关系：**不是** I1/I2/I3/I6 的判定输入。声明的唯一理由是 `additionalProperties: false` 下不声明会直接拒掉 README 第 62-72 行的回执示例，L4/L5 的内容无处承载。

### 2.10 `receipt.code` / `receipt.next`（声明，按 SPEC §5 第 54 行条件必填）

- 出处：SPEC §5 第 54 行（`ok: false` 必须带 `code` 与 `next`）、§8 第 83 行（错误码表）。缺口：G14（`NEED_USER_CONFIRM` 不在 §8 表内，故 `code` 未用 `enum`）、G15（`next` 类型未定）。
- 与不变量的关系：不是判定输入，但是**拒绝理由的载体**——I2 的 E_SCOPE、I3 的 NEED_USER_CONFIRM、I6 的 E_STALE 全靠 `code` 才能被机器分辨是哪条不变量拒的。

### 2.11 `send.confirm`（object，`{ by, order, scope, sig }`，scope 为 `plan.confirm` 时必填）· **实现补充**

> **标注：本字段为实现补充（用户 2026-12-21 确认）。SPEC.md 与 docs/01-principle.md 均未定义该字段，SPEC §3 第 40 行、§7 第 78 行只提出「本人当次确认」这一要求，没有任何载体。**

| 子字段 | 类型 | 语义 | 出处/依据 |
| --- | --- | --- | --- |
| `by` | string（did） | 被授权人 | 用户追加确认；其 did 与 `origin` 同源（代表层持该自然人密钥，SPEC §2 第 23 行） |
| `order` | string | 绑定的单据 id | 用户追加确认；绑定到一单，防跨单复用（SPEC §4 第 49 行「单据不可复用」同理） |
| `scope` | string（同 scope 六值枚举） | 本次动作 | 用户追加确认；绑定到一次动作，防跨域复用（SPEC §3 第 40 行） |
| `sig` | string | 被授权人的 Ed25519 签名 | 用户追加确认：「必须能被 verify 用 Ed25519 独立验签，不能只是布尔」 |

- 为什么必须补：I3 要求「高风险动作永远需要本人当次确认，不可被任何关系类型预先授予」，但原三份 schema 里没有任何字段能携带「这一次、对这一单、对这个动作」的确认。布尔字段不够——布尔是自称，无法区分「A 本人签的」与「B 的代表层自己填的」。
- 不补：**I3 完全判不了**——只能判到「scope 是不是 `plan.confirm`」，判不了「本人是否当次确认过」，`partner` 的预授就能替代本人确认，正是 I3 要禁止的行为。
- `scope == plan.confirm` 时由 `allOf/if-then` 强制 `confirm` 必填；普通域不要求，避免把低风险动作也拦在门外。
- 附带的实现约定（缺口 G22）：`confirm.by` 必须等于本单据的 `origin`；`confirm.order` 等于 `order`；`confirm.scope` 等于 `scope`；签名对象是「除 `sig` 外全部字段的 RFC 8785 序列化」（复用 SPEC §5 第 55 行给回执定的签名对象口径）。这些绑定规则出自 I3 语义推导，**SPEC 未写**。
- **G22 用户裁决（2026-12-21）**：接受当前实现但不算已解决——`confirm.by` 与 `origin` 同源、**共用一把 Ed25519 密钥**，标记为**已知降级**。因此 `reference/verify.mjs` 在遇到 `confirm.by === order.origin` 时必须打印一行 `WARNING: I3 当前只在同源密钥假设下成立`（不改变 pass/fail），专用正例为 `fixtures/pass/partner_plan_confirm_same_origin`；该降级同时写进 `README.md` 与 `SPEC.md` 的「实现状态」小节（SPEC 只新增实现状态，判定口径与不变量条文未动）。
- 由此带来的能力边界：现在的 `confirm.sig` 证明的是「持这把代表层密钥的人确认了这一次动作」，**不是**「自然人本人用独立密钥确认」。要让 I3 完整成立，需要自然人侧独立密钥或一个 principal 授权链（G22 仍开）。

---

## 3. 被复用、未新增的字段（含「为什么不加关系类型字段」）

| 字段 | 位置 | 复用理由 |
| --- | --- | --- |
| `amb` | send / receipt | 整数主版本，SPEC §10 第 95 行已定义。 |
| `order` | send / receipt / confirm | 已承载「一单一终态」与「确认绑定到哪一单」，未新增 `order_id` 之类别名。 |
| `from` / `to` | send | 已承载双方 did，未新增 `sender` / `recipient`。 |
| `scope` | send / confirm | 已承载域；只收紧为文档出现的六个取值的 `enum`（SPEC §3 第 31-37 行），未新增 `ceiling` 字段。 |
| `base` | send | 已是「发送方最后一次看到的对端版本」，I6 发送侧判定全依赖它，未新增 `expected_rev`。 |
| `ask` | send | 已承载请求内容；内部结构未定义（G7），不臆造。 |
| `ok` / `at` / `by` | receipt | SPEC §5 第 53 行已定义；`by` 复用作「签名者 = 实际执行者」。 |

**刻意不新增的两类字段：**

1. **关系类型（`type`）不进信封**。I2 的 `ceiling(type)` 由接收方本地账本求值（SPEC §3、§7 第 77 行；`docs/00-research.md` §1.2）。把关系类型写进单据等于让对方声明自己该被授什么，反而破坏 I2。所以 I2 的结构性依赖只有 `scope`。
2. **对端当前版本不进信封**。`base` 由发送方写，`rev` 由接收方在回执里写，其余版本信息属本地状态。

---

## 4. 四条不变量 → 字段依赖摘要

| 不变量 | 依赖字段 | 判定还缺什么（第 6 节） |
| --- | --- | --- |
| **I1 不可传递** | `card.amb_ext.did`、`card.amb_ext.publicKey`、`card.signatures[].protected/.signature`、`send.from`、`send.origin`、`send.sig` | 「签名者」是否由 `from` 派生（G3）；单据签名对象未规定（G11）、编码未定（G12） |
| **I2 不可越权** | `send.scope`（enum 六值）+ 本地账本的 `type → ceiling`、`revoked`（不入信封） | 三层判定的先后（G4）；**`granted` 目前未参与判定**（G4，测试发现 D2）；关系类型由谁判定（SPEC §3 第 42 行 TODO） |
| **I3 不可预授** | `send.scope`（识别 `plan.confirm`）、`send.order`、**`send.confirm.by` / `.order` / `.scope` / `.sig`**（实现补充） | 身份归属与绑定规则未写进 SPEC（G22，已按裁决标为已知降级）；确认的有效期/单次性未定 |
| **I6 版本不覆盖** | `send.base`、`send.deadline`、`receipt.order`、`receipt.rev`（声明未必填） | `base` 校验插在六步判定的哪一步（G2）；`rev` 必填性冲突（G1）；`base`/`rev` 编号格式与单调规则未定（G8） |

---

## 5. 三份 schema 的 required 与 SPEC 必填清单的差异

| schema | `required` | 与 SPEC 的关系 |
| --- | --- | --- |
| card | `amb_ext`（内层 `did`、`publicKey`）、`signatures` | SPEC §2 只给语义，字段名与命名空间为本阶段取定；A2A v1.0 §4.4.1 的成员进白名单但**未**设为必填（A2A 自身的必填如 `name`/`version` 未强制，G21） |
| send | `amb`、`order`、`from`、`to`、`scope`、`base`、`ask`、**`origin`**、**`sig`**、**`deadline`**（`scope == plan.confirm` 时再加 **`confirm`** 及其四个子字段） | 前 7 项 = SPEC §4 第 46 行；后 3 项为 I1/I6 判定所需；`confirm` 为用户确认的实现补充 |
| receipt | `amb`、`order`、`ok`、`at`、`by`、`sig`（`ok:false` 时追加 `code`、`next`） | 严格等于 SPEC §5 第 53-54 行；`rev`/`answer` 声明为可选 |

---

## 6. 未解决规范缺口清单（只记录，不解决）

**判定顺序类**

1. **G1 · `receipt.rev` / `answer` 冲突**：`docs/01-principle.md` §5 第 95 行、§7 第 155 行与 README 第 69-70 行列为回执组成，SPEC §5 第 53 行必填清单没有。本阶段：声明为可选、不设必填。后果：I6 回执侧只能「有 `rev` 就判、没有就跳过」。
2. **G2 · I6 的 `base` 校验位置未定**：SPEC §7 第 73-79 行六步里没有 E_STALE 与 E_DEADLINE 这两步。`reference/verify.mjs` 暂用「验签 → origin → 关系 → ceiling → deadline → base → confirm」的顺序（见第 8 节），需与 §7 同步定稿。
3. **G3 · I1 的「签名者」是否由 `from` 派生未定义**：若签名者身份来自 `from`，则「`origin ≠ from`」与「签名者 ≠ `from`」的伪造无法区分。
4. **G4 · I2 的 `ceiling` / `granted` / `revoked` 三层顺序**：分散在 §7 第 3/4/5 步，不是同一次判定，短路顺序影响返回码；§3 第 42 行 TODO（关系类型由谁判定）未解。
5. **G5 · I3 的「本人当次确认」在 SPEC 里仍无字段**：本阶段按用户确认以 `send.confirm`（实现补充）落地，但 SPEC §3 第 40 行、§7 第 78 行未收录该字段，§7 第 5 步与 I4（账本已授）仍混同——下次改 SPEC 时须把 `confirm` 写进 §4/§7。

**字段与类型类**

6. **G6 · I5 终态唯一是跨单据约束**：单份 schema 表达不了「同一 `order` 只能有一张终态回执」，需实现侧按 `order` 去重。
7. **G7 · `ask` 内部结构未定义**：若对 `ask` 强制 `additionalProperties: false`，任何单据都会不合法；只在三份 schema 的根对象（及 `amb_ext`、`confirm`、`signatures` 这类结构已知的子对象）上强制。
8. **G8 · `order` / `base` / `rev` 的编号格式与单调规则未定**：三者均为 `string`，I6 只能做相等比较，判不了「新版本是否向前」。
9. **G9 · `deadline` 归属与必填性未定**：本阶段按 I6 设为必填；若 SPEC 定稿为可选，I6 时间维度退化为「有则判」。
10. **G10 · `origin` 归属与必填性未定**：本阶段按 I1 设为必填；若改为从 `from` 派生，I1 的判定对象要重写（与 G3 联动）。
11. **G11 · 单据自身的签名对象未规定**：SPEC §5 第 55 行只规定回执签名「除 `sig` 外全部字段的 RFC 8785 序列化」，单据无同类条款。
12. **G12 · `sig` 与 `signatures[]` 的编码未定**：JWS 序列化形态（扁平/紧凑/一般）、是否 base64url、是否 detached，SPEC 只写「JWS + RFC 8785」。
13. **G13 · 与 A2A v1.0 Agent Card 的成员冲突**（已按 2026-12-21 追加确认 + D6 处理）：原 `additionalProperties: false` 会拒掉真实 A2A 卡。现顶层白名单 = A2A v1.0 §4.4.1 的全部 14 个成员（`name`/`description`/`supportedInterfaces`/`provider`/`version`/`documentationUrl`/`capabilities`/`securitySchemes`/`securityRequirements`/`defaultInputModes`/`defaultOutputModes`/`skills`/`signatures`/`iconUrl`）+ `amb_ext`；`signatures` 项按 §4.4.7 收 `protected`/`signature`/`header`。**0.3.x 遗留名（`url`/`protocolVersion`/`preferredTransport`/`supportsAuthenticatedExtendedCard`/`additionalInterfaces`/顶层 `extensions`/`security`）在官方 v1.0 文档里已不存在，按「有依据才加」不进白名单**，若需要兼容 0.3 卡须另行裁决（见 G21）。
14. **G14 · `code` 取值集合不闭合**：SPEC §8 第 83 行七个错误码没有 §7 第 78 行的 `NEED_USER_CONFIRM`，故未用 `enum`。
15. **G15 · `next` 的类型与结构未定**：现为空约束。
16. **G16 · `answer` 的类型未定**：README 示例为对象，SPEC 未规定，现为空约束。
17. **G17 · 公钥字段名与编码未定**：取 `amb_ext.publicKey` + base64url 无填充 43 字符；是否改用 JWK/multibase 需追认。
18. **G18 · `signatures[]` 的多签与 `header` 未处理**：结构按 A2A v1.0 §4.4.7 收了可选 `header`，但本实现（测试发现 D12）**只验第 0 个签名**、不读 `header`，也不做「去掉带默认值成员」这一步（三份 schema 无 `default`，当前为空操作）。多签名顺序与「至少要几个签名才算数」未定。
19. **G19 · `did` 切片长度是否恒为 22 未规定**：schema 按 SPEC §2 第 23 行字面值 `{22}` 强制。
20. **G20 · L1–L5 送达分级没有对应字段**：回执里没有字段可标称级别，L5 只能靠「有签名回执」隐式表达。
21. **G21 · A2A 白名单的成员来源与强制度**：白名单已对齐官方 §4.4.1 的 14 个成员（依据：`a2a-protocol.org/latest/specification/` 4.4.1/4.4.7/8.4.2，2026-12-22 抓取；`supportedInterfaces`、`signatures` 另有本仓库 `docs/00-research.md` §2.2 佐证）。仍未定：(a) 是否强制 A2A 自身必填项（`name`/`description`/`version`/`supportedInterfaces`/`capabilities`/`skills`/`defaultInputModes`/`defaultOutputModes`）——现只强制 `amb_ext` 与 `signatures`；(b) 是否需要兼容 0.3.x 遗留成员（`url`/`protocolVersion`/`preferredTransport`/`supportsAuthenticatedExtendedCard`/`additionalInterfaces`/顶层 `extensions`）——官方 v1.0 全文 0 命中，故未加。
22. **G22 · `send.confirm` 的身份归属与绑定规则未写进 SPEC（已按 2026-12-21 裁决标为已知降级）**：`confirm.by` 与 `origin` 同源、共用一把 Ed25519 密钥；`by == origin`、`order`/`scope` 必须等于单据值、签名对象为 JCS(confirm − sig) 均由 I3 语义推导。已落地三处：`README.md` 与 `SPEC.md` 的「实现状态」小节、verify 的同源 warning、`fixtures/pass/partner_plan_confirm_same_origin`。**接受但不算已解决**，自然人独立密钥仍未定。
23. **G23 · `send.sig` 的必填性未定**：SPEC §4 第 46 行必填清单与 README 第 47-58 行示例均无 `sig`，本阶段按 I1 设为必填。
24. **G24 · schema 是入口闸门，verify 不做 schema 校验**（测试发现 D3）：`reference/verify.mjs` 只做手写的 required/枚举检查，**不实现** `additionalProperties`、`pattern`、`format` 等 JSON Schema 关键字。口径：输入必须先过 `schema/*.json`，verify 假设输入已合法；因此 `url` 之类的未知字段在 verify 里不会导致拒绝，只会被 schema 拒。
25. **G25 · `ledger.revoked` 缺省视为「未撤销」（fail-open）**（测试发现 D7）：本地账本约定缺口。缺字段时不拒绝，等 SPEC 规定账本必填项后再收紧。
26. **G26 · `ledger.granted` 不参与判定**（测试发现 D2）：verify 只判 `ceiling` 与关系是否存在/撤销；`granted`（I4 的「已授过」）未读。属 G4（ceiling/granted/revoked 三层顺序）的一部分，本块不解决；**本文档不声称已实现 `granted`**。
27. **G27 · 与 A2A 0.3.x 不兼容（明确取舍，不写兼容层）**：用户 2026-12-22 裁决——`schema/card.json` 只认 A2A v1.0 官方 §4.4.1 的 14 个成员，0.3.x 的卡直接拒（`url`/`protocolVersion`/`preferredTransport`/`supportsAuthenticatedExtendedCard`/`additionalInterfaces`/顶层 `extensions`/`security` 均在 `additionalProperties: false` 下被拒），**不提供兼容层、不做双读**。代价：0.3.x 代表层必须升级到 v1.0 才能被本实现接受；收益：白名单与官方定义一一对应，不引入「两套成员名」的长期维护面。若将来要兼容，需另开一条裁决并同步改 G21(b)。

### 测试工程师自检项对照（D1–D12）

| 编号 | 结论 | 落点 |
| --- | --- | --- |
| D1（高）`protected` 不参与验签/从不解析 | 已修：按 JWS 扁平构造签名输入，解析 protected 并要求 `alg === EdDSA` | 本文 2.4、第 8 节；fixtures `I1_protected_alg_hs256`、`I1_protected_tampered` |
| D2（-）`ledger.granted` 未参与 | 只记录 | G4 / G26 |
| D3（-）verify 不做 additionalProperties/pattern | 只记录 | G24 |
| D4（中）公钥非法时异常穿透进程 | 已修：步 0 校验格式与 32 字节长度，非法即 `E_SIG`，`createPublicKey` 也包 try/catch | 第 8 节步 0 |
| D5（中）deadline 无时区/仅日期被接受 | 已修：强制 RFC3339 带时区，按 UTC 比较；`now > deadline` 才算过期（恰等于当前时刻有效，半开区间） | 第 8 节步 7 |
| D6（中）A2A 白名单缺成员 | 部分按官方依据处理：补齐/对齐官方 §4.4.1 全部 14 个成员；`url`/`additionalInterfaces`/`preferredTransport`/`supportsAuthenticatedExtendedCard`/顶层 `extensions` 在官方 v1.0 中不存在，未加 | G13 / G21 |
| D7（-）`ledger.revoked` 缺省 fail-open | 只记录 | G25 |
| D8（低）文档写「只用 crypto」与 import 不符 | 已修：改为「零第三方依赖，仅 Node 内置模块（crypto/fs/path），无网络」 | verify.mjs 抬头、本文第 7 节 |
| D9（低）仅含 reject/ 恒 FAILED | 已修：`(passTotal + rejectTotal) > 0` 即出结论 | 第 8 节末 |
| D10–D12 | 只记录：同源共用密钥（G22 已知降级）、`ask` 内高风险动作不判（G7）、多签只验第 0 个（G18） | G22 / G7 / G18 |

---

## 7. 校验方式与本次结果（无 npm 依赖）

不向仓库引入任何依赖：JSON 解析用 Node 内置 `JSON.parse`，draft 2020-12 元校验与实例校验用仓库外临时 venv（`jsonschema`），仓库内无 `package.json` / `node_modules`。

```bash
# 1) 合法 JSON（Node 内置）
node -e 'for (const f of ["schema/card.json","schema/send.json","schema/receipt.json"]) { JSON.parse(require("fs").readFileSync(f,"utf8")); console.log(f + ": JSON OK") }'

# 2) draft 2020-12 元校验（临时 venv 在 /tmp）
python3 -m venv /tmp/amb-schema-venv && /tmp/amb-schema-venv/bin/pip install -q jsonschema
/tmp/amb-schema-venv/bin/python -c '
import glob, json
from jsonschema import Draft202012Validator as V
for f in sorted(glob.glob("schema/*.json")):
    d = json.load(open(f, encoding="utf-8"))
    assert d["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert d["additionalProperties"] is False
    V.check_schema(d)
    print(f + ": draft 2020-12 OK, additionalProperties=false")
'

# 3) 行为校验：未知字段、顶层 amb 字段、confirm 条件必填等正反例
/tmp/amb-schema-venv/bin/python /tmp/amb_check_behaviour.py

# 4) fixtures 是否真的符合三份 schema（含 card 的 A2A 白名单与 amb_ext 命名空间）
/tmp/amb-schema-venv/bin/python /tmp/amb_check_fixtures.py

# 5) verify 阶段收口命令（零依赖）
node reference/verify.mjs fixtures
```

本次结果：1) 三份均 `JSON OK`；2) 三份均 `draft 2020-12 OK, additionalProperties=false`；3) 7 条 accept 全 PASS、15 条 reject 全 PASS（含「card 顶层出现 `did` 被拒」「`amb_ext` 内未知成员被拒」「官方 v1.0 已无 `url`/`protocolVersion`/`security` 被拒」「`plan.confirm` 缺 `confirm` 被拒」「`confirm` 内未知字段被拒」「`signatures[].header` 可选成员被接受」）；4) 14 个 fixture 用例中 13 个完全符合 schema，1 个为**预期内**不符合（见第 8 节末）；5) `pass: 4/4`、`reject: 10/10`、`RESULT: OK`、退出码 0，输出中含三行 `WARNING: I3 当前只在同源密钥假设下成立`（两个 pass 正例 + `reject/I3_consent_signature_forged`）。

补充的两组实现侧核验（脚本在仓库外，未入库）：

- **D4**：把 fixture 的 `amb_ext.publicKey` 改成 `AAA` → `得到 E_SIG`（不再抛异常穿透进程）。
- **D5**：`deadline` 写成 `2030-12-18T12:00:00`（无时区）或 `2030-12-18`（仅日期）→ `E_SCHEMA`；带 `+08:00` 偏移或带毫秒 `Z` 的合法 RFC3339，在 `now == deadline` 时判 `OK`、`now == deadline + 1ms` 时判 `E_DEADLINE`。

---

## 8. `reference/verify.mjs` 采用的判定顺序与签名对象（实现侧约定，G2 仍开放）

判定顺序（任一失败即拒并返回一个 `code`）：

| 步 | 检查 | 拒收码 | 不变量 |
| --- | --- | --- | --- |
| 0 | 结构/必填字段齐全（零依赖手写检查，等价于三份 schema 的 required 与枚举）；**`amb_ext.publicKey` 必须是 43 字符 base64url 且解出 32 字节**；**`deadline` 必须是带时区的 RFC3339** | `E_SCHEMA`（实现诊断码，非 SPEC §8 码）；公钥非法为 `E_SIG`（D4） | — |
| 1 | 被验方身份自洽：`order.from == card.amb_ext.did`，且 `did == "did:amb:" + base64url(sha256(pubkey)).slice(0,22)` | `E_SIG` | I1 |
| 2 | 卡签名（JWS 扁平）：解析 `protected` 并要求 `alg === "EdDSA"`，用 `ASCII(protected || '.' || base64url(JCS(card − signatures)))` 验签 | `E_SIG` | I1 |
| 3 | 单据验签：`order.sig` 直签，对 JCS(order − sig) 用 `from` 的公钥验签 | `E_SIG` | I1 |
| 4 | `origin == from`（签名者身份） | `E_FORWARD` | I1 |
| 5 | 关系存在且未撤销（本地账本 fixture；`revoked` 缺省按未撤销，G25） | `E_NO_RELATION` | I4/§7 第 3 步 |
| 6 | `scope` 在 `ceiling(type)` 内（SPEC §3 表；**`granted` 不参与，G26**） | `E_SCOPE` | I2 |
| 7 | `now > deadline` 才失效（`now == deadline` 仍有效，半开区间）；时间按 UTC 比较 | `E_DEADLINE` | I6 |
| 8 | `base == 本地账本当前 rev`（不等即拒，绝不静默合并） | `E_STALE` | I6 |
| 9 | `scope == plan.confirm` 时：`confirm` 存在、`confirm.by == origin`、`confirm.order == order`、`confirm.scope == scope`、`confirm.sig` 直签对 JCS(confirm − sig) 进行**独立 Ed25519 验签**；`confirm.by == origin` 时**额外打印 G22 warning**（不影响结果） | `NEED_USER_CONFIRM` | I3 |
| 10 | 全过 | `OK` | — |

三处签名对象（JCS = RFC 8785 规范化 JSON）：卡 = **JWS 扁平**：`ASCII(base64url(protected) || '.' || base64url(JCS(card − signatures)))`（A2A v1.0 §8.4.2）；单据 = 直签 `Ed25519(JCS(order − sig))`；当次确认 = 直签 `Ed25519(JCS(confirm − sig))`。后两者没有 `protected` 位（schema 里 `sig` 只是字符串，G12），与卡的 JWS 格式不一致这件事记在 G11/G12。回执的签名对象由 SPEC §5 第 55 行直接规定，不在本次 verify 范围内（本阶段不实现回执验签）。

只跑一半目录也能出结论（D9）：`node reference/verify.mjs <dir>` 只要 `pass/` 与 `reject/` 合计有 ≥1 个用例就打印 `RESULT: OK/FAILED`，退出码 0/1；目录不存在时打印错误并退出 2。

`fixtures/` 契约：`pass/<case>/` 与 `reject/<case>/` 各含 `card.json`、`order.json`、`ledger.json`（`relation`/`granted`/`revoked`/`rev`）与 `expect.json`（`{"accept": true}` 或 `{"accept": false, "code": "E_..."}`）；reject 用例的目录名以 `I1_`/`I2_`/`I3_`/`I6_` 开头，写明违反哪条不变量。

| 用例 | 构造 | 期望 | 不变量 |
| --- | --- | --- | --- |
| `pass/partner_calendar_free_busy` | partner + `calendar.free_busy`，`base` 与账本 `rev` 一致 | OK | — |
| `pass/stranger_presence_online` | stranger + `presence.online`（§3 唯一允许项） | OK | I2 的边界正例 |
| `pass/partner_plan_confirm_with_consent` | `plan.confirm` + 本人当次确认（真 Ed25519 签名） | OK | I3 正例 |
| `pass/partner_plan_confirm_same_origin` | 同上，专用于让收口输出出现 G22 warning | OK + WARNING | I3 正例 / G22 |
| `reject/I1_forwarded_origin` | 签名者是 A，`origin` 写成 C（转发冒充） | E_FORWARD | I1 |
| `reject/I1_forged_signature` | `from` 写 A，签名用 C 的私钥 | E_SIG | I1 |
| `reject/I1_protected_alg_hs256` | `protected` 的 `alg` 为 `HS256`（签名本身合法） | E_SIG | I1 / D1 |
| `reject/I1_protected_tampered` | 签名后把 `protected` 换成另一个合法头（kid 变了） | E_SIG | I1 / D1 |
| `reject/I2_scope_over_ceiling` | friend 关系调 `todo.shared`（账本 `granted` 里有，但超出 ceiling；`granted` 本身不参与判定，G26） | E_SCOPE | I2 |
| `reject/I3_plan_confirm_without_consent` | `plan.confirm` 完全没有 `confirm` | NEED_USER_CONFIRM | I3 |
| `reject/I3_consent_by_not_origin` | `confirm.by` = C，且由 C 签名 | NEED_USER_CONFIRM | I3 |
| `reject/I3_consent_signature_forged` | `confirm.by` = A（对得上），但签名用 C 的私钥 | NEED_USER_CONFIRM | I3 |
| `reject/I6_stale_base` | `base=rev-17`，账本 `rev-18` | E_STALE | I6 |
| `reject/I6_expired_deadline` | `deadline` 已过期 | E_DEADLINE | I6 |

三处需要说明的实现细节：

1. `reject/I3_plan_confirm_without_consent/order.json` 是**唯一一个预期不符合 schema 的 fixture**：schema 的 `if/then` 已经把「`scope == plan.confirm` ⇒ 必带 `confirm`」写进结构层，所以它在 schema 层就非法；保留它是为了单独验证 verify 的 I3 判定会回 `NEED_USER_CONFIRM` 而不是 `E_SCHEMA`（即 verify 不依赖 schema 校验器也能给出不变量码）。
2. 变异测试（脚本在仓库外，未入库）：逐个关掉 `origin` 比较、ceiling 检查、`confirm.sig` 验签、`base` 比较、`deadline` 比较、`order.sig` 验签、JWS 形态（退回「签名对象是 JCS 原文」）、`protected` 的 `alg` 校验，8 次变异都让对应用例从「被拒」变成「OK」或反过来，收口命令退出码变 1——说明这 8 项检查都是承重的。另外把 `pass/` 去掉只留 `reject/` 时输出 `pass: 0/0`、`reject: 1/1`、`RESULT: OK`、退出码 0（D9）。
