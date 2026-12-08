# MM/1 消息字段定义

- 状态：Draft
- 适用：全部角色
- 上层文档：[`wire.md`](wire.md)

`wire.md` 定义信封，各角色文档定义**语义**。本文把每条消息的 `payload` 字段**逐项钉死**：类型、必填性、取值范围、约束。

这是第三方能照着实现的最小充分集。缺了它，读者只能从示例 JSON 里猜——而示例永远不完整。

---

## 1. 通用规则

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-001** | 字段名 MUST 是 `snake_case`，与 `registry.json` 一致 |
| **MM-MSG-002** | 未在本文列出的字段 MUST 被忽略（`MM-VER-001`） |
| **MM-MSG-003** | 标为 `required` 的字段缺失时 MUST 返回 `mm.bad_payload`，`detail.field` 指出路径 |
| **MM-MSG-004** | 标为 `optional` 的字段缺失与为 `null` MUST 等价（`MM-WIRE-124`） |
| **MM-MSG-005** | 类型不符时 MUST 返回 `mm.bad_payload`，MUST NOT 尝试强制转换（`"5"` 不是 `5`） |
| **MM-MSG-006** | 嵌套对象的未知子字段同样 MUST 被忽略，不得整体拒绝 |
| **MM-MSG-007** | 本文的 `since` 全为 `1.0`；未来新增字段 MUST 标 `optional` 并注明版本 |
| **MM-MSG-008** | 所有 `_ms` 字段是相对毫秒整数（`MM-WIRE-110`） |

### 1.0 玩家标识：用 account id，不用 steamid

这是最容易写错、也最影响能否实现的一点，单独说明。

CS:GO 的匹配协议全程使用 **account id**（`uint32`），不是 SteamID64：

| 消息 | 字段 | proto 类型 |
| --- | --- | --- |
| 9101 `MatchmakingStart` | `account_ids` | `repeated uint32` |
| 9106 `ServerReservationResponse.reservation` | `account_ids` | `repeated uint32` |
| 9107 `GC2ClientReserve.reservation` | `account_ids` | `repeated uint32` |
| `PlayerRankingInfo` | `account_id` | `uint32` |

派生关系是确定的：`account_id = steamid & 0xFFFFFFFF`（`gc_client.h` 里的 `AccountId()` 就是这个）。

> **MM-MSG-009**：MM/1 协议中一切"玩家标识"字段 MUST 是 account id（`int`，`uint32` 范围），MUST NOT 使用 SteamID64。
>
> **理由**：Coordinator 与 Agent 之间可以用 SteamID64，但一旦进入 9101/9106/9107 就必须转成 account id。如果协议层用 SteamID64，每个实现都要在边界上做一次转换，转换点越多越容易漏。统一用 account id 让"协议字段"与"客户端字段"一一对应，没有中间层。
>
> **代价**：account id 只有 32 位，不携带 universe/instance，理论上可被跨 universe 碰撞。CS:GO 只有 public universe，实践中不构成问题。需要完整身份时（例如封禁列表跨源共享）协议另行携带 SteamID64，那是**可选字段**，不参与匹配。

### 1.1 类型表示

| 记号 | JSON 类型 | 说明 |
| --- | --- | --- |
| `int` | number | 32 位有符号范围内 |
| `int64s` | string | 64 位整数，十进制字符串（`MM-WIRE-121`） |
| `bool` | boolean | 禁止 `0`/`1`（`MM-WIRE-123`） |
| `str` | string | UTF-8 |
| `enum` | string | 取值受限，输出用字符串（`MM-WIRE-122`） |
| `obj` | object | 有子字段表 |
| `arr<T>` | array | 元素类型为 T |

### 1.2 通用对象

**`server_ref`**

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `server_id` | `str` | required | `sha256:` + 64 hex（`MM-SEC-022`） |
| `address` | `str` | required | `ip:port`，禁止域名（`MM-PROP-015`） |
| `region` | `str` | optional | 与队列桶一致的区域标识 |
| `strict_identity` | `bool` | optional | 默认 `false`（`MM-SEC-056`） |
| `features` | `arr<str>` | optional | `GameServerFeatures_t` 名称 |

