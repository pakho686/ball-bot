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
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

const IS_WIN = process.platform === 'win32';
const CONFIG_EDGE = config.edgePath || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
// 浏览器路径：云端（Linux/容器）用环境变量 BOT_BROWSER 或 Playwright 自带 Chromium
const EDGE = process.env.BOT_BROWSER
  || (fs.existsSync(CONFIG_EDGE) ? CONFIG_EDGE : (IS_WIN ? CONFIG_EDGE : ''));
// 云端可用环境变量覆盖账号密码（避免把密码写进仓库）
if (process.env.BOT_USER) {
  config.credentials = { username: process.env.BOT_USER, password: process.env.BOT_PASS || '' };
}
const PROFILE = path.isAbsolute(config.profileDir || 'profile')
  ? config.profileDir
  : path.join(ROOT, config.profileDir || 'profile');
const LOG_DIR = path.join(ROOT, 'logs');
const LOCK_FILE = path.join(ROOT, 'bot.lock');
const STOP_FILE = path.join(ROOT, 'stop.flag');
let ACTIVE_CTX = null;
let STOPPING = false;

const INTERVAL_MS = (Number(config.intervalMinutes) || 15) * 60 * 1000;
const RETRY_MS = (Number(config.retryDelaySec) || 300) * 1000;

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

const TIER_NAME = { gold: '金', purple: '紫', hero: '绿·英雄' };
function tierOf(o) {
  if (/\bhero-offer\b/.test(o.cls)) return 'hero';
  if (/\bshelf-purple\b/.test(o.cls)) return 'purple';
  if (/\bshelf-gold\b/.test(o.cls)) return 'gold';
  return null;
}

function pickTargets(offers) {
  const order = Array.isArray(config.buyOrder) && config.buyOrder.length ? config.buyOrder : ['gold', 'purple', 'hero'];
  const rank = (t) => { const i = order.indexOf(t); return i < 0 ? 99 : i; };
  return offers
    .filter((o) => !o.disabled && !/taken/.test(o.cls) && tierOf(o))
    .sort((a, b) => {
      const d = rank(tierOf(a)) - rank(tierOf(b));
      if (d) return d;
      return config.withinTier === 'priceAsc' ? a.price - b.price : b.price - a.price;
    });
}

