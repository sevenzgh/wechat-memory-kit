# 原理：微信 4.x 的数据是怎么加密和组织的

这一页解释「为什么脚本要这么写」。改动代码前先读一遍，能省掉大量试错。

## 一、目录结构

```
~/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/
└── <wxid>_<4位hash>/
    └── db_storage/
        ├── message/message_0.db      当前消息库（百 MB 级）
        ├── message/message_1..8.db   滚动归档（更早的历史）
        ├── contact/contact.db        联系人 + 群（几万条）
        ├── session/session.db        会话列表
        └── sns/sns.db                朋友圈
```

`<wxid>_<4位hash>` 这个目录名有用：去掉尾巴就是**本人 wxid**。脚本靠它判断
「哪条消息是我发的」，不需要用户手填。

## 二、SQLCipher 4 的页格式（实测）

```
每页 4096 字节
reserved 80 字节 = IV(16) + HMAC-SHA512(64)
┌────────────┬──────────────────────┬──────────┬────────────┐
│ salt(16)   │ ciphertext(4000)     │ IV(16)   │ HMAC(64)   │
└────────────┴──────────────────────┴──────────┴────────────┘
0            16                     4016       4032        4096
```

- **只加密 `16..4016` 这一段**，salt、IV、HMAC 都是明文
- IV 就在页尾往前 80 字节处，**不用自己派生**
- 每页一次 AES-256-CBC，`autoPadding(false)`
- 第 1 页前 16 字节的 `"SQLite format 3\0"` 不加密（SQLCipher 解密后自己 memcpy 回去），
  所以第 1 页要从 offset 16 开始解

页头是 `10 00 02 02 50 40 20 20`：
- `10 00` 页大小，**大端**
- `02 02` WAL 版本。早期版本误判成 `01 01`（rollback journal），导致真实页全被拒绝，
  白扫了 32 亿个候选。这是本工具最重要的一个修正。

**每库一把独立密钥**，不存在一把通吃。所以抓密钥要逐库验证。

## 三、密钥从哪来

密钥不在磁盘上，只在微信进程内存里 —— SQLCipher 打开库时把它喂给 CommonCrypto。

本包用**断点抓取**：lldb 在 `CCCryptorCreate` / `CCCrypt` 上下断点，命中时从参数里读出
`keyData`（32 字节裸二进制）。这是目前唯一稳定的办法。

**为什么不扫描内存**：微信的 key 在内存里是裸 32 字节二进制，不是 hex 字符串。按
「扫字符串找 64 位 hex」的思路扫，候选数恒为 0；按 8 字节步长全扫几 GB 又太慢，
而且 4.x 的内存布局每次启动都在变。断点法直接盯住加密调用，一次就能拿全。

**微信 4.1.10+ 的变化**：有一批版本不再把 `enc_key` 常驻内存，只在建连瞬间用
passphrase 现场派生：

```
enc_key = PBKDF2-HMAC-SHA512(passphrase, salt, 256000 轮, 32 字节)
```

这种版本上 `CCCryptorCreate` 永远不会命中。所以要同时挂 `CCKeyDerivationPBKDF`
断点，从 `x1`(password) / `x2`(len) / `x3`(salt) / `x4`(saltLen) / `x6`(rounds)
读出原料，交给 `bin/keypool.js` 按各库自己的 salt 派生再逐个校验。
`--deep` 的日志里出现 `pbkdf pass=… salt=… rounds=…` 就说明走的是这条路。

**校验方式（关键设计）**：SQLCipher 的第 1 页是这么排的——

| 区间 | 内容 |
|---|---|
| `[0:16]` | salt，明文，**不参与加密** |
| `[16:4016]` | 密文 |
| `[4016:4032]` | IV |
| `[4032:4096]` | HMAC |

拿候选 key 和页里现成的 IV 去 AES-256-CBC 解 `[16:4016]`，得到明文后看页头：
前两字节 `0x10 0x00`（page size 4096 的大端写法）、偏移 4 为 `0x50`。

⚠️ 一个踩过的坑：**不要拿解密结果去比 `"SQLite format 3"`**。第 1 页前 16 字节是 salt，
不是文件头；微信写回时魔数又是明文，按前 15 字节比较会全部失配，误判成「所有 key 都错」。

## 四、消息表结构

- 每个会话一张表：`Msg_<md5(username)>`，表名是会话 wxid 的 MD5
- `Name2Id` 把 `rowid` 映射回 `user_name`（wxid）
- `message` 表主键 `local_id`，还有 `server_id`、`sort_seq`、`real_sender_id`、`local_type`、`message_content`

### 判断「谁发的」必须用 `real_sender_id`

**不能看正文前缀。** 群消息正文常是 `"wxid_xxx:\n内容"`，但广告、系统推送、部分转发
消息没有这个前缀，会被误判成「我发的」。早期版本因此把大量推送算进待办。

正确做法：`real_sender_id` → `Name2Id` → wxid → 再过一遍昵称映射。

### 其它坑

- `local_type` 要 `& 0xFFFFFFFF` 才是真实类型（高位是扩展标志）
- `WCDB_CT_message_content` 非 0 时正文可能是 **zstd 压缩**（魔数 `28 b5 2f fd`），要先解压
- 群成员显示名：`real_sender_id` 给的是 wxid，同一个人的群昵称每个群都不一样，
  只有 wxid 跨群唯一

## 五、为什么索引单独建一张表

不直接搜解密后的 `message_0.plain.db`，三个原因：

1. 部分正文是 zstd 压缩的，每查一次解一次，15 万条会慢到没法用
2. 发送者是数字 ID，每次都要 Join `Name2Id`
3. 那个库每 5 分钟被微信重写，不能在上面建索引

所以单独压一份 `~/WeChatData/index/search.db`，只留 `(session, ts, sender_id, body)`。

**用 LIKE 不用 FTS5。** FTS5 的 trigram 分词器对**两个汉字**的词（"氨糖"、"鱼油"）
匹配不到；而十几万行的 `LIKE '%词%'` 全表扫实测只要十几毫秒，够快，也没有分词歧义。
