#!/bin/sh
# 双击这个文件，在你的「终端」里装 launchd 定时任务。
#
# 为什么要双击、不直接 bash：launchd 只认「用户自己的终端会话」。
# AI Agent / 受限 shell 里执行 bootstrap 会被拒（Bootstrap failed: 5），
# 换到真终端里同样的命令就能装上。
#
# 装上之后：
#   1. 每 15 分钟同步一次，开机登录立刻补一次（不依赖 Obsidian 是否开着）
#   2. 检索服务交给 launchd 常驻（KeepAlive），Tailscale 起来自动补绑对外地址

cd "$(dirname "$0")" || exit 1

if [ ! -f bin/schedule.sh ]; then
  printf '\n✗ 找不到 %s/bin/schedule.sh\n' "$(pwd)"
  printf '  这个 .command 必须放在工具包根目录里（和 bin/ 同级）。\n'
  printf '\n按回车关闭…'
  read -r _
  exit 1
fi

printf '\n==== 微信记忆 · 定时同步安装 ====\n\n'
bash bin/schedule.sh --install
RC=$?

printf '\n'
if [ "$RC" -eq 0 ]; then
  printf '装好了。可以关掉这个窗口。\n'
else
  printf '没装上（退出码 %s）。上面的提示里写了原因和替代做法。\n' "$RC"
fi

printf '\n按回车关闭…'
read -r _
