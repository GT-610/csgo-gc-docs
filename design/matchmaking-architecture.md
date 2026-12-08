# 社区匹配（Matchmaking）架构设计草案

- 状态：Draft v0.2
- 日期：2026-11-02（v0.2：2026-11-04）
- 目标客户端：CS:GO 最终 legacy 版本（2023-09，build 1575 / PatchVersion 1.38.8.1）
- 相关：本仓库 #46 / #140 / Discussion #120、rawetrip/csgo-legacy-matchmaking
- **规范正文**：[`../spec/mm/`](../spec/mm/index.md)（本文只解释"为什么"，规范只写"是什么"）

> **v0.2 阅读指引**：本文的"为什么"已稳定，但具体消息与字段已迁到 `docs/spec/mm/`。v0.1 里散落的消息表、错误语义、状态枚举现在是规范的一部分，**与本文冲突时以规范为准**。本文保留论证与取舍背景，以及尚未落成规范的远景（联邦）。

## 0. 摘要

一句话：**玩家进程里的 GC 是唯一的决策者，协调服务器只是可替换、可并列的候选来源。**

四条支柱：

1. **单写者（single writer）**：任何时刻，一个玩家只能处于一个已提交的对局里。这个决定由玩家自己的 GC 做，不由协调服务器做。协调服务器可以提议，但不能替玩家承诺。
2. **源（source）可并列、可替换**：GC 配置里是一张源列表，像 `sources.list` 一样。源的身份是公钥指纹而不是域名；源的评级、封禁可以导出成签名数据，换源不等于从零开始。
3. **租约化（lease）**：队列条目、候选对局、服务器名额全都有 TTL。系统里没有跨源事务，只有"先到先得 + 超时 + 补偿"。
4. **两个本地仲裁者**：玩家仲裁自己的承诺，服务器仲裁自己的容量。协调器之间不需要互相认识，也不需要在第一轮互相协商。

由此得到两个直接结论：

- "同时在多个协调服务器排队"是安全的，因为冲突在玩家本地就被消解了。
- "把多个社区的池子真正合并"需要源与源之间的联邦，而不是让玩家多连几个源。两者是不同层次的问题，本设计把它们分开（第 9 节）。

第一轮的范围：**一个 Agent 对多个协调器、多个协调器对多个服务器**（服务器可以同时向多个协调器登记）；**协调器之间不协商**。交付物是协议规范 + GC 侧参考实现 + 服务器侧参考实现，不是某个具体的协调器产品。建议先做 5v5 竞技、单一区域、固定地图。

## 1. 为什么现在可以做

### 1.1 现有 GC 已经具备的东西

- `steam_hook.cpp` 把 `ISteamGameCoordinator` 的收发截到进程内，`ClientGC` / `ServerGC` 各自有工作线程和事件队列（`gc_shared.h`）。
- 客户端 → GC 的 9101 / 9102 已经有分发入口，只是当前直接丢弃（`gc_client.cpp` 的 `IgnoreMatchmakingStart` / `IgnoreMatchmakingStop`）。
- GC → 客户端的 9104 / 9107 用现成的 `SendMessageToGame` 就能发。
- `BuildMatchmakingHello` 已经在构造 9110 的 MM hello，段位、等级、commendation 都有来源。
- 服务器侧 `ServerGC` 已经处理 SO cache 转发、音乐盒 MVP、击杀计数；加一个"预留/名单"处理器不破坏现有结构。
- 服务器浏览器用 `gametagsand csgo_gc` 过滤（`steam_hook.cpp`），说明社区服已经有自己的发现路径，匹配不必依赖 Valve master server。

### 1.2 客户端协议的关键事实

- 客户端侧真正参与匹配流程的消息核心是三条：9101 开始、9104 状态更新、9107 预留（另有 9102 取消）。9104 的 `matchmaking` 字段是一个明确的状态枚举，不是自由文本：

  | 值 | 枚举 | 含义 |
  | --- | --- | --- |
  | 0 | None | 不在池中 |
  | 1 | Joined | 已加入池 |
  | 2 | Searching | 搜索中 |
  | 3 | BackToSearching | 上一局未确认，回到搜索 |
  | 4 | MatchConfirmed | 已确认，移出池 |

  来源：`csgo_partner/game/shared/cstrike15/cstrike15_gcconstants.h:46`。

- `game_type` 不是单一枚举，而是组合值：

  ```text
  game_type = (game & 0xF) | (map_group << 8)
  ```

  5v5 竞技是 `game = 8`（`ClassicCompetitive`），搭档是 `10`，休闲是 `7`。地图组是 24 位掩码。见 `cstrike15_gcconstants.h:86` 与 `:762`。

- 9107 的 `preMatchData.draft` 是对象不是数组；传错类型会被 protobufjs 静默丢弃，选图界面永远不出现（rawetrip 的结论，同一坑在服务端 9105 已修过一次）。

- 服务器能力位（`GameServerFeatures_t`）里有 `10Players` / `4Players` / GOTV 等，正好可以拿来做服务器注册的能力描述。

### 1.3 服务器侧的硬事实

- srcds 的 reservation cookie 检查有一个宽松分支：**服务器 cookie 为 0 时放行**。`sv_lan 1` 的 srcds 不登录 Steam，cookie 保持 0，所以能直接接受 GC 发来的客户端。`sv_lan 0` 会拿到非零 cookie，需要 patch 或改写引擎里的期望值。来源：Discussion #120 的反汇编与实测。
- 服务器最终加载哪张图由启动参数 `+map` 决定，不由 9106 的 `map` 字段决定；选图大厅是 `lobby_mapveto`，BP 之后由服务器里的 `Map veto pick controller` 自己 changelevel。
- 9106 必须带 `account_ids`，否则服务器认为 `reserved(yes), clients(no)`，拒绝所有连接。
- 客户端接受对局后**是否会自动 connect 尚未验证**。rawetrip 在同 build 上是在 `RetrieveMessage` 里自己把 `connect ip:port` 塞进引擎命令缓冲（`Cbuf_AddText`，执行标记必须是 2）。本设计把"连接驱动"当作独立的适配层，先验证官方路径，失败再走这条路。

### 1.4 没有的东西

- 没有 VAC，没有官方 rating 后端，没有可信的第三方身份校验。Steam 的 `AuthenticateUserTicket` 需要该 AppID 的发行商 Web API key，社区运营者拿不到 730 / 4465480 的发行商 key，所以**不能**用 Steam ticket 在协调服务器侧验证玩家。
- 没有跨服信任根。任何"全局段位"都只能是某个运营者的说法，除非引入签名护照和互信列表。

## 2. 设计目标与非目标

### 2.1 目标

- 点"开始匹配"能进入一局由社区服务器承载的对局，流程与官方尽量一致。
- 没有必须存在的中心：任何人可以跑协调服务器；GC 可以配任意多个源；一个源挂掉不影响其他源。
- 协议公开、实现可替换、数据可迁移。评级/封禁不被单一运营者锁死。
- 与最终客户端协议兼容，不改客户端二进制（Panorama 的签名放宽已有方案）。

### 2.2 非目标（第一轮）

- 协调器之间的协商/联邦。第一轮不定义 peer 协议、不交换索引、不转发租约。
- VAC 等价物、官方级别的反作弊。
- 全局统一段位、官方匹配池、Major/赛事体系。
- 跨源强一致或原子事务。匹配允许失败、回退、重试。
- 重做 Matchmaking UI。先用官方界面，必要时只做数据层适配。

### 2.3 第一轮范围

第一轮只定义三件事：

1. **一个 Agent 对多个协调器。** Agent 可以连接 N 个源，各自独立排队；跨源冲突由 Agent 的单写者约束消解。
2. **多个协调器对多个服务器。** 一台 srcds 可以向多个协调器登记；每个名额组同时只接受一个租约。
3. **协调器之间不协商。** 没有 peer 连接、没有索引交换、没有租约转发。联邦是 Round 2。

拓扑是一个"星形的星形"：

