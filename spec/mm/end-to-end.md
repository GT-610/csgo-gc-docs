# MM/1 端到端样例

- 状态：Draft
- 适用：全部实现者
- 上层文档：[`messages.md`](messages.md)

前面几份文档按主题拆开讲。这份把它拼起来：**一局 5v5 竞技从"开始匹配"到"结果上报"，逐条消息、逐个字段，带真实取值。**

写它的理由很直接：规范最容易出问题的地方不是单条消息，而是消息之间的衔接——什么时候该发什么、字段从哪来、拿不到时填什么。只读分篇文档，实现者往往要写完全部代码才知道哪里接错了。

约定：时间轴用毫秒，从 `session.open` 成功算起。所有 `expires_in_ms` 是发送方在发送时刻填的**剩余**时间。

---

## 场景

- 玩家 `P1`（account 12345678）与 `P2`（12345679）组成一个 2 人 party，通过 Steam lobby `109775241234567890` 组队。
- 另有 3 个 2 人 party 与 2 个单人 party，凑齐 10 人（共 6 个 party：4 个 2 人 + 2 个单人）。
- 两个协调源：`A`（主）、`B`（备）。`P1` 配置 `queue_mode = fallback`。
- 服务器 `S1` 向 `A` 与 `B` 都做了登记（`MM-CRD-004`）。
- 结果：`A` 组出这局并拿到 `S1` 租约；`B` 从未报价。

---

## 阶段 0：服务器注册（t = -3600000，与玩家无关）

`S1` 启动，生成密钥对，`server_id = sha256:7a1b...`。向 `A` 注册：

```http
POST https://mm.a.example/mm/1/rpc
Content-Type: application/json; charset=utf-8

{
  "v": 1,
  "id": "0192a0f0-0000-7000-8000-000000000001",
  "type": "session.open",
  "payload": {
    "role": "server",
    "client": { "name": "csgo_gc", "version": "1.4.0" },
    "caps": [],
    "auth": { "kind": "server_key", "server_id": "sha256:7a1b...", "nonce_sig": "base64url(...)" }
  }
}
```

返回 `session_id` / `token` / `resume_token`。紧接着：

```json
{ "v": 1, "id": "0192a0f0-0000-7000-8000-000000000002", "type": "server.register",
  "payload": {
    "server_id": "sha256:7a1b...",
    "address": "203.0.113.10:27015",
    "region": "cn-east",
    "hostname": "Community A #1",
    "capacity": 10,
    "slot_groups": ["default"],
    "game_types": [8],
    "map_pool": ["de_dust2", "de_mirage", "de_inferno", "de_nuke"],
    "max_ping_ms": 120,
    "features": ["10Players"],
    "strict_identity": false,
    "sv_lan": true,
    "tags": ["competitive"]
  } }
```

注意 `strict_identity: false` 与 `sv_lan: true` 是**一致**的（`MM-MSG-050` 要求二者不矛盾）。之后每 10 s 一次 `server.heartbeat`：

```json
{ "type": "server.heartbeat",
  "payload": {
    "state": "idle", "players": 0, "current_match_id": null,
    "slot_groups": [{ "id": "default", "state": "idle", "capacity": 10 }],
    "map": "de_dust2"
  } }
```

同样的注册过程对 `B` 再做一次，**用独立的会话与独立的 token**（`MM-SRV-020`）。`A` 与 `B` 互不知情。

---

## 阶段 1：客户端发起匹配（t = 0）

`P1` 在游戏里点"开始匹配"。客户端发 9101：

```text
CMsgGCCStrike15_v2_MatchmakingStart {
  account_ids: [12345678, 12345679]
  game_type: 8
  client_version: 1575
  prime_only: false
  lobby_id: 109775241234567890
}
```

Agent 解析：

- party = `[12345678, 12345679]`，`size = 2`。
- `party_key = "lobby:109775241234567890"`（`MM-QUEUE-002`）。
- `game_type = 8`（5v5 竞技），`required_players = 10`。
- 立即向客户端发 9104，让 UI 进入搜索态（`MM-AGENT-080`）：

```text
CMsgGCCStrike15_v2_MatchmakingGC2ClientUpdate {
  matchmaking: 1
  waiting_account_id_sessions: [12345678, 12345679]
}
```

同时向 `A` 建立会话并入队：

