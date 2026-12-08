# Matchmaking P0 实测手册

目标：用真实 1575 客户端回答 `spec/mm/decisions.md` 里依赖真机的问题（Q-01、Q-02、Q-04、Q-05、Q-06，以及审查新增的 Q-11），从而冻结 9107 等消息的**字段**。协议结构不依赖这些答案。

工具已经内置在 `csgo_gc`：

| 工具 | 作用 |
|---|---|
| `"mm_probe" "1"`（`csgo_gc/config.txt`） | 9100–9199 段的所有 GC 消息，双向都写入 `csgo_gc/mm_probe.log`，内容包括 header、按字段号解码的 protobuf 树和完整 hex。客户端和服务器两侧都会记录 |
| RCON `mm_update k=v ...` | 向客户端注入 9104（matchmaking 状态 / waiting / error 等） |
| RCON `mm_reserve k=v ...` | 向客户端注入 9107。**只发送命令里写到的字段**，用于做减法实验 |
| RCON `mm_abandon k=v ...` | 向客户端注入 9112 |

`mm_reserve` 支持的键：`server_address`、`ip`、`port`、`serverid`、`reservationid`、`map`、`accounts`（逗号分隔，可写 `self`）、`party_ids`、`game_type`、`match_id`、`server_version`、`flags`、`encryption_key`、`encryption_key_pub`、`tv_master_steamid`。数字可以写成 `0x` 十六进制，方便从日志里直接复制。

## 0. 环境

1. 1575 客户端，能正常进入主菜单。
2. 把本次构建的 `build/csgo_gc/csgo_gc.dll` 部署到客户端和 srcds。部署前先比对文件时间或哈希，确认用的是新构建。
3. 同版本 srcds，在本机或局域网内。启动参数加 `+sv_lan 1 -insecure +map de_dust2`，控制台开 `developer 1`。
4. 客户端的 `csgo_gc/config.txt`：

```text
"mm_probe"	"1"
"log_output"	"2"
"rcon"
{
	"enabled"		"1"
	"bind_address"	"127.0.0.1"
	"port"			"37016"
	"password"		""
}
```

srcds 的 `csgo_gc/config.txt` 也加上 `"mm_probe" "1"`。

5. 准备一个 Source RCON 客户端，例如 `rcon -a 127.0.0.1:37016 -p 1 ping` 应返回 `OK pong`。
6. Q-05 需要第二个 Steam 账号和第二台机器（或虚拟机），两边都按上面的方式部署。

每做完一项实验，把 `mm_probe.log`（客户端和服务器两份）、srcds 控制台输出和客户端截图保存到同一个文件夹，文件夹以实验编号命名。

## 1. 基线：客户端自己发什么（关系到 Q-04、Q-05）

1. 开启 probe 启动客户端，打开“开始游戏”菜单，确认能否选择**竞技模式并点击开始**。
   - 能：点开始，等 5 秒，再取消。日志里应出现 `game->gc 9101`，取消时出现 `9102`。把 9101 的 `account_ids`、`game_type`、`client_version`、`lobby_id` 原样记下，后面的实验都用这里的值。
   - 不能（最终版客户端可能隐藏了这个入口）：记录“无 UI 入口”。Q-05 的答案会因此改变，见第 5 节。其余实验照常进行。
2. 检查日志里有没有 `9109`（Client2GCHello）这类客户端自发的 MM 消息，有就记下。

## 2. Q-02：只给 9107，客户端会不会自己连服

前置：srcds 已在 `127.0.0.1:27015` 运行。

| 编号 | 命令 | 观察 |
|---|---|---|
| 2a | `mm_update matchmaking=2 waiting=self` | 客户端 UI 是否显示“正在搜索” |
| 2b | `mm_reserve server_address=127.0.0.1:27015 map=de_dust2 accounts=self` | 是否弹出接受框、是否自动连接、srcds 是否出现连接记录 |
| 2c | 在 2a 之后执行 2b | 同上。用来区分“需要先处于搜索状态”和“不需要” |
| 2d | 2b 的命令加上 `ip=127.0.0.1 port=27015 serverid=1 reservationid=1` | 同上 |

结论记录方式：**哪一条命令**之后客户端开始连接。如果都不连，记下客户端控制台的报错，Q-02 判为否，规范改走 `MM-AGENT-101` 的 GC 驱动连接。

## 3. Q-04：9107 最小字段集

以第 2 节里**能触发连接的那条命令**为全集，每次删一个字段重发（每轮之间在客户端控制台执行 `disconnect`）：

