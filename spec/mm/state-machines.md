# MM/1 状态机与事件矩阵

- 状态：Draft
- 适用：全部角色
- 上层文档：[`README.md`](README.md)、[`messages.md`](messages.md)

前面各文档分别定义了**状态**（有哪些）和**消息**（能发什么）。缺的是两者之交：**在某状态下收到某消息，必须做什么。**

这不是细枝末节。三方实现最容易分叉的地方就是这里——`Idle` 收到 proposal 该拒绝还是该忽略？`Live` 收到 proposal 该回什么？`Cooldown` 收到 9101 该排队还是该拒绝？规范不写，每个实现就会给出自己的答案，然后互操作时对不上。

本文用三张矩阵把这件事钉死。矩阵是**规范**，不是示例。

---

## 0. 通用规则

在进入矩阵之前，有四条规则对所有角色、所有状态生效。它们优先于矩阵中的具体格子。

| 编号 | 要求 |
| --- | --- |
| **MM-SM-001** | 收到**未知 `type` 的命令** MUST 回 `mm.unsupported`，会话保持，状态不变（`MM-VER-002`） |
| **MM-SM-002** | 收到**未知 `type` 的事件** MUST 静默忽略，状态不变（`MM-VER-003`） |
| **MM-SM-003** | 收到**已知但当前状态不允许**的命令 MUST 回 `mm.state_conflict`，`detail.state` 给出实际状态；MUST NOT 静默丢弃，MUST NOT 改变状态 |
| **MM-SM-004** | 收到**已知但当前状态无意义**的事件 MUST 记录日志后忽略，MUST NOT 因此改变状态或断开连接 |

**MM-SM-003 与 MM-SM-004 的区别**：命令是对方在要求你做一件事，必须给明确答复；事件是对方在通知你一件事，你没法"拒绝"一个已经发生的事实。把两者混为一谈会导致要么该报错的地方静默、要么该忽略的地方报错。

矩阵图例：

| 记号 | 含义 |
| --- | --- |
| **执行** | 正常处理，按该消息的定义改变状态 |
| **新建条目** | 为同一 `party_key` 创建**新**实例（`new_entry_id`）；当前条目保持终止态不变 |
| **拒绝 `xxx`** | 回 `mm.state_conflict`，`detail.reason = xxx` |
| **忽略** | 记录日志，不改变状态，不回复 |
| **不可能** | 该消息在此状态下不应出现；收到即说明对端有 bug，处理后记异常 |
| **🚫** | 禁止发送——发送方的状态机保证不会发出 |

**"新建条目"为什么必须单独占一格**：它不是 `执行`（旧条目的状态没变），也不是 `忽略`（请求是合法的，必须产生一个新条目）。如果把它写成 `执行 → queued`，就变成"复活旧条目"，违反 `MM-SM-041`；如果写成 `忽略`，玩家点"再排一次"会什么都没发生。这个区分在 `statemachine.json` 里用 `action: "new_entry"` 表达。

---

## 1. Agent 状态机

### 1.1 状态

| 状态 | 含义 | 是否持有 `m_commit` |
| --- | --- | --- |
| `Idle` | 未匹配 | 否 |
| `Joining` | 已收到 9101，正在向各源建队列 | 否 |
| `Queued` | 至少一个源已接受，正在等 proposal | 否 |
| `ProposalPending` | 收到 proposal，正在仲裁窗口内 | 否 |
| `Committing` | 已发 accept，等 commit | 是（候选） |
| `Reserved` | 已收到 commit，正在发 9107 | 是 |
| `Handoff` | 9107 已发，等服务器确认 | 是 |
| `Live` | 服务器确认全员到齐 | 是 |
| `Cooldown` | 刚失败，暂不排队 | 否 |

**`m_commit` 的三态**：否 / 候选 / 是。`Committing` 时是"候选"——已承诺但未成立。这个区分很重要：候选态可以被 commit 超时清掉，成立态只能被 `match.abort` 或 9102 清掉（`MM-AGENT-015`）。

### 1.2 矩阵：9101 / 9102（客户端消息）

