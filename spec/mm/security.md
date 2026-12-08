# MM/1 身份、信任与滥用边界

- 状态：Draft
- 适用：全部角色
- 上层文档：[`README.md`](README.md)

---

## 1. 威胁模型

先把"能防什么、不能防什么"写清楚。含糊其辞的安全章节比没有更糟，因为它会让人误以为有保障。

### 1.1 攻击者

| 编号 | 攻击者 | 能力 | 动机 |
| --- | --- | --- | --- |
| **T1** | 普通恶意玩家 | 装改过的 Agent、伪造自报 account id、反复进出队列 | 逃避弱对手、干扰别人、刷分 |
| **T2** | 恶意 Coordinator | 完全控制自己的服务；发任意 proposal、任意 roster、任意延迟 | 骗取玩家进服、收集流量、破坏竞争对手 |
| **T3** | 恶意 Server | 完全控制自己的 srcds；对同一名额接受多个租约；伪造结果 | 骗取上座率、刷评级 |
| **T4** | 被动网络监听者 | 能看见连接 | 收集身份、对局信息 |
| **T5** | 主动中间人 | 能改包（若未 TLS） | 替换 roster、劫持 `server_address` |
| **T6** | 刷子/僵尸网络 | 大量假条目涌进公开池 | 让池不可用，或挤占真人 |
| **T7** | 恶意第三方实现者 | 照规范实现但故意在边界上取巧 | 让规范产生歧义盈利 |

### 1.2 本协议**不能**防的

写在这里，是为了阻止后人拿这些当缺陷反复讨论：

| 做不到 | 原因 |
| --- | --- |
| 防游戏内作弊 | 没有 VAC，客户端二进制可改。只有服务器侧插件能缓解 |
| 在队列期验证玩家真实 SteamID | `AuthenticateUserTicket` 需要 730/4465480 的**发行商** Web API key，社区运营者拿不到 |
| 防伪造 `game_type` / 段位声明 | 声明值是玩家自己填的；只能靠进服后核对与历史记录 |
| 防恶意 Coordinator 发出无意义的 proposal | 只能由 Agent 本地拒绝；协议不阻止它说话 |
| 防 DDoS | 属于部署层，不属于协议 |
| 保证两个 Coordinator 不把同一台服务器算两次 | 靠服务器的单租约仲裁，不靠 Coordinator 互信 |

**必须写在用户文档里的一句话**：本协议提供的是**协调**，不是**权威**。任何"段位""信誉"都只是某个源的说法。

### 1.3 本协议**要**防的

| 编号 | 目标 | 对策 | 位置 |
| --- | --- | --- | --- |
| **G1** | 中间人替换 roster 或服务器地址 | TLS + 源身份 pin | §3、§6 |
| **G2** | 恶意源伪装成另一个源 | `coordinator_id` = 公钥指纹；描述符自签名 | §3 |
| **G3** | 玩家顶替他人进服 | 服务器接受连接时校验 account id 在 roster 内 | `server.md` §6 |
| **G4** | 玩家同时进两局 | Agent 单写者（本地强制） | `agent.md` §5 |
| **G5** | 服务器被两个 Coordinator 重复占用 | 服务器单租约（本地强制） | `server.md` §4 |
| **G6** | 刷子灌池 | 速率限制 + 存活证明 + 接单率惩罚 | §7 |
| **G7** | 结果被伪造 | 结果必须由持有效 reservation 的 Server 签名 | `server.md` §7 |
| **G8** | 跨源封禁被单方面滥用 | 封禁是源本地；共享需显式订阅签名列表 | §8 |

---

## 2. 身份分层

身份不是一个布尔值，是**一串可独立验证的声明**。分层是为了让协议在不同部署条件下都能给出准确的说法，而不是假装"已验证"。

| 等级 | 名称 | 依据 | 谁验证 | 能做什么 |
| --- | --- | --- | --- | --- |
| **L0** | 匿名 | 无 | — | 只能读 `/index` |
| **L1** | 声明 | 客户端自报 `account_id` | 无人 | 进公开池；评级从零；不可被举报 |
| **L2** | 邀请 | 源发放的 `invite_token` | Coordinator | 私有池、社区内部匹配 |
| **L3** | 进服核对 | 服务器上报的实际连接 account id | Server | 可计入评级；可被举报/封禁 |
| **L4** | 互认 | 另一源签发的护照，且在本源 allowlist 内 | Coordinator | 跨源池、更高信任池 |

