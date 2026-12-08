# MM/1 协调器语义

- 状态：Draft
- 适用：Coordinator 实现者
- 上层文档：[`README.md`](README.md)、[`wire.md`](wire.md)

本文规定 Coordinator 的**可观察行为**。匹配算法、数据存储、并发模型、部署形态不在本文范围内。

---

## 1. Coordinator 的义务

| 编号 | 义务 |
| --- | --- |
| **MM-CRD-001** | 必须能同时服务 Agent 与 Server 两类会话 |
| **MM-CRD-002** | 必须在没有 Server 可用时明确告知，而不是让玩家无限等待 |
| **MM-CRD-003** | 必须让每一次拒绝都带稳定原因码（INV-7） |
| **MM-CRD-004** | 必须允许同一 Server 同时注册到其他 Coordinator；不得要求排他 |
| **MM-CRD-005** | 必须允许同一 Agent 同时连接其他 Coordinator；不得要求排他 |
| **MM-CRD-006** | 必须在不依赖任何其他 Coordinator 的前提下完成一局 |

**MM-CRD-004 与 005 的地位**：这两条不是客套。它们保证 v1 是"多对多而不互联"，也是 Round 2 联邦能自然生长的前提。任何实现若在协议层强制排他，就破坏了整个设计的立论。

**MM-CRD-006** 是"无共识"的落地形式：Coordinator 的全部判断都需要且仅需要本地信息。

---

## 2. 池与分桶

### 2.1 桶

**MM-CRD-010**：队列 MUST 按 `(game_type, map_group, region)` 分桶。条目只能与同桶的条目组成 roster。
**MM-CRD-011**：`game_type` MUST 按 CS:GO 的组合值处理：低 4 位是 game，高位是 map group。不得把整个整数当作不透明键之外的东西使用。

`game_type` 的具体分解见 `cstrike15_gcconstants.h`；规范只要求：两个条目的 `game_type` 按位组合后相等，才允许同桶。

### 2.2 人数

| 条目 | 值 |
| --- | --- |
| `competitive` (game=8) | 10（5v5） |
| `wingman` (game=10) | 4（2v2） |
| `casual` (game=7) | 10 或 20 |

**MM-CRD-012**：桶的 `required_players` MUST 由 `game_type` 与桶配置共同决定，并在 `queue.state` 里可观测（至少通过 `required_players` 字段）。

**MM-CRD-013**：v1 的 MUST 范围是 10 人竞技。其他模式 MAY 支持；不支持时 MUST 在 `queue.upsert` 返回 `mm.unsupported`，并让 Agent 立即知道而不是排队后才发现。

**MM-CRD-013 的理由**：让玩家排了 5 分钟才被告知"这个模式不支持"，比一开始就拒绝糟糕一个数量级。

**模式表的读法**（`registry.json` 的 `game_types`）：每个模式带 `game`、`required_players`、`teams`、`supported` 四个字段。`supported: true` 的只有 10 人竞技——这是 v1 的 MUST 范围。其余模式标 `supported: false` 但**结构上仍被表示**，这样后续版本启用它们不需要改协议结构，只需要改这个布尔值。休闲是 20 人（10v10），死斗与军备竞赛是个人混战（`teams: 0`），**都不适用"两队 + 每队固定人数"的名单结构**——个人混战模式属于 `mm/2` 的范围，v1 的 `roster` 不试图表示它。

**MM-CRD-014**：`required_players` 与 `teams` MUST 从 `registry.json` 读取，MUST NOT 在实现里写死。接收方校验名单规模时 MUST 按**本会话 `limits.max_party` 与该模式 `required_players` 的较小者**判定，MUST NOT 用 wire 层写死的 10 当作所有模式的上限。

---

## 3. 队列条目

### 3.1 入队

```http
POST /mm/1/rpc
Authorization: Bearer <token>
Content-Type: application/json; charset=utf-8

{ "v": 1, "id": "...", "type": "queue.upsert",
  "payload": {
    "party_key": "lobby:109775241234567890",
    "members": [12345678, 12345679],
    "size": 2,
    "game_type": 8,
    "map_group": 0,
    "region": "cn-east",
    "max_ping_ms": 80,
    "ping_map": { "cn-east": 21, "cn-south": 44 },
    "prime": false,
    "rank": { "mode": 8, "value": 12, "rd": 350 },
    "constraints": { "party_symmetry": "preferred" },
    "stagger_until_ms": 0
  } }
```

应答：

