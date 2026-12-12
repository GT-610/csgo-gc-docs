# GCMM 开发者协议

本页是 `gcmm/1` Source RCON 原生控制 profile 的实现契约，定义外部协调器、本地 ClientGC 和本地 ServerGC 之间的边界。

较早的 MM/1 笔记描述了另一套分布式匹配设计。它们不是 GCMM 契约，也不能证明那套早期分布式设计已经实现。

## 范围与不变量

GCMM v1 保留 CS:GO 共享消息 ID 和 protobuf 形状，在客户端和服务器原生路径外增加一个已认证控制平面：

```text
协调器 -- Source RCON --> ClientGC -- 原生GC消息 --> 旧版客户端
协调器 -- Source RCON --> ServerGC -- 原生引擎接口 --> srcds
旧版客户端 -- 无连接预约检查 --> srcds
```

profile 的不变量如下：

- `gcmm.enabled` 独立存在，默认关闭；Source RCON 需要单独启用。
- 协调器使用真实的搜索中账号 ID，不创建伪造名单项。
- 服务器拥有原生预约 cookie、Q 载荷、名单和准备阶段。
- 客户端不写原生准备阶段，也不发送手动 `connect` 后备命令。
- 只有协调器从服务器权威名单读取到所有成员至少处于阶段 2 后，才能执行 `gcmm_commit`。
- 原生引擎调用在服务器回调/引擎线程执行；RCON 工作线程只排队任务或读取有界快照。
- 相同所有者的重复命令保持幂等；过期所有权和替换请求被拒绝。
- 当前原生服务器适配器只有在确认精确的 Windows x86 build 1575 引擎后才启用，否则安全退出。

直连协调器和双源本地助手均已在 build 1575 上用一个真实账号和一台 SRCDS 完成实测。十个真实客户端和生产环境分布式匹配仍需单独验收。

## 传输契约

`gcmm/1` 端点沿用已认证的 Source RCON 传输，GC 不新增监听端口或 protobuf 消息。可选的 `gcmm-provider/1` TLS 连接只建立在本地助手与服务方之间。

RCON 命令不区分大小写，键名使用小写。客户端命令复用现有 tokenizer，服务器命令严格解析。每个已认证命令对应一个响应。Source RCON 长度字段上限为 4096 字节；扣除 request ID、包类型和两个结尾字节后，**完整响应正文最多为 4086 个 UTF-8 字节**，其中包含 `OK ` 或 `ERR `。超长 GCMM 响应应返回 `ERR response_too_large ...` 等短错误，不能截断一个 `OK` JSON 对象。

成功：

```text
OK {"protocol":"gcmm/1","role":"client",...}
```

错误：

```text
ERR <stable_code> <message>
```

两个角色统一使用以下 JSON 表示：

| 值 | 表示方式 |
| --- | --- |
| `uint64` 标识 | JSON 十进制字符串 |
| reservation cookie | 十六进制 JSON 字符串 |
| match ID | 十六进制 JSON 字符串 |
| `search_id` | 十进制 JSON 字符串 |
| `request_id` | 十进制 JSON 字符串 |
| 账号 ID | `uint32` 范围内的 JSON 数字 |
| 命令名 | 不区分大小写 |
| 键名 | 小写 |

未知额外参数、重复键、溢出、格式错误的账号列表、过期所有权，以及试图替换活动预约的请求都必须失败，并且不得部分更新状态。

## 客户端状态和命令

### 状态来源

客户端在 GC worker 中捕获原生 9101 和 9102。有效原生 9101 使进程内单调 `search_id` 增加，进入 `searching`，并清除之前显式的 GCMM 比赛状态。格式错误的 protobuf 或无效本地/party 名单不会创建新搜索。

`abandon` 未设置或为 0 的普通原生 9102 会清除提交前的搜索/预约。提交之后，同样的普通 stop 可能属于原生连接交接，因此保留 committed 载荷。**明确的原生放弃（`9102.abandon != 0`）会清除 reserved/committed 的 GCMM 状态和诊断 ongoing 状态**，进入 `idle`，并发布不带 ongoing 的完整 Hello。新搜索、所有者匹配的取消和成功的旧版 `mm_abandon` 也会清除持有比赛。

这些操作在 GC worker 上串行执行。stop 先被处理时，预约已清除，随后 commit 因所有权过期失败；commit 先被处理时，普通交接 stop 会保留它，但明确 abandon 仍会清除。协调器必须继续检查所有权，不能认为一次 status 读取锁定了之后命令的执行时点。

