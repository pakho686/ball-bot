# 挂到云端运行

脚本已改成**本地 Windows 和云端 Linux 通用**：在云端不需要本机 Edge，也不需要保存登录状态——每轮用 `config.json` 里的账号密码自动登录。

| 文件 | 用途 |
| --- | --- |
| `cloud/Dockerfile` | 云端镜像：Node 22 + Chromium + 依赖，入口 `node bot.js` |
| `cloud/docker-compose.yml` | 一条命令起容器，`restart: unless-stopped`，挂载 `logs/` 与 `profile/` |
| `cloud/deploy.sh` | 云服务器一键部署（有 docker 就走 compose） |
| `cloud/ball-bot.service` | 不用 Docker 时的 systemd 单元 |
| `.github/workflows/bot.yml` | GitHub Actions 方案：免费，每 15 分钟跑一轮 `--once` |

## 方案一：云服务器（阿里云 / 腾讯云轻量，推荐）

要求：Linux（Ubuntu/Debian 最省事）、有 Docker；配置 1 核 1G 也能跑。

1. 把整个项目目录传到服务器（`scp -r`、宝塔、SFTP 都行），例如放在 `/opt/ball-bot`；
2. 在服务器上执行：

   ```bash
   cd /opt/ball-bot
   bash cloud/deploy.sh
   ```

   或手动：

   ```bash
   docker compose -f cloud/docker-compose.yml up -d --build
   ```

3. 看日志：

   ```bash
   docker logs -f ball-bot                  # 实时
   tail -f logs/bot-$(date +%F).log         # 宿主机日志文件
   ```

4. 停止 / 重启：

   ```bash
   docker stop ball-bot
   docker start ball-bot
   ```

说明：

- 容器里是常驻模式（`node bot.js`），每轮对齐货架重置 +4 秒，逻辑和本地完全一致；
- 服务器重启后容器自动拉起；
- 国内服务器下载依赖慢的话，先设置镜像再构建：
  `export npm_config_registry=https://registry.npmmirror.com`
  `export PLAYWRIGHT_DOWNLOAD_HOST=https://npmmirror.com/mirrors/playwright`

### 不用 Docker（Node + systemd）

```bash
apt-get update && apt-get install -y nodejs npm chromium        # Debian 12 / Ubuntu 22+
cd /opt/ball-bot
npm install --no-audit --no-fund
# 让 Playwright 用系统 Chromium（或删掉 BOT_BROWSER 让它用自带的）
sudo cp cloud/ball-bot.service /etc/systemd/system/
sudo systemctl enable --now ball-bot
```

> 注意 `ball-bot.service` 里的路径是 `/opt/ball-bot`，放别处要改。

## 方案二：GitHub Actions（零成本，已在用）

**已部署仓库：<https://github.com/pakho686/ball-bot>**（Public）

- `.github/workflows/bot.yml`：每 15 分钟在 GitHub 的 Ubuntu 机器上跑一轮 `node bot.js --once`，跑完即销毁；
- 账号密码不在仓库里：`config.json` 被 `.gitignore` 排除，工作流用 `cloud/config.cloud.json` 生成运行时配置，再用仓库 Secrets `BOT_USER` / `BOT_PASS` 注入；
- 用 runner 自带的 `/usr/bin/google-chrome`，不下载 Chromium，每轮约 1 分钟；
- 为什么用 Public：免费账号 Private 仓库每月只有 2000 分钟，每 15 分钟一轮会超（约 2880 分钟/月）；Public 仓库 Actions 分钟数不限。日志是公开的，但只有代币/买包/开包记录，不含密码。

手动触发：仓库 **Actions → ball-bot → Run workflow**。

注意：

- GitHub 的定时任务**可能延迟几分钟**（官方已知抖动）。这不影响流程：每轮都会照常领币、领免费包、买当前货架上剩下的商品、开包；每个货架会被某一轮买到；
- 每次都是干净的新机器，登录靠账号密码（`BOT_USER` / `BOT_PASS`），**不需要 `profile/`**；
- 停服维护那轮会以失败结束（红色 ❌），下次自动重试；
- 14 天内无仓库活动，GitHub 会自动停用定时任务（去 Actions 页点 Enable 即可恢复）。

## 三种方案怎么选

| | 云服务器常驻 | GitHub Actions |
| --- | --- | --- |
| 要花钱 | 约 ¥30～60/月（轻量最低配） | 免费（公开仓库） |
| 抢货架准时 | ✅ 重置后 4 秒 | ⚠️ 可能晚几分钟 |
| 稳定性 | 高 | 依赖 GitHub 调度，偶尔延迟/失败 |
| 部署门槛 | 需要一台服务器 + SSH | 需要 GitHub 账号 |