```json
{ "v": 1, "id": "...", "ok": true,
  "result": { "entry_id": "e_01H...", "state": "queued", "expires_in_ms": 30000 } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-QUEUE-001** | `party_key` MUST 在同一 Coordinator 的活跃条目内唯一。首次创建时 Coordinator MUST 记录创建会话及其 `session.open.identity.account_id` 作为条目所有者；同一所有者的重复 `queue.upsert` 用同一 `party_key` 表示刷新，不是新建；不同所有者 MUST 返回 `mm.state_conflict`（`detail.reason = "party_key_taken"`），不得视为刷新。 |
| **MM-QUEUE-002** | `party_key` 由 Agent 生成；v1 建议 `lobby:<lobby_id>`，无 lobby 时为 `solo:<account_id>` 或 `party:<成员哈希>` |
| **MM-QUEUE-003** | 条目 MUST 有 TTL，默认 30 s。Agent MUST 在 TTL 过半前刷新，否则条目过期 |
| **MM-QUEUE-004** | `size` MUST 等于 `members` 的长度。不一致返回 `mm.bad_payload` |
| **MM-QUEUE-005** | `size` MUST 在 `[1, max_party]` 内；超出返回 `mm.over_capacity` |
| **MM-QUEUE-006** | 同一 `party_key` 已存在且处于 `matched`/`committed` 时，刷新 MUST NOT 把状态退回 `queued` |
| **MM-QUEUE-007** | 匹配 MUST NOT 造成饥饿：一个条目的等待时间超过 `starvation_threshold_ms`（建议 300000）后，MUST 放宽其质量约束直到能成局，或 MUST 在 `queue.state` 里给出明确原因 |

**MM-QUEUE-007** 是"活性"的规范形式。它不规定怎么放宽，只规定"必须放宽或被解释"。这把算法自由和用户可预期性同时保住了。

### 3.2 刷新

| 编号 | 要求 |
| --- | --- |
| **MM-QUEUE-010** | `queue.upsert` 是幂等的：相同 `party_key` + 相同内容 = 续期，不产生新条目 |
| **MM-QUEUE-011** | 刷新可以更新 `ping_map`、`max_ping_ms`、`rank.rd`；MUST NOT 更新 `members`（成员变化必须离队重入） |
| **MM-QUEUE-012** | `members` 变化时 MUST 返回 `mm.state_conflict`，`detail.reason = "members_immutable"` |

**MM-QUEUE-012** 的理由：成员变化意味着这是一支不同的队。允许原地改会让"9 人等 1 人"通过换人的方式绕过 INV-5。必须离队重入，重新进入排序。

### 3.3 离队

```json
{ "type": "queue.leave", "payload": { "party_key": "...", "reason": "user_cancel" } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-QUEUE-020** | `reason` MUST 是 `user_cancel` / `timeout` / `session_closed` / `match_found` / `source_switch` 之一 |
| **MM-QUEUE-021** | 离队 MUST 立即生效。若该条目正被某个在途 roster 使用，MUST 取消该 roster（见 §4.6） |
| **MM-QUEUE-022** | 对不存在的 `party_key` 离队 MUST 返回成功（幂等），不得返回 `mm.not_found` |
| **MM-QUEUE-023** | 条目过期 MUST 自动触发等同离队的清理；`reason` 记为 `timeout` |

**MM-QUEUE-022 的理由**：离队是清理动作，重试它不应该失败。返回成功让客户端在重连后可以无脑补发，而不需要先查询状态。

### 3.4 状态事件

Coordinator 在状态变化时投递 `queue.state`：

```json
{ "type": "queue.state",
  "payload": {
    "entry_id": "e_01H...",
    "party_key": "lobby:...",
    "state": "queued",
    "position": 7,
    "eta_ms": 45000,
    "pool": { "queued_parties": 12, "queued_players": 31, "servers_available": 3 },
    "identity_level": 1,
    "reason": null,
    "changed_at_ms": 0
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-QUEUE-030** | `state` MUST 是 `queued` / `matched` / `committed` / `live` / `failed` / `cancelled` 之一 |
| **MM-QUEUE-031** | 状态变化 MUST 立即投递；未变化时 SHOULD 每 5 s 投递一次心跳式更新（含 position/eta） |
| **MM-QUEUE-032** | `position` 与 `eta_ms` 是**估计值**，客户端 MUST NOT 把它们当承诺 |
| **MM-QUEUE-033** | `pool` 统计 MUST 遵守 `MM-SEC-111`（小样本遮蔽） |
| **MM-QUEUE-034** | `failed` 与 `cancelled` 是终止态；进入后 `entry_id` MUST 不再可用 |

**终止态需要 `reason`**：`failed` 必须给出原因码（`no_server` / `pool_abandoned` / `too_large_party` 等），否则玩家只能看到"失败了"。

---

## 4. 报价（proposal）

### 4.1 前置条件

这是全规范最关键的一条：

> **MM-PROP-001**：Coordinator MUST NOT 发送 proposal，除非它当前持有该 proposal 所指 Server 的 `slot_group` 的有效 lease。
>
> **MM-PROP-002**：Coordinator MUST NOT 对同一个 `(match_id, party_key)` 重复发送 proposal。重发是协议违规。

MM-PROP-001 就是 README 里的 **INV-3（no lease, no proposal）**。它把"服务器容量"这个共享资源的仲裁前移到了报价之前，从而消除了"两个 Coordinator 同时报价、玩家都接受、只有一方能进服"的浪费。

### 4.2 消息

```json
{ "seq": 41, "type": "proposal",
  "payload": {
    "proposal_id": "p_01H...",
    "match_id": "m_01H...",
    "expires_in_ms": 5000,
    "game_type": 8,
    "map": "de_dust2",
    "map_pool": ["de_dust2", "de_mirage"],
    "server": {
      "server_id": "sha256:...",
      "address": "203.0.113.10:27015",
      "region": "cn-east",
      "strict_identity": false,
      "features": ["10Players"]
    },
    "roster": [
      { "account_id": 12345678, "party_key": "lobby:A", "team": 0 },
      { "account_id": 12345679, "party_key": "lobby:A", "team": 0 }
    ],
    "parties": [ { "party_key": "lobby:A", "size": 2, "team": 0 } ],
    "rank_spread": 45,
    "est_wait_ms": 0
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-PROP-010** | `expires_in_ms` MUST 在 `[500, 10000]`。建议 5000——它必须 ≥ `arbitration_ms + commit_timeout_ms`（默认 750 + 3000 = 3750），否则窗口会在 party 还合法等待时就过期（ADR-023） |
| **MM-PROP-011** | `roster` MUST 包含该 match 全部玩家，且每个 `party_key` 完整出现，不得拆分 |
| **MM-PROP-012** | `roster` 顺序 MUST 正好是队伍顺序：先 team 0 全体，再 team 1 全体 |
| **MM-PROP-013** | `expires_in_ms` MUST 从**发送时刻**起算，且已扣除服务端预估网络延迟；接收方按 `MM-WIRE-111` 从收到时刻起算 |
| **MM-PROP-014** | `map` MUST 是具体地图名；选图模式下 MUST 是 `lobby_mapveto`，并由 `map_pool` 给出候选 |
| **MM-PROP-015** | `server` 的 `address` MUST 是玩家可达的 `ip:port`；不得是域名（客户端 `connect` 对域名支持不可靠） |

**MM-PROP-012 为什么重要**：9107 的 `account_ids` 顺序决定客户端展示与队伍分配。乱序会让玩家进错边，而且在 UI 上很难察觉。这是最容易出错、最难发现的一类 bug。

### 4.3 接收

```json
{ "type": "proposal.accept", "payload": { "proposal_id": "p_01H...", "match_id": "m_01H..." } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-PROP-020** | `proposal.accept` MUST 携带 `proposal_id`。缺少或未知返回 `mm.not_found` |
| **MM-PROP-021** | 已过期的 proposal 被接受时 MUST 返回 `mm.stale`，MUST NOT 复活该 proposal |
| **MM-PROP-022** | 同一 `(match_id, party_key)` 的第二次 accept MUST 返回 `mm.state_conflict`，且 MUST NOT 扣两次名额 |
| **MM-PROP-023** | accept 后 Coordinator MUST 立即把该 party 的条目状态置为 `matched` |

```json
{ "type": "proposal.reject",
  "payload": { "proposal_id": "p_01H...", "reason": "commit_pending" } }
```

`reason` 枚举（稳定，不可扩展取值）：

| 值 | 含义 | Coordinator 应做 |
| --- | --- | --- |
| `commit_pending` | 该 party 正在别处提交 | 释放该 party 的预留，其余 party 继续等别的匹配 |
| `commit_elsewhere` | 该 party 已在他处提交 | 同上，并把该 party 从池中移除（它已不在池里） |
| `policy` | 本地策略拒绝（段位/地区/prime） | 记录；重复出现则调整对该 party 的报价策略 |
| `stale` | 收到时已过期 | 无需动作 |
| `malformed` | 字段缺失或非法 | 记录；这是 Coordinator 的 bug |
| `roster_incomplete` | roster 未含该 party 全部成员 | 记录；这是 Coordinator 的 bug |
| `user_declined` | 玩家主动拒绝 | 冷却该 party 一段时间 |
| `no_slot` | 本地已无可用容量（很少见，防御用） | 释放 |

**MM-PROP-024**：`reason` MUST 是上表之一。新增原因 MUST 走次版本，且消费方 MUST 把未知原因当作 `policy` 处理。

### 4.4 超时与释放

| 编号 | 要求 |
| --- | --- |
| **MM-PROP-030** | proposal 过期后 MUST 自动失效，Coordinator MUST 释放该 party 的预留、MUST 释放 server lease |
| **MM-PROP-031** | 一个 party 同时最多有一个**未过期**的 proposal 指向它。Coordinator MUST NOT 对同一 party 并发发多个 proposal |
| **MM-PROP-032** | 超时未 accept 的 party MUST 回到 `queued`，等待时间 MUST 保留（不得清零） |
| **MM-PROP-033** | Coordinator SHOULD 记录每 party 的 `accept_rate`，用于后续报价优先级（`MM-SEC-061`） |

**MM-PROP-031 与 MM-PROP-032 合起来定义了"浪费一局"的代价**：默认 5 s TTL（proposal_ttl_ms），等待时间不清零。这让一次失败的尝试几乎无痛，也让"多源并行"在 Coordinator 侧不会放大损失。

### 4.5 报价不可撤销

**MM-PROP-040**：Coordinator MUST NOT 主动撤回一个未过期的 proposal。它可以等它过期，可以让它因 roster 其他成员拒绝而 abort，但不得单方面"反悔"。

**为什么**：Agent 已经可能把 reservation 交给客户端（虽然按 §5 顺序不会）。允许撤回会让"玩家已看到接受弹窗但局已没了"变成常态。宁可浪费一个 proposal TTL。

### 4.6 roster 失效

当 roster 中任一 party 拒绝或过期：

| 编号 | 要求 |
| --- | --- |
| **MM-PROP-050** | Coordinator MUST 立即废弃整个 roster，MUST NOT 尝试"补一个人"凑齐 |
| **MM-PROP-051** | 废弃 MUST 通知其余已接受的 party：投递 `match.abort`，`reason = "roster_broken"` |
| **MM-PROP-052** | 服务器 lease MUST 立即释放 |
| **MM-PROP-053** | 未拒绝的 party MUST 回到 `queued`，等待时间保留 |

**MM-PROP-050** 是 INV-5（party 不可拆）的延伸。补人看起来是优化，实际会让"我接受了但被换掉"成为可能，破坏承诺的可预期性。

---

## 5. 提交（commit）

### 5.0 局的状态

一个 match 在 Coordinator 侧走这条状态机。它是 `/matches/{id}` 返回值与时间线的骨架。

| 状态 | 含义 | 进入条件 | 终止性 |
| --- | --- | --- | --- |
| `packed` | roster 已组出，尚未拿到服务器 | `pack` 返回非空 | 否 |
| `leased` | 已持有服务器租约，可报价 | Server `reserve_ack(accepted)` | 否 |
| `proposed` | 已向全部 party 发出 proposal | 首条 proposal 投递 | 否 |
| `committing` | 已收齐 accept，正在发 commit | 最后一个 accept 到达 | 否 |
| `committed` | 全部 commit 已投递，等玩家连入 | 最后一条 commit 送达 | 否 |
| `live` | 服务器确认全员到齐 | `roster_joined` 覆盖全 roster | 否 |
| `ended` | 比赛正常结束并已结算 | 收到并接受 `server.result` | **是** |
| `aborted` | 未成立或被中途取消 | 任一回滚路径 | **是** |

**MM-COMMIT-005**：状态 MUST 单向推进，禁止回退。`committed` 之后不可能回到 `proposed`。
**MM-COMMIT-006**：`ended` 与 `aborted` MUST 是终止态；进入后该 `match_id` MUST 不再接受任何命令。

回滚路径（全部进入 `aborted`）：

| 触发 | `abort_reason` |
| --- | --- |
| roster 内有人拒绝或超时 | `roster_broken` |
| 全 accept 后、发 commit 前放弃 | `cancelled` |
| `join_deadline_ms` 到期未满员 | `join_timeout` |
| 租约在 `committed` 前失效 | `lease_expired` |
| 服务器心跳超时被标记 `dead` | `server_lost` |
| 整队弃赛 | `team_abandon` |
| 管理员干预 | `admin` |`n| match 超过 `expires_in_ms` | `match_expired` |

**MM-COMMIT-007**：`abort_reason` MUST 是上表之一。新增走次版本，消费方 MUST 把未知值当作 `cancelled`。

### 5.1 顺序

这是全规范第二个关键点，顺序不可交换：

```
1. Coordinator 持有 server lease（MM-PROP-001 已确保）
2. Coordinator 收齐全部 party 的 accept
3. 收齐后，Coordinator 逐个发送 match.commit
4. Server 已收到 reservation（server.md §4）
5. Agent 把 9107 交给客户端
```

> **MM-COMMIT-001**：`match.commit` MUST 在**全部** party 都已 accept 之后才能发送。禁止边收边发。

**MM-COMMIT-001 的必要性**：如果提前发，第 9 个人拒绝时，前 9 个人已经拿到 9107 并开始连服。此时要么服务器带着 9 个人开局（违反 INV-5），要么把已进服的玩家踢掉（体验灾难）。

### 5.2 消息

```json
{ "seq": 44, "type": "match.commit",
  "payload": {
    "match_id": "m_01H...",
    "proposal_id": "p_01H...",
    "reservation_token": "rt_01H...",
    "server": { "server_id": "sha256:...", "address": "203.0.113.10:27015" },
    "map": "de_dust2",
    "game_type": 8,
    "roster": [ { "account_id": 12345678, "team": 0 } ],
    "parties": [ { "party_key": "lobby:A", "size": 2, "team": 0 } ],
    "ranks": [ { "account_id": 12345678, "value": 12, "rd": 350, "wins": 87 } ],
    "encryption_key": "0000000000000000",
    "draft": null,
    "join_deadline_ms": 45000,
    "expires_in_ms": 120000
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-COMMIT-010** | `reservation_token` MUST 是服务端生成的不透明串，绑定 `(match_id, server_id, slot_group)` |
| **MM-COMMIT-011** | `match.commit` MUST 与 Agent 的 accept 一一对应：每个 accept 恰好收到一个 commit |
| **MM-COMMIT-012** | 同一 `(match_id, party_key)` 重复 commit MUST 返回同一 `reservation_token`（幂等），不得生成新 token |
| **MM-COMMIT-013** | `join_deadline_ms` MUST 给出玩家必须在此时间内连入的时限，建议 45 s，且 MUST NOT 超过服务器租约的剩余 TTL（`MM-LEASE-024`） |
| **MM-COMMIT-014** | `roster` 顺序 MUST 与 proposal 中一致（`MM-PROP-012`） |

**MM-COMMIT-012 的用途**：Agent 重连后可能重发 accept，或 Coordinator 重投 commit。返回同一 token 让"已进服的玩家"不会被发到第二个 token 上。

### 5.3 accept 之后、commit 之前的失败

这段时间窗（通常 < 100 ms）是最危险的。

| 编号 | 要求 |
| --- | --- |
| **MM-COMMIT-020** | 若在发 commit 之前决定放弃，Coordinator MUST 给所有已 accept 的 party 投递 `match.abort`，`reason = "cancelled"`，并释放 lease |
| **MM-COMMIT-021** | Coordinator MUST NOT 只给部分 party 发 commit。要么全发，要么全不发 |
| **MM-COMMIT-022** | 若发送过程中连接中断，Coordinator MUST 在恢复连接后**重发**给未确认者，使用同一 `match_id` 与同一 token |

**MM-COMMIT-021 的实现含义**：发送要么是原子的（先写入持久投递队列），要么必须能在中断后补齐。规范不规定怎么做，但要求可观察结果一致。

**这就是 INV-6（不存在跨 Coordinator 的半局）的落地机制。** 注意它的作用域：它约束的是**一个 Coordinator 内部**把一局发出去时的原子性。跨 Coordinator 的"半局"根本不可能出现，因为两个 Coordinator 各自只发自己那一局，而两局不可能同时成立——服务器只有一个租约（INV-2），玩家只有一个 `m_commit`（INV-1）。INV-6 因此分成两半：**源内靠原子发送，源间靠 INV-1/INV-2 的排他。**

### 5.4 部分成功

```json
{ "seq": 47, "type": "match.live",
  "payload": { "match_id": "m_01H...", "joined": 10 } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-COMMIT-030** | Server 报告 `roster_joined` 且全部到位时，Coordinator MUST 投递 `match.live` 并把条目置 `live` |
| **MM-COMMIT-031** | `join_deadline_ms` 到期仍有缺席时，Coordinator MUST 投递 `match.abort`（`reason = "join_timeout"`），并向 Server 发 `server.release`（`reason = "join_timeout"`）；若该消息丢失，服务器 MUST 在租约 TTL 上界内自行回 `idle` |
| **MM-COMMIT-032** | Coordinator MUST NOT 在 `join_timeout` 后静默继续——要么 abort，要么（若配置允许）转为补位模式并声明 |
| **MM-COMMIT-033** | `match.expiring`（`mm.cap.match_ttl`）：match 处于 `live` 且 `expires_in_ms` 剩余不足 10% 时 SHOULD 投递一次，同一 match 最多一次 |
| **MM-COMMIT-034** | `expires_in_ms` 耗尽时 MUST 投递 `match.abort`（`reason = "match_expired"`）并把 match 置 `aborted`；MUST NOT 让它继续停留在 `live` |
| **MM-COMMIT-035** | 未声明 `mm.cap.match_ttl` 的实现 MUST 直接忽略 `match.expiring`（`MM-VER-003`），MUST NOT 因未知事件出错 |

**`MM-COMMIT-031` 的对称义务**：取消必须同时覆盖服务器。`server.release` 是 Coordinator → Server 唯一的取消通道（`MM-SRV-006` 禁止服务器收 `match.*`）。即使这条消息丢失，服务器的租约 TTL 也会兜底把它带回 `idle`（`MM-LEASE-041`）——这正是"一切占用都有 TTL"（`INV-4`）的价值：没有单点依赖。

### 5.5 释放

```json
{ "type": "lease.release",
  "payload": { "match_id": "m_01H...", "reason": "player_left" } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-COMMIT-040** | Agent 可以在 `committed` 之后、`live` 之前释放；Coordinator MUST 接受并 abort 该 match |
| **MM-COMMIT-041** | `live` 之后 MUST NOT 接受 `lease.release`；返回 `mm.state_conflict` |
| **MM-COMMIT-042** | 释放 MUST 立刻释放 server lease 并把其他 party 送回 `queued` |

**MM-COMMIT-041** 的理由：局已经开始了。中途释放会让"服务器上有 9 个人在打一场官方认为不存在的比赛"。要退出应该走游戏内 disconnect + 结果上报的 abandon 路径。

---

### 5.6 正常结束

```json
{ "seq": 61, "type": "match.ended",
  "payload": { "match_id": "m_01H...", "reason": "completed" } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-COMMIT-036** | 接受 `server.result` 并把 match 置 `ended` 后，Coordinator MUST 向该 match 的全部 party 投递 `match.ended`，并把对应条目置回 `queued` 或删除 |
| **MM-COMMIT-037** | `match.ended` MUST 是该 match 的**最后一条**事件；之后同一 `match_id` MUST 不再产生任何事件（`MM-COMMIT-006`） |

`reason` 的取值决定"这局算不算数"：

| `reason` | 何时使用 | 结果是否计入评级 |
| --- | --- | --- |
| `completed` | 收到并接受 `server.result`，正常结算 | 是 |
| `team_abandon` | 全队弃赛，服务器仍产出结果（`players[].abandoned=true`） | 是，但标 `degraded` |
| `admin` | 管理员强制结束一局**已开局**的对局，服务器随后补报 | 是，按补报结果 |
| `match_expired` | `expires_in_ms` 耗尽，但服务器在截止前已产出结果 | 是，按补报结果 |

**`match.ended` 与 `match.abort` 的分界线**：前者表示"这局成立过，结果是被认可的"；后者表示"这局没有成立"或"结果不可信"。因此凡是**已进入 `live`**、并且服务器确实产出了结果的终止，都走 `match.ended`；而 `join_timeout`、`roster_broken`、`lease_expired`、`server_lost` 这些"还没打起来就散了"的路径走 `match.abort`。这条分界保证了 Agent 侧两种收尾方式（`Live → Idle` 与 `→ Cooldown`）各司其职，不会出现"玩家打完一局却被告知比赛被中止"。

**为什么"正常结束"也必须是一条显式消息**：Agent 在 `Live` 持有 `m_commit`，而 `queue.state` 在 `Live` 下是 `ignore`（`MM-SM-025`）。如果结束只体现为"服务器那边结束了"，Agent 永远收不到退出信号，玩家打完一局就无法再排——`INV-4` 在 Agent 侧直接失效。所以 `match.ended` 不是可选优化，是终止路径的必要组成。

**MM-COMMIT-033/034 的分工**：`match.expiring` 是**礼貌通知**（让 Agent 提前告知玩家"这局快超时了"），`match_expired` 是**强制收尾**。前者可以不实现（capability 可选），后者必须在 `expires_in_ms` 归零时发生。这样即使客户端 UI 不支持超时提示，服务端状态也不会永久卡在 `live`。

**为什么需要这个上限**：没有它，一台"玩家全跑了但服务器没上报结果"的 match 会一直占着 `match_id` 与 rosters。`expires_in_ms` 是最后一道自愈机制，与 INV-4（一切占用都有 TTL）一致。

## 6. 匹配语义约束

这一节规定"组出来的 roster 必须满足什么"，**不规定怎么组**。这是规范与实现的分界线。

| 编号 | 约束 |
| --- | --- |
| **MM-MATCH-001** | roster 人数 MUST 等于桶的 `required_players` |
| **MM-MATCH-002** | roster MUST 由整数个完整 party 组成（INV-5） |
| **MM-MATCH-003** | roster MUST 能切成两个等大队伍（竞技 5/5、搭档 2/2） |
| **MM-MATCH-004** | 两个队伍的声明段位均值差 SHOULD 不超过桶配置的 `team_balance_threshold` |
| **MM-MATCH-005** | roster 中任一玩家的 `ping_map` 到该服务器 MUST 不超过其 `max_ping_ms`；缺失区域数据时 MUST NOT 视为满足 |
| **MM-MATCH-006** | roster 中所有玩家的 `region` MUST 与桶 `region` 一致，或显式允许跨区 |
| **MM-MATCH-007** | party 大小 SHOULD 尽量对称（5 人优先配 5 人或 4+1，而不是 5 个单排） |
| **MM-MATCH-008** | 同一 `party_key` MUST NOT 同时出现在两个未终止的 match 中 |
| **MM-MATCH-009** | 同一 `account_id` MUST NOT 同时出现在两个未终止的 match 中 |

**MM-MATCH-009** 是 Coordinator 侧的自我保护。虽然 Agent 单写者能兜底，但让两个 match 共享一个玩家会浪费另一个 match 的其余 9 人。Coordinator 应该在本地就避免。

**MM-MATCH-005 的严格性**：`ping_map` 缺失时"不视为满足"而不是"视为满足"，因为默认放行的后果是玩家进了一个 300 ms 的服。宁可少组一局。

**实现自由度**：上面 9 条之外的偏好（段位方差、连胜、避免重复对手、party 多样性）都是实现自由。它们影响质量，不影响合规。

---

## 7. 服务器租约（Coordinator 侧）

完整流程见 `server.md` §4。这里只列 Coordinator 的义务：

| 编号 | 要求 |
| --- | --- |
| **MM-CRD-020** | Coordinator MUST 先拿到 lease，再发 proposal（INV-3） |
| **MM-CRD-021** | lease MUST 有 TTL。用于仲裁的 `expires_in_ms` MUST ≥ `proposal_ttl_ms + commit_timeout_ms`（默认 8000，建议 10000）；确认开局后 MUST 延长到覆盖 `join_deadline_ms`（`MM-LEASE-024`） |
| **MM-CRD-022** | 收到 `nack(already_reserved)` 时 MUST 立即释放自己的租约并放弃该 match，MUST NOT 重试同一 `slot_group` |
| **MM-CRD-023** | Coordinator MUST NOT 缓存"某服务器可用"超过其心跳周期 |
| **MM-CRD-024** | 服务器心跳丢失 3 次后 MUST 标记 `dead`、释放其全部 lease、从索引移除 |
| **MM-CRD-025** | 释放 lease MUST 是幂等的；重复释放 MUST 返回成功 |

**MM-CRD-022 与 `MM-SEC-077` 是同一条规则的两面。** 它防的是活锁：A、B 两个 Coordinator 同时认为 S1 空闲 → 都发 reserve → S1 只 ACK 一个 → 另一个若重试就会永远打转。

---

## 8. 运维接口

| 端点 | 作用 |
| --- | --- |
| `GET /mm/1/index` | 描述符、能力、池统计、服务器列表（公开字段） |
| `GET /mm/1/health` | `{ "ok": true, "version": "...", "uptime_ms": N }` |
| `GET /mm/1/matches/{match_id}` | 状态、roster、server、时间线。回答"为什么没成" |

`/matches/{id}` 的响应。**这是该响应体形状的唯一权威定义**；`wire.md` §2.1 只管传输（鉴权、错误码、保留窗口）：

```json
{
  "match_id": "m_01H...", "state": "live",
  "created_at_ms": 0, "game_type": 8, "map": "de_dust2",
  "server": { "server_id": "sha256:...", "address": "..." },
  "parties": [ { "party_key": "...", "size": 2, "state": "live" } ],
  "timeline": [
    { "at_ms": 0, "type": "roster_packed" },
    { "at_ms": 12, "type": "lease_acquired", "slot_group": "default" },
    { "at_ms": 20, "type": "proposal_sent", "party_key": "..." },
    { "at_ms": 331, "type": "accepted", "party_key": "..." },
    { "at_ms": 341, "type": "commit_sent" },
    { "at_ms": 5180, "type": "roster_joined", "joined": 10 }
  ]
}
```

`state = "aborted"` 时 MUST 额外带 `abort_reason`（取自 `abort_reasons`）；`state = "ended"` 时 MAY 带 `end_reason`（取自 `match_end_reasons`）。**没有这两个字段，一次失败的匹配只能看出"失败了"，看不出为什么**，这个端点的意义就丢了一半。

`state` 与 `parties[].state` 都取自状态机枚举（`MM-WIRE-134`）。`timeline[].type` 是**运维词汇，不是状态机事件名**——它记录的是"发生了什么"而非"表里走了哪条边"，因此允许比 `statemachine.json` 的 `on` 值更细（例如 `lease_acquired` 对应的是 `reserve_ack_ok` 之后的效果）。这条区分必须写明，否则实现者会以为两者必须逐字对应。

| 编号 | 要求 |
| --- | --- |
| **MM-CRD-030** | 时间线 MUST 保留至少 24 小时 |
| **MM-CRD-031** | 时间线 MUST NOT 包含 token、密钥、完整 roster 之外的隐私 |
| **MM-CRD-032** | 该端点 MUST 需要鉴权（管理员或该 match 参与者） |

**MM-CRD-030 的作用**：它是"失败要可见"（INV-7）的运维实现。没有时间线，"为什么没匹配上"就只能靠猜。

---

## 9. 崩溃恢复

| 编号 | 要求 |
| --- | --- |
| **MM-CRD-040** | 重启后，MUST NOT 复活已过期或已 `live` 的 match |
| **MM-CRD-041** | 重启后，处于 `committed` 但未 `live` 的 match MAY 恢复；恢复 MUST 校验 lease 是否仍有效，无效即 abort |
| **MM-CRD-042** | 未持久化的队列条目 MUST 全部过期；系统 MUST 能在此状态下正常工作（玩家重连后重新 upsert） |
| **MM-CRD-043** | 结果上报 MUST 持久化，MUST NOT 因重启丢失 |

**MM-CRD-042 的立场**：v1 **允许** Coordinator 是全内存的。这不是缺陷——队列条目本来就只有 30 秒寿命，持久化的价值很低。但结果上报必须持久化，因为它是评级的唯一来源。

---

## 10. 合规检查表

- [ ] 无 lease 时不发 proposal（MM-PROP-001）
- [ ] 同一 party 不并发多个 proposal（MM-PROP-031）
- [ ] 全 accept 后才发 commit（MM-COMMIT-001）
- [ ] commit 要么全发要么全不发（MM-COMMIT-021）
- [ ] 重复 commit 返回同一 token（MM-COMMIT-012）
- [ ] roster 失效时整局废弃、不补人（MM-PROP-050）
- [ ] `nack(already_reserved)` 时退让（MM-CRD-022）
- [ ] 心跳超时释放 lease（MM-CRD-024）
- [ ] 拒绝原因是稳定枚举（MM-PROP-024）
- [ ] roster 顺序是队伍顺序（MM-PROP-012 / MM-COMMIT-014）
- [ ] 等待时间在失败后保留（MM-PROP-032 / MM-PROP-053）
- [ ] 提供 `/matches/{id}` 时间线（MM-CRD-030）
