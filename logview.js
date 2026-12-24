/* 日志看板：把 logs/bot-*.log 渲染成一个本地网页（自动刷新，挂机时看状态用）
 * 用法：runtime\node.exe logview.js --open
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { exec, execFile, spawn } = require('child_process');

const DIR = __dirname;
const LOG_DIR = path.join(DIR, 'logs');
const PORT = 8765;
const LOCK_FILE = path.join(DIR, 'bot.lock');
const NODE_BIN = fs.existsSync(path.join(DIR, 'runtime', 'node.exe')) ? path.join(DIR, 'runtime', 'node.exe') : process.execPath;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function readLockPid() {
  try { return parseInt(String(fs.readFileSync(LOCK_FILE, 'utf8')).trim(), 10) || 0; } catch (e) { return 0; }
}
function botStatus() {
  const pid = readLockPid();
  const alive = pidAlive(pid);
  if (!alive) { try { if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE); } catch (e) { /* ignore */ } }
  return { running: alive, pid: alive ? pid : 0 };
}
const START_BAT = path.join(DIR, '启动挂机.bat');
const STOP_BAT = path.join(DIR, '停止挂机.bat');
function runBat(bat) {
  return new Promise((resolve) => {
    const cmd = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
    execFile(cmd, ['/c', bat], { cwd: DIR, windowsHide: true, timeout: 30000 }, (err, so, se) => {
      try { fs.appendFileSync(path.join(LOG_DIR, 'bat-run.log'), '[' + new Date().toLocaleTimeString('zh-CN', { hour12: false }) + '] ' + path.basename(bat) + ' err=' + (err ? err.code + ':' + String(err.message).slice(0, 80) : 'null') + ' out=' + String(so || '').replace(/\s+/g, ' ').trim().slice(0, 200) + ' serr=' + String(se || '').replace(/\s+/g, ' ').trim().slice(0, 200) + '\n'); } catch (e) { /* ignore */ }
      resolve();
    });
  });
}
async function startBot() {
  const cur = botStatus();
  if (cur.running) return { ok: true, already: true, pid: cur.pid, message: '挂机已在运行中（PID ' + cur.pid + '），无需重复启动' };
  try {
    try { if (fs.existsSync(path.join(DIR, 'stop.flag'))) fs.unlinkSync(path.join(DIR, 'stop.flag')); } catch (e) { /* ignore */ }
    // 与双击 启动挂机.bat 走同一条路径，保证行为一致
    if (fs.existsSync(START_BAT)) runBat(START_BAT);
    else {
      const p = spawn(NODE_BIN, [path.join(DIR, 'bot.js')], { cwd: DIR, detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    }
    for (let i = 0; i < 25; i++) {
      await sleep(400);
      const s = botStatus();
      if (s.running) return { ok: true, pid: s.pid, message: '已启动挂机（PID ' + s.pid + '）' };
    }
    return { ok: false, message: '启动命令已发出，但还没读到进程锁，请稍后刷新或查看 logs 里的日志' };
  } catch (e) {
    return { ok: false, message: '启动失败：' + (e && e.message ? e.message : e) };
  }
}
function runTaskkill(pid) {
  return new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    execFile(exe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
  });
}
async function killTree(pid) {
  for (let attempt = 0; attempt < 4; attempt++) {
    await runTaskkill(pid);
    for (let i = 0; i < 12 && pidAlive(pid); i++) await sleep(250);
    if (!pidAlive(pid)) return true;
    await sleep(600);
  }
  return !pidAlive(pid);
}
async function stopBot() {
  const pid = readLockPid();
  if (!pidAlive(pid)) {
    try { if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE); } catch (e) { /* ignore */ }
    return { ok: true, wasRunning: false, message: '当前没有运行中的挂机进程' };
  }
  // 优先优雅停止：写 stop.flag，bot 自己关浏览器、放锁、退出
  try { fs.writeFileSync(path.join(DIR, 'stop.flag'), String(Date.now())); } catch (e) { /* ignore */ }
  for (let i = 0; i < 24 && pidAlive(pid); i++) await sleep(250);
  if (pidAlive(pid)) {
    // 兜底：调用 停止挂机.bat + taskkill 重试
    if (fs.existsSync(STOP_BAT)) runBat(STOP_BAT);
    for (let i = 0; i < 12 && pidAlive(pid); i++) await sleep(250);
    if (pidAlive(pid)) await killTree(pid);
  }
  try { if (fs.existsSync(path.join(DIR, 'stop.flag'))) fs.unlinkSync(path.join(DIR, 'stop.flag')); } catch (e) { /* ignore */ }
  if (pidAlive(pid)) return { ok: false, pid, message: '停止失败：进程仍在运行（PID ' + pid + '），请稍后再试或双击 停止挂机.bat' };
  try { if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE); } catch (e) { /* ignore */ }
  return { ok: true, wasRunning: true, pid, message: '已停止挂机（PID ' + pid + '）' };
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
function toEpoch(ts) {
  const m = String(ts).match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}
