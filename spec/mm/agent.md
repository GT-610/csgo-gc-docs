# MM/1 Agent 语义

- 状态：Draft
- 适用：Agent 实现者（玩家进程内的 `csgo_gc`）
- 上层文档：[`README.md`](README.md)、[`wire.md`](wire.md)、[`security.md`](security.md)

Agent 是协议的**唯一写者**。整个"多源不产生双局"的立论，最终落在本文的状态机上。

---

## 1. 立场

Agent 代表一个 party。它不是"把玩家的意图转发给服务器"，而是：

- 自己决定什么时候接受哪个 proposal；
- 自己保证任一时刻最多一个已提交的 match（INV-1）；
- 自己负责把 reservation 变成客户端能执行的 `connect`。

这意味着 Agent 必须能在**所有源同时出问题时**保持自洽。它不能依赖任何 Coordinator 的"我保证"。

---

## 2. 线程与模块

`ClientGC` 已有工作线程与事件队列。Agent 不直接碰引擎：

| 线程 | 职责 |
| --- | --- |
| **网络线程**（每源一个 session） | 长轮询、心跳、重连、命令发送。收到事件后 `PostToGC(GCEvent::MatchmakingEvent, ...)` |
| **GC 线程** | 状态机、仲裁、编解码。调用 `SendMessageToGame` 发 9104/9107；调用 `PostToHost` 请求连接驱动 |
| **主线程（Host）** | `Cbuf_AddText`、任何碰引擎的事 |

**MM-AGENT-001**：网络线程 MUST NOT 直接调用任何引擎 API 或 `SendMessageToGame`。
**MM-AGENT-002**：GC 线程 MUST NOT 做阻塞网络 IO。
**MM-AGENT-003**：Agent 状态机 MUST 单线程推进（GC 线程），所有跨线程输入经事件队列序列化。

新增文件建议：

```text
csgo_gc/mm_agent.cpp/.h         状态机、仲裁、策略
csgo_gc/mm_source.cpp/.h        单源会话、长轮询、退避
csgo_gc/mm_protocol.cpp/.h      JSON 编解码、信封、错误码
csgo_gc/mm_client_proto.cpp/.h  9101/9104/9107 映射
csgo_gc/mm_http.cpp/.h          最小 HTTP/1.1 + TLS 客户端
```

---

## 3. 状态机

```
                    ┌──────────────────────────────────────┐
                    │                                      │
                  Idle ──9101──▶ Joining ──至少一个源接受──▶ Queued
                    ▲                │                        │
                    │                └──全部失败──▶ Cooldown  │
                    │                                         │
                    │                              收到 proposal
                    │                                         ▼
                    │                                  ProposalPending
                    │                                         │
                    │                                     仲裁窗口
                    │                                         ▼
                    │                                    Committing
                    │                                    │        │
                    │                           commit │        │ 被拒/超时
                    │                                  ▼        ▼
                    │                              Reserved   Queued
                    │                                  │
                    │                              9107 入队
                    │                                  ▼
                    │                              Handoff
                    │                                  │
                    │                        roster_joined
                    │                                  ▼
                    └──────────── 对局结束 ────────── Live
```

| 状态 | 进入条件 | 退出条件 | 超时 |
| --- | --- | --- | --- |
| `Idle` | 初始 / 对局结束 / 用户取消 | 收到 9101 | — |
| `Joining` | 9101 解析完成 | 至少一个源接受，或全部失败 | 5 s |
| `Queued` | 至少一个源接受 | 收到 proposal / 9102 / 全部源断 | 心跳 10 s |
| `ProposalPending` | 收到首个 proposal | 仲裁窗口结束 | 750 ms |
| `Committing` | 选定一个 proposal 并发出 accept | commit 到达 / 被拒 / 超时 | 该 proposal 的**剩余 TTL** + `commit_timeout_ms` |
| `Reserved` | commit 到达 | 9107 已投递给客户端 | 1 s |
| `Handoff` | 9107 已发 | 服务器报告 roster joined / 超时 | `join_deadline_ms` + 10 s |
| `Live` | roster_joined 覆盖本 party | 对局结束 | — |
| `Cooldown` | 失败 / 取消 / 未加入 | 冷却结束 | 可配 |

### 3.1 关键不变量