**MM-SEC-001**：`session.open` 的 `identity` 对象 MUST 显式标注 `claimed: true`。服务端 MUST NOT 把它当作已验证事实。

**MM-SEC-002**：Coordinator MUST 在 `queue.state` 里回传该会话的**实际**等级（`identity_level`），让客户端与用户能看到"我现在是什么身份"。

**MM-SEC-003**：等级 MUST 单调可升、可降。降级（例如核对失败）MUST 立即生效于后续匹配，但 MUST NOT 追溯撤销已完成的 match。

**为什么允许 L1 就进公开池**：如果不允许，社区服务器就没有冷启动路径——每个新玩家都要先被管理员发邀请码。代价是假条目，用 §7 的手段处理，而不是用门禁。

---

## 3. Coordinator 身份

### 3.1 标识

```
coordinator_id = "sha256:" + lowercase_hex(SHA-256(inception_public_key_der))
```

**MM-SEC-010**：`coordinator_id` MUST 由**初始密钥**（inception key，源第一次发布描述符时使用的公钥）派生，MUST NOT 由运营者自选。此后换钥 MUST NOT 改变 `coordinator_id`：域名、IP、名称、当前签名密钥都可以变，`coordinator_id` 永久不变。

**为什么是"初始密钥指纹"而不是"当前公钥指纹"**：封禁键 `(coordinator_id, account_id)`（`MM-SEC-090`）、`all` 模式的共识键（`MM-AGENT-022`）、护照的 issuer（§9）、Agent 配置里的 pin，全都以 `coordinator_id` 为键。若它随当前公钥变化，每次换钥都会让这些引用全部失效，也就等于把"换钥"变成了"换身份"。把 id 固定在初始密钥上，当前密钥则由签名链（§3.3）证明，二者解耦。

**MM-SEC-011**：公钥算法 MUST 是 Ed25519（首选）或 ECDSA P-256。禁止 RSA < 3072。

**MM-SEC-012**：`coordinator_id` MUST 出现在每个 `session.open` 的应答里。Agent MUST 与配置中 pin 的值比对，不一致即中止连接。仅比对 id 不够：id 与描述符都是公开的，冒充者可以原样转发。Agent MUST 同时完成 `MM-SEC-027` 的持钥证明。

### 3.2 描述符

源的元数据是一份自签名文档，`GET {base}/mm/1/index` 返回：

```json
{
  "v": 1,
  "descriptor": {
    "coordinator_id": "sha256:9f2c...",
    "current_key": { "alg": "ed25519", "pub": "base64url(...)", "seq": 0 },
    "next_key_digest": "sha256:41d0...",
    "name": "Community A",
    "contact": "https://a.example/contact",
    "endpoints": ["https://mm.a.example"],
    "caps": ["mm.cap.multi_source", "mm.cap.draft"],
    "game_types": [8, 10],
    "regions": ["cn-east"],
    "policy": {
      "min_identity_level": 1,
      "requires_invite": false,
      "max_party": 5
    },
    "versions": { "mm": [1], "min_agent": "1.0.0" },
    "issued_at_ms": 0,
    "expires_in_ms": 86400000,
    "nonce": "b3f1..."
  },
  "global_stats": {
    "queued": { "8": "<5", "10": 12 },
    "live_matches": 3,
    "servers_online": 2,
    "updated_at_ms": 0
  },
  "servers": [
    { "server_id": "sha256:7a1b...", "region": "cn-east", "capacity": 10, "state": "idle" }
  ],
  "sig": "base64url(...)"
}
```

