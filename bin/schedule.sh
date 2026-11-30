#!/bin/sh
# schedule.sh — 用 launchd 让同步脱离 Obsidian，关机后开机自动恢复。
#
#   bash bin/schedule.sh --install        # 每 15 分钟 + 开机/登录自动跑（默认）
#   bash bin/schedule.sh --install 600    # 自定义秒数
#   bash bin/schedule.sh --status         # 看装载状态与最近一次结果
#   bash bin/schedule.sh --run            # 立刻同步一次（前台）
#   bash bin/schedule.sh --uninstall
#
# 为什么要 launchd：Obsidian 插件那条路只在 Obsidian 开着时有效，
# 一关机就断，开机也不会自己补。launchd 是系统级的：
#   RunAtLoad      → 登录后立刻补跑一次
#   StartInterval  → 之后每 N 秒一次，睡眠中不跑、唤醒后补跑
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
GUARD="$ROOT/bin/sync_guard.sh"
MCPLAUNCH="$ROOT/bin/mcp.sh"
PLIST_DIR="$HOME/Library/LaunchAgents"
LABEL="com.wechat-memory.sync"
PLIST="$PLIST_DIR/$LABEL.plist"
LABEL_MCP="com.wechat-memory.mcp"
PLIST_MCP="$PLIST_DIR/$LABEL_MCP.plist"
DOMAIN="gui/$(id -u)"
DEFAULT_SECS=900

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

[ -f "$GUARD" ] || die "找不到 $GUARD（工具包不完整）"
[ -d "$ROOT/node_modules" ] || die "依赖还没装：先跑 bash install.sh --core，再回来装定时任务"

status_now() {
  say "== 定时同步状态 =="
  if [ -f "$PLIST" ]; then
    SECS=$(/usr/libexec/PlistBuddy -c "Print :StartInterval" "$PLIST" 2>/dev/null || echo "?")
    say "配置文件 : $PLIST"
    say "间隔     : ${SECS} 秒"
  else
    say "配置文件 : 未安装"
  fi

  if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    PID=$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | awk -F'= ' '/^\tpid =/{print $2; exit}')
    LAST=$(launchctl print "$DOMAIN/$LABEL" 2>/dev/null | awk -F'= ' '/last exit code/{print $2; exit}')
    say "装载     : 是（pid ${PID:-无}，上次退出码 ${LAST:-?}）"
  else
    say "装载     : 否（没在运行）"
  fi

  NODE=""
  for c in "$HOME/WeChatData/bin/node" "$HOME"/.workbuddy/binaries/node/versions/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && { NODE="$c"; break; }
  done
  if [ -n "$NODE" ]; then
    DATA=$( "$NODE" -e "try{process.stdout.write(require('$ROOT/bin/config').DATA)}catch(e){}" 2>/dev/null )
  fi
  [ -n "${DATA:-}" ] || DATA="$HOME/WeChatData"

  MARK="$DATA/state/last_sync.json"
  if [ -f "$MARK" ]; then
    say "上一轮   : $(cat "$MARK")"
  else
    say "上一轮   : 还没跑过定时同步"
  fi

  IDX="$DATA/index/search.db"
  if [ -f "$IDX" ]; then
    ROW=$(sqlite3 "file:$IDX?mode=ro" \
      "select ifnull(datetime(max(ts),'unixepoch','localtime'),'-')||' | '||count(*)||' 条' from messages;" 2>/dev/null)
    say "索引现状 : ${ROW:-读不到}"
  fi

  say ""
  say "== 检索服务 =="
  if launchctl print "$DOMAIN/$LABEL_MCP" >/dev/null 2>&1; then
    say "装载     : 是（KeepAlive，挂了会自动拉起）"
    lsof -nP -iTCP:8799 -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print "监听     : "$9}'
  elif [ -f "$PLIST_MCP" ]; then
    say "装载     : 配置文件在但没装进 launchd，跑 bash bin/schedule.sh --install-mcp"
  else
    say "装载     : 未交给 launchd（靠 Obsidian 插件保活）"
    lsof -nP -iTCP:8799 -sTCP:LISTEN 2>/dev/null | awk 'NR>1{print "当前监听 : "$9}'
  fi
}

install_mcp() {
  [ -f "$MCPLAUNCH" ] || die "找不到 $MCPLAUNCH（工具包不完整）"
  mkdir -p "$PLIST_DIR" "$ROOT/logs" || die "建不了目录"

  cat > "$PLIST_MCP" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL_MCP}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${MCPLAUNCH}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${ROOT}/logs/mcp.out.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT}/logs/mcp.err.log</string>