| 编号 | 要求 |
| --- | --- |
| **MM-AGENT-010** | 同一时刻 MUST 最多存在一个 `m_commit`。`m_commit` 非空时，其他源的 proposal 一律 `reject(commit_pending)` |
| **MM-AGENT-011** | `Committing` 期间收到的新 proposal MUST NOT 进入候选集 |
| **MM-AGENT-012** | 进入 `Reserved` 后 MUST NOT 接受任何 proposal，直到 9102 或对局结束 |
| **MM-AGENT-013** | 收到 9102 时，无论处于哪个状态，MUST 向所有源发 `queue.leave` + `lease.release`，然后回 `Idle` |
| **MM-AGENT-014** | 状态转换 MUST 是原子的：不允许出现"已发 9107 但仍认为自己在排队" |
| **MM-AGENT-015** | `m_commit` 的清空 MUST 只发生在：`match.abort`、commit 超时、9102、对局结束 |
| **MM-AGENT-016** | `Committing` 的等待上限 MUST 取 accept 时该 proposal 的**剩余 TTL** 加 `commit_timeout_ms`，MUST NOT 使用与 proposal 无关的固定值。固定值会让先 accept 的 party 在最后一个 party 还在接受时就超时退回，而 Coordinator 随后照样把 match 置为 `committed` |
| **MM-AGENT-017** | 任何状态收到 `match.commit` 时，若其 `(match_id, proposal_id)` 不等于当前 `m_commit` 的候选（含没有候选的情况），MUST 立即发 `lease.release`(`reason = "not_committed"`)，MUST NOT 应用该 commit（`MM-SM-022`） |

**MM-AGENT-010** 就是 INV-1 的实现形式。它是整个协议不需要共识的原因。

**MM-AGENT-015** 是防御性的：一旦 `m_commit` 被误清空，玩家就可能被第二个源再组一局。所有清空路径都必须可枚举、可审计。

---

## 4. 多源策略

### 4.1 配置

每源：`id`、`url`、`pubkey`、`priority`、`weight`、`modes`、`max_ping_ms`、`enabled`。

全局：`queue_mode`（`fallback` / `primary` / `all` / `shadow`）、仲裁窗口 `arbitration_ms`、`accept`（固定为 `auto`）。

### 4.2 四种模式

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| `fallback`（默认） | 只在当前 primary 源排队；T 秒无果或 primary 掉线，提升下一个源 | 绝大多数玩家 |
| `primary` | 只排配置的 primary 源，其余只拉索引 | 固定社区 |
| `all` | 所有源并行排队，谁先给可接受 proposal 就选谁 | 源之间玩家重叠很小 |
| `shadow` | 全部排队，但次级源的 proposal 仅在 primary 无候选时接受 | 观察多源又不误入 |

**MM-AGENT-020**：默认模式 MUST 是 `fallback`。
**MM-AGENT-021**：`all` 模式 MUST 要求所有源都声明 `mm.cap.parallel_queue`；有源不支持时 MUST 降级为 `fallback` 并告警。

#### `fallback` 的两个参数必须写死

上表里的"T 秒无果"如果不定量，每个实现的 T 都不同，玩家看到的体验就完全不同。

**MM-AGENT-027**：`fallback` 的 T（`fallback_after_ms`）MUST 默认 60000，可配 15000..300000。

**MM-AGENT-028**：以下情况 MUST 立即提升到下一个源，MUST NOT 等满 T：

| 条件 | 理由 |
| --- | --- |
| primary 会话断开且 30 s 内未恢复 | 源挂了，等 T 没有意义 |
| primary 返回 `queue_state.state = failed` | 该条目在那边已终止 |
| primary 的 `eta_ms` 超过 `eta_ceiling_ms`（默认 600000） | 排队位置太差，不如换源 |
| 用户主动点"换个源试试" | 显式意图 |

**MM-AGENT-029**：提升到下一个源时，Agent MUST 先在旧源发 `queue.leave(reason = "source_switch")`，再在新源发 `queue.upsert`。两步都完成才算切换成功；若新源入队失败，MUST 保持旧源（若仍可用）而不是两个都退。

**`queue.leave` 的 `reason` 用哪个**：`leave_reasons` 枚举里没有 "switching"。选 `user_cancel` 是错的（不是用户取消），选 `match_found` 也是错的（没匹配到）。这暴露了一个枚举缺口。