`global_stats` 与 `servers` 是**应答的顶层字段，不在 `descriptor` 内**，因此不受 `sig` 覆盖——它们随时变化，签名只会立刻过期。它们只作展示与粗筛，MUST NOT 用于任何协议决策（真正的候选条件由 `queue.state` 与 proposal 携带）。

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-115** | `global_stats` 与 `servers` MUST 只含聚合值与公开字段；`global_stats` 的每个计数桶 MUST 遵守 `MM-SEC-111` 的小样本规则（少于 5 人回 `"<5"` 或省略） |
| **MM-SEC-116** | `servers[]` MUST NOT 含任何玩家 account id、roster、token、reservation 凭证；`state` MUST 取自 `server.heartbeat` 的同一套状态枚举名 |
| **MM-SEC-117** | 未签名字段 MUST 被消费者视为"不可信提示"。Agent MUST NOT 仅凭 `global_stats` 或 `servers` 改变匹配策略，也 MUST NOT 因二者缺失而拒绝该源 |
| **MM-SEC-118** | `/index` 的应答 MUST NOT 因未登录与已登录而不同（`MM-WIRE-003`）——若按凭证裁剪内容，这个端点就成了账号存在性探针 |

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-013** | `sig` MUST 是 `descriptor.current_key` 对 `descriptor` 规范化 JSON 的签名，算法为 Ed25519 或 ECDSA P-256 |
| **MM-SEC-014** | 规范化 JSON：键按 UTF-8 字节序升序、无多余空白、数字用最短形式、不转义非 ASCII。等价于 RFC 8785 JCS |
| **MM-SEC-015** | 描述符 MUST 带 `expires_in_ms`；Agent MUST 拒绝过期的描述符，但 MAY 在无法拉取新描述符时使用缓存的旧描述符，并在 UI 标注"离线" |
| **MM-SEC-016** | 描述符中的 `endpoints` 是**提示**，不是权威。Agent 使用配置里的 `url` 连接，只用描述符校验身份 |

**MM-SEC-017**：描述符 MUST NOT 包含任何玩家数据、roster、token。

### 3.3 Pin（首次信任）

配置里每源有一项 `pubkey`，值是 `sha256:...`。

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-018** | Agent MUST 在首次成功连接后把 `coordinator_id` 与配置的 `pubkey` 比对；不一致 MUST 中止并提示用户 |
| **MM-SEC-019** | 配置可以写 `pubkey: "tofu"`，表示首次使用时接受并**持久化**，之后强制比对。持久化失败 MUST 视为不安全并拒绝连接 |
| **MM-SEC-020** | 密钥轮换 MUST 走**预轮换**：每份描述符 MUST 带 `next_key_digest`（下一把密钥公钥的 `sha256:` 指纹）。轮换时新描述符的 `current_key` 的指纹 MUST 等于上一份描述符承诺的 `next_key_digest`，`current_key.seq` MUST 加 1，且 MUST 附 `rotation`（旧钥对新描述符的签名）。Agent MUST 拒绝任何不满足这三条的换钥 |
| **MM-SEC-021** | 密钥丢失 MUST 被当作身份变更，需要用户显式重新 pin。协议 MUST NOT 提供"静默换钥"路径 |

**MM-SEC-020 的具体形态**：

```json
{ "descriptor": { "coordinator_id": "sha256:9f2c...",
                  "current_key": { "alg": "ed25519", "pub": "...", "seq": 1 },
                  "next_key_digest": "sha256:c7e2...", "...": "..." },
  "sig": "新钥对 descriptor 的签名",
  "rotation": { "prev_seq": 0, "sig": "旧钥对 descriptor 的签名" } }
```

### 3.3.1 签名链与吊销

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-024** | Agent MUST 持久化每个源的 `(coordinator_id, current_key.seq, current_key 指纹, next_key_digest)`。第一次 pin 时 `seq = 0` 的密钥指纹 MUST 等于 `coordinator_id`；之后每一步都 MUST 由 `MM-SEC-020` 的链式规则推出 |
| **MM-SEC-025** | `next_key_digest` 对应的私钥 SHOULD 离线保存。当前私钥泄露时，攻击者手里没有下一把，因此**不能**伪造一次合法换钥——这是"认旧钥即可过渡"做不到的 |
| **MM-SEC-026** | 源 MAY 发布**吊销声明** `{"revoke": {"coordinator_id", "seq", "reason"}, "sig"}`，由 `seq` 对应的那把密钥（或已承诺的下一把密钥）签名，经 `/mm/1/index` 的 `revocation` 顶层字段下发。Agent 验证通过后 MUST 立即停用该源、断开现有会话，并要求用户**显式重新 pin**；MUST NOT 自动跟随任何后续描述符 |
| **MM-SEC-119** | Agent 看到 `seq` 回退、`seq` 跳号、或同一 `seq` 出现两把不同密钥时 MUST 视为密钥泄露的证据：按 `MM-SEC-026` 停用该源，并提示用户 |