| 当前状态 | 9101 Start | 9102 Stop |
| --- | --- | --- |
| `Idle` | **执行** → `Joining` | 忽略（无队列可停） |
| `Joining` | 拒绝（已有在途开始） | **执行** → `Idle` |
| `Queued` | 忽略（已在队列，视为幂等重复） | **执行** → `Idle` |
| `ProposalPending` | 忽略 | **执行** → `Idle` |
| `Committing` | 忽略 | **执行** → `Idle`，放弃候选 |
| `Reserved` | 忽略 | **执行** → `Idle` |
| `Handoff` | 忽略 | **执行** → `Idle`，发 `lease_release` |
| `Live` | 忽略 | **拒绝**（对局已开始，退出走游戏内） |
| `Cooldown` | **执行** → `Joining`（用户可提前重试） | 忽略 |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-010** | `Live` 状态下收到 9102 MUST 拒绝，MUST NOT 中断已开始的对局（`MM-COMMIT-041` 的客户端侧对应） |
| **MM-SM-011** | `Handoff` 状态收到 9102 MUST 先发 `lease.release` 再回 `Idle`，MUST NOT 直接丢弃 |
| **MM-SM-012** | 9101 在 `Queued` 及之后的状态收到时 MUST 视为幂等重复，MUST NOT 重置等待时间 |

**为什么 9101 大多"忽略"而不是"拒绝"**：9101 是客户端 UI 驱动的，玩家可能因 UI 状态刷新而重复触发。对它报错会把正常操作变成错误提示。而 9102 是明确的用户意图，必须执行。

### 1.3 矩阵：Coordinator 事件

| 当前状态 | `proposal` | `match.commit` | `match.abort` | `match.live` | `match.expiring` | `queue.state` |
| --- | --- | --- | --- | --- | --- | --- |
| `Idle` | **拒绝** `policy` | **执行**：`lease.release`(`not_committed`)，状态不变 | 忽略 | 忽略 | 忽略 | 忽略 |
| `Joining` | 忽略（尚未入队，等入队后重发） | **执行**：`lease.release`(`not_committed`)，状态不变 | 忽略 | 忽略 | 忽略 | 更新进度 |
| `Queued` | **执行** → `ProposalPending` | **执行**：`lease.release`(`not_committed`)，状态不变 | 忽略 | 忽略 | 忽略 | 更新位置 |
| `ProposalPending` | **执行**（加入候选集） | **执行**：`lease.release`(`not_committed`)，状态不变 | 忽略 | 忽略 | 忽略 | 更新位置 |
| `Committing` | **拒绝** `commit_pending` | **执行**（须 `(match_id, proposal_id)` 等于候选）→ `Reserved`；不符则 `lease.release`(`not_committed`)，留在 `Committing` | **执行** → `Queued`，清候选 | 忽略 | 忽略 | 忽略 |
| `Reserved` | **拒绝** `commit_pending` | **执行**（幂等，回同一 token） | **执行** → `Queued` | 忽略 | 忽略 | 忽略 |
| `Handoff` | **拒绝** `commit_pending` | 忽略（已处理过） | **执行** → `Queued` | **执行** → `Live` | 忽略 | 忽略 |
| `Live` | **拒绝** `commit_pending` | 忽略 | **执行** → `Cooldown` | 忽略（幂等） | 提示玩家 | 忽略 |
| `Cooldown` | **拒绝** `policy` | **执行**：`lease.release`(`not_committed`)，状态不变 | 忽略 | 忽略 | 忽略 | 忽略 |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-020** | `Idle` / `Cooldown` 状态收到 `proposal` MUST 回 `proposal.reject`（`reason = "policy"`），MUST NOT 静默丢弃（`MM-AGENT-060`） |
| **MM-SM-021** | `Committing` / `Reserved` / `Handoff` / `Live` 状态收到 `proposal` MUST 回 `proposal.reject`（`reason = "commit_pending"`） |
| **MM-SM-022** | `match.commit` 的 `(match_id, proposal_id)` MUST 等于该 Agent 当前 `m_commit` 的候选才可被应用。相等且状态为 `Committing` 时 → `Reserved`；相等且已在 `Reserved`/`Handoff` 时为幂等重放。**不相等时（含 `Idle` / `Queued` / `Cooldown` 等没有候选的状态）：MUST 立即向该源发 `lease.release`(`reason = "not_committed"`)，MUST NOT 应用该 commit，MUST NOT 改变本地状态** |
| **MM-SM-023** | `match.abort` 在任何持有 `m_commit` 的状态都必须被处理；在 `Live` 收到 MUST → `Cooldown` 并提示玩家对局已中止 |
| **MM-SM-024** | `match.live` 在非 `Handoff` 状态收到时 MUST 忽略（它只用于 `Handoff` → `Live`） |
| **MM-SM-025** | `queue.state` 在 `Queued` 之后的状态收到时 MAY 只更新展示信息，MUST NOT 影响状态机 |

