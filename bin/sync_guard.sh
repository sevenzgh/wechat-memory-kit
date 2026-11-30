#!/bin/sh
# sync_guard.sh — 定时触发的单次同步包装。
#
# 和直接跑 sync.sh 的区别：
#   1. 加锁：上一轮没跑完就跳过，绝不并发写 search.db
#   2. 限时：超过 30 分钟的锁判定为残留，强制接管
#   3. 留痕：每轮结果写 state/last_sync.json，schedule.sh --status 和插件都读它
#   4. 日志轮转：sync.log 超 5MB 自动切一份
#   5. 失败可诊断：区分「密钥过期」「微信没数据」「普通报错」
#
# 2026-11-30 修：跳过分支在 trap 之前就 exit，锁永远不会释放 →
# 一次异常退出能让后续所有轮次全部跳过（表现就是「数据停在某一天」）。
# 现在拿锁成功的第一时间就挂 trap，并在锁里写 pid 方便排查。
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
LOGDIR="$ROOT/logs"
LOG="$LOGDIR/sync.log"
LOCK="${TMPDIR:-/tmp}/wechat-memory-sync.lock"
STALE_SECS=1800
mkdir -p "$LOGDIR" || exit 1

say() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }

lock_cleanup() {
  [ -d "$LOCK" ] || return 0
  # 只清自己的锁：pid 对得上才删，避免把接管者的锁删掉
  HOLDER=$(cat "$LOCK/pid" 2>/dev/null || echo "")
  if [ -z "$HOLDER" ] || [ "$HOLDER" = "$$" ]; then
    rm -rf "$LOCK" 2>/dev/null
  fi
}
trap lock_cleanup EXIT INT TERM

# ---------- 日志轮转 ----------
if [ -f "$LOG" ]; then
  SZ=$(wc -c < "$LOG" 2>/dev/null | tr -d ' ')
  [ -n "${SZ:-}" ] || SZ=0
  if [ "$SZ" -gt 5242880 ]; then
    mv "$LOG" "$LOG.1" 2>/dev/null
    say "日志超过 5MB，已轮转"
  fi
fi

# ---------- 找 node ----------
NODE=""
for c in "$HOME/WeChatData/bin/node" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node \
         /usr/local/bin/node \
         /usr/bin/node; do
  [ -x "$c" ] && { NODE="$c"; break; }
done
if [ -z "$NODE" ]; then
  say "✗ 找不到 node，本轮放弃（brew install node 或重跑 install.sh）"
  exit 1
fi

# ---------- 拿数据目录 ----------
DATA=$( "$NODE" -e "try{process.stdout.write(require('$ROOT/bin/config').DATA)}catch(e){}" 2>/dev/null )
[ -n "${DATA:-}" ] || DATA="$HOME/WeChatData"
IDX="$DATA/index/search.db"
STATE_DIR="$DATA/state"
MARK="$STATE_DIR/last_sync.json"
mkdir -p "$STATE_DIR" 2>/dev/null

# ---------- 互斥锁 ----------
if ! mkdir "$LOCK" 2>/dev/null; then
  HOLDER=$(cat "$LOCK/pid" 2>/dev/null || echo "")
  LOCK_MTIME=$(stat -f %m "$LOCK" 2>/dev/null || echo "")
  [ -n "$LOCK_MTIME" ] || LOCK_MTIME=$(date +%s)
  AGE=$(( $(date +%s) - LOCK_MTIME ))
  # 持有者还活着就老实排队；pid 没了 = 上次被强杀（关机 / 强制退出 / kill -9），
  # 立刻接管，别等 30 分钟超时——不然「开机自动补」会被一节死锁挡住。
  ALIVE=0
  if [ -n "$HOLDER" ] && kill -0 "$HOLDER" 2>/dev/null; then ALIVE=1; fi
  if [ "$ALIVE" = "1" ] && [ "$AGE" -lt "$STALE_SECS" ]; then
    say "上一轮仍在跑（${AGE}s, pid ${HOLDER}），本轮跳过"
    exit 0
  fi
  if [ "$ALIVE" = "1" ]; then
    say "锁已 ${AGE}s 未更新，pid ${HOLDER} 疑似被复用，强制接管"
  else
    say "锁残留（pid ${HOLDER:-?} 已不在），接管"
  fi
  rm -rf "$LOCK"
  mkdir "$LOCK" 2>/dev/null || exit 0
fi
echo $$ > "$LOCK/pid" 2>/dev/null

# ---------- 跑一轮 ----------
START=$(date +%s)
say "—— 定时同步开始（pid $$）——"
/bin/sh "$ROOT/bin/sync.sh" --quiet >> "$LOG" 2>&1
RC=$?
DUR=$(( $(date +%s) - START ))

# ---------- 结果判定 ----------
IDX_MAX=""; IDX_CNT=""; REASON=""
if [ -f "$IDX" ]; then
  ROW=$(sqlite3 "file:$IDX?mode=ro" \
    "select ifnull(datetime(max(ts),'unixepoch','localtime'),'-')||'|'||count(*) from messages;" 2>/dev/null)
  IDX_MAX=${ROW%%|*}
  IDX_CNT=${ROW##*|}
  [ -n "${IDX_MAX:-}" ] || IDX_MAX="-"
  [ -n "${IDX_CNT:-}" ] || IDX_CNT=0
fi

if [ "$RC" -ne 0 ]; then
  REASON=$(grep -iE "无法解密|decrypt|bad key|not a database|密钥" "$LOG" 2>/dev/null | tail -1 | cut -c1-160)
  [ -n "${REASON:-}" ] || REASON="同步脚本退出码 ${RC}，看 logs/sync.log"
  say "✗ 同步失败（${RC}）：${REASON}"
else
  say "✓ 同步完成，耗时 ${DUR}s，索引 ${IDX_CNT} 条，最新 ${IDX_MAX}"
fi

# ---------- 留痕 ----------
# 注意：这里失败会让插件误判「从没同步过」而反复重跑，所以别静默吞错
if ! "$NODE" -e '
const fs=require("fs");
const p=process.argv[1];
const rec={at:new Date().toISOString(),rc:Number(process.argv[2]),secs:Number(process.argv[3]),
  indexMax:process.argv[4],indexCount:Number(process.argv[5]||0),reason:process.argv[6]||""};
fs.writeFileSync(p, JSON.stringify(rec,null,1));
' "$MARK" "$RC" "$DUR" "${IDX_MAX:--}" "${IDX_CNT:-0}" "${REASON:-}" 2>>"$LOG"; then
  say "✗ 心跳文件写不进去：$MARK"
fi

exit "$RC"
