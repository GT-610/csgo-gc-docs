# 社区匹配协议 v1（MM/1）

- 规范版本：`1.0.0-draft`
- 协议标识：`mm/1`
- 状态：Draft（可评审，正在冻结）
- 日期：2026-11-04
- 目标客户端：CS:GO 最终 legacy 版本（2023-09，build 1575 / PatchVersion 1.38.8.1）
- 架构背景与取舍理由：[`../../design/matchmaking-architecture.md`](../../design/matchmaking-architecture.md)
- 机器可读注册表：[`registry.json`](registry.json)
- 决策记录：[`decisions.md`](decisions.md)

---

## 1. 这份规范是什么

这份规范定义**三个角色之间**如何在 CS:GO 最终 legacy 版本上完成一场社区服务器承载的匹配。它只规定**可观察的行为**：消息、状态、不变量、超时、错误语义、信任边界。

它不规定：协调器用什么语言和数据库、匹配算法怎么打分、如何部署、如何做 UI。这些是实现的自由，写进规范会让规范变成某个产品的说明书，而不是一份别人能照着实现的协议。

三个角色：

| 角色 | 运行位置 | 一句话职责 |
| --- | --- | --- |
| **Agent** | 玩家进程内的 `csgo_gc` | 代表一个 party 做全部决定；是玩家承诺的唯一写者 |
| **Coordinator**（协调源） | 任意服务器（社区自建） | 收集队列条目、组 roster、向服务器要租约、向 Agent 发报价 |
| **Server** | `srcds` 进程内的 `csgo_gc` | 声明容量、仲裁租约、校验名单、上报结果 |

一个 Agent 可以连多个 Coordinator；一个 Coordinator 可以对接多个 Server；一个 Server 可以同时向多个 Coordinator 登记。**Coordinator 之间在 v1 不通信。**

```mermaid
flowchart LR
  subgraph Players
    A1["Agent P1"]
    A2["Agent P2"]
  end
  subgraph Coordinators
    C1["Coordinator A"]
    C2["Coordinator B"]
  end
  subgraph Servers
    S1["Server S1"]
    S2["Server S2"]
    S3["Server S3"]
  end
  A1 --> C1
  A1 --> C2
  A2 --> C1
  C1 --> S1
  C1 --> S2
  C2 --> S2
  C2 --> S3
```

`S2` 同时向两个 Coordinator 登记，这是 v1 明确支持的形态：它带来真实的竞争，而竞争由服务器自己仲裁（见 [`server.md`](server.md) §4）。

---

## 2. 范围

### 2.1 在范围内

| 项 | 说明 |
| --- | --- |
| 会话建立与保活 | Agent、Server 各自的会话、凭证、重连语义 |
| 队列条目生命周期 | 入队、刷新、离队、过期、位置与预计等待 |
| 报价与承诺 | proposal / accept / commit / abort 的完整状态机 |
| 服务器租约 | 容量声明、单租约仲裁、token、续约、释放 |
| 名单与进服 | roster 下发、进服确认、名单校验、最终闸门 |
| 结果上报 | 比分、弃赛、时长、来源绑定 |
| 身份与信任等级 | 声明值、验证值、签名描述符、pin |
| 版本与能力协商 | 主版本、capability、弃用策略 |
| 一致性测试 | 必须拒绝的消息、测试向量、互操作档案 |

### 2.2 不在范围内

| 项 | 归属 |
| --- | --- |
| Coordinator 之间的联邦（peering、索引交换、租约转发） | `mm/2`（Round 2） |
| 匹配算法的具体打分与选人策略 | 实现自由（只受 §6 的语义约束） |
| 反作弊、VAC 等价物 | 服务器侧插件 |
| 官方段位体系、赛事体系 | 不存在 |
| 客户端二进制修改、Panorama 前端改造 | 主仓库已有方案，不属于协议 |
| 管理后台、计费、运营工具 | 实现自由 |
| 数据库 schema、部署拓扑 | 实现自由 |

### 2.3 边界的具体含义

下面这些是**故意不写进规范**的，写清楚是为了防止后人重新争论：

- 规范不定义"一个好局"的评分函数。它只定义：组出的 roster 必须满足条目声明的约束（人数、party 原子性、区域上限），必须能解释每一次拒绝。
- 规范不定义调度顺序。它只定义：不允许饥饿（§`coordinator.md` MM-QUEUE-007）、不允许重复投放（MM-PROP-002）。
- 规范不定义存储。它只定义：崩溃重启后，已发出的承诺必须要么可恢复、要么已超时。
- 规范不定义 Coordinator 之间怎么认识。v1 里它们不认识。