**为什么吊销声明可以由泄露的那把钥匙签**：吊销只能让源"停用"，不能让它"换主"。攻击者拿到私钥后签一份吊销，最坏结果是源被下线，这比被静默接管好得多；而合法运营者发现泄露时，只要手里还有当前钥或预承诺的下一把钥，就能立即让所有 Agent 停止信任。

### 3.3.2 持钥证明（会话绑定）

`coordinator_id` 与描述符都是公开且可重放的。社区源大量使用自签 TLS 证书（`ADR-017` 放弃了 Web PKI），所以"能拿出真描述符"不能证明"对端持有私钥"。会话建立时必须补上这一环：

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-027** | `role=agent` 的 `session.open` MUST 携带 `agent_nonce`（16–64 字节随机数的 base64url）。应答的 `server` 对象 MUST 携带 `session_sig` 字段：`current_key` 对 `"mm/1 session" ‖ agent_nonce ‖ session_id ‖ coordinator_id` 的签名。Agent MUST 用已 pin 链上的当前密钥验证；验证失败 MUST 中止，MUST NOT 降级为"只比对 id" |
| **MM-SEC-028** | `agent_nonce` MUST 每次 `session.open`（含 `resume`）重新生成，MUST NOT 复用 |
| **MM-SEC-029** | 实现 MAY 进一步把 TLS exporter（RFC 5705，label `"EXPORTER-mm/1"`）并入签名内容，以绑定到具体 TLS 连接；未实现时不影响互通 |
| **MM-SEC-120** | Server 角色的对称机制已由 `MM-SRV-017/018` 定义；Agent 侧与之共享"一次性 nonce + 签名"的形态，二者 MUST NOT 共用同一个 nonce 命名空间 |

**为什么不用证书链 / DNSSEC / Web PKI**：社区源没有 CA 可依赖，域名会换，运营者会换。公钥指纹是最小可信根，而且它把"信任谁"的决定权交回给玩家配置——这正是本设计的立场。

### 3.4 服务器身份

同构，但多一层运营者绑定：

```
server_id = "sha256:" + lowercase_hex(SHA-256(server_public_key_der))
```

**MM-SEC-022**：Server 的注册 MUST 用 `server_key` 认证：对服务端下发的 `nonce` 签名，或在注册凭证中携带签名。禁止仅凭注册 token 就认定服务器身份。

**MM-SEC-023**：`server_id` MUST 在结果上报的签名中被引用，使结果可追溯到具体服务器密钥。

---

## 4. 会话凭证

### 4.1 形态

`session.open` 返回的 `token` 是不透明 Bearer 串。规范不规定其内部结构，但要求：

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-030** | `token` MUST 不可被客户端伪造。推荐签名的 JWT（HS256/EdDSA）或随机串 + 服务端存储 |
| **MM-SEC-031** | `token` MUST 与 `session_id`、`role`、`coordinator_id` 绑定 |
| **MM-SEC-032** | `token` 有效期 MUST 不超过 `expires_in_ms`，且 MUST 在每次成功请求后续期 |
| **MM-SEC-033** | 客户端 MUST 在内存中保存 `token`，MUST NOT 写入磁盘或日志 |
| **MM-SEC-034** | 服务端 MUST 在会话关闭或过期后立即失效对应 `token` |

### 4.2 `resume_token`

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-035** | `resume_token` MUST 是一次性的：使用后旧值失效，返回新值（防重放） |
| **MM-SEC-036** | `resume_token` MUST 与 `session_id` 绑定；用它换到 `session_id` 不同的会话 MUST 被视为攻击并记录 |
| **MM-SEC-037** | `resume_token` 有效期 MUST 不短于会话有效期，建议 2 倍 |

---

## 5. 玩家身份声明

### 5.1 为什么只有声明

Steam 的 `ISteamUser::GetAuthTicketForWebApi` + `AuthenticateUserTicket` 需要**该 AppID 的发行商** Web API key。CS:GO 是 730，legacy 客户端是 4465480；这两个 key 只有 Valve 有。任何声称"在协调服务器侧校验了 Steam 身份"的社区实现，要么在撒谎，要么在用一个不属于自己的 key。

