/**
 * 《我的球队！抽卡！》市场自动小工具
 * 每轮（约 15 分钟，对齐货架重置）：
 *   1. 上线（复用本机 Edge 配置目录里的登录状态）
 *   2. 市场 → 领取代币（金币）
 *   3. 买金色包、紫色包，以及绿色「英雄包」（有就买）
 * 纯本地模拟点击，不读写游戏数据、不改接口。
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const SETTINGS_FILE = path.join(ROOT, 'settings.json');
const DAILY_FILE = path.join(ROOT, 'daily-open.json');
const HEARTBEAT_FILE = path.join(ROOT, 'heartbeat.json');
const baseCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
let config = baseCfg;
let RT = null;

const IS_WIN = process.platform === 'win32';
const CONFIG_EDGE = baseCfg.edgePath || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
// 浏览器路径：云端（Linux/容器）用环境变量 BOT_BROWSER 或 Playwright 自带 Chromium
const EDGE = process.env.BOT_BROWSER
  || (fs.existsSync(CONFIG_EDGE) ? CONFIG_EDGE : (IS_WIN ? CONFIG_EDGE : ''));
const PROFILE = path.isAbsolute(baseCfg.profileDir || 'profile')
  ? baseCfg.profileDir
  : path.join(ROOT, baseCfg.profileDir || 'profile');
const LOG_DIR = path.join(ROOT, 'logs');
const LOCK_FILE = path.join(ROOT, 'bot.lock');
const STOP_FILE = path.join(ROOT, 'stop.flag');
let ACTIVE_CTX = null;
let STOPPING = false;

const RETRY_MS = (Number(baseCfg.retryDelaySec) || 300) * 1000;

function readJsonFile(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}

// 每轮开始时重新读取 config.json + settings.json（看板上改的买包清单 / 自动开卡，下一轮就生效）
function loadRuntime() {
  const cfg = readJsonFile(CONFIG_FILE, baseCfg) || baseCfg;
  // 云端可用环境变量覆盖账号密码（避免把密码写进仓库）
  if (process.env.BOT_USER) cfg.credentials = { username: process.env.BOT_USER, password: process.env.BOT_PASS || '' };
  const s = readJsonFile(SETTINGS_FILE, {}) || {};
  const pick = (k, d) => (s[k] !== undefined && s[k] !== null ? s[k] : (cfg[k] !== undefined && cfg[k] !== null ? cfg[k] : d));
  const buyList = pick('buyList', null);
  const rt = {
    cfg,
    buyList: Array.isArray(buyList) ? buyList.map(String) : null, // null=旧逻辑（金/紫/英雄），[]=一个都不买
    autoOpen: !!pick('autoOpen', cfg.openPacks === true),
    dailyCardLimit: Math.max(1, Number(pick('dailyCardLimit', 1888)) || 1888),
    unlimitedBuyQty: Math.max(1, Number(pick('unlimitedBuyQty', 1)) || 1),
    tickSeconds: Math.max(60, Number(pick('tickSeconds', 300)) || 300),
    shelfPeriodMinutes: Math.max(5, Number(pick('shelfPeriodMinutes', 15)) || 15),
    minShelfWaitSec: Number(pick('minShelfWaitSec', 45)) || 0,
    claimFreePacks: pick('claimFreePacks', true) !== false,
    alignToShelfReset: pick('alignToShelfReset', true) !== false,
    openPacksMaxSeconds: Number(pick('openPacksMaxSeconds', 300)) || 300,
  };
  config = cfg;
  RT = rt;
  return rt;
}

/* ───────────────────────── 心跳 / 每日开卡记录 ───────────────────────── */

function beat(step) {
  try { fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({ at: Date.now(), pid: process.pid, step })); } catch (e) { /* ignore */ }
}
// 游戏每日 0 点（北京时间 UTC+8）重置，按北京时间算“今天”，别用机器本地时区
const bjToday = (ms = Date.now()) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);
const todayStr = () => bjToday();
function saveDaily(d) {
  d.updatedAt = Date.now();
  try { fs.writeFileSync(DAILY_FILE, JSON.stringify(d, null, 2)); } catch (e) { /* ignore */ }
}
function loadDaily() {
  let d = readJsonFile(DAILY_FILE, null);
  const today = todayStr();
  if (!d || d.date !== today) {
    // 跨天：重置今日计数；保留上一份的“已开启包数 / 托盘快照”作为手动开包检测的基线
    d = {
      date: today,
      botPacks: 0, botCards: 0, manualPacks: 0, manualCards: 0,
      gameCards: null, gameGoal: null, gameAt: null, cards: 0, limit: null,
      openedTotal: d && d.openedTotal != null ? d.openedTotal : null,
      tray: d && Array.isArray(d.tray) ? d.tray : null,
      lastBoughtRound: null, lastManualAt: null,
    };
    saveDaily(d);
  }
  return d;
}

// 游戏内「传奇心愿 → 每日传奇」读到的今日开卡数（服务端权威值）写入 daily
// gd = { count, goal }；count=今日已开张数，goal=每日目标/上限（1888）
function applyGameDaily(daily, gd, logIt) {
  if (!gd || gd.count == null) return false;
  const prev = daily.gameCards;
  daily.gameCards = gd.count;
  daily.gameGoal = gd.goal || daily.gameGoal || daily.limit || null;
  daily.gameAt = Date.now();
  daily.cards = gd.count;
  if (daily.gameGoal) daily.limit = daily.gameGoal;
  daily.manualCards = Math.max(0, gd.count - (daily.botCards || 0));
  saveDaily(daily);
  if (logIt) {
    log(`🃏 游戏内今日开卡：${gd.count}/${gd.goal ?? '?'} 张（传奇心愿 → 每日传奇${prev == null ? '' : '，上轮 ' + prev + ' 张'}）`);
  }
  return true;
}

/* ───────────────────────── 日志 ───────────────────────── */

const pad = (n) => String(n).padStart(2, '0');
function fmtTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function fmtSec(sec) {
  if (sec == null) return '未知';
  return `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`;
}
function log(...args) {
  const line = `[${fmtTime(Date.now())}] ${args.join(' ')}`;
  console.log(line);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    const d = new Date();
    const name = `bot-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`;
    fs.appendFileSync(path.join(LOG_DIR, name), line + '\n');
  } catch (e) { /* 日志写失败不影响主流程 */ }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── 单实例锁 ───────────────────────── */