**MM-AGENT-030a**：`leave_reasons` MUST 包含 `source_switch`，用于"Agent 主动把条目迁到另一个源"。Coordinator 收到后 MUST 与 `user_cancel` 同样处理（回收条目），但 MAY 在统计里区分。

**为什么值得为这个加一个枚举值**：运营者看 `user_cancel` 比例是想知道"玩家是不是不耐烦"，而迁移源被算进 `user_cancel` 会让这个指标失真。多一个值成本几乎为零，但能让池子健康度可观测。

#### `shadow` 的语义

`shadow` 在初稿里只有一句描述，没有任何可执行要求，属于"说了等于没说"。补齐：

**MM-AGENT-031a**：`shadow` 模式下 Agent MUST 在所有源都入队，但 MUST 只在以下情况接受次级源的 proposal：primary 源没有任何未过期 proposal，且已等待超过 `arbitration_ms`。

**MM-AGENT-031b**：`shadow` 模式中次级源的 proposal MUST 在本地评分里加 `shadow_penalty`（建议 -1000，可配），确保只在 primary 无候选时才会被选中。

**MM-AGENT-031c**：`shadow` 模式 MUST NOT 用于 `queue_mode = all` 的语义伪装——它的目的是观察多源的健康度与候选质量，不是提高命中率。实现 MUST 在日志里标注每个被接受 proposal 来自 primary 还是 secondary。

**为什么 `shadow` 不提高命中率**：因为它在次级源的条目仍在排队，会占用那些源的匹配机会。它的价值是让玩家在 primary 冷清时仍有一线机会，同时不改变默认的社区归属。这点必须写清楚，否则会被当成"最安全的 all"。

### 4.3 为什么默认不并行

这是一个活性问题，必须在规范里写清楚，否则实现者会以为 `all` 是"更强的版本"。

假设 10 个玩家同时排在 A、B 两个源，两边各自组出这套 10 人。若各人本地优先级不同（有人 primary=A，有人 primary=B），就会出现 5 人接受 A、5 人接受 B，两边都凑不齐，全部 abort。

**MM-AGENT-022**：`all` 模式下，Agent MUST 使用一个所有参与者都能一致计算的偏好键来选择源，MUST NOT 只按本地 `priority` 排序。

推荐的偏好键：`coordinator_id` 的字典序。只要大家看到的 proposal 集合相同，就会收敛到同一个源。

**MM-AGENT-023**：`all` 模式下 Agent SHOULD 使用 `stagger`（primary 0、secondary 1500 ms、tertiary 3000 ms），让次级源在入队后一段时间内不参与组局。

**MM-AGENT-024**：实现 MUST 在用户可见处说明"并行排队提高覆盖，不产生跨社区匹配"。跨社区需要联邦（`mm/2`）。

### 4.4 primary 的选择

**MM-AGENT-025**：`primary` MUST NOT 是配置里写死的第一个源，而应当是 Agent 根据各源 `queue_state` 的 `position`/`eta_ms`/健康度计算的"当前最可能成局"的源。

**MM-AGENT-026**：primary 重算 MUST 不早于 20 s 一次，且 MUST 在源健康状态变化时立即重算。

**MM-AGENT-026 的理由**：切换太频繁会让条目在源之间反复迁移，每次迁移都丢失队内位置。20 s 是"足够稳定"与"足够灵敏"的折中。

---

## 5. 仲裁

### 5.1 窗口

**MM-AGENT-030**：收到首个 proposal 后 MUST 等待 `arbitration_ms`（默认 750，可配 0–2000）再决定。
**MM-AGENT-031**：窗口内收到的所有**未过期** proposal MUST 一起评分。
**MM-AGENT-032**：窗口结束时若没有任何合法 proposal，MUST 回 `Queued`，不改变 `m_commit`。
**MM-AGENT-033**：`arbitration_ms` MUST ≤ `proposal_ttl_ms / 2`（默认 750 ≤ 2500）。**若某 proposal 剩余 TTL 不足 `arbitration_ms + 500 ms`，Agent MUST 立即对它做决定，不得继续等待窗口结束。**

**MM-AGENT-033 修掉了一个会真实发生的边界 bug**：窗口上限原写 3000 ms，而 proposal 默认 TTL 也是 3000 ms。若 Coordinator 只给 TTL 下限（500 ms），或玩家网络慢，窗口还没结束 proposal 就过期了——Agent 会对着一个已死的候选做决定，然后收到 `mm.stale`。注意断言的是**默认 TTL**（`proposal_ttl_ms` = 5000），不是枚举下界（`proposal_ttl_min_ms` = 500）：下界是给"短命 proposal"留的生存空间，Agent 对那种 proposal 走的是上面那句"剩余 TTL 不足就立即决定"，不靠窗口上限兜底。

