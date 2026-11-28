#!/bin/sh
# extract.sh - 第一环：把微信聊天记录导出成明文，并建好检索索引。
#
# 它做的（这就是「核心一环」的全部）：
#   解密所有消息分库 → 按会话导出 Markdown → 全量 JSONL → 清单 → 检索索引
#
# 不做的（都是可选增值，见 README）：
#   分类提纯 / Obsidian 库 / 人物页 / 跨设备 MCP 服务
#
# 用法：
#   bash bin/extract.sh              明文 + 索引
#   bash bin/extract.sh --no-index   只要明文，不建索引
set -u
DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$DIR/.." && pwd)

/bin/sh "$DIR/sync.sh" --core "$@" || exit 1

case " $* " in *" --no-index "*) exit 0 ;; esac

# ---------- 索引 ----------
# 明文躺在磁盘上只是一堆 .db，人要「问一句话找到那条消息」就得有索引。
# 所以索引算第一环，不算增值。
NODE=$(command -v node 2>/dev/null)
if [ -z "$NODE" ]; then
  for c in "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
           /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -x "$c" ] && NODE="$c" && break
  done
fi
[ -n "$NODE" ] || { printf '✗ 找不到 node，跳过索引（明文已导出）\n' >&2; exit 0; }

IDX=$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').INDEX)" 2>/dev/null)
printf '\n=== 建立检索索引 ===\n'
if [ -f "$IDX/search.db" ]; then
  # 已有索引就走增量；全量重建需要先停掉占用它的进程（MCP 服务），否则会写坏
  "$NODE" "$ROOT/bin/build_index.js" || exit 1
else
  "$NODE" "$ROOT/bin/build_index.js" --rebuild || exit 1
fi

printf '\n=== 验收 ===\n'
"$NODE" "$ROOT/bin/verify.js"
