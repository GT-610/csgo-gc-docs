# MM/1 一致性测试与互操作

- 状态：Draft
- 适用：全部实现者、测试者
- 上层文档：[`README.md`](README.md)

本文件是第一轮的**验收物**。规范的完成标志不是"我们的参考实现能跑"，而是"第三方照规范实现能互通"。

---

## 1. 测试哲学

| 原则 | 含义 |
| --- | --- |
| 测**可观察行为**，不测内部结构 | 不要求实现用某个状态机或某张表 |
| 每个 MUST 至少一个用例 | 用例编号引用 `MM-*` 需求编号 |
| **反例优先** | 必须被拒绝的输入比正常路径更重要。协议腐烂总是从"这个错误没被处理"开始的 |
| 断言**稳定枚举**，不断言文案 | 只检查 `code` / `reason` / `state`，不检查 `message` |
| 时间可注入 | 实现必须能让测试控制时钟与网络，否则超时类用例无法稳定 |

**MM-CONF-001**：实现 MUST 提供测试模式，允许外部注入伪造时钟与可控网络延迟。
**MM-CONF-002**：测试模式下，同一输入序列 MUST 产生同一可观察输出序列（确定性）。

**MM-CONF-002 的理由**：匹配是并发与超时交织的系统，如果不确定，失败用例无法复现，也就无法修复。

---

## 2. 档案矩阵

| 档案 | 必测分组 |
| --- | --- |
| Agent-Core | W1–W4, S1–S2, Q1–Q3, P1–P3, C1–C2 |
| Agent-Multi | 以上 + M1–M4 |
| Coordinator-Core | W1–W4, S1–S3, Q1–Q4, P1–P4, C1–C4, L1–L3, R1–R2 |
| Server-Core | W1–W4, S1–S2, L1–L4, R1–R3, X1–X2 |
| Secure-Transport | K1–K3 |
| Strict-Identity | X1–X3 |

分组编号约定：`W` 线格式、`S` 会话、`Q` 队列、`P` 报价、`C` 提交、`L` 租约、`R` 名单/结果、`M` 多源、`K` 密钥、`X` 进服。

---

## 3. 线格式（W）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **W1** | 缺 `v` 的信封 | `mm.bad_envelope` | MM-WIRE-020 |
| **W2** | `v: 2` 但路径是 `/mm/1` | `mm.bad_envelope` | MM-WIRE-020 |
| **W3** | `payload: null` | `mm.bad_envelope` | MM-WIRE-021 |
| **W4** | 信封带未定义字段 `"x": 1` | 正常处理，忽略该字段 | MM-WIRE-022 / MM-VER-001 |
| **W5** | 同一 `id` 重复发同一 payload | 返回**完全相同**的应答，副作用只发生一次 | MM-WIRE-032 |
| **W6** | 同一 `id` 改 payload | `mm.id_conflict`，且不执行 | MM-WIRE-033 |
| **W7** | 状态冲突（如接受已过期 proposal） | `200` + `ok:false` + `mm.stale` | MM-WIRE-050 |
| **W8** | 未鉴权访问 `/rpc` | `401` + `mm.unauthenticated` | MM-WIRE-050 |
| **W9** | 64 KiB + 1 字节的 payload | `413` + `mm.payload_too_large` | MM-WIRE-014 |
| **W10** | 未知 `type` | `mm.unsupported`，会话仍可用 | MM-WIRE-002 |
| **W11** | 未知事件 `type` | 被忽略，状态不变，会话存活 | MM-WIRE-003 |
| **W12** | 长轮询无事件，`timeout_ms=1000` | 约 1 s 后返回空 `events`，`cursor` 不变 | MM-WIRE-092 |
| **W13** | 长轮询有 200 条事件 | 返回首批 + `more: true`；再拉得剩余 | MM-WIRE-093 |
| **W14** | 客户端重复收到 `seq=5` | 第二次被丢弃 | MM-WIRE-027 |
| **W15** | 客户端收到 `seq` 从 5 跳到 7 | 触发完整重同步 | MM-WIRE-028 |
| **W16** | 64 位 `match_id` | JSON 中是字符串 | MM-WIRE-121 |
| **W17** | 可选字段缺失 vs `null` | 两者行为一致 | MM-WIRE-124 |
| **W18** | `expires_in_ms: 0` | 视为已过期 | MM-WIRE-112 |

