# L2（可选）：分类提纯与 Obsidian 同步

**这不是必做的。** 第一环跑通、明文已经在 `~/WeChatData/` 里之后，
如果你还想要「按主题整理、抽待办、给某个人建人物页」，再做这一步。

## 一句话原理

第一环产出的是**全量原文**。L2 在原文之上做三件事：

1. **分档**：把几百个会话分成 工作 / 学习 / 生活 / 只看趋势 / 不处理
2. **提纯**：从命中档位的会话里抽待办、按主题聚合、按人聚合
3. **落库**：只把提纯结果写进 Obsidian（几万字 → 几十 KB）

原文本身**不进 Obsidian**，留在 `~/WeChatData/sessions/`。

## 装法

```bash
bash install.sh          # 不带 --core，会建 vault 和分类模板
node bin/sync.js         # 第一次：导出 + 分类 + 待办 + 主题 + 索引
```

如果之前已经装过 `--core`，直接跑 `node bin/sync.js` 也行——它会自动补上
缺的 `tiers.json` / `topics.json` / `people.json`，不用重装。

## 档位怎么定

配置文件 `~/WeChatData/state/tiers.json`：

```json
{
  "rules": [
    { "tier": "learn", "match": { "words": ["AI", "大模型", "出海"] } },
    { "tier": "work",  "match": { "words": ["订单", "发货", "对账", "投放"] } }
  ],
  "overrides": {
    "12345678@chatroom": "skip"
  }
}
```

- `rules` 按顺序匹配，**先命中先生效**，所以把「学习」放在「平台」前面
- `overrides` 用会话 ID 精确指定，优先级最高，用来兜住误判
- 五个档位：`full`（工作，参与待办/主题）、`learn`（学习）、`life`（生活，不参与业务统计）、
  `digest`（只要趋势周报）、`skip`（公众号/无意义，完全不处理）

**第一次跑出来的分类一定有错。** 打开 `~/WeChatData/groups_draft.md`，
那是一张表格，直接改档位列，再跑一次 `node bin/sync.js` 生效。

## 会话记录在哪

```
~/WeChatData/
├── sessions/           # 每会话一个 Markdown（原文，不进 iCloud）
├── export/             # messages.jsonl + manifest.json
├── state/
│   ├── plain/          # 解密后的 SQLite
│   ├── tiers.json      # 档位规则
│   ├── topics.json     # 主题定义
│   └── people.json     # 要盯的人
└── groups_draft.md     # 分类草稿，改这里
```

## 主题页

`~/WeChatData/state/topics.json` 定义主题。两种统计口径：

- **关键词型**：全库扫关键词，适合「AI 学习」这种散落各处的话题
- **scope 型**：按会话来源整群纳入，适合「某个社群」——群里聊的是工具细节，
  很少出现社群名字，靠关键词只能抓到零星几条

Zombie 页面会自动清理：主题没命中就不生成页面。

## 人物页

`~/WeChatData/state/people.json` 名单里的人才会生成页面：

```json
[{ "wxid": "wxid_xxx", "name": "某某", "relation": "老板" }]
```

**一定要按 wxid，不要按名字。** 实测数据里「李强」可能是两个人，同一个人在不同群
还有不同群昵称，只有 wxid 能区分。

生成两套文件：

| 文件 | 谁写 | 会被覆盖吗 |
|---|---|---|
| `02_人物/某某.md` | 脚本 | 每次同步重写 |
| `02_人物/某某 · 决策画像.md` | 人或 AI 手写 | 永不覆盖 |

分开的原因很实际：如果合成一份，每 5 分钟一次的同步会把你写的分析冲掉。

## 定时同步（可选）

`launchd` 和 `crontab` 在某些 macOS 版本上不可用（`bootstrap` 报 EIO、
`crontab` 报 operation not permitted）。本包附一个 Obsidian 插件当调度器：

```bash
mkdir -p "<vault>/.obsidian/plugins/wechat-sync"
cp obsidian-plugin/wechat-sync/* "<vault>/.obsidian/plugins/wechat-sync/"
```

然后在 Obsidian 设置 → 第三方插件里启用。插件每 5 分钟调一次 `bin/sync.sh`，
状态栏显示上次同步时间。启用社区插件必须用户手动点一次。

同步是幂等的：内容没变的文件不重写，所以不会让 iCloud 反复上传。

## 常用命令

```bash
node bin/sync.js                  # 完整同步
node bin/sync.js --quiet          # 静默，给定时任务用
node bin/sync.js --core           # 只跑第一环
node bin/build_index.js --rebuild # 索引结构变了才需要全量重建
node bin/inventory.js             # 单独重算分类草稿
```
