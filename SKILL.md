---
name: wechat-memory-kit
description: 把 macOS 微信 4.x 的本地聊天记录解密导出成明文（每会话 Markdown + 全量 JSONL + 解密后的 SQLite）。当用户提到「微信聊天记录导出」「备份微信消息」「把微信数据拿出来」「Mac 微信数据解密」「喂给 AI 分析微信」时使用。仅适用于 macOS + 微信 4.x。分类提纯、Obsidian 同步、跨设备检索属于可选增值，不是必做。
---

# 微信记忆工具包 · 第一环：把数据拿出来

**这个包只解决一件事：macOS 微信 4.x 的聊天记录，怎么变成你自己能读、能搜的明文。**

这是整件事里唯一有门槛的一环——微信的数据库是 SQLCipher 加密的，密钥只存在于运行中的进程内存里，官方不提供任何导出接口。解决了这一步，后面想怎么用（喂给大模型、导进笔记、写 SQL、做检索）都是常规工作。

**后面的分类、提纯、Obsidian、跨设备检索，全部是可选增值。** 不做也不影响第一环的产出。见文末「可选增值」。

## 产出什么

跑完一次，你会得到这些东西，都在 `~/WeChatData/` 下：

| 产物 | 位置 | 给谁用 |
|---|---|---|
| 每会话一个 Markdown | `sessions/` | 人直接读、丢进任意笔记软件 |
| 全量 JSONL（一行一条） | `export/messages.jsonl` | 程序读、喂大模型、写 SQL |
| 解密后的 SQLite | `state/plain/*.plain.db` | 想自己写查询的人 |
| 清单 | `export/manifest.json` | 先看这个：解出多少、时间范围、缺哪个分库 |
| 明文覆盖率报告 | `PLAIN_REPORT.md` | 29 个库逐个标用途与状态，缺哪个一眼看到 |
| **检索索引** | `index/search.db` | 一条 SQL / 一句话就能定位到某条消息（`extract.sh` 自动建） |
| 验收结论 | `node bin/verify.js` | 明文够不够、索引能不能用，一次给 PASS/FAIL |

除了聊天正文，`--deep` 之后这些也会一并变成明文（都在 `state/plain/`）：

| 库 | 内容 |
|---|---|
| `message_0`~`message_8` | 私聊 + 群聊正文，按年切分，最早的能到 8 年前 |
| `biz_message_0` | 公众号 / 服务号消息（往往是体积最大的一档） |
| `contact` / `session` | 联系人、群成员、会话列表 |
| `sns` | 朋友圈时间线与互动记录 |
| `favorite` | 收藏（含收藏的聊天记录） |
| `media_0` / `message_resource` | 附件索引、消息与文件的对应关系 |
| `general` | 红包、转账、撤回消息、搜索历史 |
| `bizchat` | 企业微信会话与成员 |

JSONL 每行的结构：

```json
{"ts":1786280547,"time":"2026-08-09 21:02:27","session":"某某群",
 "session_id":"48105017993@chatroom","kind":"群聊","who":"Lox",
 "who_id":"wxid_xxx","type":"文本","text":"..."}
```

## 前置条件

- macOS 12+，微信 **4.x**（3.x 的目录结构和加密参数不同，不支持）
- 微信**已登录**在这台机器上（密钥只从本机进程内存里读，不能远程读别人的）
- Node.js **≥ 22**（数据库驱动硬性要求）
- Xcode 命令行工具（`xcode-select --install`，编译内存扫描器用）
- 大概 2~3 倍微信数据量的磁盘空间（解密是完整复制）

## 五步跑通

```bash
cd <本包目录>
bash install.sh --core          # 1. 环境检查 + 依赖 + 目录
bash bin/setup-keys.sh --check  # 2. 体检：重签 / 密钥 / 依赖，三项都过再往下
bash bin/setup-keys.sh --resign # 3. 备份官方版微信并重签（会退出微信，约 1 分钟）
bash bin/setup-keys.sh --deep   # 4. 重启微信 → 启动瞬间冻结 → 一次抓全 29 个库的密钥
bash bin/extract.sh             # 5. 导出明文 + 建索引 + 自动验收
```

第 5 步最后会跑一遍验收，直接给 `PASS` 或 `FAIL`，不用自己去翻目录。

`install.sh --core` 只装第一环需要的东西，**不建 Obsidian 库、不写分类配置**。

> 只要聊天正文、不关心公众号和朋友圈：把第 4 步换成 `bash bin/setup-keys.sh` 即可，
> 不必重启微信。但那样只能拿到被首次打开的几个库，公众号/收藏/附件索引会是密文。

## 第二步：抓密钥（唯一会失败的地方）

微信每个库一把独立密钥，密钥只在运行时存在于进程内存。macOS 要读到它，必须**同时**满足：