---

## 3. 规范用语

| 词 | 含义 |
| --- | --- |
| **MUST / 必须** | 绝对要求。违反即不合规，一致性测试会失败 |
| **MUST NOT / 禁止** | 绝对禁止 |
| **SHOULD / 应当** | 强烈建议。省略必须有可说明的理由，并在实现文档中记录 |
| **MAY / 可以** | 可选 |
| **REQUIRED-BY** | 该要求由哪条上层不变式派生 |

每个规范性要求有稳定编号（`MM-<域>-<三位数字>`）。**编号一旦发布永不复用、永不重排**；删除的要求标记为 `WITHDRAWN`，保留编号。这是本文档能长期维护的前提。

---

## 4. 角色、信任边界与最坏假设

### 4.1 信任边界

| 边 | 谁信谁 | 边界上能保证什么 |
| --- | --- | --- |
| Agent ↔ Coordinator | Agent 信任 Coordinator 只能**提议**，不能强制；Coordinator 不信任 Agent 的 account id 声明 | TLS + 会话；身份是声明值 |
| Coordinator ↔ Server | 双向 TLS 之上的服务器长密钥签名；Coordinator 不信任 Server 的容量声明之外的东西 | 服务器身份由 `server_id` + 公钥绑定 |
| Server ↔ Client（游戏内） | 服务器是最终闸门 | 见 §`server.md` §6、`sv_lan` 取舍 |
| Agent ↔ Client（进程内） | 完全信任（同进程） | — |

### 4.2 最坏假设

规范按下面的最坏情况设计。任何实现都不能假设更好的条件：

1. **任何 Coordinator 都可能作恶或出错**：它可以发任意 proposal、任意 roster、任意延迟。Agent 必须能在本地拒绝而不产生副作用。
2. **任何 Server 都可能作恶或出错**：它可以对同一个名额组接受两个租约（如果它有 bug）。因此 Agent 侧不能依赖服务器租约的唯一性来保护自己——玩家的单写者必须独立成立。
3. **网络会分区、进程会崩溃**：任何没有超时的状态都是设计错误。
4. **ftime 不可信**：不假设时钟同步，所有时效都是相对毫秒。
5. **玩家身份在进服前不可验证**：Steam 的 `AuthenticateUserTicket` 需要该 AppID 的发行商 Web API key，社区运营者拿不到。因此队列期只有声明值；唯一强验证点是服务器接受连接时。

### 4.3 由此推出的两条铁律

> **铁律 1（玩家单写者）**：Agent 在任一时刻最多持有**一个**已提交的 match。它由 Agent 本地状态机保证，不依赖任何外部服务。
>
> **铁律 2（服务器单租约）**：Server 在任一时刻对每个 slot group 最多发出**一个**有效租约。它由 Server 本地状态机保证，不依赖任何外部服务。

这两条是整个协议不需要分布式共识的全部原因。任何新增特性都不得削弱它们；削弱它们的提案必须走主版本变更（§8）。

---

## 5. 术语

| 术语 | 定义 |
| --- | --- |
| **party** | 匹配的原子单位。一个 party 的成员必须整队进同一局，不能拆分、不能缺席 |
| **party_key** | party 的稳定标识。v1 由 Agent 从 `lobby_id` 派生；无 lobby 时由成员集合派生 |
| **entry** | 队列条目。一个 party 在一个 Coordinator 上的一个排队实例 |
| **queue entry state** | `queued` / `matched` / `committed` / `live` / 终止态 |
| **proposal** | Coordinator 发给 Agent 的**建议**。没有约束力 |
| **accept** | Agent 对一个 proposal 的**有约束力**应答。发出即进入该 match 的候选态 |
| **commit** | Coordinator 对 accept 的确认，携带 reservation token。**这一步让 match 成立** |
| **match** | 一次对局尝试。身份是 `(coordinator_id, match_id)` |
| **lease** | Coordinator 对 Server 某个 slot group 的限时占用 |
| **slot group** | 服务器上可独立分配的一组名额。v1 只有 `default` |
| **reservation token** | 不透明字符串，绑定一次 match 与一次预留；进服时可被服务器校验 |
| **Coordinator ID** | `sha256:` + 公钥 SHA-256 的小写 hex。身份是密钥，不是域名 |
| **capability** | 命名的可选行为开关，形如 `mm.cap.<name>` |
| **timeout** | 相对毫秒数，从**接收方收到消息的时刻**起算 |