</dict>
</plist>
PLISTEOF

  plutil -lint "$PLIST_MCP" >/dev/null 2>&1 || die "plist 格式校验失败：$PLIST_MCP"

  # 接管前先清掉「谁在手动跑」的野进程，否则新进程会 EADDRINUSE 反复重启
  if lsof -nP -iTCP:8799 -sTCP:LISTEN >/dev/null 2>&1; then
    say "8799 上已有进程在跑，先清掉再交给 launchd"
    pkill -f "bin/mcp_server.js" 2>/dev/null
    sleep 1
  fi

  launchctl bootout "$DOMAIN/$LABEL_MCP" 2>/dev/null
  if launchctl bootstrap "$DOMAIN" "$PLIST_MCP" 2>/dev/null; then
    say "✓ 检索服务已交给 launchd：挂了自动拉起，Tailscale 起来自动补绑"
    say "  日志：$ROOT/logs/mcp.out.log"
    return 0
  fi
  rm -f "$PLIST_MCP"
  say "✗ 检索服务的 launchd 也没装上（同样的 error 5）"
  say "  受限 shell 里装 = 换真终端；真终端也不行 = 靠 Obsidian 插件保活"
  return 1
}

case "${1:---install}" in
  --install)
    SECS="${2:-$DEFAULT_SECS}"
    case "$SECS" in
      ''|*[!0-9]*) die "间隔要写秒数，比如 --install 900（15 分钟）" ;;
    esac
    [ "$SECS" -ge 60 ] || die "间隔至少 60 秒，建议 900"

    mkdir -p "$PLIST_DIR" "$ROOT/logs" || die "建不了目录"

    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${GUARD}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${ROOT}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>HOME</key>
    <string>${HOME}</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
  </dict>
  <key>StartInterval</key>
  <integer>${SECS}</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>LowPriorityIO</key>
  <true/>
  <key>Nice</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>${ROOT}/logs/launchd.out.log</string>
  <key>StandardErrorPath</key>
  <string>${ROOT}/logs/launchd.err.log</string>
</dict>
</plist>
PLISTEOF

    plutil -lint "$PLIST" >/dev/null 2>&1 || die "plist 格式校验失败：$PLIST"

    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
    if launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null; then
      say "✓ 已装载：每 $((SECS / 60)) 分钟一次，登录/开机后自动补跑"
      say "  配置：$PLIST"
      say "  日志：$ROOT/logs/sync.log"
      say "  立即补一次：bash bin/schedule.sh --run"
    else
      rm -f "$PLIST"
      say "✗ 这个进程没权限跟 launchd 的 gui 域说话（Bootstrap error 5）"
      say ""
      say "  分两种情况："
      say "  ① 你是在 AI Agent / 受限 shell 里跑的 → 换到「终端.app」里再跑一次同样的命令，"
      say "     或者直接双击工具包根目录的 install-schedule.command"
      say "  ② 你本来就在终端.app 里 → 这台 macOS 就是不让装（26 对后台项收得很紧），"
      say "     用插件模式，效果一样，不用再折腾："
      say "       cp -r obsidian-plugin/wechat-sync <vault>/.obsidian/plugins/"
      say "       插件设置里间隔填 15（默认就是）"
      say "       系统设置 → 通用 → 登录项，把 Obsidian 打开"
      exit 1
    fi

    say ""
    say "提醒：如果 Obsidian 里的 wechat-sync 插件还开着自动同步，两边会撞车。"
    say "      guard 有互斥锁，后来者会跳过，不会写坏索引；要彻底清静就把插件间隔调大。"
    say ""
    install_mcp || true
    ;;

  --install-mcp)
    install_mcp
    ;;

  --uninstall-mcp)
    launchctl bootout "$DOMAIN/$LABEL_MCP" 2>/dev/null
    rm -f "$PLIST_MCP"
    say "✓ 已移除检索服务的 launchd 托管（数据不动）"
    ;;

  --uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
    rm -f "$PLIST"
    launchctl bootout "$DOMAIN/$LABEL_MCP" 2>/dev/null
    rm -f "$PLIST_MCP"
    say "✓ 已移除定时同步与检索服务托管（数据不动，索引保持现状）"
    ;;

  --status)
    status_now
    ;;

  --run)
    say "开始同步（前台，可能要 1-3 分钟）…"
    /bin/sh "$GUARD"
    RC=$?
    say ""
    status_now
    exit "$RC"
    ;;

  -h|--help|*)
    say "用法：bash bin/schedule.sh [--install [秒] | --install-mcp | --status | --run | --uninstall]"
    say "  --install      默认 900 秒（15 分钟）+ 开机自动跑，并顺带托管检索服务"
    say "  --install-mcp  只托管检索服务（KeepAlive，Tailscale 起来自动补绑）"
    say "  --status       看装载状态、上一轮结果、索引最新时间、检索服务监听"
    say "  --run          立刻同步一次"
    say "  --uninstall    两个都卸掉"
    ;;
esac
