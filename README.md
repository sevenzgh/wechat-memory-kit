# 微信记忆工具包

[![Release](https://img.shields.io/github/v/release/sevenzgh/wechat-memory-kit)](https://github.com/sevenzgh/wechat-memory-kit/releases/latest)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%2012%2B-lightgrey)](#装之前确认三件事)

**把 macOS 微信 4.x 的聊天记录，导出成你自己能读的明文。**

这是一件看起来简单、实际很难的事：微信的本地数据库是 SQLCipher 加密的，每个库一把独立密钥，
密钥只存在于运行中的进程内存里，官方没有提供任何导出接口。这个包解决的就是这一环。

拿到的明文你可以随便用——喂给大模型、导进笔记软件、写 SQL 查、做全文检索。
**后面怎么用是你的事，这个包不再替你决定。**

---

## 三层，只有第一层是必做的

| 层 | 内容 | 必做？ | 产出 |
|---|---|---|---|
| **L1 提取** | 解密所有消息分库 → 导出明文 → 建检索索引 | ✅ 必做 | 每会话 Markdown + 全量 JSONL + 解密后的 SQLite + 可检索索引 |
| L2 提纯 | 分档、抽待办、按主题/按人聚合 → Obsidian | 可选 | 几十 KB 的提纯页面 |
| L3 检索 | 起 MCP 服务，让别的设备上的 AI 直接查（索引 L1 已建） | 可选 | 一个 HTTP 检索接口 |

L1 做完，这件事就闭环了。L2/L3 是同一套数据的另外两种用法，不做不影响 L1。

---

## 装之前确认三件事

| 条件 | 怎么查 | 不满足会怎样 |
|---|---|---|
| macOS 12+ | 左上角  → 关于本机 | 不支持 Windows，微信 3.x 也不行 |
| Node.js 22+ | `node -v` | 装不上依赖（数据库驱动硬性要求） |
| 微信 4.x 且已登录 | 打开微信看看 | 没有数据可导 |

Xcode 命令行工具建议装（`xcode-select --install`），抓密钥时要用。

---

## 怎么拿到这个包

四种方式，选一种即可。**这套东西的内核是 bash + node 脚本，不依赖任何 AI 工具**；
后两种只是让 AI 替你看报错、判断分支，跑的还是同一批命令。

### ① 下载 zip（最省事）

到 [Releases](https://github.com/sevenzgh/wechat-memory-kit/releases/latest) 下载
`wechat-memory-kit-v1.3.2.zip` 解压即可。压缩包里的文件名带 UTF-8 标志位，
**Windows 解压也不会乱码**。

### ② git clone（想跟着更新）

```bash
git clone https://github.com/sevenzgh/wechat-memory-kit.git
```

### ③ 当 Skill 用：WorkBuddy / Claude Code

clone 之后把整个目录放进对应宿主的 skills 目录：

| 宿主 | 放哪里 |
|---|---|
| WorkBuddy | `~/.workbuddy/skills/wechat-memory-kit/` |
| Claude Code | `~/.claude/skills/wechat-memory-kit/` |

放好后直接说「帮我把微信聊天记录导出来」，它会自己读 `SKILL.md` 并按需加载
`references/` 下的排查手册。

### ④ 当 Skill 用：Codex

Codex 认的也是 `SKILL.md` 这套格式，但**目录不一样**：

| 范围 | 路径 |
|---|---|
| 个人（跨仓库通用） | `~/.agents/skills/wechat-memory-kit/` |
| 只在某个仓库里 | `<仓库根>/.agents/skills/wechat-memory-kit/` |

注意不是 `~/.codex/skills/`——放那儿在 `/skills` 里看不到。也可以不装 skill，
clone 后直接说「读一下 README 和 SKILL.md，帮我把微信记录导出来」。

---

## 五步跑通（L1）

```bash
cd wechat-memory-kit        # 或解压出来的目录
bash install.sh --core      # 1. 环境 + 依赖 + 目录（不建 Obsidian 库）
bash bin/setup-keys.sh      # 2. 抓密钥（最容易卡住，见下）
bash bin/extract.sh         # 3. 导出明文
```

跑完打开 `~/WeChatData/export/manifest.json`，看两个数字：`totals.messages` 和
`totals.from`。前者是总条数，后者是最早一条的时间。**如果时间只到最近几个月，
说明历史分库没抓到**，往下看「历史消息」那一节。

### 第 2 步为什么容易卡

微信的数据库密钥只在运行时存在于内存里，macOS 不允许随便读别人的进程内存。
要读，必须让微信「允许被调试」，这需要两个条件同时成立：

1. 微信不带 Hardened Runtime（官方版带）
2. 签名里有 `get-task-allow`（重签时注入，缺了照样被拒）

脚本会检测，缺了会直接告诉你怎么办：

```bash
bash bin/setup-keys.sh --resign
```

这会退出微信 → 导出原 entitlements → 追加调试权限 → 重签 → 重新打开。
**聊天记录不会丢**（数据在 Containers 里，签名不碰数据），但要重新登录一次。
微信每次大版本更新都会把签名换回官方版，那时要再跑一次。

> 重签会中断你正在用的微信，所以这一步**永远要你自己确认**，别交给 AI 自动执行。

### 历史消息

微信把消息按时间切进 `message_0.db ~ message_8.db`。老分库的密钥，只有它被微信
加载进内存之后才拿得到。所以第一次可能只抓到 `message_0`（通常只有最近几个月）。

补的办法：在微信里把某个聊天往上翻到很早的消息，触发加载，再跑一次
`bash bin/setup-keys.sh`。已有密钥的库会自动跳过，很快。

补不上的分库会写进 `export/manifest.json` 的 `missing_shards`，**不会静默丢**。

### 想一次抓全：重启拦截（推荐）

`setup-keys.sh` 是对着一台已经跑起来的微信抓的，只能抓到「恰好被打开」的库。
微信启动时才把全部库的连接一次建好，之后点收藏、点图片都不再走加密初始化——
所以有 8 个库（企业微信、收藏、表情、附件索引等）永远抓不到。

```bash
bash bin/setup-keys.sh --deep
```

退出微信 → 正常拉起 → 启动瞬间冻结进程 → attach → 一次抓完 28 个库的密钥，
顺带把公众号、朋友圈、收藏全解成明文。代价是微信重启一次（可能要扫码），数据不丢。

抓完可以看 `~/WeChatData/PLAIN_REPORT.md`：29 个库逐个标了用途和解密状态。
唯一的例外是 `migrate/unspportmsg.db`（0.1MB，只有真做手机迁移才会打开，没有内容）。

### 机器上有两个微信号

一个号一个目录：`.../xwechat_files/<wxid>_<4位>/db_storage`。不指定时按「文件最新」
挑一个，但**老号刚同步过也可能比新号新**，容易解错号。

所以检测到多个账号时，脚本会把全部候选打到终端，并写进 `~/WeChatData/state/accounts.json`：

```
[config] 发现 2 个微信账号目录，本次使用：work_0001
         → work_0001  (2026/11/28 14:57:28)
           life_0002  (2026/11/28 14:57:28)
```

解错了就显式指定：

```bash
WECHAT_ACCOUNT=life bash bin/setup-keys.sh --deep
```

`WECHAT_ACCOUNT` 填 wxid 或目录名都行（前缀匹配）。也可以写进
`~/WeChatData/state/config.local.json` 的 `"account": "life"`，之后一直生效。

**换号登录后一定要重跑一次** `--deep`：新号的文件是新的，但密钥是另一套。

---

## 拿到的东西长什么样

```
~/WeChatData/
├── sessions/                    每个会话一个 Markdown（几百个，人直接读）
├── export/
│   ├── messages.jsonl           全量消息，一行一条（给程序读）
│   └── manifest.json            清单：多少条、时间范围、缺哪个分库
├── state/plain/                 解密后的 SQLite（想自己写 SQL 就用它）
└── state/dbkeys.json            密钥，权限 600，绝不外传
```

JSONL 每行长这样：

```json
{"ts":1786280547,"time":"2026-08-09 21:02:27","session":"某某群",
 "session_id":"48105017993@chatroom","kind":"群聊","who":"Lox",
 "who_id":"wxid_xxx","type":"文本","text":"..."}
```

有了它，想做什么都行：

- 丢给大模型：「这是我一年的群聊，帮我总结我在关注什么」
- 导进 Notion / Obsidian / Excel
- 写 SQL：`select session, count(*) from ... group by session order by 2 desc`
- 做自己的检索、训练自己的分类器

---

## 可选：L2 提纯到 Obsidian

```bash
bash install.sh            # 不带 --core，会建库和分类模板
node bin/sync.js           # 导出 + 分档 + 待办 + 主题 + 索引
```

只把提纯结果（待办、主题页、人物页）写进 Obsidian，几十 KB；原文留在本机。

**档位规则是按行业场景定的，第一次一定有误判。** 打开 `~/WeChatData/groups_draft.md`
改档位，再跑一次。详见 `references/optional-obsidian.md`。

## 可选：L3 跨设备检索

```bash
node bin/build_index.js --rebuild
node bin/mcp_server.js
```

建一个只读的 MCP 服务，让家里另一台电脑上的 AI 直接查这台机器的微信记录。
客户端配置见 `references/mcp-clients.md`。

索引覆盖 `message_0`~`message_8` 全部分库 + `biz_message_0`（公众号），也就是
2018 年至今的聊天与公众号消息。重建索引前**先停掉正在跑的 MCP 服务**，否则
SQLite 句柄冲突会把索引文件写坏。

---

## 几个必须知道的事

**安全**：`state/dbkeys.json` 等于你全部聊天记录的钥匙，别发给任何人、别提交到 git。
导出的明文放 iCloud 就等于上云——敏感内容要么不上云，要么先自己处理。

**边界**：只能读**这台机器上已登录的你自己账号**。不能读别人的微信，不能绕过登录，
不能读没加载进内存的库。这不是限制，这是它没有变成木马的原因。

**不是全知**：图片和语音只保留 `[图片]` 占位，合并转发和引用的正文也拿不到。
你要的是「信息」，不是「聊天记录备份」，这两者不一样。

**会失效**：微信升级可能换加密参数或签名，届时抓密钥会失败，看
`references/troubleshooting.md`。这类工具天然追着客户端跑，不承诺永久可用。

**重签是可逆的，但要提前留备份**：`--resign` 会在动手前把官方版微信整包备份到
`~/WeChatData/archive/WeChat.app.official-<版本>`（约 1.4GB，需要几十秒和足够磁盘）。
想回到官方签名：

```bash
bash bin/setup-keys.sh --restore-app
```

已经 adhoc 过的 app 不会再备份（备份改过的包没有意义），所以**第一次重签前一定要让它备份成功**。
万一没备份又想恢复，重装微信即可——聊天记录在 Containers 里，重装 app 不动数据。

---

## 老是弹「node 想访问其他 App 的数据」

macOS 15 起多了个 TCC 服务 **App Data**（`kTCCServiceSystemPolicyAppData`）。
只要一个进程去读**别的 App 的容器目录**，系统就弹一次授权框。

我们读的是 `~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files`
—— 微信的沙盒容器，正好踩中。表现是每 15 分钟（每轮同步）弹一次，
点「允许」下次还弹。

**点允许记不住的原因**：这个授权绑定在二进制的**代码要求（code requirement）**上。
`node` 是个命令行进程，路径又落在版本化目录里（`versions/22.23.4-6/bin/node`），
路径一变、或进程每次都是新的，TCC 匹配不上，就重新问。

**一次性解决办法**：把 node 固定到一个路径，再把这个文件加进「完全磁盘访问」。
FDA 比 App Data 更强，记录会绑在文件当前的签名上，之后不再询问。

```bash
bash bin/pin-node.sh
```

它会做两件事：把 node 复制到 `~/WeChatData/bin/node`（**已存在就不覆盖**，
因为文件一变授权又失效），并打印下一步要选的路径。然后手动：

1. 系统设置 → 隐私与安全性 → 完全磁盘访问
2. 点 `+`，按 `Cmd+Shift+G` 粘贴 `~/WeChatData/bin/node`，选中，打开开关
3. 已经开着的终端/Obsidian 建议退出重开一次，让新授权生效

之后所有脚本（`sync.sh` / `sync_guard.sh` / `mcp.sh`）都会优先用这个固定路径的 node。

> 注意：Homebrew 装的 node 是 ~50KB 的壳子，依赖 Cellar 里的 `libnode.dylib`，
> 单独复制出来跑不了。`pin-node.sh` 会自动跳过这种，优先用自带完整二进制的 node。
>
> 授权范围说明：给 node 完全磁盘访问 = 任何 node 脚本都能读全盘。图省事的代价在这里，
> 不放心的话改为每次手动点「允许」，或把同步跑在一台专用机器上。

---

## 目录里都是什么

| 文件 | 给谁看 |
|---|---|
| `SKILL.md` | **给 AI 看**。装在 WorkBuddy / Claude Code 里，AI 读它就知道怎么帮你 |
| `README.md` | 给人看（你正在读的） |
| `references/principle.md` | 想改代码的人：加密格式、表结构、分库机制 |
| `references/troubleshooting.md` | 卡住的人：按症状查，都是踩过的坑 |
| `references/optional-obsidian.md` | L2：分档提纯与 Obsidian 同步 |
| `references/mcp-clients.md` | L3：各客户端接 MCP 的写法 |

---

## 装成 Skill（可选）

想让 AI 常驻调用而不是每次翻文档，按上文「怎么拿到这个包」的 ③④ 放对目录即可：

```bash
cp -r wechat-memory-kit ~/.workbuddy/skills/     # WorkBuddy
cp -r wechat-memory-kit ~/.claude/skills/        # Claude Code
cp -r wechat-memory-kit ~/.agents/skills/        # Codex（注意不是 ~/.codex/skills/）
```

之后直接说「帮我把微信聊天记录导出来」，AI 会自己按 L1 流程走。

---

## 更新日志

**v1.3.7** — 不再每轮弹「node 想访问其他 App 的数据」
- 新增 `bin/pin-node.sh`：把 node 复制到 `~/WeChatData/bin/node` 并固定住。
  macOS 15 的 App Data 授权绑定在二进制签名上，路径一变就失效，固定后授权才留得住
- `sync.sh` / `sync_guard.sh` / `mcp.sh` / `schedule.sh` 统一优先用这个固定路径；
  同时修掉「取最后一个候选」的老问题（原来 brew 版 node 会覆盖自带版，选中的是不确定的）
- `install.sh` 装完自动跑一次 `pin-node.sh` 并提示去开完全磁盘访问
- README 新增「老是弹 node 想访问其他 App 的数据」一节

**v1.3.6** — 检索服务交给 launchd 托管，不再靠"有人开着 Obsidian"续命
- 新增 `bin/mcp.sh` + `com.wechat-memory.mcp` 这个 LaunchAgent：`KeepAlive`，进程挂了
  自动拉起，开机就起，跟 Obsidian 开没开没关系
- `mcp_server.js` 不再写死 Tailscale IP：自动扫 `100.64.0.0/10` 网段认地址，
  换机器/换 tailnet/IP 变了都能自己认出来
- `bash bin/schedule.sh --install` 现在一次装两个（定时同步 + 检索服务）；
  另有 `--install-mcp` / `--uninstall-mcp` 单独管检索服务，`--status` 会显示端口监听
- 装检索服务前会先清掉手动跑的野进程，避免 `EADDRINUSE` 无限重启
- 插件发现 launchd 已托管检索服务就不再自己 spawn（两边拉会撞端口）

**v1.3.5** — MCP 检索服务不再被 Tailscale 的开关牵着走
- 以前 `mcp_server.js` 启动时直接 bind `100.101.85.60`（Tailscale IP），
  Tailscale 没起来就 `EADDRNOTAVAIL` 退出。表现：**Tailscale 一断，mini 再也连不上，
  除非手动重启服务**
- 现在分两份监听：**本机 `127.0.0.1` 先绑上**（插件健康检查、本机自查都能过），
  对外那份每 30 秒看一眼 Tailscale 地址在不在——出现了当场补绑，掉了就关掉等它回来，
  全程不用重启进程、不绑 `0.0.0.0`、不暴露到 Wi-Fi
- 端口已被占用时新进程直接退出，不再拉起一堆重复服务
- 插件健康检查改打 `127.0.0.1`（打 Tailscale 地址会因为地址不在而连环 spawn）
- 修 `install-schedule.command` 的 `cd` 层级：之前退到上一级找 `bin/schedule.sh` 直接报
  `No such file or directory`（退出码 127）

**v1.3.4** — 让「关机再开机自己补上」真的成立
- 找到「数据停在某一天」的两个真凶：① 机器那几天是关着的；② `sync_guard.sh` 的跳过分支
  在 `trap` 之前就 `exit`，一次异常退出留下的锁会让**之后所有轮次全部跳过**。
  现在拿到锁的第一时间就挂 `trap`，锁里写 pid，退出时只清自己的锁
- 插件把「上次成功同步」落盘到 `data.json`（`lastOkAt`）：关机重启后知道欠了多久，
  不会因为内存清零而装死；从没成功过也会直接跑
- 唤醒补跑更及时：除了 60 秒心跳，切回 Obsidian 窗口 / 系统唤醒也会查一次
  （带 2 分钟冷却，避免来回切窗口踢同步进程）
- `ensureMcp` 加 2 分钟冷却：健康检查失败不再连环拉起 node 进程
- 状态栏显示 `微信 09:35`，超过 3 个间隔变成 `微信 09:35 前`
- 新增 `install-schedule.command`：**双击**就在你自己的终端里装 launchd
  （Agent 沙箱里 `launchctl bootstrap` 一律 `error 5`，真终端里可以装上）
- 装了 launchd 的机器上，插件自动改走 `sync_guard.sh`，两边撞车时后来者跳过而不是写坏索引

**v1.3.3** — 定时同步：不再依赖手动跑，也不会"明天就停在昨天"
- 新增 `bin/schedule.sh`：launchd 定时器，默认 15 分钟，`RunAtLoad` 让开机登录后立刻补一次，
  睡眠唤醒后补跑；`--status` 看装载状态、上一轮结果、索引最新时间
- 新增 `bin/sync_guard.sh`：单次同步的包装层——互斥锁（防并发写坏 `search.db`）、
  30 分钟残留锁强制接管、日志超 5MB 轮转、每轮结果写 `state/last_sync.json`
- Obsidian 插件加 `catchUp` 心跳：每 60 秒检查一次，休眠/挂起后落后就补跑，
  不再出现"合盖一晚上，早上还是昨天的数据"
- `schedule.sh` 遇到 `Bootstrap failed: 5` 会明确告知本机 launchd 不可用，并给出插件模式的做法
- 文档补「让它自己跑」一节，写清两种模式的前提与冲突点

**v1.3.2** — 修两个会把流程卡死的坑（mini 实测反馈）
- `prepare_signing_basis` 的 mv 陷阱：旧副本删不掉时 `mv` 会把新包**塞进**旧包里
  （mv 到已存在的目录），包根多出一个 `.app` 子目录，之后每次 `codesign` 都报
  `unsealed contents present in the bundle root`，三种签法全废。
  改成「先把旧目录移走（移不走就停）→ 就位 → 自检包根只有 Contents」
- `grab_all.sh` 的 lldb 不退出：Python 侧已正常 detach，但 lldb CLI 卡在内核等待里，
  前台 `wait` 把整条流水线吊死（实测挂了 17 分钟，而 key 早抓齐了）。
  改成后台运行 + `采集秒数+60` 超时强杀，并保证微信一定从 STOP 恢复
- 修 `✓ 重签完成（策略 ）` 里策略名空白

**v1.3.1** — 重签在多台机器上都跑得过去
- 修 `setup-keys.sh` 备份那步的变量拼接 bug：`$BAK（` 在 bash 3.2 下会被读成
  变量名 `BAK（`，`set -u` 直接 unbound variable 退出。凡是 `$VAR` 紧跟全角标点的都改成 `${VAR}`
- `/Applications/WeChat.app` 不可写（属主 root、无免密 sudo）时，自动复制一份官方包到
  `~/Applications/WeChat.app` 再签。原版一个字节不动，不用 sudo
- `--resign` 改成「三种签法依次试 + 每种真启动一次验证」：原样 `--deep` → 原样不 `--deep`
  → 只留 `cs.*` 并删 `embedded.provisionprofile`。全失败自动还原官方版
- 针对 macOS 26.3+ 的 `error 163`（签名有效但被 launchd 拒之门外）给出明确诊断
- 退出微信不再依赖 Apple Events：`osascript` 被拦时自动降级 TERM → KILL
- `--check` 补齐 lldb / app 可写 / 官方备份 / 已抓密钥数，不再只有签名两行
- 抓密钥加 `CCKeyDerivationPBKDF` 断点：微信 4.1.10+ 有一批版本不缓存 key，
  只给 passphrase，由 `bin/keypool.js` 按各库 salt 做 PBKDF2-HMAC-SHA512 派生
- 新增 `bin/keypool.js`（页头校验 + 候选池 + 派生）、`bin/find_key.js`（单库找 key）

**v1.3** — 一次抓全 29 个库
- 第一环扩到「明文 + 索引」：`extract.sh` 完成后自动建索引并跑 `verify.js` 出 PASS/FAIL
  （`--no-index` 可回到只要明文）
- 新增 `bin/verify.js`：明文库数/可读性/索引条数/时间范围/年份分布/抽样正文，一次看全
- 多账号加固：`WECHAT_ACCOUNT` 精确指定账号；检测到多个号时打印候选清单并写
  `state/accounts.json`，不再静默按「文件最新」解错号
- `--resign` 前自动备份官方版微信到 `base/WeChat.app.official-<版本>`，新增
  `--restore-app` 还原；备份判据用「是否 adhoc 签名」而非 get-task-allow
- 新增 `setup-keys.sh --deep`：重启微信并在启动瞬间冻结，一次抓齐全部库的密钥
  （原来对着运行中的微信抓，只能拿到被首次打开的几个）
- 新增 `decrypt_all.js`（批量解密全部库）、`match_keys.js`（按 SQLCipher 页头校验匹配密钥）、
  `plain_report.js`（29 库覆盖率报告）
- 索引纳入 `biz_message_0` 公众号消息，并修正公众号 XML 的 CDATA 解析
  （不修的话 15 万条里 99.9% 会被判成空）
- 新增 `state/skip_sessions.json`：按会话屏蔽 + 按消息标签精细过滤噪声通知
- 修掉 `SELF` 写死的问题，换账号也能正确识别「自己发的消息」

**v1.2** — 跨分库合并导出、清单增加 `missing_shards`、`--core` 精简安装

**v1.1** — 密钥校验改看 SQLCipher 页头（原来比 `SQLite format 3` 会全部误判失败）