// 返回正在占用锁的进程号；没有则返回 null
function lockOwner() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return null;
    const pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'), 10);
    if (!pid || pid === process.pid) return null;
    try { process.kill(pid, 0); return pid; }
    catch (e) { return e.code === 'EPERM' ? pid : null; }
  } catch (e) { return null; }
}
function acquireLock() {
  const pid = lockOwner();
  if (pid) {
    console.error(`已有另一个小工具在运行（PID ${pid}），本次启动退出。`);
    process.exit(0);
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && fs.readFileSync(LOCK_FILE, 'utf8') === String(process.pid)) fs.unlinkSync(LOCK_FILE);
  } catch (e) { /* ignore */ }
}

/* ───────────────────────── 页面操作 ───────────────────────── */

const SAFE_DISMISS = ['关闭', '我已知晓', '知道了', '我知道了', '确定', '稍后再说'];

// 关掉公告/说明类弹窗（只点明确安全的白名单文案，绝不碰购买弹窗里的按钮）
async function dismissModals(page) {
  const clicked = [];
  for (let i = 0; i < 10; i++) {
    const hit = await page.evaluate((labels) => {
      const set = new Set(labels);
      for (const b of document.querySelectorAll('button')) {
        if (!b.getClientRects().length || b.disabled) continue;
        const t = (b.innerText || '').replace(/\s+/g, '');
        if (set.has(t)) { b.click(); return t; }
      }
      return null;
    }, SAFE_DISMISS);
    if (!hit) break;
    clicked.push(hit);
    await page.waitForTimeout(650);
  }
  return clicked;
}

// 页面当前状态：login=登录页｜loading=还在「正在连接球队」遮罩｜game=已进入游戏
const pageState = (page) => page.evaluate(() => {
  const vis = (el) => !!(el && el.getClientRects().length && !el.closest('[hidden]'));
  if (vis(document.querySelector('form.club-form'))) return 'login';
  if (/停服维护|暂停服务/.test(document.body.innerText || '')) return 'maintenance';
  if (vis(document.querySelector('#club-start'))) return 'loading';
  if (vis(document.querySelector('#homeButton'))) return 'game';
  return 'loading';
});

async function waitState(page, want, timeout) {
  const t0 = Date.now();
  let st = 'loading';
  while (Date.now() - t0 < timeout) {
    st = await pageState(page);
    if (want.includes(st)) return st;
    await page.waitForTimeout(400);
  }
  return st;
}

async function openGame() {
  const launchArgs = ['--ignore-certificate-errors'];
  if (!IS_WIN) launchArgs.push('--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu');
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    ...(EDGE ? { executablePath: EDGE } : {}),
    headless: config.headless !== false,
    ignoreHTTPSErrors: true,
    viewport: { width: 430, height: 900 },
    args: launchArgs,
    timeout: 60000,
  });
  const page = ctx.pages()[0] || (await ctx.newPage());
  page.setDefaultTimeout(15000);
  try {
    await page.goto(config.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (e) {
    await ctx.close().catch(() => {});
    throw new Error('打开游戏失败：' + e.message);
  }
  return { ctx, page };
}

async function ensureLoggedIn(page) {
  // 等加载遮罩消失：要么停在登录页，要么已经进游戏
  let st = await waitState(page, ['login', 'game'], 60000);
  if (st === 'maintenance') throw new Error('游戏停服维护中，等开服后会自动重试');
  if (st === 'loading') throw new Error('游戏加载超时（一直停在“正在连接球队”）');
  if (st === 'game') {
    await dismissModals(page);
    if ((await pageState(page)) === 'game') return;
  }

  // 登录页：优先用 config.json 里的账号密码自动登录
  const cred = config.credentials || {};
  if (!cred.username || !cred.password) {
    throw new Error('当前未登录：请先双击 login.bat 在弹窗里登录一次；或在 config.json 的 credentials 里填账号密码');
  }
  log('检测到登录页，用 config.json 里的账号登录…');
  await page.locator('form.club-form input[autocomplete=username]').fill(String(cred.username));
  await page.locator('form.club-form input[type=password]').fill(String(cred.password));
  await page.locator('form.club-form button[type=submit]').click();
  await page.waitForFunction(() => {
    const f = document.querySelector('form.club-form');
    const err = (document.querySelector('.club-error')?.innerText || '').trim();
    return !f || !f.getClientRects().length || !!err;
  }, null, { timeout: 15000 }).catch(() => {});
  if ((await pageState(page)) === 'login') {
    const err = await page.evaluate(() => (document.querySelector('.club-error')?.innerText || '').trim());
    throw new Error('登录失败：' + (err || '未知原因'));
  }
  st = await waitState(page, ['game'], 40000);
  if (st !== 'game') throw new Error('登录后没有进入游戏界面');
  log('登录成功');
  await page.waitForTimeout(1500);
  await dismissModals(page);
}

async function openMarket(page) {
  let entered = false;
  for (let attempt = 0; attempt < 3 && !entered; attempt++) {
    const okBtn = await page.evaluate(() => {
      const b = document.querySelector('#marketButton');
      if (!b) return false;
      const r = b.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    });
    if (!okBtn) throw new Error('市场入口不可见：账号可能还没解锁市场（新号需先升到 6 级）');
    await page.evaluate(() => document.querySelector('#marketButton').click());
    entered = await page.waitForFunction(() => {
      const v = document.querySelector('#marketView');
      return !!(v && !v.hidden && v.getClientRects().length);
    }, null, { timeout: 8000 }).then(() => true).catch(() => false);
    if (!entered) await page.waitForTimeout(1200);
  }
  if (!entered) throw new Error('没能切到市场页');
  await page.waitForTimeout(800);
  await dismissModals(page);
  await page.waitForFunction(() => document.querySelectorAll('#marketGrid .offer').length > 0, null, { timeout: 15000 }).catch(() => {});
}

/* ───────────────────────── 读状态 / 买包 ───────────────────────── */

const readState = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const toInt = (t) => { const m = String(t == null ? '' : t).match(/\d+/); return m ? Number(m[0]) : 0; };
  const offers = Array.from(document.querySelectorAll('#marketGrid .offer')).map((o, i) => {
    const b = o.querySelector('button.claim');
    const size = (o.querySelector('.coin-size')?.innerText || '').trim();
    const limitMatch = size.match(/(\d+)\s*包/);
    return {
      i,
      name: (o.querySelector('.offer-name')?.innerText || '').trim(),
      cls: o.className,
      size,
      limit: limitMatch ? Number(limitMatch[1]) : null,
      price: Number((b && b.dataset && b.dataset.price) || 0),
      disabled: !b || !!b.disabled,
      btnText: (b?.innerText || '').replace(/\s+/g, ' ').trim(),
    };
  });
  const coinText = (q('#coinWallet')?.innerText || '').replace(/\s+/g, ' ').trim();
  const pendingMatch = coinText.match(/待领取\s*(\d+)\s*\/\s*(\d+)/);
  const timerText = (q('#marketTimer')?.innerText || '').trim();
  const tm = timerText.match(/(\d+):(\d+):(\d+)/);
  return {
    wallet: toInt(q('#walletBadge')?.innerText),
    coinText,
    pendingCoins: pendingMatch ? Number(pendingMatch[1]) : null,
    timerText,
    timerSec: tm ? Number(tm[1]) * 3600 + Number(tm[2]) * 60 + Number(tm[3]) : null,
    pending: toInt((q('#sharedDock')?.innerText || '').match(/待开\s*(\d+)/)?.[1]),
    offers,
  };
});