```mermaid
flowchart LR
  A1["Agent 1"] --> CA["协调器 A"]
  A1 --> CB["协调器 B"]
  A2["Agent 2"] --> CA
  A2 --> CB
  CA --> S1["srcds 1"]
  CA --> S2["srcds 2"]
  CB --> S2
  CB --> S3["srcds 3"]
```

（srcds 2 同时向 A、B 登记；它自己决定接受谁的租约。）

这个范围里已经有两个真实的竞争点，协议必须解决，但它们都在本地：

- 玩家可能被两个协调器同时组进不同的局 → **玩家 GC 单提交**。
- 服务器可能被两个协调器同时预订 → **服务器单租约 + 租约 token**。

换句话说，第一轮不需要协调器之间达成一致，只需要玩家和服务器各自拒绝第二次承诺。

### 2.4 协议与实现的边界

我们做协议的决策者，不做实现的决策者。规范里写什么、不写什么：

| 我们决定（协议） | 交给实现者 |
| --- | --- |
| 消息名、字段、编码绑定 | 用什么语言、框架 |
| 状态机与合法转换 | 内部数据结构、线程模型 |
| 不变量：单提交、单租约、no lease no proposal | 具体调度算法、tick 频率 |
| TTL 语义与幂等规则 | 存储引擎（内存/SQLite/Postgres） |
| 错误码与可重试性 | 日志、指标、部署方式 |
| 信任模型与身份等级 | 具体封禁流程、管理 UI |
| 版本协商与 capability | 发布节奏、仓库结构 |

匹配算法本身也不进规范。规范只要求：

- 组出的 roster 满足队列条目声明的约束（人数、party 原子性、区域/延迟上限）；
- 每个拒绝都有原因码，能解释"为什么没成"；
- 给定相同输入和种子，测试模式下结果可复现。

## 3. 术语

| 术语 | 含义 |
| --- | --- |
| Agent（玩家 GC） | 进程内的 `MatchmakingAgent`，代表一个 party 做全部决定 |
| Source（协调源） | 一个协调服务器，GC 源列表中的一项 |
| Home | 玩家当前连接的协调器；负责把 proposal/commit 转发给该玩家的 Agent。服务器没有 home |
| Pool | 源里的等待条目 + 可用服务器 |
| Proposal | 源给出的候选对局：roster、服务器、TTL、评分 |
| Lease | 参与者对某次 proposal 的有时限承诺；可续期，可过期 |
| Commit | 唯一绑定。一个玩家同时只能有一个 commit |
| Match owner | 组成本局的协调器；协议只要求它持有服务器租约，不要求它是服务器的 home |
| Federation | 源与源之间的对等索引交换与租约转发（Round 2+） |

## 4. 设计原则

1. **玩家本地是唯一写者。** 协调服务器永远不能直接让玩家进局，只能发 proposal。玩家接受哪个 proposal、什么时候接受，由 Agent 决定。这样"多源"不会变成"多重预订"。
2. **一切占用都有 TTL。** 队列条目、proposal、lease、服务器名额都带相对过期时间。进程崩溃、网络分区、源下线都靠过期自愈，不靠跨源事务。
3. **源的身份是密钥，不是地址。** `coordinator_id = sha256(public_key)` 的前缀；描述符自签名，GC 首次使用时 pin 住公钥，之后换域名不需要重新信任。
4. **第一轮不联邦。** 只做 Agent↔多协调器、协调器↔多服务器；联邦是 Round 2，而且不改变下面的本地仲裁规则。
5. **失败要快、要可见。** commit 失败在 1–3 秒内回退并重新入队；每局有 `match_id` 和事件日志，能回答"为什么没匹配上"。
6. **协议是公开事实。** JSON + 版本号 + capability 协商；参考实现可以换语言，客户端侧只依赖规范。
7. **协议是产品，实现是例子。** 规范定义消息、状态、不变量和错误语义；协调器用什么语言、什么数据库，不进规范。
8. **两个本地仲裁者。** 玩家仲裁自己的承诺，服务器仲裁自己的容量；协调器之间不需要互相认识。

## 5. 总体架构

```mermaid
flowchart LR
  subgraph Client["玩家进程"]
    Game["CS:GO 客户端"] -->|"9101 / 9102"| Agent["MatchmakingAgent"]
    Agent -->|"9104 / 9107"| Game
    Agent --> Driver["连接驱动"]
  end

  Agent <-->|"HTTPS long-poll"| A["协调源 A"]
  Agent <-->|"HTTPS long-poll"| B["协调源 B"]
  A -.->|"federation（Round 2+）"| B

  S1["srcds + ServerGC"] <-->|"HTTPS"| A
  S2["srcds + ServerGC"] <-->|"HTTPS"| A
  S2 <-->|"HTTPS"| B
  S3["srcds + ServerGC"] <-->|"HTTPS"| B
```

分层：

| 层 | 位置 | 职责 |
| --- | --- | --- |
| L0 协议适配 | `csgo_gc` | 9101/9104/9107 的解析与构造，party 解析，连接驱动 |
| L1 Agent | `csgo_gc` | 状态机、多源策略、proposal 仲裁、单写者约束 |
| L2 Source session | `csgo_gc` | 每源一条长轮询、心跳、重连、退避、健康度 |
| L3 协调服务器 | 独立进程 | 注册表、池、匹配器、租约、评级、管理、联邦 |
| L4 服务器侧 | `csgo_gc`（srcds 内） | 注册、预留 ACK、名单、开局、结果上报 |

### 5.1 与包管理器类比

| 包管理器 | 本设计 |
| --- | --- |
| `sources.list` | `matchmaking.sources` |
| `Release` / `InRelease` 签名 | 源自签名描述符 + 公钥 pin |
| `apt update` 拉索引 | `GET /v1/index`：池统计、服务器列表、能力 |
| 包 | 玩家 / 队伍（queue entry） |
| 依赖求解 | roster packing（第 7.3 节） |
| 多源下载选择 | 多源 proposal 仲裁（第 6.3 节） |
| 安装事务 / dpkg 锁 | lease + commit（第 8.4 节） |
| pin / priority | 源优先级与权重 |
| 镜像 | 联邦 peer 或聚合源 |
| 本地 `.deb` 缓存 | 无。匹配不可缓存，别硬套 |

## 6. GC 侧：MatchmakingAgent

### 6.1 在现有线程模型里的位置

`ClientGC` 已经有一个工作线程和事件队列。Agent 不直接碰游戏，也不在 GC 线程里做网络 IO：

- **网络线程**：每个源一个 session，负责长轮询、心跳、重连。收到事件后 `PostToGC(GCEvent::MatchmakingEvent, ...)`。
- **GC 线程**：处理 Agent 状态机，调用 `SendMessageToGame` 发 9104/9107，调用 `PostToHost` 做连接驱动。
- **主线程**：连接驱动、Cbuf 注入、任何碰引擎/UI 的事情。

新增文件建议：

```text
csgo_gc/mm_agent.cpp/.h        状态机、策略、仲裁
csgo_gc/mm_source.cpp/.h       源 session、HTTP、退避
csgo_gc/mm_protocol.cpp/.h     JSON 编解码、版本、错误码
csgo_gc/mm_client_proto.cpp/.h 9101/9104/9107 映射
csgo_gc/mm_http.cpp/.h         最小 HTTP/1.1 + TLS 客户端
```

HTTP/TLS 用现有的 mbedTLS（目前只链了 `mbedcrypto`，需要加 `mbedtls`/`mbedx509`）。**v1 用长轮询而不是 WebSocket**：C++ 侧省掉帧解析、掩码、分片，代理环境也更友好。每源一条连接，2–4 个源完全够用；将来要推流再升级。

### 6.2 状态机

