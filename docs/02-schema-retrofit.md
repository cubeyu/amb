# amb 0.2 · schema 落地的字段 retrofit 说明

> 阶段：**只做 schema**。本阶段不含 `reference/verify.mjs`，也不改 `SPEC.md` 一个字。
> 交付物：`schema/card.json`（README 的 agent-card）、`schema/send.json`（README 的 order / 单据）、`schema/receipt.json`（回执）。
> 目标：让 I1 不可传递 / I2 不可越权 / I3 不可预授 / I6 版本不覆盖**能判**。判定顺序上的缺口只记录（见第 6 节），不在本阶段解决。

抽取来源：`SPEC.md`（§2 第 23-25 行、§3 第 31-40 行、§4 第 46-49 行、§5 第 53-56 行、§7 第 73-79 行、§8 第 83 行、§10 第 95 行）、`docs/01-principle.md`（§2、§4、§5 第 95-116 行、§6 第 120-135 行、§7 第 147-158 行）、`README.md`（第 47-73 行示例、第 102 行目录形态）、`docs/00-research.md`（仅用于确认「不采用 supportedInterfaces 等 A2A 新成员」这一取舍，见 G13）。

---

## 1. 三份 schema 与文档语义的对应

| schema | README 语义 | 规范出处 | 根 `additionalProperties` |
| --- | --- | --- | --- |
| `schema/card.json` | agent-card（`~/.amb/agent-card.json`：身份 + 公钥） | SPEC §2 | `false` |
| `schema/send.json` | order（一次委托的单据） | SPEC §4 | `false` |
| `schema/receipt.json` | receipt（L5 的唯一凭据） | SPEC §5 | `false` |

三份均为 `$schema: https://json-schema.org/draft/2020-12/schema`，未知字段一律拒（本阶段统一口径）。

---

## 2. 新增字段逐条：为什么必须补、不补哪条不变量就判不了

以下 10 项是「SPEC §4 必填清单 / §5 必填清单 / 文档未定义」之外、本阶段落进 schema 的字段。其中第 7、8 项属于「文档已有、必填性按不变量需要取定」，第 9、10 项不承担四条不变量的判定，只是为避免 `additionalProperties: false` 误拒文档已明确存在的字段。

### 2.1 `card.did`（string，必填）

- 为什么必须补：接收方要先把「这张信封是谁发的」定位到一条可验的公钥记录，`did` 是唯一的定位键（README 第 102 行 `agent-card.json`＝身份 + 公钥；SPEC §2 第 23 行）。
- 不补：**I1 判不了**。验签必须知道「该用哪把公钥」，没有索引键就只能相信 `from`/`origin` 里的字符串，而 SPEC §2 第 25 行明确 `did` 只做索引、信任来自签名链——没有这一步，签名者身份无从确定，`origin` 与签名者的比较（§7 第 75 行）失去对象。
- 复用了 SPEC 已经给出的字面格式 `did:amb:<base64url(sha256(pubkey))[:22]>`，没有新造格式（切片长度是否恒为 22 见 G19）。

### 2.2 `card.publicKey`（string，必填）

- 为什么必须补：I1 要「验签通过后」才谈得上比较 origin 与签名者，而验签必须有 ed25519 公钥；SPEC §2 第 23 行只规定了「每个代表层一对 ed25519 密钥」，没给字段名和编码，schema 无法引用一个不存在的字段。
- 不补：**I1 判不了**（连签名的验证都做不了，§7 第 1 步就断）。另外 `did` 由 `sha256(pubkey)` 派生，没有公钥也无法校验 did 与公钥是否自洽。
- 取值：base64url 无填充的 32 字节原始公钥（`^[A-Za-z0-9_-]{43}$`）。字段名与编码是本阶段自定，见 G17。

### 2.3 `card.signatures`（array，必填，minItems 1）

- 为什么必须补：SPEC §2 第 24 行把 `signatures[]`（JWS + RFC 8785）定为**唯一信任来源**；没有它，`did` 与 `publicKey` 都只是自称。
- 不补：**I1 判不了**。I1 的判定前提是「验签通过」，而验签的信任锚在这里：不引入签名链，任何人对任何 `did` 写下任何公钥都能自称是 A，`origin` 与签名者一致性检查退化成自证。
- 结构：本阶段取 JWS 扁平 JSON 序列化的两成员 `protected` + `signature`（均 string、必填、items 层 `additionalProperties: false`），见 G18。

### 2.4 `card.signatures[].protected` / `card.signatures[].signature`（string，必填）

- 为什么必须补：`signatures[]` 若只声明为 `array of object`，实现仍然取不到签名值与受保护头，等于签名链不可验。
- 不补：**I1 判不了**（`signatures[]` 有元素但无法解出算法与签名值）。
- 注意：这是本阶段按 SPEC 提到的「JWS」取的最小成员集，是否还要 `header` / `kid` 未定，见 G18。

