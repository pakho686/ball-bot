/**
 * 一次性登录助手：打开有界面的 Edge 窗口（使用本工具专用的配置目录 profile/），
 * 你在窗口里正常登录（账号密码 / 游客进入 / 绑定账号）后回到命令行按回车，
 * 登录状态会保存在 profile/ 里，之后 bot.js 每次上线直接复用，不用再登。
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const ROOT = __dirname;
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const EDGE = config.edgePath || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const PROFILE = path.isAbsolute(config.profileDir || 'profile')
  ? config.profileDir
  : path.join(ROOT, config.profileDir || 'profile');

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.error(`找不到浏览器：${EDGE}\n请修改 config.json 里的 edgePath。`);
    process.exit(1);
  }
  console.log('正在打开游戏窗口…');
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    executablePath: EDGE,
    headless: false,
    ignoreHTTPSErrors: true,
    viewport: { width: 430, height: 900 },
    args: ['--ignore-certificate-errors', '--window-position=120,60'],
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: 60000 })
    .catch((e) => console.log('页面打开较慢：' + e.message));

  console.log('');
  console.log('【请在打开的游戏窗口里完成登录】');
  console.log('  · 有账号：输入账号/邮箱 + 密码登录');
  console.log('  · 没账号 / 原来就是游客：点「游客进入」即可（游客进度只存在这个 profile 里）');
  console.log('  · 如果原来的游客球队在别的浏览器里：先点「去绑定 / 新建」绑成账号，再回来用账号登录');
  console.log('登录成功、看到游戏主页后，回到这里按【回车】保存并关闭窗口…');

  await new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question('', () => { rl.close(); resolve(); });
  });

  await ctx.close().catch(() => {});
  console.log('✔ 登录状态已保存到 ' + PROFILE);
  console.log('  之后直接双击 start.bat 启动自动挂机；想先试跑一轮可双击 once.bat。');
})();
