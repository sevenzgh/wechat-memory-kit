# 把检索服务接到各个 AI 客户端

> **这是 L3（可选增值)。** 第一环（解密导出明文）不需要这一步。
> 只有当你想要「用另一台设备上的 AI 直接查这台机器的微信记录」时才需要。

服务端只做一件事：`POST http://<tailscale-ip>:8799/mcp`，Bearer 鉴权，五个只读工具。
客户端怎么配，各家不同。

先拿到两个值：

```bash
# 地址：启动 mcp_server.js 时会打印
node bin/mcp_server.js

# token
cat ~/WeChatData/state/mcp_token
```

## 通用检查

配完先在外层验一次，排除客户端自身的问题：

```bash
curl --noproxy '*' -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  http://<ip>:8799/mcp
```

返回里有 `"name":"wechat_search"` 就说明服务端没问题，问题在客户端配置。

## WorkBuddy

编辑 `~/.workbuddy/mcp.json`：

```json
{
  "mcpServers": {
    "wechat": {
      "type": "http",
      "url": "http://<ip>:8799/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

保存后，在「+ → 连接器 → 管理连接器 → 自定义连接器 → 配置 MCP」里找到它并点**信任**。
信任之后**要新开一轮对话**，旧对话的工具列表不会热更新。

## Claude Code

```bash
claude mcp add --transport http wechat http://<ip>:8799/mcp \
  --header "Authorization: Bearer <token>"
```

`claude mcp list` 能看到 `wechat: connected` 即可。

## Codex

编辑 `~/.codex/config.toml`（CLI 与 IDE 扩展共用同一份）：

```toml
[mcp_servers.wechat]
url = "http://<ip>:8799/mcp"
http_headers = { Authorization = "Bearer <token>" }
tool_timeout_sec = 60
```

三个注意：

1. **用 IP 不用 MagicDNS 域名**。对方机器没开 MagicDNS 时域名解析不了，
   `100.x.x.x` 是固定内网 IP，不依赖 DNS。
2. **用 `http_headers` 而不是 `bearer_token_env_var`**。后者更安全，但 macOS 上由
   launchd / IDE 拉起的进程读不到 `.zshrc` 里 export 的变量，结果是连上但一直 401。
3. **版本要 ≥ 0.44.0**。旧版本连远程 MCP 后显示 `Tools: (none)`，看着像连上，其实空的。

## Cursor

`~/.cursor/mcp.json`，结构同 WorkBuddy：

```json
{
  "mcpServers": {
    "wechat": {
      "url": "http://<ip>:8799/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## 怎么确认对方真的连上了

服务端日志 `~/WeChatData/state/mcp_access.log`，一行一次请求：

```
2026-01-01 13:08:48  ⇥  100.65.146.126  ⇥  POST /mcp  ⇥  OK  ⇥  wechat_search
```

- 只有本机 IP → 对方没连上（工具没加载，或还在旧对话里）
- 有对方 IP 但 `DENY` → token 不一致
- 有对方 IP 且 `OK` → 通了，后面就是调优工具描述的事

## 服务保活

Air 合盖休眠 = 对方断连，这是「本机提供服务」这个方案的固有代价。

如果机器上 launchd 可用，可以写一个 KeepAlive 的 plist；不可用的话（`bootstrap` 报 EIO），
用本包附带的 Obsidian 插件，它每次同步顺带探一次 `/health`，挂了就重新拉起。

## 一个判断

MCP 的价值不止「对话时查一下」。接上之后，另一台机器上的 AI 可以把它当**数据源**跑长任务：
「把上个月所有群里提到 X 的消息整理成时间线」「每周一把关键信息汇总成报告」。
这类任务要连续调几十次检索，正是 Codex 这类 agent 擅长的，而不是聊天窗口擅长的。
