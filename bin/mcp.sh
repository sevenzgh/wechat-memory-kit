#!/bin/sh
# mcp.sh — launchd 用来起检索服务的启动器。
# launchd 的 PATH 是干净的，node 又在版本化目录里，所以这里自己找。
set -u

NODE=""
for c in "$HOME/WeChatData/bin/node" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node \
         /usr/local/bin/node; do
  [ -x "$c" ] && { NODE="$c"; break; }
done

if [ -z "$NODE" ]; then
  echo "[$(date '+%F %T')] node not found" >&2
  exit 1
fi

cd "$(dirname "$0")/.." || exit 1
exec "$NODE" bin/mcp_server.js