规则改成"剩余 TTL 不够就立刻决定"，把窗口从"固定等待"变成"最多等到某个 deadline"，代价是极端情况下少比较一个候选，收益是永远不会选到过期项。

### 5.2 合法性校验

在评分之前，每个 proposal 必须通过：

| 编号 | 校验 | 失败原因 |
| --- | --- | --- |
| **MM-AGENT-040** | `expires_in_ms` ∈ [500, 10000] | `malformed` |
| **MM-AGENT-041** | `roster` 含本 party 全部成员，且 `party_key` 一致 | `roster_incomplete` |
| **MM-AGENT-042** | `roster` 人数等于 game_type 要求 | `malformed` |
| **MM-AGENT-043** | `server` 的 `address` 是本机可达的 `ip:port` | `malformed` |
| **MM-AGENT-044** | `map` 非空且（固定图模式下）在本地 map 池内 | `policy` |
| **MM-AGENT-045** | 该源在 `modes` 内允许此 `game_type` | `policy` |
| **MM-AGENT-046** | 同一 `match_id` 未在本地拒绝过 | `stale` |

**MM-AGENT-046** 防的是：一个 Coordinator 反复发同一 `match_id` 的 proposal（`MM-PROP-002` 已禁止，但 Agent 不能假设对端合规）。

### 5.3 评分

```text
score = w_priority  * source_priority_normalized
      + w_wait      * min(wait_seconds, 300) / 300
      + w_quality   * roster_quality
      - w_ping      * avg_ping_ms / 100
      - w_risk      * source_risk
```

| 编号 | 要求 |
| --- | --- |
| **MM-AGENT-050** | 评分权重 MUST 可配置，且 MUST 有文档化的默认值 |
| **MM-AGENT-051** | `all` 模式下 `w_priority` MUST 为 0，改用 `MM-AGENT-022` 的共识键 |
| **MM-AGENT-052** | 评分 MUST NOT 使用任何未在 proposal 中出现的信号（不得偷看源的其他数据） |
| **MM-AGENT-053** | 评分结果 SHOULD 可日志化，用于回答"为什么选了这个源" |

**MM-AGENT-052** 保持 Agent 决策的局部性：它只用收到的 proposal 与自己已知的配置。这让 Agent 的行为可被第三方复现，也就可被测试。

### 5.4 拒绝

未被选中的 proposal MUST 收到 `proposal.reject`：

| 情况 | `reason` |
| --- | --- |
| 已选其他源 | `commit_elsewhere` |
| 正在提交 | `commit_pending` |
| 本地策略 | `policy` |
| 已过期 | `stale` |
| 字段非法 | `malformed` |
| roster 缺成员 | `roster_incomplete` |

**MM-AGENT-060**：每个未选中的 proposal MUST 收到一次拒绝，MUST NOT 静默丢弃。

静默丢弃会让 Coordinator 一直等到 TTL 才知道失败，白占 3 秒的服务器租约。

---

## 6. 客户端协议映射

### 6.1 9101 `MatchmakingStart`

| 字段 | 用法 |
| --- | --- |
| `account_ids` | party 成员；为空时查 lobby；再为空则只有自己 |
| `game_type` | 组合值，低 4 位 game，高位 map group |
| `prime_only` | 队列约束 |
| `lobby_id` | 查 Steam lobby 的 party 元数据 |
| `client_version` | 记录，用于兼容告警 |
| `ticket_data` | v1 忽略（无法第三方校验） |
| `tournament_match` | 忽略 |

**MM-AGENT-070**：收到 9101 MUST 在 5 s 内要么开始排队，要么向用户可见地报告失败。
**MM-AGENT-071**：`account_ids` 为空且无 `lobby_id` 时 MUST 按单人 party 处理，不得拒绝。

### 6.2 9102 `MatchmakingStop`

**MM-AGENT-072**：收到 9102 MUST 取消所有源的队列与租约，并向客户端补发一次 9104 `matchmaking=0`。
**MM-AGENT-073**：`abandon` 字段 MUST 只影响"是否向源上报主动放弃"，MUST NOT 用于对局内惩罚。