function secOf(ts) { const e = toEpoch(ts); return e == null ? 0 : Math.floor(e / 1000); }

function loadRounds() {
  const files = fs.existsSync(LOG_DIR)
    ? fs.readdirSync(LOG_DIR).filter((f) => /^bot-\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort()
    : [];
  const rounds = [];
  let pending = [];
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(path.join(LOG_DIR, f), 'utf8'); } catch (e) { continue; }
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      const m = raw.match(/^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] (.*)$/);
      if (!m) continue;
      const ts = m[1], msg = m[2];
      if (msg.includes('自动领币 + 购包 已启动')) {
        cur = null;
        pending.push({ ts, msg });
        continue;
      }
      if (msg.includes('本轮开始')) {
        cur = { file: f, start: ts, end: ts, prefix: pending, lines: [], st: { buys: [] } };
        pending = [];
        rounds.push(cur);
        cur.lines.push({ ts, msg, delta: 0 });
        continue;
      }
      if (!cur) { pending.push({ ts, msg }); continue; }
      cur.lines.push({ ts, msg, delta: Math.max(0, secOf(ts) - secOf(cur.start)) });
      cur.end = ts;
    }
  }
  for (const r of rounds) parseStats(r);
  return rounds;
}

function parseStats(r) {
  const s = r.st;
  for (const ln of r.lines) {
    const msg = ln.msg;
    let m;
    if ((m = msg.match(/货架剩余 (\d{2}:\d{2})｜代币 (\d+)｜待领取 (\d+)｜待开 (\d+) 包/))) {
      s.shelfLeft = m[1]; s.wallet0 = +m[2]; s.claimable = +m[3]; s.pending0 = +m[4];
    }
    if ((m = msg.match(/领取代币 \+(\d+) → 余额 (\d+)/))) { s.claimed = +m[1]; s.wallet = +m[2]; }
    if (msg.includes('暂无可领取代币')) s.claimed = 0;
    if ((m = msg.match(/免费领取：(.+)$/))) s.free = m[1].trim();
    if (msg.includes('免费包：暂无可领')) s.free = '';
    if ((m = msg.match(/^\s*✔ 买入【(.+?)】×(\d+)，花费 (\d+) 币/))) s.buys.push({ name: m[1], qty: +m[2], cost: +m[3] });
    if ((m = msg.match(/本轮结果：领 \+(\d+)｜买 (.+?)｜花费 (\d+)｜余额 (\d+)｜待开 (\d+) 包/))) {
      s.sumClaimed = +m[1]; s.buyText = m[2]; s.spent = +m[3]; s.wallet = +m[4]; s.pending = +m[5]; s.done = true;
    }
    if ((m = msg.match(/开包：开了 (\d+) 包（(\d+) 批，耗时 (\d+) 秒）｜剩余待开 (\d+) 包(?:｜(.+))?/))) {
      s.opened = +m[1]; s.batches = +m[2]; s.openSec = +m[3]; s.pending = +m[4]; s.openNote = m[5] || '';
    }
    if ((m = msg.match(/❌ 本轮失败：(.+)$/))) { s.error = m[1].trim(); }
    if ((m = msg.match(/下次上线：(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/))) { s.nextAt = m[1]; }
    if ((m = msg.match(/(\d+) 秒后重试/))) { s.retrySec = +m[1]; }
    if (msg.includes('距货架重置只剩')) s.waitedReset = true;
    if ((m = msg.match(/新货架已刷新｜剩余 (\S+)｜代币 (\d+)/))) { s.refreshedAt = ln.ts; s.shelfLeft = m[1]; }
  }
  s.ok = !!s.done && !s.error;
}

function iconOf(msg) {
  if (/本轮开始/.test(msg)) return '▶';
  if (/^💰/.test(msg)) return '💰';
  if (/^🎁/.test(msg)) return '🎁';
  if (/^🛒/.test(msg)) return '🛒';
  if (/✔ 买入/.test(msg)) return '✔';
  if (/^📋/.test(msg)) return '📋';
  if (/^🔎/.test(msg)) return '🔎';
  if (/^📦/.test(msg)) return '📦';
  if (/^⏭/.test(msg)) return '⏭';
  if (/^❌/.test(msg)) return '❌';
  if (/等刷新/.test(msg)) return '⏳';
  if (/已刷新/.test(msg)) return '🔄';
  if (/货架/.test(msg)) return '🏪';
  return '·';
}
function clsOf(msg) {
  if (/^❌/.test(msg)) return 'err';
  if (/^📦/.test(msg)) return 'pack';
  if (/✔ 买入|^💰/.test(msg)) return 'good';
  if (/^🎁/.test(msg)) return 'gift';
  if (/^⏭|等刷新|已刷新/.test(msg)) return 'muted';
  return '';
}

function fmtDur(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return sec + ' 秒';
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return m + ' 分 ' + (s ? s + ' 秒' : '');
  return Math.floor(m / 60) + ' 小时 ' + (m % 60) + ' 分';
}

function render() {
  const rounds = loadRounds();
  const now = Date.now();
  const last = rounds[rounds.length - 1] || null;

  // 汇总（只统计有结果的轮次，同一天内去重无关，全量累加）
  const tot = { rounds: rounds.length, ok: 0, fail: 0, claimed: 0, spent: 0, opened: 0, freePacks: 0 };
  for (const r of rounds) {
    const s = r.st;
    if (s.done) { tot.ok++; tot.claimed += s.sumClaimed || 0; tot.spent += s.spent || 0; }
    if (s.error) tot.fail++;
    if (s.opened) tot.opened += s.opened;
    if (s.free) { const m = s.free.match(/×(\d+)/); tot.freePacks += m ? +m[1] : 1; }
  }

  let wallet = null, pending = null, latestOk = null;
  for (let i = rounds.length - 1; i >= 0; i--) {
    const s = rounds[i].st;
    if (wallet == null && s.wallet != null) wallet = s.wallet;
    if (pending == null && s.pending != null) pending = s.pending;
    if (latestOk == null && s.done) latestOk = rounds[i];
  }

  // 下次动作
  let nextAt = null, nextLabel = '';
  if (last) {
    const s = last.st;
    if (s.nextAt) { nextAt = toEpoch(s.nextAt); nextLabel = '下次上线'; }
    else if (s.retrySec) { nextAt = toEpoch(last.end) + s.retrySec * 1000; nextLabel = '失败重试（' + s.retrySec + ' 秒）'; }
  }
  const waiting = nextAt != null && nextAt > now;
  const remain = waiting ? Math.round((nextAt - now) / 1000) : 0;

  let statusCls = 'ok', statusText = '运行正常';
  if (last && last.st.error) { statusCls = 'warn'; statusText = '失败重试中：' + last.st.error; }
  else if (last && last.st.done) { statusCls = 'ok'; statusText = '上一轮成功，等待下次触发'; }
  else if (last) { statusCls = 'warn'; statusText = '上一轮执行中或未完成'; }
  const bs = botStatus();
  if (!bs.running) { statusCls = 'off'; statusText = '挂机未运行（已停止）'; }
  else { statusText += ' · 挂机运行中（PID ' + bs.pid + '）'; }

  const rows = rounds.slice().reverse().map((r, i) => {
    const s = r.st;
    const st = s.error ? '<span class="tag warn">失败</span>' : (s.done ? '<span class="tag ok">成功</span>' : '<span class="tag">未完成</span>');
    const dur = Math.max(0, secOf(r.end) - secOf(r.start));
    const detail = r.lines.map((ln) =>
      '<div class="ln ' + clsOf(ln.msg) + '"><span class="lt">' + esc(ln.ts.slice(11)) + '</span><span class="ld">+' + ln.delta + 's</span><span class="lm">' + esc(ln.msg) + '</span></div>'
    ).join('');
    const buys = s.buys.length ? s.buys.map((b) => esc(b.name) + '×' + b.qty + '（' + b.cost + '币）').join('、') : '—';
    return '<tr>' +
      '<td class="mono">' + esc(r.start.slice(11)) + '<div class="sub">→ ' + esc(r.end.slice(11)) + ' · ' + fmtDur(dur) + '</div></td>' +
      '<td>' + st + '</td>' +
      '<td class="num">' + (s.claimed != null ? '+' + s.claimed : '—') + '</td>' +
      '<td class="num">' + (s.free ? esc(s.free) : '—') + '</td>' +
      '<td>' + (s.buys.length ? buys : '—') + '</td>' +
      '<td class="num">' + (s.spent != null ? s.spent : '—') + '</td>' +
      '<td class="num">' + (s.wallet != null ? s.wallet : '—') + '</td>' +
      '<td class="num">' + (s.pending != null ? s.pending : '—') + '</td>' +
      '<td>' + (s.opened != null ? '开 ' + s.opened + ' 包' + (s.openNote ? '（' + esc(s.openNote) + '）' : '') : (s.error ? esc(s.error) : '—')) + '</td>' +
      '</tr>' +
      '<tr class="detailrow"><td colspan="9"><details><summary>查看这一轮的逐步日志（' + r.lines.length + ' 行）</summary><div class="lines">' + detail + '</div></details></td></tr>';
  }).join('');

  const tlRound = (() => {
    for (let i = rounds.length - 1; i >= 0; i--) { if (rounds[i].st.done && rounds[i].st.buys.length) return rounds[i]; }
    for (let i = rounds.length - 1; i >= 0; i--) { if (rounds[i].st.done) return rounds[i]; }
    return last;
  })();
  const tl = tlRound ? tlRound.lines.map((ln) =>
    '<div class="tl-item ' + clsOf(ln.msg) + '">' +
      '<div class="tl-time mono">' + esc(ln.ts.slice(11)) + '<span class="tl-d">+' + ln.delta + 's</span></div>' +
      '<div class="tl-dot"></div>' +
      '<div class="tl-msg">' + esc(ln.msg) + '</div>' +
    '</div>'
  ).join('') : '<div class="empty">还没有日志</div>';

  const raw = rounds.flatMap((r) => r.lines.map((l) => '[' + l.ts + '] ' + l.msg)).join('\n');

  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="20">
<title>挂机日志看板</title>
<style>
  :root { --bg:#f4f6f9; --card:#ffffff; --line:#e5e9f0; --txt:#1c2430; --sub:#6b7684; --ok:#18a058; --warn:#d97706; --err:#d03050; --accent:#2563eb; }
  @media (prefers-color-scheme: dark) { :root { --bg:#11151c; --card:#1a2029; --line:#2a3340; --txt:#e6edf5; --sub:#8b98a8; --ok:#3dd68c; --warn:#f0a020; --err:#ff6b6b; --accent:#60a5fa; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--txt); font: 14px/1.55 "Microsoft YaHei","PingFang SC",system-ui,sans-serif; }
  .wrap { max-width: 1120px; margin: 0 auto; padding: 20px 16px 60px; }
  header { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:14px; }
  h1 { font-size: 20px; margin: 0; letter-spacing: .5px; }
  .meta { color: var(--sub); font-size: 12px; }
  .status { display:inline-flex; align-items:center; gap:8px; padding:6px 12px; border-radius:999px; background:var(--card); border:1px solid var(--line); font-size:13px; }
  .dot { width:8px; height:8px; border-radius:50%; background:var(--ok); }
  .dot.warn { background: var(--warn); }
  .dot.err { background: var(--err); }
  .dot.off { background: var(--sub); opacity:.5; }
  .ctrl { display:flex; align-items:center; gap:8px; flex-wrap:wrap; justify-content:flex-end; }
  .btn { border:1px solid var(--line); background:var(--card); color:var(--txt); padding:7px 16px; border-radius:999px; font-size:13px; cursor:pointer; font-family:inherit; transition: filter .15s, opacity .15s; }
  .btn:hover:not(:disabled) { filter: brightness(1.06); }
  .btn.primary { background:var(--accent); border-color:transparent; color:#fff; font-weight:600; }
  .btn.danger { background:transparent; color:var(--err); border-color: color-mix(in srgb, var(--err) 40%, transparent); font-weight:600; }
  .btn:disabled { opacity:.35; cursor:not-allowed; }
  .msg { font-size:12px; color:var(--sub); flex-basis:100%; text-align:right; min-height:16px; }
  .cards { display:grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin: 14px 0 18px; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:12px 14px; }
  .card .k { color:var(--sub); font-size:12px; }
  .card .v { font-size:22px; font-weight:700; margin-top:2px; font-variant-numeric: tabular-nums; }
  .card .v small { font-size:12px; font-weight:400; color:var(--sub); }
  .card.hl .v { color: var(--accent); font-size: 18px; }
  #cdlbl { display:block; margin-top:2px; }
  .stack { display:flex; flex-direction:column; gap: 14px; }
  .tl { overflow:visible; padding-right:4px; }
  table { min-width: 860px; }
  .box { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .box h2 { font-size:14px; margin:0 0 12px; color:var(--sub); font-weight:600; letter-spacing:.3px; }
  .mono { font-family: Consolas, "Cascadia Mono", monospace; }
  .tl-item { display:grid; grid-template-columns: 78px 16px 1fr; gap: 6px; align-items: start; padding: 3px 0; }
  .tl-time { font-size:12px; color:var(--sub); padding-top:2px; }
  .tl-d { display:block; font-size:10px; color:var(--sub); opacity:.75; }
  .tl-dot { width:8px; height:8px; border-radius:50%; background:var(--line); margin-top:6px; justify-self:center; }
  .tl-item.good .tl-dot { background: var(--ok); }
  .tl-item.gift .tl-dot { background: #a855f7; }
  .tl-item.pack .tl-dot { background: var(--accent); }
  .tl-item.err .tl-dot { background: var(--err); }
  .tl-item.muted { opacity:.68; }
  .tl-item.good .tl-msg { font-weight:600; }
  .tl-item.err .tl-msg { color: var(--err); font-weight:600; }
  .tl-msg { font-size:13px; word-break: break-word; }
  table { width:100%; border-collapse: collapse; }
  th, td { text-align:left; padding:8px 8px; border-bottom:1px solid var(--line); font-size:13px; vertical-align: top; }
  th { color:var(--sub); font-weight:600; font-size:12px; white-space:nowrap; }
  td.num, th.num { text-align:right; font-variant-numeric: tabular-nums; white-space:nowrap; }
  .sub { color:var(--sub); font-size:11px; }
  .tag { display:inline-block; padding:1px 8px; border-radius:999px; font-size:12px; border:1px solid var(--line); white-space:nowrap; }
  .tag.ok { color:var(--ok); border-color: color-mix(in srgb, var(--ok) 35%, transparent); }
  .tag.warn { color:var(--warn); border-color: color-mix(in srgb, var(--warn) 35%, transparent); }
  .detailrow td { padding-top:0; border-bottom:1px solid var(--line); }
  summary { cursor:pointer; color:var(--accent); font-size:12px; }
  .lines { margin:8px 0 4px; padding:8px 10px; background: color-mix(in srgb, var(--bg) 60%, var(--card)); border-radius:8px; max-height: 340px; overflow:auto; }
  .ln { display:flex; gap:8px; font-size:12px; padding:1px 0; }
  .lt { color:var(--sub); font-family: Consolas, monospace; white-space:nowrap; }
  .ld { color:var(--sub); opacity:.65; width:38px; text-align:right; white-space:nowrap; font-family: Consolas, monospace; }
  .lm { word-break: break-word; }
  .ln.err .lm { color:var(--err); }
  .ln.good .lm { color:var(--ok); }
  pre { margin:0; padding:10px; background: color-mix(in srgb, var(--bg) 60%, var(--card)); border-radius:8px; font-size:12px; max-height:420px; overflow:auto; white-space: pre-wrap; word-break: break-all; }
  .empty { color: var(--sub); text-align:center; padding: 24px 0; }
  footer { margin-top: 18px; color: var(--sub); font-size:12px; display:flex; justify-content:space-between; flex-wrap:wrap; gap:8px; }
  .tblwrap { overflow-x:auto; }
</style></head>
<body><div class="wrap">
  <header>
    <div><h1>挂机日志看板</h1><div class="meta">数据源 logs/ 目录 · 每 20 秒自动刷新 · 刷新时间 ${esc(new Date().toLocaleString('zh-CN', { hour12: false }))}</div></div>
    <div class="ctrl">
      <span class="status"><span class="dot ${statusCls === 'warn' ? 'warn' : (statusCls === 'off' ? 'off' : 'ok')}"></span>${esc(statusText)}</span>
      <button class="btn primary" id="btnStart" ${bs.running ? 'disabled' : ''}>▶ 启动挂机</button>
      <button class="btn danger" id="btnStop" ${bs.running ? '' : 'disabled'}>■ 停止挂机</button>
      <div class="msg" id="msg"></div>
    </div>
  </header>

  <div class="cards">
    <div class="card hl"><div class="k">下次动作</div><div class="v" id="cd">${waiting ? '还有 ' + fmtDur(remain) : '待定'}<small id="cdlbl"> ${esc(nextLabel)}${nextAt ? ' · ' + esc(new Date(nextAt).toLocaleTimeString('zh-CN', { hour12: false })) : ''}</small></div></div>
    <div class="card"><div class="k">代币余额</div><div class="v">${wallet != null ? wallet : '—'}</div></div>
    <div class="card"><div class="k">待开包</div><div class="v">${pending != null ? pending : '—'}<small> 包</small></div></div>
    <div class="card"><div class="k">今日轮次</div><div class="v">${tot.rounds}<small> 轮 · 成功 ${tot.ok} / 失败 ${tot.fail}</small></div></div>
    <div class="card"><div class="k">今日领币 / 花费</div><div class="v">+${tot.claimed}<small> / -${tot.spent} 币</small></div></div>
    <div class="card"><div class="k">今日开包 / 免费包</div><div class="v">${tot.opened}<small> 包 / 免费 ${tot.freePacks} 包</small></div></div>
  </div>

  <div class="stack">
    <div class="box">
      <h2>最近一轮有购买的时间线${tlRound ? '（' + esc(tlRound.start.slice(11)) + ' 开始 → ' + esc(tlRound.end.slice(11)) + ' 结束）' : ''}${last && last.st.error ? '　<span class="tag warn">最近一次执行失败：' + esc(last.start.slice(11)) + ' · ' + esc(last.st.error) + '</span>' : ''}</h2>
      <div class="tl">${tl}</div>
    </div>
    <div class="box">
      <h2>全部轮次（最新在上，点“查看逐步日志”展开）</h2>
      <div class="tblwrap"><table>
        <thead><tr><th>时间 / 耗时</th><th>状态</th><th class="num">领币</th><th>免费包</th><th>购买</th><th class="num">花费</th><th class="num">余额</th><th class="num">待开</th><th>开包 / 异常</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="9" class="empty">还没有记录</td></tr>'}</tbody>
      </table></div>
    </div>
  </div>

  <div class="box" style="margin-top:14px">
    <h2>原始日志（全部内容）</h2>
    <details><summary>展开原始日志文本</summary><pre>${esc(raw)}</pre></details>
  </div>

  <footer>
    <span>挂机脚本：启动挂机.bat / 停止挂机.bat</span>
    <span>看板地址 http://127.0.0.1:${PORT}/</span>
  </footer>
</div>
${nextAt ? `<script>
(function(){var at=${nextAt}, el=document.getElementById('cd'); if(!el) return;
function tick(){var r=Math.round((at-Date.now())/1000); if(r>0){var m=Math.floor(r/60),s=r%60; el.firstChild.nodeValue='还有 '+(m?m+' 分 '+(s||0)+' 秒':s+' 秒');} else { el.firstChild.nodeValue='已到时间，等待刷新'; }}
tick(); setInterval(tick,1000);})();
</script>` : ''}
<script>
(function(){
  var msg=document.getElementById('msg');
  var s=document.getElementById('btnStart'), t=document.getElementById('btnStop');
  function act(path,okText){
    if(s) s.disabled=true; if(t) t.disabled=true;
    if(msg) msg.textContent='处理中…';
    fetch(path,{method:'POST'}).then(function(r){return r.json();}).then(function(j){
      if(msg) msg.textContent=j.message||okText||'';
      setTimeout(function(){ location.reload(); }, j.ok?1600:2600);
    }).catch(function(e){ if(msg) msg.textContent='请求失败：'+e.message; setTimeout(function(){ location.reload(); },3000); });
  }
  if(s) s.addEventListener('click',function(){ act('/api/start','已启动'); });
  if(t) t.addEventListener('click',function(){ if(confirm('确定停止后台挂机？停止后不再自动领币/买包/开包，可随时再点启动。')) act('/api/stop','已停止'); });
})();
</script>
</body></html>`;
  return html;
}

const json = (res, obj, code) => {
  res.writeHead(code || 200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
};

const server = http.createServer((req, res) => {
  try {
    const url = String(req.url || '/').split('?')[0];
    if (url === '/api/start') {
      if (req.method !== 'POST') { json(res, { ok: false, message: '请用 POST' }, 405); return; }
      startBot().then((j) => json(res, j));
      return;
    }
    if (url === '/api/stop') {
      if (req.method !== 'POST') { json(res, { ok: false, message: '请用 POST' }, 405); return; }
      stopBot().then((j) => json(res, j));
      return;
    }
    if (url === '/api/status') {
      json(res, botStatus());
      return;
    }
    if (url === '/raw') {
      const rounds = loadRounds();
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(rounds.flatMap((r) => r.lines.map((l) => '[' + l.ts + '] ' + l.msg)).join('\n'));
      return;
    }
    const html = render();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('渲染日志出错：' + (e && e.message ? e.message : e));
  }
});

function openBrowser(url) {
  if (process.platform === 'win32') exec('cmd /c start "" "' + url + '"', () => {});
}

server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    if (process.argv.includes('--open')) openBrowser('http://127.0.0.1:' + PORT + '/');
    process.exit(0);
  }
  console.error(e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const url = 'http://127.0.0.1:' + PORT + '/';
  console.log('日志看板已启动：' + url);
  if (process.argv.includes('--open')) openBrowser(url);
  if (process.argv.includes('--once')) { console.log(render().slice(0, 200)); server.close(); }
});