| 状态 | 进入 | 退出 | 超时 |
| --- | --- | --- | --- |
| Idle | 初始 / 对局结束 | 收到 9101 | — |
| Joining | 9101 解析完成 | 所有源接受队列，或全部失败 | 5 s |
| Queued | 至少一个源接受 | 收到 proposal / 9102 / 全部源断 | 心跳 10 s |
| ProposalPending | 收到第一个 proposal | 仲裁窗口结束 | 750 ms |
| Committing | 选中一个 proposal | commit 成功 / 被拒 / 超时 | 3 s |
| Reserved | commit 成功 | 9107 已发 | 1 s |
| Handoff | 9107 已发 | 服务器报告 roster joined / 超时 | 20 s |
| Cooldown | 失败、主动取消、服务器判定未加入 | 冷却结束 | 可配 |

关键不变量：

- `Committing` 期间收到的新 proposal 一律 `reject(commit_pending)`，不进入候选。
- `Reserved` 之后不再接受任何 proposal，直到 9102 或对局结束。
- 收到 9102 时，无论处于哪个状态，都向所有源发 `queue_leave` + `lease_release`，然后回 Idle。

### 6.3 多源策略

配置里每个源有 `priority`、`weight`、`modes`（只在这些模式参与）、`max_ping`。总体排队方式：

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| `fallback`（默认） | 先在 primary 源排；T 秒没有结果，或 primary 掉线，才把条目提升到下一个源 | 绝大多数玩家：优先本社区，但不空等 |
| `primary` | 只排 primary 源，其他源只拉索引 | 想固定社区的玩家 |
| `all` | 所有源并行排队，谁先给出可接受 proposal 就选谁 | 源之间玩家重叠很小的场景 |
| `shadow` | 所有源都排，但次级源的 proposal 只在 primary 无候选时才接受 | 想观察多源、又不愿误入 |

`primary` 不是配置里写死的第一个源，而是 Agent 根据各源 `queue_state` 的 `position` / `eta` / 健康度选出来的"当前最可能成局"的源；每隔 20–30 秒或状态变化时重算。这样"多源"在默认模式下已经有用：不是在多个源同时押注，而是把有限的时间押在期望最好的源上，失败再换。

#### 为什么默认不并行

并行排队有一个活性问题，值得写清楚。假设 10 个玩家都同时排在 A、B 两个源，A 和 B 各自组出了同一套 10 人。如果每个人的本地优先级不一样（有人把 A 配成 primary，有人把 B 配成 primary），就会出现 5 个人接受 A、5 个人接受 B，两边都凑不齐，全部 abort，然后重来。玩家看到的是"匹配一直失败"。

缓解手段有三层：

1. **默认不并行。** `fallback` 模式下同一时刻只有一个源能真正组这局，问题不存在。
2. **全局一致的偏好键。** 如果确实要 `all`，proposal 里带一个所有 Agent 都能一致计算的键（例如源公钥的字典序），Agent 优先接受键序更小的源。只要大家看到的 proposal 集合相同，就会收敛到同一个源。
3. **错峰。** Agent 给每个源一个 `stagger_ms`（primary 0、secondary 1500、tertiary 3000），次级源在条目入队后的这段时间内不组局。这样 primary 先拿到机会，失败后次级才接手，重叠窗口大幅缩小。

即便如此，`all` 仍然是"源之间玩家重叠很小"时的优化，不是通用默认。文档里要明确写：**并行排队提高的是覆盖，不是跨社区匹配**；后者需要联邦（第 9 节）。

仲裁窗口：收到第一个 proposal 后等 750 ms（可配），把这期间的所有 proposal 放一起打分：

```text
score = w_priority * source_priority
      + w_wait     * min(wait_seconds, 300) / 300
      + w_quality  * roster_quality      // 段位方差、party 完整性、队伍平衡
      - w_ping     * avg_ping_ms / 100
      - w_risk     * source_risk         // 新源、近期失败率、被举报历史
```

默认分数只用于"同一条 roster 在多个源同时出现"和"多个源都凑齐了"的情况；大多数时候第一个合法 proposal 就是最优解，窗口只是防抖。

**单写者如何落地**：Agent 维护 `m_commit`（`match_id` + `coordinator_id` + 状态）。`proposal.accept` 发出后进入 `Committing`；只有收到 `match.commit` 才置为 `Reserved`。在 `Committing` 期间，其他源的 proposal 全部拒绝，理由是 `commit_pending`。如果 commit 超时/被拒，`m_commit` 清空，回到 `Queued`，并可选择重试窗口内分数第二的 proposal（如果它还没过期）。

### 6.4 客户端协议映射

| 客户端 → GC | 处理 |
| --- | --- |
| 9101 `MatchmakingStart` | 解析 `account_ids`、`game_type`、`prime_only`、`lobby_id`、`client_version`。party 优先取 `account_ids`；为空则用 `lobby_id` 查 Steam lobby；再为空则只有自己。构造 queue intent，进入 Joining。 |
| 9102 `MatchmakingStop` | 取消所有源的队列与租约，回 Idle，并向客户端补发一次 9104 `matchmaking=0`。`abandon` 字段只影响是否给源上报"主动放弃"，不用于对局内惩罚。 |
| 9103 `Client2ServerPing` | v1 忽略；v2 可用于补充服务器 RTT。Agent 自己会用 A2S_INFO 探测候选服务器。 |
| 9109 `Client2GCHello` | 现有逻辑不变。 |
| 9112 `GC2ClientAbandon` | 这是 GC → 客户端，不是客户端 → GC。由服务器上报弃赛，GC 转发给客户端。 |

| GC → 客户端 | 内容 |
| --- | --- |
| 9104 `GC2ClientUpdate` | `matchmaking` 用 1/2/3/4；`waiting_account_id_sessions` 填 party 成员；`global_stats` 用源索引里的池统计；`notes` 可选（区域负载）。加入时立即发一次，之后每 2 s 或状态变化时发。 |
| 9107 `GC2ClientReserve` | commit 后发一次。`reservation.account_ids` 是 10 人（按队伍排序）；`game_type` 用组合值；`match_id`；`server_version`；`rankings`；`encryption_key`；`party_ids`；`pre_match_data.draft`（选图模式才填）；`map`；`server_address`；`reservationid`。 |
| 9106（服务器方向） | 服务器侧 `ServerGC` 收到源发来的预留，回 ACK。v1 先保证 `account_ids` 正确（rawetrip 的坑）。 |

party 的数据来源值得单独说：CS:GO 的 party 元数据在 Steam lobby 里，键包括 `game/ranking`、`game/ark`（rank×10）、`game/apr`（prime）、`game/loc`（区域）。`HandlePartyRegister` 目前只是回显，真正做匹配时应该把这些字段读出来，否则无法做"同区域、同段位、同 prime 状态"的过滤。

#### 6.4.1 party 跨进程问题

匹配的原子单位是 party，但 party 成员在**不同进程**里，各自的 GC 只知道自己。官方实现里 GC 同时握着所有人的会话；我们没有这个中心。三种可行做法：

| 方案 | 做法 | 前提 | 评价 |
| --- | --- | --- | --- |
| A 各自入队 | 每个成员的客户端都会因为 lobby 状态变化发 9101；各自 Agent 带同一个 `lobby_id` 入队；源按 `lobby_id` 合并成一个 party entry | 客户端确实会对每个成员发 9101 | 最简单，P0 优先验证 |
| B 房主写 lobby | 房主 Agent commit 后把 match 信息写进 Steam lobby data；其他成员 Agent 轮询读取，各自发 9107 | 成员和房主在同一个 Steam lobby；lobby data 的容量和写入频率够用 | 不需要新 P2P 协议 |
| C GC 间 P2P | 房主 Agent 通过 `ISteamNetworkingMessages` 把 match 信息直接发给成员 Agent | 成员都装了 csgo_gc 且接受会话 | 最直接，但要扩展现有 P2P 握手 |

P0 先验证 A；不成立就做 B；C 作为兜底。无论哪种，**源侧都以 party 为单位**：一个 party 只有一个 entry，成员数必须等于 party size；成员缺席就整队失败，不允许"9 人等 1 人"。

还有两个工程细节：

