#!/bin/sh
# install.sh - 一次性安装：检查环境 → 装依赖 → 建目录 → 写配置 → 自检。
#
# 可重复执行，不会覆盖已有数据（只补缺的模板和目录）。
# 用法：
#   bash install.sh          完整安装（含分类模板与 Obsidian 库）
#   bash install.sh --core   只装第一环（解密导出），不建 vault、不写分类模板
set -u

CORE=0
for a in "$@"; do
  case "$a" in
    --core) CORE=1 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
  esac
done

cd "$(dirname "$0")" || exit 1
ROOT=$(pwd)

say() { printf '%s\n' "$*"; }
ok() { printf '✓ %s\n' "$*"; }
warn() { printf '⚠️  %s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

say "微信记忆工具包 · 安装"
say "======================"
say ""

# ---------- 1. 平台 ----------
[ "$(uname -s)" = "Darwin" ] || die "只支持 macOS（微信 4.x 的数据目录是 macOS 专有的）。"
VER=$(sw_vers -productVersion 2>/dev/null || echo "?")
MAJOR=$(printf '%s' "$VER" | cut -d. -f1)
[ "${MAJOR:-0}" -ge 12 ] 2>/dev/null || warn "macOS $VER 偏旧，建议 13 以上"

# ---------- 2. Node ----------
NODE=""
for c in "$(command -v node 2>/dev/null)" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$c" ] && [ -x "$c" ] || continue
  v=$("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null) || continue
  [ "${v:-0}" -ge 22 ] 2>/dev/null && { NODE="$c"; break; }
done

if [ -z "$NODE" ]; then
  FOUND=$(command -v node 2>/dev/null || echo "无")
  die "需要 Node.js 22 以上，当前找到的是：$FOUND
   数据库驱动 better-sqlite3-multiple-ciphers 13.x 硬性要求 node>=22。
   升级：brew install node  或到 nodejs.org 下最新 LTS。"
fi
ok "Node $("$NODE" -v)"

# 固定 node 路径。macOS 15 起，非微信进程读微信容器会弹「想访问其他 App 的数据」，
# 授权绑定在二进制签名上，node 路径一变就失效、每轮重问。固定下来只需授权一次。
if [ -x "$ROOT/bin/pin-node.sh" ]; then
  sh "$ROOT/bin/pin-node.sh" 2>&1 | sed 's/^/   /'
fi

# ---------- 3. 依赖 ----------
if [ -d node_modules/better-sqlite3-multiple-ciphers ] && [ -d node_modules/@modelcontextprotocol/sdk ]; then
  ok "依赖已存在，跳过安装"
else
  command -v npm >/dev/null 2>&1 || die "找不到 npm（Node 自带，检查 PATH）"
  say "安装依赖（首次约 1~3 分钟，要编译原生模块）…"
  npm install --omit=dev --no-audit --no-fund 2>&1 | tail -5 || die "npm install 失败。
   常见原因：没装 Xcode 命令行工具（xcode-select --install）、网络代理、Node 版本过低。"
  ok "依赖安装完成"
fi

# ---------- 4. 目录 ----------
DATA="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').DATA)")"
VAULT="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').VAULT)")"

mkdir -p "$DATA/state/plain" "$DATA/sessions" "$DATA/export" "$DATA/index" "$DATA/archive" "$DATA/logs"
# 把工具包位置记下来，Obsidian 插件靠它找脚本，所以包放哪都行
printf '%s' "$ROOT" > "$DATA/state/kit_dir"
ok "数据目录 $DATA"

# ---------- 5. 模板（只在缺失时写入，不覆盖用户改过的配置）----------
copy_tpl() {
  src="$ROOT/templates/$1"
  dst="$DATA/state/$1"
  if [ -f "$dst" ]; then
    ok "保留已有 $1"
  elif [ -f "$src" ]; then
    cp "$src" "$dst"
    ok "初始化 $1"
  else
    warn "缺少模板 $1（包不完整？）"
  fi
}
copy_tpl skip_sessions.json
if [ "$CORE" = "1" ]; then
  ok "跳到第一环（--core）：不写分类模板"
