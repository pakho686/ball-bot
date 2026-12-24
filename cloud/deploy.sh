#!/usr/bin/env bash
# 云服务器一键部署（Ubuntu / Debian，root 或 sudo）
# 用法：把整个项目文件夹传到服务器后，在项目根目录执行
#   bash cloud/deploy.sh
#
# 国内服务器如果拉不动依赖，可先取消下面两行的注释：
# export npm_config_registry=https://registry.npmmirror.com
# export PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright

set -euo pipefail
cd "$(dirname "$0")/.."

if command -v docker >/dev/null 2>&1; then
  if docker compose version >/dev/null 2>&1; then
    docker compose -f cloud/docker-compose.yml up -d --build
  else
    docker-compose -f cloud/docker-compose.yml up -d --build
  fi
  echo
  echo "已启动（Docker，容器名 ball-bot，宿主机重启后自动拉起）"
  echo "看实时日志：docker logs -f ball-bot"
  exit 0
fi

echo "未检测到 docker。两种选择："
echo "  A) 装 docker 后重跑本脚本：curl -fsSL https://get.docker.com | sh"
echo "  B) 直接用 Node + systemd：见 cloud/README.md 的「方案二：不用 Docker」"
exit 1