- 入队前，房主 Agent 应确认 party 成员都可达：同一个 lobby 里每个成员都上报了 MM capability（或至少都装了 csgo_gc）。不可达的成员收不到 9107，整队都进不去；宁可提前拒绝并提示。
- 源侧对同一个 `party_key` 的多个连接给 2–3 秒的合并窗口；窗口结束仍不齐，就按 party size 不足处理，不把半支队放进池里。

这也解释了为什么 `queue.upsert` 要带 `lobby_id` 和成员列表，而不是只带一个 steamid：源需要把同一 lobby 的多个连接合并成一个原子单位。

### 6.5 连接驱动

优先级：

1. **官方路径**：9107 之后客户端自己弹 accept，接受后引擎自己 connect。Phase 0 必须验证这条路在最终 build 上是否成立。
2. **GC 驱动**：如果官方路径不 connect，由 GC 在主线程调用 `Cbuf_AddText`，执行标记传 2，命令是 `connect ip:port`。这是 rawetrip 在同 build 上验证过的路径。绝不能在 GC 线程直接调引擎 connect。
3. **Panorama 辅助**：只有在需要自定义接受弹窗/自动 ready 时才动前端；不作为默认方案。

无论走哪条，**"是否真的进服"以服务器上报为准**，不以客户端 UI 为准。

P0 还要确认两件事：客户端 accept/decline 是否有对应的 GC 消息；如果没有，`accept=confirm` 就无法实现，只能 auto。以及 9107 之后客户端是否要求某个特定字段组合才触发 accept 弹窗；这决定 9107 的最小字段集。

### 6.6 身份声明

- Agent 在 `session/open` 里声明 `steamid`，这是**未验证声明**。
- 私有源可以要求 `invite_token`（管理员发放），把声明绑定到邀请。
- 权威校验发生在进服：服务器知道连进来的真实 SteamID（`sv_lan 0` + Steam 认证时是强校验；`sv_lan 1` 时较弱，见 10.4）。服务器把 roster 上报给源，源对不上就记违规。
- 因此：伪造 steamid 只能污染自己的队列位置，不能顶替别人进局；真正要防的是"用大量假条目扰乱池子"，用速率限制、心跳、接受率来防。

## 7. 协调服务器

### 7.1 组件

```mermaid
flowchart TB
  API["HTTP/JSON API + long-poll"] --> Sessions["Session / 连接管理"]
  API --> Registry["服务器注册表"]
  API --> Pool["队列池"]
  API --> Admin["管理接口"]
  Pool --> Matcher["匹配器（tick）"]
  Registry --> Matcher
  Matcher --> Reservations["租约 / 预留"]
  Matcher --> Ratings["评级（Glicko-2）"]
  Reservations --> Store["SQLite / Postgres（评级、历史、封禁）"]
  Ratings --> Store
  Federation["联邦 peer"] --> Pool
  Federation --> Reservations
```

单进程、内存态 + 可选持久化即可支撑几百人同时排队。需要横向扩展时按 `game_type + region` 分片；同一分片内仍然是单写者，避免引入分布式锁。

### 7.2 数据模型

| 表 | 关键字段 |
| --- | --- |
| `players` | steamid、coordinator_id、rating、rd、vol、matches、last_seen、flags |
| `parties` | party_id、leader、members[]、size、created_at |
| `queue_entries` | entry_id、party_key（lobby_id 或成员集合哈希）、members[]、game_type、map_group、region、max_ping、ping_map、prime、created_at、expires_at、state |
| `servers` | server_id、pubkey、address、region、capacity、features、map_pool、game_types、state、last_heartbeat |
| `matches` | match_id、owner_source、roster[]、server_id、game_type、map、state、created_at、result |
| `leases` | lease_id、match_id、subject（player/server）、holder、expires_at、state |
| `ratings` | steamid、mode、rating、rd、vol、matches、updated_at |
| `events` | match_id、ts、type、payload（调试与审计） |

`ping_map` 是玩家 Agent 测到的"到各区域/候选服务器的 RTT"，格式 `{ "cn-east": 23, "cn-south": 41 }`。它是声明值，只用于给这名玩家选服务器，不用于全局决策。

### 7.3 匹配循环

每 250 ms 一次 tick，按 `(game_type, map_group, region)` 分桶：

```text
for bucket in buckets:
    entries = eligible(bucket)                  # 未过期、心跳正常、未被 lease 占用
    sort entries by wait_time desc

    for anchor in entries:
        window = rating_window(anchor.wait_time) # 随时间线性放宽
        roster = pack(anchor, entries, window)
        if roster is None: continue
        if roster.size != required_players(bucket): continue

        server = lease_server(bucket, roster)    # 见 7.4
        if server is None: continue

        match = create_match(roster, server)
        send_proposals(match)                    # 给每个 party 的 Agent
        break                                    # 一个 tick 一个桶先做一局，避免风暴
```

`pack` 的约束：

- **party 是原子**，不能拆；5 人队必须整体进同一队。
- 队伍人数正好 5v5；party 组合要能切成两个 5 人队。
- 段位差：`abs(avgA - avgB) <= team_balance_threshold`；队内方差过大时降低优先级。
- party 大小尽量对称（5 人队优先匹配 5 人队或 4+1），避免 5 个单排打 5 黑。
- 等待时间长的 anchor 优先；每局最多尝试 N 个 anchor，防止 CPU 爆。
- 同一 roster 不要在多个源重复成局：源内用 `roster_hash` 去重；跨源靠 Agent 仲裁。

`rating_window(wait)` 建议：前 30 秒 ±100，之后每 30 秒加 50，上限 ±400；同时放宽 ping 容忍（例如每 30 秒 +10 ms，上限 `max_ping`）。

### 7.4 服务器租约

服务器在注册时声明 `capacity`（10 人竞技就是 10）、`features`、`map_pool`、`game_types`、`region`。租约流程：

1. Matcher 选出一个 `idle` 服务器，创建 server lease（TTL 5 s），把状态改为 `reserved`。
2. 向服务器发 `server_reserve`：`match_id`、roster、`game_type`、`map`、`encryption_key`、`expires_in`。
3. 服务器回 `ack` 或 `nack`（地图不在池里、正在换图、人数不够等）。
4. ACK 后，服务器 lease 延长到 60 s，进入 `committing`；玩家 commit 全部到齐后，进入 `live`。
5. 任何一步失败：释放 lease，服务器回 `idle`，roster 回池。

**协议不要求服务器有 home 源。** 一台服务器可以同时向多个协调器登记，每个名额组只接受一个有效租约：先到先得，用租约 token 拒绝第二个。服务器侧维护 `m_activeReservation`，第二个 `server_reserve` 直接 `nack(already_reserved)`。

协调器只有在持有该服务器租约时才能发 proposal（**no lease, no proposal**）。谁是 match owner 是实现细节；协议只要求一局有效 = 所有玩家 commit + 服务器租约有效。这样即使两个协调器组出同一套 10 人，也只有拿到同一台服务器租约的那个能成局，另一个连 proposal 都不该发。

租约 token 建议直接复用 9107 的 `reservationid`：P0 验证客户端的 connect 包是否带这个值；如果带，服务器把它和当前预留比对，就是最后一道闸门。如果不带，退回用 `match_id` + roster 校验。

### 7.5 结果与评级

- 服务器在比赛结束（或达到 `mp_maxrounds`）后上报：`match_id`、比分、roster、每名玩家的 disconnect/abandon 标记、时长。
- 只有持有该 `match_id` 有效预留的服务器能上报；消息用服务器密钥签名。
- 源用 Glicko-2 更新（按 mode 分开）。新玩家 `rd` 高，前 10 局用更大的更新幅度，之后收敛。
- 弃赛：服务器上报 `abandoned`，源记冷却；客户端下次 hello 时把 `penalty_seconds` / `penalty_reason` 填进 9104/9110 相关字段。
- 评级护照：`{steamid, mode, rating, rd, vol, matches, issuer, issued_at_ms, expires_in_ms, sig}`。peer 只信任 allowlist 里的源签发的护照；不信任就当作未评级。

