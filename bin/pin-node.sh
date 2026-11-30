#!/bin/sh
# pin-node.sh — 把 node 复制到固定路径，供所有脚本优先使用。
#
# 为什么要「固定」：
#   macOS 15 起有个 TCC 服务叫 App Data（弹窗文案「XX 想访问其他 App 的数据」）。
#   我们读微信数据要进 ~/Library/Containers/com.tencent.xinWeChat/...，
#   就会触发它。授权是绑定在「二进制 + 代码签名」上的：
#     - 路径一变（brew 升级、node 版本目录改名）→ 授权失效，弹窗重来；
#     - node 这种命令行进程，点「允许」经常记不住，每轮都问。
#   所以复制一份到 $HOME/WeChatData/bin/node，路径和内容都不再变，
#   把这个文件加进「完全磁盘访问」一次，就永久生效。
#
# 幂等：已存在就不覆盖（文件一变，已授权的记录又会失效）。
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DATA_ROOT="${WECHAT_DATA_ROOT:-$HOME/WeChatData}"
DEST_DIR="$DATA_ROOT/bin"
DEST="$DEST_DIR/node"
MIN_SIZE=10000000   # Homebrew 的 node 是 ~50KB 的壳子，靠 libnode.dylib，复制出来跑不了

if [ -x "$DEST" ] && "$DEST" -v >/dev/null 2>&1; then
  echo "✓ 固定 node 已就绪：${DEST}（$("$DEST" -v)）"
  exit 0
fi

mkdir -p "$DEST_DIR" || { echo "✗ 建目录失败：$DEST_DIR" >&2; exit 1; }

for c in "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /usr/local/bin/node \
         /opt/homebrew/bin/node; do
  [ -x "$c" ] || continue
  SIZE=$(stat -f %z "$c" 2>/dev/null || echo 0)
  [ "$SIZE" -gt "$MIN_SIZE" ] || continue
  cp "$c" "$DEST" 2>/dev/null || continue
  chmod +x "$DEST"
  if "$DEST" -v >/dev/null 2>&1; then
    echo "✓ 已固定 node：${DEST}（$("$DEST" -v)）"
    echo
    echo "  还需要手动做一次（系统不允许脚本代劳）："
    echo "  系统设置 → 隐私与安全性 → 完全磁盘访问 → + → 选这个文件："
    echo "    $DEST"
    echo "  加完开关打开，之后就不会再弹「node 想访问其他 App 的数据」。"
    exit 0
  fi
  rm -f "$DEST"
done

echo "✗ 没找到能独立运行的 node" >&2
echo "  Homebrew 的 node 是动态链接壳，必须先 brew install 完整包，或装 Node 官方 pkg。" >&2
exit 1