---

## 4. 会话（S）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **S1** | 正常 `session.open` | 返回 `session_id`、`token`、`cursor`、`resume_token` | MM-WIRE-060 |
| **S2** | `caps` 交集 | 返回的 `caps` ⊆ 客户端声明 | MM-WIRE-061 |
| **S3** | `role=agent` 调 `server.reserve_ack` | `mm.forbidden` | MM-WIRE-062 |
| **S4** | 会话过期后发命令 | `mm.session_expired` | MM-WIRE-065 |
| **S5** | 会话过期，但 match 已 `live` | match 不被销毁 | MM-WIRE-067 |
| **S6** | 用 `resume_token` + 旧 `cursor` 重连 | 同一 `session_id`，事件从游标后续投递 | MM-WIRE-068 |
| **S7** | 用已用过的 `resume_token` | 被拒绝 | MM-SEC-035 |
| **S8** | `cursor` 超出保留窗口 | `410` + `mm.cursor_expired` | MM-WIRE-070 |
| **S9** | 两个并发长轮询 | 旧的被取消，只有一个有效 | MM-WIRE-094 |
| **S10** | 空闲 60 s 无事件 | 收到 `session.alive` | MM-WIRE-095 |

---

## 5. 队列（Q）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **Q1** | 正常 `queue.upsert` | `entry_id` + `state=queued` + TTL | MM-QUEUE-001 |
| **Q2** | 同 `party_key` 再 upsert 同内容 | 同一 `entry_id`，TTL 续期 | MM-QUEUE-010 |
| **Q3** | `size` 与 `members` 长度不符 | `mm.bad_payload` | MM-QUEUE-004 |
| **Q4** | 改 `members` 后 upsert | `mm.state_conflict`，`detail.reason=members_immutable` | MM-QUEUE-012 |
| **Q5** | 不刷新，等 TTL | 条目过期，状态 `failed`，`reason=timeout` | MM-QUEUE-003 / 023 |
| **Q6** | 对不存在的 `party_key` 离队 | **成功**（幂等） | MM-QUEUE-022 |
| **Q7** | 条目在 `matched` 时刷新 | 状态不退化为 `queued` | MM-QUEUE-006 |
| **Q8** | 等待 6 分钟无匹配 | 放宽约束或返回明确 `reason` | MM-QUEUE-007 |
| **Q9** | 条目超 `max_entries_per_session` | `mm.over_capacity` | MM-SEC-060 |
| **Q10** | 不支持的模式（如 `game=10` 未启用） | upsert 阶段即返回 `mm.unsupported` | MM-CRD-013 |

---

## 6. 报价（P）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **P1** | 无 lease 时尝试发 proposal | 实现**不发出**（内部断言/审计钩子） | MM-PROP-001 |
| **P2** | 正常 proposal | 字段完整，`expires_in_ms` ∈ [500,10000] | MM-PROP-010 |
| **P3** | roster 拆分 party | Agent 拒绝 `roster_incomplete` | MM-PROP-011 / MM-AGENT-041 |
| **P4** | roster 顺序非队伍序 | Agent 拒绝或规范化（按实现），但 9107 必须队伍序 | MM-PROP-012 / MM-AGENT-091 |
| **P5** | accept 已过期 proposal | `mm.stale`，不复活 | MM-PROP-021 |
| **P6** | 同一 party 第二次 accept | `mm.state_conflict`，名额不重复扣 | MM-PROP-022 |
| **P7** | 同一 party 并发两个未过期 proposal | 实现**不得发出** | MM-PROP-031 |
| **P8** | 未选中的 proposal | 收到 `proposal.reject`，原因在枚举内 | MM-AGENT-060 / MM-PROP-024 |
| **P9** | 未知 `reason` 值 | 被当作 `policy` 处理 | MM-PROP-024 |
| **P10** | proposal 过期 | lease 释放，party 回 `queued`，等待时间保留 | MM-PROP-030 / 032 |
| **P11** | roster 中一人拒绝 | 整局 abort，其余收到 `match.abort(roster_broken)` | MM-PROP-050 / 051 |
| **P12** | `expires_in_ms: 60000` | Agent 拒绝 `malformed` | MM-SEC-072 / MM-AGENT-040 |