### 7.6 运维接口

- `GET /v1/index`：协议版本、能力、池统计、服务器列表（公开字段）、区域。
- `GET /v1/health`、`GET /metrics`（Prometheus 文本）。
- `GET /v1/matches/{id}`：状态、roster、server、时间线。调试"为什么没匹配上"时首先看这个。
- 管理：`POST /v1/admin/servers`（发放注册 token）、`POST /v1/admin/bans`、`POST /v1/admin/peers`。

## 8. 协议

### 8.1 传输与编码

> v0.2：本节的具体形态已由 [`../spec/mm/wire.md`](../spec/mm/wire.md) 与 [`messages.md`](../spec/mm/messages.md) 定义。这里只保留结论与理由。v0.1 的 `/v1/session/open` + `request_id` 写法已被取代：v0.2 改为单一 `/mm/1/rpc` 端点 + `type` 分派 + `id` 幂等。

- HTTPS/1.1 + JSON。生产必须 TLS；自签名源用描述符里的公钥指纹 pin。
- 所有命令走一个端点 `/mm/1/rpc`，由 `type` 分派。不按消息新增路由——路径是运维与限流的稳定坐标，`type` 才是协议演进单位。
- 事件走 `GET /mm/1/events?cursor=...&timeout_ms=25000` 长轮询。
- 服务器侧同样的长轮询 + 心跳；服务器是主动方，不需要入站端口。
- 每条命令带客户端生成的 `id`，服务端按 `(session_id, id)` 幂等缓存 10 分钟。
- 同一会话同时只有一个未完成命令（单飞），消除乱序到达带来的状态机歧义。
- 时间一律用相对毫秒（`expires_in_ms`），避免时钟偏差。
- **语义层错误返回 200 + `ok:false`**，传输层错误用非 2xx。这样 C++ 客户端只有一条主路径。

### 8.2 消息

> v0.2：完整字段与约束见 [`../spec/mm/messages.md`](../spec/mm/messages.md)，机器可读清单见 `registry.json`。v0.1 此处的表已过时（消息名、方向、`commit_ack` 的存在与否都变了），不再维护，以免与规范冲突。

v0.1 设计里有 `commit_ack`（GC 确认已发 9107）；v0.2 删掉了它。理由：Agent 发完 9107 就进入 `Handoff`，真正的"成局"由服务器 `roster_joined` 判定。中间加一个 ack 只是让 Coordinator 多等一次往返，并不能提高确定性。

v0.1 设计里的 `peer/*` 系列属 Round 2，v0.2 只保留 `mm.cap.federation` 一个能力位，不定义消息。

### 8.3 时序

单源 happy path：

```mermaid
sequenceDiagram
  participant C as 客户端
  participant G as GC Agent
  participant M as 协调源
  participant S as 游戏服务器
  C->>G: 9101 MatchmakingStart
  G->>M: session.open + queue.upsert
  M-->>G: queue_state(Joined)
  G-->>C: 9104 matchmaking=1
  M-->>G: queue_state(Searching, position, eta)
  G-->>C: 9104 matchmaking=2
  M->>M: matcher 组出 10 人
  M->>S: server/reserve
  S-->>M: reserve_ack
  M-->>G: proposal(roster, server, ttl=3s)
  G->>M: proposal.accept
  M-->>G: commit(match_id, token)
  G-->>C: 9107 Reserve
  Note over C,G: accept 后由客户端或 Agent 执行 connect（见 6.5）
  C->>S: connect ip:port
  S-->>M: roster_joined
  M-->>G: match_live
```

多源冲突：

```mermaid
sequenceDiagram
  participant G as Agent P
  participant A as 源 A
  participant B as 源 B
  A-->>G: proposal A (ttl 3s)
  B-->>G: proposal B (ttl 3s)
  Note over G: 750ms 仲裁窗口，按 priority 选 A
  G->>A: proposal.accept
  G->>B: proposal_reject(commit_elsewhere)
  A-->>G: commit
  B->>B: abort roster，释放其余 9 人 lease
  G-->>G: 9107 → connect
```

失败回退：

```mermaid
sequenceDiagram
  participant G as Agent
  participant M as 源
  M-->>G: proposal
  G->>M: proposal.accept
  M-->>G: commit
  G-->>G: 9107 已发
  Note over G: 20s 内服务器没有 roster_joined
  G->>M: lease_release(match_id)
  M->>M: abort match，服务器回 idle
  M-->>G: requeue_ok
```

### 8.4 一致性与补偿

> v0.2：具体规则见 [`../spec/mm/coordinator.md`](../spec/mm/coordinator.md) §5、§9。

- **唯一性**：`match_id` 在源内单调；全局身份是 `(coordinator_id, match_id)`。
- **幂等**：所有命令带 `id`；重复的 `proposal.accept` 返回同一 lease，不重复扣名额；重复的 `match.commit` 返回同一 `reservation_token`。
- **补偿**：`match.abort` 必须释放该 match 的全部 lease；Agent 收到后自动回到 `Queued`，不需要人工重排。
- **半成功**：源发 commit 途中连接中断时，重连后必须给未确认者重发**同一 token**。已确认者不会被拉回队列——它们已经拿到 9107 并可能在连服。
- **源崩溃**：Agent 的长轮询断开 → 指数退避重连；重连后 `queue.upsert` 带原 `party_key` 尝试恢复；源不认就当作新条目。服务器侧同理，心跳超时后源把服务器标记 `dead` 并释放其租约。
- **不要求**跨源原子性。任何一局要么在某个源里完整成立，要么回滚；不存在"一半在 A、一半在 B"的局。

关于"部分成功"的立场修正：v0.1 说"已确认者被拉回队列"，v0.2 认为这是错的。**已经送达 commit 的 party 不能因为别人失败而被撤回**——它可能已经在服务器里了。正确做法是让那一局带着缺口走 `join_timeout` 路径，由服务器判定，而不是协调器单方面取消。

### 8.5 版本与兼容

> v0.2：规则见 [`../spec/mm/README.md`](../spec/mm/README.md) §8 与 [`wire.md`](../spec/mm/wire.md) §8。

- 主版本在路径里：`/mm/1/...`；信封字段 `v` 必须与路径一致。
- 未知字段忽略；未知**命令**回 `mm.unsupported` 但不中断会话；未知**事件**直接忽略。
- 语义变化走新 capability 或 `/mm/2`，不做静默行为变更。
- 源的描述符包含 `min_agent` / `min_server` 版本要求，GC 在 UI/日志里明确提示。
- 字段删除前必须有至少一个次版本的 `deprecated` 标注期，且不早于 12 个月。

## 9. 多源语义与联邦

> **本轮范围**：第 9 节整体是 Round 2+。第一轮只实现 A 模式（Agent 对多个协调器），不做 B/C。保留全文是为了让第一轮的协议字段能预留接口，而不是现在就实现。

"根据多个源匹配"有三种不同的东西，必须分开说，否则会做出一个谁也解释不清的系统。

### 9.1 三种语义

| 模式 | 做法 | 得到什么 | 代价 |
| --- | --- | --- | --- |
| A 多源排队 | 同一个 party 在多个源之间接力（默认）或并行（`all`）；每个源只用**自己的**池组局 | 覆盖广、容错、某个源没人也能在别处成局 | 不产生真正的跨社区局；并行时同一批人可能被多个源重复组局，需要仲裁 |
| B 索引联邦 | 源与源结对，交换池条目（只读），owner 可以向 peer 借玩家/服务器 | 真正的跨社区池合并 | 协议复杂、信任与评级要对齐、延迟更高 |
| C 源聚合 | 一个源把上游源合并成一张索引，GC 只连聚合源 | GC 配置简单，可做"公共索引"角色 | 聚合源成为事实中心，需要额外治理 |

**建议**：Round 1 做 A（Agent 对多个协调器；单协调器先跑通，再多源）；Round 2 做 B（联邦）；C 作为 B 的自然扩展（聚合源就是一个只做索引转发的 peer），不单独立项。