### 2.5 `send.origin`（string，did，必填）

- 为什么必须补：SPEC §7 第 75 行把「`origin` 与签名者一致？」写成判定第 2 步，I1 的比较对象就是它；§4 必填清单（第 46 行）漏列。
- 不补：**I1 判不了**。没有 `origin`，「B 转发 A 的信封」在结构上无法与「B 自己发的信封」区分，E_FORWARD 没有触发条件。
- 必填性为本阶段取定（SPEC 未定），见 G10；`origin` 是否可由 `from` 派生见 G3。

### 2.6 `send.sig`（string，必填）

- 为什么必须补：SPEC §7 第 73 行的判定第 1 步是验签，`docs/01-principle.md` §7 第 147 行也把「验签发单」写进走查；但 SPEC §4 必填清单和 README 的单据示例都没有 `sig`。
- 不补：**I1 判不了**（判定链第一步就无法执行），而且 I2/I3 的错误回执会与「伪造的单据」混在一起——无法区分「越权被拒」与「签名是假的」。I3 的高风险动作若能无签名发起，`by`/执行者的追责也断。
- 签名对象未规定（SPEC 只规定了回执的签名对象，§5 第 55 行），见 G11；编码未定，见 G12。

### 2.7 `send.deadline`（string，格式 date-time，本阶段设为必填）

- 为什么必须补：SPEC §4 第 48 行「`deadline` 过期后单据自动失效，对端不需处理」；I6 由两半构成——`base` 不匹配（E_STALE）与过期失效（E_DEADLINE）。运行时，一份单据有没有 `deadline` 决定了对端还能不能判「这单该不该处理」。
- 不补：**I6 一半判不了**。没有 `deadline`，过期分支永远不成立，一张被拖了很久的单据会被当成有效单据处理，I6 的「不得静默合并」只守住并发写、守不住时间维度的覆盖。
- SPEC §4 必填清单未含 `deadline`，本阶段按 I6 需要设为必填，见 G9（这是需要 SPEC 追认的一处，不是本阶段对 SPEC 的修改）。

### 2.8 `receipt.rev`（string，声明但**不设为必填**）

- 为什么必须补：`docs/01-principle.md` §5 第 101 行把 `rev` 定义为「执行后的新版本，下一单靠它续接（乐观并发）」，§7 第 155-156 行把「校验 `rev` 从 rev-18 变到 rev-19」写成 I6 的回执侧动作。
- 不补：**I6 在回执侧判不了**。发送方只能知道「我这单基于 rev-18」，无法知道「对端现在的版本推进到了哪里」，下一单的 `base` 也就无从取。
- 为什么不设为必填：SPEC §5 第 53 行必填清单没有 `rev`，而 `docs/01-principle.md` 有——两处冲突属规范缺口（G1），本阶段不替规范裁决，只保证该字段不被 `additionalProperties: false` 误拒。

### 2.9 `receipt.answer`（声明但**不设为必填**，不约束类型）

- 为什么必须补：`docs/01-principle.md` §5 第 95 行把 `answer` 与 `rev` 一起列为回执组成，README 第 70 行示例里 `answer` 是请求的实际结果。
- 与四条不变量的关系：`answer` **不是** I1/I2/I3/I6 的判定输入。声明它的唯一理由是：三份 schema 一律 `additionalProperties: false`，若不声明，README 第 62-72 行的回执示例会被直接拒，L4/L5 的内容无处承载。
- 冲突与类型同 G1、G16。

### 2.10 `receipt.code` / `receipt.next`（声明，按 SPEC §5 第 54 行条件必填）

- 为什么必须补：SPEC §5 第 54 行规定 `ok: false` 必须带 `code` 与 `next`；schema 用 `if (ok === false) then required: [code, next]` 表达该条件，`ok` 为真时不要求。
- 与四条不变量的关系：这两项是**拒绝理由的载体**，不是判定输入本身。但 I2 的 E_SCOPE、I3 的 NEED_USER_CONFIRM、I6 的 E_STALE 都要靠 `code` 才能被机器分辨是「哪条不变量拒的」，缺了它，拒收只剩一个布尔值。
- `code` 未用 `enum`：SPEC §8 的七个错误码与 §7 第 78 行的 `NEED_USER_CONFIRM` 不一致（G14），本阶段不裁决；`next` 类型未定（G15）。

---

## 3. 被复用、未新增的字段（含「为什么不加关系类型字段」）