function shelfSummary(offers) {
  const byTier = { gold: [], purple: [], hero: [] };
  for (const o of offers) { const t = tierOf(o); if (t) byTier[t].push(o); }
  const fmt = (arr) => arr.length
    ? arr.map((o) => `${o.disabled || /taken/.test(o.cls) ? `[已买完]${o.name}` : `${o.name}(${o.size} ${o.price}币)`}`).join('、')
    : '无';
  return `金：${fmt(byTier.gold)}｜紫：${fmt(byTier.purple)}｜绿·英雄：${fmt(byTier.hero)}`;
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

async function buyOffer(page, target) {
  let totalQty = 0;
  let totalCost = 0;
  const maxAttempts = Math.min(6, Math.max(1, Number(target.limit) || 1));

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
    if (!hasMax || !(qty > 0)) {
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

    const info = await dialogInfo(page);
    const cost = info.total != null ? info.total : qty * o.price;

    await page.evaluate(() => document.querySelector('#buySubmit')?.click());
    await page.waitForFunction(() => {
      const b = document.querySelector('#buySubmit');
      return !b || !b.getClientRects().length;
    }, null, { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(500);
    await dismissModals(page);

    totalQty += qty;
    totalCost += cost;
    log(`  ✔ 买入【${o.name}】×${qty}，花费 ${cost} 币`);

    if (!hasMax) break;
  }

  if (!totalQty) return { ok: false, reason: '未买到（可能已售罄或按钮不可用）' };
  return { ok: true, qty: totalQty, cost: totalCost };
}

// 顺手领免费包：市场页里可点的「一键领取」（满级免费世界巨星包）和「免费领取」（基础包×5 等）
// 只点未禁用、文案完全匹配的按钮；已领取/未达等级（按钮 disabled）自然不会动
async function claimFreePacks(page) {
  const done = [];
  for (let i = 0; i < 5; i++) {
    const hit = await page.evaluate(() => {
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
    if (!hit) break;
    done.push(hit);
    await page.waitForTimeout(900);
    await dismissModals(page);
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

const packSnap = (page) => page.evaluate(() => {
  const q = (s) => document.querySelector(s);
  const vis = (el) => !!(el && el.getClientRects().length && !el.closest('[hidden]'));
  const m = (q('#sharedDock')?.innerText || '').match(/待开\s*(\d+)/);
  const btn = (s) => {
    const b = q(s);
    return b ? { text: (b.innerText || '').replace(/\s+/g, ' ').trim(), ok: vis(b) && !b.disabled } : null;
  };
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
    tray: Array.from(document.querySelectorAll('#tray .tray-pack')).map((el, i) => ({
      i,
      aria: el.getAttribute('aria-label') || '',
      n: Number((el.innerText || '').replace(/[^\d]/g, '')) || 0,
    })).filter((x) => x.n > 0),
  };
});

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

async function openPacks(page, budgetMs) {
  const deadline = Date.now() + Math.max(5000, budgetMs);
  await gotoHome(page);
  // 打开「跳过动画」
  await page.evaluate(() => {
    const s = document.querySelector('#skipAnimations');
    if (s && s.getAttribute('aria-checked') !== 'true') s.click();
  });
  await page.waitForTimeout(300);

  let batches = 0;
  let opened = 0;
  let reason = '';
  const first = await packSnap(page);
  if (first.pending == null) return { opened, batches, reason: '读不到待开数量' };
  if (first.pending <= 0) return { opened, batches, pending: 0 };

  while (Date.now() < deadline) {
    const s = await packSnap(page);
    if (s.pending != null && s.pending <= 0) break;
    if (s.rv) { await driveResult(page, deadline); await page.waitForTimeout(300); continue; }
    if (s.finishVis) {
      await page.evaluate(() => document.querySelector('#pullFinish')?.click());
      await page.waitForTimeout(700);
      continue;
    }

    // 一次开包尝试（没响应时重试，点击可能落在界面切换动画里被吞掉）
    let acted = false;
    let stop = false;
    for (let attempt = 0; attempt < 3 && !acted && !stop; attempt++) {
      if (Date.now() >= deadline) break;
      const cur = await packSnap(page);
      if (cur.rv) { await driveResult(page, deadline); acted = true; break; }
      if (cur.finishVis) { await page.evaluate(() => document.querySelector('#pullFinish')?.click()); await page.waitForTimeout(700); continue; }

      const before = cur.pending;
      let label = '';
      if (cur.all && cur.all.ok) {
        label = '一键开包';
        await page.evaluate(() => document.querySelector('#openAllButton').click());
      } else if (cur.batch && cur.batch.ok) {
        label = cur.batch.text || '连抽';
        await page.evaluate(() => document.querySelector('#baseBatchButton').click());
      } else if (cur.tray.length) {
        // 兜底：选中托盘里有存货的包再点连抽
        const tk = cur.tray[0];
        await page.evaluate((i) => document.querySelectorAll('#tray .tray-pack')[i]?.click(), tk.i);
        await page.waitForTimeout(700);
        const s2 = await packSnap(page);
        if (s2.rv) { await driveResult(page, deadline); acted = true; break; }
        if (s2.batch && s2.batch.ok) {
          label = s2.batch.text || '连抽';
          await page.evaluate(() => document.querySelector('#baseBatchButton').click());
        }
      }
      if (!label) {
        if (attempt === 0) reason = cur.tray.length ? '托盘包选中后连抽按钮不可用' : '没有可用的开包按钮';
        stop = true;
        break;
      }

      // 等结果页/总结层出现，或待开数量变化
      let appeared = false;
      for (let i = 0; i < 35 && Date.now() < deadline; i++) {
        await page.waitForTimeout(200);
        const x = await packSnap(page);
        if (x.rv || x.finishVis || (before != null && x.pending != null && x.pending < before)) { appeared = true; break; }
      }
      const after = (await packSnap(page)).pending;
      if (appeared || (before != null && after != null && after < before)) {
        batches++;
        if (appeared) await driveResult(page, deadline);
        const fin = (await packSnap(page)).pending;
        if (before != null && fin != null && fin < before) opened += before - fin;
        acted = true;
        await page.waitForTimeout(250);
      } else {
        // 点了没响应：按退避重试（常见于总结层刚关闭、界面还在切换）
        await page.waitForTimeout(800 + attempt * 600);
      }
    }
    if (stop) break;
    if (!acted) {
      if (!reason) reason = '连续点击没有响应（可能界面在切换或有弹窗遮挡）';
      break;
    }
  }

  const fin = await packSnap(page);
  return { opened, batches, pending: fin.pending, reason };
}

/* ───────────────────────── 一轮完整流程 ───────────────────────── */

async function runCycle() {
  log('════════════ 本轮开始 ════════════');
  const { ctx, page } = await openGame();
  ACTIVE_CTX = ctx;
  try {
    await ensureLoggedIn(page);
    await openMarket(page);

    let st = await readState(page);
    if (!st.offers.length) throw new Error('货架没有渲染出商品（页面异常）');
    log(`货架剩余 ${fmtSec(st.timerSec)}｜代币 ${st.wallet}｜待领取 ${st.pendingCoins ?? '?'}｜待开 ${st.pending} 包`);
    log(`本轮货架 → ${shelfSummary(st.offers)}`);

    // 如果马上要重置（<45 秒），就等刷新后再买，免得买到本轮尾巴、下一轮落空
    const minWait = Number(config.minShelfWaitSec ?? 45);
    if (config.alignToShelfReset !== false && st.timerSec != null && st.timerSec <= minWait) {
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

    // 2) 可选：顺带领免费包（一键领取 / 免费领取）
    if (config.claimFreePacks) {
      const free = await claimFreePacks(page);
      if (free.length) log(`🎁 免费领取：${free.join('、')}`);
      else log('🎁 免费包：暂无可领（今天已领过 / 等级还没到）');
      st = await readState(page);
    }

    const walletAfterClaim = st.wallet;

    // 3) 买 金 → 紫 → 绿·英雄
    const targets = pickTargets(st.offers);
    if (!targets.length) log('🛒 本轮货架没有金色 / 紫色 / 绿色英雄包，不买');
    const bought = [];
    for (const t of targets) {
      if (t.disabled) continue;
      log(`🛒 准备买【${TIER_NAME[tierOf(t)]}】${t.name}（${t.size}，单价 ${t.price}，当前余额 ${(await readState(page)).wallet}）`);
      try {
        const r = await buyOffer(page, t);
        if (r.ok) bought.push(`${t.name}×${r.qty}`);
        else log(`  ↷ 跳过【${t.name}】：${r.reason}`);
      } catch (e) {
        log(`  ✘ 买【${t.name}】出错：${e.message}`);
      }
    }

    // 4) 汇总
    st = await readState(page);
    const timerReadAt = Date.now();
    const spent = walletAfterClaim - st.wallet;
    log(`📋 本轮结果：领 +${walletAfterClaim - beforeClaim}｜买 ${bought.length ? bought.join('、') : '无'}｜花费 ${spent > 0 ? spent : 0}｜余额 ${st.wallet}｜待开 ${st.pending} 包`);
    log(`🔎 买后货架 → ${shelfSummary(st.offers)}`);

    // 5) 开包（可选；放在买完之后，且给下一次抢货架留出余量）
    if (config.openPacks !== false) {
      let budgetMs = Number(config.openPacksMaxSeconds ?? 300) * 1000;
      if (config.alignToShelfReset !== false && st.timerSec != null) {
        const untilResetMs = (st.timerSec - (Date.now() - timerReadAt) / 1000 - 25) * 1000; // 留 25 秒余量
        budgetMs = Math.min(budgetMs, Math.max(0, untilResetMs));
      }
      if (budgetMs >= 10000) {
        const openStart = Date.now();
        try {
          const r = await openPacks(page, budgetMs);
          const sec = Math.round((Date.now() - openStart) / 1000);
          if (r.batches > 0) {
            log(`📦 开包：开了 ${r.opened} 包（${r.batches} 批，耗时 ${sec} 秒）｜剩余待开 ${r.pending ?? '?'} 包${r.reason ? '｜' + r.reason : ''}`);
          } else if (r.pending === 0) {
            log('📦 无待开的包');
          } else {
            log(`📦 本轮没开成包（${r.reason || '无可开内容'}，剩 ${r.pending ?? '?'} 包）`);
          }
        } catch (e) {
          log(`📦 开包出错：${e.message}`);
        }
      } else {
        log('📦 离货架重置太近，本轮跳过开包');
      }
    }

    // 6) 下一次运行时间：对齐下一次货架重置（+4 秒缓冲）
    let nextMs = INTERVAL_MS;
    const remainSec = st.timerSec != null ? st.timerSec - (Date.now() - timerReadAt) / 1000 : null;
    if (config.alignToShelfReset !== false && remainSec != null && remainSec > 0 && remainSec <= INTERVAL_MS / 1000 + 60) {
      nextMs = (remainSec + 4) * 1000;
    }
    log(`⏭ 下次上线：${fmtTime(Date.now() + nextMs)}（约 ${Math.round(nextMs / 60000)} 分钟后）`);
    return nextMs;
  } finally {
    ACTIVE_CTX = null;
    await ctx.close().catch(() => {});
  }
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
      await runCycle();
    } catch (e) {
      log(`❌ 执行失败：${e && e.message ? e.message : e}`);
      code = 1;
    }
    process.exit(code);
  }
  acquireLock();
  try {
    log(`🤖 自动领币 + 购包 已启动：每轮约 ${config.intervalMinutes} 分钟（${config.alignToShelfReset !== false ? '对齐货架重置' : '固定间隔'}）`);
    while (true) {
      let waitMs = INTERVAL_MS;
      try {
        waitMs = await runCycle();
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
