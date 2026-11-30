#!/bin/sh
# sync.sh - launchd-safe wrapper.
#
# launchd hands us a bare PATH (/usr/bin:/bin:/usr/sbin:/sbin), and our node
# lives under a versioned directory, so resolve it explicitly. Newest wins.
set -u

NODE=""
for c in "$HOME/WeChatData/bin/node" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node \
         /usr/local/bin/node; do
  [ -x "$c" ] && { NODE="$c"; break; }
done

if [ -z "$NODE" ]; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] node not found" >&2
  exit 1
fi

cd "$(dirname "$0")/.." || exit 1
exec "$NODE" bin/sync.js "$@"
