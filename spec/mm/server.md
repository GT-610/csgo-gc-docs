# MM/1 服务器侧语义

- 状态：Draft
- 适用：Server 实现者（`srcds` 内的 `csgo_gc`）
- 上层文档：[`README.md`](README.md)、[`wire.md`](wire.md)、[`security.md`](security.md)

本文规定 Server 的**可观察行为**。这是协议的最终闸门：无论上游出了什么错，一台没有预留的服务器不能让任何人进服。

---

## 1. 角色与立场

Server 在本协议里不是"被调度"的从属方。它是**独立的仲裁者**：

- 它自己决定接受还是拒绝租约（`MM-LEASE-020`）。
- 它自己决定谁能连进来（§6）。
- 它自己决定一局是否结束、结果是什么（§7）。
- 它可以同时向多个 Coordinator 登记，且不需要告诉任何一个 Coordinator "我还有别的主人"（`MM-CRD-004`）。

这个立场的直接后果：**Coordinator 不可信也不重要**。就算所有 Coordinator 都出错，服务器仍然只会按自己的状态拒绝不该发生的连接。

---

## 1.1 服务器如何接收命令

几乎所有协议文档默认"服务器是服务端"，但在这个设计里**反过来了**：服务器是主动连接方，它向 Coordinator 注册、发心跳、上报结果——全都是它发出的。那么 `server.reserve` 这种**由 Coordinator 发给服务器**的消息怎么到达？

**MM-SRV-002**：Server 会话 MUST 同时维持两条链路：

| 链路 | 方向 | 内容 |
| --- | --- | --- |
| **命令** | 服务器 → Coordinator | `server.register` / `server.heartbeat` / `server.reserve_ack` / `server.roster_joined` / `server.result` |
| **事件** | Coordinator → 服务器 | `server.reserve` |

**MM-SRV-003**：事件 MUST 通过**与 Agent 相同的长轮询**投递：`GET {base}/mm/1/events?cursor=...&timeout_ms=...`，同一个 `token`、同一套 `seq` 语义、同一套幂等规则（`MM-WIRE-026/027/028`）。

**MM-SRV-004**：Server 会话 MUST 在空闲时保持长轮询常开。若长轮询断开超过 30 s，服务器 MUST 认为"我已收不到新租约请求"，并在心跳里上报 `state = unreachable`，但 MUST NOT 因此丢弃已有的 roster 或中止进行中的对局（`MM-SRV-032`）。

**MM-SRV-005**：Coordinator MUST NOT 依赖"服务器会来查询"来下发预留。租约请求 MUST 主动投递为事件；若该事件投递失败（长轮询断开超过 30 s），Coordinator MUST 认为该服务器不可租用并从索引移除。

**为什么这一节必须写**：`MM-SEC-083` / `MM-SRV-050` 说了"不需要入站端口"，很多人会顺理成章地以为"服务器是纯命令式的、靠请求-应答拿指令"。实际上没有任何请求能让服务器知道"该给谁预留"——只能由 Coordinator 推。而推的唯一通道是长轮询。这一点不写清楚，实现者会卡在"服务器怎么接收 reserve"上，或者更糟：做成轮询 `GET /slot_status`，然后每 5 秒才拿到一次租约请求，把整个开局延迟放大十倍。

**为什么不用入站端口**：社区服务器大量在 NAT 后，要求开放入站端口的部署门槛会让一半运营者放弃。长轮询是单向出站的，和玩家侧完全同构，也让"服务器注册到多个 Coordinator"变成 N 条出站连接即可。

**MM-SRV-006**：Server 会话的 `role` MUST 为 `server`；它 MUST NOT 调用 `queue.*`，也 MUST NOT 收到 `proposal` / `match.*`（`MM-WIRE-062` 的对称面）。

---

## 2. 注册

### 2.1 前置

服务器首次启动生成密钥对，私钥存 `csgo_gc/server_key.pem`（权限 0600）。

**MM-SRV-001**：私钥 MUST 持久化，MUST NOT 每次启动重新生成。`server_id` 变了，所有 Coordinator 的注册都要重做。

### 2.2 流程

```http
POST /mm/1/rpc
Content-Type: application/json; charset=utf-8

{ "v": 1, "id": "...", "type": "session.open",
  "payload": {
    "role": "server",
    "client": { "name": "csgo_gc", "version": "1.4.0" },
    "caps": ["mm.cap.strict_identity"],
    "auth": { "kind": "server_key", "server_id": "sha256:...", "nonce_sig": "base64url(...)" }
  } }
```