**`party_ref`**

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `party_key` | `str` | required | 1–128 字节，见 `MM-QUEUE-002` |
| `size` | `int` | required | ≥ 1，≤ `max_party` |
| `team` | `int` | optional | `0` 或 `1`；proposal 之后必填 |

**`roster_member`**

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `account_id` | `int` | required | Steam account id（`steamid & 0xFFFFFFFF`） |
| `party_key` | `str` | required | 必须与 `parties[]` 中某项对应 |
| `team` | `int` | required | `0` 或 `1` |

---

## 2. 会话消息

### 2.1 `session.open`（命令）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `role` | `enum` | required | `agent` \| `server` |
| `client` | `obj` | required | `{name: str, version: str}`（`name` ≤ 64 字节，`version` ≤ 32 字节） |
| `caps` | `arr<str>` | optional | 已注册的 capability 名；未知项被忽略 |
| `auth` | `obj` | required | 见 §2.2；`server_key` 形态含 `server_id` |
| `identity` | `obj` | `role=agent` 必填 | 见 §2.3 |
| `agent_nonce` | `str` | `role=agent` 必填 | base64url，22–88 字符（16–64 字节）；每次开会话重新生成（`MM-SEC-027/028`） |
| `resume` | `obj` | optional | 见 §2.4 |

**MM-MSG-017**：`role=agent` 而缺 `agent_nonce` 时 MUST 返回 `mm.bad_payload`。没有它，应答里的 `session_sig` 就无从计算，Agent 无法确认对端持有私钥（`MM-SEC-027`）。

#### 2.2 `auth`

| `kind` | 附加字段 | 说明 |
| --- | --- | --- |
| `none` | — | 公开源 |
| `invite` | `token: str` | 邀请 token（`MM-SEC-043`） |
| `server_key` | `server_id: str`, `nonce_sig: str` | 服务器密钥认证（`MM-SRV-017`） |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-010** | `auth.kind` MUST 是三者之一；未知值返回 `mm.bad_payload` |
| **MM-MSG-011** | `kind=server_key` 但 `role=agent` 时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-012** | `nonce_sig` MUST 是 base64url 编码的签名，长度 ≤ 512 字节 |

#### 2.3 `identity`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `account_id` | `int` | required | Steam account id |
| `steamid64` | `str` | optional | 17 位十进制字符串；仅审计/封禁用，MUST NOT 用于匹配（`MM-SEC-040`） |
| `claimed` | `bool` | required | MUST 为 `true`（`MM-SEC-001`） |
| `region` | `str` | optional | 声明值 |
| `prime` | `bool` | optional | 声明值 |
| `rank` | `obj` | optional | `{mode: int, value: int, rd: int}`（`value` 为分值，`rd` 为不确定度） |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-013** | `claimed` 缺失或为 `false` 时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-014** | `rank.rd` 缺失时按初始不确定度处理，MUST NOT 当作 0 |

#### 2.4 `resume`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `token` | `str` | required | 上次返回的 `resume_token` |
| `cursor` | `str` | optional | 上次处理到的游标 |

**MM-MSG-015**：`resume` 存在时 `role` MUST 与首次开启的会话一致，否则返回 `mm.forbidden`。

### 2.5 `session.open` 应答（`result`）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `session_id` | `str` | required | 不透明 |
| `token` | `str` | required | Bearer 凭证 |
| `expires_in_ms` | `int` | required | ≥ 180000（`MM-WIRE-064`） |
| `cursor` | `str` | required | 事件流起点 |
| `resume_token` | `str` | required | 一次性（`MM-SEC-035`） |
| `server` | `obj` | required | `{coordinator_id: str, name: str, key_seq: int, session_sig: str}`；`session_sig` 在 `role=agent` 时必填（`MM-SEC-027`） |
| `caps` | `arr<str>` | required | 交集 |
| `limits` | `obj` | required | `{max_party: int, max_body_bytes: int, event_timeout_ms: int}` |
| `resumed` | `bool` | optional | 默认 `false`；续接成功时 `true` |

