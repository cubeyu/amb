# 被大厂证实过的猜想

> 这里记录 amb 设计早期提出、后被独立大厂产品采用或证实的工程判断。
> 证实的是判断方向，不是 amb 的具体实现；大厂采用 ≠ 我们的协议细节正确。

## 已证实

| # | 猜想（我们的原始判断） | 证实方 | 证实证据 | 日期 |
| --- | --- | --- | --- | --- |
| 1 | 跨人协作不必走中心中继：直连 + 端到端加密，目录站只存哈希（I7） | Meta Muse Network | VM 间 E2EE 直连，Meta 不持钥、不中转消息 | 2026-12-21 |
| 2 | 代表层与 runtime 隔离，主 agent 权限不自动继承 | Meta Muse Network | 网络会话独立 sandbox，权限不继承 | 2026-12-21 |
| 3 | 入站与出站分离：收消息的 agent 不能发；独立注入检测 | Meta Muse Network | 入站 agent 无发送权，独立 classifier 扫描注入 | 2026-12-21 |
| 4 | 每连接单独授权，默认保守，可随时断连 | Meta Muse Network | 每连接共享规则，默认只协调计划，可实时旁观断连 | 2026-12-21 |
| 5 | 对私（两个自然人）的助理协作是真实需求 | 京东 JoyAI + Meta Muse Network | 两家在数周内先后上线双人助理协作 | 2026-12 |

## 尚未证实

| # | 猜想 | 状态 | 说明 |
| --- | --- | --- | --- |
| 6 | 消息通道不够，需要签名终态回执与撤销链 | 未证实 | JoyAI 停在 L2；Muse 公开材料未见签名回执 |
| 7 | 开放协议位仍空着，第三方 runtime 可接入 | 未证实 | 目前两个产品都是封闭花园；需后续观察 |
| 8 | 关系类型上限模型（partner / family / …）是对私必要抽象 | 未证实 | 未见任何产品实现 |

## 记录规则

- 一条猜想只有在独立产品公开材料可查证时才记“已证实”。
- 证实方只写实际采用该判断的产品，不延伸到厂商品牌全体。
- 未证实项不因大厂没做就判否，保持观察。

## 来源

- https://www.macrumors.com/2026/12/21/meta-muse-network/
- https://about.fb.com/news/2026/12/muse-network-connect-your-muses-and-get-more-done-together/
- https://www.unite.ai/meta-launches-muse-network-to-coordinate-plans-between-ai-agents/
- https://www.androidauthority.com/meta-muse-network-3748978/