**`ProposalPending` 收到第二个 proposal 是"执行"而不是"拒绝"**：这正是多源仲裁的用途——窗口内收到的所有 proposal 一起评分（`MM-AGENT-031`）。只有过了窗口、选定之后才拒绝其余的。

**为什么 `Joining` 忽略 proposal**：源可能在 `queue.upsert` 的应答回来之前就发了 proposal（时序上合法）。此时 Agent 还没建立条目上下文，无法校验 roster 完整性。忽略它，并在入队完成后依赖源的重发——这由 `MM-PROP-002` 的反面保证：源不会重复发同一 `(match_id, party_key)`，所以这里"忽略"实际上意味着"该 proposal 作废，源会因 TTL 过期而重来"。这是有意的取舍：宁可浪费一个 proposal TTL，不在无上下文时做决定。

### 1.4 矩阵：超时

| 当前状态 | 触发的超时 | 动作 |
| --- | --- | --- |
| `Joining` | 5 s 未有任何源接受 | → `Cooldown`，向用户报告"全部源不可用" |
| `ProposalPending` | 仲裁窗口结束 | 有合法候选 → `Committing`；无 → `Queued` |
| `Committing` | 剩余 proposal TTL + `commit_timeout_ms` 未收到 commit | 清 `m_commit` 候选 → `Queued`，回 9104 `matchmaking=3`（`MM-AGENT-016`） |
| `Reserved` | 1 s 内未发出 9107 | 视为内部错误 → `Queued`，清 `m_commit`，记异常 |
| `Handoff` | `join_deadline_ms + handoff_grace_ms` | 发 `lease.release` → `Queued`（冷却 30 s 后再入队） |
| `Live` | 无超时；对局结束由 `match.ended` 收尾（`MM-MSG-070`） | → `Idle`，清 `m_commit` |
| `Cooldown` | 冷却结束 | → `Idle` |

#### 一个容易漏掉的因果：Agent 回队列时条目还在 `matched`

Agent 从 `ProposalPending` 退回 `Queued`（窗口内没有合法 proposal）时，Coordinator 侧那个条目**不会自动回到 `queued`**——它仍在 `matched`，等着这个 Agent 的 accept 或 reject，直到 proposal TTL 到期。

两条路径都能收敛，但代价不同：

| 做法 | 收敛时间 | 问题 |
| --- | --- | --- |
| 靠 proposal TTL 自然过期 | 最多 proposal_ttl_ms（默认 5 s） | 这段时间里该 party 无法被组进其他局 |
| Agent 主动发 `proposal.reject(stale)` | 立即 | 需要 Agent 在"窗口内无合法候选"时也发拒绝 |

**MM-SM-034**：`ProposalPending` 因窗口内无合法候选而退回 `Queued` 时，Agent MUST 对窗口内收到的每个 proposal 发 `proposal.reject`，`reason = "stale"`（若已过期）或 `"policy"`（若不合本地策略）。

**MM-SM-035**：Coordinator 收到某 party 的 `proposal.reject` 后 MUST 立即把该 party 的条目从 `matched` 退回 `queued`，MUST NOT 等 TTL 到期（`MM-PROP-050` 的粒度补充）。