```json
{ "v": 1, "id": "0192a0f1-0000-7000-8000-000000000010", "type": "session.open",
  "payload": {
    "role": "agent",
    "client": { "name": "csgo_gc", "version": "1.4.0" },
    "caps": ["mm.cap.multi_source"],
    "auth": { "kind": "none" },
    "identity": { "account_id": 12345678, "steamid64": "76561198000000000", "claimed": true,
                  "region": "cn-east", "prime": false,
                  "rank": { "mode": 8, "value": 12, "rd": 350 } }
  } }
```

> `identity.account_id` 是**队长**（发起 9101 的人）。party 其他成员的标识在 `queue.upsert` 的 `members` 里。

```json
{ "type": "queue.upsert",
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

返回：

```json
{ "ok": true, "result": { "entry_id": "e_01H8X...", "state": "queued", "expires_in_ms": 30000 } }
```

---

## 阶段 2：排队（t = 400 ～ 21000）

`A` 每 5 s 推一次 `queue.state`（`MM-QUEUE-031`）。第一次：

```json
{ "seq": 3, "type": "queue.state",
  "payload": {
    "entry_id": "e_01H8X...",
    "party_key": "lobby:109775241234567890",
    "state": "queued",
    "position": 5,
    "eta_ms": 45000,
    "pool": { "queued_parties": 6, "queued_players": 12, "servers_available": 2 },
    "identity_level": 1,
    "reason": null
  } }
```

Agent 收到后发 9104 `matchmaking = 2`（Searching），`global_stats` 用 `pool` 填：

```text
CMsgGCCStrike15_v2_MatchmakingGC2ClientUpdate {
  matchmaking: 2
  waiting_account_id_sessions: [12345678, 12345679]
  global_stats { players_online: 12, players_searching: 12, servers_available: 2 }
}
```

`P1` 的 Agent 每 15 s 刷新一次 `queue.upsert`（TTL 30 s 过半前，`MM-QUEUE-003`）。

**并行的 `B`**：`fallback` 模式下 `B` 此刻**没有**该 party 的条目。Agent 只在 `A` 长时间无果或掉线时才把条目提升到 `B`（`MM-AGENT-025`）。

---

## 阶段 3：组局与租约（t = 21400 ～ 21530）

`A` 的匹配循环在 t = 21400 组出 roster：

```text
team 0: [12345678, 12345679] (party A)
        [13000001, 13000002] (party C)
        [13000005]           (party E, 单人)
team 1: [13000003, 13000004] (party D)
        [13000006, 13000007] (party F)
        [13000008]           (party G, 单人)
```

先要租约（`MM-PROP-001`：没有租约不许报价）：

```json
{ "seq": 44, "type": "server.reserve",
  "payload": {
    "match_id": "m_01H8Y...",
    "reservation_token": "rt_01H8Y...",
    "coordinator_id": "sha256:9f2c...",
    "slot_group": "default",
    "roster": [12345678, 12345679, 13000001, 13000002, 13000005,
               13000003, 13000004, 13000006, 13000007, 13000008],
    "game_type": 8,
    "map": "de_dust2",
    "encryption_key": "0000000000000000",
    "expires_in_ms": 60000
  } }
```

`S1` 的 `default` 组是 `idle`，返回：

```json
{ "type": "server.reserve_ack",
  "payload": { "match_id": "m_01H8Y...", "accepted": true,
               "slot_group": "default", "lease_expires_in_ms": 60000 } }
