# MM/1 传输绑定、信封与错误

- 状态：Draft
- 适用：全部角色
- 上层文档：[`README.md`](README.md)

---

## 1. 绑定抽象

协议分两层，**语义层不依赖传输细节**，但 v1 只规定一种绑定。这样别的绑定可以在不重构消息的前提下后补。

| 层 | 内容 |
| --- | --- |
| **语义层** | 消息类型、字段、状态机、幂等键、错误码。见各角色文档 |
| **绑定层**（v1：`https-json`) | HTTP 方法、路径、状态码映射、长轮询、TLS、压缩 |

语义层借用 RPC 模型：一条**命令**（client → server，需应答）或一条**事件**（server → client，经长轮询投递）。

> **MM-WIRE-001**：实现 MUST 按本文定义处理 `https-json` 绑定。其他绑定 MAY 存在，但不得改变语义层的消息定义、幂等键或错误码。

---

## 2. 端点

设源的基址为 `{base}`（配置里的一项，例如 `https://mm.a.example`）。

| 方法 | 路径 | 鉴权 | 用途 |
| --- | --- | --- | --- |
| `POST` | `{base}/mm/1/rpc` | 会话凭证 | **所有命令**。`type` 字段选择操作 |
| `GET` | `{base}/mm/1/events` | 会话凭证 | 长轮询拉取事件 |
| `GET` | `{base}/mm/1/index` | 无 | 公开索引：版本、能力、池统计、服务器列表 |
| `GET` | `{base}/mm/1/health` | 无 | 存活探针，不参与协议逻辑 |
| `GET` | `{base}/mm/1/matches/{match_id}` | 会话凭证 | 单局诊断视图（见 §2.1） |
| `GET` | `{base}/mm/versions` | 无 | 版本发现（**不带版本号**，见 §2.1） |
| `GET` | `{base}/mm/1/session/challenge` | 无 | 服务器取签名用 `nonce`（见 `server.md` §2.3） |

**MM-WIRE-002**：命令 MUST 全部走 `/mm/1/rpc`，禁止为单个消息新增路由。新增消息只新增 `type`，不新增路径。

理由：路径是运维与限流的稳定坐标，`type` 是协议演进的自然单位。把两者绑在一起，会让每加一个消息都要改反向代理与鉴权规则。

**MM-WIRE-003**：`/index` 与 `/health` MUST 无需鉴权即可访问，且 MUST NOT 泄露任何 party 成员、account id、token、对局 roster。

### 2.1 单局诊断：`/mm/1/matches/{match_id}`

**MM-WIRE-133**：每个实现 MUST 提供 `GET {base}/mm/1/matches/{match_id}`，返回该局的当前或最终状态、参与者、所在服务器与事件时间线。它回答"这局为什么没成"——没有它，一次失败的匹配在客户端只表现为超时，运维与玩家都无法归因。

**响应体形状在 `coordinator.md` §8 定义，本文件只规定传输层。** 两个文档各写一份、字段名还不一样，是比"没定义"更糟的状态：实现者会照其中一份写，然后与另一份的客户端对不上。

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-134** | 响应中的 `state` MUST 取自 `coordinator_match` 的同一套状态枚举，不得发明新状态名 |
| **MM-WIRE-135** | 鉴权 MUST 与 `/rpc` 一致。无权限的调用 MUST 返回 `mm.not_found`，**不得**返回 `mm.forbidden`——后者等于确认该 match 存在 |
| **MM-WIRE-136** | 已终止的 match MUST 至少保留到 `match_expires_ms` 之后；具体保留窗口由实现在 `/index` 声明 |
| **MM-WIRE-137** | 不存在的 `match_id` MUST 返回 `404` + `mm.not_found`，MUST NOT 返回空对象或 `200` |

**MM-WIRE-135 为什么必须是 `not_found`**：如果越权读和不存在返回不同错误，任何持有会话的人都能用这个端点枚举"哪些 match_id 存在过"，进而推断哪些玩家在排队、哪些服务器被占用。错误码在这里是信息来源。

### 2.1 版本发现：`/mm/versions`