**为什么值得单列**：`MM-AGENT-060` 已经要求"每个未选中的 proposal 都要拒绝"，但那条写的是**选定之后**的场景。这里说的是**一个都没选**的场景——容易被认为是"没有选中就没有拒绝对象"而跳过。规范必须把这个空集情况写明，否则实现会在这里静默地浪费一个 proposal TTL。

这两条合起来把"浪费"从 3 秒降到一次往返。

| 编号 | 要求 |
| --- | --- |
| **MM-SM-030** | `Committing` 超时清空候选后 MUST 回 9104 `matchmaking=3`（BackToSearching），MUST NOT 直接回 `1` 或 `0` |
| **MM-SM-031** | `Handoff` 超时 MUST 进入 30 s 冷却（`MM-AGENT-106`），MUST NOT 立即重新入队 |
| **MM-SM-032** | 任何状态进入 `Cooldown` 时 MUST 清空 `m_commit` |

**`matchmaking=3` 的用途**：玩家 UI 从"已确认"退回"搜索中"，比闪回 `1`（Joined）再跳到 `2`（Searching）更平滑，也更符合事实——他确实还在搜索。

### 1.5 停止时的清理顺序

**MM-SM-033**：从任何状态进入 `Idle` 或 `Cooldown` 时，清理 MUST 按此顺序执行：

```
1. 清 m_commit（若持有）
2. 对每个持有 proposal 的源发 proposal.reject(stale)   // 有则发
3. 对每个已入队的源发 queue.leave(reason)
4. 若持有 lease 则发 lease.release
5. 回 9104 matchmaking=0
6. 转换状态
```

**为什么顺序固定**：先清本地状态再做网络动作，保证即使在步骤 2–4 中途崩溃，本地也不会残留"以为还在排队"的状态。反过来（先发再清）会在发送失败时留下悬挂条目。

---

## 2. Coordinator 状态机

### 2.1 状态

| 状态 | 含义 |
| --- | --- |
| `queued` | 条目在池中等待 |
| `matched` | 已发出 proposal，等 accept |
| `committed` | 已收齐 accept，已发 commit |
| `live` | 服务器确认全员到齐 |
| `failed` | 终止：未能成局 |
| `cancelled` | 终止：被取消 |

`failed` 与 `cancelled` 的区别：前者是"努力过但没成"（`no_server` 等），后者是"主动放弃"（玩家取消、`session.close`）。运维看这两个终态的比例就能判断池子健康度。

### 2.2 矩阵：Agent 命令对条目的影响

| 条目状态 | `queue.upsert`（同参） | `queue.upsert`（改成员） | `queue.leave` | `proposal.accept` | `proposal.reject` | `lease.release` | `match.ended` |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `queued` | 续期 | **拒绝** `members_immutable` | → 删除条目 | **拒绝** `stale` | 忽略 | 忽略 | 忽略 |
| `matched` | 续期，状态不变 | **拒绝** | → `cancelled`，废弃 roster | 记录 accept | **执行** → `queued`，废弃 roster（`MM-SM-035`） | 忽略 | 忽略 |
| `committed` | 续期，状态不变 | **拒绝** | 接受，但必须 abort match | 忽略（已处理） | 忽略 | 若 match 未 live → abort | **执行** → `queued` |
| `live` | 忽略（对局已开始） | **拒绝** | 接受但只记日志 | 忽略 | 忽略 | **拒绝** `state_conflict` | **执行** → `queued` |
| `failed` | **新建条目** | **新建条目** | 幂等成功 | 拒绝 `stale` | 忽略 | 忽略 | 忽略 |
| `cancelled` | **新建条目** | **新建条目** | 幂等成功 | 拒绝 `stale` | 忽略 | 忽略 | 忽略 |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-040** | `queue.upsert` 改变 `members` 时 MUST 回 `mm.state_conflict`，`detail.reason = "members_immutable"`（`MM-QUEUE-012`） |
| **MM-SM-041** | 对 `failed` / `cancelled` 状态的 `party_key` 再次 `queue.upsert` MUST 创建**新**条目，MUST NOT 复活旧条目 |
| **MM-SM-042** | `live` 状态下的 `queue.leave` MUST 被接受但只记录，MUST NOT 中断对局（与 `MM-SM-010` 对应） |
| **MM-SM-043** | 对已删除条目的 `queue.leave` MUST 返回成功（幂等，`MM-QUEUE-022`） |