| 字段 | 位置 | 复用理由 |
| --- | --- | --- |
| `amb` | send / receipt | 整数主版本，SPEC §10 第 95 行已定义，未新增版本枚举。 |
| `order` | send / receipt | 已可承载「一单一终态」与「当次确认绑定到哪一单」，未新增 `order_id` 之类别名。 |
| `from` / `to` | send | 已承载双方 did，未新增 `sender` / `recipient`。 |
| `scope` | send | 已承载域；本阶段只把它收紧为文档出现的六个取值的 `enum`（`plan.confirm` / `message.relay` / `calendar.free_busy` / `todo.shared` / `plan.propose` / `presence.online`，SPEC §3 第 31-37 行），未新增 `ceiling` 字段。 |
| `base` | send | 已是「发送方最后一次看到的对端版本」，I6 发送侧判定全部依赖它，未新增 `expected_rev`。 |
| `ask` | send | 已承载请求内容，内部结构未定义（G7），本阶段不臆造。 |
| `ok` / `at` / `by` | receipt | SPEC §5 第 53 行已定义；`by` 复用作「签名者 = 实际执行者」，未新增 `executor`。 |

**刻意不新增的两类字段：**

1. **关系类型（`type`）不进信封**。I2 的 `ceiling(type)` 由接收方本地账本求值（SPEC §3、§7 第 77 行；`docs/00-research.md` §1.2「关系只在用户侧」）。把关系类型塞进单据，等于让对方声明自己该被授什么，反而破坏 I2。因此 I2 的结构性依赖只有 `scope`，没有新字段。
2. **对端当前版本不进回执之外的任何地方**。`base` 由发送方写、`rev` 由接收方在回执里写，其余版本信息属本地状态。未新增 `current_rev` 之类的字段。

---

## 4. 四条不变量 → 字段依赖摘要

| 不变量 | 依赖字段 | 判定还缺什么（见第 6 节） |
| --- | --- | --- |
| **I1 不可传递** | `card.did`、`card.publicKey`、`card.signatures[].protected`、`card.signatures[].signature`、`send.from`、`send.origin`、`send.sig` | 「签名者」是否由 `from` 派生（G3）；单据签名对象未规定（G11）、编码未定（G12） |
| **I2 不可越权** | `send.scope`（enum 六值）+ 本地关系账本的 `type → ceiling`、`granted`、`revoked`（不入信封） | 三层判定的先后（G4）；关系类型由谁判定（SPEC §3 TODO） |
| **I3 不可预授** | `send.scope`（识别高风险 `plan.confirm`）、`send.order`（当次确认必须绑定到一单、且不可复用） | **「本人当次确认」没有任何字段定义**（G5）——本阶段不臆造字段，故 I3 目前只能判到「是否属高风险」 |
| **I6 版本不覆盖** | `send.base`、`send.deadline`、`receipt.order`、`receipt.rev`（声明未必填） | `base` 校验插在六步判定的哪一步（G2）；`rev` 必填性冲突（G1）；`base`/`rev` 编号格式与单调规则未定（G8） |

---

## 5. 三份 schema 的 required 与 SPEC 必填清单的差异（一目了然）

| schema | `required` | 与 SPEC 的关系 |
| --- | --- | --- |
| card | `did`、`publicKey`、`signatures` | SPEC §2 只给了语义（did / ed25519 公钥 / signatures[]），未给字段名，本阶段全部取定 |
| send | `amb`、`order`、`from`、`to`、`scope`、`base`、`ask`、**`origin`**、**`sig`**、**`deadline`** | 前 7 项 = SPEC §4 第 46 行；后 3 项为 I1/I6 判定所需，SPEC §4 漏列 |
| receipt | `amb`、`order`、`ok`、`at`、`by`、`sig`（`ok:false` 时追加 `code`、`next`） | 严格等于 SPEC §5 第 53-54 行；`rev`/`answer` 声明为可选 |

---

## 6. 未解决规范缺口清单（本阶段只记录，不解决）

**判定顺序类（按用户口径，仅记录）**

1. **G1 · `receipt.rev` / `answer` 冲突**：`docs/01-principle.md` §5 第 95 行、§7 第 155 行与 README 第 69-70 行把二者列为回执组成，SPEC §5 第 53 行必填清单没有。二者不能同时成立。本阶段处理：声明为可选属性，不设必填。后果：I6 回执侧只能「有 `rev` 就判、没有就跳过」。
2. **G2 · I6 的 `base` 校验位置未定**：SPEC §7 第 73-79 行六步里没有 E_STALE 这一步，`base` 校验与过期校验（E_DEADLINE）插在第几步、谁先拒绝，需要在 §7 定稿。
3. **G3 · I1 的「签名者」是否由 `from` 派生未定义**：若签名者身份来自 `from`，则 `origin ≠ from` 的比较与「签名者 ≠ from」的伪造无法区分；schema 同时要求 `from` 与 `origin`，一致性规则待定。
4. **G4 · I2 的 `ceiling` / `granted` / `revoked` 三层顺序**：分散在 SPEC §7 第 3/4/5 步，不是同一次判定；三层的短路顺序（无关系 → 越上限 → 已授过）影响返回的错误码。SPEC §3 第 42 行 TODO（关系类型由谁判定）仍未解。
5. **G5 · I3 的「本人当次确认」无字段定义**：SPEC §3 第 40 行、§7 第 78 行要求高风险动作必须带当次确认，但三份 schema 中没有任何字段承载它；§7 第 5 步还与 I4（账本已授）混同。本阶段**刻意不新增该字段**（避免臆造），I3 因此尚不可判。