**MM-WIRE-004**：每个实现 MUST 提供 `GET {base}/mm/versions`（**不带版本号**），返回该源支持的全部主版本：

```json
{ "v": 1, "supported": [1], "preferred": 1,
  "deprecated": [{ "v": 1, "sunset_ms": 31536000000 }] }
```

| 字段 | 说明 |
| --- | --- |
| `supported` | 该源当前可服务的全部主版本，升序 |
| `preferred` | 服务端推荐的版本；客户端若支持则优先用 |
| `deprecated` | 对象数组，元素形状为 `{ "v": 主版本整数, "sunset_ms": 正整数 }`；仍然可用但计划移除的版本，`sunset_ms` 为从本响应时刻起算的相对毫秒数。被标记弃用的版本在到期前 MUST 仍出现在 `supported` 中；`preferred` MUST 属于 `supported` 且 SHOULD 不在 `deprecated` 中 |

**MM-WIRE-005**：`/mm/versions` MUST 无需鉴权，MUST 在客户端连接任何版本端点**之前**可访问，MUST NOT 泄露池信息。
**MM-WIRE-006**：Agent MUST 在首次连接某源时、以及每 6 小时（可配）拉一次 `/mm/versions`，据此选择要建立会话的版本路径。
**MM-WIRE-007**：若 Agent 请求的 `/mm/<n>/rpc` 返回 `404` 或 `mm.unsupported_version`，Agent MUST 重新拉 `/mm/versions` 并按结果选择版本，MUST NOT 直接放弃该源。

**为什么需要这一条**：`MM-VER-004` 只说"高于自身主版本就拒绝"，但没解决**发现**问题。当源升级到 `/mm/2` 时，如果它保留 `/mm/1` 端点，老 Agent 正常；如果它移除 `/mm/1`（主版本变更的定义），老 Agent 会在 `/mm/1/rpc` 上撞 404，而它没有任何办法知道 `https://mm.example/mm/2/rpc` 存在——它只知道自己配置的基址。

没有 `/mm/versions`，主版本迁移只能靠**人工通知每个玩家改配置**，这在社区部署里不可行。有了它，升级是服务端单方动作，客户端自动跟随。

**MM-WIRE-008**：`deprecated` 中的版本 MUST 仍然完整可用直到 `sunset_ms`。禁止"标了弃用就降级服务"。
**MM-WIRE-009**：`sunset_ms` 到期后该版本 MAY 返回 `410` + `mm.unsupported_version`；此时 `/mm/versions` 的 `supported` MUST 已移除它。

**与 `MM-WIRE-002` 的关系**：不冲突。`/mm/1/rpc` 内部仍然只有 `type` 一种分派维度；`/mm/versions` 是**元信息端点**，不承载任何协议消息，它不是"为单个消息新增路由"。

---

## 3. 传输要求

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-010** | 生产环境 MUST 使用 TLS 1.2 及以上。`http://` 仅允许在 `loopback` 或显式配置的 `insecure_ok` 下用于开发 |
| **MM-WIRE-011** | 请求与响应 MUST 使用 `Content-Type: application/json; charset=utf-8` |
| **MM-WIRE-012** | 实现 MUST 支持 HTTP/1.1 与 `keep-alive`。SHOULD 支持 HTTP/2，但禁止假设对端支持 |
| **MM-WIRE-013** | 响应 MAY 使用 `Content-Encoding: gzip`。客户端 SHOULD 支持 gzip 解压；不支持时 MUST 通过 `Accept-Encoding: identity` 明确声明 |
| **MM-WIRE-014** | 请求体上限 64 KiB。超过时 MUST 返回 `413` + `mm.payload_too_large` |
| **MM-WIRE-015** | 长轮询响应头 SHOULD 带 `Cache-Control: no-store`；所有响应 MUST NOT 被共享缓存 |
| **MM-WIRE-016** | 客户端 MUST 设置 `User-Agent`，格式 `<impl>/<version> (mm/1)`；`<impl>` 是实现自报的短标识，`csgo_gc` 只是一个允许值；服务端 MAY 据此拒绝已知问题版本 |