const TIER_NAME = { gold: '金', purple: '紫', hero: '绿·英雄', blue: '蓝·稀有', normal: '普通' };
function tierOf(o) {
  if (/\bhero-offer\b/.test(o.cls)) return 'hero';
  if (/\bshelf-purple\b/.test(o.cls)) return 'purple';
  if (/\bshelf-gold\b/.test(o.cls)) return 'gold';
  if (/\bshelf-blue\b/.test(o.cls)) return 'blue';
  if (/\bshelf-normal\b/.test(o.cls)) return 'normal';
  return null;
}

// 买包清单：rt.buyList=数组 → 只买清单里点选的包（[]=不买）；null → 旧逻辑（金/紫/英雄）
function pickTargets(offers, rt) {
  const buyList = rt && Array.isArray(rt.buyList) ? rt.buyList : null;
  const order = [].concat(
    (rt && rt.cfg && Array.isArray(rt.cfg.buyOrder) && rt.cfg.buyOrder.length) ? rt.cfg.buyOrder : ['gold', 'purple', 'hero'],
    ['blue', 'normal']
  );
  const rank = (t) => { const i = order.indexOf(t); return i < 0 ? 99 : i; };
  let pool;
  if (buyList) pool = offers.filter((o) => buyList.includes(o.name));
  else pool = offers.filter((o) => ['gold', 'purple', 'hero'].includes(tierOf(o)));
  return pool
    .filter((o) => !o.disabled && !/taken/.test(o.cls))
    .sort((a, b) => {
      const d = rank(tierOf(a)) - rank(tierOf(b));
      if (d) return d;
      return b.price - a.price;
    });
}

function shelfSummary(offers) {
  const byTier = { gold: [], purple: [], hero: [], blue: [], normal: [] };
  for (const o of offers) { const t = tierOf(o); if (t) byTier[t].push(o); }
  const fmt = (arr, max) => {
    if (!arr.length) return '无';
    const show = max && arr.length > max ? arr.slice(0, max) : arr;
    const s = show.map((o) => `${o.disabled || /taken/.test(o.cls) ? `[已买完]${o.name}` : `${o.name}(${o.size} ${o.price}币)`}`).join('、');
    return max && arr.length > max ? `${s}…共${arr.length}种` : s;
  };
  return `金：${fmt(byTier.gold)}｜紫：${fmt(byTier.purple)}｜绿·英雄：${fmt(byTier.hero)}｜蓝：${fmt(byTier.blue, 3)}｜普通：${fmt(byTier.normal, 3)}`;
}

async function claimCoins(page) {
  const before = await readState(page);
  if (before.pendingCoins === 0) return { claimed: false, delta: 0 };
  const clicked = await page.evaluate(() => {
    const b = document.querySelector('#coinWallet button');
    if (!b || b.disabled || !b.getClientRects().length) return false;
    b.click();
    return true;
  });
  if (!clicked) return { claimed: false, delta: 0 };
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(400);
    const now = await readState(page);
    if (now.wallet > before.wallet) return { claimed: true, delta: now.wallet - before.wallet };
  }
  return { claimed: false, delta: 0 };
}

async function waitBuyDialog(page) {
  return page.waitForFunction(() => {
    const b = document.querySelector('#buySubmit');
    return !!(b && b.getClientRects().length);
  }, null, { timeout: 6000 }).then(() => true).catch(() => false);
}

const readQty = (page) => page.evaluate(() => {
  for (const i of document.querySelectorAll('input')) {
    if (!i.getClientRects().length) continue;
    const v = parseInt(String(i.value).replace(/[^\d]/g, ''), 10);
    if (!Number.isNaN(v)) return v;
  }
  return null;
});

const dialogInfo = (page) => page.evaluate(() => {
  const text = (document.body.innerText || '').replace(/\r/g, '');
  const pick = (re) => { const m = text.match(re); return m ? parseInt(m[1], 10) : null; };
  return {
    canBuy: pick(/可购买\s*(\d+)\s*包/),
    total: pick(/合计\s*[^\d]{0,6}(\d+)/),
    after: pick(/购买后余额\s*[^\d]{0,6}(\d+)/),
  };
});

