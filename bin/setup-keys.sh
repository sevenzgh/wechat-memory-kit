#!/bin/sh
# setup-keys.sh - 抓取微信数据库密钥，写进 state/dbkeys.json。
#
# 为什么要单独一步：微信的 sqlite 是 SQLCipher 加密的，每个库一把独立密钥，
# 密钥只在运行时存在于进程内存里，磁盘上没有任何地方能读到。所以必须
# 「读一次进程内存」把它捞出来。
#
# macOS 的安全设计会挡住这件事，必须同时满足两个条件：
#   1. 微信不带 Hardened Runtime（官方版带，所以要 adhoc 重签）
#   2. 签名里有 get-task-allow（重签时注入，否则 task_for_pid 仍然被拒）
# 两个条件缺一个都会得到 task_for_pid = 5。
#
# 用法：
#   bash bin/setup-keys.sh            抓核心库 + 所有历史分库（已有密钥会跳过，可反复跑）
#   bash bin/setup-keys.sh --core     只抓 contact / session / message_0，最快能跑起来
#   bash bin/setup-keys.sh --all      抓 db_storage 下全部 .db（含朋友圈、媒体库等）
#   bash bin/setup-keys.sh --deep     重启微信、启动瞬间冻结，一次抓全部 29 个库的密钥
#   bash bin/setup-keys.sh --force    忽略已有密钥，全部重扫
#   bash bin/setup-keys.sh --check    只做体检，不抓
#   bash bin/setup-keys.sh --resign   备份微信 → 退出 → 注入 get-task-allow 重签（会中断微信）
#   bash bin/setup-keys.sh --restore-app  从备份还原官方签名版微信（想恢复原状时用）
set -u

cd "$(dirname "$0")/.." || exit 1
ROOT=$(pwd)

say() { printf '%s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

MODE="grab"
GRAB_ALL=0
CORE_ONLY=0
FORCE_REGRAB=0
for a in "$@"; do
  case "$a" in
    --all) GRAB_ALL=1 ;;
    --core) CORE_ONLY=1 ;;
    --force) FORCE_REGRAB=1 ;;
    --deep) MODE="deep" ;;
    --check) MODE="check" ;;
    --resign) MODE="resign" ;;
    --restore-app) MODE="restore-app" ;;
    -h|--help) sed -n '2,21p' "$0"; exit 0 ;;  esac
done

# ---------- node ----------
NODE=""
for c in "$(command -v node 2>/dev/null)" \
         "$HOME"/.workbuddy/binaries/node/versions/*/bin/node \
         /opt/homebrew/bin/node /usr/local/bin/node; do
  [ -n "$c" ] && [ -x "$c" ] || continue
  v=$("$c" -p "process.versions.node.split('.')[0]" 2>/dev/null) || continue
  [ "${v:-0}" -ge 22 ] 2>/dev/null && { NODE="$c"; break; }
done
[ -n "$NODE" ] || die "找不到 node >= 22。先装 Node.js（brew install node 或 nodejs.org）。"

# 用真实解密复核一把候选密钥：能解出 SQLite 头才算数，避免内存扫描的假阳性
verify_key() {
  "$NODE" -e "
    const fs=require('fs'),crypto=require('crypto');
    const b=fs.readFileSync('$1').subarray(0,4096);
    const key=Buffer.from('$2','hex');
    const da=4096-80;
    const d=crypto.createDecipheriv('aes-256-cbc', key, b.subarray(da, da+16));
    d.setAutoPadding(false);
    const pt=Buffer.concat([d.update(b.subarray(16,da)), d.final()]);
    /* 第 1 页的 [0:16] 是 salt，不参与加密，SQLite 魔数是明文写回的。
       所以不能拿解出来的前 15 字节去比 \"SQLite format 3\"（永远不相等），
       要看解密内容的开头，也就是页头字段：page_size=4096(0x10 0x00)、reserved=80(0x50)。 */
    process.exit((pt[0]===0x10 && pt[1]===0x00 && pt[4]===0x50 && pt[5]===0x40) ? 0 : 1);
  " 2>/dev/null
}

# ---------- 微信本体 ----------
# 关键：机器上可能同时存在官方版和重签版（~/Applications 里那个）。
# 必须认「正在运行的那一个」，否则会去检查一个没在用的包，得出错误结论。
wechat_pid() { pgrep -f "WeChat.app/Contents/MacOS/WeChat" | head -1; }