所以规范的态度是：**承认识别不了，把验证推到唯一能验证的地方**——服务器接受连接时。

### 5.2 声明内容

```json
"identity": {
  "account_id": 12345678,
  "steamid64": "76561198000000000",
  "claimed": true,
  "region": "cn-east",
  "prime": false,
  "rank": { "mode": 8, "value": 12 }
}
```

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-040** | `account_id` MUST 是 `uint32` 范围整数；`steamid64` 若出现 MUST 是 17 位十进制字符串 |
| **MM-SEC-041** | `region` / `prime` / `rank` 都是**声明值**。Coordinator MAY 用它们做初筛，但 MUST NOT 用它们做权威判断 |
| **MM-SEC-042** | Coordinator MUST NOT 因为声明值与历史不一致就拒绝会话；SHOULD 记录不一致并降权 |

### 5.3 邀请凭证

私有源用 `invite_token`：

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-043** | `invite_token` MUST 是服务端签发的不透明串，绑定至少一个用途（`pool` 名）与有效期 |
| **MM-SEC-044** | `invite_token` MUST NOT 可被转换为长期身份。它只授权"进入这个池" |
| **MM-SEC-045** | `invite_token` 的校验失败 MUST 返回 `mm.forbidden`，MUST NOT 泄露"这个 token 是否存在过" |

---

## 6. 进服验证：唯一强校验点

这是整条链路上唯一能拿到**真实**身份的处所。

### 6.1 服务器能看到的

客户端连入 srcds 时，引擎层拿到的是 Steam 认证过的 SteamID（在 `sv_lan 0` + 有效客户端 ticket 时）。`ServerGC` 通过 `ISteamGameServer` 可以读到连接者的 SteamID，再按 `steamid & 0xFFFFFFFF` 得到 account id。

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-050** | Server MUST 在 `server.roster_joined` 里上报**实际连接**的 account id 集合，不得回显 Coordinator 给的 roster |
| **MM-SEC-051** | Server MUST 在严格模式下拒绝不在 roster 内的连接 |
| **MM-SEC-052** | Server MUST 在宽松模式下放行但记录，并在结果的 `unverified_joins[]` 里列出被放行者（`server.result.unverified_joins`） |

### 6.2 核对失败的处理

| 情况 | 动作 |
| --- | --- |
| 连接的 account id 不在 roster | 严格：拒绝连接；宽松：放行 + 记录 |
| roster 中有人没连入 | 超时后整局 abort（`server.md` §5.4） |
| 上报的 account id 数与 roster 数不符 | Coordinator MUST 记录不一致，MUST NOT 静默接受 |

**MM-SEC-053**：Coordinator 收到 `roster_joined` 后 MUST 比对 roster。不匹配时 MUST 把该 match 标记 `degraded`（随 `server.result.degraded = true` 上报）并在结果中保留证据（`MM-MSG-065`）。

### 6.3 `sv_lan` 的取舍

| | `sv_lan 1` | `sv_lan 0` + GSLT |
| --- | --- | --- |
| reservation cookie | 0，引擎走宽松分支 | 非零，需要处理 |
| Steam 身份 | 弱：服务器不强制验证客户端 ticket | 强 |
| 公网可见 | 否 | 是（Valve master server） |
| 部署难度 | 低 | 需要 GSLT、端口、可能被限流 |
| 反作弊 | 无 | 仍然无 |

**MM-SEC-054**：v1 的默认配置 MUST 是 `sv_lan 1`。它让部署可行，代价是弱身份。

**MM-SEC-055**：实现 MAY 提供 `Strict-Identity` 档案（`sv_lan 0`）。该档案下 Server MUST 拒绝 roster 外的连接。

**MM-SEC-056**：`Server` 注册时 MUST 声明 `strict_identity: true|false`。Coordinator MUST 把这个字段透传给 Agent，让玩家在 UI 上知道这局是否有强身份。

**必须说清楚的事实**：`sv_lan 1` 下"名单校验"只能防误入，不能防有意伪造。谁想伪造，改客户端就够了。这一点不可通过协议弥补——它是 `sv_lan 1` 的定义决定的。