A 模式必须说清楚它**不能**做什么：如果社区 X 的人只排 X、社区 Y 的人只排 Y，A 不会让他们相遇。想让两个社区的池子合并，只能靠 B。这个预期要写进用户文档，否则会被误解成"多填几个源就能跨社区"。

### 9.2 联邦协议（Round 2 草案，未进规范）

> 本节是远景，**不是 v1 规范的一部分**。v1 只保留 `mm.cap.federation` 一个能力位。消息名（`peer/*`）是占位，实现前需重新设计并走 `/mm/2`。

- **结对是双向白名单**：A 把 B 加为 peer，B 也要把 A 加为 peer；单向不生效。这样避免开放 mesh 带来的扫描和垃圾流量。
- **索引是只读快照**：peer 定期交换池条目的**句柄**（`entry_id`、段位、区域、party 大小、等待时间），不是完整档案；完整信息在租约阶段按需取。
- **owner 规则**：owner 是**拿到服务器租约的源**，不要求是服务器的 home。服务器对每个名额组只发一个租约，所以同一名额不会被两个源同时组局。
- **租约转发**：owner 向玩家的 home 发请求；home 把 proposal 转发给该玩家的 Agent；Agent 的 accept/reject 原路返回。Agent 仍然只对自己的 commit 负责。
- **commit 转发**：owner 收齐租约后经 home 转发 commit；Agent 的应答原路返回。注意 v2 里同样不该有 `commit_ack`——"成局"由服务器 `roster_joined` 判定。
- **评级**：peer 之间用护照互认；不互认就按"未评级"处理，只在同一 rating band 内匹配。禁止 owner 单方面给 peer 的玩家改 rating。
- **必须重做的部分**：v1 的"两段式错误 + 幂等 id + 相对时间"在转发链路上会失效（时间要在每一跳重算，幂等键要跨源去重）。这是联邦真正的难点，也是它被推迟的主因。

### 9.3 为什么不需要共识算法

需要达成一致的只有一件事："这 10 个位置属于同一局"。但每个玩家只关心自己那一份，而"一个玩家不能同时进两局"是**本地**性质，由 Agent 的 `m_commit` 保证。全局不会出现"一人两局"，因为每个人都在自己进程里拒绝了第二次 commit。

可能出现的只是"某局只凑到 9 个 commit"——这是可用性问题，不是一致性问题。用短 lease + 快速 abort + 自动重排解决，代价是偶尔多等几秒。引入 Raft/Paxos 只会把"几秒重试"换成"几秒选主"，不改善用户体验。

这是本设计最重要的简化：**把分布式一致性换成局部排他 + 失败重试。** 第一轮尤其彻底：协调器之间连消息都没有，唯一的共享资源是服务器，而服务器自己仲裁。

### 9.4 冲突场景演练

| 场景 | 结果 |
| --- | --- |
| P 同时收到 A、B 的 proposal | 仲裁窗口内选一个；另一个 `reject(commit_elsewhere)` |
| P 已 accept A，B 的 commit 先到 | P 拒绝 B（`commit_pending`），B abort；A 正常 commit |
| P 已 commit A，A 的服务器随后挂了 | A abort；P 回 Queued；不影响 B（B 早已释放） |
| A 与 B 同时把 P 放进两局并都发了 commit | 只有一个能生效：P 的本地 `m_commit` 只认第一个；另一个在 3 s 超时后 abort。P 只进一局 |
| 源 A 宕机，P 只在 A 排队 | 长轮询断开；若配置了 B，则自动 fallback 到 B；否则回 Idle 并提示 |
| 两个源都宕机 | Agent 回 Idle，保留 9101 的 intent 一段时间（可配），恢复后重试；超时则提示用户 |

## 10. 服务器侧集成

### 10.1 注册

- 服务器首次启动生成密钥对（`csgo_gc/server_key.pem`），每个协调器各自发放自己的注册 token，绑定 `server_id`。
- 注册内容：公钥、`address`（公网 ip:port）、`region`、`capacity`、`features`（用 `GameServerFeatures_t` 位）、`game_types`、`map_pool`、`max_ping`、`tags`。
- 心跳 10 s；连续 3 次丢失 → 源标记 `dead`，释放租约，从索引移除。
- 服务器可以注册到多个协调器；每个名额组只接受一个租约，先到先得（7.4）。

### 10.2 预留与名单

- 源发 `server/reserve`，`ServerGC` 校验：地图在池、当前 `idle`、人数够、`match_id` 未过期。
- ACK 后，服务器进入 `reserved`。此时应该拒绝散人加入（或至少不让散人占掉 roster 名额）。
- 全部 10 人连入后，`ServerGC` 上报 `roster_joined`；源把 match 置为 `live`。未满员时按配置处理：竞技默认整局 abort；休闲/补位模式可以带 bot 开局或从池里补人（P4）。
- 名单校验：`ServerGC` 在客户端连接时比对 SteamID 与 roster；不匹配则拒绝（严格模式）或放行但记录（宽松模式）。这一层是防"顶替/乱入"的最后一道。
- 服务器是最后一道闸门：严格模式下，连接必须同时满足 SteamID 在 roster 内，且携带与当前预留匹配的 token/预留号。即使某个源出错或恶意地发了 9107，玩家也进不了没有预留的服务器。
- `encryption_key` 用于 9107/9106；v1 可以固定值，v2 按 match 随机。

### 10.3 开局与地图

- 服务器启动参数建议 `+map lobby_mapveto`（选图模式）或直接 `+map de_xxx`（固定图模式）。
- `game_type` / `game_mode` 必须显式指定（竞技是 `0` / `1`），否则 `mapgroupsMP` 关联不上，图内大厅逻辑不激活。
- 选图模式：9107 填 `pre_match_data.draft`（对象，不是数组），客户端出 BP；服务器里的 veto controller 自己 changelevel。
- 固定图模式：源在 proposal 里就定好图，服务器直接 `changelevel` 或启动时指定。
- `mp_warmuptime` 等用 `gamemode_competitive_server.cfg` 覆盖（该文件默认不存在但会被 exec，且在模式 cfg 之后）。

### 10.4 cookie 与身份：两条路线

| | `sv_lan 1` | `sv_lan 0` + GSLT |
| --- | --- | --- |
| reservation cookie | 0，直接放行 | 非零，需要 patch 或改写 |
| Steam 身份校验 | 弱（服务器不强制验证客户端 ticket） | 强 |
| 公网列表 | 不在 Valve master server | 在 |
| 配置复杂度 | 低 | 需要 GSLT、端口、可能被 Valve 限制 |
| 反作弊 | 无 | 仍然无（VAC 后端已死） |

v1 建议**默认 `sv_lan 1`**，把 `sv_lan 0` 作为"严格模式"留给愿意折腾的社区。严格模式的实现优先考虑"在进程内把服务器引擎的 reservation cookie 改成 GC 下发的值"，而不是 LD_PRELOAD 补丁；如果做不到，再退到二进制 patch（类似 `panorama.cpp` 的做法）。

必须说清楚：`sv_lan 1` 下的 roster 校验是"弱身份"，只能防误入，不能防有意的 SteamID 伪造。要强身份就必须走 `sv_lan 0`，而 `sv_lan 0` 的 cookie 问题需要单独解决。

### 10.5 结果上报

- 比赛结束由服务器判定（`mp_maxrounds`、投降、放弃）。
- 上报内容：比分、roster、每人击杀/助攻/死亡、disconnect 时间、是否 abandon、时长。
- 源按 `match_id` 校验来源签名，写入历史，更新 rating。
- 客户端侧的 `MatchList`（9139/9140/9141）可以后续接上，让"最近比赛"有数据；v1 不做。

## 11. 身份、信任与治理

### 11.1 身份等级