### 2.6 `session.close` / `session.ping` / `session.alive`

| 消息 | 字段 | 类型 | 必填 |
| --- | --- | --- | --- |
| `session.close` | `reason` | `enum` | optional（`user_cancel` \| `done` \| `error`） |
| `session.ping` | — | — | —（`payload: {}`） |
| `session.alive`（事件） | `expires_in_ms` | `int` | required |

**MM-MSG-016**：`session.ping` 的 `payload` MUST 是 `{}`，MUST NOT 为 `null`（`MM-WIRE-021`）。

---

## 3. 队列消息

### 3.1 `queue.upsert`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `party_key` | `str` | required | 1–128 字节 |
| `members` | `arr<int>` | required | 长度 = `size`，元素唯一 |
| `size` | `int` | required | 1..`max_party` |
| `game_type` | `int` | required | 组合值 |
| `map_group` | `int` | optional | 缺省时从 `game_type` 高位解析 |
| `region` | `str` | required | 1–64 字节 |
| `max_ping_ms` | `int` | optional | 1..1000，默认取源策略 |
| `ping_map` | `obj` | optional | `{region: int}`，值为 RTT 毫秒 |
| `prime` | `bool` | optional | 声明值 |
| `rank` | `obj` | optional | `{mode: int, value: int, rd: int}` |
| `constraints` | `obj` | optional | `{party_symmetry: enum}` |
| `stagger_until_ms` | `int` | optional | ≥ 0；次级源错峰（`MM-AGENT-023`） |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-020** | `members` 有重复元素时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-021** | `members` 与 `size` 不一致时 MUST 返回 `mm.bad_payload`（`MM-QUEUE-004`） |
| **MM-MSG-022** | `ping_map` 的值为负或 > 2000 时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-023** | `constraints.party_symmetry` MUST 是 `preferred` \| `required` \| `ignore`，默认 `preferred` |
| **MM-MSG-024** | 同一 `queue.upsert` 中 `members` 与已存在的同 `party_key` 条目不同时 MUST 返回 `mm.state_conflict`（`MM-QUEUE-012`） |

应答 `result`：

| 字段 | 类型 | 必填 |
| --- | --- | --- |
| `entry_id` | `str` | required |
| `state` | `enum` | required（`queued`） |
| `expires_in_ms` | `int` | required |

### 3.2 `queue.leave`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `party_key` | `str` | required | — |
| `reason` | `enum` | required | `user_cancel` \| `timeout` \| `session_closed` \| `match_found` \| `source_switch` |

**MM-MSG-025**：`reason` 不在枚举内时接收方 MUST 按 `unknownFallback`（`user_cancel`）处理，MUST NOT 拒收整条消息（`MM-VER-009`）。

### 3.3 `queue.state`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `entry_id` | `str` | required | — |
| `party_key` | `str` | required | — |
| `state` | `enum` | required | `queued` \| `matched` \| `committed` \| `live` \| `failed` \| `cancelled` |
| `position` | `int` | optional | ≥ 0；估计值 |
| `eta_ms` | `int` | optional | ≥ 0；估计值 |
| `pool` | `obj` | optional | `{queued_parties: int, queued_players: int, servers_available: int}` |
| `identity_level` | `int` | required | 0..4 |
| `reason` | `str` | `failed`/`cancelled` 必填 | `no_server` \| `pool_abandoned` \| `too_large_party` \| `policy` \| `stalled` |
| `changed_at_ms` | `int` | optional | 相对毫秒，仅供展示 |

**MM-MSG-026**：进入 `failed` 或 `cancelled` 时 `reason` MUST 存在（`MM-QUEUE-034`）。
**MM-MSG-027**：`pool` 中任一计数小于 5 时 MUST 省略该字段，不得输出精确小样本（`MM-SEC-111`）。

---

## 4. 报价消息