一个容易混淆的点，先钉死：

> **proposal 不是承诺，accept 也不是胜利。** 只有 `match.commit` 到达 Agent，并且 Agent 已把 reservation 交给客户端（即进入 `committed` 状态），这一局才在 Agent 侧成立。在此之前任何一步失败，玩家都应回到队列，且不损失已等待的时间。

---

## 6. 设计不变量

下面九条是所有消息定义的依据。测试用例直接引用编号。

| 编号 | 不变量 | 由谁强制 | 执行条款 |
| --- | --- | --- | --- |
| **INV-1** | 一个 Agent 在任一时刻最多处于一个已提交的 match | Agent（本地） | `MM-AGENT-010`、`MM-SM-020/021/022` |
| **INV-2** | 一个 Server 的每个 slot group 在任一时刻最多有一个有效 lease | Server（本地） | `MM-LEASE-020/023`、`MM-SM-060` |
| **INV-3** | 没有有效 lease 的 Coordinator 禁止发送 proposal | Coordinator（本地 + 服务器可观测） | `MM-PROP-001`、`MM-PROP-002` |
| **INV-4** | 一切占用都有 TTL；过期即释放，不需要对方确认 | 全体（各自本地时钟） | `MM-WIRE-110/111`、`MM-QUEUE-003`、`MM-PROP-030`、`MM-LEASE-041` |
| **INV-5** | party 不可拆分；人数不足即整队失败，不存在"9 人等 1 人" | Coordinator | `MM-MATCH-002`、`MM-PROP-050`、`MM-PROP-011` |
| **INV-6** | 一局要么在某个 Coordinator 内完整成立，要么整体回滚；不存在跨 Coordinator 的半局 | Coordinator + Agent | 源内：`MM-COMMIT-001/021`；源间：INV-1 + INV-2 |
| **INV-7** | 失败必须可解释：每个拒绝都带稳定原因码 | 全体 | `MM-MSG-026`、`MM-MSG-025`、`MM-MSG-045`、`MM-PROP-024`、`MM-COMMIT-007`、`MM-MSG-059` |
| **INV-8** | 只有拿到该 match 有效 reservation 的一方，才能代表该 match 上报结果 | Server + Coordinator | `MM-RESULT-014`、`MM-SEC-076` |
| **INV-9** | 未知字段、未知 capability、未知消息类型不得中断既有会话 | 全体 | `MM-VER-001/002/003`、`MM-SM-001/002` |

**INV-4 的推论**：本协议没有"删除"操作，只有"过期"。所有对象靠 TTL 自愈。这消除了绝大多数需要两阶段提交的场景。

**INV-6 的作用域值得说清**：它分成两半。源内（一个 Coordinator 把一局发出去）靠 `MM-COMMIT-001`（全 accept 后才发）与 `MM-COMMIT-021`（要么全发要么全不发）保证原子性。源间（两个 Coordinator 之间）根本不需要额外机制——两局不可能同时成立，因为服务器只有一个租约（INV-2），玩家只有一个 `m_commit`（INV-1）。**"不存在跨 Coordinator 的半局"是 INV-1 与 INV-2 的推论，不是一条独立的实现要求。**

---

## 7. 文档地图