`gcmm_status` 是协调器的状态 API：

```json
{
  "protocol": "gcmm/1",
  "role": "client",
  "enabled": true,
  "steam_id": "76561198265685624",
  "account_id": 305419896,
  "search_id": "12",
  "nonce": "7123456789012345678",
  "leased": false,
  "phase": "searching",
  "request": {
    "account_ids": [305419896],
    "game_type": 462552584,
    "client_version": 13881
  },
  "reservation": null
}
```

`phase` 为 `idle`、`searching`、`claimed`、`reserved` 或 `committed`。持有预约时，`reservation` 包含 `reservationid`、`match_id`、`accounts`、`ip`、`port`、`map`、`game_type` 和 `serverid`。初始 idle 搜索 ID 为十进制字符串 `"0"`，变更命令需要非零的当前所有者。搜索 ID 只在当前进程内单调递增，不在进程重启间保持全局单调。

协调器必须轮询这个 API，而不是解析诊断日志。

### 可选的客户端租约

```text
gcmm_claim search_id=N nonce=N lease=N [ttl_ms=N]
gcmm_drop search_id=N nonce=N lease=N
```

`gcmm_status` 新增十进制字符串 `nonce` 和布尔值 `leased`，不返回租约值。每次新搜索生成随机 nonce；为零时禁止认领。本地助手另行生成非零的随机 uint64 `lease`。GC 工作线程只允许**一个**认领请求把 `searching` 改为 `claimed`，不发送原生消息。其他认领请求返回 `conflict`；在 `claimed` 期间重复同一认领会成功，但不延长时限。

持有租约时，以下客户端预约、提交和取消命令都必须追加完整的 `nonce=N lease=N`。缺失、不匹配或释放后重用返回 `stale_lease`；搜索已被替换则返回 `stale_search`。未认领时继续使用不带这两个字段的原命令。不要让两种控制器同时管理同一客户端。租约解决并发冲突，不能替代 RCON 访问保护。

- 从认领时而非预约时开始按单调时钟计时。`ttl_ms` 范围为 100–110000，默认 110000。临时认领最多持续 15 秒，且不超过总时限。`gcmm_drop` 或临时认领到期会更换 nonce，恢复 `searching`，不改变搜索 ID，也不发送原生消息。
- 预约后不能再 drop。提交前到期时，即使无人轮询，也会发送状态为 0 的 9104 和不带比赛的 Hello，回到 `idle`。成功提交后停用定时器，但保留所有权以便明确回滚。带租约取消会消耗租约，迟到的重试会被拒绝。

### 客户端预约

```text
gcmm_reserve search_id=N reservationid=N match_id=N accounts=id,... ip=a.b.c.d port=N serverid=N map=name game_type=N [server_address=ip:port] [server_version=13881]
```

该命令只接受当前活动搜索的所有者。它要求非零标识、有效单播 IPv4 地址、非零端口、服务器 ID，以及本地账号和其 party 中每个账号组成的完整真实名单；名单包含 1 到 64 个唯一且非零的 `uint32` 账号，并且必须包含本地账号。`map` 必须由 ASCII 字母、数字、`_`、`-` 或 `/` 组成，长度为 1 到 128。可选的 `server_address` 必须与 `ip:port` 一致。v1 原生 ACCEPT profile 要求请求的和提供的 `game_type` 低 4 位都是 `8`（`game_type & 0xf == 8`）；完整数值可以不同。如果提供 `server_version`，它必须与原生客户端请求版本完全一致；如果省略，则使用 `request.client_version`。

客户端严格按以下顺序发送原生消息：

```text
9104 matchmaking=1（加入/搜索状态）
9104 matchmaking=4（比赛已确认）
9107 GC2ClientReserve（持有的完整预约载荷）
```

然后进入 `reserved`。同一搜索的完全相同命令保持幂等；同一搜索的不同载荷产生状态冲突。该命令不会设置服务器阶段。

### 客户端提交

```text
gcmm_commit search_id=N reservationid=N match_id=N
```

客户端要求当前 `search_id`、cookie 和 match ID 与持有的预约完全匹配。命令没有调用者提供的 stage 或名单覆盖参数。协调器必须先从服务器 API 证明权威名单中的每个成员都达到阶段 2 或更高。

命令通过后，客户端发送完整的 `9110.ongoingmatch`，进入 `committed`，并让原生客户端会话消费排队的连接。普通 hello 刷新会在 committed 期间保留显式 GCMM ongoing 载荷。相同 commit 重复发送时保持幂等。