### 6.3 9104 `GC2ClientUpdate`

| 字段 | 用法 |
| --- | --- |
| `matchmaking` | `1 Joined` / `2 Searching` / `3 BackToSearching` / `4 MatchConfirmed` |
| `waiting_account_id_sessions` | party 成员 account id |
| `global_stats` | 源索引的池统计 |
| `notes` | 可选，区域负载 |
| `error` | 仅用于明确失败 |

**MM-AGENT-080**：加入队列后 MUST 立即发一次 9104（`matchmaking=1` 或 `2`）。
**MM-AGENT-081**：之后 MUST 在状态变化时立即发送，且 MUST 每 2 s 至少发送一次（`MM-QUEUE-031` 的心跳）。
**MM-AGENT-082**：收到 proposal 并进入 `Committing` 时 SHOULD 发 `matchmaking=4`（MatchConfirmed），让 UI 给出反馈。
**MM-AGENT-083**：`error` MUST 只在确定失败时填，MUST NOT 用于"暂时没人"这类可恢复状态。

`matchmaking=3`（BackToSearching）的用法：从 `Committing` 回退到 `Queued` 时发，让 UI 从"已确认"退回"搜索中"，而不是闪回 Idle。

**MM-AGENT-084**：收到 `match.ended` 时 MUST 回到 `Idle`、清 `m_commit`，并向客户端补发一次 9104 `matchmaking=0`（`MM-MSG-070`）。这是对局正常结束后**唯一**让 Agent 退出 `Live` 的信号——`queue.state` 在 `Live` 下被忽略（`MM-SM-025`），`match.abort` 只用于失败路径（`MM-SM-023`）。漏实现这一条，玩家打完一局就无法再排。

### 6.4 9107 `GC2ClientReserve`

字段映射：

| 字段 | 来源 |
| --- | --- |
| `serverid` | 服务器 id 的哈希或固定值；P0 确定 |
| `reservationid` | `reservation_token` |
| `reservation.account_ids` | roster，按队伍顺序 |
| `reservation.game_type` | 组合值 |
| `reservation.match_id` | `match_id` |
| `reservation.server_version` | 与客户端兼容的版本；P0 确定 |
| `reservation.rankings` | 每人 `PlayerRankingInfo` |
| `reservation.encryption_key` | 来自 commit |
| `reservation.party_ids` | party 分组 |
| `reservation.flags` | prime 等 |
| `reservation.pre_match_data.draft` | 选图模式才填，**必须是对象** |
| `map` | 固定图或 `lobby_mapveto` |
| `server_address` | `ip:port` |

**MM-AGENT-090**：`pre_match_data.draft` MUST 是对象。传数组会被客户端 protobufjs 静默丢弃，选图界面永远不出现。
**MM-AGENT-091**：`reservation.account_ids` MUST 按队伍顺序（team 0 全体在前）。
**MM-AGENT-092**：9107 MUST 在收到 commit 后 1 s 内发出，否则可能错过客户端的接受窗口。
**MM-AGENT-093**：9107 发出后 MUST 立即进入 `Handoff`，MUST NOT 再次发送同一 match 的 9107。

### 6.5 9103 / 9109 / 9112

| 消息 | 处理 |
| --- | --- |
| 9103 `Client2ServerPing` | v1 忽略；v2 可用于补充 RTT |
| 9109 `Client2GCHello` | 现有逻辑不变 |
| 9112 `GC2ClientAbandon` | GC → 客户端；由服务器上报弃赛，GC 转发 |

**MM-AGENT-094**：9112 MUST NOT 被当作客户端 → GC 消息处理。

---

## 7. 连接驱动

### 7.1 优先级

1. **官方路径**：9107 之后客户端自己弹 accept，接受后引擎自己 connect。
2. **GC 驱动**：官方路径不成立时，由 GC 在主线程注入 `connect ip:port`。
3. **Panorama 辅助**：仅当需要自定义接受弹窗时才动前端。

**MM-AGENT-100**：v1 MUST 先尝试官方路径；只有在 P0 验证证明其不成立时，才 MUST 启用 GC 驱动。
**MM-AGENT-101**：GC 驱动 MUST 在主线程执行，MUST NOT 在 GC 线程或网络线程直接调引擎。
**MM-AGENT-102**：注入命令 MUST 使用执行标记 2（立即执行），否则命令会滞留在缓冲里。
**MM-AGENT-103**：无论走哪条路径，"是否真的进服" MUST 以服务器 `roster_joined` 为准，MUST NOT 以客户端 UI 状态为准。