### 2.3 矩阵：服务器事件对 match 的影响

| match 状态 | `server.reserve_ack(ok)` | `server.reserve_ack(nack)` | `server.roster_joined` | `server.result` | 心跳超时 |
| --- | --- | --- | --- | --- | --- |
| `packed` | **执行** → `leased` | **执行** → `aborted` | 忽略 | 忽略 | 忽略 |
| `leased` | 忽略（幂等，已处理） | **不可能** | 忽略 | 忽略 | → `aborted(server_lost)` |
| `proposed` | 忽略 | **不可能** | 忽略 | 忽略 | → `aborted(server_lost)`，废弃 roster |
| `committing` | 忽略 | **不可能** | 忽略 | 忽略 | → `aborted(server_lost)`，通知已 accept 者 |
| `committed` | 忽略 | **不可能** | 部分到达：记进度 | 忽略（过早） | → `aborted(server_lost)` |
| `live` | 忽略 | **不可能** | 全到：→ `live` | **执行** → `ended` | 忽略（**不取消已开局的比赛**，ADR-017 / `MM-SRV-032`） |
| `ended` / `aborted` | 忽略 | 忽略 | 忽略（幂等） | **忽略**（已结算，`MM-RESULT-013`） | 忽略 |

> **`live` 行的心跳超时是 `忽略`，不是 `aborted`**：Coordinator 只是失去对服务器的观测，服务器仍持有租约、仍在打（`MM-SRV-032`、`ADR-017`）。把已开局的比赛取消会让玩家的整局评级凭空消失。整局超时由 `expires_in_ms` 耗尽（`MM-COMMIT-034`）单独处理，与心跳无关。

| 编号 | 要求 |
| --- | --- |
| **MM-SM-050** | `server.reserve_ack(ok)` 只能在 `packed` 状态被接受，其余状态 MUST 忽略（幂等） |
| **MM-SM-051** | **未进入 `live`** 的任何非终止状态，服务器心跳超时 MUST 导致 `aborted(server_lost)`，并释放该 match 占用的全部资源 |
| **MM-SM-052** | 终止态收到 `server.result` MUST 忽略，MUST NOT 覆盖已结算结果（`MM-RESULT-013`） |
| **MM-SM-053** | 终止态的 match MUST 拒绝任何进一步的 `proposal.accept` / `lease.release`，回 `mm.state_conflict` |

### 2.4 match 状态转移

| 从 | 事件 | 到 |
| --- | --- | --- |
| `packed` | 收到 `reserve_ack(ok)` | `leased` |
| `packed` | 收到 `reserve_ack(nack)` | `aborted` |
| `leased` | 发出首条 proposal | `proposed` |
| `leased` | lease 过期 | `aborted(lease_expired)` |
| `proposed` | 收齐 accept | `committing` |
| `proposed` | 任一 reject / 超时 | `aborted(roster_broken)` |
| `proposed` | proposal 全部过期（无人响应） | `aborted(roster_broken)` |
| `committing` | 全部 commit 送达 | `committed` |
| `committing` | 发送失败 | `aborted(cancelled)` |
| `committing` | 发送在 `commit_timeout_ms` 内未完成 | `aborted(cancelled)` |
| `committed` | `roster_joined` 覆盖全 roster | `live` |
| `committed` | join 超时 | `aborted(join_timeout)` |
| `live` | 收到 `server.result` | `ended` |
| `live` | `expires_in_ms` 耗尽 | `aborted(match_expired)` |
| `committed` | `expires_in_ms` 耗尽 | `aborted(match_expired)` |
| 任意非终止 | 管理员干预 | `aborted(admin)` |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-054** | match 状态 MUST 单向推进，任何表外的转移 MUST 被拒绝并记异常（`MM-COMMIT-005`） |
| **MM-SM-055** | `ended` / `aborted` MUST 是终止态，进入后 MUST 不再接受任何事件改变其结论 |