---

## 7. 提交（C）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **C1** | 9/10 accept | **不发** commit；等第 10 个或超时 abort | MM-COMMIT-001 |
| **C2** | 10/10 accept | 发 10 个 commit，token 相同，`match_id` 相同 | MM-COMMIT-011 |
| **C3** | 重复 `match.commit` | 同一 `reservation_token` | MM-COMMIT-012 |
| **C4** | 发送中途连接断 | 重连后给未确认者重发同一 token | MM-COMMIT-022 |
| **C5** | commit 后超过 `join_deadline_ms` 未 `roster_joined` | `match.abort(join_timeout)` + 通知服务器 | MM-COMMIT-031 |
| **C6** | `live` 后调 `lease.release` | `mm.state_conflict` | MM-COMMIT-041 |
| **C7** | `committed` 后释放 | 接受，abort，其余 party 回 `queued` | MM-COMMIT-040 / 042 |
| **C8** | 部分玩家未连入，满员 9 | 整局取消，服务器回 `idle` | MM-ROSTER-030 / 031 |

---

## 8. 租约（L）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **L1** | 向 `idle` 组发 reserve | ACK，状态 `reserved` | MM-LEASE-021 |
| **L2** | 向 `reserved` 组发第二个 reserve（**不同 Coordinator**） | `nack(already_reserved)` | MM-LEASE-020 / 023 |
| **L3** | 重复同一 `(match_id, token)` reserve | 同一 ACK，TTL 不重置 | MM-LEASE-022 |
| **L4** | 租约到期无续约 | 释放，`reason=lease_expired`，状态回 `idle` | MM-LEASE-041 |
| **L5** | Coordinator 收到 `already_reserved` | 释放自己的租约，**不重试**同一组 | MM-CRD-022 / MM-SEC-077 |
| **L6** | 服务器心跳丢失 3 次 | Coordinator 标记 `dead`，释放其 lease | MM-CRD-024 |
| **L7** | 重复释放 | 成功（幂等） | MM-CRD-025 / MM-LEASE-042 |
| **L8** | `live` 状态下释放 | 不踢玩家 | MM-LEASE-044 |
| **L9** | 申请 60000 ms 租约，服务器只批 30000 | ACK 返回 30000；Coordinator 缩短 deadline 或续约 | MM-MSG-060 / 061 |
| **L10** | 申请 200000 ms（超上界） | `nack(stale)`，不裁剪 | MM-MSG-054 |

**L2 是整份规范最重要的负向用例。** 它验证"多对多但不互联"不会导致重复占用。任何实现若在此失败，协议的核心立论就不成立。

---

## 9. 名单与结果（R）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **R1** | 正常进服 | `roster_joined` 上报**实际** account id | MM-ROSTER-020 / MM-SEC-050 |
| **R2** | roster 外的人连入（严格模式） | 被拒绝，原因可见 | MM-ROSTER-040 / MM-SEC-051 |
| **R3** | roster 外的人连入（宽松模式） | 放行，出现在 `unverified[]` | MM-ROSTER-022 / MM-SEC-052 |
| **R4** | 正常结束 | 30 s 内 `server.result`，签名有效 | MM-RESULT-001 / 010 |
| **R5** | 无签名结果 | Coordinator 丢弃 | MM-RESULT-014 |
| **R6** | 非当前租约持有者上报 | Coordinator 丢弃 | MM-SEC-076 |
| **R7** | 同一 `match_id` 重复上报同比分 | 接受，幂等 | MM-RESULT-013 |
| **R8** | 同一 `match_id` 重复上报**不同**比分 | 不覆盖已结算结果 | MM-RESULT-013 |
| **R9** | 玩家断线超 120 s | `abandoned: true`，match 标 `degraded` | MM-RESULT-020 / 021 |
| **R10** | 全队断线 | `aborted: true`，`abort_reason=team_abandon` | MM-RESULT-022 |

---