### 7.2 接受模式

| 模式 | 行为 |
| --- | --- |
| `auto` | 收到 commit 后自动接受并连接 |
| `confirm` | reserved；mm/1 内 MUST NOT 声明或启用 |

**MM-AGENT-104**：v1 MUST 使用 `accept=auto`。GC 消息层**没有** accept/decline 消息——`protobufs/cstrike15_gcmessages.proto` 里 9100–9112 只有 `MatchmakingStart`(9101)、`MatchmakingStop`(9102)、`Client2ServerPing`(9103)、`GC2ClientUpdate`(9104)、`ServerReservationResponse`(9106)、`GC2ClientReserve`(9107)、`Client2GCHello`(9109)、`GC2ClientHello`(9110)、`GC2ClientAbandon`(9112)。因此 `confirm` 模式没有承载消息，实现 MUST NOT 声明支持它（`Q-03` 已据此关闭）。

**为什么这条必须写成硬性约束而不是"待定"**：一个声明 `confirm` 的实现会让 Coordinator 把 proposal 一直挂到 TTL 到期才被拒，等于每局多等一个 `proposal_ttl_ms`，而玩家侧毫无察觉。与其留一个"可能实现"的选项，不如明确它在本协议里不存在。

### 7.3 超时

**MM-AGENT-105**：进入 `Handoff` 后，若 `join_deadline_ms` 再加 10000 ms（10 s 余量，`handoff_grace_ms`）仍未收到 `roster_joined` 覆盖本 party，MUST 视为失败：发 `lease.release`，回 `Queued`，并提示用户。
**MM-AGENT-107**：`join_deadline_ms` MUST 从 `match.commit` 里取，MUST NOT 使用本地写死的数值。缺失时按 `registry.json` 的 `defaults.join_deadline_ms` 处理。
**MM-AGENT-106**：`Handoff` 超时的重试 MUST NOT 立即进行；SHOULD 冷却 30 s 后重新入队，避免反复进同一个坏服务器。

**MM-AGENT-105 修正了一处会真实拖慢玩家的矛盾**：v0.1 把 `Handoff` 超时写死 90 s，而 `join_deadline_ms` 的建议值改成 45 s 之后，Agent 会在 Coordinator 早已判定 `join_timeout` 并 abort 的情况下继续等 45 秒——这 45 秒里 `m_commit` 一直占着，玩家既没进服也不能重新排队。

改为"跟着 commit 里给的值走 + 10 s 余量"，让 Agent 的判定永远晚于 Coordinator 的判定。这样失败由 Coordinator 统一宣告，Agent 只做兜底，不会出现两边各说各话。

---

## 8. party 跨进程

party 成员在不同进程里，各自 Agent 只知道自己。这是 v1 最未定的一块。

| 方案 | 做法 | 前提 |
| --- | --- | --- |
| **A 各自入队** | 每个成员客户端都因 lobby 变化发 9101；各自带同一 `party_key` 入队；源按 `party_key` 合并 | 客户端确实对每个成员发 9101 |
| **B 房主写 lobby** | 房主 commit 后把 match 信息写进 Steam lobby data；成员轮询读取，各自发 9107 | 同一 Steam lobby，容量够 |
| **C GC 间 P2P** | 房主 Agent 通过 `ISteamNetworkingMessages` 直接发给成员 | 成员都装了 `csgo_gc` |

**MM-AGENT-110**：v1 MUST 先验证方案 A（P0）。
**MM-AGENT-111**：A 不成立时 MUST 采用 B，C 作为兜底。
**MM-AGENT-112**：无论哪种，源侧 MUST 以 party 为单位；一个 party 只有一个 entry，成员数必须等于 `size`。

### 8.1 party 单写者（与 P0 无关的结构决定）

方案 A 有一个容易漏掉的前提：如果**每个**成员都独立做仲裁，那么成员之间的计时器、`primary` 源计算结果、候选评分都不是同一份状态。成员 1 可能提交源 A、成员 2 提交源 B，两个源各拿到半支队——`INV-5`（party 原子性）和 `INV-1`（单写者）同时被破。