1. 微信**不带 Hardened Runtime** —— 官方版带，所以要 adhoc 重签
2. 签名里**有 `get-task-allow`** —— 重签时注入，缺了照样 `task_for_pid = 5`

先体检：

```bash
bash bin/setup-keys.sh --check
```

输出里三行关键：

```
Hardened Runtime : 有（必须重签才能抓）
get-task-allow   : 缺（抓不了，跑 --resign）
app 可写    : 否（属主 root；重签会自动复制到 ~/Applications）
```

前两项不对，直接跑：

```bash
bash bin/setup-keys.sh --resign
```

它做的事：

1. **退出微信** —— Apple Events 被系统拦下时自动降级成信号，不需要你手动 ⌘Q
2. **挑一个能写的基座** —— `/Applications/WeChat.app` 属主是 root，普通用户改不动。
   那就复制一份到 `~/Applications/WeChat.app` 再签，原版一个字节不动，随时能退回去
3. **三种签法依次试，每试完真启动一次**：

   | 顺序 | 签法 | 为什么 |
   |---|---|---|
   | 1 | 原 entitlements + `get-task-allow`，带 `--deep` | 老系统最省事 |
   | 2 | 同上但不带 `--deep` | `--deep` 会把主 app 的 entitlements 糊到嵌套 helper 上，沙盒 helper 少了 `inherit` 就启动即挂 |
   | 3 | 只留 `cs.*` + `get-task-allow`，删 `embedded.provisionprofile` | macOS 26.3+ 在 spawn 阶段严格校验受限权限，这是兜底 |

4. **三种都起不来 → 自动从备份还原官方版**，并打印一段可直接贴到 issue 的诊断

**数据不会丢**（聊天记录在 `Containers` 里，签名不碰数据）。实测登录态通常还在，
能直接进聊天列表；个别情况会要求重新扫码。第 3 种签法剥掉了沙盒声明，万一微信
去找 `~/Documents/xwechat_files`、看起来像全新安装，旧数据仍在原地，
跑 `--restore-app` 就能退回官方版。

> ⚠️ **重签会中断用户正在用的微信，必须先征得同意再执行。** 不要自作主张跑这一步。

重签完，登录微信，点开几个聊天让消息库真正加载，再跑 `bash bin/setup-keys.sh`。

### 分库：为什么不止一个库

微信把消息**按年**切进 `message_0.db ~ message_8.db`：

| 分库 | 大致范围 |
|---|---|
| `message_0` | 最近一年（当前活跃库，一直在写） |
| `message_1` | 上一年 |
| … | … |
| `message_8` | 最早的一年（可能到 8 年前） |

一台用了 8 年的机器实测：`message_0` 15 万条（2026-08 起）、`message_1` 6.5 万条
（2025-08 起）……一直到 `message_8` 4,871 条（2018-09 起）。
**只抓 `message_0`，等于只拿到最近一年**，用户会以为「历史消息丢了」。

抓取时脚本会下三个断点，然后给你 95 秒去微信里翻旧消息：

| 断点 | 抓什么 | 给谁用 |
|---|---|---|
| `CCCryptorCreate` / `CCCrypt` | 现成的 32 字节 AES key | 大多数版本，一条就够 |
| `CCKeyDerivationPBKDF` | passphrase + salt + 轮数 | 微信 4.1.10+ 有一批版本不再缓存 key，只能事后按各库 salt 派生 |

**翻得越深，微信打开的库越多，一次能抓到的密钥越多**——不需要一个个库单独抓。
已有密钥的库会自动跳过，全部齐了直接退出（1 秒），不会白挂断点。

**某个分库抓不到**：说明它这次没被微信打开。下次翻得更早一点再跑一次。
补不上的分库会在 `export/manifest.json` 的 `missing_shards` 里列出来，不会静默丢。

### 为什么有的库永远抓不到：要重启微信

微信**启动时**把所有库的 SQLCipher 连接一次性建好，密钥就此常驻内存；之后你点收藏、
点图片，走的都是已有连接，**不会再调一次加密初始化**。所以对着一台已经跑起来的微信
翻聊天，只能抓到「恰好被首次打开」的那几个库，剩下的点多少次都没用。

要抓全，必须在启动瞬间拦。`--deep` 就是干这个的：

```bash
bash bin/setup-keys.sh --deep
```

它做的事：退出微信 → `open` 正常拉起 → 10ms 级轮询拿到 PID（此时还在 dyld 阶段，
一个库都没打开）→ `kill -STOP` 冻住 → attach lldb 下断点 → `continue`。

两个不能省的细节，否则一定失败：