`gcmm_commit` 是本地 handoff 操作。它成功并不能证明任何远程客户端已经接受；只有服务器权威名单阶段能提供该证据。

### 客户端取消

```text
gcmm_cancel search_id=N
```

必须显式提供 search ID。取消会清除 reserved 或 committed 状态，发送 matchmaking 状态 0，并发送不带 GCMM ongoing 数据的完整 hello。对当前已取消所有者重复执行**无租约**取消时保持幂等。带租约的取消会使租约失效，若回执丢失，请用 `gcmm_status` 核实，不要重放命令。成功执行旧版 `mm_abandon` 也会清除持有的 GCMM 比赛。诊断 `mm_*` 命令不属于本契约。

## 服务器状态和命令

服务器路由提供：

```text
gcmm_status
gcmm_reserve reservationid=N match_id=N accounts=id,...
gcmm_release reservationid=N match_id=N
```

`gcmm_status` 返回有界 JSON 快照：

```json
{
  "protocol": "gcmm/1",
  "role": "server",
  "enabled": true,
  "initialized": true,
  "request_id": "1",
  "last_result": true,
  "server_steamid": "76561198265685624",
  "cookie": "0x1122334455667801",
  "match_id": "0x0a0b0d01",
  "queue": "Q1122334455667801,a0b0d01,1:[12345678]",
  "roster_count": 1,
  "expected_humans": 1,
  "minimum_stage": 2,
  "accepted": 1,
  "matches_request": true,
  "active": true,
  "all_accepted": true,
  "stale": false,
  "sample_age_ms": 37,
  "roster": [{ "account_id": 305419896, "stage": 2 }]
}
```

`stale` 和 `sample_age_ms` 表示这些字段所来自快照的新鲜度。适配器约每 100 毫秒采样一次引擎；超过约两秒的快照会报告 `stale:true`，同时 `active:false` 和 `all_accepted:false`，因为缓存的 `net_time`/`expiry` 比较已不能证明预约仍然有效。首次采样前 `sample_age_ms` 为 `-1`。协调器必须拒绝过期状态，不能据此提交。清理是唯一例外：在准备超时内必须继续读取暂停采样的服务器，不能直接放弃，因为仅完成排队确认的预约在采样恢复后仍可能生效，而只有新鲜读数才能证明释放应当指向哪个所有者。

禁用或不支持时，发现命令仍应清楚报告 protocol、role、enabled 和初始化/错误状态；变更命令必须拒绝。

`gcmm_reserve` 解析严格的 Q 预约载荷，并把公开原生预约调用排到引擎线程。立即响应是排队确认：

```text
OK {"protocol":"gcmm/1","role":"server","request_id":"1","queued":true}
```

协调器必须使用相同的 `request_id` 轮询 `gcmm_status`。只有当 `last_result` 是严格的 JSON 布尔值 `true`、cookie 和 match ID 与请求的所有者完全一致、名单是完整的实际真实名单，并且 `active` 是严格的 JSON 布尔值 `true` 时，才能继续。服务器拒绝替换其他活动所有者；同一所有者和完全相同的请求保持幂等。本契约始终将该原生状态称为预约。

`gcmm_release` 为精确 cookie 和 match ID 排队一个经过所有权校验的原生释放操作。原生 `Qcookie,match,0` 成功后，`active` 会立即变为 false，但引擎可能稍后才清除 cookie 和 queue；清理不能要求这些字段立即变为零。清理应等待相同 release `request_id` 的严格 `last_result:true` 和 `active:false`；所有者发生变化也表示旧所有者已经不再占用预约。对于已完成所有者且状态 inactive 的重复 release，如果旧 cookie/queue 仍在或状态已经为空，都必须保持幂等。协调器在取消、超时或失败时只能释放自己拥有的预约。

原生服务器适配器有意保持狭窄：它先验证精确安装引擎哈希和 `VEngineServer023` 预约入口，再调用原生接口。不支持的 build 安全退出。适配器读取 cookie、Q 载荷和名单阶段用于 status，但从不写入阶段值。

## 原生消息与阶段顺序

已验证的原生路径围绕 9107 预约进行两阶段准备交换：