**字段与类型类**

6. **G6 · I5 终态唯一是跨单据约束**：单份 schema 表达不了「同一 `order` 只能有一张终态回执」，需要实现侧按 `order` 去重。
7. **G7 · `ask` 内部结构未定义**：若对 `ask` 也强制 `additionalProperties: false`，任何单据都会不合法；本阶段只在三份 schema 的根对象上强制。
8. **G8 · `order` / `base` / `rev` 的编号格式与单调规则未定**：三者均为 `string`，I6 只能做相等比较，判不了「新版本是否向前」。
9. **G9 · `deadline` 归属与必填性未定**：本阶段设为必填（I6 过期分支需要）；若 SPEC 定稿为可选，I6 的时间维度就只剩「有则判」。
10. **G10 · `origin` 归属与必填性未定**：本阶段设为必填（I1 比较需要）；若改为从 `from` 派生，I1 的判定对象要重写（与 G3 联动）。
11. **G11 · 单据自身的签名对象未规定**：SPEC §5 第 55 行只规定回执签名「除 `sig` 外全部字段的 RFC 8785 序列化」，单据没有同类条款；`send.sig` 目前只能约束为字符串。
12. **G12 · `sig` 与 `signatures[]` 的编码未定**：JWS 序列化形态（扁平 / 紧凑 / 一般）、是否 base64url、是否 detached，SPEC 只写了「JWS + RFC 8785」。
13. **G13 · 与 A2A v1.0 Agent Card 的成员冲突**：SPEC §2 第 24 行「对外声明用 A2A v1.0 的 Agent Card」，而 A2A v1.0 的卡还有 `name` / `description` / `version` / `capabilities` / `skills` / `supportedInterfaces[]` 等成员（`docs/00-research.md` §2.2 第 99 行，SPEC 未采用）。本 schema 在 `additionalProperties: false` 下只接受 amb 判定所需的三项，真实 A2A 卡会被拒。是 `$ref` 官方 schema 再叠约束，还是另设 amb 命名空间，需要定稿。
14. **G14 · `code` 取值集合不闭合**：SPEC §8 第 83 行七个错误码没有 §7 第 78 行的 `NEED_USER_CONFIRM`，故未用 `enum`。
15. **G15 · `next` 的类型与结构未定**：现为空约束（无 `type`），是字符串、对象还是 A2A 状态，待定。
16. **G16 · `answer` 的类型未定**：README 示例为对象，SPEC 未规定，现为空约束。
17. **G17 · 公钥字段名与编码未定**：本阶段取 `publicKey` + base64url 无填充 43 字符；是否改用 JWK 或 multibase 需要 SPEC 追认。
18. **G18 · `signatures[]` 内部结构未定**：本阶段按 JWS 扁平序列化取 `protected` + `signature`；是否需要 `header`、`kid`、多签名顺序规则，待定。
19. **G19 · `did` 切片长度是否恒为 22 未规定**：schema 按 SPEC §2 第 23 行字面值 `{22}` 强制；若后续引入 multibase 前缀需同步改 schema。
20. **G20 · L1–L5 送达分级没有对应字段**：SPEC §6、README 第 85-91 行给了五级，但回执里没有任何字段可标称级别；L5 目前只能靠「有签名回执」隐式表达。

---

## 7. 校验方式（无 npm 依赖）

三份 schema 的合法性校验不进仓库依赖：JSON 解析用 Node 内置 `JSON.parse`，draft 2020-12 元校验用仓库外的临时 Python venv（`jsonschema`），不产生 `package.json` / `node_modules`。

```bash
# 1) 合法 JSON（Node 内置，无依赖）
node -e 'for (const f of ["schema/card.json","schema/send.json","schema/receipt.json"]) { JSON.parse(require("fs").readFileSync(f,"utf8")); console.log(f + ": JSON OK") }'

# 2) draft 2020-12 元校验（临时 venv，装在 /tmp，不入仓库）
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
```