- **不能 `lldb -- WeChat` 直接启动。** 微信是沙盒应用，`_libsecinit_appsandbox` 必须由
  launchd 提供环境，脱离 launchd 跑二进制会立刻 `EXC_BREAKPOINT` 崩溃。必须先 `open`。
- **必须先冻结再 attach。** 不冻结的话，等 lldb 挂上去，数据库早初始化完了。

代价是微信会重启一次（可能需扫码），数据一条不丢。实测一把抓到 44 个不同密钥，
28 个库全部命中——比「翻聊天」方案多出 8 个库：企业微信、收藏、表情、附件索引等。

**机器上登过两个号**：`xwechat_files/` 下会有两个 `<wxid>_<hash>` 目录，脚本按文件
最新挑一个，可能选错。检测到多个时会打印候选清单并写 `state/accounts.json`。
要精确指定就加 `WECHAT_ACCOUNT=<wxid 或目录名>`，换号登录后必须重跑一次 `--deep`。

**重签前会自动备份**官方版微信到 `~/WeChatData/archive/WeChat.app.official-<版本>`（约 1.4GB）。
想恢复官方签名跑 `bash bin/setup-keys.sh --restore-app`。已 adhoc 的 app 不再重复备份。

## 第三步：导出

```bash
bash bin/extract.sh
```

输出长这样：

```
✓ 解密 message/message_0.db (33849 页)
导出会话 656 个，消息 149972 条 -> ~/WeChatData/sessions（2 个分库）
JSONL 导出 149918 条 -> ~/WeChatData/export/messages.jsonl
  拦截凭证类消息 54 条
清单 -> ~/WeChatData/export/manifest.json
  分库 2 个，会话 656 个，消息 149972 条
  时间范围 2023-04-11 09:12 ~ 2026-11-28 05:52
```

同一个会话的历史可能横跨多个分库，导出器会合并后按时间排序，写成一个文件。

## 让它自己跑（不然明天就停了）

到这一步数据只更新过一次。想让「随时能查到最新消息」，得挂一个定时任务。两条路，**先试 launchd**：

```bash
bash bin/schedule.sh --install     # 每 15 分钟 + 登录/开机自动补跑
bash bin/schedule.sh --status      # 看是否装载、上一轮结果、索引最新时间
```

`RunAtLoad` 保证开机登录后立刻补一次，`StartInterval` 负责之后每 15 分钟一次；
睡眠期间不跑，唤醒后的第一拍会补上。日志在 `logs/sync.log`，超过 5MB 自动轮转。

**如果报 `Bootstrap failed: 5: Input/output error`**，说明这个终端进程没有权限跟
launchd 的 gui 域说话（AI Agent 的沙箱、MDM 管控、或某些受限 shell 都会这样），
**不代表整台机器不能用 launchd**。换到自己的「终端.app」里再跑一次同样的命令，
多半就能装上。还不行再用插件模式：

```bash
cp -r obsidian-plugin/wechat-sync "<vault>/.obsidian/plugins/"
```

插件设置里把间隔填 `15`（默认就是 15）。它有三个动作要理解：

| 动作 | 时机 | 作用 |
|---|---|---|
| `bootTimer` | Obsidian 启动 10 秒后 | 开机/重开 Obsidian 立刻补一次，把关机那段补上 |
| `catchUp` | 每 60 秒检查心跳 | 合盖休眠后恢复，落后就补跑，不用等下一轮 |
| `focus / visibilitychange` | 切回 Obsidian 窗口 | 立刻查一次，不用等下一拍心跳 |

「上次成功同步」是**写进 data.json 的**，不是只存内存——所以关机重启后插件知道欠了多久，
不会因为「内存里没记录」而装死。状态栏会显示 `微信 09:35`，超过 3 个间隔变成 `微信 09:35 前`。

插件模式的唯一前提是 **Obsidian 要在登录项里**（系统设置 → 通用 → 登录项 → 加 Obsidian）。
它不启动，同步和 MCP 检索服务都不会活。

> 两种模式别同时开：插件和 launchd 一起跑会并发写 `search.db`。
> 如果两边都想留，插件会自动改走 `sync_guard.sh`（带互斥锁），撞车时后来者直接跳过。

## 怎么确认真的成功了

**只看一个文件：`~/WeChatData/export/manifest.json`**

```json
{
  "totals": { "sessions": 656, "messages": 149972, "from": "...", "to": "...", "shards": 2 },
  "missing_shards": [],
  "coverage_checked": true
}
```