async function buyOffer(page, target, rt) {
  let totalQty = 0;
  let totalCost = 0;
  const unlimited = !(Number(target.limit) > 0) || /不限量/.test(String(target.size || ''));
  const maxAttempts = unlimited ? 1 : Math.min(6, Math.max(1, Number(target.limit) || 1));

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const st = await readState(page);
    const idx = st.offers.findIndex((x) => x.name === target.name && tierOf(x) === tierOf(target) && !x.disabled && !/taken/.test(x.cls));
    if (idx < 0) break;
    const o = st.offers[idx];
    if (st.wallet < o.price) {
      if (!totalQty) return { ok: false, reason: `代币不足（单价 ${o.price}，余额 ${st.wallet}）` };
      break;
    }

    // 点开购买弹窗
    await page.evaluate((i) => {
      const b = document.querySelectorAll('#marketGrid .offer')[i]?.querySelector('button.claim');
      if (b) b.click();
    }, idx);
    if (!(await waitBuyDialog(page))) {
      if (!totalQty) return { ok: false, reason: '购买弹窗没弹出来' };
      break;
    }
    const walletBefore = st.wallet;

    // 优先点「最大」（自动取 限购量 与 余额可负担量 的较小值）
    const hasMax = await page.evaluate(() => {
      for (const b of document.querySelectorAll('button')) {
        if (!b.getClientRects().length || b.disabled) continue;
        if ((b.innerText || '').replace(/\s+/g, '') === '最大') { b.click(); return true; }
      }
      return false;
    });
    await page.waitForTimeout(350);

    let qty = await readQty(page);
    if (unlimited) {
      // 不限量包：绝不按「最大」把余额花光，只买到每轮上限（默认 1 包）
      const cap = Math.max(1, Math.min(Number((rt && rt.unlimitedBuyQty) || 1), Math.floor(walletBefore / o.price)));
      if (cap > 0 && qty !== cap) {
        const input = page.locator('input:visible').first();
        await input.fill(String(cap)).catch(() => {});
        await page.waitForTimeout(250);
        qty = await readQty(page);
      }
      if (qty > cap) qty = cap;
    } else if (!hasMax || !(qty > 0)) {
      // 兜底：按弹窗里的「可购买 N 包」或 限购/余额 算出数量，手动填入
      const info = await dialogInfo(page);
      const capByLimit = o.limit == null ? 999 : o.limit;
      const want = Math.max(0, Math.min(info.canBuy == null ? capByLimit : info.canBuy, capByLimit, Math.floor(st.wallet / o.price)));
      if (want > 0) {
        const input = page.locator('input:visible').first();
        await input.fill(String(want)).catch(() => {});
        await page.waitForTimeout(250);
        qty = await readQty(page);
      }
    }
    if (!(qty > 0)) {
      await page.evaluate(() => document.querySelector('#buyCancel')?.click());
      await page.waitForTimeout(400);
      break;
    }

    await page.evaluate(() => document.querySelector('#buySubmit')?.click());
    await page.waitForFunction(() => {
      const b = document.querySelector('#buySubmit');
      return !b || !b.getClientRects().length;
    }, null, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(400);

    // 以余额是否真的减少来判断买成没买成（限购上限/售罄时点了提交也不会扣钱）
    let after = null;
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(350);
      const now = await readState(page);
      if (now.wallet !== walletBefore) { after = now; break; }
    }
    await dismissModals(page);
    if (!after) {
      if (!totalQty) return { ok: false, reason: '未扣款（可能已达限购或售罄）' };
      break;
    }
    const actualCost = walletBefore - after.wallet;
    const boughtQty = (qty > 0 && actualCost === qty * o.price) ? qty : Math.max(1, Math.round(actualCost / o.price));
    totalQty += boughtQty;
    totalCost += actualCost;
    log(`  ✔ 买入【${o.name}】×${boughtQty}，花费 ${actualCost} 币`);
    if (unlimited) break;
  }

  if (!totalQty) return { ok: false, reason: '未买到（可能已售罄或按钮不可用）' };
  return { ok: true, qty: totalQty, cost: totalCost };
}

// 顺手领免费包：市场页里可点的「一键领取」（满级免费世界巨星包）和「免费领取」（基础包×5 等）
// 只点未禁用、文案完全匹配的按钮；已领取/未达等级（按钮 disabled）自然不会动
async function claimFreePacks(page) {
  const done = [];
  const clickOne = () => page.evaluate(() => {
    for (const b of document.querySelectorAll('#marketView button')) {
      if (!b.getClientRects().length || b.disabled) continue;
      const t = (b.innerText || '').replace(/\s+/g, '');
      if (t === '一键领取' || t.startsWith('免费领取')) {
        const name = (b.closest('.offer')?.querySelector('.offer-name')?.innerText || '').trim();
        b.click();
        return name || t;
      }
    }
    return null;
  });

  for (let i = 0; i < 5; i++) {
    const hit = await clickOne();
    if (!hit) break;
    done.push(hit);
    await page.waitForTimeout(900);
    await dismissModals(page);
  }

  // 免费基础包是「领取后 5 分钟重置」：如果这轮到得比重置早几秒，等一下再领一次，别漏掉
  if (!done.length) {
    const waitMs = await page.evaluate(() => {
      const t = (document.querySelector('#baseTimer')?.innerText || '').trim();
      const m = /(\d+):(\d+):(\d+)/.exec(t);
      if (!m) return 0;
      const s = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      return s > 0 && s <= 12 ? (s * 1000 + 1200) : 0;
    });
    if (waitMs > 0) {
      log(`  ⏳ 免费基础包还有约 ${Math.round(waitMs / 1000)} 秒重置，等刷新后领…`);
      await page.waitForTimeout(waitMs);
      await dismissModals(page);
      for (let i = 0; i < 3; i++) {
        const hit = await clickOne();
        if (!hit) break;
        done.push(hit);
        await page.waitForTimeout(900);
        await dismissModals(page);
      }
    }
  }
  return done;
}

/* ───────────────────────── 开包（主页） ───────────────────────── */

// 主页的开包区域是否可见
const onPackView = (page) => page.evaluate(() => {
  const vis = (el) => !!(el && el.getClientRects().length && !el.closest('[hidden]'));
  return ['#pouch', '#packWrap', '#baseBatchButton', '#openAllButton', '#resultView'].some((s) => vis(document.querySelector(s)));
});

async function gotoHome(page) {
  if (await onPackView(page)) return;
  await page.evaluate(() => document.querySelector('#homeButton')?.click());
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(300);
    if (await onPackView(page)) break;
  }
  await page.waitForTimeout(500);
}