### 4.1 `proposal`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `proposal_id` | `str` | required | 1–64 字节 |
| `match_id` | `str` | required | 1–64 字节 |
| `expires_in_ms` | `int` | required | 500..10000（`MM-PROP-010`） |
| `game_type` | `int` | required | 组合值 |
| `map` | `str` | required | 具体地图名，或 `lobby_mapveto` |
| `map_pool` | `arr<str>` | `map=lobby_mapveto` 必填 | 长度 2..16 |
| `server` | `server_ref` | required | 见 §1.2 |
| `roster` | `arr<roster_member>` | required | 长度 = 桶要求；顺序为队伍序 |
| `parties` | `arr<party_ref>` | required | 覆盖 roster 全部 `party_key` |
| `rank_spread` | `int` | optional | 两队均值差，仅供展示 |
| `est_wait_ms` | `int` | optional | 该 party 已等待时长 |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-030** | `roster` 中每个 `party_key` MUST 在 `parties` 中出现，且 `size` 与出现次数一致 |
| **MM-MSG-031** | `roster` MUST 按 `team` 分组：所有 `team=0` 在前，`team=1` 在后（`MM-PROP-012`） |
| **MM-MSG-032** | `map=lobby_mapveto` 但缺 `map_pool` 时 MUST 视为 `malformed` |
| **MM-MSG-033** | `server` 的 `address` 不符合 `ip:port` 时接收方 MUST 视为 `malformed`（`MM-AGENT-043`） |
| **MM-MSG-034** | `roster` 长度与 `game_type` 要求不符时接收方 MUST 视为 `malformed`（`MM-AGENT-042`） |

### 4.2 `proposal.accept`

| 字段 | 类型 | 必填 |
| --- | --- | --- |
| `proposal_id` | `str` | required |
| `match_id` | `str` | required |

**MM-MSG-035**：`proposal_id` 与 `match_id` 不匹配时必须返回 `mm.not_found`，不得部分接受。

### 4.3 `proposal.reject`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `proposal_id` | `str` | required | — |
| `reason` | `enum` | required | 见 `coordinator.md` §4.3 |
| `detail` | `str` | optional | 人类可读，≤ 256 字节，不得被程序解析 |

**MM-MSG-036**：`reason` 不在枚举内时接收方 MUST **容忍**并降级为 `policy`（`MM-PROP-024`、`INV-9`）。这是**接收方降级**而非报文非法——MUST NOT 因此返回 `mm.bad_payload`。可执行形式：`validate.mjs` 的 `normalize("proposal.reject", payload)` 会把它改写为 `policy`。

---

## 5. 提交消息

### 5.1 `match.commit`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | 与 proposal 相同 |
| `proposal_id` | `str` | required | 与 accept 对应 |
| `reservation_token` | `str` | required | 1–256 字节，不透明 |
| `server` | `obj` | required | `{server_id: str, address: str}` |
| `map` | `str` | required | — |
| `game_type` | `int` | required | — |
| `roster` | `arr<roster_member>` | required | 队伍序，与 proposal 一致 |
| `parties` | `arr<party_ref>` | required | — |
| `ranks` | `arr<obj>` | optional | `{account_id, value, rd, wins}` |
| `encryption_key` | `str` | required | 16 hex 字符；v1 允许全零 |
| `draft` | `obj` | optional | 选图模式必填，**必须是对象**（`MM-AGENT-090`） |
| `join_deadline_ms` | `int` | required | 1000..300000，建议 45000；MUST ≤ 服务器租约剩余 TTL |
| `expires_in_ms` | `int` | required | 整个 match 的存活上限，MUST ≥ `join_deadline_ms` + 60000 |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-040** | `roster` 与 `parties` 的顺序 MUST 与对应 proposal 完全一致（`MM-COMMIT-014`） |
| **MM-MSG-041** | `draft` 出现且不是对象时，接收方 MUST 丢弃该字段并记录，MUST NOT 把它当数组，MUST NOT 因此拒绝整条 `match.commit`（降级继续，`INV-9`；可执行形式见 `validate.mjs` 的 `normalize`） |
| **MM-MSG-042** | `encryption_key` 长度不是 16 或含非 hex 字符时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-043** | `expires_in_ms < join_deadline_ms + 60000` 时 Agent MUST 视为 `malformed` |
| **MM-MSG-044** | 同一 `(match_id, party_key)` 的重复 commit MUST 携带完全相同的内容，否则 Agent MUST 拒绝第二次 |
| **MM-MSG-047** | `match.commit` 的 `expires_in_ms` 指**整个 match**（从收到 commit 到 `ended`/`aborted`）的上限，MUST NOT 被理解为"这条消息的有效期"。消息送达即生效，不存在"commit 过期可忽略"的语义 |

