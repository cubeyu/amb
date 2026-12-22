# 竞品与格局：JoyAI · Muse Network · amb（2026-12-22）

## 1. Muse Network（Meta，2026-12-21 上线）

### 已核实（MacRumors / Meta 官方公告 / Unite.AI / Android Authority）

- 两个 Muse 代表层在专用 VM 之间走 E2EE 直连；Meta 后端核验身份、可拒绝或结束连接，但不中转消息、不持有可读密钥。
- 密钥协商：ML-KEM-768（后量子）+ P-521，每会话临时密钥。
- 每连接一条共享规则；默认只协调共同计划，分享更多细节前先征求许可；双方可实时旁观、随时断连。
- 连接需双方同意；邀请只能来自 FB 好友或 IG 互关。
- 网络会话独立 sandbox：网络 agent 与主 agent 隔离，主 agent 权限不自动继承；入站 agent 不能发送；独立 classifier 扫描每条入站消息挡 prompt injection；出站回复对照共享规则与原始任务复核。
- 场景：排晚餐、接孩子、航班延误重新协调、共享 Spaces。
- 封闭：双方必须使用 Muse；WhatsApp 接入稍后。
- 背景：2026 年 10 月研究者发现约 6,800 条 Muse 共享链接泄露个人信息，Meta 曾暂停共享功能。

### 未核实（公开材料未说明，不能当作已有能力）

- 是否有签名回执 / 唯一终态单据 / 撤销链。
- 是否有类型化关系上限（partner / family / colleague）。
- 是否有只追加的授权审计账本。
- 第三方 runtime 能否接入。

## 2. JoyAI（京东）

- 定位传话：「替你传话、打听消息、等待答复」；双方都需装 JoyAI。
- 寻址：手机号 / 京东账号 / Agent ID。
- 代办仅限京东生态内；回执停在「消息已接收」。

## 3. amb 的位置

### 被大厂验证的判断

- **I7 不做中继**：Meta 同样选择直连、不持钥。
- **代表层隔离**：网络会话单独 sandbox，权限不自动继承。
- **入站出站分离**：收消息的 agent 不能发，独立 classifier 挡注入。

### 仍空着的一格

- 开放协议：任意 runtime 挂代表层；开放 Agent Card。
- 关系类型上限模型。
- 签名终态回执 + 撤销账本。
- 公开 interop 目录核验。

### SPEC 待补（0.2 → 0.3）

1. 会话临时密钥：长期密钥泄露不波及历史会话。
2. 入站 agent 不可出站，配独立注入 classifier。
3. 网络会话与凭证保险库隔离，权限不继承。

### 策略判断

- 产品面（两个人的助理协调）已被 Meta / JD 占据，不做正面产品竞争。
- 协议面仍空：开放标准、跨 runtime、可审计。Meta 没动力开放花园；JD 生态封闭。
- 两人 demo 继续跑，目的是验证协议细节，不是抢产品市场。

## 来源

- https://www.macrumors.com/2026/12/21/meta-muse-network/
- https://about.fb.com/news/2026/12/muse-network-connect-your-muses-and-get-more-done-together/
- https://www.unite.ai/meta-launches-muse-network-to-coordinate-plans-between-ai-agents/
- https://www.androidauthority.com/meta-muse-network-3748978/
- https://www.digitaltoday.co.kr/en/view/142534/meta-launches-muse-network-linking-ai-assistants