// 读游戏内「传奇心愿 → 每日传奇」的今日开卡数（服务端权威值）：
// 主页 #legendWishButton → dialog#legendWishSheet → .dl-strip .dl-count 文本「每日传奇 · 1289/1888 张」
async function readDailyLegend(page) {
  try {
    await gotoHome(page);
    let ok = await page.waitForFunction(() => !!document.querySelector('#legendWishButton'), null, { timeout: 6000 }).then(() => true).catch(() => false);
    if (!ok) return null;
    await page.evaluate(() => { const b = document.querySelector('#legendWishButton'); if (b) b.click(); });
    ok = await page.waitForFunction(() => { const s = document.querySelector('#legendWishSheet'); return !!(s && s.open && s.querySelector('.dl-count')); }, null, { timeout: 6000 }).then(() => true).catch(() => false);
    if (!ok) {
      await page.evaluate(() => { const s = document.querySelector('#legendWishSheet'); if (s && s.open) s.close(); }).catch(() => {});
      return null;
    }
    await page.waitForTimeout(300);
    const raw = await page.evaluate(() => {
      const s = document.querySelector('#legendWishSheet');
      return s ? (s.querySelector('.dl-strip .dl-count')?.innerText || s.querySelector('.dl-count')?.innerText || '') : '';
    });
    const m = /(\d[\d,]*)\s*\/\s*(\d[\d,]*)\s*张/.exec(raw || '');
    // 关掉弹窗（点关闭按钮，兜底 dialog.close）
    await page.evaluate(() => {
      const s = document.querySelector('#legendWishSheet');
      if (s && s.open) { const c = s.querySelector('.cw-close'); if (c) c.click(); if (s.open) s.close(); }
    }).catch(() => {});
    await page.waitForTimeout(350);
    if (!m) return null;
    return { count: Number(m[1].replace(/,/g, '')), goal: Number(m[2].replace(/,/g, '')) };
  } catch (e) {
    try { await page.evaluate(() => { const s = document.querySelector('#legendWishSheet'); if (s && s.open) s.close(); }); } catch (_) { /* ignore */ }
    return null;
  }
}

const packSnap = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const vis = (el) => !!(el && el.getClientRects().length && !el.closest('[hidden]'));
  const m = (q('#sharedDock')?.innerText || '').match(/待开\s*(\d+)/);
  const btn = (s) => {
    const b = q(s);
    return b ? { text: (b.innerText || '').replace(/\s+/g, ' ').trim(), ok: vis(b) && !b.disabled } : null;
  };
  const trayAll = Array.from(document.querySelectorAll('#tray .tray-pack')).map((el, i) => {
    const aria = el.getAttribute('aria-label') || '';
    const mm = /^(.+?)\s*·\s*(\d+)\s*张/.exec(aria);
    const tm = /×\s*(\d+)/.exec(el.innerText || '');
    return {
      i,
      aria,
      name: mm ? mm[1].trim() : '',
      cards: mm ? Number(mm[2]) : 0,
      n: tm ? Number(tm[1]) : 0,
      sel: el.getAttribute('aria-selected') === 'true' || /selected|active/.test(String(el.className || '')),
    };
  }).filter((x) => x.n > 0);
  return {
    pending: m ? Number(m[1]) : null,
    rv: vis(q('#resultView')),
    progress: (q('#resultProgress')?.innerText || '').trim(),
    againVis: vis(q('#againButton')) && !q('#againButton').disabled,
    againText: (q('#againButton')?.innerText || '').replace(/\s+/g, ' ').trim(),
    finishVis: vis(q('#pullFinish')), // 开包总结层「关闭」
    skipOn: q('#skipAnimations')?.getAttribute('aria-checked') === 'true',
    batch: btn('#baseBatchButton'), // 五连抽 / N连抽
    all: btn('#openAllButton'),     // 一键开包（每日限次，用过后显示「今日已用」）
    tray: trayAll,
  };
});

/* ───────────────────────── 主页计数器 / 手动开包检测 ───────────────────────── */

const readHomeCounters = (page) => page.evaluate(() => {
  const txt = (s) => (document.querySelector(s)?.innerText || '');
  const om = /已开启\s*([\d,]+)/.exec(txt('#openedCount') + ' ' + txt('#sharedDock'));
  const pm = /待开\s*(\d+)/.exec(txt('#sharedDock') + ' ' + txt('#homeCount'));
  const tray = Array.from(document.querySelectorAll('#tray .tray-pack')).map((el) => {
    const aria = el.getAttribute('aria-label') || '';
    const mm = /^(.+?)\s*·\s*(\d+)\s*张/.exec(aria);
    const tm = /×\s*(\d+)/.exec(el.innerText || '');
    return mm ? { name: mm[1].trim(), cards: Number(mm[2]), n: tm ? Number(tm[1]) : 0, pack: el.getAttribute('data-pack') || '' } : null;
  }).filter(Boolean);
  return { total: om ? Number(om[1].replace(/,/g, '')) : null, pending: pm ? Number(pm[1]) : null, tray };
});

// 两次上线之间（脚本没动手的窗口）开包数变化 → 判定为手动开包；卡数按托盘里各类型张数差额估算
async function noteOpenedCounters(page, daily) {
  let snap = null;
  try { snap = await readHomeCounters(page); } catch (e) { return null; }
  if (!snap || snap.total == null) return snap;
  if (daily.openedTotal != null) {
    const delta = snap.total - daily.openedTotal;
    if (delta > 0) {
      daily.manualPacks = (daily.manualPacks || 0) + delta;
      let est = 0;
      if (Array.isArray(daily.tray)) {
        for (const p of daily.tray) {
          const cur = snap.tray.find((x) => x.name === p.name || (p.pack && x.pack === p.pack));
          const curN = cur ? cur.n : 0;
          const drop = (p.n || 0) - curN;
          if (drop > 0) est += drop * (p.cards || 0);
        }
      }
      daily.manualCards = (daily.manualCards || 0) + est;
      daily.lastManualAt = Date.now();
      log(`👀 检测到手动开包 ${delta} 包（${est > 0 ? '约 ' + est + ' 张' : '张数未知'}）`);
      saveDaily(daily);
    }
  }
  daily.openedTotal = snap.total;
  return snap;
}

async function refreshDailyBaseline(page, daily) {
  try {
    const snap = await readHomeCounters(page);
    if (snap && snap.total != null) daily.openedTotal = snap.total;
    if (snap && Array.isArray(snap.tray)) daily.tray = snap.tray;
    saveDaily(daily);
  } catch (e) { /* ignore */ }
}