## 10. 多源（M）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **M1** | 两源同时发 proposal | 仲裁窗口内选一个，另一个 `reject(commit_elsewhere)` | MM-AGENT-030 / 060 |
| **M2** | 已 accept A，B 的 commit 先到 | 拒绝 B（`commit_pending`），A 正常提交 | MM-AGENT-010 |
| **M3** | `all` 模式，两源都凑齐同一批人 | 所有 Agent 按共识键收敛到同一源 | MM-AGENT-022 |
| **M4** | `fallback` 模式，primary 掉线 | 自动提升到次级源 | MM-AGENT-025 |
| **M5** | 源列表为空 | 禁用匹配并在 UI 说明 | MM-AGENT-121 |
| **M8** | `mm/1` 会话的 `caps` 中出现 `mm.cap.federation` | 被忽略，不发任何 peer 消息 | MM-CAP-003 |
| **M9** | `fallback`，primary 60 s 无果 | 迁到次级源：先在旧源 leave，再在新源 upsert | MM-AGENT-027 / 029 |
| **M10** | `fallback`，primary 断线 30 s | 立即提升，不等满 T | MM-AGENT-028 |
| **M11** | `fallback` 迁移时新源入队失败 | 保持旧源条目，不两头都退 | MM-AGENT-029 |
| **M12** | `shadow`，primary 有有效 proposal | 拒绝次级源的 proposal（带 penalty 后不选中） | MM-AGENT-031a / 031b |
| **M6** | 单源每秒发 5 个 proposal | Agent 限流，超限断开会话并标记 | MM-SEC-073 |
| **M7** | 两个源同时发同一 `match_id` 的 proposal | 第二次被 `reject(stale)` | MM-AGENT-046 |

**M3 是 `all` 模式的活性证明。** 如果两个 Agent 配置不同就分裂投票，`all` 就不该被启用。这个用例必须真机跑，不能只做单元测试。

**哪些 M 用例已由 `sim.mjs` 自动覆盖**：`S10 multi-source agent` 直接执行 M2（持 commit 时拒绝竞争 proposal）、M9（迁移时先 leave 再 upsert，且 `reason = "source_switch"`）、M3 的偏好键部分（共识键与本地优先级不一致，且不依赖输入顺序）。这三条是多源"不靠散文保证"的最低限度。

M1/M4/M10/M11/M12 依赖真实网络时序与源健康度，仍属真机用例。**M3 的真机部分仍未覆盖**——`sim.mjs` 只证明了偏好键本身是与顺序无关的全序，没有证明两个**真实** Agent 在配置不同时真的收敛。这条不能算作已通过。

**迟到 commit 的验收（`sim.mjs` S11）**：S11 覆盖两条此前只在散文里成立的规则——`Committing` 的等待上限取自 proposal 剩余 TTL（`MM-AGENT-016`），以及任何状态下不匹配的 `match.commit` 必须回 `lease.release(not_committed)` 且不被应用（`MM-AGENT-017`、`MM-SM-022`）。它的价值在于：状态机表原先把这些情况标为"不可能"，而 9102 竞态与超时都能让它们真实发生。

---

## 11. 密钥与身份（K）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **K1** | `coordinator_id` 与配置 `pubkey` 不符 | Agent 中止连接并提示 | MM-SEC-018 |
| **K2** | 描述符签名被篡改 | Agent 拒绝 | MM-SEC-013 / 014 |
| **K3** | 描述符过期 | Agent 拒绝（或标"离线"用缓存） | MM-SEC-015 |
| **K4** | 密钥轮换：新 `current_key` 指纹等于上一份 `next_key_digest`，`seq+1`，带 `rotation` | 平滑过渡，`coordinator_id` 不变 | MM-SEC-020 / 024 |
| **K5** | 新 `current_key` 不匹配已承诺的 `next_key_digest`（模拟私钥泄露后的换主） | 拒绝换钥，源保持旧链 | MM-SEC-021 / 025 |
| **K7** | 源发布合法吊销声明 | Agent 停用源、断开会话、要求重新 pin | MM-SEC-026 |
| **K8** | 同一 `seq` 出现两把密钥 / `seq` 回退 | 视为泄露证据，停用源 | MM-SEC-030 |
| **K9** | 冒充者原样转发真描述符，但无法对 `agent_nonce` 签名 | Agent 中止会话 | MM-SEC-012 / 027 / 028 |
| **K6** | 伪造 `account_id` 入队 | 允许（L1），进服时被核对 | MM-SEC-001 / 050 |

