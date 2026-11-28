#!/bin/bash
# grab_all.sh — 重启微信，在它初始化数据库之前把进程冻住，一次抓全部密钥。
#
# 为什么需要「重启」：微信启动时把所有库的 SQLCipher 连接一次性建好，密钥
# 就此常驻；之后你点收藏、点图片走的都是已有连接，不会再调加密初始化。
# 所以对着一台已经跑起来的微信翻聊天，只能抓到「恰好被首次打开」的那几个库，
# 剩下的永远抓不到。要抓全，必须在启动瞬间拦。
#
# 为什么不能 `lldb -- WeChat`：微信是沙盒应用，_libsecinit_appsandbox 必须由
# launchd 提供环境，脱离 launchd 直接跑二进制会立刻 EXC_BREAKPOINT 崩溃。
#
# 所以：open 正常拉起 → 轮询拿 PID → 立刻 SIGSTOP → attach → continue。
# PID 出现时进程还在 dyld 阶段，一个库都没打开，冻住它不会漏掉任何初始化。
#
# 用法：bash bin/grab_all.sh [秒数]      默认 240 秒
# 前置：必须先跑过 --resign（要有 get-task-allow）
set -u
cd "$(dirname "$0")/.." || exit 1
ROOT=$(pwd)

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

NODE=""
for c in "$(command -v node 2>/dev/null)" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$c" ] && [ -x "$c" ] || continue
  v=$("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null) || continue
  [ "${v:-0}" -ge 22 ] 2>/dev/null && { NODE="$c"; break; }
done
[ -n "$NODE" ] || die "找不到 node >= 22"

SECS="${1:-240}"
LOG="${WXKEY_LOG:-/tmp/wxkey_restart.log}"
GRAB_PY="$ROOT/bin/lldb_grab.py"
[ -f "$GRAB_PY" ] || die "缺少 bin/lldb_grab.py（重装工具包）"
command -v lldb >/dev/null 2>&1 || die "找不到 lldb。先装：xcode-select --install"

PAT="WeChat.app/Contents/MacOS/WeChat"

# ---------- 定位微信 ----------
APP="${WECHAT_APP:-}"
if [ -z "$APP" ]; then
  P=$(pgrep -f "$PAT" 2>/dev/null | head -1)
  if [ -n "${P:-}" ]; then
    # 不用 ps：沙盒化的终端里 ps 会报 operation not permitted。
    # lsof 拿不到就退回默认路径顺序，反正下面还要验签名。
    EXE=$(lsof -p "$P" 2>/dev/null | awk '$4=="txt"{print $9; exit}')
    case "$EXE" in
      *.app/Contents/MacOS/*) APP="${EXE%%.app/*}.app" ;;
    esac
  fi
  if [ -z "$APP" ] || [ ! -d "$APP" ]; then
    APP="$HOME/Applications/WeChat.app"
    [ -d "$APP" ] || APP="/Applications/WeChat.app"
  fi
fi
[ -d "$APP" ] || die "找不到微信。用 WECHAT_APP=/路径/WeChat.app 指定。"

if ! codesign -d --entitlements - "$APP" 2>/dev/null | grep -q "get-task-allow"; then
  die "微信缺 get-task-allow，attach 会被系统拒绝。先跑：bash bin/setup-keys.sh --resign"
fi

say "微信：$APP"
say ""
say "⚠️ 接下来会退出并重启微信。登录态可能失效，需要扫一次码；聊天记录不受影响。"
say ""

# ---------- 1. 确认已完全退出 ----------
say "== 1/4 退出微信 =="
if pgrep -f "$PAT" >/dev/null 2>&1; then
  pkill -TERM -f "$PAT" 2>/dev/null
  sleep 2
  if pgrep -f "$PAT" >/dev/null 2>&1; then
    pkill -KILL -f "$PAT" 2>/dev/null
    sleep 1
  fi
fi
say "   已退出"

# ---------- 2. 正常启动并立刻冻结 ----------
say "== 2/4 启动并冻结（在数据库打开之前）=="
OPEN_ERR=$(open -a "$APP" 2>&1)
PID=""
for _ in $(seq 1 90); do
  PID=$(pgrep -f "$PAT" 2>/dev/null | head -1)
  [ -n "${PID:-}" ] && break
  sleep 1
done
if [ -z "${PID:-}" ]; then
  say ""
  say "✗ 微信起不来。open 的输出："
  [ -n "$OPEN_ERR" ] && printf '%s\n' "$OPEN_ERR" | sed 's/^/    /'
  case "$OPEN_ERR" in
    *163*|*"Launchd job spawn failed"*)
      say ""
      say "这是 macOS 26.x 在 spawn 阶段拒了重签后的包（error 163），签名本身是好的。"
      say "跑一次重签，它会依次试三种签法并真启动一次验证："
      say "    bash bin/setup-keys.sh --resign"
      ;;
    *)
      say ""
      say "手动打开微信，确认能到登录界面，再跑：bash bin/setup-keys.sh"
      ;;
  esac
  exit 1
fi
# 注意：bash 3.2 里 "$PID（" 会被当成变量名 "PID（"，必须写 ${PID}（
kill -STOP "$PID" 2>/dev/null && say "   已冻结 pid=${PID}（此时数据库尚未打开）"

rm -f "$LOG"
export WXKEY_LOG="$LOG"
export WXKEY_TIMEOUT="$SECS"
export WXKEY_MAX_KEYS=400

say "== 3/4 attach lldb =="
say "== 4/4 继续运行，开始抓 key（${SECS} 秒后自动 detach）=="
say ""
say "如果弹出扫码，现在扫一下 —— 这一步不影响抓取，密钥在建连时就产生了。"

# lldb 结束（自己到点 detach 或被 kill）后，确保微信不留在 STOP 状态
cleanup() {
  P=$(pgrep -f "$PAT" 2>/dev/null | head -1)
  [ -n "${P:-}" ] && kill -CONT "$P" 2>/dev/null
}
trap cleanup EXIT INT TERM

lldb -p "$PID" \
  -o "command script import $GRAB_PY" \
  -o "breakpoint set -n CCCryptorCreate" \
  -o "breakpoint set -n CCCrypt" \
  -o "breakpoint command add -F lldb_grab.grab 1 2" \
  -o "breakpoint set -n CCKeyDerivationPBKDF" \
  -o "breakpoint command add -F lldb_grab.grab_pbkdf 3" \
  -o "continue" &
LLDB_PID=$!

# lldb_grab.py 到点会 detach，但 lldb CLI 有时不跟着退（卡在内核等待里），
# 前台 wait 就会把整条流水线吊死 —— mini 上实测挂了 17 分钟，
# 而日志里 key 其实早就抓齐了。所以这里自己看门：到点还不走就强杀。
LIMIT=$((SECS + 60))
W=0
while kill -0 "$LLDB_PID" 2>/dev/null && [ "$W" -lt "$LIMIT" ]; do
  sleep 2
  W=$((W + 2))
done
if kill -0 "$LLDB_PID" 2>/dev/null; then
  say ""
  say "   lldb 没有自己退出（采集早已结束），强制结束它"
  kill -TERM "$LLDB_PID" 2>/dev/null
  sleep 2
  kill -KILL "$LLDB_PID" 2>/dev/null
fi
wait "$LLDB_PID" 2>/dev/null

# 不管怎么退出的，把微信从 STOP 里救回来
P=$(pgrep -f "$PAT" 2>/dev/null | head -1)
[ -n "${P:-}" ] && kill -CONT "$P" 2>/dev/null

N=0
[ -f "$LOG" ] && N=$(grep -c "^bp" "$LOG" 2>/dev/null || echo 0)
U=0
[ -f "$LOG" ] && U=$(grep -o "key=[0-9a-f]*" "$LOG" 2>/dev/null | sort -u | wc -l | tr -d ' ')
say ""
say "捕获调用 $N 次，不同密钥 $U 把 → $LOG"
say "下一步：node bin/match_keys.js --pool $LOG"
