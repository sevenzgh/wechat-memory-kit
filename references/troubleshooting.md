# 排错：踩过的坑，别再踩一遍

按「症状 → 原因 → 做法」组织。遇到新问题先在这里搜关键词。

## 抓密钥

### `task_for_pid = 5 ((os/kern) failure)`

**不是脚本 bug，是签名问题。** macOS 拒绝读别的进程内存，除非目标进程允许调试。

两个条件必须同时满足：

1. 微信不带 Hardened Runtime → `codesign -dv --verbose=2 WeChat.app | grep flags`
   出现 `flags=0x10000(runtime)` 就是带，必须重签
2. 签名含 `get-task-allow` → `codesign -d --entitlements - WeChat.app | grep get-task-allow`

**只做 adhoc 重签、不注入 entitlements 是不够的**——这是最容易漏的一步。
正确的重签要「导出原 entitlements → 追加 get-task-allow → 带它重签」，
否则微信的沙箱权限会丢，读不到自己的容器数据。

```bash
bash bin/setup-keys.sh --resign
```

### 重签后微信打不开：`error 163` / `Launchd job spawn failed`

```
$ open -a ~/Applications/WeChat.app
The application ... cannot be opened for an unexpected reason, error=Error Domain=RBSRequestErrorDomain Code=5 "Launch failed."
   NSPOSIXErrorDomain Code=163 "Launchd job spawn failed"
```

**签名本身是好的**——`codesign --verify --deep --strict` 能过、`spctl -a` 也能过，
是 launchd 在 spawn 阶段把包拒了。macOS 26.3 起，受限 entitlements
（`app-sandbox`、`application-identifier`、`associated-domains` 等）会和 adhoc 签名
里的「没有 team」冲突，于是起不来。

判断方法：把**未重签**的官方包放在同一路径用同样的 `open` 启动 —— 能起来就说明
问题在签名，不在路径、属主或 `ditto` 拷贝。

`--resign` 现在会自己处理：三种签法依次试，每种都真启动一次验证，全失败就自动还原官方版。

| 顺序 | 签法 |
|---|---|
| 1 | 原 entitlements + `get-task-allow`，`--deep` |
| 2 | 同上但不 `--deep`（`--deep` 会污染嵌套 helper 的 entitlements） |
| 3 | 只留 `com.apple.security.cs.*` + `get-task-allow`，删 `embedded.provisionprofile` |

第 3 种剥掉了沙盒声明，微信可能会去找 `~/Documents/xwechat_files`，表现像全新安装。
旧数据仍在 `~/Library/Containers/com.tencent.xinWeChat/` 里，`--restore-app` 可退回官方版。

### 权限正常，但一个 key 都抓不到（微信 4.1.10+）

那批版本不再把 SQLCipher 的 enc_key 留在内存里，只在建连瞬间用 passphrase 现场派生：

```
enc_key = PBKDF2-HMAC-SHA512(passphrase, salt, 256000 轮, 32 字节)
```

所以 `CCCryptorCreate` 断点是空的。脚本已经同时挂上 `CCKeyDerivationPBKDF`，
抓到 passphrase + salt 后再按各库自己的 salt 派生（`bin/keypool.js`）。

`--deep` 的日志里如果出现 `pbkdf pass=... salt=... rounds=...`，说明走的就是这条路。

### 一个库都扫不到，但权限正常

- 微信没登录（库根本没加载）
- 只开了主窗口：点开任意几个聊天，让消息库真正映射进内存
- 微信刚更新过：签名被换回官方版，重跑 `--resign`
- 断点没命中：确认微信窗口是打开的，并且有消息在流动（切个聊天、翻一下记录）

### 抓到了 key 但解不开

按页头校验（`0x10 0x00` + 偏移 4 的 `0x50`）误判概率极低，真解不开通常是：

- 库正在被微信写入（WAL 未落盘）→ 退出微信后再解，或重跑一次
- 抓到的 key 属于别的库（每个库一把）→ 看 `--deep` 输出的「匹配」段，确认是逐个匹配上的
- 微信刚更新过，页格式变了 → 看 `references/principle.md` 的页结构说明再核对

### 只解出最近几个月，历史消息没有

微信把消息按时间切进 `message_0.db ~ message_8.db`。老分库的密钥只有它被微信
加载进内存之后才拿得到，所以常见情况是只抓到 `message_0`。

做法：在微信里把某个聊天往上翻到很早的消息，触发老分库加载，再跑一次
`bash bin/setup-keys.sh`（已有密钥的库会自动跳过，很快）。

补不上的分库会写进 `export/manifest.json` 的 `missing_shards`，不会静默丢。

### 扫描很慢，以为卡死

二进制全扫要遍历几 GB 进程内存，单库 10~60 秒属正常。脚本有 `[3/11]` 这样的进度号，
看到数字在动就没卡。

## 同步