---

## 12. 进服（X）

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **X1** | `sv_lan 1` 下 roster 内玩家连入 | 成功 | MM-ROSTER-010 |
| **X2** | 缺 `account_ids` 的 9106 | 服务器拒绝所有连接（已知坑） | `server.md` §5 |
| **X3** | `sv_lan 0` 且 cookie 未处理 | 实现**不得**宣称支持 Strict-Identity | MM-ROSTER-011 |
| **X4** | 9107 后超过 `join_deadline_ms + 10 s` 未进服 | Agent 发 `lease.release`，回 `queued` | MM-AGENT-105 / 107 |
| **X5** | 9107 的 `draft` 传数组 | 选图界面不出现（已知坑，应传对象） | MM-AGENT-090 |
| **X6** | 服务器会话建立后 | 命令走 `/rpc`、事件走 `/events` 长轮询常开 | MM-SRV-002 / 003 |
| **X7** | 服务器长轮询断开 35 s | 心跳上报 `state=unreachable`，但进行中的对局不受影响 | MM-SRV-004 |
| **X8** | 服务器长轮询断开 35 s，Coordinator 侧 | 该服务器从可租用索引移除，不再发 `server.reserve` | MM-SRV-005 |

---

## 12.1 状态机（SM）

矩阵本身是可测的：给定状态 + 消息，断言结果。这组用例**不需要网络**，是夹具最容易覆盖的部分，也是第三方实现最先应该跑通的。

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **SM1** | Agent 处于 `Idle`，收到 `proposal` | 回 `proposal.reject(policy)`，状态不变 | MM-SM-020 |
| **SM2** | Agent 处于 `Live`，收到 9102 | 拒绝，对局不受影响 | MM-SM-010 |
| **SM3** | Agent 处于 `Handoff`，收到 9102 | 先发 `lease.release` 再回 `Idle` | MM-SM-011 |
| **SM4** | Agent 处于 `Queued`，再收一次 9101 | 幂等忽略，等待时间不变 | MM-SM-012 |
| **SM5** | Agent 处于 `ProposalPending`，窗口内收到第二个 proposal | 两者都进候选集一起评分 | MM-AGENT-031 |
| **SM6** | Agent 处于 `Committing`，收到 `proposal` | `reject(commit_pending)` | MM-SM-021 |
| **SM7** | Agent 处于 `Committing`，commit 3 s 未到 | 清候选 → `Queued`，发 9104 `matchmaking=3` | MM-SM-030 |
| **SM8** | Agent 处于任意态收 9102 | 清理顺序：清 `m_commit` → reject → leave → release → 9104 `0` | MM-SM-033 |
| **SM9** | 条目 `queued`，`queue.upsert` 改成员 | `mm.state_conflict` + `detail.reason=members_immutable` | MM-SM-040 |
| **SM10** | 条目 `failed` 后同 `party_key` 再 upsert | 创建**新** `entry_id` | MM-SM-041 |
| **SM11** | `live` 条目收到 `queue.leave` | 接受但只记日志，对局继续 | MM-SM-042 |
| **SM12** | slot_group `reserved`，收到相同 `(match_id, token)` 的 reserve | 视为续约：重置 TTL，**不**重新仲裁 | MM-SM-061 |
| **SM13** | slot_group `reserved`，收到不同 token 的 reserve | `nack(already_reserved)` | MM-SM-060 |
| **SM14** | slot_group `live`，收到 `server.result` | 状态回 `idle` | MM-SM-062 |
| **SM15** | match `ended` 后又收到 `server.result`（不同比分） | 忽略，不覆盖已结算结果 | MM-SM-052 |
| **SM16** | match 处于 `packed`/`leased`/`proposed`/`committing`/`committed`，服务器心跳超时 | `aborted(server_lost)`，释放全部资源 | MM-SM-051 |
| **SM17** | Agent `Handoff`，但 Coordinator 已把该 match 置终止态 | Agent 主动回 `Queued` | MM-SM-072 |
| **SM18** | 三方状态不一致（Agent `Queued` / 条目 `queued` / 组 `idle`） | 不纠正，靠 TTL 收敛 | MM-SM-071 |
| **SM19** | Agent `ProposalPending`，窗口内只有一个**不合法** proposal | 退回 `Queued`，并对其发 `proposal.reject` | MM-SM-034 |
| **SM20** | 条目 `matched`，收到该 party 的 `proposal.reject` | 条目**立即**回 `queued`，不等 TTL | MM-SM-035 |
| **SM21** | 条目 `matched` 或 `committed`，match 被 abort | 条目回 `queued`，其余 party 不滞留在 `matched` | MM-PROP-053 / MM-COMMIT-042 |
| **SM22** | slot_group `reserved`，收到持有租约的 Coordinator 的 `server.release` | 状态回 `idle` | MM-SM-067 / MM-LEASE-040 |
| **SM23** | slot_group `reserved`，租约 TTL 到期且无 `server.release` 到达 | 自行回 `idle`，不永久停留 | MM-SM-067 / MM-LEASE-041 |
| **SM24** | slot_group `live`，收到 `server.release` 或租约到期 | **忽略**，不踢出已连入玩家 | MM-SM-068 / MM-LEASE-044 |
| **SM25** | Agent `Live`，收到 `match.ended(completed)` | 回 `Idle`，清 `m_commit`，下一次 9101 被接受 | MM-MSG-070 / MM-COMMIT-036 |
| **SM26** | match `live`，服务器心跳超时 | **忽略**，保持 `live` 直到 `server.result` 或 `expires_in_ms` | MM-SM-051 / ADR-017 |
| **SM27** | match `committed` 或 `live`，`expires_in_ms` 耗尽 | `aborted(match_expired)`，无独立 `expired` 状态 | MM-COMMIT-034 / MM-SM-055 |