---

## 7. 滥用面与缓解

### 7.1 灌池（T6）

| 手段 | 作用 | 代价 |
| --- | --- | --- |
| 每会话条目上限 | 一个会话最多 N 条 `queue_upsert`，建议 8 | 低 |
| 入队速率 | 每会话每分钟最多 30 次 upsert | 低 |
| 存活证明 | 条目 MUST 每 30 s 刷新一次，否则过期；见 `MM-QUEUE-003` | 低 |
| 接单率惩罚 | 反复拒绝/超时接受，降低后续条目的匹配优先级 | 中 |
| 邀请门禁 | 私有池要求 `invite_token` | 高（挡新玩家） |
| 工作量证明 | 公开池在注册时要求一次轻量 PoW | 中 |

**MM-SEC-060**：Coordinator MUST 对每个会话的活跃条目数设上限，并 MUST 对超限返回 `mm.over_capacity`。
**MM-SEC-061**：Coordinator SHOULD 跟踪每个 `account_id` 的 `accept_rate` 与 `timeout_rate`，作为匹配优先级因子，而不是拒绝理由。
**MM-SEC-062**：规范 MUST NOT 强制要求 PoW 或邀请门禁；它们是实现可选的缓解手段，写进 capability。

**为什么用"降权"而不是"拒绝"**：拒绝会造成误伤（网络抖动被当成恶意），而池子的质量只取决于"好条目是否被优先组进"。降权是更温和也更有效的杠杆。

### 7.2 恶意 Coordinator（T2）

Agent 侧的对策是**全部本地**：

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-070** | Agent MUST 校验 proposal 的字段完备性；缺字段即 `reject(malformed)`，不得猜测 |
| **MM-SEC-071** | Agent MUST 校验 roster 内含自己所属 party 的全部成员；缺一个即 `reject(roster_incomplete)` |
| **MM-SEC-072** | Agent MUST 校验 proposal 的 `expires_in_ms` 在合理区间（建议 500–10000 ms）；超出即 `reject(malformed)` |
| **MM-SEC-073** | Agent MUST 对单个源的连续 proposal 做速率限制；建议每秒 2 条，超出即断开会话并标记该源不可信 |
| **MM-SEC-074** | Agent MUST NOT 因为某个源"看起来很官方"就绕过任何本地校验 |

### 7.3 恶意 Server（T3）

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-075** | Coordinator MUST 用 `server_id` 绑定结果上报；无签名或签名不符的结果 MUST 丢弃 |
| **MM-SEC-076** | Coordinator MUST 只接受**当前持有该 match reservation** 的 `server_id` 上报的结果 |
| **MM-SEC-077** | 服务器若对同一 slot group 发出两个有效租约（bug 或恶意），Coordinator MUST 在收到 `nack(already_reserved)` 时释放自己的租约，MUST NOT 重试同一名额 |

**MM-SEC-077** 值得展开：这是"服务器单租约"在 Coordinator 侧的对称义务。服务器说"我已经被占了"，Coordinator 唯一正确的反应是退让并回池——不是换一个 `match_id` 再试。否则两个 Coordinator 会陷入互相顶掉的活锁。

### 7.4 拒绝服务

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-080** | Coordinator MUST 对未鉴权端点按 IP 限流 |
| **MM-SEC-081** | Coordinator MUST 对单 IP 的并发会话数设上限（建议 64） |
| **MM-SEC-082** | Agent MUST 在源连续失败时实施退避，MUST NOT 无限重连 |
| **MM-SEC-083** | 协议 MUST NOT 要求客户端入站端口；所有连接都是出站（这是刻意的 NAT 友好设计） |

---

## 8. 封禁与共享

### 8.1 本地封禁

**MM-SEC-090**：封禁的键 MUST 是 `(coordinator_id, account_id)`。不存在"全局封禁"。

### 8.2 共享封禁列表