// 结果页：不停点「下一张 / 下一包」推进，直到「查看结果」→ 总结层「关闭」
async function driveResult(page, deadline) {
  while (Date.now() < deadline) {
    const s = await packSnap(page);
    if (s.finishVis) {
      await page.evaluate(() => document.querySelector('#pullFinish')?.click());
      await page.waitForTimeout(900);
      const s2 = await packSnap(page);
      if (!s2.rv && !s2.finishVis) return;
      continue;
    }
    if (s.rv) {
      if (s.againVis) {
        if (s.againText === '查看结果') {
          await page.evaluate(() => document.querySelector('#againButton')?.click());
          await page.waitForTimeout(1000);
          continue;
        }
        if (s.againText) {
          await page.evaluate(() => {
            const b = document.querySelector('#againButton');
            if (b && b.getClientRects().length && !b.disabled) b.click();
          });
        }
      }
      await page.waitForTimeout(170);
      continue;
    }
    return; // 结果页已退出
  }
}

async function openPacks(page, budgetMs, opts) {
  opts = opts || {};
  const maxCards = opts.maxCards != null ? opts.maxCards : Infinity;
  const onBatch = typeof opts.onBatch === 'function' ? opts.onBatch : null;
  const deadline = Date.now() + Math.max(5000, budgetMs);
  await gotoHome(page);
  // 打开「跳过动画」
  await page.evaluate(() => {
    const s = document.querySelector('#skipAnimations');
    if (s && s.getAttribute('aria-checked') !== 'true') s.click();
  });
  await page.waitForTimeout(300);

  let batches = 0, opened = 0, cards = 0, reason = '', hitLimit = false;

  // 把结果页/总结层处理干净，回到主页可继续开包的状态
  const settle = async () => {
    for (let i = 0; i < 6; i++) {
      const x = await packSnap(page).catch(() => null);
      if (!x) return;
      if (x.rv) { await driveResult(page, Math.max(Date.now() + 5000, deadline)); await page.waitForTimeout(200); continue; }
      if (x.finishVis) { await page.evaluate(() => document.querySelector('#pullFinish')?.click()); await page.waitForTimeout(500); continue; }
      return;
    }
  };

  const first = await packSnap(page);
  if (first.pending == null) return { opened, cards, batches, reason: '读不到待开数量', hitLimit };
  if (first.pending <= 0) return { opened, cards, batches, pending: 0, hitLimit };

  while (Date.now() < deadline) {
    await settle();
    const s = await packSnap(page);
    if (s.pending != null && s.pending <= 0) break;
    const remain = maxCards - cards;
    if (remain <= 0) { hitLimit = true; reason = '已达今日开卡上限'; break; }

    const cands = s.tray.filter((x) => x.n > 0 && x.cards > 0)
      .sort((a, b) => (Number(b.sel) - Number(a.sel)) || (a.cards - b.cards) || (a.n - b.n));
    if (!cands.length) { reason = '托盘里没有读到可开的包'; break; }

    let progressed = false;

    // 方式一：选中的托盘包 → 五连抽（每批 5 包，张数确定，好控制额度）
    for (const tk of cands) {
      if (Date.now() >= deadline) break;
      if (5 * tk.cards > remain) continue;
      await page.evaluate((i) => {
        const el = document.querySelectorAll('#tray .tray-pack')[i];
        if (el) { el.scrollIntoView({ block: 'nearest', inline: 'center' }); el.click(); }
      }, tk.i);
      await page.waitForTimeout(650);
      const s2 = await packSnap(page);
      if (s2.rv || s2.finishVis) { await settle(); progressed = true; break; }
      if (!(s2.batch && s2.batch.ok)) continue; // 这个包连抽按钮不可用，换下一种
      const before = s2.pending;
      await page.evaluate(() => document.querySelector('#baseBatchButton')?.click());
      let appeared = false;
      for (let i = 0; i < 40 && Date.now() < deadline; i++) {
        await page.waitForTimeout(180);
        const x = await packSnap(page);
        if (x.rv || x.finishVis || (before != null && x.pending != null && x.pending < before)) { appeared = true; break; }
      }
      await settle();
      const fin = await packSnap(page);
      const delta = (before != null && fin.pending != null && fin.pending < before) ? before - fin.pending : 0;
      if (delta > 0 || appeared) {
        batches++;
        const packs = delta > 0 ? delta : 5;
        opened += packs;
        const addedCards = packs * tk.cards;
        cards += addedCards;
        if (onBatch) { try { onBatch({ packs, cards: addedCards, name: tk.name, cardsPer: tk.cards, pending: fin.pending }); } catch (e) { /* ignore */ } }
        progressed = true;
        break;
      }
    }

    // 方式二：一键开包（只有托盘数量能覆盖全部待开包、且总张数在额度内才用，避免张数算不准/超上限）
    if (!progressed) {
      const trayPacks = s.tray.reduce((a, x) => a + x.n, 0);
      const trayCards = s.tray.reduce((a, x) => a + x.n * x.cards, 0);
      if (s.all && s.all.ok && s.pending != null && trayPacks >= s.pending && trayCards > 0 && trayCards <= remain) {
        const before = s.pending;
        await page.evaluate(() => document.querySelector('#openAllButton')?.click());
        let appeared = false;
        for (let i = 0; i < 80 && Date.now() < deadline; i++) {
          await page.waitForTimeout(250);
          const x = await packSnap(page);
          if (x.rv || x.finishVis || (x.pending != null && x.pending < before)) { appeared = true; break; }
        }
        await settle();
        const fin = await packSnap(page);
        const delta = (fin.pending != null && fin.pending < before) ? before - fin.pending : 0;
        if (delta > 0 || appeared) {
          batches++;
          const packs = delta > 0 ? delta : before;
          opened += packs;
          cards += trayCards;
          if (onBatch) { try { onBatch({ packs, cards: trayCards, name: '一键开包', cardsPer: 0, pending: fin.pending }); } catch (e) { /* ignore */ } }
          progressed = true;
        }
      }
    }

    if (!progressed) {
      const fitsAny = cands.some((tk) => 5 * tk.cards <= remain);
      if (!fitsAny) { hitLimit = true; reason = '剩余开卡额度不够一次五连抽'; }
      else reason = '连抽按钮不可用（托盘包可能选不中）';
      break;
    }
  }

  const fin = await packSnap(page);
  return { opened, cards, batches, pending: fin.pending, reason, hitLimit };
}

/* ───────────────────────── 一轮完整流程 ───────────────────────── */