| 等级 | 依据 | 能做什么 |
| --- | --- | --- |
| L0 匿名 | 无 | 只能进公开池，rating 从零开始，不能投票/举报 |
| L1 声明 | 自报 steamid | 公开池；进服后由服务器核对 |
| L2 邀请 | 源发放 invite token | 私有池、社区内部匹配 |
| L3 服务器验证 | 服务器上报真实 steamid 且匹配 | 可参与评级、可被举报/封禁 |
| L4 社区担保 | 多个源互认的护照/白名单 | 跨社区联邦、高信任池 |

### 11.2 作弊边界

没有 VAC，就没有"官方意义上"的干净局。本设计能做的是：

- 服务器侧反作弊插件（SourceMod 等）仍然是主力。
- 源可以记录举报、封禁、弃赛率，作为匹配风险因子。
- 高信任池（邀请/担保）与公开池分开，让社区自己选择。
- 不承诺"无作弊"，只在文档里写清楚边界。

### 11.3 封禁与申诉

- 封禁是**源本地**的，key 是 `(coordinator_id, steamid)`；跨源共享必须显式订阅某份签名封禁列表。
- 封禁列表格式：`{issuer, issued_at_ms, expires_in_ms, entries:[{steamid, reason, expires_in_ms}], sig}`。
- 申诉由签发源处理；其他源只是消费者，不承担申诉责任。
- 弃赛冷却由服务器上报驱动，客户端在 hello/update 里显示；v1 可以只显示不强制。

### 11.4 治理

- 默认源列表是**文档/配置**，不是代码里的硬编码；没有"官方源"特权。
- 协议规范与参考实现分开；参考实现用宽松许可（与主项目一致的 BSD-2-Clause 或更宽松），避免 GPL 污染。
- 破坏性协议变更走版本协商；源可以同时支持 v1/v2。

## 12. 配置样例

GC（`csgo_gc/config.txt`）：

```vdf
"matchmaking"
{
    "enabled"       "1"
    "region"        "cn-east"
    "max_ping"      "80"
    "queue_mode"    "fallback"     // fallback | primary | all | shadow
    "accept"        "auto"         // auto | confirm
    "sources"
    {
        "0"
        {
            "id"       "community-a"
            "url"      "https://mm.a.example/v1"
            "pubkey"   "sha256:..."
            "priority" "10"
            "modes"    "8,10"      // 只在这些 game_type 参与
        }
        "1"
        {
            "id"       "community-b"
            "url"      "https://mm.b.example/v1"
            "pubkey"   "sha256:..."
            "priority" "5"
        }
    }
}
```

服务器（`csgo_gc/config.txt`）：

```vdf
"matchmaking"
{
    "register"     "1"
    "coordinator"  "https://mm.a.example/v1"
    "token"        "..."           // 或 token_file
    "region"       "cn-east"
    "capacity"     "10"
    "game_types"   "8"
    "map_pool"     "de_dust2,de_mirage,de_inferno,de_nuke,de_overpass,de_ancient,de_vertigo"
    "strict_roster" "1"
}
```

注意：现有 `KeyValue` 只解析顶层键和少量子键，加入数组/多级子键需要小幅扩展；这是实现成本，不是设计障碍。

## 13. 实施阶段

| 阶段 | 内容 | 出口条件 | 主要风险 |
| --- | --- | --- | --- |
| P0 协议验证 | 假源驱动 9104/9107；验证官方 connect 路径、accept 行为、`sv_lan 1` 进服、9106 最小字段 | 1 个真人客户端 + 9 个模拟 Agent（只跑 GC 协议）能进同一局并开局 | 客户端协议未知点；可能必须走 Cbuf |
| P1 单协调器 MVP | 源：注册/队列/固定图 5v5/租约；GC：Agent 单源、9104/9107、连接；服务器：注册/预留/roster | 10 个真人通过一个协调器自建一局，能重排、能恢复 | 冷启动；服务器配置 |
| P2 多协调器 / 多服务器 | Agent 多源策略与仲裁；服务器向多个协调器登记；单租约 + 租约 token；no lease no proposal | 两协调器 × 两服务器，故障注入下不出现双 commit / 双预订 | 重复组局、延迟 |
| P3 协议冻结 | 规范 v1、测试向量、错误码表；至少一个独立语言的协调器实现通过一致性测试 | 第三方照规范能实现并互通 | 规范歧义、过度约束实现 |
| P4 联邦（Round 2） | peer 结对、索引/租约转发、owner 规则、护照 | 两个玩家不重叠的社区能组一局 | 信任、评级对齐 |
| P5 排位与体验 | Glicko-2、段位显示、弃赛冷却、选图、休闲/搭档、补位 | 评级稳定、弃赛率可观测 | 评分质量、滥用 |

P0 必须先做。它决定后面所有协议字段长什么样；在 P0 之前写死 9107 的字段是浪费。P3 是第一轮的终点：**协议能被别人独立实现**，而不是"我们的参考实现能跑"。

## 14. 风险清单

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| 官方 connect 路径不成立 | 必须注入 Cbuf，增加平台相关代码 | P0 验证；Cbuf 方案已有同 build 实证 |
| `sv_lan 1` 身份弱 | 顶替/乱入 | 严格模式；服务器 roster 校验；邀请池 |
| 没人与你匹配（冷启动） | 源空转 | 联邦；默认源列表；社区自建；单机/局域网模式 |
| 多源重复组局 | 玩家收到多个弹窗、源浪费 | 仲裁窗口、单写者、roster_hash 去重 |
| C++ HTTP/TLS 成本 | 工期 | 长轮询、最小 HTTP/1.1、mbedTLS；先不支持 HTTP/2 |
| 源被 DDoS/刷池 | 服务不可用 | 速率限制、连接上限、邀请 token、Cloudflare 等前置 |
| 评级被刷 | 匹配质量下降 | 服务器上报为准、新号校准、异常检测 |
| 协议实现分叉 | 互操作问题 | 版本协商、规范先行、参考实现 + 一致性测试 |
| 法律/许可 | 不能合并 GPL 代码 | 只借鉴事实与结论，不复制 rawetrip 代码；协议文档独立撰写 |

## 15. 待决问题

v0.1 的 8 个问题在 v0.2 已全部关闭，结论写进了 [`../spec/mm/decisions.md`](../spec/mm/decisions.md)。下表是"当时问了什么、现在怎么定"的对照，留档以免反复推翻。

| v0.1 问题 | 结论 | 决策记录 |
| --- | --- | --- |
| 第一轮只做 5v5 竞技，还是带上休闲/搭档 | 只做竞技；其他模式由 `MM-CRD-013` 要求"不支持时立刻拒绝" | ADR-002 |
| 默认 `sv_lan 1` 还是 `sv_lan 0` | 默认 `sv_lan 1`；`sv_lan 0` 作为 `Strict-Identity` 档案，未解决 cookie 前不得宣称支持 | ADR-016 |
| 多协调器默认 `fallback` 还是 `all` | 默认 `fallback`；`all` 需要 `mm.cap.parallel_queue` 且必须用共识偏好键 | ADR-008 / ADR-009 |
| 身份等级：声明还是邀请 | 声明（L1）即可进公开池；强验证只在进服时发生 | ADR-014 |
| 只绑一种传输还是语义/绑定分离 | 只规定 `https-json` 一种绑定，但语义层不依赖它 | ADR-004 |
| 规范放主仓库还是独立仓库 | 主仓库 `docs/spec/mm/`；参考实现再独立 | ADR-001 |
| 是否预留联邦 capability | 只留 `mm.cap.federation` 一个位，不留消息 | ADR-003 |
| 是否附带推荐源列表 | 不附带。默认值就是权力 | ADR-020 |

现在仍开着的是**字段级**问题（9107 的最小字段集、`reservationid` 是否随 connect 传递等），全部依赖 P0 真机验证，列在 `decisions.md` 的 Q-01 至 Q-10。它们不影响协议结构，只影响具体字段。

实现层的问题（协调器用什么语言、数据库、部署方式）依然不进规范，那是各实现的自由。

## 附录 A：9101 / 9104 / 9107 字段速查