**MM-MSG-043 / 047 为什么重要**：两个字段管的是完全不同的超时路径——`join_deadline_ms` 管"玩家多久内必须连进来"（触发 `join_timeout`），`expires_in_ms` 管"这一局最多能算多久"（以 `match_expired` 原因 abort）。v0.1 只写了 `expires_in_ms >= join_deadline_ms`，等于允许 `expires_in_ms = join_deadline_ms`，那样玩家刚连进来 match 就到期了，`live` 状态永远进不去。

60 s 下界是留给对局本身的最短时长余量。低于它的值说明下发方把两个概念混在了一起。

**可选事件 `match.expiring`**：Coordinator 在 `expires_in_ms` 剩余 10% 时 SHOULD 投递此事件，让 Agent 提前告知玩家。未实现该事件（`mm.cap.match_ttl` 未声明）的实现直接忽略（`MM-VER-003`）。

### 5.2 `match.abort`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reason` | `enum` | required | `roster_broken` \| `cancelled` \| `join_timeout` \| `lease_expired` \| `server_lost` \| `team_abandon` \| `admin` \| `match_expired` |
| `detail` | `str` | optional | ≤ 256 字节 |

**MM-MSG-045**：未知 `reason` MUST 被**容忍**并降级为 `cancelled`（`MM-COMMIT-007`、`INV-9`），MUST NOT 因此拒绝整条消息。可执行形式：`validate.mjs` 的 `normalize("match.abort", payload)`。

### 5.3 `match.live`（事件）

| 字段 | 类型 | 必填 |
| --- | --- | --- |
| `match_id` | `str` | required |
| `joined` | `int` | required |

### 5.3.1 `match.expiring`（事件，`mm.cap.match_ttl`）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `expires_in_ms` | `int` | required | ≥ 0，剩余时长 |

**MM-MSG-062**：`match.expiring` MUST 只在 `live` 状态的 match 上发出，且同一 match 最多一次（`MM-COMMIT-033`）。
**MM-MSG-063**：未声明 `mm.cap.match_ttl` 的 Agent MUST 忽略此事件，MUST NOT 因此改变状态或断开（`MM-VER-003`、`MM-COMMIT-035`）。
**MM-MSG-064**：`match.expiring` MUST NOT 被当作终止信号。真正结束只由 `server.result` 或 `match.abort(match_expired)` 表达。

**为什么区分"提醒"与"终止"**：`match.expiring` 是给 UI 的礼貌通知（"这局快超时了"），可以不实现；`match_expired` 是强制收尾，必须实现。把两者混成一个消息，会导致"没实现提醒的客户端也收不到终止"。

### 5.3.2 `match.ended`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reason` | `enum` | required | `completed` \| `team_abandon` \| `admin` \| `match_expired` |
| `detail` | `str` | optional | ≤ 256 字节 |

**MM-MSG-070**：`match.ended` MUST 是 Agent 从 `Live` 回 `Idle` 的唯一正常事件；`match.abort` 只用于失败路径（`MM-SM-023`）。收到后 Agent MUST 释放 `m_commit` 并允许下一次 `9101`（`MM-AGENT-012`）。