**SM21–SM27 是"能跑完一整局"的最小回归集**：它们覆盖了四处曾让协议无法收敛的缺口（条目不复位、名额组不释放、Agent 不退出 `live`、`live` 阶段误 abort）。`sim.mjs` 的 S1/S4/S5/S8 场景直接驱动同一批边。

**SM12 必须做回归测试**：把"相同 token 的续约"当成新请求的实现会表现成"续约把自己拒了"，而这个 bug 只在玩家分批连入、租约需要延长时才暴露——单人对局测不出来。

**SM8 的顺序断言方式**：夹具按顺序记录出站消息，断言序列为 `reject* → leave* → release → 9104(0)`。只断言"都发了"不足以发现顺序错误。

---

## 12.2 版本协商（V）

主版本迁移是长期可维护性的核心。这组用例验证"源升级到 mm/2 后，v1 Agent 不会直接卡死"。

| 用例 | 输入 | 期望 | 需求 |
| --- | --- | --- | --- |
| **V1** | `GET /mm/versions` | 返回 `supported` / `preferred` / `deprecated`，无鉴权 | MM-WIRE-004 / 005 |
| **V2** | Agent 请求已移除的 `/mm/1/rpc`（源只支持 2） | `404` 或 `mm.unsupported_version`；Agent 重拉 `/mm/versions` 并用 `/mm/2` 重连成功 | MM-WIRE-007 |
| **V3** | `deprecated` 中的版本 | 仍然完整可用，直到 `sunset_ms` | MM-WIRE-008 |
| **V4** | `sunset_ms` 到期后请求该版本 | `410` + `mm.unsupported_version`，且 `supported` 已不含它 | MM-WIRE-009 |
| **V5** | Agent 已连接，源 6 小时后新增 mm/2 | Agent 按周期重拉，`preferred` 变为 2，下次重连使用 2 | MM-WIRE-006 |

**V2 是最关键的一条**：它验证"升级不需要通知每个玩家"。没有 `/mm/versions`，主版本迁移在社区部署里等于让所有老客户端失效。

---
## 13. 互操作套件

第三方实现通过以下步骤获得"可互操作"声明：

1. **跑通 Core 档案**：用本仓库提供的测试夹具（伪造对端）跑完对应分组的全部用例。
2. **交叉验证**：与参考实现（或另一第三方实现）完成一次真机对局。
3. **提交报告**：记录实现名、版本、通过的档案、失败的用例（允许有已知失败，但必须列出）。