else
  copy_tpl topics.json
  copy_tpl tiers.json
  copy_tpl people.json
fi

# ---------- 6. vault 骨架（可选增值）----------
if [ "$CORE" = "1" ]; then
  ok "跳过 Obsidian 库（--core 只需要明文，不建库）"
else
if [ -d "$VAULT" ]; then
  ok "Obsidian 库已存在：$VAULT"
else
  mkdir -p "$VAULT"
  ok "新建 Obsidian 库目录：${VAULT}（记得在 Obsidian 里打开它）"
fi
mkdir -p "$VAULT/02_人物" "$VAULT/03_主题" "$VAULT/04_待办"
if [ ! -f "$VAULT/README.md" ] && [ -f "$ROOT/templates/vault-README.md" ]; then
  cp "$ROOT/templates/vault-README.md" "$VAULT/README.md"
fi
fi

# ---------- 7. 检查调试器 ----------
# 抓密钥靠 lldb 在 CCCryptorCreate / CCCrypt 下断点读参数，
# 所以真正需要的是 Xcode 命令行工具，不是编译器。
if command -v lldb >/dev/null 2>&1; then
  ok "lldb 就绪（抓密钥要用）"
else
  warn "没有 lldb，抓密钥会失败。先装：xcode-select --install"
fi

# ---------- 8. 自检 ----------
say ""
say "=== 环境自检 ==="
"$NODE" -e "
const c = require('$ROOT/bin/config');
const fs = require('fs');
const line = (k, v) => console.log('  ' + k.padEnd(14, ' ') + (v || '（未检测到）'));
line('微信数据目录', c.DB_STORAGE);
line('本人 wxid', c.SELF);
line('Obsidian 库', c.VAULT);
line('数据根', c.DATA);
if (!c.DB_STORAGE) {
  console.log('');
  console.log('  ⚠️  没找到微信数据目录。确认微信 4.x 已登录过，或手工指定：');
  console.log('     WECHAT_DB_STORAGE=/路径/db_storage bash install.sh');
}
if (c.DB_STORAGE && !c.SELF) {
  console.log('');
  console.log('  ⚠️  推导不出本人 wxid（目录名格式不认识），不影响导出，');
  console.log('     只影响「哪条是我发的」判断。可在 ' + c.STATE + '/config.local.json 里写 {\"selfId\":\"你的wxid\"}');
}
"

say ""
say "======================"
if [ "$CORE" = "1" ]; then
  say "安装完成（第一环）。下一步按顺序："
  say ""
  say "  1. bash bin/setup-keys.sh --check   体检能不能抓密钥"
  say "  2. bash bin/setup-keys.sh --resign  重签（会退出微信；签完自动试启动，失败会还原）"
  say "  3. bash bin/setup-keys.sh --deep    重启微信，一次抓全部库的密钥"
  say "  4. bash bin/extract.sh              导出明文 + 建索引 + 自动验收"
  say ""
  say "做完这四步，${DATA}/sessions 里是可读的聊天记录，"
  say "${DATA}/index/search.db 是可以直接搜的索引。"
  say ""
  say "分类提纯 / Obsidian / 跨设备 MCP，都是可选增值，装法见 README.md。"
else
  say "安装完成。下一步按顺序："
  say ""
  say "  1. bash bin/setup-keys.sh --check   体检能不能抓密钥"
  say "  2. bash bin/setup-keys.sh --deep    抓全部库的密钥"
  say "  3. bash bin/extract.sh              导出明文 + 建索引（第一环）"
  say "  4. node bin/sync.js                 全部：分类 + vault + 人物 + 索引"
  say ""
  say "跨设备检索（可选）：node bin/mcp_server.js"
fi