**为什么必须单独有这个事件**：`Live` 态持有 `m_commit`（`MM-AGENT-015`），若没有终止事件，玩家打完一局后 `Agent` 永久停在 `Live`，下一次 `9101` 会被忽略（`MM-AGENT-012`），并且 `INV-4`（一切占用都有 TTL）在 Agent 侧落空。`queue.state` 不能承担这个职责——它在 `Live` 下是 `ignore`（`MM-SM-025`）。

### 5.4 `lease.release`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reason` | `enum` | required | `player_left` \| `join_failed` \| `timeout` \| `not_committed` |

**MM-MSG-046**：`reason` 未登记时接收方 MUST 按 `unknownFallback`（`player_left`）处理，MUST NOT 拒收整条消息（`MM-VER-009`）。

---

## 6. 服务器消息

### 6.1 `server.register`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `server_id` | `str` | required | 公钥派生 |
| `address` | `str` | required | `ip:port` |
| `region` | `str` | required | — |
| `hostname` | `str` | optional | ≤ 128 字节 |
| `capacity` | `int` | required | 1..64 |
| `slot_groups` | `arr<str>` | optional | 默认 `["default"]` |
| `game_types` | `arr<int>` | required | 非空 |
| `map_pool` | `arr<str>` | required | 非空，元素为地图名 |
| `max_ping_ms` | `int` | optional | 1..1000 |
| `features` | `arr<str>` | optional | — |
| `strict_identity` | `bool` | required | 如实上报（`MM-SRV-013`） |
| `sv_lan` | `bool` | required | 如实上报（`MM-SRV-014`） |
| `tags` | `arr<str>` | optional | ≤ 16 项 |

| 编号 | 要求 |
| --- | --- |
| **MM-MSG-050** | `strict_identity=true` 但 `sv_lan=true` 时 MUST 返回 `mm.bad_payload`（二者矛盾） |
| **MM-MSG-051** | `capacity` 小于 `map_pool` 对应模式的最小人数时 MUST 返回 `mm.bad_payload` |
| **MM-MSG-052** | 重复注册同 `server_id` MUST 视为更新，MUST NOT 清除其他 Coordinator 上的注册（`MM-SRV-016`） |

### 6.2 `server.heartbeat`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `state` | `enum` | required | `idle` \| `reserved` \| `live` \| `draining` |
| `players` | `int` | required | ≥ 0 |
| `current_match_id` | `str` | optional | 有 match 时必填 |
| `slot_groups` | `arr<obj>` | required | `{id: str, state: enum, capacity: int}` |
| `map` | `str` | optional | 当前地图 |

**MM-MSG-053**：`state=reserved` 或 `live` 但缺 `current_match_id` 时 Coordinator MUST 记录异常，但 MUST NOT 断开服务器。