```

`S1` 本地把该组置 `reserved` 并持久化 `(match_id, token, coordinator_id)`（`MM-LEASE-021`）。

> **为什么确认开局时要申请 60 s 而不是沿用初租**：仲裁阶段的初租只够覆盖报价窗口（`MM-CRD-021`：至少 `proposal_ttl_ms + commit_timeout_ms`，默认 10000），而 `A` 接下来要给玩家一个 45 s 的进服窗口（`MM-COMMIT-013`）。若租约仍停在初租，窗口一过名额就可能被 `B` 拿走，而玩家仍以为自己在进场——这正是 `MM-LEASE-024/025` 要堵的洞。

> **如果此时 `B` 也向 `S1` 要同一个组**，`S1` 会返回 `nack(already_reserved)`，`B` 必须退让且不重试（`MM-CRD-022`）。`B` 的玩家条目回到池里继续等。

---

## 阶段 4：报价（t = 21540）

`A` 依次向 6 个 party 的 Agent 发 `proposal`（`roster.parties` 里的 6 项）。发给 `P1` 的那条：

```json
{ "seq": 51, "type": "proposal",
  "payload": {
    "proposal_id": "p_01H8Y...",
    "match_id": "m_01H8Y...",
    "expires_in_ms": 5000,
    "game_type": 8,
    "map": "de_dust2",
    "map_pool": [],
    "server": { "server_id": "sha256:7a1b...", "address": "203.0.113.10:27015",
                "region": "cn-east", "strict_identity": false, "features": ["10Players"] },
    "roster": [
      { "account_id": 12345678, "party_key": "lobby:A", "team": 0 },
      { "account_id": 12345679, "party_key": "lobby:A", "team": 0 },
      { "account_id": 13000001, "party_key": "party:C", "team": 0 },
      { "account_id": 13000002, "party_key": "party:C", "team": 0 },
      { "account_id": 13000005, "party_key": "solo:E",  "team": 0 },
      { "account_id": 13000003, "party_key": "party:D", "team": 1 },
      { "account_id": 13000004, "party_key": "party:D", "team": 1 },
      { "account_id": 13000006, "party_key": "party:F", "team": 1 },
      { "account_id": 13000007, "party_key": "party:F", "team": 1 },
      { "account_id": 13000008, "party_key": "solo:G",  "team": 1 }
    ],
    "parties": [
      { "party_key": "lobby:A", "size": 2, "team": 0 },
      { "party_key": "party:C", "size": 2, "team": 0 },
      { "party_key": "solo:E",  "size": 1, "team": 0 },
      { "party_key": "party:D", "size": 2, "team": 1 },
      { "party_key": "party:F", "size": 2, "team": 1 },
      { "party_key": "solo:G",  "size": 1, "team": 1 }
    ],
    "rank_spread": 45,
    "est_wait_ms": 21400
  } }
```

关键检查点：

- `roster` 是**队伍序**：team 0 全部在前，team 1 在后（`MM-PROP-012`）。
- 每个 `party_key` 在 `parties` 里出现且 `size` 与 roster 中的出现次数一致（`MM-MSG-030`）。
- `server` 的 `address` 是 `ip:port`，不是域名（`MM-PROP-015`）。

`P1` 的 Agent 做合法性校验（`MM-AGENT-040`～`046`）：TTL 在 500–10000 内、本 party 完整、人数 = 10、地址可解析、模式允许。全部通过。

因为 `queue_mode = fallback` 且这是唯一候选，Agent **不需要**等满 750 ms 仲裁窗口——窗口只是防抖，没有第二个候选时立即决定（`MM-AGENT-030` 的窗口是"最多等多久"，不是"必须等"）。

```json
{ "type": "proposal.accept",
  "payload": { "proposal_id": "p_01H8Y...", "match_id": "m_01H8Y..." } }
```

同时发 9104 `matchmaking = 4`（MatchConfirmed），让 UI 给出反馈（`MM-AGENT-082`）。

`A` 收到 accept 后把该条目置 `matched`（`MM-PROP-023`）。

---

## 阶段 5：收齐 accept（t = 21680）

6 个 party 在 140 ms 内全部 accept。`A` 此刻才发 commit（`MM-COMMIT-001`）：

```json
{ "seq": 58, "type": "match.commit",
  "payload": {
    "match_id": "m_01H8Y...",
    "proposal_id": "p_01H8Y...",
    "reservation_token": "rt_01H8Y...",
    "server": { "server_id": "sha256:7a1b...", "address": "203.0.113.10:27015" },
    "map": "de_dust2",
    "game_type": 8,
    "roster": [
      { "account_id": 12345678, "party_key": "lobby:A", "team": 0 },
      { "account_id": 12345679, "party_key": "lobby:A", "team": 0 },
      { "account_id": 13000001, "party_key": "party:C", "team": 0 },
      { "account_id": 13000002, "party_key": "party:C", "team": 0 },
      { "account_id": 13000005, "party_key": "solo:E",  "team": 0 },
      { "account_id": 13000003, "party_key": "party:D", "team": 1 },
      { "account_id": 13000004, "party_key": "party:D", "team": 1 },
      { "account_id": 13000006, "party_key": "party:F", "team": 1 },
      { "account_id": 13000007, "party_key": "party:F", "team": 1 },
      { "account_id": 13000008, "party_key": "solo:G",  "team": 1 }
    ],
    "parties": [
      { "party_key": "lobby:A", "size": 2, "team": 0 },
      { "party_key": "party:C", "size": 2, "team": 0 },
      { "party_key": "solo:E",  "size": 1, "team": 0 },
      { "party_key": "party:D", "size": 2, "team": 1 },
      { "party_key": "party:F", "size": 2, "team": 1 },
      { "party_key": "solo:G",  "size": 1, "team": 1 }
    ],
    "ranks": [
      { "account_id": 12345678, "value": 12, "rd": 350, "wins": 87 },
      { "account_id": 12345679, "value": 11, "rd": 300, "wins": 64 }
    ],
    "encryption_key": "0000000000000000",
    "draft": null,
    "join_deadline_ms": 45000,
    "expires_in_ms": 7200000
  } }
