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
PLIST_DIR="$HOME/Library/LaunchAgents"
LABEL="com.wechat-memory.sync"
PLIST="$PLIST_DIR/$LABEL.plist"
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
  for c in "$HOME"/.workbuddy/binaries/node/versions/*/bin/node /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && NODE="$c"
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
      say "✗ 这台机器的 launchd 拒绝装载系统服务（BootStrap error 5）"
      say "  常见于被 MDM 管控、或沙盒限制的终端环境。"
      say "  改用 Obsidian 插件模式即可："
      say "    cp -r obsidian-plugin/wechat-sync <vault>/.obsidian/plugins/"
      say "    再在插件设置里把间隔设为 15，并把 Obsidian 加入「登录项」"
      exit 1
    fi

    say ""
    say "提醒：如果 Obsidian 里的 wechat-sync 插件还开着自动同步，两边会撞车。"
    say "      把插件间隔调到很大（比如 1440），或者只留它看住 MCP 服务。"
    ;;

  --uninstall)
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null
    rm -f "$PLIST"
    say "✓ 已移除定时同步（数据不动，索引保持现状）"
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
    say "用法：bash bin/schedule.sh [--install [秒] | --status | --run | --uninstall]"
    say "  --install    默认 900 秒（15 分钟）+ 开机自动跑"
    say "  --status     看是否装载、上一轮结果、索引最新时间"
    say "  --run        立刻同步一次"
    ;;
esac