```mermaid
sequenceDiagram
    participant C as 协调器
    participant S as ServerGC / 引擎
    participant G as ClientGC / 客户端
    participant U as 玩家

    C->>S: gcmm_reserve(cookie, match_id, 真实名单)
    S-->>C: request_id；status active
    C->>G: gcmm_reserve(search_id, 同一预约)
    G->>G: 9104 joined，9104 confirmed
    G->>G: 9107 GC2ClientReserve
    G->>S: 原生 ! stage 1
    S-->>G: 原生 % awaiting=0,total=名单数量
    G->>G: ServerReserved / 原生 ACCEPT 界面
    U->>G: 点击 ACCEPT
    G->>S: 原生 ! stage 2
    S-->>G: 原生 % awaiting=0,total=名单数量
    C->>S: 轮询 status；所有名单 stage >= 2
    C->>G: gcmm_commit(search_id, cookie, match_id)
    G->>G: 完整 9110.ongoingmatch
    G->>G: QueueConnect
    G->>S: 实际连接
```

服务器 `%` 回复中的 `awaiting=127` 是原生失败哨兵值，不是还缺 127 名玩家。成功阶段回复为 `awaiting=0`，并带有名单总数。协调器以服务器 JSON 名单阶段作为 commit 的权威门槛。

客户端不会从 `9104 matchmaking=4` 推断所有人已接受。这个消息是 UI/匹配状态更新；接受状态由玩家操作原生 ACCEPT 后的服务器预约检查建立。

## 参考协调器行为

参考协调器使用 Python 3.10+ 标准库实现。它接受一个服务器 RCON 端点和可重复的客户端 RCON 端点；密码从环境变量读取，不得提交真实密码。该参考 profile 仅支持 solo：每个选中的客户端必须代表一个本地账号，包含额外账号的 party 请求必须明确失败。

默认目标是十人。`--players 1` 是明确的本地冒烟 profile。默认时间值为 RPC 超时 4 秒、准备超时 12 秒、接受超时 90 秒和轮询间隔 0.25 秒。协调器必须：

1. 轮询客户端 `gcmm_status`，选择指定数量的不同真实搜索账号；
2. 生成随机的非零 `uint64` cookie 和 match ID；
3. 先预约原生服务器，并核对返回的所有者和完整实际真实名单；
4. 并发向所有选中的客户端发送准备预约，保留每一个 future；准备失败时，必须先等待所有 future 完成，再清理所有者；
5. 轮询同一服务器所有者，直到每个名单成员达到阶段 2，否则明确失败；
6. 在 commit 前立即重新校验服务器所有者、完整名单、活动预约以及每个客户端所有者；
7. 提交所有客户端；如果发生部分提交，清理已经提交的客户端和其余客户端预约，然后释放服务器所有者；
8. 取消、状态过期、超时或失败时，只取消客户端，只释放自己拥有的服务器预约；等待异步释放结果，并把不可达端点报告为 `cleanup incomplete`；
9. 不自动接受，也不创建伪造账号。

使用 `--once` 成功完成时，协调器核对 committed 状态，并保留成功的原生预约供客户端连接。连续模式在成功后等待服务器可用和下一批 cohort；它不管理整场比赛或比赛结束生命周期。mock 或多客户端模拟可以测试命令顺序和失败处理，但不能作为十个真实客户端的验收结论。

## 独立服务方协议（`gcmm-provider/1`）

这套可选协议运行在**两个 Python 进程之间**，不在 GC 内运行。两端只控制各自的本机回环 `gcmm/1` 端点。服务方之间不互连。参考服务方把已登记的不同单排账号分配给 1–32 台预先配置的服务器，每个账号在同一服务方最多保留一次在线搜索。玩家助手为每个启用的源建立一条出站连接。

在 TCP 上使用双向认证的 TLS 1.2+。玩家验证服务方主机名和证书链。服务方按预先核实的证书与账号映射，校验对端叶证书的 SHA-256 指纹。每条连接只承载一次搜索。每帧是以 LF 结尾的单个 UTF-8 JSON 对象，含 LF 最多 8192 字节。拒绝重复键、未知键、非整数数值、错误类型、乱序消息和不匹配的标识。不并发发送多条待响应请求。服务方每次请求和响应的总时限为 4 秒。

每帧都携带 `protocol:"gcmm-provider/1"`、`type` 和玩家为该连接新生成并在后续帧中原样携带的 `ticket`。从 `offer` 开始，双方还必须携带服务方生成的同一个 `offer` ID。两个标识均为 32 位小写十六进制字符串。下表只列**额外字段**。账号 ID 为非零 uint32 数字。cookie 和 match ID 为非零 uint64 十六进制字符串；`serverid` 为非零 uint64 十进制字符串。

