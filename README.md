# 抽卡市场自动挂机（免 WorkBuddy，独立运行）

## 怎么用

1. **双击 `启动挂机.bat`** —— 后台隐藏运行，不弹黑窗口、不用留窗口，关掉什么都行。
   - 再双击一次不会重复启动，只会提示「已在运行中」。
2. **要停止：双击 `停止挂机.bat`**。
3. 看运行记录：`logs\bot-日期.log`（每天一个文件）。
4. **看实时看板：双击 `查看日志.bat`** —— 自动打开浏览器 `http://127.0.0.1:8765/`，每 20 秒自动刷新：
   - 顶部：运行状态、下次动作倒计时、代币余额、待开包数、今日汇总；
   - 中间：最近一轮有购买的时间线（每步带秒数和相对耗时）；
   - 下面：全部轮次表格（可展开看每轮逐步日志）+ 原始日志全文。

整个文件夹可以直接拷贝/挪到别的目录，自带 `runtime\node.exe` 和 `node_modules`，**不依赖 WorkBuddy 或本机安装 Node**。
唯一外部依赖是本机装了 Edge（路径在 `config.json` 的 `edgePath`，默认 `C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`）。

## 每轮做什么（约 15 分钟一轮，对齐货架重置后 4 秒）

1. 无头打开游戏（复用 `profile\` 里的登录状态，登录失效会自动用 `config.json` 里的账号密码重登）；
2. 进市场 → 领取代币（金币）；
3. 顺手点「一键领取」和「免费领取」（`claimFreePacks: true`）；
4. 按优先级买：**金 → 紫 → 绿·英雄**（每个商品点「最大」→「确认购买」，买到限购上限或余额不足为止），同档位默认贵的先买；
5. 回主页**自动开包**（`openPacks: true`）：打开「跳过动画」→ 有「一键开包」先点它 → 否则点「五连抽 / N连抽」→ 结果页不停点「下一张 / 下一包」推进 → 点「查看结果」→ 总结层点「关闭」，循环直到待开清零或到时间预算（默认 300 秒，且给下一次抢货架留 25 秒余量）；
6. 记下本轮结果，等下一次货架重置再跑。

## 配置 `config.json`

| 键 | 说明 |
| --- | --- |
| `credentials.username / password` | 登录失效时自动重登用的账号密码 |
| `claimFreePacks` | 是否每轮顺带领免费包（当前 `true`） |
| `openPacks` | 是否每轮自动开包（当前 `true`） |
| `openPacksMaxSeconds` | 每轮开包时间预算，默认 300 秒；没开完的下轮继续 |
| `buyOrder` | 档位优先级，默认 `["gold","purple","hero"]` |
| `withinTier` | 同档位顺序，`priceDesc` 贵的先买 / `priceAsc` 便宜的先买 |
| `intervalMinutes` | 轮次间隔，默认 15 |
| `alignToShelfReset` | 是否对齐货架重置时间（默认 true） |
| `headless` | 是否无窗口跑浏览器（默认 true） |

换账号：直接改 `config.json` 的 `credentials`，再双击 `login.bat` 手动登一次（可选，主要用来确认账号能登进去）。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `启动挂机.bat` | **主入口**，双击即后台常驻运行 |
| `停止挂机.bat` | 停止后台挂机 |
| `查看日志.bat` | 打开日志看板（隐藏启动 `logview.js` 本地服务并自动开浏览器） |
| `logview.js` | 日志看板：读取 `logs\` 生成网页，每次请求实时重算 |
| `bot.js` | 主程序（Playwright 驱动本机 Edge 模拟点击） |
| `config.json` | 配置 |
| `runtime\node.exe` | 自带 Node 运行时 |
| `profile\` | 浏览器配置（保存登录状态） |
| `logs\` | 运行日志 |
| `login.bat` / `once.bat` / `start.bat` | 调试用：手动登录 / 立刻跑一轮 / 前台看日志跑 |
| `cloud\` | **云端部署**：Dockerfile、docker-compose.yml、deploy.sh、systemd 单元、说明、打包好的 `bot-cloud.zip` |
| `.github\workflows\bot.yml` | GitHub Actions 定时方案（每 15 分钟跑一轮 `--once`，零成本） |

## 挂到云端（不用开电脑）

`bot.js` 已兼容 Linux / 容器：云端不依赖本机 Edge，用 Playwright 自带 Chromium；也不依赖 `profile\` 登录态，每轮用账号密码自动登录（可用环境变量 `BOT_USER` / `BOT_PASS` 覆盖）。

- **云服务器（推荐）**：把整个文件夹或 `cloud\bot-cloud.zip` 传到服务器，进项目目录执行 `bash cloud/deploy.sh`（Docker 常驻，重启自启）。
- **GitHub Actions（免费）**：把项目推到 GitHub 仓库，在 Secrets 里配 `BOT_USER` / `BOT_PASS`，Actions 每 15 分钟自动跑一轮。
- **WorkBuddy 云端应用（已上线，推荐）**：`cloudapp\` 是打包成单端口 HTTP 服务的云端版（内置 `playwright-core`、自动用沙箱自带的 `/usr/bin/google-chrome`、看板带启停按钮）。看板地址：<https://ball-bot-console.app.workbuddy.host/?sharecode=TLCZMUMYD3> 。重新部署：在对话里说“更新发布”即可；本地旧方案请先停止，避免同账号双开。

详细步骤、国内镜像加速、两种方案对比见 `cloud\README.md`。

## 注意

- 电脑睡眠 / 关机期间不跑；下次开机启动后会按当前时间对齐下一个货架重置继续。
- 想做开机自启：按 `Win+R` 输入 `shell:startup` 打开启动文件夹，把 `启动挂机.bat` 的快捷方式放进去即可。
- 只在你自己的账号上模拟手点，不碰接口、不改游戏数据。