**关于 HTTP/1.1 的选择**：客户端侧是 32 位 C++，链路里已有 mbedTLS。HTTP/1.1 + 长轮询的实现面积比 HTTP/2 或 WebSocket 小一个数量级，且在常见反向代理后行为可预测。3–5 个源并存时，5 条空闲 TCP 连接的成本可以忽略。

---

## 4. 信封

### 4.1 命令信封

```json
{
  "v": 1,
  "id": "018f3c9a-7b21-7c4e-9a15-3d6f0b2c8e11",
  "type": "queue.upsert",
  "payload": { }
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | int | 是 | 协议主版本。MUST 等于路径中的版本 |
| `id` | string | 是 | 命令 ID。见 §5 |
| `type` | string | 是 | 命令类型，点分小写，见 §6 |
| `payload` | object | 是 | 类型专属字段；无字段时传 `{}`，不得省略 |

**MM-WIRE-020**：`v` 与路径版本不一致时 MUST 返回 `mm.bad_envelope`，不得按任一方猜测执行。
**MM-WIRE-021**：`payload` 缺失或不是对象时 MUST 返回 `mm.bad_envelope`。禁止把 `null` 当作 `{}`。
**MM-WIRE-022**：信封与 payload 中出现未定义字段时 MUST 忽略。见 `MM-VER-001`。

### 4.2 应答信封

成功：

```json
{ "v": 1, "id": "018f...", "ok": true, "result": { } }
```

失败：

```json
{
  "v": 1,
  "id": "018f...",
  "ok": false,
  "error": {
    "code": "mm.state_conflict",
    "message": "proposal already accepted",
    "retryable": false,
    "detail": { "proposal_id": "p-7f3a" }
  }
}
```

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `v` | int | 是 | 与请求相同 |
| `id` | string | 是 | **回显**请求的 `id`。MUST 逐字相同 |
| `ok` | bool | 是 | 是否成功 |
| `result` | object | `ok=true` 时必填 | 结构由 `type` 决定；无内容时传 `{}` |
| `error` | object | `ok=false` 时必填 | 见 §7 |

**MM-WIRE-023**：应答 MUST 回显 `id`。客户端 MUST 丢弃 `id` 不匹配的应答，并视为未收到。
**MM-WIRE-024**：`ok=true` 时 MUST NOT 同时出现 `error`；反之亦然。

### 4.3 事件信封

```json
{
  "v": 1,
  "cursor": "c_0000000000004182",
  "events": [
    { "seq": 4181, "type": "proposal", "payload": { } }
  ]
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `cursor` | string | 不透明串。客户端下次请求原样带回 |
| `events` | array | 可为空数组。按 `seq` 升序 |
| `events[].seq` | int | 会话内单调递增，从 1 开始，无空洞 |
| `events[].type` | string | 事件类型 |
| `events[].payload` | object | 类型专属字段 |

**MM-WIRE-025**：`cursor` 对客户端 MUST 是不透明值。客户端不得解析、比较或构造它。
**MM-WIRE-026**：同一会话内 `seq` MUST 严格单调递增且无空洞。跨会话无关系。
**MM-WIRE-027**：事件投递语义是**至少一次**。客户端 MUST 按 `seq` 去重，并 MUST 丢弃 `seq` 小于等于已处理最大值的重复事件。服务端 MUST 在每次投递（含重连续传和重投递）时按当前剩余时间重算事件 payload 中的 `*_in_ms`；客户端 MUST 以本次投递的值为准，不得把重投递视为续期。
**MM-WIRE-028**：`seq` 有空洞说明客户端丢失了事件，此时 MUST 走完整重同步（§8.3），不得当作正常继续。

---

## 5. 幂等

### 5.1 命令 ID

**MM-WIRE-030**：`id` MUST 是全局唯一字符串，建议 UUIDv7 或 ULID（可排序、无需协调）。
**MM-WIRE-031**：重试同一逻辑操作 MUST 复用同一个 `id`。生成新 `id` 重试是协议违规行为，会导致重复副作用。

### 5.2 服务端规则

服务端按 `(session_id, id)` 缓存应答：

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-032** | 收到已处理过的 `id` 时，MUST 返回**缓存的原始应答**，不得重新执行 |
| **MM-WIRE-033** | 已缓存的 `id` 配上**不同**的 `type` 或 `payload` 时，MUST 返回 `mm.id_conflict`（409），且不执行 |
| **MM-WIRE-034** | 幂等缓存 MUST 至少保留 10 分钟（600000 ms），或直到会话结束，取更长者 |
| **MM-WIRE-035** | 缓存必须与副作用在同一事务边界内写入。先执行后缓存，会在崩溃窗口内造成重复执行 |

**为什么长度是 10 分钟**：客户端的重试预算（§9）最长约 3 分钟；10 分钟留出足够的重连与人工排查余量，同时不让内存无界增长。每条应答平均 < 1 KiB，单会话 200 条封顶。

**MM-WIRE-036**：服务端 MUST 对单会话的幂等缓存设上限（建议 512 条）；淘汰时 MUST 淘汰最旧的，且 MUST NOT 淘汰仍在重试窗口内的。

### 5.3 单飞

**MM-WIRE-037**：客户端在任一时刻 MUST 对同一会话最多只有一个未完成的命令。收到应答（或判定超时）后才可发下一条。

这条消除了同一会话内命令乱序到达带来的全部状态机歧义。代价是串行延迟：内网 RTT 下每次 < 5 ms，队列操作每秒几次，完全不构成瓶颈。事件方向不受此限制。

---

## 6. 命令与事件清单

完整定义见各角色文档；此处只给类型名，避免实现者漏看。

**方向约定**：本节的 `C` / `S` 固定按 HTTP 会话视角解释：`C` 是主动建立会话的一方（Agent 或 Server），`S` 是 Coordinator。因而在 Server 会话中，`S→C` 的 `server.reserve` / `server.release` 表示 Coordinator 通过事件长轮询发给游戏服务器；`C→S` 的 `server.reserve_ack` / `server.result` 表示游戏服务器发给 Coordinator。`schema.json` 的 `client_to_server` / `server_to_client` 使用同一约定。

| `type` | 方向 | 定义于 |
| --- | --- | --- |
| `session.open` | C→S | §8 |
| `session.close` | C→S | §8 |
| `session.ping` | C→S | §8 |
| `session.alive` | S→C（事件） | §3（会话保活，`MM-WIRE-064`） |
| `queue.upsert` | C→S | `coordinator.md` §3 |
| `queue.leave` | C→S | `coordinator.md` §3 |
| `queue.state` | S→C（事件） | `coordinator.md` §3 |
| `proposal` | S→C（事件） | `coordinator.md` §4 |
| `proposal.accept` | C→S | `coordinator.md` §4 |
| `proposal.reject` | C→S | `coordinator.md` §4 |
| `match.commit` | S→C（事件） | `coordinator.md` §5 |
| `match.abort` | S→C（事件） | `coordinator.md` §5 |
| `match.live` | S→C（事件） | `coordinator.md` §5 |
| `match.ended` | S→C（事件） | `messages.md` §5.3.2 |
| `match.expiring` | S→C（事件） | `messages.md` §5.1（`mm.cap.match_ttl`） |
| `lease.release` | C→S | `coordinator.md` §5 |
| `server.register` | C→S | `server.md` §2 |
| `server.heartbeat` | C→S | `server.md` §3 |
| `server.reserve` | S→C（事件） | `server.md` §4 |
| `server.reserve_ack` | C→S | `server.md` §4 |
| `server.release` | S→C（事件） | `messages.md` §6.4.1 |
| `server.roster_joined` | C→S | `server.md` §5 |
| `server.result` | C→S | `server.md` §7 |

**MM-WIRE-040**：命令用点分成对（`noun.verb`），事件用点分成对或三节（`match.live`）。实现不得依赖命名规则做分派，必须查 `registry.json`。

---

## 7. 错误

### 7.1 两段式错误模型

错误分两类，**必须区分**，因为客户端对它们的处理完全不同：

| 类别 | HTTP 状态 | 含义 | 客户端动作 |
| --- | --- | --- | --- |
| **传输层** | 非 2xx | 请求**未被执行**（429/413/401/5xx） | 按 `retryable` 重试或退出 |
| **语义层** | 200 + `ok:false` | 请求**已被理解并拒绝** | 按 `code` 改变状态，不盲目重试 |

**MM-WIRE-050**：语义层错误 MUST 返回 `200` + `ok:false`。传输层错误 MUST 使用非 2xx 状态码，且响应体 SHOULD 仍为合法错误信封。

**MM-WIRE-051**：客户端 MUST NOT 把非 2xx 响应当作"执行成功"。**MM-WIRE-052**：客户端 MUST NOT 对语义层错误自动重试；只有 `error.retryable = true` 时才可重试。

之所以坚持"语义错误也是 200"：如果状态冲突也返回 409，C++ 客户端就要在两条解析路径上分别处理，且现有 HTTP 库普遍会把 4xx 当异常抛出。统一成"能解析就是协议层、不能解析就是传输层"，客户端只有一条主路径。

### 7.2 错误码

稳定码。**一旦发布不得改变含义，不得复用**。新增走次版本。

| `code` | HTTP | `retryable` | 含义 |
| --- | --- | --- | --- |
| `mm.bad_envelope` | 200 | false | 信封结构不合法（缺 `v`/`id`/`type`/`payload`，版本不一致） |
| `mm.bad_payload` | 200 | false | 字段类型或取值不合法。`detail.field` 指出位置 |
| `mm.unsupported` | 200 | false | 未知 `type` |
| `mm.unsupported_version` | 200 | false | `v` 高于服务端支持 |
| `mm.unauthenticated` | 401 | false | 缺少或无效会话凭证 |
| `mm.forbidden` | 403 | false | 凭证有效但无权限（例如该源不接受此池） |
| `mm.not_found` | 200 | false | 引用的对象不存在（`entry_id`、`proposal_id`） |
| `mm.id_conflict` | 409 | false | 同一 `id` 配了不同内容 |
| `mm.state_conflict` | 200 | false | 当前状态不允许该命令。`detail.state` 给出实际状态 |
| `mm.stale` | 200 | false | 对象已过期（proposal、lease、entry） |
| `mm.commit_pending` | 200 | false | 该 party 正在别的 match 的提交过程中 |
| `mm.already_committed` | 200 | false | 该 party 已在一个有效 match 内 |
| `mm.over_capacity` | 200 | false | 服务器容量或池上限已满 |
| `mm.policy` | 200 | false | 被策略拒绝（段位、地区、prime、封禁） |
| `mm.rate_limited` | 429 | true | 触发限流。`detail.retry_after_ms` |
| `mm.busy` | 503 | true | 暂时不可用。`detail.retry_after_ms` |
| `mm.maintenance` | 503 | true | 计划内维护 |
| `mm.payload_too_large` | 413 | false | 超过 64 KiB |
| `mm.cursor_expired` | 410 | false | 游标过旧，需完整重同步（§8.3） |
| `mm.session_expired` | 401 | false | 会话已过期，需重新 `session.open` |
| `mm.internal` | 500 | true | 服务端内部错误。执行状态未知，客户端应凭同 `id` 重试 |

**MM-WIRE-053**：`mm.internal` 时服务端 MUST NOT 保证副作用已发生或未发生。客户端凭同一 `id` 重试，由幂等缓存兜底。
**MM-WIRE-054**：`error.message` 是给人看的，MUST NOT 被程序解析。程序只依赖 `code` 与 `detail`。
**MM-WIRE-055**：`detail` 是可选对象，字段按 `code` 定义。未知 `detail` 字段 MUST 被忽略。
**MM-WIRE-056**：收到**未在本章登记**的 `code` 时，客户端 MUST 只依赖两件事：HTTP 类别（2xx 表示服务端已理解并拒绝，5xx 表示服务端故障）与 `error.retryable`。语义层未知 `code` MUST 按"该命令终局失败、会话仍然有效"处理（等价 `mm.policy`），MUST NOT 当成解析错误、MUST NOT 重建会话、MUST NOT 静默重试。

**MM-WIRE-056 的理由**：错误码表会随版本增长（新增 `code` 属次版本）。如果没有这条规则，第三方 Agent 遇到一个新 `code` 只有两个坏选择——当成协议错误直接放弃该源，或者无视 `ok:false` 继续跑——前者让升级变成硬中断，后者让真实失败被吞掉。按 HTTP 类别 + `retryable` 降级，是唯一既不误判又不僵化的处理方式。

---

## 8. 会话

### 8.1 建立

```http
POST /mm/1/rpc
Content-Type: application/json; charset=utf-8

{
  "v": 1,
  "id": "018f...",
  "type": "session.open",
  "payload": {
    "role": "agent",
    "client": { "name": "csgo_gc", "version": "1.4.0" },
    "caps": ["mm.cap.multi_source", "mm.cap.draft"],
    "auth": { "kind": "none" },
    "identity": { "account_id": 12345678, "steamid64": "76561198000000000", "claimed": true }
  }
}
```

应答：

```json
{
  "v": 1,
  "id": "018f...",
  "ok": true,
  "result": {
    "session_id": "s_9f2c...",
    "token": "eyJ...",
    "expires_in_ms": 300000,
    "cursor": "c_0000000000000000",
    "server": { "coordinator_id": "sha256:...", "name": "Community A" },
    "caps": ["mm.cap.multi_source"],
    "limits": { "max_party": 10, "max_body_bytes": 65536, "event_timeout_ms": 30000 },
    "resume_token": "r_4a1b..."
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `role` | `agent` 或 `server`。决定该会话能调用哪些命令 |
| `caps` | 客户端声明的能力；服务端返回**交集** |
| `auth` | `none` / `invite`（`token`）/ `server_key`（签名挑战） |
| `identity.account_id` | **声明值**。见 `security.md` §5 |
| `token` | Bearer 凭证，放 `Authorization: Bearer <token>` |
| `cursor` | 该会话事件流的起点。新会话为 0 |
| `resume_token` | 用于断线续接同一会话（§8.4） |

**MM-WIRE-060**：`caps` 必须在 `session.open` 时确定，会话期内不可变。需要新能力必须重开会话。
**MM-WIRE-061**：服务端返回的 `caps` MUST 是客户端声明集合与自身支持集合的交集。
**MM-WIRE-062**：`role` 决定权限。`agent` 会话 MUST NOT 调用 `server.*`；`server` 会话 MUST NOT 调用 `queue.*`。违反返回 `mm.forbidden`。

### 8.2 保活与过期

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-063** | 会话 MUST 有 `expires_in_ms`。每次成功请求（含长轮询返回）MUST 续期到完整的 `expires_in_ms` |
| **MM-WIRE-064** | 建议 `expires_in_ms` = 300000（5 分钟）。不得小于 3× 长轮询超时 |
| **MM-WIRE-065** | 会话过期后所有命令返回 `mm.session_expired`。MUST NOT 静默重建会话 |
| **MM-WIRE-066** | Agent SHOULD 在空闲超过 `expires_in_ms / 2` 时发 `session.ping` |
| **MM-WIRE-067** | 服务端 MUST NOT 因会话过期而立即销毁已成立的 match。match 的生命周期见 `coordinator.md` §5 |

**MM-WIRE-067 的理由**：玩家进服后可能断网十分钟。会话断了不等于比赛没打。销毁 match 会让结果丢失、评级错乱。

### 8.3 重连与重同步

1. 用 `resume_token` 调 `session.open`，`payload.resume = { "token": "...", "cursor": "..." }`。
2. 服务端若仍有该会话：返回**同一** `session_id` 与新 `token`，事件从客户端给的 `cursor` 之后继续投递。
3. 服务端若已丢失会话（重启、超时淘汰）：返回全新会话，`result.resumed = false`、`cursor` 为当前尾。客户端 MUST 走完整重同步。
4. 客户端给了 `cursor` 但超出保留窗口：返回 `410` + `mm.cursor_expired`。

**MM-WIRE-068**：`resume_token` MUST 与 `session_id` 绑定，不可跨会话使用。
**MM-WIRE-069**：完整重同步 = 重新 `queue.upsert`（带原 `party_key`）+ 查询在途 match。客户端 MUST 能区分"我还在排队"与"我已被组进某局"。
**MM-WIRE-070**：事件保留窗口 MUST 至少 10 分钟（600000 ms）或 4096 条，取先到者。超出即允许 `mm.cursor_expired`。

**完整重同步为什么必须存在**：至少一次投递 + 游标窗口意味着"永远能续上"是不可能的。规范必须给出明确的降级路径，否则实现会在某个角度上卡死——这是长期协议最容易腐烂的地方。

### 8.4 关闭

`session.close` 是**礼貌**而非必需。服务端收到后：

- `agent` 会话：等同 `queue.leave` + 释放该会话持有的全部 proposal（`coordinator.md` §4.4）；**不**影响已提交的 match。
- `server` 会话：等同注销，释放其全部 lease。

**MM-WIRE-071**：`session.close` 的应答 MUST 在任何清理完成前返回，清理异步进行。客户端不得依赖"关闭后立刻生效"。

---

## 9. 重试与退避

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-080** | 只有 `retryable = true` 的错误、网络错误、超时才可重试 |
| **MM-WIRE-081** | 重试 MUST 复用同一 `id`（§5.1） |
| **MM-WIRE-082** | 退避 MUST 为指数加抖动：`min(base * 2^n, 30s) * rand(0.5, 1.5)`，`base` = 250 ms |
| **MM-WIRE-083** | 单条命令的重试预算 SHOULD 为 3 分钟；超出即视为失败并向用户可见地报告 |
| **MM-WIRE-084** | 收到 `detail.retry_after_ms` 时 MUST 至少等待该时长，可加抖动 |
| **MM-WIRE-085** | 连接级故障（TCP 重置、TLS 失败）MUST 触发会话重连流程，不得在原连接上重试 |

**MM-WIRE-086**：长轮询正常返回空 `events` 不构成错误，**不得**计入退避。

### 9.1 超时预算

| 操作 | 客户端超时 | 说明 |
| --- | --- | --- |
| 普通命令 | 10 s | 服务端应在此前应答；超时后按可重试处理 |
| `session.open` | 15 s | 含 TLS 握手 |
| 长轮询 | `timeout_ms + 10 s` | 服务端最长挂 `timeout_ms` |
| 连接建立 | 10 s | 超过即换下一个源 |

---

## 10. 长轮询

```
GET /mm/1/events?cursor=c_0000000000004182&timeout_ms=25000
Authorization: Bearer <token>
```

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-090** | `timeout_ms` MAY 省略，默认 25000，上限 30000。超过上限时服务端 MUST 截断到 30000 而不是报错 |
| **MM-WIRE-091** | 有事件时 MUST 立即返回，不得等满 `timeout_ms` |
| **MM-WIRE-092** | 无事件且超时到达时 MUST 返回 `200` + 空 `events` + **未变**的 `cursor` |
| **MM-WIRE-093** | 有事件待投递但数量超过单批上限（建议 128 条）时，MUST 返回已取部分并置 `more: true`；客户端 MUST 立即用新 `cursor` 再拉，不得等待 |
| **MM-WIRE-094** | 一个会话 MUST 同时只有一个活跃长轮询。并发长轮询时服务端 SHOULD 取消旧的那个 |
| **MM-WIRE-095** | 服务端 MUST 在会话过期前至少投递一次心跳事件 `session.alive`（建议每 60 s），让客户端能区分"网络断"与"没事件" |

**MM-WIRE-095 的理由**：空轮询返回与连接挂死在高延迟链路上难以区分。带内心跳把"链路活着"变成可观测事实，而不是靠 TCP keepalive 的分钟级超时去猜。

### 10.1 事件批处理

**MM-WIRE-096**：服务端 MAY 把多条事件合并到一次响应。但同一 `match_id` 相关的事件 MUST 保持相对顺序（`proposal` 在 `match.commit` 之前）。
**MM-WIRE-097**：`proposal` 事件 MUST 单独成批投递（不与同 `match_id` 的其他事件合并），因为它带 TTL，延迟投递会直接缩短可用窗口。

---

## 11. 限流

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-100** | 服务端 MUST 按会话限流，建议令牌桶：普通命令 20/s 突发 40 |
| **MM-WIRE-101** | 长轮询、`session.ping` MUST NOT 计入普通命令配额 |
| **MM-WIRE-102** | 超限 MUST 返回 `429` + `mm.rate_limited` + `detail.retry_after_ms` |
| **MM-WIRE-103** | 服务端 SHOULD 在成功响应里带 `X-RateLimit-Remaining`（调试用，客户端不得依赖） |
| **MM-WIRE-104** | 未鉴权端点（`/index`、`/health`）MUST 按来源 IP 限流，且 MUST NOT 因限流影响已建立的会话 |

---

## 12. 时间

**MM-WIRE-110**：协议内所有时长 MUST 是相对毫秒整数，字段名以 `_ms` 结尾。禁止出现绝对时间戳作为决策依据。
**MM-WIRE-111**：时效从**接收方收到消息的时刻**起算，不是发送时刻。因此 `expires_in_ms` 是"你还剩多少"，而不是"截止到何时"。
**MM-WIRE-112**：`expires_in_ms` MUST 为正整数；收到 `<= 0` 时 MUST 视为已过期，不得当作无限。

**MM-WIRE-113**：接收方 SHOULD 扣除本地处理延迟的一半作为安全余量（半 RTT 估计）。规范不要求精确时钟同步，只要求单边保守。

**为什么不用绝对时间**：玩家机器时钟错几分钟是常态，跨时区部署的服务器也常有 NTP 漂移。相对时间把"多久"与"何时"解耦，代价是每次转发都要重算——而本协议里几乎没有多跳转发（Coordinator 之间不通信），这个代价接近零。

---

## 13. 规范 JSON 编码细则

| 编号 | 要求 |
| --- | --- |
| **MM-WIRE-120** | 整数 MUST 在 32 位有符号范围内，除显式标注为 64 位的字段（`match_id`、`lobby_id`、`steamid64`） |
| **MM-WIRE-121** | 64 位整数在 JSON 中以**字符串**编码（如 `"76561198000000000"`），避免 JS/JSON 解析器的双精度截断 |
| **MM-WIRE-122** | 枚举 MUST 同时接受数字与字符串形式；输出 MUST 用字符串。见 `registry.json` |
| **MM-WIRE-123** | 布尔值 MUST 是 `true`/`false`，禁止 `0`/`1`/`"true"` |
| **MM-WIRE-124** | 未定义的可选字段 MUST 省略，不得输出 `null`；接收方 MUST 把缺失与 `null` 等同处理 |
| **MM-WIRE-125** | 字符串 MUST 是 UTF-8 且不含 `\u0000`。长度上限按**码点**计，除非字段另注 |

---

## 14. 观测

**MM-WIRE-130**：每个响应 SHOULD 带 `X-MM-Request-Id`（等于回显的 `id`）与 `X-MM-Cursor`（当前会话尾）。
**MM-WIRE-131**：服务端 SHOULD 记录每条命令的 `(session_id, type, code, 耗时)`，保留至少 24 小时，用于回答"为什么这局没成"。
**MM-WIRE-132**：日志 MUST NOT 记录 token、`resume_token`、`encryption_key` 的完整值。

---

## 15. 自检清单

实现完成后逐项确认：

- [ ] 同一 `id` 重复发送返回缓存应答，且不产生第二次副作用（MM-WIRE-032）
- [ ] 同一 `id` 改了 payload 返回 `mm.id_conflict`（MM-WIRE-033）
- [ ] 语义错误返回 200 + `ok:false`；传输错误返回非 2xx（MM-WIRE-050）
- [ ] 长轮询空闲超时返回空 `events` 且 `cursor` 不变（MM-WIRE-092）
- [ ] `seq` 重复被丢弃、有空洞触发重同步（MM-WIRE-027 / 028）
- [ ] 会话过期不销毁已成立的 match（MM-WIRE-067）
- [ ] 未知 `type` 返回 `mm.unsupported` 且会话存活（MM-WIRE-002/MM-VER-002）
- [ ] 所有时长都是相对毫秒（MM-WIRE-110）
