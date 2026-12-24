# 云端运行镜像：《我的球队！抽卡！》自动领币 / 买包 / 开包
# 构建（在项目根目录执行）：
#   docker build -f cloud/Dockerfile -t ball-bot .
# 运行：
#   docker run -d --name ball-bot --restart unless-stopped -e TZ=Asia/Shanghai ball-bot

FROM node:22-bookworm-slim

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

# 云端依赖（playwright 自带 Chromium 下载器；bot.js 仍 require playwright-core）
COPY cloud/cloud-package.json package.json
RUN npm install --no-audit --no-fund \
 && npx playwright install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

COPY bot.js config.json ./
RUN mkdir -p logs profile

CMD ["node", "bot.js"]