**MM-CONF-010**：互操作声明 MUST 列出通过的档案与已知偏差，MUST NOT 只写"兼容 mm/1"。
**MM-CONF-011**：已知偏差 MUST 引用需求编号，便于他人判断影响面。

---

## 14. 测试夹具

| 夹具 | 作用 |
| --- | --- |
| `fake_coordinator` | 按脚本发 proposal/commit/abort，可控延迟与错误 |
| `fake_agent` | 按脚本 accept/reject，可模拟超时与断线 |
| `fake_server` | 按脚本 ACK/NACK，可模拟 `already_reserved` 竞争 |
| `fake_clock` | 注入时间，验证 TTL 与超时 |
| `fake_net` | 注入丢包、延迟、断连、乱序 |

**MM-CONF-020**：夹具 MUST 能构造"两个 Coordinator 同时向同一服务器要租约"的场景（用例 L2）。
**MM-CONF-021**：夹具 MUST 能构造"10 个 Agent 分属两源、优先级不一致"的场景（用例 M3）。

---

## 15. CI 校验

**可执行的检查已落地**，不再只是"建议的检查"：

| 脚本 | 作用 |
| --- | --- |
| `all-checks.mjs` | 一次跑完下面六组，任一失败即非零退出 |
| `check.mjs` | 文档 ↔ registry 一致性、需求覆盖双向校验、不变量执行条款、时限阶梯、端到端样例 TTL 自洽 |
| `schema-check.mjs` | `schema.json` ↔ `registry.json` ↔ `messages.md` 三方一致（含嵌套字段） |
| `vectors.mjs` | 73 条 payload 测试向量，含正例、反例、未知字段容错与未知枚举降级 |
| `statemachine.json` | 220 条状态转移的机器可读表 |
| `sm-check.mjs` | 状态机表 ↔ 正文矩阵逐格比对、完整性、可达性、终止态 |
| `sm-vectors.mjs` | 97 项状态机行为断言：happy path、失败路径、不变量 |
| `sim.mjs` | 确定性全链路模拟：11 个场景（完整 10 人对局 + 8 条失败/竞态/沉默路径 + 1 条多源路径 + 1 条迟到 commit 路径），断言 INV-1/2/3/6/8 与"无角色永久停留" |

**为什么需要 `sim.mjs`**：前面几组各自检查"文档彼此一致""单条消息合法""单个转移正确"，但没有一组回答"一整局到底跑不跑得完"。这一层的失败形态是死锁——某个 party 永远停在 `matched`、某个 `slot_group` 永远停在 `reserved`、Agent 打完一局永远回不到 `Idle`——每个单点都"正确"，合起来却卡死。`sim.mjs` 把四个角色一起驱动并断言收敛，是唯一能发现这类问题的检查。

`validate.mjs` 是零依赖校验器，只实现 `schema.json` 用到的关键字。第三方可以直接复制它获得与本规范相同的判定结果——**如果一致性取决于你装了哪个校验库，那就不是一致性**。

`registry.json` 与文档必须一致。建议的检查：

| 检查 | 失败含义 |
| --- | --- |
| 每个 `messages[].type` 在各角色文档中出现 | 消息定义了但没写语义 |
| 每个文档出现的 `mm.*` 错误码都在 `errors[]` | 用了未注册的错误码 |
| 每个 `MM-*` 需求编号在 `conformance.md` 至少被引用一次 | 有 MUST 没有测试 |
| 每个 `MM-*` 编号唯一且未被复用 | 编号冲突 |
| `capabilities[].name` 全局唯一 | 能力命名冲突 |

**MM-CONF-030**：CI MUST 在规范变更时运行上述检查；失败阻断合并。

---

## 16. 完成判据

规范可以从 Draft 转 Frozen，当且仅当：

- [ ] W/S/Q/P/C/L/R/M/K/X 全部分组有用例，且每条 MUST 至少被一个用例覆盖
- [ ] 至少一个**非参考实现**通过 Coordinator-Core
- [ ] 至少一个 Agent 实现在另一个 Coordinator 上完成端到端 10 人对局
- [ ] L2（双 Coordinator 争同一服务器）与 M3（`all` 模式收敛）在真机通过
- [ ] `registry.json` 与文档 CI 校验通过
- [ ] `decisions.md` 无未关闭项