**整局超时只有一个目标状态**：`expires_in_ms` 耗尽统一表达为 `aborted` + `abort_reason = "match_expired"`（`MM-COMMIT-034`）。本规范**没有**独立的 `expired` match 状态——状态枚举多一个值，`/matches/{id}` 的 `state` 字段就多一种写法，任何按 `state` 分支的客户端或监控都要多处理一个分支（`MM-WIRE-134` 要求该字段只能用本枚举）。

**为什么 `expired` 只挂在 `committed` / `live` 上**：`expires_in_ms` 是**从 commit 送达起算**的整局上限（`MM-MSG-047`）。在 `packed` / `leased` / `proposed` / `committing` 阶段，这个时钟根本还没开始走；这四个阶段的收敛由**各自的 TTL 事件**负责，而不是 `expired`：

| 阶段 | 收敛事件 | 依据 |
| --- | --- | --- |
| `leased` | `lease_expired` | `MM-LEASE-041` |
| `proposed` | `proposal_expired`（全部 proposal 超时无人响应） | `MM-PROP-030` |
| `committing` | `commit_timeout`（发送未在 `commit_timeout_ms` 内完成） | `MM-COMMIT-020` |

这几条是**真实的活性缺口**：没有它们，服务器心跳正常、但所有 party 都沉默时，match 会永久停在 `proposed`——文档一致性与单转移断言都发现不了，只有把角色一起驱动时才暴露（`sim.mjs` 场景与 `sm-vectors` 直接覆盖）。

---

## 3. Server 状态机

### 3.1 矩阵：slot_group × 收到的命令

| slot_group | `server.reserve`（新 match） | `server.reserve`（同 match 续约） | `server.roster_joined` | `server.result` |
| --- | --- | --- | --- | --- |
| `idle` | **执行** → `reserved` | 忽略（无此 match） | 忽略 | 忽略 |
| `reserved` | **拒绝** `already_reserved` | **执行**：续约，不重新仲裁 | 记进度；全到 → `live` | 忽略（过早） |
| `live` | **拒绝** `already_reserved` | 忽略（已是 live） | 忽略（幂等） | **执行** → `idle` |
| `draining` | **拒绝** `draining` | 忽略 | 忽略 | 接受（若属当前 match） |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-060** | `reserved` 收到**不同** `(match_id, token)` 的 reserve MUST 回 `nack(already_reserved)`，MUST NOT 接受（`MM-LEASE-020`） |
| **MM-SM-061** | `reserved` 收到**相同** `(match_id, token)` 的 reserve MUST 视为续约：重置 TTL，MUST NOT 重新仲裁或发新 token（`MM-LEASE-030`） |
| **MM-SM-062** | `live` 状态收到 `server.result` MUST → `idle`，MUST NOT 停留在 `live` |
| **MM-SM-063** | `draining` MUST 拒绝新租约但 MUST NOT 中断进行中的对局 |

**MM-SM-061 是最容易写错的一条**：如果实现把"相同 token 的 reserve"当成新请求重新仲裁，会出现"续约把自己拒了"——因为该 group 已不是 `idle`。这个 bug 在压力测试中才暴露（玩家分批连入时才需要续约）。

### 3.3 矩阵：释放与租约过期

这两类事件**不是 Agent 命令**，所以不放进 3.1 的命令矩阵，但它们决定服务器能否回到 `idle`——缺了它们，一个 aborted 的 match 会让 slot_group 永久停在 `reserved`。

| slot_group | `server.release`（持有租约的 Coordinator 取消） | 租约 TTL 到期（无续约） |
| --- | --- | --- |
| `idle` | 忽略（幂等，`MM-LEASE-042`） | 忽略（幂等） |
| `reserved` | **执行** → `idle`（`MM-LEASE-040`） | **执行** → `idle`（`MM-LEASE-041`） |
| `live` | 忽略：MUST NOT 踢掉已连入的玩家（`MM-LEASE-044`） | 忽略（同上） |
| `draining` | 忽略（`MM-LEASE-042`） | 忽略 |

**`server.release` 的发送者必须先校验**：只有**当前持有该租约**的 `coordinator_id` 发来的释放才生效（`MM-MSG-071`）。来自其他 Coordinator 的释放 MUST 被当作无关事件忽略——否则任何第三方都能凭 `match_id` 踢掉别人的预留，`INV-2` 形同虚设。表中的 `reserved → idle` 边隐含这个前提。