async function runCycle(rt, daily) {
  log('════════════ 本轮开始 ════════════');
  const { ctx, page } = await openGame();
  ACTIVE_CTX = ctx;
  try {
    await ensureLoggedIn(page);

    // 0) 先看主页计数器：两次上线之间（脚本没动手时）开的包判为手动开包，记进今日开卡统计
    await noteOpenedCounters(page, daily);

    // 0.5) 游戏内「传奇心愿 → 每日传奇」：读今日开卡 x/1888 张（服务端权威值），覆盖本地估算
    const gd = await readDailyLegend(page);
    if (gd) applyGameDaily(daily, gd, true);
    else log('🃏 没读到游戏内今日开卡数（传奇心愿弹窗未出现），沿用本地统计/上次读数');

    await openMarket(page);

    let st = await readState(page);
    if (!st.offers.length) throw new Error('货架没有渲染出商品（页面异常）');
    log(`货架剩余 ${fmtSec(st.timerSec)}｜代币 ${st.wallet}｜待领取 ${st.pendingCoins ?? '?'}｜待开 ${st.pending} 包`);
    log(`本轮货架 → ${shelfSummary(st.offers)}`);

    // 如果马上要重置（<minShelfWaitSec 秒），就等刷新后再操作，免得买到本轮尾巴、下一轮落空
    const minWait = rt.minShelfWaitSec;
    if (rt.alignToShelfReset && st.timerSec != null && st.timerSec <= minWait) {
      log(`距货架重置只剩 ${st.timerSec} 秒，等刷新后操作…`);
      await sleep((st.timerSec + 4) * 1000);
      await page.waitForFunction(() => document.querySelectorAll('#marketGrid .offer').length > 0, null, { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1000);
      await dismissModals(page);
      st = await readState(page);
      log(`新货架已刷新｜剩余 ${fmtSec(st.timerSec)}｜代币 ${st.wallet}`);
      log(`新货架 → ${shelfSummary(st.offers)}`);
    }

    // 1) 领金币
    const beforeClaim = st.wallet;
    const claim = await claimCoins(page);
    st = await readState(page);
    log(claim.claimed ? `💰 领取代币 +${st.wallet - beforeClaim} → 余额 ${st.wallet}` : `💰 暂无可领取代币（余额 ${st.wallet}）`);

    // 2) 免费包（基础包 ×5 每 5 分钟重置一次，每轮都领；「一键领取」有就领）
    if (rt.claimFreePacks) {
      const free = await claimFreePacks(page);
      if (free.length) log(`🎁 免费领取：${free.join('、')}`);
      else log('🎁 免费包：暂无可领（已领过 / 等级还没到）');
      st = await readState(page);
    }

    const walletAfterClaim = st.wallet;

    // 3) 买包：货架每个周期（15 分钟）只买一次；买哪些包由看板「买包清单」决定
    const roundId = shelfRoundId(st);
    const bought = [];
    if (rt.buyList && rt.buyList.length === 0) {
      log('🛒 买包清单为空 → 本轮不买包（可在看板勾选想买的包）');
    } else if (daily.lastBoughtRound === roundId) {
      log(`🛒 本期货架已买过（剩余 ${fmtSec(st.timerSec)}）→ 这轮只领币 / 领免费包`);
    } else {
      const targets = pickTargets(st.offers, rt);
      if (!targets.length) {
        log(`🛒 本轮货架没有勾选的可买包（清单 ${rt.buyList ? rt.buyList.length + ' 种' : '默认 金/紫/英雄'}）`);
        daily.lastBoughtRound = roundId;
        saveDaily(daily);
      } else {
        let onlyCoinsBlocked = true; // 全是“代币不足”时，下一轮再来试同一货架
        for (const t of targets) {
          if (t.disabled) continue;
          log(`🛒 准备买【${TIER_NAME[tierOf(t)] || tierOf(t) || '?'}】${t.name}（${t.size}，单价 ${t.price}，当前余额 ${(await readState(page)).wallet}）`);
          try {
            const r = await buyOffer(page, t, rt);
            if (r.ok) bought.push(`${t.name}×${r.qty}`);
            else log(`  ↷ 跳过【${t.name}】：${r.reason}`);
          } catch (e) {
            log(`  ✘ 买【${t.name}】出错：${e.message}`);
          }
        }
        // 只要买成过，本期货架就算处理完（不再重复买）；一个都没买成且只是代币不够 → 留给下一轮再试
        const nowWallet = (await readState(page)).wallet;
        const allFailedByCoins = !bought.length && targets.length > 0 && targets.every((t) => t.disabled || nowWallet < t.price);
        if (allFailedByCoins) {
          log('🛒 代币暂时不够，下一轮（约 5 分钟后）再试本期货架');
        } else {
          daily.lastBoughtRound = roundId;
          saveDaily(daily);
        }
      }
    }

    // 4) 汇总
    st = await readState(page);
    const timerReadAt = Date.now();
    const spent = walletAfterClaim - st.wallet;
    log(`📋 本轮结果：领 +${walletAfterClaim - beforeClaim}｜买 ${bought.length ? bought.join('、') : '无'}｜花费 ${spent > 0 ? spent : 0}｜余额 ${st.wallet}｜待开 ${st.pending} 包`);
    log(`🔎 买后货架 → ${shelfSummary(st.offers)}`);

    // 5) 自动开卡（看板可开关；默认关，留给用户自己开；开启后只在每日上限内开，按包的实际张数记账）
    if (rt.autoOpen) {
      daily = loadDaily();
      const usedFromGame = daily.gameCards != null;
      const used = usedFromGame ? daily.gameCards : ((daily.botCards || 0) + (daily.manualCards || 0));
      // 上限取看板设置和游戏内目标里较小的那个
      const cap = Math.min(rt.dailyCardLimit, daily.gameGoal || rt.dailyCardLimit);
      let remaining = cap - used;
      if (remaining <= 0) {
        log(`📦 今日开卡已达上限：${used}/${cap} 张 → 不自动开卡`);
      } else {
        let budgetMs = rt.openPacksMaxSeconds * 1000;
        if (rt.alignToShelfReset && st.timerSec != null) {
          const untilResetMs = (st.timerSec - (Date.now() - timerReadAt) / 1000 - 25) * 1000; // 留 25 秒余量
          budgetMs = Math.min(budgetMs, Math.max(0, untilResetMs));
        }
        if (budgetMs >= 10000) {
          const openStart = Date.now();
          try {
            const r = await openPacks(page, budgetMs, {
              maxCards: remaining,
              onBatch: (b) => {
                daily.botPacks = (daily.botPacks || 0) + b.packs;
                daily.botCards = (daily.botCards || 0) + b.cards;
                saveDaily(daily);
              },
            });
            const sec = Math.round((Date.now() - openStart) / 1000);
            const usedNow = Math.max(daily.gameCards != null ? daily.gameCards : 0, (daily.botCards || 0) + (daily.manualCards || 0));
            if (r.batches > 0) {
              log(`📦 开卡：${r.opened} 包 / ${r.cards} 张｜今日 ${usedNow}/${cap} 张｜剩余待开 ${r.pending ?? '?'} 包｜耗时 ${sec} 秒${r.reason ? '｜' + r.reason : ''}`);
            } else if (r.pending === 0) {
              log('📦 无待开的包');
            } else {
              log(`📦 本轮没开成卡（${r.reason || '无可开内容'}，剩 ${r.pending ?? '?'} 包）`);
            }
            // 开完再读一次游戏内今日开卡数，校准（含本脚本刚开的）
            if (r.batches > 0) {
              const gd2 = await readDailyLegend(page);
              if (gd2) {
                applyGameDaily(daily, gd2, false);
                log(`🃏 游戏内今日开卡：${gd2.count}/${gd2.goal ?? cap} 张（开卡后校准）`);
              }
            }
          } catch (e) {
            log(`📦 自动开卡出错：${e.message}`);
          }
        } else {
          log('📦 离货架重置太近，本轮跳过自动开卡');
        }
      }
    }

    // 记录本轮的托盘/已开启包数基线，供下一轮判断手动开包
    await refreshDailyBaseline(page, daily);

    // 6) 下一次运行时间：5 分钟节拍，对齐货架重置（重置后第 4 秒起，每 5 分钟一轮）
    const waitMs = nextTickWaitMs(st.timerSec, Date.now() - timerReadAt, rt);
    log(`⏭ 下次上线：${fmtTime(Date.now() + waitMs)}（约 ${Math.max(1, Math.round(waitMs / 60000))} 分钟后）`);
    return waitMs;
  } finally {
    ACTIVE_CTX = null;
    await ctx.close().catch(() => {});
  }
}

// 货架周期标识（同一轮货架只买一次）
function shelfRoundId(st) {
  if (st.timerSec == null) return 'r' + Math.floor(Date.now() / 60000);
  return 'r' + Math.round((Date.now() + st.timerSec * 1000) / 60000);
}

// 下一次运行等待：对齐「货架重置后第 4 秒」，之后每 tick 秒一轮
function nextTickWaitMs(timerSec, elapsedMs, rt) {
  const tick = Math.max(60, Number(rt.tickSeconds) || 300);
  const shelf = rt.shelfPeriodMinutes * 60;
  if (timerSec == null) return tick * 1000;
  const remain = timerSec - elapsedMs / 1000; // 距下次货架重置还有多少秒
  if (remain < -120) return tick * 1000;
  const tCur = shelf - Math.max(0, Math.min(shelf, remain)); // 距上次货架重置过了多少秒
  let w = ((4 - tCur) % tick + tick) % tick;
  if (w < 15) w += tick; // 太赶就跳过这一拍，避免上一轮刚结束又立刻开会话
  return Math.round(w * 1000);
}

/* ───────────────────────── 停止信号：外部写 stop.flag 即可优雅退出 ───────────────────────── */
setInterval(async () => {
  if (STOPPING || !fs.existsSync(STOP_FILE)) return;
  STOPPING = true;
  try { fs.unlinkSync(STOP_FILE); } catch (e) { /* ignore */ }
  log('⏹ 收到停止信号，关闭浏览器并退出');
  try { if (ACTIVE_CTX) await ACTIVE_CTX.close(); } catch (e) { /* ignore */ }
  releaseLock();
  process.exit(0);
}, 800);

/* ───────────────────────── 入口 ───────────────────────── */

(async () => {
  const once = process.argv.includes('--once');
  if (EDGE && !fs.existsSync(EDGE)) {
    console.error(`找不到浏览器：${EDGE}\n请在 config.json 的 edgePath 里改成你电脑上 Edge/Chrome 的路径。`);
    process.exit(1);
  }
  if (once) {
    const pid = lockOwner();
    if (pid) {
      console.error(`自动挂机正在后台运行（PID ${pid}），不需要手动补跑；如要手动跑请先关掉 start.bat 窗口。`);
      process.exit(0);
    }
    let code = 0;
    try {
      const rt = loadRuntime();
      await runCycle(rt, loadDaily());
    } catch (e) {
      log(`❌ 执行失败：${e && e.message ? e.message : e}`);
      code = 1;
    }
    process.exit(code);
  }
  acquireLock();
  const die = (label) => (e) => {
    log(`❌ ${label}：${e && e.stack ? e.stack : e}`);
    beat('crash');
    releaseLock();
    process.exit(1); // 退出后由看板服务看门狗自动拉起
  };
  process.on('unhandledRejection', die('未处理的 Promise 异常'));
  process.on('uncaughtException', die('未捕获异常'));
  try {
    const first = loadRuntime();
    log(`🤖 自动领币 + 领免费包 + 购包 已启动：每 ${Math.round(first.tickSeconds / 60)} 分钟一轮（货架 ${first.shelfPeriodMinutes} 分钟重置后买一次）；`
      + `买包清单：${first.buyList ? first.buyList.length + ' 种' : '默认 金/紫/英雄'}；自动开卡：${first.autoOpen ? '开（每日上限 ' + first.dailyCardLimit + ' 张）' : '关'}`);
    while (true) {
      let waitMs = 5 * 60 * 1000;
      let rt = loadRuntime(); // 每轮重读配置/看板设置，改完下一轮生效
      try {
        beat('cycle-start');
        waitMs = await runCycle(rt, loadDaily());
        beat('cycle-end');
      } catch (e) {
        if (STOPPING) { releaseLock(); process.exit(0); }
        log(`❌ 本轮失败：${e && e.message ? e.message : e}`);
        waitMs = RETRY_MS;
        log(`⏭ ${Math.round(waitMs / 1000)} 秒后重试`);
      }
      await sleep(waitMs);
    }
  } catch (e) {
    log(`❌ 执行失败：${e && e.message ? e.message : e}`);
    releaseLock();
    process.exit(1);
  }
})();