```

> `draft: null` 是合法的（可选字段，`MM-MSG-004` 要求缺失与 `null` 等价）。固定图模式下不填；选图模式必须填**对象**（`MM-AGENT-090`）。

> **`expires_in_ms` 是整局上限，不是进场时限**（`MM-MSG-047`）。这一局实际打了 35.5 分钟（`duration_ms: 2130000`），所以上限必须显著大于它——本例取 7200000 ms（2 h，`match_expires_ms` 默认）。若照抄"120000"，`MM-COMMIT-034` 会在第 2 分钟就把这局 `abort(match_expired)`，端到端样例自己就跑不通。

服务器租约在阶段 3 已按 60 s 批准，覆盖 45 s 的 `join_deadline_ms`（`MM-LEASE-024`），因此本阶段**无须再延长**。只有在需要更长的进场窗口时才发续约（`MM-LEASE-030`，新 `id` + 新 `expires_in_ms`）。

---

## 阶段 6：Agent 发 9107（t = 21700）

`P1` 的 Agent 收到 commit，把字段映射到 9107：

```text
CMsgGCCStrike15_v2_MatchmakingGC2ClientReserve {
  serverid: 8812345678901234567          // server_id 的稳定哈希，P0 确定具体算法
  reservationid: 8812345678901234567     // 由 reservation_token 派生的 uint64
  map: "de_dust2"
  server_address: "203.0.113.10:27015"
  reservation {
    account_ids: [12345678, 12345679, 13000001, 13000002, 13000005,
                  13000003, 13000004, 13000006, 13000007, 13000008]
    game_type: 8
    match_id: 8812345678901
    server_version: 1575
    encryption_key: 0
    party_ids: [1, 1, 2, 2, 3, 4, 4, 5, 5, 6]
    rankings {
      account_id: 12345678  rank_id: 12  wins: 87  rank_type_id: 6
    }
    rankings {
      account_id: 12345679  rank_id: 11  wins: 64  rank_type_id: 6
    }
    // ... 其余 8 人
  }
}
```

三个易错点，都在规范里单列了：

1. **`account_ids` 按队伍序**（`MM-AGENT-091`）。乱序会让玩家进错边，而且 UI 上很难察觉。
2. **`party_ids` 必须能让客户端把 party 成员连在一起**。同一 party 用同一个 id。
3. **`draft` 若填必须是对象**，填数组会被 protobufjs 静默丢弃（`MM-AGENT-090`）。

Agent 发完 9107 立即进入 `Handoff`，并发 9104 `matchmaking = 4`。

---

## 阶段 7：进服（t = 22300 ～ 48100）

客户端弹出接受窗口（或 `accept = auto` 时直接连），引擎 `connect 203.0.113.10:27015`。

`S1` 收到连接事件，做两道校验（`MM-ROSTER-040`）：

| 闸门 | 检查 | 本场景 |
| --- | --- | --- |
| 引擎层 | reservation cookie | `sv_lan 1`，cookie = 0，宽松放行 |
| GC 层 | account id ∈ roster | 通过 |

10 人陆续连入。`S1` 每 5 s 上报增量（`MM-ROSTER-021`）：

```json
{ "type": "server.roster_joined",
  "payload": {
    "match_id": "m_01H8Y...",
    "reservation_token": "rt_01H8Y...",
    "joined": [12345678, 12345679, 13000001, 13000002, 13000005,
               13000003, 13000004, 13000006, 13000007],
    "joined_at_ms": 0,
    "unverified": []
  } }
