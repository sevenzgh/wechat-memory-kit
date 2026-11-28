#!/bin/sh
# sync.sh - 定时任务用的包装脚本。
#
# 为什么需要它：launchd / Obsidian 插件拉起进程时只有一个极简 PATH
# (/usr/bin:/bin:/usr/sbin:/sbin)，找不到用户自己装的 node。
# 所以这里显式把候选路径列出来，并且只认 >= 22 的版本
# （better-sqlite3-multiple-ciphers 13.x 硬性要求）。
set -u

pick_node() {
  for c in "$(command -v node 2>/dev/null)" \
           "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
           /opt/homebrew/bin/node /usr/local/bin/node; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    v=$("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null) || continue
    [ "${v:-0}" -ge 22 ] 2>/dev/null && { printf '%s' "$c"; return 0; }
  done
  return 1
}

NODE=$(pick_node) || {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] 找不到 node >= 22" >&2
  exit 1
}

cd "$(dirname "$0")/.." || exit 1
exec "$NODE" bin/sync.js "$@"