**MM-AGENT-117**：跨进程 party MUST 有且只有一个**写者**（party leader，默认房主）。只有 leader 的 Agent 可以执行 `queue.upsert` / `queue.leave` / 仲裁 / 接受 `proposal`。成员 Agent MUST 处于**跟随者**子状态：它可以发 9101（这是客户端行为，无法禁止），但 MUST NOT 建立候选集、MUST NOT 接受任何 `proposal`、MUST NOT 持有 `m_commit`。
**MM-AGENT-118**：leader 确定 `match_id`/`9107` 内容后，通过方案 A/B/C 之一把结果分发给成员；成员只执行"发 9107 并进服"。成员的 `Handoff` 超时由**本地** `join_deadline_ms` 计时，失败时 MUST 通知 leader，由 leader 决定是否整队放弃。
**MM-AGENT-119**：leader 离开 party（下次 lobby 快照里不再是房主）时，MUST 按"整队放弃"处理：向源发 `queue.leave`(`reason = "source_switch"` 之外的用户意图原因) 并回 `Queued`，MUST NOT 让成员各自接续成新的写者。

**MM-AGENT-117 是结构决定，不由 P0 决定**：P0 只回答"成员之间怎么传递 match 信息"（A/B/C 哪种可行），不回答"谁有写权"。即使方案 A 成立，也必须指定 leader，否则每个成员的本地时钟各自判定，早晚会分叉。

### 8.2 合并窗口

**MM-AGENT-113**：Coordinator MUST 对同一 `party_key` 的多个连接给 2–3 s 合并窗口。
**MM-AGENT-114**：窗口结束仍不齐时 MUST 按 party size 不足处理，MUST NOT 把半支队放进池。

### 8.3 可达性

**MM-AGENT-115**：入队前，房主 Agent SHOULD 确认 party 成员都上报了 MM capability（或至少都装了 `csgo_gc`）。
**MM-AGENT-116**：不可达的成员收不到 9107，整队都进不去；因此 Agent SHOULD 提前拒绝并提示，而不是等到 `Handoff` 超时。

---

## 9. 配置

```vdf
"matchmaking"
{
    "enabled"        "1"
    "region"         "cn-east"
    "max_ping"       "80"
    "queue_mode"     "fallback"     // fallback | primary | all | shadow
    "accept"         "auto"         // mm/1 固定为 auto
    "arbitration_ms" "750"
    "sources"
    {
        "0"
        {
            "id"       "community-a"
            "url"      "https://mm.a.example"
            "pubkey"   "sha256:9f2c..."
            "priority" "10"
            "modes"    "8,10"
        }
        "1"
        {
            "id"       "community-b"
            "url"      "https://mm.b.example"
            "pubkey"   "sha256:7d1a..."
            "priority" "5"
        }
    }
}
```

**MM-AGENT-120**：`pubkey` MUST 存在且为 `sha256:...` 或 `tofu`（`MM-SEC-018/019`）。
**MM-AGENT-121**：源列表为空时 MUST 禁用匹配并在 UI 说明，MUST NOT 静默失败。

---

## 10. 合规检查表

- [ ] `m_commit` 单值，`Committing` 期间拒绝新 proposal（MM-AGENT-010/011）
- [ ] `m_commit` 清空路径可枚举（MM-AGENT-015）
- [ ] 默认 `fallback`，`all` 需 capability（MM-AGENT-020/021）
- [ ] `all` 模式用共识偏好键 + stagger（MM-AGENT-022/023）
- [ ] proposal 先校验再评分（MM-AGENT-040–046）
- [ ] 未选中的 proposal 都收到拒绝（MM-AGENT-060）
- [ ] 收 match.ended 回 Idle，清 m_commit，补发 9104 matchmaking=0（MM-AGENT-084）
- [ ] 9104 状态映射正确，`matchmaking=4` 在提交时发（MM-AGENT-082）
- [ ] 9107 的 `draft` 是对象（MM-AGENT-090）
- [ ] 9107 的 `account_ids` 按队伍顺序（MM-AGENT-091）
- [ ] 连接驱动在主线程，标记为 2（MM-AGENT-101/102）
- [ ] "进服"以服务器上报为准（MM-AGENT-103）
- [ ] `Handoff` 超时取自 commit 的 `join_deadline_ms` + 10 s（MM-AGENT-105 / 107）
- [ ] 源列表为空时有可见提示（MM-AGENT-121）