| 文件 | 内容 | 读者 |
| --- | --- | --- |
| [`index.md`](index.md) | 目录入口：一页看懂规范边界与状态 | 全部 |
| `README.md`（本文） | 范围、角色、不变量、版本承诺、一致性档案 | 全部 |
| [`wire.md`](wire.md) | 传输绑定、信封、幂等、长轮询、错误码、限流、时间 | 全部 |
| [`messages.md`](messages.md) | 每条消息的完整字段表：类型、必填性、约束 | 实现者 |
| [`state-machines.md`](state-machines.md) | 三张状态×事件矩阵，钉死"这个状态下收到这条消息做什么" | 实现者 |
| [`statemachine.json`](statemachine.json) | 状态转移表的机器可读形式（220 条） | 实现者、校验器 |
| [`sm.mjs`](sm.mjs) / [`sm-vectors.mjs`](sm-vectors.mjs) | 参考状态机与行为断言 | 实现者、测试者 |
| [`security.md`](security.md) | 密钥、描述符签名、pin、身份分层、滥用边界 | 全部 |
| [`agent.md`](agent.md) | Agent 状态机、多源策略、9101/9104/9107 映射、连接驱动 | GC 实现者 |
| [`coordinator.md`](coordinator.md) | 队列、匹配语义约束、报价、提交、补偿、运维接口 | 协调器实现者 |
| [`server.md`](server.md) | 注册、心跳、租约、预留、名单、结果、`sv_lan` 取舍 | 服务器实现者 |
| [`end-to-end.md`](end-to-end.md) | 一局完整样例，带真实取值与失败路径 | 实现者 |
| [`conformance.md`](conformance.md) | 测试分组、必须拒绝的输入、互操作套件、档案矩阵 | 测试者、第三方实现者 |
| [`coverage.md`](coverage.md) | 每条需求的可测性分类（T/C/A）与已知不可测项 | 评审者 |
| [`registry.json`](registry.json) | 消息、错误码、capability、状态的机器可读清单 | 代码生成、CI |
| [`schema.json`](schema.json) | 字段级 JSON Schema 与跨字段约束（机器可读的 messages.md） | 实现者、校验器 |
| [`validate.mjs`](validate.mjs) | 零依赖校验器，只用 schema.json 用到的关键字 | 实现者 |
| [`vectors.mjs`](vectors.mjs) | 可执行测试向量：正例、反例、容错 | 测试者 |
| [`check.mjs`](check.mjs) | 交叉校验脚本，`node check.mjs`，非零退出即不合规 | CI |
| [`decisions.md`](decisions.md) | 关键取舍的决策记录（为什么这样定） | 维护者 |

阅读顺序：先本文，再 `wire.md`，然后按角色读 `agent.md` / `coordinator.md` / `server.md`。

`design/matchmaking-architecture.md` 保留"为什么这么设计"的长篇论证；本目录只写"是什么、必须怎样"。两者冲突时**以本目录为准**。

---

## 8. 版本与兼容承诺

### 8.1 版本标识

协议主版本是路径与信封里的整数：`mm/1`，信封字段 `"v": 1`。

- **主版本变更**（`mm/2`）：删除消息、删除字段语义、改变不变量、收紧 MUST。不与 `mm/1` 兼容。
- **次版本变更**（`1.x`）：新增可选消息、新增 capability、放宽 MUST、新增错误码。次版本不通过信封里的整数 `v` 单独协商；它只能通过 `caps`、新增消息和可选字段表达，向下兼容，老实现忽略即可。
- **勘误**：澄清措辞，不改行为。

规范文档版本 `1.0.0-draft` 使用语义化版本：`MAJOR.MINOR.PATCH`。`MAJOR` 跟协议主版本走。

### 8.2 兼容规则

| 编号 | 要求 |
| --- | --- |
| **MM-VER-001** | 接收方遇到未知信封字段必须忽略，不得报错。 |
| **MM-VER-002** | 接收方遇到未知 `type` 的**请求**必须回 `unsupported` 错误码，且不得关闭会话。 |
| **MM-VER-003** | 接收方遇到未知 `type` 的**事件**必须忽略并记录，不得关闭会话、不得改变状态。 |
| **MM-VER-004** | 实现必须处理当前主版本信封 `v: 1` 以及自身支持的次版本行为；高于自身主版本的请求回 `unsupported_version`。次版本能力通过 `MM-VER-005` 规定的 capability、新消息或可选字段承载。 |
| **MM-VER-005** | 任何行为变更必须由新 capability 或新消息承载。禁止在既有消息上做静默语义变更。 |
| **MM-VER-006** | 删除字段前必须至少经历一个次版本的 `deprecated` 标注期，且不得早于标注后 12 个月。 |
| **MM-VER-007** | capability 名称一旦发布不得改变含义；只能新增同类能力。 |
| **MM-VER-008** | 状态的**数值**与**字符串**映射是规范的一部分，不得由实现自行扩展或改变含义。**状态类**枚举（`state` 字段）是**闭合**的：接收方遇到未登记的值 MUST 视为协议错误。 |
| **MM-VER-009** | **原因类**枚举（`reason` 字段：`proposal.reject`、`match.abort`、`match.ended`、`server.release`、`queue.leave`、`server.reserve_ack`、`lease.release`）是**开放**的：新增值属次版本，接收方遇到未登记的值 MUST 按 schema 里登记的 `unknownFallback` 降级处理，MUST NOT 拒收整条消息。原因枚举 MUST NOT 采用闭合语义 |