### 6.3 `server.reserve`（事件）

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reservation_token` | `str` | required | — |
| `coordinator_id` | `str` | required | 便于审计 |
| `slot_group` | `str` | required | 默认 `default` |
| `roster` | `arr<int>` | required | 长度 = 容量要求 |
| `game_type` | `int` | required | — |
| `map` | `str` | required | — |
| `encryption_key` | `str` | required | 16 hex |
| `expires_in_ms` | `int` | required | 5000..120000，见下方说明 |
| `join_deadline_ms` | `int` | required | 1000..120000；MUST ≤ `expires_in_ms`，见下方说明 |

**MM-MSG-054**：`expires_in_ms` 超范围时服务器 MUST 返回 `nack(stale)`，不得裁剪后接受；`join_deadline_ms` 超范围或大于 `expires_in_ms` 时也 MUST 返回 `nack(stale)`。

#### `server.reserve` 的 TTL 为什么要到 120 s

初稿写的是 `1000..10000`，与 `MM-LEASE-024`（租约 TTL 必须 ≥ `join_deadline_ms`，默认 45000）直接冲突——按 `MM-MSG-054`，服务器必须对任何能覆盖进服窗口的请求回 `nack(stale)`，于是**永远建立不了租约**。这是规范内部的一个死锁，必须修掉。

正确的关系是三个不同的时限，各有用途：

| 时限 | 值 | 含义 |
| --- | --- | --- |
| `server.reserve` 的 `expires_in_ms` | 5000..120000 | Coordinator **申请**的租约时长。仲裁阶段至少 `proposal_ttl_ms + commit_timeout_ms`（默认 8000，建议 10000，`MM-CRD-021`），确认要开局时给 60000+ |
| 服务器的 `lease_expires_in_ms`（在 ACK 里） | 由服务器决定 | 服务器**实际批准**的时长，可能短于申请值 |
| `match.commit` 的 `join_deadline_ms` | 建议 45000 | 玩家必须在此时间内连入 |

**MM-MSG-060**：服务器 MAY 在 ACK 里返回**短于**申请的 `lease_expires_in_ms`，但 MUST NOT 返回长于申请的。
**MM-MSG-061**：Coordinator 收到 `lease_expires_in_ms < join_deadline_ms` 时 MUST 缩短 `join_deadline_ms` 或续约（`MM-LEASE-030`），MUST NOT 下发给玩家一个租约覆盖不到的时限（`MM-LEASE-025`）。

**为什么允许服务器拒绝申请值**：服务器知道自己的实际负载（换图倒计时、当前人数、即将重启）。让它可以只批 5 秒而不是 60 秒，比强迫它接受一个它保证不了的长度更诚实——后者只会导致 55 秒后玩家被踢。

**上界 120 s 的由来**：它必须大于 `join_deadline_ms` 的最大合理值（45000）加上对局启动开销。再高没有意义——租约本质上应该短，靠续约维持，而不是一次批很久。长时间租约会让"服务器崩溃后名额被锁死"的窗口变大。

### 6.4 `server.reserve_ack`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | 回显 |
| `accepted` | `bool` | required | — |
| `slot_group` | `str` | required | — |
| `lease_expires_in_ms` | `int` | `accepted=true` 必填 | 建议 5000 或 60000 |
| `reason` | `enum` | `accepted=false` 必填 | 见 `server.md` §4.2 |

**MM-MSG-055**：`accepted=true` 时 MUST NOT 出现 `reason`；反之必填。`reason: null` 视同缺失（`MM-WIRE-124`）。
**MM-MSG-066**：`accepted=true` 但缺 `lease_expires_in_ms` 时，报文 MUST 视为 malformed（`mm.bad_payload`），Coordinator MUST NOT 自行假定一个租约时长——假定值若长于服务器实际批准的，就会在玩家还在进场时把名额判为有效。

### 6.4.1 `server.release`（事件）

Coordinator 主动取消一个尚未开局的预留。这是 **Coordinator → Server** 唯一合法的取消通道——`MM-SRV-006` 明令服务器 MUST NOT 收到 `match.*`，所以取消不能用 `match.abort` 表达。

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reservation_token` | `str` | required | 与 `server.reserve` 同一 token |
| `coordinator_id` | `str` | required | `sha256:` + 64 hex |
| `slot_group` | `str` | required | — |
| `reason` | `enum` | required | 见 `server.md` §4.4 |

**MM-MSG-071**：`server.release` MUST 由持有该租约的 `coordinator_id` 发出；授权 MUST 基于 `session.open` 建立的会话身份判断。payload 中的 `coordinator_id` 仅供审计，若与会话身份不一致 MUST 拒绝整条请求；其他 Coordinator 的释放 MUST 被忽略（`INV-2`）。
**MM-MSG-072**：`server.release` MUST NOT 踢掉已进入 `live` 的玩家（`MM-LEASE-044`）；对 `live` 组它是幂等空操作。
**MM-MSG-073**：未收到 `server.release` 的服务器 MUST 依靠自身租约 TTL 自行回 `idle`（`MM-LEASE-041`、`MM-SRV-034`），MUST NOT 无限停留在 `reserved`。

