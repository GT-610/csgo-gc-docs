# 社区匹配协议 v1（MM/1）

本目录是 CS:GO 最终 legacy 版本（build 1575 / PatchVersion 1.38.8.1）上，社区匹配的**协议规范**。

它定义三个角色——玩家进程内的 Agent、社区自建的 Coordinator、`srcds` 内的 Server——之间如何完成一场由社区服务器承载的匹配。它只规定可观察的行为：消息、状态、不变量、超时、错误语义、信任边界。

它**不**规定：协调器用什么语言和数据库、匹配算法怎么打分、如何部署、如何做 UI。这些属于实现自由。规范如果绑定了某个实现，就等于把治理权交给那个实现的所有者。

## 文件

| 文件 | 内容 | 读者 |
| --- | --- | --- |
| [`README.md`](README.md) | 范围、角色、九条不变量、版本承诺、一致性档案 | 全部 |
| [`wire.md`](wire.md) | 传输绑定、信封、幂等、长轮询、错误码、限流、时间 | 全部 |
| [`security.md`](security.md) | 密钥、描述符签名、pin、身份分层、滥用边界 | 全部 |
| [`agent.md`](agent.md) | Agent 状态机、多源策略、9101/9104/9107 映射、连接驱动 | GC 实现者 |
| [`coordinator.md`](coordinator.md) | 队列、报价、提交、回滚、租约义务、运维接口 | 协调器实现者 |
| [`server.md`](server.md) | 注册、心跳、单租约、预留、名单、结果 | 服务器实现者 |
| [`messages.md`](messages.md) | 每条消息的完整字段表：类型、必填性、约束 | 实现者 |
| [`state-machines.md`](state-machines.md) | 三张状态×事件矩阵：某状态下收到某消息必须做什么 | 实现者 |
| [`statemachine.json`](statemachine.json) | 220 条状态转移的机器可读形式 | 代码生成、校验器 |
| [`sm.mjs`](sm.mjs) | 参考状态机查询工具：`node sm.mjs <role> <state> <event>` | 实现者 |
| [`sm-vectors.mjs`](sm-vectors.mjs) | 98 项状态机行为断言，含完整 happy path 与失败路径 | 测试者 |
| [`end-to-end.md`](end-to-end.md) | 一局完整样例：9101 → 9107 → 结果上报，带真实取值与失败路径 | 实现者 |
| [`conformance.md`](conformance.md) | 测试分组、必须拒绝的输入、互操作套件 | 测试者、第三方 |
| [`coverage.md`](coverage.md) | 每条需求的可测性分类（T/C/A）与已知不可测项 | 评审者 |
| [`decisions.md`](decisions.md) | 34 条决策记录与 11 个待解问题 | 维护者 |
| [`registry.json`](registry.json) | 消息、错误码、能力、状态、默认值的机器可读真源 | 代码生成、CI |
| [`schema.json`](schema.json) | 23 种消息的字段级 JSON Schema + 跨字段约束 | 代码生成、校验器 |
| [`validate.mjs`](validate.mjs) | 零依赖的 schema 校验器（第三方可直接复制） | 实现者、测试者 |
| [`vectors.mjs`](vectors.mjs) | 73 条可执行测试向量，正例与反例 | 测试者、第三方 |
| [`sim.mjs`](sim.mjs) | 确定性全链路模拟器：11 个场景，驱动一局 10 人并断言不变量 | 测试者、第三方 |
| [`check.mjs`](check.mjs) | 交叉校验脚本（`node check.mjs`） | CI |

## 两条铁律

整个协议不需要分布式共识，只因为下面两条由**本地**强制：

1. **玩家单写者**：一个 Agent 在任一时刻最多持有一个已提交的 match。由 Agent 状态机保证，不依赖任何外部服务。
2. **服务器单租约**：一台 Server 的每个名额组在任一时刻最多有一个有效租约。由 Server 状态机保证，不依赖任何外部服务。

由此推出第三条：**no lease, no proposal**——没有服务器租约的协调器不允许发报价。这把容量仲裁前移到报价之前，避免玩家"确认了又被取消"。

剩下的一切都是可用性问题（偶尔只凑到 9 个），用短 TTL + 快速 abort + 自动重排解决。引入 Raft/Paxos 只会把"几秒重试"换成"几秒选主"，不改善体验。

## 一句话立场

**proposal 不是承诺，accept 也不是胜利。** 只有 `match.commit` 到达 Agent 并且 reservation 已交给客户端，这一局才在玩家侧成立。

## 状态

`1.0.0-draft`。可以评审，尚未冻结。

冻结判据见 [`README.md`](README.md) §8.4：全部 MUST 有用例、至少一个非参考实现通过 Coordinator-Core、至少一个 Agent 实现在另一个协调器上完成端到端 10 人对局、CI 校验通过、决策记录无未关闭项。

其中 6 个字段级问题（Q-01 至 Q-06）依赖 P0 真机验证。**在此之前，规范的"结构"（消息、状态、不变量）可以冻结，"字段"（尤其 9107 的字段集）不能。**

## 与架构稿的关系

[`../design/matchmaking-architecture.md`](../design/matchmaking-architecture.md) 保留"为什么这么设计"的长篇论证与取舍背景。本目录只写"是什么、必须怎样"。

两者冲突时，**以本目录为准**。

## 校验

```sh
cd docs/spec/mm
node all-checks.mjs      # 六组检查：文档/注册表、schema/正文、向量、状态机表、状态机行为、全链路模拟
```

检查内容（6 组）：文档/注册表一致性、schema 与正文一致（含嵌套字段）、73 条 payload 向量、状态机表与正文逐格一致、98 项状态机行为断言、以及 `sim.mjs` 的 11 个确定性全链路场景（含完整 10 人对局、8 条失败/竞态/沉默路径、多源竞争与迟到 commit）。

`check.mjs` 另含这些结构性守卫：需求编号双向覆盖、**需求编号唯一定义**（撞号时总数仍然对得上，只有读者能发现）、不变量执行条款、时限阶梯自洽、端到端样例的 TTL 自洽、**v1 路由表覆盖**（任何文档用到的端点都必须在 `wire.md` 路由表中出现）、**覆盖分类总数**（摘要表的 T/C/A 数字必须与明细一致）、**代码块语言标注**（HTTP 示例不得标成 `json`）、状态机转移不重复、ADR 计数。失败即非零退出，可直接用于 CI。

## 许可

与主仓库一致（BSD-2-Clause）。规范文本可被任何人实现，实现不必开源，也不因此获得任何"官方"地位。