| 发送方 | 类型 | 额外字段和要求 |
| --- | --- | --- |
| 玩家 | `search` | `account`、`game_type`、`version`、`players`（1–64）、`games`（1–32 个不同的 `{address,map}` 组合，地址为规范的单播 IPv4:端口，地图沿用客户端规则）。 |
| 服务方 → 玩家 | `poll` → `queued` | 无额外字段。关闭连接即撤回排队请求。 |
| 服务方 | `offer` | `game`、`game_type`、`version`、`players`、`ttl_ms`（1–4000）。游戏组合须在该源的允许列表内，版本和人数须完全一致，双方游戏类型都须为竞技。 |
| 玩家 | `claimed` | 无额外字段。只能在提议有效期内成功获得本地租约后发送。**不代表已点击 ACCEPT。** |
| 服务方 → 玩家 | `check` → `claimed` 或 `state` | 准备前确认认领；之后根据核实的本地状态返回 `phase`、`reservationid`、`match_id`、`accounts`。 |
| 服务方 → 玩家 | `prepare` → `reserved` | 只发送 `reservationid`、`match_id`、`serverid`、`accounts`（人数一致、无重复、包含本人）。助手用选定的游戏组合和本地所有权重建客户端预约。回复无额外字段。 |
| 服务方 → 玩家 | `commit` → `committed` | 只发送准备时的 `reservationid` 和 `match_id`。回复无额外字段。 |
| 服务方 | `done` | 无额外字段。核实提交状态和服务器所有权后发送。 |
| 服务方 → 玩家 | `abort` → `aborted` | 无额外字段。释放临时认领，或取消本次预约，包括明确要求回滚部分提交的情况。 |

助手收到首个有效提议后再收集 150 毫秒，排除过期提议，选择本地优先级最高的源，同分时按配置顺序选择。各源独立重试。选定后关闭其余连接。协议不传输 RCON 凭据、`search_id`、`nonce`、`lease`、任意命令或准备阶段。

服务方必须看到 `active:false`、`stale:false` 并确认全员认领，才能发起原生预约。此后与直连协调器共用先预约服务器、提交前复核全员阶段的事务。**玩家仍需信任选定的服务方会执行上述检查**；TLS 只能认证对端，不能证明其报告的服务器状态属实。断线后核对本地状态，不重放变更：准备前释放认领，已预约则取消，已提交但结果不确定时保留交接。交接成功或提交结果不确定时停用该槽位，直至运营者确认空服。回环测试模拟 SRCDS 阶段，不代表真实玩家点击。

## 错误和所有权行为

协调器应把 `ERR` 视为稳定机器可读错误码加面向人的消息。至少需要区分协议禁用/不支持、参数格式错误、过期 `search_id`、过期 cookie 或 match ID、预约所有权冲突、重复/替换预约，以及无效或过期原生预约。

服务器错误不得被转换为客户端成功 commit。事务失败时，协调器只能取消自己控制的客户端，只能释放自己拥有的服务器预约；不得清除无关活动预约，也不得使用旧 search ID 发送之后的 `9110`。

## 测试与验证边界

实现测试覆盖命令构造、字段校验、幂等状态保留、清除行为和 RCON 路由。原生运行时证据包括：

- build 1575 真实客户端显示原生 ACCEPT 确认框；
- 真实用户点击 ACCEPT；
- 服务器阶段 1 和阶段 2 的无连接检查均返回 `awaiting=0`；
- 只有阶段 2 后才发送 `9110.ongoingmatch`；
- 原生连接队列被消费并自动进入 `de_dust2`；
- 没有发送手动 `connect` 命令。

2026 年 12 月 12 日，在 Windows x86 build 1575 上，一个真实账号同时搜索了两个使用双向 TLS 的本地匹配源，两者共用一台 SRCDS。助手选中 B（优先级 20）并关闭了与 A（优先级 10）的连接。只有 B 预约了服务器。客户端收到一条 `9107`，服务器记录到阶段 `0 → 1 → 2`，玩家在阶段 1 与 2 之间亲自点击原生 ACCEPT。B 在阶段 2 后才提交。客户端收到 `9110` 后自动连接，在 `de_dust2` 进入 `INGAME`。入服结果由客户端日志独立确认，而非仅凭助手收到的 `done` 通知判断。

这次验证覆盖单账号选源，不代表已验证两台独立游戏服务器之间的分配。实际部署时，每台 SRCDS 应只交给一个服务方管理，因为停用槽位只对当前进程生效。十个真实客户端、完整 party 行为、生产环境服务发现、比赛结果上报、协调器故障后的重试和分布式故障切换仍待验证。

安装和命令示例见[GCMM 协议](/zh/user/gcmm)。