1. 依次删除：`server_address` → `ip`/`port` → `serverid` → `reservationid` → `map` → `accounts` → `game_type` → `match_id` → `server_version`。
2. 每一轮记录：连上了吗？卡在哪一步（接受框、loading、被服务器踢出）？踢出时的原因字符串是什么？
3. `server_version` 单独测三个值：不填、填正确的 `ClientVersion`（取自 `csgo/steam.inf`）、填一个错误的值。

最后得到一张表：必需 / 可省 / 填错会被拒。这张表直接决定 `agent.md` §6.4 的 9107 字段映射。

## 4. Q-01：`reservationid` 会不会传到服务器

1. 用一个能连上的 9107 发送：`reservationid=0x1122334455667788 match_id=0x0a0b0c0d`。
2. 在 srcds 的 `mm_probe.log` 和控制台里搜 `1122334455667788`、`1234605616436508552`（同一个值的十进制）、`0a0b0c0d`。
3. 有找到：记下出现在哪条消息、哪个字段里。Q-01 判为是，租约 token 可以做最后一道闸门。
4. 都没找到：Q-01 暂判为否，规范退回 `MM-ROSTER-043`（`match_id` + roster 校验）。如果你愿意，我可以用 Ghidra 在 engine/server 的 connect 包处理里确认 cookie 的去向。

## 5. Q-05：party 跨进程

只在第 1 节确认有 UI 入口时才做；没有入口时，直接把 Q-05 判为“方案 A 不可行”，转方案 B。

1. 账号 A 和 B 组成 lobby，两边都开 probe。
2. 队长点开始。看两份日志：只有队长发了 9101，还是两人都发了？9101 的 `account_ids` 里是否包含两个人？
3. 只给队长注入 9107（第 3 节得到的最小集，`accounts=A,B`），观察队员会不会跟着连。
4. 再给两个人分别注入 9107，观察两人是否都能连进同一台服务器。

## 6. Q-11：服务器是否需要 GC2ServerReserve

在第 2、3 节能连上的情况下，检查 srcds 侧日志：

1. 玩家连入后服务器是否正常进入对局，是否出现 “reservation” 相关报错、踢出或回到大厅。
2. 服务器侧 `mm_probe.log` 里有没有 `game->gc 9106`（ServerReservationResponse）或其他 91xx 消息。
3. 有 9106：说明服务器在等 GC 的 reserve 回应，记下其中的字段。

## 7. 冻结后的边界：哪些测完也不改

这一轮架构审查已经把**结构**定死了，实测只需要回答"字段取什么值"。填表时对照：

| 已冻结（不因实测改变） | 仍待实测填写 |
| --- | --- |
| 消息集 9101/9102/9104/9106/9107/9109/9110/9112 | 9107 的必需字段集（Q-04） |
| `accept` 只能是 `auto`——GC 层没有 accept/decline 消息 | `serverid` 的取值范围与语义（Q-04） |
| `match.commit` 必须校验 `(match_id, proposal_id)`，不匹配就 `lease.release(not_committed)` | `reservationid` 是否随 connect 传到服务器（Q-01） |
| 原因枚举开放、状态枚举闭合（`MM-VER-008/009`） | 官方 accept→connect 是否成立（Q-02） |
| party 单写者，只有 leader 做仲裁（`MM-AGENT-117`） | 成员之间用哪种中继（Q-05） |
| 仲裁租约 ≥ `proposal_ttl + commit_timeout`（`MM-CRD-021`） | `sv_lan 0` 能否进程内改写（Q-06） |
| 源身份以初始密钥为根，换钥靠预承诺（`ADR-030`） | 服务器是否需要 GC2ServerReserve（Q-11） |

**这意味着**：下面任何一项即使答案是否定的，也只改字段或改备用路径，不动协议结构。

## 8. Q-06（可选，风险最高）：`sv_lan 0`

只有你打算交付 `Strict-Identity` 时才需要做。把 srcds 改成 `sv_lan 0` 重复第 2 节，记录拒绝原因。下一步要不要改内存，等看到结果再定。

## 交回的材料

每个实验编号对应一个文件夹，里面放两份 `mm_probe.log`、srcds 控制台输出、截图，再附一行结论（“连上 / 未连上 + 原因”）。拿到这些材料后，我负责把结论写回 `spec/mm`：关闭对应的 Q、冻结字段、更新 coverage，并重新跑全部自检。