### 8.3 弃用流程

1. 在规范中标注 `deprecated since 1.x`，写入 `registry.json` 的 `deprecated` 数组。
2. 同时提供等价的新路径，并在 `decisions.md` 记录迁移理由。
3. 至少保留 12 个月，或两个主版本，取更长者。
4. 移除只在主版本变更中发生。

### 8.4 冻结判据

规范从 Draft 转为 Frozen 的条件（缺一不可）：

1. `wire.md`、`agent.md`、`coordinator.md`、`server.md` 中所有 MUST 都有编号且有对应测试用例。
2. 至少一个**非参考实现**的 Coordinator 通过 `conformance.md` 的 Coordinator-Core 档案。
3. 至少一个 Agent 实现在另一个 Coordinator 上完成端到端 10 人对局。
4. `registry.json` 与各文档交叉校验通过（CI 脚本）。
5. `sim.mjs` 的 11 个场景全绿——规范自己的状态机必须能跑完一整局，且失败路径都能收敛（ADR-028）。
6. `decisions.md` 中所有"待定"项已关闭。

---

## 9. 一致性档案（Conformance Profiles）

实现不必实现全部。声明支持哪些档案，测试就按档案验收。

| 档案 | 需要实现 | 最小可用形态 |
| --- | --- | --- |
| **Agent-Core** | `wire` + `session` + `queue` + `proposal` + `commit` + `abort` + 单源 | 能连一个 Coordinator 完成一局 |
| **Agent-Multi** | Agent-Core + 多源策略 + 仲裁窗口 | 同时连 ≥2 个 Coordinator，不出现双提交 |
| **Coordinator-Core** | `wire` + `session` + `queue` + `proposal` + `commit` + `abort` + `lease` + `server` | 能组 5v5 并向一台服务器要租约 |
| **Server-Core** | `wire` + `server` + `lease` + `roster` + `result` | 能注册、接受租约、校验名单、上报结果 |
| **Secure-Transport** | 双向 TLS + 描述符签名 + 公钥 pin | 见 `security.md` |
| **Strict-Identity** | `sv_lan 0` + 服务器强校验 roster | 见 `server.md` §6 |

规范区分 **MUST 档案**（Core 系列，缺一不可）与 **MAY 档案**（Secure-Transport、Strict-Identity，`capability` 声明）。一个只实现 `mm/1` 最小集但**在档案内完全合规**的实现，是合法的 v1 实现——这点必须坚持，否则规范会退化成一堆可选项的堆砌。

### 9.1 能力清单（Capabilities）

能力是**可选行为**的唯一开关。名称一旦发布不得改变含义（`MM-VER-007`）；未知能力名必须被忽略（`MM-VER-001`）。

本表是能力的唯一权威定义，其他文档只引用不重复。

| 能力 | 声明方 | 含义 | 未声明时 |
| --- | --- | --- | --- |
| `mm.cap.multi_source` | Agent | 支持同时连接并管理多个 Coordinator | 只能用单源；`queue_mode` 强制为 `primary` |
| `mm.cap.parallel_queue` | Coordinator | 允许同一 party 在多个源并行排队（`all` 模式） | Agent MUST 降级为 `fallback` 并告警（`MM-AGENT-021`） |
| `mm.cap.draft` | Agent + Coordinator | 支持选图（`lobby_mapveto` + `pre_match_data.draft`） | 只能固定图；`proposal` 的 `map` MUST NOT 为 `lobby_mapveto` |
| `mm.cap.strict_identity` | Server | 服务器拒绝 roster 外连接（`sv_lan 0` 前提） | 宽松模式，只能防误入（`MM-SEC-052`） |
| `mm.cap.backfill` | Coordinator + Server | **reserved，mm/1 内 MUST NOT 声明、MUST NOT 启用** | 未满员必须整局取消（`MM-ROSTER-031`、`MM-CAP-002`、`Q-09`） |
| `mm.cap.match_ttl` | Coordinator | 支持 `match.expiring` 提前通知 | Agent 忽略该事件；`match_expired` 仍必须发生（`MM-COMMIT-034`） |
| `mm.cap.federation` | Coordinator | 为 `mm/2` 联邦预留；**在 `mm/1` 会话里不可协商**，v1 实现不得在 `caps` 中声明它 | 忽略 |