| 编号 | 要求 |
| --- | --- |
| **MM-SM-067** | `reserved` 收到 `server.release` 或租约 TTL 到期 MUST → `idle`，MUST NOT 停留在 `reserved`（`MM-LEASE-040`、`MM-LEASE-041`） |
| **MM-SM-068** | `live` 收到 `server.release` 或 TTL 到期 MUST 忽略，MUST NOT 中断对局（`MM-LEASE-044`） |
| **MM-SM-069** | 释放 MUST 断开会话对该 match 的名单校验，使新的 `reserve` 可以覆盖（`MM-LEASE-043`） |
| **MM-SM-073** | 只有当前租约持有者的 `server.release` 生效；来自其他 `coordinator_id` 的释放 MUST 忽略（`MM-MSG-071`、`INV-2`） |



### 3.2 心跳与死亡

| 编号 | 要求 |
| --- | --- |
| **MM-SM-064** | 服务器 MUST 在 `reserved` / `live` 时继续发心跳，MUST NOT 因为"有对局在跑"而停发 |
| **MM-SM-065** | 心跳必须携带 `current_match_id`，没有则省略；Coordinator MUST 用它与本地记录交叉校验 |
| **MM-SM-066** | 服务器本地状态 MUST NOT 因 Coordinator 断开而改变（`MM-SRV-032`）；它只在自身 TTL 到期后收尾 |

---

## 4. 交叉校验：三方状态必须互相印证

**MM-SM-070**：以下三组状态在稳态下必须一致，不一致即进入诊断状态并记录：

| Agent | Coordinator 条目 | Server slot_group | 一致含义 |
| --- | --- | --- | --- |
| `Handoff` | `committed` | `reserved` | 玩家正在连入 |
| `Live` | `live` | `live` | 对局进行中 |
| `Idle` | 无条目 | `idle` | 空闲 |
| `Queued` | `queued` | `idle` | 等待中，正常 |

| 编号 | 要求 |
| --- | --- |
| **MM-SM-071** | 三方状态不一致时 MUST NOT 立即纠正，MUST 先记录，然后由各自的 TTL 自然收敛（`INV-4`） |
| **MM-SM-072** | 只有一种情况需要主动纠正：Agent 处于 `Handoff` 但 Coordinator 已把该 match 置终止态——此时 Agent MUST 回 `Queued`（它可能已错过 abort 事件） |

**MM-SM-071 的立场**：状态不一致是分布式的常态，不是错误。急于"纠正"会造成震荡（A 说 B 错、B 说 A 错）。让 TTL 收敛是唯一不会震荡的做法。

**MM-SM-072 的必要性**：如果 Agent 错过了一次 `match.abort`（长轮询断线），它会一直卡在 `Handoff` 直到本地超时。主动查询 Coordinator 的 match 状态可以让它更快恢复。这是唯一值得主动纠正的场景，因为另一侧已经明确终止，不存在"谁是权威"的争议。

---

## 5. 实现检查表

- [ ] 未知命令回 `mm.unsupported`，未知事件静默忽略（MM-SM-001/002）
- [ ] `mm.state_conflict` 带 `detail.state`（MM-SM-003）
- [ ] `Idle` / `Cooldown` 收到 proposal 会 reject 而非丢弃（MM-SM-020）
- [ ] `ProposalPending` 接受多个 proposal 进入候选集（MM-AGENT-031）
- [ ] `Committing` 超时回 `matchmaking=3`（MM-SM-030）
- [ ] 清理顺序固定，先本地后网络（MM-SM-033）
- [ ] `queue.upsert` 改成员被拒（MM-SM-040）
- [ ] 终止态不可复活（MM-SM-041 / MM-SM-055）
- [ ] `reserved` 下相同 token 视为续约而非新请求（MM-SM-061）
- [ ] match 状态单向推进（MM-SM-054）
- [ ] 三方状态不一致时先记录、靠 TTL 收敛（MM-SM-071）