app_from_pid() {
  p=$(wechat_pid)
  [ -n "$p" ] || return 1
  exe=$(lsof -p "$p" 2>/dev/null | awk '$4=="txt"{print $9; exit}')
  case "$exe" in
    *.app/Contents/MacOS/*) printf '%s' "${exe%%.app/*}.app"; return 0 ;;
  esac
  return 1
}

APP="${WECHAT_APP:-}"
if [ -z "$APP" ]; then
  APP=$(app_from_pid) || {
    APP="$HOME/Applications/WeChat.app"
    [ -d "$APP" ] || APP="/Applications/WeChat.app"
  }
fi
[ -d "$APP" ] || die "找不到微信。用 WECHAT_APP=/路径/WeChat.app 指定。"

has_debug_perm() {
  codesign -d --entitlements - "$APP" 2>/dev/null | grep -q "get-task-allow"
}

has_hardened() {
  codesign -dv --verbose=2 "$APP" 2>&1 | grep -q "flags=.*runtime"
}

# 官方版是 Apple 开发者签名（有 Authority=Developer ID...），adhoc 是我们自己重签的。
# 判「有没有被改过」要看 adhoc，不能只看 get-task-allow ——
# 只加了 --deep 没注入 entitlements 的重签，也是 adhoc 但没有 get-task-allow，
# 用后者判断会把这种改过的包误认成官方版再备份一遍。
is_adhoc() {
  codesign -dv "$APP" 2>&1 | grep -q "flags=.*adhoc"
}

# ---------- 备份 / 还原微信 app ----------
# 重签是 destructive：codesign --force 会覆盖包内签名，官方签名不可逆，
# 想恢复只能重装微信。所以在动手前必须先留一份官方版。
# 备份放在数据目录的 archive 下（不开云同步，几 GB 的 app 不该上云）。
archive_dir() {
  d=$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').ARCHIVE)" 2>/dev/null)
  [ -n "$d" ] || d="$HOME/WeChatData/archive"
  printf '%s' "$d"
}

app_version() {
  /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" \
    "$APP/Contents/Info.plist" 2>/dev/null || printf 'unknown'
}

# ---------- 退出微信（不依赖 Apple Events）----------
# osascript 的 quit 在沙盒化的终端里会被系统拦下，静默失败是常事。
# 所以三级降级：Apple Events → SIGTERM → SIGKILL，只认「进程真的没了」这个结果。
wechat_quit() {
  osascript -e 'quit app "WeChat"' >/dev/null 2>&1
  i=0
  while [ "$i" -lt 6 ] && [ -n "$(wechat_pid)" ]; do sleep 1; i=$((i+1)); done
  if [ -n "$(wechat_pid)" ]; then
    pkill -TERM -f "WeChat.app/Contents/MacOS/WeChat" 2>/dev/null
    i=0
    while [ "$i" -lt 6 ] && [ -n "$(wechat_pid)" ]; do sleep 1; i=$((i+1)); done
  fi
  if [ -n "$(wechat_pid)" ]; then
    pkill -KILL -f "WeChat.app/Contents/MacOS/WeChat" 2>/dev/null
    sleep 2
  fi
  [ -z "$(wechat_pid)" ]
}

# ---------- 找一个能写进去的签名基座 ----------
# /Applications 属主 root:wheel，普通用户改不动，重签必须往包里写签名。
# 与其要用户 sudo，不如把 app 复制到 ~/Applications 再签：原版一个字节不动，
# 反而更安全（官方签名还留着，随时能退回去）。
app_writable() { [ -w "$1/Contents" ] && [ -w "$1/Contents/MacOS" ]; }

is_adhoc_app() { codesign -dv "$1" 2>&1 | grep -q "flags=.*adhoc"; }

official_source() {
  for c in /Applications/WeChat.app "$HOME/Applications/WeChat.app"; do
    [ -d "$c/Contents/MacOS" ] || continue
    is_adhoc_app "$c" && continue
    printf '%s' "$c"; return 0
  done
  # 退回存档里的官方备份，多份时取最后一份（版本号排序）
  BAK_DIR=$(archive_dir)
  LAST=""
  for c in "$BAK_DIR"/WeChat.app.official-*; do
    [ -d "$c/Contents/MacOS" ] && LAST="$c"
  done
  [ -n "$LAST" ] && { printf '%s' "$LAST"; return 0; }
  return 1
}

prepare_signing_basis() {
  # 干净基座 = 可写 且 还是官方签名。直接在上面签。
  if app_writable "$APP" && ! is_adhoc_app "$APP"; then return 0; fi

  # 剩下的情况都需要一份官方原件：要么不可写（/Applications），
  # 要么已经被 --deep 改写过（那种包可能把嵌套 helper 的 entitlements 弄坏了，
  # 在坏基座上反复签只会一直起不来，重建最省事）。
  if ! SRC=$(official_source); then
    if app_writable "$APP"; then
      say "   ⚠ 找不到官方签名的来源，只能在现有包上重签（成功率会低一些）"
      return 0
    fi
    die "找不到官方签名的微信，也没有可用备份。建议从官网重装微信后再跑。"
  fi

  SIDE="$HOME/Applications/WeChat.app"
  if app_writable "$APP"; then WHY="已被重签过"; else WHY="属主 root 不可写"; fi
  say "   $APP 不是干净的官方包（${WHY}）"
  say "   从 $SRC 复制一份到 $SIDE 作基座 —— 原件一个字节不动"
  mkdir -p "$HOME/Applications" 2>/dev/null || die "建不了 $HOME/Applications"

  NEW="$HOME/Applications/WeChat.resign.app"
  rm -rf "$NEW" 2>/dev/null
  ditto "$SRC" "$NEW" 2>/dev/null || die "复制失败：$SRC → $NEW"
  [ -d "$NEW/Contents/MacOS" ] || die "副本不完整：$NEW"

  # 就位前必须确认 $SIDE 真的不在了。原来是 rm -rf 之后直接 mv：
  # 一旦 rm 因为权限或嵌套残留失败，mv 就把新包挪进旧包里（mv 到已存在目录＝放进去），
  # 包根多出一个 .app 子目录，之后每次 codesign 都报
  # "unsealed contents present in the bundle root"，三种签法全废。
  # 所以改成：先把旧的移走（移不走就停），再就位，最后自检包根。
  OLD=""
  if [ -e "$SIDE" ]; then
    OLD="$HOME/Applications/.WeChat.app.old.$$"
    rm -rf "$OLD" 2>/dev/null
    mv "$SIDE" "$OLD" 2>/dev/null || die "旧副本移不走：$SIDE —— 手动删掉它再跑一次"
  fi
  if ! mv "$NEW" "$SIDE"; then
    [ -n "$OLD" ] && mv "$OLD" "$SIDE" 2>/dev/null
    die "无法就位：$NEW → $SIDE"
  fi
  [ -n "$OLD" ] && rm -rf "$OLD" 2>/dev/null

  # 包根只该有 Contents。出现别的 .app 就是又套娃了，早死早超生
  STRAY=$(ls -1 "$SIDE" 2>/dev/null | grep -v '^Contents$' | head -3 | tr '\n' ' ')
  [ -z "$STRAY" ] || die "包根有异物（${STRAY}）—— 删掉 $SIDE 后重跑"

  APP="$SIDE"
  say "   ✓ 基座就位（$(app_version)）"
}

# ---------- 重签后必须实测能不能被拉起 ----------
# macOS 26.3 起，launchd 在 spawn 阶段就开始校验受限 entitlements。
# 于是会出现很坑的现象：codesign --verify 全过、spctl 也过，就是打不开，
# 报 RBSRequestErrorDomain Code=5 / POSIX 163「Launchd job spawn failed」。
# 所以「签完」不等于「能用」，必须真拉一次进程才算数。
launch_and_check() {
  WAIT="${1:-15}"
  open -a "$APP" >/dev/null 2>&1
  i=0
  while [ "$i" -lt "$WAIT" ]; do
    pgrep -f "$APP/Contents/MacOS/WeChat" >/dev/null 2>&1 && return 0
    sleep 1
    i=$((i+1))
  done
  return 1
}

# ---------- 三种签法 ----------
# keep-deep  原 entitlements + get-task-allow，加 --deep（老系统最省事，本机 4.2.1 验证可用）
# keep       同上但不 --deep。--deep 会把主 app 的 entitlements 糊到嵌套 helper 上，
#            沙盒 app 的 helper 少了 com.apple.security.inherit 就会启动即挂。
# min        只留 cs.* 与 get-task-allow，并删掉 embedded.provisionprofile。
#            macOS 26.3+ 对受限权限（app-sandbox / application-identifier 等）校验变严，
#            这一条是社区已验证的解法，代价是微信可能要求重新扫码。
# 每次都用 $ORIG_PLIST（重签前抓的原始那份），不能在上一轮结果上叠加。
sign_with() {
  STRAT="$1"
  case "$STRAT" in
    keep-deep|keep)
      cp "$ORIG_PLIST" "$TMPD3/ent.plist" || return 1
      /usr/libexec/PlistBuddy -c "Add :com.apple.security.get-task-allow bool true" \
        "$TMPD3/ent.plist" 2>/dev/null \
        || /usr/libexec/PlistBuddy -c "Set :com.apple.security.get-task-allow true" \
             "$TMPD3/ent.plist" 2>/dev/null
      ;;
    min)
      # 手写一个空 dict，比 PlistBuddy 的 Save 可靠（后者在文件不存在时的行为不稳定）
      cat > "$TMPD3/ent.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict/></plist>
PLIST
      for k in \
        com.apple.security.get-task-allow \
        com.apple.security.cs.allow-jit \
        com.apple.security.cs.allow-unsigned-executable-memory \
        com.apple.security.cs.disable-library-validation \
        com.apple.security.cs.allow-dyld-environment-variables; do
        /usr/libexec/PlistBuddy -c "Add :$k bool true" "$TMPD3/ent.plist" 2>/dev/null
      done
      rm -f "$APP/Contents/embedded.provisionprofile"
      ;;
    *) return 1 ;;
  esac

  set -- --force --sign -
  [ "$STRAT" = "keep-deep" ] && set -- --force --deep --sign -
  codesign "$@" --entitlements "$TMPD3/ent.plist" "$APP" 2>"$TMPD3/err"
}

# 只在「还没被重签」时备份。已经带 get-task-allow 的 app 备份下来也不解决问题。
backup_app() {
  [ -n "${NO_BACKUP:-}" ] && { say "   跳过备份（NO_BACKUP=1）"; return 0; }
  if is_adhoc; then
    say "   当前 app 已是 adhoc 签名（被改过），备份无意义，跳过"
    return 0
  fi

  BAK_DIR=$(archive_dir)
  VER=$(app_version)
  BAK="$BAK_DIR/WeChat.app.official-$VER"
  if [ -d "$BAK" ]; then
    say "   已有官方版备份：$BAK"
    return 0
  fi

  APP_KB=$(du -sk "$APP" 2>/dev/null | awk '{print $1}')
  FREE_KB=$(df -k "$BAK_DIR" 2>/dev/null | tail -1 | awk '{print $4}')
  if [ -n "$APP_KB" ] && [ -n "$FREE_KB" ]; then
    NEED=$((APP_KB + 204800))
    if [ "$FREE_KB" -lt "$NEED" ]; then
      die "磁盘余量不足（还需 $((NEED/1024))MB），先腾空间，或 NO_BACKUP=1 跳过备份（不推荐）"
    fi
  fi

  mkdir -p "$BAK_DIR" || die "建不了备份目录 $BAK_DIR"
  # 注意：bash 3.2 会把 "$BAK（" 里的全角括号当作变量名的一部分，
  # 带 set -u 时直接 unbound variable。必须写 ${BAK}（
  say "   备份官方版微信到 ${BAK}（约 $((APP_KB/1024))MB，几十秒）…"
  # ditto 保留符号链接、资源分支和扩展属性，cp -R 在这些地方会丢东西导致签名校验异常
  if ditto "$APP" "$BAK" 2>/dev/null && [ -d "$BAK/Contents/MacOS" ]; then
    say "   ✓ 备份完成"
  else
    rm -rf "$BAK" 2>/dev/null
    die "备份失败，已放弃重签（原 app 未被改动）"
  fi
}

# ---------- 深度抓取：重启 + 启动瞬间冻结 ----------
# 对着已运行的微信翻聊天，只能抓到「恰好被首次打开」的库；全量必须重启拦初始化。
if [ "$MODE" = "deep" ]; then
  [ -f "$ROOT/bin/grab_all.sh" ] || die "缺少 bin/grab_all.sh（重装工具包）"
  bash "$ROOT/bin/grab_all.sh" "${WXKEY_GRAB_SECS:-240}" || exit 1
  LOG="${WXKEY_LOG:-/tmp/wxkey_restart.log}"
  say ""
  say "=== 用页头校验把候选密钥匹配到各库 ==="
  "$NODE" "$ROOT/bin/match_keys.js" --pool "$LOG" || exit 1
  say ""
  say "=== 解密全部已命中密钥的库 ==="
  "$NODE" "$ROOT/bin/decrypt_all.js" || exit 1
  say ""
  say "=== 明文覆盖率 ==="
  "$NODE" "$ROOT/bin/plain_report.js" 2>&1 | tail -6
  exit 0
fi

# ---------- 还原官方版微信 ----------
if [ "$MODE" = "restore-app" ]; then
  BAK_DIR=$(archive_dir)
  BAK=""
  for c in "$BAK_DIR"/WeChat.app.official-*; do
    [ -d "$c" ] && BAK="$c"
  done
  [ -n "$BAK" ] || die "没有找到备份。看过：$BAK_DIR/WeChat.app.official-*"

  say "将用备份覆盖当前微信："
  say "  备份  $BAK"
  say "  目标  $APP"
  say ""
  say "重签注入的 get-task-allow 会被移除，微信的更新/校验恢复正常。"
  say "聊天记录在 Containers 里，不受影响；但登录态可能要求重新扫码。"
  say ""
  printf '继续？[y/N] '
  read -r ans
  case "$ans" in y|Y) ;; *) say "已取消"; exit 0 ;; esac

  osascript -e 'quit app "WeChat"' 2>/dev/null
  sleep 3
  [ -n "$(wechat_pid)" ] && die "微信没退出，请 ⌘Q 后重试"

  TMPB=$(mktemp -d)
  say "暂存当前 app…"
  ditto "$APP" "$TMPB/cur" 2>/dev/null || die "暂存失败，未做任何改动"
  say "写入官方版…"
  if ditto "$BAK" "$APP" 2>/dev/null; then
    codesign --verify --deep "$APP" 2>/dev/null \
      && say "✓ 已还原，签名校验通过" \
      || say "⚠ 已还原，但签名校验不通过；建议从官网重装微信"
    rm -rf "$TMPB"
    open -a "$APP" 2>/dev/null
  else
    say "✗ 写入失败，回滚…"
    ditto "$TMPB/cur" "$APP" 2>/dev/null && say "已回滚到操作前状态"
    rm -rf "$TMPB"
    exit 1
  fi
  exit 0
fi

# ---------- 重签 ----------
if [ "$MODE" = "resign" ]; then
  say "即将退出微信并重新签名。"
  say "为什么要重签：官方微信带 Hardened Runtime，调试器读不到它的内存；"
  say "注入 get-task-allow 之后才行。聊天记录和登录态都在 Containers 里，签名不碰数据。"
  say ""
  printf '继续？[y/N] '
  read -r ans
  case "$ans" in y|Y) ;; *) say "已取消"; exit 0 ;; esac

  TMPD3=$(mktemp -d)
  trap 'rm -rf "$TMPD3"' EXIT

  say ""
  say "== 1/4 退出微信 =="
  if wechat_quit; then
    say "   已退出"
  else
    die "微信退不掉。手动 ⌘Q 后再跑一次。"
  fi

  say "== 2/4 准备可写的 app =="
  prepare_signing_basis
  say "   签名对象：$APP"

  say "== 3/4 备份官方签名版 =="
  backup_app

  # 原始 entitlements 只导这一次，三轮回溯都用它。
  # 若每轮都重新导，"原始"就变成上一轮改过的结果，第二、三轮会基于脏数据派生。
  ORIG_PLIST="$TMPD3/orig.plist"
  codesign -d --entitlements :- "$APP" > "$ORIG_PLIST" 2>/dev/null
  [ -s "$ORIG_PLIST" ] || die "导不出原 entitlements，放弃（凭空重签会破坏微信的沙盒权限）"

  say "== 4/4 重签并实测启动 =="
  OK=""
  TRIED=""
  for s in keep-deep keep min; do
    say ""
    if [ "$s" = "min" ]; then
      say "   前两种都被拒了，改试去掉沙盒声明的签法 —— 微信可能要求重新扫码登录"
    fi
    say "   [$s] 签名中…"
    if ! sign_with "$s"; then
      say "   [$s] ✗ 签名命令失败"
      sed -n '1,4p' "$TMPD3/err" 2>/dev/null | sed 's/^/       /'
      TRIED="$TRIED $s=签名失败"
      continue
    fi
    if launch_and_check 18; then
      OK="$s"
      break
    fi
    say "   [$s] ✗ 签名有效但被 launchd 拒绝启动（error 163）"
    TRIED="$TRIED $s=起不来"
    wechat_quit
  done

  if [ -z "$OK" ]; then
    say ""
    say "✗ 三种签法都起不来：$TRIED"
    say ""
    say "正在把微信还原成官方版（聊天记录一直在 Containers 里，全程没被碰过）"
    BAK_DIR=$(archive_dir)
    RESTORE=""
    for c in "$BAK_DIR"/WeChat.app.official-*; do [ -d "$c" ] && RESTORE="$c"; done
    if [ -n "$RESTORE" ]; then
      wechat_quit
      if ditto "$RESTORE" "$APP" 2>/dev/null; then
        say "   ✓ 已还原：$APP"
      else
        say "   ✗ 还原失败，请从官网重装微信"
      fi
    else
      say "   ✗ 没有备份可还原，请从官网重装微信"
    fi
    say ""
    say "反馈问题时带上这段："
    say "   macOS $(sw_vers -productVersion 2>/dev/null)"
    say "   微信  $(app_version)"
    say "   尝试  $TRIED"
    exit 4
  fi

  say ""
  say "✓ 重签完成（策略 ${OK}）"
  if [ "$OK" = "min" ]; then
    say ""
    say "⚠ 这次用的是最宽松的签法（剥掉了沙盒声明），因为前两种被 macOS 拒了。"
    say "  微信可能要求重新扫码；如果它显示像「全新安装」，按引导登录即可，"
    say "  旧记录还在 Containers 里没丢，想退回官方版随时可跑 --restore-app。"
  fi
  say ""
  say "微信已经打开。扫码登录后跑："
  say "    bash bin/setup-keys.sh"
  exit 0
fi

# ---------- 体检 ----------
say "=== 环境体检 ==="
say "node        : $NODE ($("$NODE" -v))"
say "微信        : $APP ($(app_version))"
if has_hardened; then say "Hardened Runtime : 有（必须重签才能抓）"; else say "Hardened Runtime : 无（好）"; fi
if has_debug_perm; then say "get-task-allow   : 有（可抓）"; else say "get-task-allow   : 缺（抓不了，跑 --resign）"; fi
if command -v lldb >/dev/null 2>&1; then
  say "lldb        : 有"
else
  say "lldb        : 缺（xcode-select --install）"
fi
if app_writable "$APP"; then
  say "app 可写    : 是"
else
  say "app 可写    : 否（属主 root；重签会自动复制到 ~/Applications）"
fi

BAK_DIR_C=$(archive_dir)
BAKN=0
for c in "$BAK_DIR_C"/WeChat.app.official-*; do [ -d "$c" ] && BAKN=$((BAKN + 1)); done
say "官方版备份  : ${BAKN} 份，目录 ${BAK_DIR_C}"

DBD="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').DB_STORAGE)" 2>/dev/null)"
KEYF="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').DBKEYS)" 2>/dev/null)"
KN=0
[ -f "$KEYF" ] && KN=$("$NODE" -e "try{process.stdout.write(String(Object.keys(JSON.parse(require('fs').readFileSync('$KEYF','utf8'))).length))}catch(e){process.stdout.write('0')}" 2>/dev/null)
DN=0
[ -d "$DBD" ] && DN=$(find "$DBD" -name '*.db' -not -name '*-wal' -not -name '*-shm' 2>/dev/null | wc -l | tr -d ' ')
say "已抓密钥    : ${KN} / ${DN} 个库"

PID=$(wechat_pid)
if [ -z "$PID" ]; then
  say "微信进程    : 未运行"
else
  say "微信进程    : PID $PID"
fi

if [ "$MODE" = "check" ]; then
  exit 0
fi

# ---------- 前置条件 ----------
[ -n "$PID" ] || die "微信没在运行。先打开微信并登录，再跑本脚本。"
if ! has_debug_perm; then
  say ""
  say "✗ 当前微信缺少 get-task-allow，macOS 会拒绝读取它的内存（task_for_pid = 5）。"
  say ""
  say "这不是脚本的问题，是签名的问题。执行下面这条会自动处理："
  say ""
  say "    bash bin/setup-keys.sh --resign"
  say ""
  say "它会退出微信、注入调试权限、重签、再帮你打开。聊天记录不受影响，但要重新登录一次。"
  exit 3
fi

# ---------- 抓取工具 ----------
# 不再扫内存：密钥在进程里是裸二进制，不存在"64 位 hex 文本"这种形态，
# 扫描器只能碰运气。正确做法是在 CCCrypt/CCCryptorCreate 下断点，
# 直接读它拿到的 key 参数。见 bin/lldb_grab.py。
command -v lldb >/dev/null 2>&1 || die "找不到 lldb。先装 Xcode 命令行工具：xcode-select --install"
[ -f "$ROOT/bin/lldb_grab.py" ] || die "缺少 bin/lldb_grab.py（重装工具包）"

# ---------- 找库 ----------
DB="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').DB_STORAGE)")"
[ -n "$DB" ] && [ -d "$DB" ] || die "找不到微信数据目录。手工指定：WECHAT_DB_STORAGE=/路径/db_storage bash bin/setup-keys.sh"

# 默认抓「核心 3 个 + 全部历史分库」。
# message_1..N 才是几个月之前的聊天记录，只抓 message_0 会让用户以为历史丢了。
SHARDS=$(ls -1 "$DB/message" 2>/dev/null | grep -E '^message_[0-9]+\.db$' | sort -t_ -k2 -n | sed 's|^|message/|')
if [ "$GRAB_ALL" = "1" ]; then
  CORE=$(cd "$DB" && find . -name "*.db" -not -name "*-wal" -not -name "*-shm" | sed 's|^\./||' | sort)
elif [ "$CORE_ONLY" = "1" ]; then
  CORE="contact/contact.db
session/session.db
message/message_0.db"
else
  # 换行分隔：SHARDS 本身是多行，用空格拼会把第一项粘到上一行，总数算错
  CORE="contact/contact.db
session/session.db
$SHARDS"
fi
TOTAL=$(printf '%s\n' $CORE | grep -c .)

KEYS="$("$NODE" -e "process.stdout.write(require('$ROOT/bin/config').DBKEYS)")"
mkdir -p "$(dirname "$KEYS")"
[ -f "$KEYS" ] && cp "$KEYS" "$KEYS.bak.$(date +%s)"

TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

# 先算清楚到底哪些库还缺密钥。如果全都有，直接秒退——
# 否则每次运行都要把微信挂上断点近两分钟，纯属折磨。
NEED_GRAB=""
for rel in $CORE; do
  src="$DB/$rel"
  [ -f "$src" ] || continue
  if [ "$FORCE_REGRAB" != "1" ]; then
    prev=$("$NODE" -e "try{const o=JSON.parse(require('fs').readFileSync('$KEYS','utf8'));process.stdout.write(o['$rel']||'')}catch(e){}" 2>/dev/null)
    if [ -n "$prev" ] && verify_key "$src" "$prev"; then
      continue
    fi
  fi
  NEED_GRAB="$NEED_GRAB $rel"
done

if [ -z "$NEED_GRAB" ]; then
  say ""
  say "✓ 全部 $TOTAL 个库都已有可用密钥，不需要抓取。"
  say "  想强制重抓：bash bin/setup-keys.sh --force"
  say ""
  say "下一步：bash bin/extract.sh"
  exit 0
fi
NEED_N=$(printf '%s\n' $NEED_GRAB | grep -c .)

GRAB_SECS="${WXKEY_GRAB_SECS:-95}"
say ""
say "=== 抓取密钥（缺 $NEED_N 个，共 $TOTAL 个库）==="
say ""
say "接下来 ${GRAB_SECS} 秒，请在微信里做任意一件事（目的是让它去读老数据）："
say "  · 打开一个老群，一直往上翻到很旧的消息"
say "  · 用顶部搜索跳到 2024 或更早的结果"
say "  · 打开「设置 → 通用 → 存储空间」，让它统计一下"
say ""
say "翻得越深，能抓到的历史分库越多。脚本只读内存，不动你的数据。"
say ""

GRAB_LOG="/tmp/wxkey_capture.log"
rm -f "$GRAB_LOG"

# 三个断点：前两个抓现成的 AES key；第三个抓 passphrase 派生
# （微信 4.1.10+ 有一批版本不再缓存 key，只能从这里绕）。
WXKEY_TIMEOUT="$GRAB_SECS" WXKEY_LOG="$GRAB_LOG" lldb -p "$PID" \
  -o "command script import $ROOT/bin/lldb_grab.py" \
  -o "breakpoint set -n CCCryptorCreate" \
  -o "breakpoint set -n CCCrypt" \
  -o "breakpoint command add -F lldb_grab.grab 1 2" \
  -o "breakpoint set -n CCKeyDerivationPBKDF" \
  -o "breakpoint command add -F lldb_grab.grab_pbkdf 3" \
  -o "continue" >"$TMPD/lldb.log" 2>&1 &
LLDB_PID=$!

n="$GRAB_SECS"
while [ "$n" -gt 0 ]; do
  printf '\r  采集中… 还剩 %2d 秒 —— 现在去操作微信  ' "$n"
  sleep 1
  n=$((n - 1))
done
printf '\r  采集结束，正在整理…                      \n'

# lldb 到点会自己 detach 并退出（见 lldb_grab.py 里的 TIMEOUT）。
# 这里只做兜底：多等 15 秒，还不走才强杀，正常情况不会触发。
w=0
while kill -0 "$LLDB_PID" 2>/dev/null && [ "$w" -lt 15 ]; do
  sleep 1
  w=$((w + 1))
done
if kill -0 "$LLDB_PID" 2>/dev/null; then
  kill -TERM "$LLDB_PID" 2>/dev/null
  sleep 1
  kill -KILL "$LLDB_PID" 2>/dev/null
fi
wait "$LLDB_PID" 2>/dev/null

CAPN=0
PBN=0
if [ -f "$GRAB_LOG" ]; then
  CAPN=$(grep -c "^bp" "$GRAB_LOG" 2>/dev/null)
  [ -n "$CAPN" ] || CAPN=0
  PBN=$(grep -c "^pbkdf" "$GRAB_LOG" 2>/dev/null)
  [ -n "$PBN" ] || PBN=0
fi
if [ "$PBN" -gt 0 ]; then
  say "捕获密钥调用：${CAPN} 次 + passphrase 派生 ${PBN} 条（本次需要补 $NEED_N 个库）"
else
  say "捕获密钥调用：$CAPN 次（本次需要补 $NEED_N 个库）"
fi

if [ "$CAPN" -eq 0 ] && [ "$PBN" -eq 0 ]; then
  say ""
  say "✗ 一次都没捕获到。排查："
  say "  · 采集的 ${GRAB_SECS} 秒里有没有在微信里翻聊天？不读数据库就不会有调用"
  say "  · 「系统设置 → 隐私与安全性 → 开发者工具」里有没有允许你的终端"
  say ""
  say "lldb 末几行："
  tail -6 "$TMPD/lldb.log" 2>/dev/null | sed 's/^/    /'
  exit 1
fi

say ""
FOUND=0
SKIPPED=0
IDX=0
for rel in $CORE; do
  src="$DB/$rel"
  [ -f "$src" ] || { say "· 跳过 ${rel}（文件不存在）"; continue; }
  IDX=$((IDX + 1))

  # 已有密钥且真能解开 → 跳过，让重复执行变成秒级
  if [ "$FORCE_REGRAB" != "1" ]; then
    prev=$("$NODE" -e "try{const o=JSON.parse(require('fs').readFileSync('$KEYS','utf8'));process.stdout.write(o['$rel']||'')}catch(e){}" 2>/dev/null)
    if [ -n "$prev" ] && verify_key "$src" "$prev"; then
      say "[$IDX/$TOTAL] $rel   已有密钥，跳过"
      FOUND=$((FOUND + 1)); SKIPPED=$((SKIPPED + 1))
      continue
    fi
  fi

  # 从这份采集日志里给当前库找 key。find_key.js 会先试现成的 32 字节 key，
  # 再试 passphrase + 本库 salt 的 PBKDF2 派生（4.1.10+ 的版本只有这条路）。
  KEY=$("$NODE" "$ROOT/bin/find_key.js" "$src" "$GRAB_LOG" 2>/dev/null)

  if [ -n "$KEY" ]; then
    k10=$(printf '%s' "$KEY" | cut -c1-10)
    say "[$IDX/$TOTAL] $rel   ✓ ${k10}…"
    "$NODE" -e "
      const fs=require('fs');
      const p='$KEYS';
      let o={};
      try{o=JSON.parse(fs.readFileSync(p,'utf8'))}catch(e){}
      o['$rel']='$KEY';
      fs.writeFileSync(p, JSON.stringify(o,null,2));
      fs.chmodSync(p,0o600);
    "
    FOUND=$((FOUND + 1))
  else
    say "[$IDX/$TOTAL] $rel   ✗ 未命中（这次微信没打开这个库）"
  fi
done

say ""
say "=== 结果 ==="
say "成功 ${FOUND} / ${TOTAL}，密钥写入 ${KEYS}（权限 600）"
[ "$SKIPPED" -gt 0 ] && say "其中 $SKIPPED 个是已有密钥直接跳过（加 --force 可强制重扫）"
if [ "$FOUND" -eq 0 ]; then
  say ""
  say "一个都没抓到。按顺序排查："
  say "  1. 微信是不是刚更新过？更新会把签名换回官方版，需要重跑 --resign"
  say "  2. 微信登录了吗？未登录时库没被加载进内存，扫不到"
  say "  3. 打开几个聊天窗口再试（点开任意群和个人对话，让消息库真正加载）"
  exit 1
fi
if [ "$FOUND" -lt "$TOTAL" ]; then
  say ""
  say "有 $((TOTAL - FOUND)) 个库没抓到，通常是历史分库还没被微信加载。"
  say "去微信里把某个聊天往上翻到很早的消息（触发加载），再跑一次本脚本即可补上。"
  say ""
  say "想一次抓全（含公众号、朋友圈、收藏、附件索引等 29 个库）："
  say "    bash bin/setup-keys.sh --deep"
  say "它会重启微信并在启动瞬间冻结进程，把全部密钥一次性拦下来。"
fi
say ""
say "下一步：bash bin/extract.sh"