### `解密后无法打开 —— 密钥已失效`

微信重新登录过，密钥换了。重跑 `bash bin/setup-keys.sh`。

### 导出 0 条

先看清单 `~/WeChatData/export/manifest.json` 里的 `totals.messages`。

要看某个会话为什么不出来，直接调导出器，参数顺序是：

```
node bin/export_messages.js <输出目录> <-1 表全量> <库1> [库2 ...]
```

**库可以给多个**，同一个会话跨分库的历史会被合并排序。别把 `--force` 之类的标志
塞进第 2 个参数，会被当成每会话条数解析成 `NaN`。

### vault 里一堆点不开的灰链

会话原文在 `~/WeChatData/sessions`，不在 vault 里。所以主题页、待办页**不应该**生成
`[[会话名]]` 双链，只能显示纯文本（反引号包起来）。如果出现了灰链，检查
`build_topics.js` 的 `sessionLabel()` 和 `extract_todo.js` 的 `linkOf()` 是否又改成双链了。

### 同步把 vault 撑大

默认只写提纯层（待办 / 主题 / 人物），几十 KB。如果体积上到 MB，多半是漏了
`sync_raw.js`（学习档原文整群同步）。它默认关闭，`--with-raw` 才开。

## 调度

### `launchctl bootstrap` 报 `5: Input/output error`

这台机器加载不了第三方 LaunchAgent。已验证不是配置问题：`plutil -lint` 通过、
目录权限正常、`gui/501` domain 活跃，连只有 `Label + /usr/bin/true` 的最小 plist 也失败。

`crontab` 则直接 `operation not permitted`。

**做法：用 Obsidian 插件当调度器**（见 SKILL.md）。插件里 `setInterval` 调 `bin/sync.sh`，
状态栏显示时间。排查插件是否加载，看 `/tmp/wechat_sync_plugin.log`。

### 后台起的 node 服务过一会儿就没了

从工具/脚本里 `node x.js &` 起的进程会随父 shell 退出被杀。要么用插件 detached 拉起，
要么用 `nohup` 之外的方式（受管后台任务）。这是环境特性，不是服务的问题。

## 跨设备 / MCP

### 本机 curl 连不上 Tailscale 地址

本机可能开着代理（如 7897），curl 会走代理。测内网地址必须：

```bash
curl --noproxy '*' http://<tailscale-ip>:8799/health
```

### 对方显示连上了但 `Tools: (none)`

- **Codex**：0.44.0 之前的版本连远程 MCP 后工具列表是空的，升级
- 用 IP 而不是 MagicDNS 域名：对方机器上 MagicDNS 没开时域名解析不了，
  `100.x.x.x` 是固定分配的内网 IP，不依赖 DNS
- 检查 token 是否一致：`state/mcp_token` 与对方配置里的 Bearer 值

### 看对方到底连上没有

服务会写 `state/mcp_access.log`，一行一次请求，只记元信息（时间、来源 IP、方法、
是否放行、工具名），**不记聊天内容**。

- 只有你自己的 IP → 对方根本没连
- 出现对方 IP 但 `DENY` → token 不对
- 出现对方 IP 且 `OK` → 通了

## 分类效果不对

### 某个群被分错档

在 `tiers.json` 的 `overrides` 里用**会话 ID** 精确指定，优先级最高：

```json
"overrides": {
  "12345678@chatroom": { "name": "群名", "tier": "digest", "note": "为什么这么定" }
}
```

不要为了一个群去改 `rules` 里的正则——那条规则会命中一大片。

### 关键词误伤

生活档用单字（如「奶」）会命中「成人奶粉」这类工作词。**规则必须用词组，不要用单字。**
同理，16~19 位数字的银行卡正则会误伤 URL 参数和订单号，必须要求带上下文词
（账号 / 卡号 / 开户行）。网盘的 `?pwd=` 是提取码不是密码，要单独排除。

### 规则顺序导致误判

`rules` 是**先命中者赢**。如果「平台」规则写在「学习」之前，一个聊小红书的 AI 学习群
会被判成工作。把更具体的规则放前面。

## 密钥校验：最容易搞错的一处

判断一把 key 对不对，**不能**拿解密结果的前 15 字节去比 `SQLite format 3`。

SQLCipher 第 1 页的布局是：`[0:16]` 是 salt（明文，不参与加密）、`[16:4016]`
是加密数据、`[4016:4032]` 是 IV、`[4032:4096]` 是 HMAC。SQLite 魔数是**明文
写回**的，根本不在密文里。

正确判断是看解密出来的页头字段：

- 字节 0-1 = 页大小 4096（`0x10 0x00`）
- 字节 4   = reserved 80（`0x50`）
- 字节 5   = 64（`0x40`）

这个错误会让**所有本来正确的密钥都判成失败**——第一轮就是这么把 9 个可解的
库全判成「解不开」，白折腾了半天。