| 看到什么 | 说明 |
|---|---|
| `missing_shards` 是空数组 | 微信里所有分库都解开了，最理想 |
| `missing_shards` 里有 `{"reason":"no_key"}` | 那几片没抓到密钥，历史不完整 → 翻旧消息后再抓 |
| `missing_shards` 里有 `{"reason":"key_but_undecrypted"}` | 有密钥但解不开，密钥失效了 → 重抓 |
| `coverage_checked` 是 `false` | 没找到微信数据目录，**无法核对完整性**，不代表真全 |
| `totals.messages` 是 0 | 密钥不对或库是空的，回到抓密钥那步 |
| `totals.from` 只到最近几个月 | 只解了 `message_0`，其余分库没抓到 |

再抽查一个文件：`ls ~/WeChatData/sessions | head`，随便打开一篇，
能看到「时间 + 谁 + 内容」就是对的。

## 出问题时按这个顺序查

| 症状 | 原因 | 怎么办 |
|---|---|---|
| `task_for_pid = 5` | 签名缺权限 | `bash bin/setup-keys.sh --resign` |
| 重签后微信打不开，`error 163` / `Launchd job spawn failed` | macOS 26.3+ 在 spawn 阶段拒了受限 entitlements（签名本身是好的） | `--resign` 会依次试三种签法并真启动验证，通常第 2 或第 3 种能过 |
| 重签后像「全新安装」 | 用了第 3 种签法，沙盒声明被剥掉，数据路径变了 | 旧数据在 `Containers` 里没丢，`--restore-app` 退回官方版 |
| 一个库都抓不到 | 微信没登录 / 没加载 | 登录、点开几个聊天再跑 |
| `解密后无法打开` | 密钥过期（重新登录换 key） | 重跑 `setup-keys.sh` |
| 找不到微信目录 | 微信没登录过，或装在非标准位置 | `WECHAT_DB_STORAGE=/路径/db_storage bash install.sh` |
| `找不到 node >= 22` | 版本太低 | `brew install node` |
| 抓取时 `lldb` 找不到 | 没装命令行工具 | `xcode-select --install` |

更细的排查见 `references/troubleshooting.md`。

## 安全边界（必须遵守）

- **`state/dbkeys.json` 等于全部聊天记录的钥匙，绝不外传、不进 git、不上云。**
- **导出结果是完整明文。** 放在 iCloud / 网盘就等于上云。要上云只用「提纯后」的内容，不要直接同步 `sessions/`。
- 写入前有凭证拦截（`bin/redact.js`）：密码、验证码、银行卡、证件号、API key 整条丢弃，只记条数，不记内容。
  规则刻意做窄——越长的黑名单越容易误伤，最后会被整个关掉。
- 提醒用户：这份数据能被任何读得到它的人读，包括云端大模型。

## 不能做什么

- 不支持 Windows、不支持微信 3.x
- 不能读别人手机/电脑上的微信，只能读「已登录该账号的这台机器」
- 不能绕过登录；未登录、未加载的库拿不到密钥
- 不导出图片、语音的二进制，只保留 `[图片]` `[语音]` 占位
- 合并转发、引用的正文拿不到

## 可选增值（不做也能用）

第一环跑通后，下面这些都是可选的。装了 `--core` 的人想升级，直接跑对应命令即可
（`sync.js` 会自动补齐缺的配置模板）。

| 模块 | 做什么 | 怎么开始 | 文档 |
|---|---|---|---|
| L2 分类提纯 + Obsidian | 按工作/学习/生活分档，抽待办、按主题聚合、给人建人物页 | `node bin/sync.js` | `references/optional-obsidian.md` |
| L3 跨设备检索 | 起一个 MCP 服务，让另一台电脑的 AI 直接查这台机器（索引第一环已建好） | `node bin/mcp_server.js` | `references/mcp-clients.md` |

两条建议，避免踩坑：

- **L2 的档位规则是按业务场景定的**，第一次跑出来的分类一定有误判。先看
  `~/WeChatData/groups_draft.md`，改档位，再跑一次。别指望开箱即准。
- **L3 已索引全部分库 + 公众号消息**（2018 年至今），`message_0`~`message_8` 与
  `biz_message_0` 都在里面。索引前若 MCP 服务正在跑，先停掉——SQlite 句柄冲突会把
  索引文件写坏（`SQLITE_IOERR_SHORT_READ`）。
- **不想要哪些会话**（订单通知、支付通知、系统推送）：改 `state/skip_sessions.json`
  再重建索引。`ids` 按 session_id 前缀匹配，`names` 按显示名兜底，`noise` 按消息首标签
  精细过滤——「服务通知」这种好坏混装的通道用它只丢营销类、保留就诊/动账/业务提醒。

## 进一步

- `references/principle.md`：SQLCipher 页格式、消息表结构、判断发送者的正确方式
- `references/troubleshooting.md`：踩过的坑和禁止重犯的操作
- `references/optional-obsidian.md`：L2 分类提纯与 Obsidian 同步
- `references/mcp-clients.md`：L3 各客户端接 MCP 的具体写法