`nonce_sig` 是对服务端下发 `nonce` 的签名。`nonce` 从何而来见 §2.3。

应答里除常规字段外带 `registration`：

```json
{ "ok": true,
  "result": {
    "session_id": "s_...", "token": "...", "expires_in_ms": 300000,
    "registration": { "accepted": true, "coordinator_id": "sha256:9f2c..." }
  } }
```

然后发 `server.register`：

```json
{ "type": "server.register",
  "payload": {
    "server_id": "sha256:7a1b...",
    "address": "203.0.113.10:27015",
    "region": "cn-east",
    "hostname": "Community A #1",
    "capacity": 10,
    "slot_groups": ["default"],
    "game_types": [8, 10],
    "map_pool": ["de_dust2", "de_mirage", "de_inferno"],
    "max_ping_ms": 120,
    "features": ["10Players"],
    "strict_identity": false,
    "sv_lan": true,
    "tags": ["competitive"]
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-SRV-010** | `server_id` MUST 由服务器公钥派生（`MM-SEC-022`） |
| **MM-SRV-011** | `address` MUST 是客户端可达的 `ip:port`。禁止域名（`MM-PROP-015`） |
| **MM-SRV-012** | `capacity` MUST 等于当前 `slot_groups` 的可用人数总和 |
| **MM-SRV-013** | `strict_identity` MUST 如实反映服务器实际行为，MUST NOT 宣传强于实际的能力 |
| **MM-SRV-014** | `sv_lan` MUST 如实上报 |
| **MM-SRV-015** | 注册 MUST 幂等：同一 `server_id` 重复注册是更新，不是新增 |
| **MM-SRV-016** | 重复注册时 MUST NOT 清除其他 Coordinator 上的注册；各 Coordinator 独立保存 |

**MM-SRV-013 的地位**：`strict_identity` 会被透传给玩家（`MM-SEC-056`）。谎报它是唯一会让玩家基于错误信息做决定的行为，因此单独列为 MUST。

### 2.3 认证方式

服务端在下发 `nonce` 时（未鉴权端点）：

```
GET /mm/1/session/challenge?server_id=sha256:7a1b...
→ { "nonce": "base64url(32 bytes)", "expires_in_ms": 60000 }
```

**MM-SRV-017**：`nonce` MUST 一次性有效，有效期不超过 60 s。
**MM-SRV-018**：签名内容 MUST 是 `sha256(server_id || nonce || coordinator_id)` 的二进制，禁止拼接字符串后签名（可产生歧义）。

### 2.4 多 Coordinator 登记

**MM-SRV-020**：服务器 SHOULD 支持同时向多个 Coordinator 注册，每个用独立的会话与独立 token。
**MM-SRV-021**：任一 Coordinator 的连接失败 MUST NOT 影响其他 Coordinator 的登记。
**MM-SRV-022**：租约仲裁在服务器本地统一进行，与"来自哪个 Coordinator"无关（§4）。

---

## 3. 心跳

```json
{ "type": "server.heartbeat",
  "payload": {
    "state": "idle",
    "players": 0,
    "current_match_id": null,
    "slot_groups": [ { "id": "default", "state": "idle", "capacity": 10 } ],
    "map": "de_dust2"
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-SRV-030** | 心跳间隔 MUST 为 10 s。Coordinator 连续丢失 3 次（30 s）即标记 `dead` |
| **MM-SRV-031** | 心跳 MUST 携带每个 `slot_group` 的状态：`idle` / `reserved` / `live` / `draining` |
| **MM-SRV-032** | 服务器从 Coordinator 视角离线 MUST NOT 改变其本地状态。它仍然持有租约，仍然接受已预留的玩家 |
| **MM-SRV-033** | 重连后 MUST 立即补发一次完整心跳，让 Coordinator 重新同步 |
| **MM-SRV-034** | 心跳超时导致 Coordinator 释放租约后，服务器 MUST 自行在同一时限内把该 `slot_group` 置回 `idle` |

**MM-SRV-032 是这节的核心**：Coordinator 掉线不等于比赛结束。服务器不能因为"没人管我了"就把局取消——玩家还在里面打。这是把权威放在服务器而不是协调器的直接体现。

**MM-SRV-034 对偶**：但如果服务器自己也没收到任何后续，它必须自己收尾，否则名额永远被占。两个方向的超时是对称的。

---

## 4. 租约仲裁

这是全规范第三个关键点。

### 4.1 状态

每个 `slot_group` 是一个小状态机：

```
idle ──reserve(ack)──▶ reserved ──roster_joined(all)──▶ live
  ▲                        │                              │
  └────release/expire──────┘                              │
  └────────────────── match_end ──────────────────────────┘
```

| 状态 | 含义 | 是否接受新租约 |
| --- | --- | --- |
| `idle` | 空闲 | 是 |
| `reserved` | 已承诺给某个 match，玩家正在连入 | 否 |
| `live` | 比赛进行中 | 否 |
| `draining` | 换图、重启、维护中 | 否 |

### 4.2 预留请求

```json
{ "seq": 44, "type": "server.reserve",
  "payload": {
    "match_id": "m_01H...",
    "reservation_token": "rt_01H...",
    "coordinator_id": "sha256:9f2c...",
    "slot_group": "default",
    "roster": [12345678, 12345679, 12345680],
    "game_type": 8,
    "map": "de_dust2",
    "encryption_key": "0000000000000000",
    "expires_in_ms": 60000,
    "join_deadline_ms": 45000
  } }
```

应答：

```json
{ "type": "server.reserve_ack",
  "payload": {
    "match_id": "m_01H...",
    "accepted": true,
    "slot_group": "default",
    "lease_expires_in_ms": 5000,
    "reason": null
  } }
```

拒绝时 `accepted: false` + `reason`：

| `reason` | 含义 |
| --- | --- |
| `already_reserved` | 该 `slot_group` 已被占用（**含另一个 Coordinator**） |
| `map_not_in_pool` | 地图不在池里 |
| `game_type_unsupported` | 不支持该模式 |
| `capacity_mismatch` | roster 人数与名额不符 |
| `draining` | 正在换图/维护 |
| `roster_too_large` | 超过本地接受上限（防御性） |
| `stale` | `expires_in_ms` 已过或非法 |

| 编号 | 要求 |
| --- | --- |
| **MM-LEASE-020** | `slot_group` 非 `idle` 时 MUST 返回 `nack(already_reserved)`，MUST NOT 接受 |
| **MM-LEASE-021** | 接受后 MUST 立即把状态置 `reserved`，并持久化 `(match_id, reservation_token, coordinator_id)` |
| **MM-LEASE-022** | 同一 `id` 的重放（幂等重试）MUST 返回同一 ACK，MUST NOT 重置 TTL |
| **MM-LEASE-023** | 不同 Coordinator 的请求 MUST 用**完全相同**的仲裁规则，不得给任何一方优先权 |
| **MM-LEASE-024** | 生效中的租约 TTL MUST 覆盖 Coordinator 为同一 match 下发给玩家的 `join_deadline_ms` |
| **MM-LEASE-025** | 服务器 MUST 在 `lease_expires_in_ms` 里如实告知自己能覆盖多久（建议租约 = deadline + 15000 ms 余量）；Coordinator 若发现它小于 `join_deadline_ms`，MUST 缩短 deadline 或续约，MUST NOT 下发给玩家一个租约覆盖不到的时限 |

**MM-LEASE-024/025 修正了一个真实的矛盾**：v0.1 草稿写"ACK 后延长到 60 s"，而当时草稿里的 `join_deadline_ms` 建议值是 90 s。这意味着玩家被允许在 90 s 内连入，但第 60 秒租约到期、名额可能已被别人拿走——结果是"迟到的玩家进了别人的局"。

正确关系是：**租约必须覆盖整个接受期**。两种自洽做法：把 `join_deadline_ms` 降到不超出租约 TTL（例如 45 s deadline / 60 s 租约），或让 Coordinator 在 `reserved` 期间续约使租约始终覆盖 deadline。规范不强制选哪种，只强制**两者不能矛盾**。

**MM-LEASE-023** 值得强调：如果服务器对"自己的家源"优先，那 `MM-CRD-004`（允许注册到多个）就变成了陷阱——玩家以为有多个源可选，实际上服务器永远只服务一个。规范必须堵住这个口子。

### 4.3 续约

**MM-LEASE-030**：Coordinator MAY 用**新的 `server.reserve`**（同 `match_id` + 同 token，但携带**新的 `expires_in_ms`** 且使用**新的命令 `id`**）来续约；服务器 MUST 重置 TTL 且 MUST NOT 重新仲裁。

**两种"再发一次"必须区分**：`MM-LEASE-022` 说的是**同一条命令的重放**（同 `id`，内容不变）——那是幂等重试，缓存应答，TTL 不动；`MM-LEASE-030` 说的是**显式续约**（新 `id`、新 `expires_in_ms`）——那是一次新命令，重置 TTL。把两者混为一谈，就会出现"续约把自己拒了"或"重试悄悄延长了别人的名额"。

这条的用途：玩家分批连入时，Coordinator 需要在 `reserved` 期间保持租约有效。没有续约，长尾玩家会被超时踢掉。

### 4.4 释放

| 编号 | 要求 |
| --- | --- |
| **MM-LEASE-040** | 收到持有该租约的 Coordinator 发来的 `server.release` MUST 立即释放该 `slot_group` |
| **MM-LEASE-041** | 租约过期（无续约）MUST 释放，`reason = "lease_expired"` |
| **MM-LEASE-042** | 释放 MUST 是幂等的：释放一个已 `idle` 的组返回成功 |
| **MM-LEASE-043** | 释放后 MUST 断开该 match 的名单校验（新的 `reserved` 可以覆盖） |
| **MM-LEASE-044** | 释放 MUST NOT 踢掉已经连入的玩家（若已进入 `live`，释放只能是 `match_end`） |

**为什么必须是 `server.release` 而不是 `match.abort`**：`MM-SRV-006` 明令服务器 MUST NOT 收到 `proposal` / `match.*`，而 `match.abort` 是 S→C 的 Agent 事件。把取消塞进它，等于让服务器收一条被同一份规范禁止的消息。`server.release` 是**唯一合法**的取消通道；没有它，join_timeout / roster_broken 之后服务器只能等租约自然过期。

**MM-LEASE-044** 的意义：`reserved` → `idle` 是"这个名额可以给别人了"，不是"把里面的人赶走"。这两件事必须分开，否则一次 Coordinator 抖动就会清空服务器。

`server.release.reason` 枚举（`release_reasons`）：

| `reason` | 含义 | 典型触发 |
| --- | --- | --- |
| `roster_broken` | roster 内有人拒绝或超时 | `MM-PROP-050/051` |
| `cancelled` | 收齐 accept 后、发 commit 前放弃 | `MM-COMMIT-020` |
| `join_timeout` | `join_deadline_ms` 到期未满员 | `MM-COMMIT-031` |
| `lease_expired` | Coordinator 自己判定租约已失效 | `MM-LEASE-041` |
| `match_expired` | 整局上限耗尽 | `MM-COMMIT-034` |
| `admin` | 运维干预 | — |

**为什么这个枚举是闭合的**：服务器要按 `reason` 决定是否记异常、是否降权该 Coordinator。未知值 MUST 被当作 `cancelled` 处理（`INV-9`、`MM-MSG-045` 的同一条降级规则），这样新增原因可以走次版本而不打破旧服务器。

### 4.5 时钟

**MM-LEASE-050**：租约 TTL 由**服务器自己的时钟**判定，不依赖 Coordinator 的续约消息到达时间。
**MM-LEASE-051**：服务器 MUST 在租约到期前 1 s 记录一条警告日志，便于排查"为什么名额被抢了"。

---

## 5. 名单与进服

### 5.1 下发

服务器在 ACK 后即持有 roster。它需要让引擎知道"这些人可以进"。

**MM-ROSTER-001**：roster MUST 在 ACK 时即刻生效，MUST NOT 等到玩家开始连入才建立。

**MM-ROSTER-002**：`reserved` 状态下，非 roster 的连接 MUST 被拒绝（严格模式）或允许但记录（宽松模式）。具体行为由 `strict_identity` 决定，且 MUST 与注册声明一致。

### 5.2 玩家连入

客户端连入 srcds 时经过引擎的 reservation 检查。有两个事实决定这条路能否走通：

1. `sv_lan 1` 时服务器不登录 Steam，reservation cookie 保持 0，引擎走宽松分支放行。
2. `sv_lan 0` 时会拿到非零 cookie，与 GC 期望值不符即踢。

**MM-ROSTER-010**：实现 MUST 在 `sv_lan 1` 下能接受 roster 内的连接（v1 的默认路径）。
**MM-ROSTER-011**：实现 MAY 支持 `sv_lan 0`（`Strict-Identity` 档案）；此时 MUST 解决 cookie 一致性问题，MUST NOT 在未解决时宣称支持。

### 5.3 上报

```json
{ "type": "server.roster_joined",
  "payload": {
    "match_id": "m_01H...",
    "reservation_token": "rt_01H...",
    "joined": [12345678, 12345679],
    "joined_at_ms": 0,
    "unverified": []
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-ROSTER-020** | `joined` MUST 是**实际连接**的 account id，MUST NOT 回显请求里的 roster（`MM-SEC-050`） |
| **MM-ROSTER-021** | 全部到齐时 MUST 立即上报；部分到齐时 SHOULD 每 5 s 上报一次增量 |
| **MM-ROSTER-022** | `unverified` MUST 列出宽松模式下放行的非 roster 连接 |
| **MM-ROSTER-023** | 上报 MUST 幂等：同一 `match_id` 重复上报以最后一次为准 |

### 5.4 未满员

| 编号 | 要求 |
| --- | --- |
| **MM-ROSTER-030** | `join_deadline_ms` 到期仍未满员时，服务器 MUST 自行把该 `slot_group` 置 `idle` 并上报 `server.result(aborted=true, abort_reason="join_timeout")` 或等待租约 TTL 到期自愈；它 MUST NOT 永久停在 `reserved` |
| **MM-ROSTER-031** | mm/1 内未满员 MUST 整局取消（竞技）。补位或带 bot 开局属于 `mm.cap.backfill`，**在本版本 reserved、MUST NOT 声明、MUST NOT 启用**（`MM-CAP-002`、`Q-09`） |
| **MM-ROSTER-032** | 取消后 MUST 把 `slot_group` 置 `idle` 并踢出已连入的玩家（给出明确原因） |

**MM-ROSTER-031 为什么默认取消**：竞技模式带 bot 会污染评级（bot 补位的一方胜率结构不同）。v1 不做补位，把复杂度留给 P4。

---

## 6. 名单校验

### 6.1 两道闸门

| 闸门 | 检查什么 | 何时 |
| --- | --- | --- |
| **引擎层** | reservation cookie（`sv_lan 1` 时为 0，天然放行） | 连接建立时 |
| **GC 层** | account id 在 roster 内 + token 匹配 | `ServerGC` 收到连接事件时 |

**MM-ROSTER-040**：GC 层校验 MUST 独立于引擎层。即使引擎放行，GC 层不符也 MUST 拒绝（严格模式）。
**MM-ROSTER-041**：拒绝时 MUST 给出可见原因（控制台消息或 kick 理由），MUST NOT 静默丢弃。

### 6.2 token 校验

**MM-ROSTER-042**：若客户端 `connect` 包携带 reservation token，服务器 MUST 与当前预留比对，不符即拒绝。

**MM-ROSTER-043**：若客户端不携带 token（P0 待验证），服务器 MUST 退回用 `match_id` + roster 成员关系校验，并 MUST 在日志中标注"弱校验"。

这条留了一个明确的验证缺口，写在这里而不是假装已经解决。

### 6.3 顶替的边界

**MM-ROSTER-044**：`sv_lan 1` 下的身份来自客户端自报，服务器 MUST 认知到这一点，MUST NOT 在用户文档里宣称"已防顶替"。

**MM-ROSTER-045**：服务器 SHOULD 记录每个连接的 `(account_id, steamid64, ip, connect_time)`，供事后审计。

---

## 7. 结果上报

### 7.1 触发

| 条件 | 说明 |
| --- | --- |
| `mp_maxrounds` 达成 | 正常结束 |
| `mp_timelimit` 达成 | 平局或时间到 |
| 一方投降 | `gg` / 投降命令 |
| 服务器主动终止 | 维护、崩溃前 |

**MM-RESULT-001**：正常结束 MUST 在 30 s 内上报。崩溃恢复后 MUST 补报（若结果仍可得）。

### 7.2 内容

```json
{ "type": "server.result",
  "payload": {
    "match_id": "m_01H...",
    "reservation_token": "rt_01H...",
    "server_id": "sha256:7a1b...",
    "finished_at_ms": 0,
    "duration_ms": 2130000,
    "score": { "team0": 16, "team1": 13 },
    "map": "de_dust2",
    "players": [
      { "account_id": 12345678, "team": 0, "kills": 21, "deaths": 17, "assists": 4,
        "disconnected_at_ms": null, "abandoned": false }
    ],
    "aborted": false,
    "abort_reason": null,
    "sig": "base64url(...)"
  } }
```

| 编号 | 要求 |
| --- | --- |
| **MM-RESULT-010** | `sig` MUST 是服务器私钥对 payload（去掉 `sig`）的签名 |
| **MM-RESULT-011** | `players` MUST 包含 roster 全部成员；未连入者 `kills=0` 且必须有 `abandoned` 标记 |
| **MM-RESULT-012** | `abandoned` MUST 由服务器判定（断线超过阈值即视为放弃），MUST NOT 由客户端声明 |
| **MM-RESULT-013** | 上报 MUST 幂等：同一 `match_id` 重复上报以最后一次为准，但 MUST NOT 让已结算的结果被覆盖为不同比分 |
| **MM-RESULT-014** | Coordinator MUST 拒绝无签名、签名不符、或 `server_id` 不是当前租约持有者的上报（`MM-SEC-076`）——这是 INV-8 的唯一执行点 |

**MM-RESULT-013 的后半句**是防篡改：服务器重发同一结果是补齐，不是改判。要改判只能走人工流程，不进协议。

### 7.3 弃赛

| 编号 | 要求 |
| --- | --- |
| **MM-RESULT-020** | 断线超过 `abandon_threshold_ms`（建议 120000）MUST 标记 `abandoned` |
| **MM-RESULT-021** | 一局中只要有人 abandon，结果 MUST 标注该局为 `degraded`，供评级降权 |
| **MM-RESULT-022** | 整队 abandon（全部断线）时 MUST 上报 `aborted: true`，`abort_reason = "team_abandon"` |

---

## 8. 与现有 `csgo_gc` 的接入点

| 位置 | 改动 |
| --- | --- |
| `ServerGC` 消息分发 | 新增 `server.reserve` / `server.reserve_ack` / `server.release` / `server.roster_joined` / `server.result` 的源侧客户端调用 |
| `gc_server.cpp` | 维持 `slot_group` 状态机；持有 roster；挂钩玩家连接事件 |
| `steam_hook.cpp` | 从 `ISteamGameServer` 读连接者 account id 与 SteamID64；不得改动现有 P2P 通道 |
| `config.cpp/.h` | 解析 `matchmaking` 子键（多级子键需要小幅扩展 `KeyValue`） |
| `networking_*` | **不动**。这是 GC ↔ 游戏的 P2P 通道，与 Coordinator 通道独立 |
| `panorama.cpp` | **不动** |

---

## 9. 部署约束

| 编号 | 要求 |
| --- | --- |
| **MM-SRV-050** | 服务器 MUST NOT 要求入站端口。所有 Coordinator 连接都是出站（`MM-SEC-083`） |
| **MM-SRV-051** | 启动参数 MUST 显式指定 `+game_type` 与 `+game_mode`；未指定时地图组关联不上，大厅逻辑不激活 |
| **MM-SRV-052** | 固定图模式用 `+map de_xxx`；选图模式用 `+map lobby_mapveto` 并填 `draft` |
| **MM-SRV-053** | `mp_warmuptime` 等模式变量 SHOULD 用 `gamemode_competitive_server.cfg` 覆盖（该文件在模式 cfg 之后 exec） |

**MM-SRV-051 的实测依据**：不显式指定时，服务器能起、能连人，但 `lobby_mapveto` 与队伍分配不工作。这是最难排查的一类配置错误，因为现象是"看起来正常但就是不开局"。

---

## 10. 合规检查表

- [ ] 私钥持久化，`server_id` 稳定（MM-SRV-001）
- [ ] `strict_identity` / `sv_lan` 如实上报（MM-SRV-013/014）
- [ ] `slot_group` 非 `idle` 时拒绝新租约（MM-LEASE-020）
- [ ] 不同 Coordinator 用同一仲裁规则（MM-LEASE-023）
- [ ] 重复预留返回同一 ACK 且不重置 TTL（MM-LEASE-022）
- [ ] 租约过期自动释放，且不踢已进服玩家（MM-LEASE-041/044）
- [ ] 收到持有租约的 Coordinator 的 `server.release` 立即回 `idle`（MM-LEASE-040 / MM-MSG-071）
- [ ] 未收到 `server.release` 时靠自身 TTL 自愈，不永久停在 `reserved`（MM-SRV-034 / MM-MSG-073）
- [ ] `roster_joined` 上报实际连接者（MM-ROSTER-020）
- [ ] GC 层校验独立于引擎层（MM-ROSTER-040）
- [ ] 结果带签名，Coordinator 校验来源（MM-RESULT-010/014）
- [ ] 重复结果不覆盖为不同比分（MM-RESULT-013）
- [ ] `+game_type` / `+game_mode` 显式指定（MM-SRV-051）
- [ ] 无入站端口要求（MM-SRV-050）