```

t = 48100 最后一人连入，`joined` 补齐 10 人。`A` 比对 roster 完全匹配，投递 `match.live`：

```json
{ "seq": 71, "type": "match.live", "payload": { "match_id": "m_01H8Y...", "joined": 10 } }
```

条目状态置 `live`（`MM-COMMIT-030`）。Agent 收到后从 `Handoff` 转 `Live`。

> 若 `join_deadline_ms`（本例 45 s）内没满员：`A` 投递 `match.abort(join_timeout)` 给 Agent，并给 `S1` 发 `server.release(reason="join_timeout")`（`MM-COMMIT-031`）。`S1` 把组置 `idle`。即使 `server.release` 丢失，`S1` 的租约 TTL 也会在 60 s 内兜底把它带回 `idle`（`MM-LEASE-041`）——所以"对称义务"不再是单点。

---

## 阶段 8：对局与结果（t = 2180000）

比赛结束（16:13）。`S1` 在 30 s 内上报（`MM-RESULT-001`）：

```json
{ "type": "server.result",
  "payload": {
    "match_id": "m_01H8Y...",
    "reservation_token": "rt_01H8Y...",
    "server_id": "sha256:7a1b...",
    "finished_at_ms": 0,
    "duration_ms": 2130000,
    "score": { "team0": 16, "team1": 13 },
    "map": "de_dust2",
    "players": [
      { "account_id": 12345678, "team": 0, "kills": 21, "deaths": 17, "assists": 4,
        "disconnected_at_ms": null, "abandoned": false },
      { "account_id": 13000007, "team": 1, "kills": 14, "deaths": 19, "assists": 7,
        "disconnected_at_ms": null, "abandoned": false }
    ],
    "aborted": false,
    "degraded": false,
    "sig": "base64url(...)"
  } }
```

`A` 校验（`MM-RESULT-014`）：

1. `sig` 有效。
2. `server_id` 是当前持有该 match 租约的那个。
3. `players` 覆盖 roster 全部 10 人。

通过后写入历史、更新 Glicko-2、把 match 置 `ended`（终止态，`MM-COMMIT-006`）。

`S1` 把 `default` 组置 `idle`，可以接下一局。

`A` 向 6 个 party 投递 `match.ended(reason="completed")`（`MM-COMMIT-036`）：

```json
{ "seq": 97, "type": "match.ended",
  "payload": { "match_id": "m_01H8Y...", "reason": "completed" } }