### 6.5 `server.roster_joined`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reservation_token` | `str` | required | — |
| `joined` | `arr<int>` | required | **实际连接**的 account id（`MM-ROSTER-020`） |
| `joined_at_ms` | `int` | optional | — |
| `unverified` | `arr<int>` | optional | 宽松模式放行的非 roster 连接 |

**MM-MSG-056**：`joined` 中出现的 account id MUST 是服务器实际观测到的，MUST NOT 回显请求中的 roster。

### 6.6 `server.result`

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `match_id` | `str` | required | — |
| `reservation_token` | `str` | required | — |
| `server_id` | `str` | required | — |
| `finished_at_ms` | `int` | optional | — |
| `duration_ms` | `int` | required | ≥ 0 |
| `score` | `obj` | required | `{team0: int, team1: int}` |
| `map` | `str` | required | — |
| `players` | `arr<obj>` | required | 见下 |
| `aborted` | `bool` | required | — |
| `abort_reason` | `enum` | `aborted=true` 必填 | 见 `server.md` §7.3 |
| `degraded` | `bool` | optional | 本局有 abandon 或未验证连接时为 `true` |
| `unverified_joins` | `arr<int>` | optional | 宽松模式放行的 account id（`MM-SEC-052`） |
| `sig` | `str` | required | base64url 签名（`MM-RESULT-010`） |

`players[]`：

| 字段 | 类型 | 必填 |
| --- | --- | --- |
| `account_id` | `int` | required |
| `team` | `int` | required |
| `kills` / `deaths` / `assists` | `int` | required |
| `disconnected_at_ms` | `int` | optional |
| `abandoned` | `bool` | required |

**MM-MSG-057**：`players` MUST 覆盖 roster 全部成员；缺失成员按 0 统计且 `abandoned=true`（`MM-RESULT-011`）。
**MM-MSG-058**：`sig` MUST 覆盖除自身外的全部 `payload` 字段（`MM-RESULT-010`）。
**MM-MSG-059**：`aborted=true` 但缺 `abort_reason` 时，报文 MUST 视为 malformed（`mm.bad_payload`），Coordinator MUST NOT 自行编造原因（`INV-7`）。
**`server.result.abort_reason` 与 `match.ended.reason` 使用不同的枚举集合**：前者取 `registry.json` 的 `abort_reasons`，包括服务器在 `join_deadline_ms` 到期时上报的 `join_timeout`；后者取 `match_end_reasons`，表示已经结束的比赛，不把 `join_timeout` 当作正常结束原因。
**MM-MSG-065**：有人 abandon 或 `unverified_joins` 非空时 `degraded` MUST 为 `true`（`MM-SEC-052`、`MM-SEC-053`、`MM-RESULT-021`）。

---

## 7. 字段完备性检查表

接收方实现完成后逐项确认：

- [ ] 缺必填字段返回 `mm.bad_payload` 且 `detail.field` 准确（MM-MSG-003）
- [ ] 类型不符不尝试强转（MM-MSG-005）
- [ ] 嵌套对象未知子字段被忽略（MM-MSG-006）
- [ ] `roster` / `joined` 用 account id 整数，**不是** SteamID64 字符串（MM-MSG-009）
- [ ] `roster` 按队伍序（MM-MSG-031 / 040）
- [ ] `map=lobby_mapveto` 必须带 `map_pool`（MM-MSG-032）
- [ ] `draft` 非对象时**丢弃字段继续**，不拒绝整条 commit（MM-MSG-041）
- [ ] `strict_identity` 与 `sv_lan` 矛盾被拒（MM-MSG-050）
- [ ] 重复 reserve 返回同一 ACK 语义（MM-MSG-054 相关）
- [ ] `roster_joined` 是实际观测值（MM-MSG-056）
- [ ] 结果签名覆盖完整（MM-MSG-058）
- [ ] `aborted=true` 缺 `abort_reason` 视为 malformed，不自行编造（MM-MSG-059）
- [ ] 未知 `reason` 降级而非拒绝（MM-MSG-036 / 045）
- [ ] `accepted=true` 必带 `lease_expires_in_ms`，缺失视为 malformed（MM-MSG-066）