### 9101 `CMsgGCCStrike15_v2_MatchmakingStart`

| 字段 | v1 用法 |
| --- | --- |
| `account_ids` | party 成员；为空时查 lobby 或只取自己 |
| `game_type` | 组合值；解析出 game 与 map_group |
| `ticket_data` | v1 忽略（无法第三方校验） |
| `client_version` | 记录，用于兼容性告警 |
| `tournament_match` | 忽略 |
| `prime_only` | 作为队列约束 |
| `tv_control` | 忽略 |
| `lobby_id` | 查 Steam lobby 的 party 元数据 |

### 9104 `CMsgGCCStrike15_v2_MatchmakingGC2ClientUpdate`

| 字段 | v1 用法 |
| --- | --- |
| `matchmaking` | 1/2/3/4，见 1.2 |
| `waiting_account_id_sessions` | party 成员 account id |
| `error` | 仅用于明确失败（如"没有可用服务器"） |
| `global_stats` | 源索引的池统计（players_online/searching/servers_available） |
| `notes` | 可选，区域负载提示 |
| `server_ipaddress_mask` | 可选，限制候选服务器网段 |

### 9107 `CMsgGCCStrike15_v2_MatchmakingGC2ClientReserve`

| 字段 | v1 用法 |
| --- | --- |
| `serverid` | 源的 `server_id` 哈希或固定值 |
| `direct_udp_ip` / `direct_udp_port` | 可选；`server_address` 足够时可不填 |
| `reservationid` | 源的 reservation token |
| `reservation.account_ids` | 10 人，按队伍排序 |
| `reservation.game_type` | 组合值 |
| `reservation.match_id` | 源生成的 match id |
| `reservation.server_version` | 与客户端兼容的版本号；P0 确定 |
| `reservation.rankings` | 每人的 `PlayerRankingInfo` |
| `reservation.encryption_key` | v1 固定；v2 随机 |
| `reservation.party_ids` | party 分组 |
| `reservation.flags` | prime 等 |
| `reservation.pre_match_data.draft` | 选图模式才填，必须是对象 |
| `map` | 固定图或 lobby_mapveto |
| `server_address` | `ip:port` |

## 附录 B：与现有代码的接触点

| 位置 | 改动 |
| --- | --- |
| `gc_client.cpp` `HandleMessage` | 9101/9102 从 `Ignore*` 改为 Agent 入口 |
| `gc_client.h` | 增加 Agent 成员与 MM 事件处理 |
| `gc_shared.h` `GCEvent` | 增加 `MatchmakingEvent`（网络线程 → GC 线程） |
| `config.h/.cpp` | 增加 `matchmaking` 子键解析 |
| `gc_server.cpp` | 增加 `server/reserve`、`roster_joined`、`match_result` 的源侧客户端 |
| `networking_*` | 不动；这是 GC ↔ 游戏服务器的 P2P 通道，与源通道独立 |
| `panorama.cpp` | 不动；只在需要自定义接受 UI 时才考虑 |
| `CMakeLists.txt` | 增加 mbedtls/mbedx509、mm_* 源文件、可选的测试目标 |

## 附录 C：与 rawetrip 工作的关系

可以复用的**事实**：

- `sv_lan 1` 的 cookie 宽松分支。
- 9106 必须带 `account_ids`。
- 9107 的 `preMatchData.draft` 必须是对象。
- 地图由 `+map` 决定，选图由服务器 veto controller changelevel。
- 客户端连接可以用 `Cbuf_AddText` + 执行标记 2 驱动。

不能直接复用的**代码**：该项目是 GPL-3.0，本仓库是 BSD-2-Clause。只借鉴结论，重新实现；协议文档独立撰写。

需要自己验证的：

- 官方 accept → connect 路径在最终 build 上是否成立。
- 9104 的 `matchmaking` 状态切换是否会触发正确的 UI 文案。
- 9107 的最小字段集（尤其 `server_version`、`reservationid`、`serverid`）。
- 服务器在 `sv_lan 1` 下对 roster 的实际校验能力。

## 附录 D：协议文档布局（已落地）

v0.1 的建议已全部落实为 [`../spec/mm/`](../spec/mm/index.md)。实际文件比原计划多了三个，因为写下来才发现少了它们规范不闭合：

| 文件 | 内容 | 相比 v0.1 计划 |
| --- | --- | --- |
| `README.md` | 角色、范围、九条不变量、版本承诺、一致性档案 | 增加不变量与档案 |
| `wire.md` | 传输绑定、信封、幂等、长轮询、错误码、限流、时间 | 同 |
| `messages.md` | **每条消息的完整字段表**：类型、必填性、约束 | **新增**。没有它第三方只能从示例猜字段 |
| `security.md` | 密钥、描述符签名、pin、身份分层、滥用边界 | 同 |
| `agent.md` | Agent 状态机、多源策略、9101/9104/9107 映射、连接驱动 | 同 |
| `coordinator.md` | 队列、报价、提交、回滚、租约义务、运维接口 | 同 |
| `server.md` | 注册、心跳、单租约、预留、名单、结果、`sv_lan` 取舍 | 同 |
| `state-machines.md` | **三张状态×事件矩阵**：Agent/Coordinator/Server 在某状态下收到某消息必须做什么 | **新增**。只有状态和消息、没有两者之交，实现者只能各猜 |
| `end-to-end.md` | **一局完整样例**：9101 → 9107 → 结果上报，带真实取值与三条失败路径 | **新增**。分篇文档看不出消息之间的衔接 |
| `conformance.md` | 测试分组、必须拒绝的输入、互操作套件 | 同 |
| `coverage.md` | **每条约需求的可测性分类（T/C/A）与已知不可测项** | **新增**。避免用覆盖率数字掩盖"这条其实测不了" |
| `decisions.md` | 30 条决策记录 + 10 个待解问题 | **新增**。防止同一个问题被反复推翻 |
| `registry.json` | 消息、错误码、能力、状态、默认值的机器可读真源 | 新增 |
| `schema.json` | 23 种消息的字段级 JSON Schema + 跨字段约束 | 新增。让"字段表"可被机器校验 |
| `validate.mjs` | 零依赖校验器（第三方可直接复制） | 新增。一致性不能取决于你装了哪个校验库 |
| `vectors.mjs` | 73 条可执行 payload 向量 | 新增。正例、反例与容错各成一组 |
| `statemachine.json` | 220 条状态转移的机器可读表 | 新增。矩阵的编码形式 |
| `sm.mjs` / `sm-check.mjs` / `sm-vectors.mjs` | 参考状态机、表↔正文逐格比对、97 项行为断言 | 新增。时序可执行化 |
| `sim.mjs` | 确定性全链路模拟：11 个场景驱动一整局并断言不变量 | 新增。这是唯一能发现"每块都对、合起来跑不完"的一层 |
| `check.mjs` / `all-checks.mjs` | 交叉校验脚本与统一入口 | 新增。文档与注册表不一致时 CI 失败 |

`conformance.md` 是第一轮的验收物：不是"我们的参考实现能跑"，而是"第三方照规范实现能互通"。`coverage.md` 是它的诚实性保障：**522 条需求**里 **428 条可从外部判定**，剩下 94 条明确标注为"只能交叉检验"或"只能审计"，不假装已覆盖。

`sim.mjs` 的价值在一轮对抗性审查中被直接证明：它独立发现了三处死锁——party 破裂后条目永远停在 `matched`、预留取消后 `slot_group` 永远停在 `reserved`、对局正常结束后 Agent 永远停在 `Live`。这三处在文档一致性、单消息向量、单转移断言下**全部都是绿的**。

写作过程中发现并修正了一个会直接影响实现的事实错误：v0.1 把玩家标识写成 SteamID64，而 CS:GO 匹配消息全程使用 **account id**（`uint32`，等于 `steamid & 0xFFFFFFFF`）。见 `decisions.md` 的 ADR-014a。这类错误说明规范必须逐字段对照 `protobufs/cstrike15_gcmessages.proto`，不能凭直觉写。