```

各 Agent 从 `Live` 回 `Idle`，释放 `m_commit`，玩家可以立刻再排下一局（`MM-MSG-070`）。`A` 侧 6 个条目回 `queued`。

---

## 阶段 9：如果中途出问题

同一场景的三条失败路径，说明规范如何收尾。

### 9.1 第 6 个 party 拒绝（t = 21600）

`A` 已收到 5 个 accept，第 6 个回 `proposal.reject(user_declined)`。

- `A` **废弃整个 roster**，不补人（`MM-PROP-050`）。
- 向已 accept 的 5 个 party 投递 `match.abort(roster_broken)`（`MM-PROP-051`）。
- 立即释放 `S1` 租约（`MM-PROP-052`）。
- 5 个 party 回 `queued`，**等待时间保留**（`MM-PROP-053`）。

关键：**没有 commit 被发出过**。玩家根本没看到接受窗口。

### 9.2 `S1` 在 commit 之后失联

t = 22000，`S1` 心跳连续丢失 3 次（30 s）。`A` 标记 `dead`、释放租约（`MM-CRD-024`），投递 `match.abort(server_lost)`。

已在 `Handoff` 的 Agent 收到 abort 后回 `Queued`（`MM-AGENT-015`），冷却 30 s 再入队（`MM-AGENT-106`），避免反复撞同一台坏服务器。

> `S1` 视角的对称义务：它本地**不**因为 Coordinator 认为它死了就清空状态（`MM-SRV-032`）。如果玩家已经连进去在打，这局照打；`S1` 自己在超时后收尾。这是"权威在服务器"的直接体现。

**这条路径只在 match 尚未 `live` 时成立**。若全员已连入并对局进行中（`live`），Coordinator 失去心跳 MUST **忽略**而不是 abort（`MM-SM-051` 的作用域是"未进入 `live`"，`ADR-017`）——它保留 `live` 直到 `expires_in_ms` 耗尽或 `server.result` 补报到达。否则会出现最坏的组合：玩家收到 abort 却仍在游戏里打，而 Coordinator 已把结果通道关掉（`MM-SM-052` 会忽略迟到的 result），整局评级凭空消失。

| match 状态 | 心跳超时的正确反应 |
| --- | --- |
| `packed` / `leased` / `proposed` / `committing` / `committed` | `aborted(server_lost)`，释放资源 |
| `live` | **忽略**，等 `server.result` 或 `expires_in_ms`（`MM-COMMIT-034`） |

### 9.3 两个源同时组出同一批人

`B` 在 t = 21000 也独立组出了这 10 人（说明有不少玩家在 `all` 模式下双排）。

- `A` 与 `B` 都要向 `S1` 要 `default` 组。`S1` 只 ACK 先到的那个（`MM-LEASE-020`）。
- 后到的 `B` 收到 `nack(already_reserved)`，**放弃该 match 且不重试**（`MM-CRD-022`）。
- 因为 `MM-PROP-001`，`B` 从未给任何 Agent 发过 proposal。
- 玩家的 `m_commit` 也只认了一个（`MM-AGENT-010`）。

三方同时成立才安全：服务器的单租约挡住容量竞争，协调器的 no-lease-no-proposal 挡住无效报价，Agent 的单写者挡住双提交。**缺任何一环都会出现"玩家看到两个接受窗口"**。

---

## 字段来源速查

实现时最常卡住的"这个值从哪来"：

| 字段 | 来源 |
| --- | --- |
| `account_ids` | 9101 的 `account_ids`，或 lobby 成员，或自己 |
| `game_type` | 9101 的 `game_type`（组合值，低 4 位 game） |
| `party_key` | `lobby:<lobby_id>`；无 lobby 时 `solo:<account_id>` |
| `match_id` | 协调器生成；对客户端是 `uint64` |
| `reservation_token` | 协调器生成；映射到 9107 的 `reservationid` |
| `server_id` | 服务器公钥 SHA-256；9107 的 `serverid` 用其稳定哈希 |
| `server_version` | 客户端 build 号（本场景 1575），P0 确认客户端是否校验 |
| `encryption_key` | v1 全零；v2 按 match 随机 |
| `rankings[].rank_id` | 源的评级（段位桶），不是原始 rating |
| `rankings[].rank_type_id` | 竞技用 6；其他模式按 `cstrike15_gcconstants.h` |
| `party_ids` | 同一 party 同一数字，从 1 递增 |
| `map` | 固定图模式给具体图名；选图模式给 `lobby_mapveto` |
| `draft` | 选图模式填**对象**；固定图模式省略或 `null` |

---

## 自检清单

按本文跑通一局后，逐项确认：

- [ ] 9101 解析出的 party 与 `queue.upsert.members` 一致
- [ ] `queue.state` 心跳不超过 5 s 间隔（MM-QUEUE-031）
- [ ] 无租约时从未发 proposal（MM-PROP-001）
- [ ] `roster` 是队伍序（MM-PROP-012 / MM-AGENT-091）
- [ ] 全 accept 之后才发第一个 commit（MM-COMMIT-001）
- [ ] 重复 commit 返回同一 token（MM-COMMIT-012）
- [ ] 9107 的 `draft` 是对象或省略（MM-AGENT-090）
- [ ] `roster_joined` 是实际连接者（MM-MSG-056）
- [ ] `join_timeout` 后发 `server.release`，服务器回 `idle`（MM-COMMIT-031 / MM-LEASE-040）
- [ ] 结果签名有效且来源是租约持有者（MM-RESULT-010 / 014）
- [ ] 对局结束后发 `match.ended`，Agent 回 `Idle`（MM-MSG-070 / MM-COMMIT-036）
- [ ] `live` 阶段心跳丢失不 abort（MM-SM-051 / ADR-017）
- [ ] 双源争同一服务器时退让不重试（MM-CRD-022）