```json
{
  "v": 1,
  "issuer": "sha256:9f2c...",
  "issued_at_ms": 0,
  "expires_in_ms": 604800000,
  "entries": [
    { "account_id": 12345678, "steamid64": "76561198000000000", "reason": "abandon", "expires_in_ms": 86400000 }
  ],
  "sig": "base64url(...)"
}
```

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-091** | 共享列表 MUST 由签发源签名，且 MUST 带有效期 |
| **MM-SEC-092** | 消费方 MUST 只在显式订阅该签发源时采信；订阅关系属于配置，不属于协议 |
| **MM-SEC-093** | 消费方 MUST NOT 把订阅列表里的封禁转授给自己的下游（无传递性），除非再次显式订阅 |
| **MM-SEC-094** | 共享列表 MUST NOT 包含申诉处理责任；申诉只由签发源承担 |

**MM-SEC-093 的理由**：无传递性可以阻止"一个源被收买 → 全网被封"的级联。信任应该是可计算的路径，不是可继承的权限。

---

## 9. 评级护照

```json
{
  "v": 1,
  "subject": "76561198000000000",
  "mode": 8,
  "rating": { "value": 1523.4, "rd": 62.1, "vol": 0.06, "matches": 87 },
  "issuer": "sha256:9f2c...",
  "issued_at_ms": 0,
  "expires_in_ms": 2592000000,
  "sig": "base64url(...)"
}
```

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-100** | 护照 MUST 由签发源签名；消费方 MUST 校验 `issuer` 在 allowlist 内 |
| **MM-SEC-101** | 护照 MUST 带 `rd`（评级偏差）。`rd` 高表示不确定，消费方 MUST 据此放宽匹配窗口，MUST NOT 当作精确值 |
| **MM-SEC-102** | 消费方 MUST NOT 修改护照内容后再传播；要转发就转发原始字节 |
| **MM-SEC-103** | 护照 MUST NOT 被当作身份证明。它证明"某源曾说此人这个分"，不证明"此人是此人" |
| **MM-SEC-104** | 未通过任一 allowlist 源验证的玩家 MUST 按"未评级"处理，`rd` 取初始值 |

**MM-SEC-103 是关键**：护照与身份必须解耦。否则护照就成了跨源的身份系统，而身份系统没有权威根，只会变成一串互相矛盾的声明。

---

## 10. 隐私

| 编号 | 要求 |
| --- | --- |
| **MM-SEC-110** | 公开端点（`/index`、`/health`）MUST NOT 泄露任何 account id、party 成员、roster、token |
| **MM-SEC-111** | `queue.state` 的池统计 MUST 是聚合值，单个桶内少于 5 人时 MUST 只回 `"<5"` 或省略 |
| **MM-SEC-112** | 日志 MUST NOT 记录完整 token、`resume_token`、`encryption_key`；如需排查，只记录前 4 位 + 长度 |
| **MM-SEC-113** | Agent MUST NOT 把玩家 account id 发给配置之外的源 |
| **MM-SEC-114** | Coordinator MUST NOT 把某玩家的条目信息透露给同一池中的其他玩家 |

**MM-SEC-111 的理由**：小样本聚合等于个体信息。"这个桶里有 1 人正在等"配合"我知道谁在线"，就是身份泄露。

---

## 11. 合规检查表

- [ ] `coordinator_id` 由公钥派生，且在每个会话里校验（MM-SEC-010/012）
- [ ] 描述符签名验证通过，过期被拒（MM-SEC-013/015）
- [ ] `coordinator_id` 固定为初始密钥指纹，换钥不改变 id（MM-SEC-010）
- [ ] 密钥轮换走预轮换 `next_key_digest` + `rotation` 签名，无静默换钥（MM-SEC-020/021/024）
- [ ] 吊销声明与链异常都停用源并要求重新 pin（MM-SEC-026/030）
- [ ] `session.open` 带 `agent_nonce`，验证 `session_sig`（MM-SEC-027/028）
- [ ] `identity.claimed` 为真，服务端不当作事实（MM-SEC-001）
- [ ] `sv_lan` 模式在注册时声明并透传给玩家（MM-SEC-056）
- [ ] `roster_joined` 上报的是实际连接者（MM-SEC-050）
- [ ] 无 reservation 的服务器上报被丢弃（MM-SEC-076）
- [ ] 收到 `nack(already_reserved)` 时退让而非重试（MM-SEC-077）
- [ ] 公开端点无个人信息（MM-SEC-110）
- [ ] 日志不含机密（MM-SEC-112）