**MM-CAP-001**：能力协商 MUST 取交集（`MM-WIRE-061`），会话期内不可变。
**MM-CAP-002**：能力 MUST NOT 改变 MUST 级行为，只能开启额外的 MAY 行为。若某能力能让一个 MUST 不再成立，它就不该是能力，而应进主版本。
**MM-CAP-003**：`mm.cap.federation` MUST NOT 出现在任何 `mm/1` 会话的 `caps` 中。收到它的实现 MUST 忽略（`MM-VER-001`），且 MUST NOT 因此发出任何 peer 消息。

**MM-CAP-002 是这份清单存在的理由**：能力不是"可选实现 MUST"的后门。它只描述"这个实现还多会做什么"，不描述"这个实现可以少做什么"。

---

## 10. 规范性引用

| 引用 | 用途 |
| --- | --- |
| `registry.json` | 消息名、错误码、capability、状态枚举的唯一真源 |
| CS:GO `cstrike15_gcmessages.proto`（9101/9104/9107/9106） | 客户端协议映射，见 `agent.md` §6 |
| `cstrike15_gcconstants.h` | `game_type` 组合值、服务器能力位 |
| RFC 2119 / RFC 8174 | MUST/SHOULD 语义 |
| RFC 8259 | JSON 编码 |
| RFC 3339 | 仅用于人类可读的日志；协议决策不用绝对时间 |

---

## 11. 明确不做的事（以及为什么）

这一节存在的目的是防止"顺手加一个"慢慢把协议撑破。以下每一项都曾被认真考虑并推迟：

| 不做 | 理由 | 什么时候可能做 |
| --- | --- | --- |
| Coordinator 联邦 | 需要跨源信任与评级对齐，v1 的收益不足以抵消复杂度 | `mm/2` |
| WebSocket / 服务端推送 | 客户端侧是 C++，长轮询的实现面积小一个数量级；2–4 条连接足够 | 出现 >8 个源的场景 |
| 服务器入站端口 | 让服务器处于 NAT 后也能工作 | 永不（这是刻意设计） |
| 协议内购/计费 | 与匹配无关 | 永不 |
| 全局唯一段位 | 没有全局信任根，假装有是误导 | 需要跨源护照之后 |
| 服务端渲染的匹配 UI | 客户端协议已固定 | 永不 |
| 二进制协议（protobuf over TCP） | 可调试性优先于带宽；匹配流量极小 | 不预计 |
| 在队列期验证 Steam 身份 | 拿不到发行商 key | 不可能 |

---

## 12. 如何修改本规范

1. 提 Issue 说明问题（用 `spec:` 前缀），附最小复现或反例。
2. 改动 MUST 或状态机 → 需要 `decisions.md` 新增一条记录，说明取舍与被否决的备选。
3. 改动消息/错误码/capability → 必须同步更新 `registry.json`；CI 校验两者一致。
4. 新增要求 → 分配新编号，禁止复用；同时补 `conformance.md` 的用例。
5. 规范冻结后，改动需要两个独立实现的同意（其中至少一个不是参考实现）。

---

## 附录：需求编号分配

| 前缀 | 域 | 文件 |
| --- | --- | --- |
| `MM-WIRE-` | 信封、编码、幂等、分页、限流、时间 | `wire.md` |
| `MM-SESS-` | 会话、凭证、重连 | `wire.md` / `security.md` |
| `MM-QUEUE-` | 队列条目 | `coordinator.md` |
| `MM-PROP-` | 报价与接受 | `coordinator.md` |
| `MM-COMMIT-` | 提交、承诺、回滚 | `coordinator.md` / `agent.md` |
| `MM-LEASE-` | 服务器租约 | `server.md` |
| `MM-SRV-` | 服务器注册与心跳 | `server.md` |
| `MM-ROSTER-` | 名单与进服 | `server.md` |
| `MM-RESULT-` | 结果上报 | `server.md` |
| `MM-AGENT-` | Agent 状态机与多源 | `agent.md` |
| `MM-SEC-` | 身份、签名、滥用 | `security.md` |
| `MM-VER-` | 版本与兼容 | 本文 |
| `MM-CONF-` | 一致性测试要求 | `conformance.md` |
