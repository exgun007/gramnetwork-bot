#!/usr/bin/env node
// Gram Network Mining Bot — Multi-account v2
// Per-account config file: config/accounts/<name>.json
// Global settings: config/settings.json
// Per-account log: logs/<name>.log
//
// CLI:
//   node grammine.js                  → interactive menu
//   node grammine.js add <name> <initData>     → tambah akun
//   node grammine.js remove <name>             → hapus akun
//   node grammine.js list                      → list akun + status
//   node grammine.js run [task|daily|mine|full] → run sekali, semua akun
//   node grammine.js loop                      → loop mining forever

const fs = require('fs');
const path = require('path');
const https = require('https');
const readline = require('readline');

const BASE = 'https://app.gramnetwork.online';
const ROOT = __dirname;
const CFG_DIR = path.join(ROOT, 'config');
const ACC_DIR = path.join(CFG_DIR, 'accounts');
const SETTINGS_FILE = path.join(CFG_DIR, 'settings.json');
const STATE_FILE = path.join(CFG_DIR, 'state.json');
const LOG_DIR = path.join(ROOT, 'logs');

const DEFAULT_SETTINGS = {
  intervalMinutes: 240,    // ⛏ cycle mining = 4 jam (claim → start)
  jitterSeconds: 30,
  parallel: 1,             // 1 = sequential (aman), 2+ = paralel
  delayBetweenAccountsMs: 2500,
  claimOnly: false,
  autoTaskOnFull: true,    // menu "full" juga auto-task
  skipExternalTasks: false,
  skipJoinTasks: true,      // ← DEFAULT TRUE: telegram join (channel/bot) = manual only, server verify keanggotaan
  skipTaskTypes: [],        // skip by type (custom filter, misal: ["partner","bot"])
  // Cooldown — HANYA daily yang 24 jam. Task gak butuh cooldown (sekali completed = selesai)
  taskCooldownHours: 0,     // 0 = disable (task: skip kalo semua udah completed)
  dailyCooldownHours: 24,   // daily: standard 24 jam
  // Mode "tight cycle": abis claim sukses, langsung panggil start di loop yang sama
  // (jadi next cycle penuh 4 jam dari claim, bukan dari start)
  chainAfterClaim: true,
};

// ── Warna CLI ──
const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m',
  bgRed: '\x1b[41m', bgGreen: '\x1b[42m', bgMagenta: '\x1b[45m',
};
const ok = (s) => `${C.green}✔${C.reset} ${s}`;
const err = (s) => `${C.red}✘${C.reset} ${s}`;
const info = (s) => `${C.cyan}ℹ${C.reset} ${s}`;
const warn = (s) => `${C.yellow}⚠${C.reset} ${s}`;
const banner = () => console.log(`\n${C.bgMagenta}${C.bold}  GRAM NETWORK MINER · MULTI  ${C.reset}`);

function ts() { return toWIB(new Date()); }
function toWIB(date) {
  const d = date ? new Date(date) : new Date();
  if (isNaN(d.getTime())) return String(date || '');
  // WIB = UTC+7
  const wib = new Date(d.getTime() + 7 * 3600 * 1000);
  return wib.toISOString().slice(0, 19).replace('T', ' ');
}
function toWIBFromServer(utcStr) {
  // Server returns "YYYY-MM-DD HH:MM:SS" (UTC) atau ISO
  if (!utcStr) return 'unknown';
  const isoLike = String(utcStr).includes('T') ? utcStr : String(utcStr).replace(' ', 'T') + 'Z';
  return toWIB(isoLike) + ' WIB';
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function jitter(baseSec, j) { return baseSec + Math.floor(Math.random() * j); }

// ── Logger (per-account + global) ──
function getLogFile(name) {
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  return path.join(LOG_DIR, `${name}.log`);
}
function log(name, line, alsoConsole = true) {
  const line2 = `[${ts()}] ${line}`;
  fs.appendFileSync(getLogFile(name), line2 + '\n');
  fs.appendFileSync(path.join(LOG_DIR, 'all.log'), `[${name}] ${line2}\n`);
  if (alsoConsole) console.log(`[${ts()}] ${line}`);
}

// ── Config ──
function ensureDirs() {
  if (!fs.existsSync(ACC_DIR)) fs.mkdirSync(ACC_DIR, { recursive: true });
  if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
}
function loadSettings() {
  if (!fs.existsSync(SETTINGS_FILE)) {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(DEFAULT_SETTINGS, null, 2));
    return { ...DEFAULT_SETTINGS };
  }
  return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
}
function saveSettings(s) {
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2));
}
function loadAccounts(onlyEnabled = true) {
  ensureDirs();
  const files = fs.readdirSync(ACC_DIR).filter((f) => f.endsWith('.json'));
  const accs = files.map((f) => {
    const p = path.join(ACC_DIR, f);
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch { return null; }
  }).filter(Boolean);
  if (onlyEnabled) return accs.filter((a) => a.enabled !== false);
  return accs;
}
function saveAccount(acc) {
  fs.writeFileSync(path.join(ACC_DIR, `${acc.name}.json`), JSON.stringify(acc, null, 2));
}
function deleteAccount(name) {
  const p = path.join(ACC_DIR, `${name}.json`);
  if (fs.existsSync(p)) fs.unlinkSync(p);
}

// ── State (per-account cooldowns untuk task & daily) ──
function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { accounts: {} };
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { accounts: {} }; }
}
function saveState(s) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
}
function getAccState(state, name) {
  if (!state || typeof state !== 'object') state = {};
  if (!state.accounts || typeof state.accounts !== 'object') state.accounts = {};
  if (!state.accounts[name] || typeof state.accounts[name] !== 'object') state.accounts[name] = {};
  return state.accounts[name];
}
function cooldownPassed(state, name, kind, hours) {
  const acc = getAccState(state, name);
  const last = acc[kind];
  if (!last) return true;
  const lastMs = new Date(last).getTime();
  return (Date.now() - lastMs) >= hours * 3600 * 1000;
}
function markCooldown(state, name, kind) {
  const acc = getAccState(state, name);
  acc[kind] = new Date().toISOString();
  saveState(state);
}
function clearCooldown(state, name, kind) {
  if (!state || !state.accounts) return;
  const acc = state.accounts[name];
  if (!acc) return;
  if (kind) delete acc[kind];
  else delete state.accounts[name];
  saveState(state);
}
function fmtCooldown(iso) {
  if (!iso) return 'never';
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) return 'in ' + formatHMS(-diff/1000);
  return formatHMS(diff/1000) + ' ago';
}

// ── HTTP helpers ──
function postForm(endpoint, initData, extraFields = {}) {
  const params = new URLSearchParams({ initData, ...extraFields });
  const body = params.toString();
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + endpoint);
    const req = https.request({
      method: 'POST', hostname: u.hostname, path: u.pathname,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) GramNetworkBot/1.0',
        'Origin': BASE, 'Referer': BASE + '/',
      }, timeout: 20000,
    }, (res) => {
      let buf = ''; res.on('data', c => buf += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); } catch { resolve({ status: res.statusCode, json: null, raw: buf }); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(body); req.end();
  });
}
function getJson(endpoint, initData) {
  return new Promise((resolve, reject) => {
    const url = BASE + endpoint + (endpoint.includes('?') ? '&' : '?') + 'initData=' + encodeURIComponent(initData);
    const u = new URL(url);
    const req = https.request({
      method: 'GET', hostname: u.hostname, path: u.pathname + u.search,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 13) GramNetworkBot/1.0',
        'Origin': BASE, 'Referer': BASE + '/',
      }, timeout: 20000,
    }, (res) => {
      let buf = ''; res.on('data', c => buf += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); } catch { resolve({ status: res.statusCode, json: null, raw: buf }); } });
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
}

// ── API actions per account ──
async function checkStatus(acc) {
  try { const r = await getJson('/api/get_user_data.php', acc.initData); return r.json || { success: false }; }
  catch (e) { return { success: false, message: e.message }; }
}
async function getTasks(acc) {
  try {
    const r = await getJson('/api/get_tasks.php', acc.initData);
    if (r.json && r.json.success && Array.isArray(r.json.tasks)) return r.json.tasks;
    return [];
  } catch { return []; }
}
async function mineOnce(acc, settings) {
  const status = await checkStatus(acc);
  if (!status.success) {
    log(acc.name, err(`status fail: ${status.message || JSON.stringify(status).slice(0, 200)}`));
    return { ok: false, reason: 'status' };
  }
  const miningStatus = (status.mining_status || status.status || '').toLowerCase();
  let endpoint, action;
  if (settings.claimOnly || miningStatus.includes('ready') || miningStatus.includes('claim')) {
    endpoint = '/api/claim_mining.php'; action = 'CLAIM';
  } else {
    endpoint = '/api/start_mining.php'; action = 'START';
  }
  log(acc.name, info(`→ ${action} (${endpoint}) | status: ${JSON.stringify(status).slice(0, 160)}`));
  const r = await postForm(endpoint, acc.initData);
  if (r.json && r.json.success) {
    log(acc.name, ok(`${action} success: ${r.json.message || JSON.stringify(r.json)}`));
    return { ok: true, action };
  }
  log(acc.name, err(`${action} fail (HTTP ${r.status}): ${JSON.stringify(r.json || r.raw || {})}`));
  return { ok: false, action };
}

// Tight cycle: kalau status ready → CLAIM, abis itu langsung START
// (jadi next 4 jam dihitung dari claim, bukan dari start)
async function mineCycle(acc, settings) {
  const claim = await mineOnce(acc, settings);
  if (claim.ok && claim.action === 'CLAIM' && settings.chainAfterClaim !== false) {
    log(acc.name, info('⛓ chain: langsung start mining baru'));
    const start = await mineOnce(acc, { ...settings, claimOnly: false });
    if (start.ok && start.action === 'START') {
      const next = new Date(Date.now() + (settings.intervalMinutes * 60 + 30) * 1000);
      log(acc.name, ok(`cycle reset, next claim ≈ ${toWIB(new Date(Date.now() + (settings.intervalMinutes * 60 + 30) * 1000))} WIB`));
    }
  }
  return claim;
}

function formatHMS(sec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600).toString().padStart(2, '0');
  const m = Math.floor((sec % 3600) / 60).toString().padStart(2, '0');
  const s = (sec % 60).toString().padStart(2, '0');
  return `${h}:${m}:${s}`;
}

// Smart scheduler: pake time_left_seconds dari server, bukan fixed interval
// Return nextCheckSec = berapa detik lagi harus cek lagi
function logAccHeader(acc, status) {
  const user = status.user || status;
  const bal = parseFloat(user.total_balance || 0);
  const usd = parseFloat(user.usd_balance || 0);
  const mStatus = (user.mining_status || user.status || '?').toUpperCase();
  const tLeft = parseInt(user.time_left_seconds || 0, 10);
  const tLeftStr = tLeft > 0 ? formatHMS(tLeft) : '0s';
  console.log(`${C.bold}${C.magenta}── ${acc.name} ──${C.reset} ${C.green}💰 ${bal.toFixed(2)} GRM${C.reset} ${C.dim}($${usd.toFixed(2)})${C.reset} · ${C.cyan}⛏ ${mStatus}${C.reset} ${C.dim}(${tLeftStr} left)${C.reset}`);
}
async function smartMineCycle(acc, settings, preStatus) {
  const status = preStatus || await checkStatus(acc);
  if (!status.success) {
    log(acc.name, err(`status fail: ${status.message || 'unknown'}`));
    return { ok: false, nextCheckSec: settings.intervalMinutes * 60 };
  }
  const user = status.user || status;
  const miningStatus = (user.mining_status || user.status || '').toLowerCase();
  const timeLeftSec = parseInt(user.time_left_seconds || 0, 10);
  const sessionSec = parseInt(user.session_time_seconds || (settings.intervalMinutes * 60), 10);

  // Case 1: Ready to claim (server explicitly bilang ready/claim)
  // JANGAN pakai timeLeftSec===0 doang — akun baru (belum pernah start) juga punya timeLeft=0
  // tapi field mining_status gak ada / kosong, dan harusnya start, bukan claim
  const miningStatusRaw = miningStatus;  // sudah di-lower di atas
  const isNewAccount = !miningStatusRaw;  // empty/null/missing
  const isReady = miningStatusRaw.includes('ready') || miningStatusRaw.includes('claim');
  if (isReady) {
    log(acc.name, ok(`status=READY (time_left=${formatHMS(timeLeftSec)}), claim →`));
    const claim = await mineOnce(acc, { ...settings, claimOnly: true });
    if (!claim.ok) return { ok: false, nextCheckSec: 60 };

    if (settings.chainAfterClaim !== false) {
      // langsung start cycle baru
      await sleep(1000);
      const start = await mineOnce(acc, { ...settings, claimOnly: false });
      if (start.ok) {
        // next check: session penuh + 30s buffer
        return { ok: true, action: 'CLAIM+START', nextCheckSec: sessionSec + 30 };
      }
    }
    return { ok: claim.ok, action: 'CLAIM', nextCheckSec: 60 };
  }

  // Case 2: Active mining in progress — jangan start, tunggu timer server
  if (miningStatus.includes('active') && timeLeftSec > 0) {
    // next check 30 detik sebelum ready (biar server udah settle)
    const wait = Math.max(60, timeLeftSec - 30);
    const endTime = user.mining_end_time ? toWIBFromServer(user.mining_end_time) : 'unknown';
    log(acc.name, info(`⛏ ACTIVE, ${formatHMS(timeLeftSec)} left, ends at ${endTime}, next check in ${formatHMS(wait)}`));
    return { ok: true, action: 'WAIT', nextCheckSec: wait };
  }

  // Case 3: Fallback — bisa jadi akun baru (no status field) atau status aneh
  if (isNewAccount) {
    log(acc.name, info(`🆕 new account (no mining_status field, timeLeft=0) → START`));
  } else {
    log(acc.name, warn(`unexpected status=${miningStatus} timeLeft=${timeLeftSec}, force start`));
  }
  const start = await mineOnce(acc, { ...settings, claimOnly: false });
  return { ok: start.ok, action: 'START', nextCheckSec: start.ok ? sessionSec + 30 : 60 };
}
async function runAutoTasks(acc, settings) {
  log(acc.name, info('fetch tasks...'));
  let tasks;
  try { tasks = await getTasks(acc); }
  catch (e) { log(acc.name, err(`getTasks crash: ${e.message}`)); return { ok: 0, fail: 0, skip: 0 }; }
  if (tasks.length === 0) { log(acc.name, warn('no tasks / unauthorized')); return { ok: 0, fail: 0, skip: 0 }; }
  const skipTypes = new Set((settings.skipTaskTypes || []).map((s) => String(s).toLowerCase()));
  const pending = tasks.filter((t) => !t.is_completed);
  log(acc.name, info(`total=${tasks.length} uncompleted=${pending.length} skipJoin=${settings.skipJoinTasks ? 'Y' : 'N'}`));
  let okN = 0, failN = 0, skipN = 0;
  for (const t of pending) {
    // Validasi task object (id wajib)
    if (!t || t.id === undefined || t.id === null) { skipN++; continue; }
    const type = String(t.type || '').toLowerCase();
    const isTg = type === 'telegram_chat' || type === 'telegram_bot';
    // Filter: skip join (TG chat/bot)
    if (settings.skipJoinTasks && isTg) { log(acc.name, warn(`skip join: #${t.id} "${t.title}" (${type})`)); skipN++; continue; }
    // Filter: skip external (X/Twitter dll)
    if (settings.skipExternalTasks && !isTg) { log(acc.name, warn(`skip external: #${t.id} "${t.title}" (${type})`)); skipN++; continue; }
    // Filter: custom type list
    if (skipTypes.has(type)) { log(acc.name, warn(`skip type=${type}: #${t.id} "${t.title}"`)); skipN++; continue; }
    const delayMs = isTg ? 2000 : 30000;
    log(acc.name, info(`task #${t.id} "${t.title}" type=${type} +${t.reward || '?'} (wait ${delayMs/1000}s)`));
    try {
      await sleep(delayMs);
      const r = await postForm('/api/complete_task.php', acc.initData, { task_id: t.id });
      if (r.json && r.json.success) { log(acc.name, ok(`task #${t.id} done +${r.json.reward || t.reward || '?'} GRM`)); okN++; }
      else { log(acc.name, err(`task #${t.id} fail: ${(r.json && r.json.message) || (r.json ? JSON.stringify(r.json) : (r.raw || `HTTP ${r.status}`) || 'unknown')}`)); failN++; }
    } catch (e) {
      // 1 task crash gak boleh nge-stop loop
      log(acc.name, err(`task #${t.id} crash (skipped): ${e.message}`));
      failN++;
    }
    await sleep(1500 + Math.random() * 1500);
  }
  log(acc.name, info(`task summary: ok=${okN} fail=${failN} skip=${skipN}`));
  return { ok: okN, fail: failN, skip: skipN };
}
async function claimDaily(acc) {
  const r = await postForm('/api/claim_daily.php', acc.initData);
  if (r.json && r.json.success) log(acc.name, ok(`daily: ${r.json.message || 'ok'}`));
  else log(acc.name, warn(`daily: ${(r.json && r.json.message) || 'gagal'}`));
  return r;
}
async function verifyChannel(acc) {
  const r = await postForm('/api/verify_channel.php', acc.initData);
  if (r.json && r.json.success) log(acc.name, ok(`channel: ${r.json.message || 'ok'}`));
  else log(acc.name, warn(`channel: ${(r.json && r.json.message) || 'gagal'}`));
  return r;
}

// ── Parallel runner ──
async function runOnAll(actionFn, settings) {
  const allEnabled = loadAccounts();
  // Filter by --only (comma-separated names) kalo ada
  const only = (settings._only || '').split(',').map((s) => s.trim()).filter(Boolean);
  const accs = only.length ? allEnabled.filter((a) => only.includes(a.name)) : allEnabled;
  if (accs.length === 0) { console.log(err(`Gak ada akun yang match${only.length ? `: [${only.join(',')}]` : ''}`)); return; }
  if (only.length) console.log(info(`Filter: only [${only.join(',')}] (${accs.length}/${allEnabled.length} akun)`));
  const conc = Math.max(1, settings.parallel || 1);
  if (conc === 1) {
    // sequential
    for (const acc of accs) {
      if (!acc.initData || acc.initData.startsWith('PASTE_')) { log(acc.name, err('initData belum diisi, skip'), true); continue; }
      try { await actionFn(acc, settings); } catch (e) { log(acc.name, err(`crash: ${e.message}`)); }
      if (settings.delayBetweenAccountsMs) await sleep(settings.delayBetweenAccountsMs + Math.random() * 1500);
    }
  } else {
    // parallel with concurrency limit
    const queue = accs.slice();
    const workers = Array.from({ length: conc }, async () => {
      while (queue.length) {
        const acc = queue.shift();
        if (!acc.initData || acc.initData.startsWith('PASTE_')) { log(acc.name, err('initData belum diisi, skip'), true); continue; }
        try { await actionFn(acc, settings); } catch (e) { log(acc.name, err(`crash: ${e.message}`)); }
        await sleep(800 + Math.random() * 1200);
      }
    });
    await Promise.all(workers);
  }
}

// ── Specific action flows ──
async function flowMine(acc, s) { await mineCycle(acc, s); }
async function flowClaim(acc, s) { await mineOnce(acc, { ...s, claimOnly: true }); }
async function flowTask(acc, s) {
  // Cooldown check (per akun) — HANYA kalau taskCooldownHours > 0
  if (s.taskCooldownHours > 0 && !s.force) {
    const state = loadState();
    if (!cooldownPassed(state, acc.name, 'lastTaskRun', s.taskCooldownHours)) {
      log(acc.name, info(`task on cooldown, skip (last: ${fmtCooldown(state.accounts[acc.name] && state.accounts[acc.name].lastTaskRun)})`));
      return { skipped: true, reason: 'cooldown' };
    }
  }
  // Fetch task list dulu, kalo semua udah completed → skip
  log(acc.name, info('fetch tasks...'));
  const tasks = await getTasks(acc);
  const pending = tasks.filter((t) => !t.is_completed);
  if (pending.length === 0) {
    log(acc.name, ok(`all ${tasks.length} tasks already completed, nothing to do`));
    return { skipped: true, reason: 'all_completed' };
  }
  log(acc.name, info(`${pending.length}/${tasks.length} uncompleted, processing...`));
  await runAutoTasks(acc, s);
  if (!s.dryRun) {
    const state = loadState();
    markCooldown(state, acc.name, 'lastTaskRun');
  }
}
async function flowDaily(acc, s) {
  if (!s.force) {
    const state = loadState();
    if (!cooldownPassed(state, acc.name, 'lastDailyClaim', s.dailyCooldownHours || 24)) {
      log(acc.name, info(`daily on cooldown, skip (last: ${fmtCooldown(state.accounts[acc.name] && state.accounts[acc.name].lastDailyClaim)})`));
      return { skipped: true, reason: 'cooldown' };
    }
  }
  await claimDaily(acc);
  if (!s.dryRun) {
    const state = loadState();
    markCooldown(state, acc.name, 'lastDailyClaim');
  }
}
async function flowChannel(acc, s) { await verifyChannel(acc); }
async function flowFull(acc, s) {
  // full = task + daily + mine, no cooldown (force)
  if (s.autoTaskOnFull) await runAutoTasks(acc, s);
  await claimDaily(acc);
  await mineCycle(acc, s);
}

// ── Looping miner (smart scheduler, mine-only) ──
async function loop(settings) {
  console.log(`SMART CYCLE (auto mine+claim, no task/daily) · parallel=${settings.parallel} · chain=${settings.chainAfterClaim !== false} · Ctrl+C stop`);
  console.log(info('Task & daily dipisah — pake `node grammine.js run task` / `run daily` (cooldown 24h)'));
  console.log(info('Atau `node grammine.js run full` buat one-shot semuanya'));

  // Loop selamanya: smart tick (mine + claim, no task, no daily)
  while (true) {
    banner();
    const accs = loadAccounts();
    if (accs.length === 0) { log('system', err('gak ada akun'), true); break; }

    let nexts = [];
    if (settings.parallel > 1) {
      // parallel smart tick
      const results = await Promise.all(accs.map(async (acc) => {
        if (!acc.initData || acc.initData.startsWith('PASTE_')) return { nextCheckSec: 0 };
        let status;
        try { status = await checkStatus(acc); }
        catch (e) { log(acc.name, err(`status crash: ${e.message}`)); return { nextCheckSec: 60 }; }
        logAccHeader(acc, status);
        if (!status.success) return { ok: false, nextCheckSec: settings.intervalMinutes * 60 };
        try {
          const r = await smartMineCycle(acc, settings, status);
          return r;
        } catch (e) { log(acc.name, err(`crash: ${e.message}`)); return { nextCheckSec: 60 }; }
      }));
      nexts = results.map((r) => r.nextCheckSec || 0);
    } else {
      // sequential smart tick
      for (const acc of accs) {
        if (!acc.initData || acc.initData.startsWith('PASTE_')) { log(acc.name, err('initData belum diisi, skip'), true); continue; }
        let status;
        try { status = await checkStatus(acc); }
        catch (e) { log(acc.name, err(`status crash: ${e.message}`)); nexts.push(60); continue; }
        logAccHeader(acc, status);
        if (!status.success) { nexts.push(settings.intervalMinutes * 60); continue; }
        try {
          const r = await smartMineCycle(acc, settings, status);
          if (r.nextCheckSec) nexts.push(r.nextCheckSec);
        } catch (e) { log(acc.name, err(`crash: ${e.message}`)); }
        await sleep(settings.delayBetweenAccountsMs + Math.random() * 1000);
      }
    }

    // Wait = soonest next check (atau fallback interval kalo semua 0)
    const valid = nexts.filter((n) => n > 0);
    const waitSec = valid.length ? Math.max(60, Math.min(...valid)) : (settings.intervalMinutes * 60);
    const jitter = Math.floor(Math.random() * settings.jitterSeconds);
    const finalWait = waitSec + jitter;
    const nextAt = new Date(Date.now() + finalWait * 1000);
    log('system', ok(`next tick in ${formatHMS(finalWait)} (≈ ${toWIB(new Date(Date.now() + finalWait * 1000))} WIB)`), true);
    await sleep(finalWait * 1000);
  }
}

// ── Interactive menu ──
async function menu() {
  ensureDirs();
  const settings = loadSettings();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((res) => rl.question(q, res));

  while (true) {
    banner();
    const accs = loadAccounts(false);
    const enabled = accs.filter((a) => a.enabled !== false).length;
    console.log(`${C.dim}Akun: ${enabled} aktif / ${accs.length} total · interval=${settings.intervalMinutes}m · parallel=${settings.parallel}${C.reset}`);
    console.log(`\n${C.bold}── MENU ──${C.reset}`);
    console.log(`${C.cyan}1${C.reset} Mine sekali (all akun)`);
    console.log(`${C.cyan}2${C.reset} Claim sekali (all akun)`);
    console.log(`${C.cyan}3${C.reset} Auto task (all akun)`);
    console.log(`${C.cyan}4${C.reset} Claim daily (all akun)`);
    console.log(`${C.cyan}5${C.reset} Verify channel (all akun)`);
    console.log(`${C.cyan}6${C.reset} Full run: task + daily + mine`);
    console.log(`${C.cyan}7${C.reset} Loop forever (full run tiap interval)`);
    console.log(`${C.cyan}8${C.reset} List akun + status`);
    console.log(`${C.cyan}9${C.reset} Tambah akun`);
    console.log(`${C.cyan}10${C.reset} Hapus akun`);
    console.log(`${C.cyan}11${C.reset} Enable/disable akun`);
    console.log(`${C.cyan}12${C.reset} Ganti interval (menit)`);
    console.log(`${C.cyan}13${C.reset} Ganti parallel (1-N)`);
    console.log(`${C.cyan}14${C.reset} Ganti settings lain`);
    console.log(`${C.cyan}0${C.reset} Keluar\n`);

    const c = (await ask(`${C.magenta}▸${C.reset} `)).trim();
    try {
      if (c === '1') await runOnAll(flowMine, settings);
      else if (c === '2') await runOnAll(flowClaim, settings);
      else if (c === '3') {
        const sk = (await ask('Skip external tasks? (y/N): ')).trim().toLowerCase() === 'y';
        const skj = (await ask('Skip JOIN tasks (TG chat/bot)? (y/N): ')).trim().toLowerCase() === 'y';
        await runOnAll(flowTask, { ...settings, skipExternalTasks: sk, skipJoinTasks: skj });
      }
      else if (c === '4') await runOnAll(flowDaily, settings);
      else if (c === '5') await runOnAll(flowChannel, settings);
      else if (c === '6') await runOnAll(flowFull, settings);
      else if (c === '7') { rl.close(); await loop(settings); return; }
      else if (c === '8') await listAccounts(accs);
      else if (c === '9') {
        const name = (await ask('Nama akun: ')).trim();
        const id = (await ask('initData: ')).trim();
        if (!name || !id) { console.log(err('nama & initData wajib')); continue; }
        saveAccount({ name, initData: id, enabled: true, note: '', tags: [] });
        console.log(ok(`akun ${name} tersimpan`));
      }
      else if (c === '10') {
        const name = (await ask('Nama akun yang dihapus: ')).trim();
        deleteAccount(name); console.log(ok(`akun ${name} dihapus`));
      }
      else if (c === '11') {
        const name = (await ask('Nama akun: ')).trim();
        const accsAll = loadAccounts(false);
        const a = accsAll.find((x) => x.name === name);
        if (!a) { console.log(err('gak ada')); continue; }
        a.enabled = !a.enabled; saveAccount(a);
        console.log(ok(`${a.name} sekarang ${a.enabled ? 'ENABLED' : 'DISABLED'}`));
      }
      else if (c === '12') {
        const v = parseInt((await ask('Interval menit: ')).trim(), 10);
        if (v > 0) { settings.intervalMinutes = v; saveSettings(settings); console.log(ok(`interval=${v}m`)); }
      }
      else if (c === '13') {
        const v = parseInt((await ask('Parallel (1=sequential, 2+=paralel): ')).trim(), 10);
        if (v >= 1) { settings.parallel = v; saveSettings(settings); console.log(ok(`parallel=${v}`)); }
      }
      else if (c === '14') {
        const sk = (await ask(`Skip external tasks on full run? (y/N, current=${settings.skipExternalTasks ? 'y' : 'N'}): `)).trim().toLowerCase() === 'y';
        settings.skipExternalTasks = sk; saveSettings(settings);
        const skj = (await ask(`Skip JOIN tasks (TG chat/bot) on full run? (y/N, current=${settings.skipJoinTasks ? 'y' : 'N'}): `)).trim().toLowerCase() === 'y';
        settings.skipJoinTasks = skj; saveSettings(settings);
        const cur = (settings.skipTaskTypes || []).join(',') || '(none)';
        const newTypes = (await ask(`Custom skip types pisah koma (current: ${cur}, kosong=skip): `)).trim();
        if (newTypes !== '') {
          settings.skipTaskTypes = newTypes === '-' ? [] : newTypes.split(',').map((s) => s.trim()).filter(Boolean);
          saveSettings(settings);
        }
        console.log(ok(`skipExternal=${sk} skipJoin=${skj} skipTypes=${JSON.stringify(settings.skipTaskTypes)}`));
      }
      else if (c === '0') { rl.close(); return; }
      else console.log(warn('Pilihan gak valid'));
    } catch (e) { console.log(err(`Error: ${e.message}`)); }
  }
}

async function listAccounts(accs) {
  if (accs.length === 0) { console.log(warn('Belum ada akun. Tambah: add <name> <initData>')); return; }
  console.log(`\n${C.bold}${'NAME'.padEnd(20)} ${'STATUS'.padEnd(10)} ${'IDLEN'.padEnd(6)} ${'NOTE'}${C.reset}`);
  console.log('─'.repeat(70));
  for (const a of accs) {
    const st = a.enabled !== false ? `${C.green}ON${C.reset}` : `${C.dim}OFF${C.reset}`;
    const idlen = (a.initData || '').length;
    const valid = idlen > 50 && !a.initData.startsWith('PASTE_');
    const validMark = valid ? `${C.green}✓${C.reset}` : `${C.red}✗${C.reset}`;
    console.log(`${a.name.padEnd(20)} ${st.padEnd(10+9)} ${(idlen + ' ' + validMark).padEnd(6)} ${(a.note || '').slice(0, 30)}`);
  }
  console.log('');
}

// ── CLI dispatcher ──
async function main() {
  ensureDirs();
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd) return menu();

  const settings = loadSettings();

  if (cmd === 'add') {
    const name = args[1];
    const initData = args.slice(2).filter((a) => !a.startsWith('--')).join(' ').replace(/^["']|["']$/g, '');
    if (!name || !initData) { console.log(err('Usage: add <name> <initData> [--task] [--daily]')); return; }
    saveAccount({ name, initData, enabled: true, note: '', tags: [] });
    console.log(ok(`akun ${name} tersimpan (initData len=${initData.length})`));
    // Auto-trigger: --task, --daily, --full
    if (args.includes('--task') || args.includes('--daily') || args.includes('--full')) {
      console.log(info('Auto-trigger: run task+daily+mine untuk akun baru...'));
      const doTask = args.includes('--task') || args.includes('--full');
      const doDaily = args.includes('--daily') || args.includes('--full');
      if (doTask) {
        await runOnAll(flowTask, { ...settings, force: true, _only: name });
      }
      if (doDaily) {
        await runOnAll(flowDaily, { ...settings, force: true, _only: name });
      }
      if (args.includes('--full')) {
        await runOnAll(flowMine, { ...settings, _only: name });
      }
    }
    return;
  }
  if (cmd === 'remove' || cmd === 'rm') {
    const name = args[1]; if (!name) return console.log(err('Usage: remove <name>'));
    deleteAccount(name); return console.log(ok(`akun ${name} dihapus`));
  }
  if (cmd === 'list' || cmd === 'ls') {
    return listAccounts(loadAccounts(false));
  }
  if (cmd === 'run') {
    const action = args[1] || 'full';
    const force = args.includes('--force') || args.includes('-f');
    let only = '';
    const onlyIdx = args.findIndex((a) => a === '--only' || a === '-o');
    if (onlyIdx >= 0 && args[onlyIdx + 1]) only = args[onlyIdx + 1];
    const flowMap = { mine: flowMine, claim: flowClaim, task: flowTask, daily: flowDaily, channel: flowChannel, full: flowFull };
    const flow = flowMap[action];
    if (!flow) return console.log(err(`Unknown action: ${action}. Options: mine|claim|task|daily|channel|full`));
    banner();
    await runOnAll(flow, { ...settings, force, _only: only });
    return;
  }
  if (cmd === 'loop') {
    banner();
    return loop(settings);
  }
  if (cmd === 'status') {
    const accs = loadAccounts();
    for (const a of accs) {
      const s = await checkStatus(a);
      const txt = s.success ? ok(`${a.name}: ${JSON.stringify(s).slice(0, 120)}`) : err(`${a.name}: ${s.message || 'unauthorized'}`);
      console.log(txt);
    }
    return;
  }
  if (cmd === 'state' || cmd === 'cooldown') {
    const state = loadState();
    if (!state.accounts) state.accounts = {};
    const accs = loadAccounts(false);
    console.log(`\n${C.bold}── COOLDOWN STATE ──${C.reset}`);
    if (accs.length === 0) console.log(warn('no accounts'));
    for (const a of accs) {
      const st = state.accounts[a.name] || {};
      const lastTask = st.lastTaskRun || null;
      const lastDaily = st.lastDailyClaim || null;
      // Task: 0 = skip cooldown check (langsung dari "all completed")
      const taskOk = (settings.taskCooldownHours || 0) === 0 || !lastTask || cooldownPassed(state, a.name, 'lastTaskRun', settings.taskCooldownHours);
      const dailyOk = !lastDaily || cooldownPassed(state, a.name, 'lastDailyClaim', settings.dailyCooldownHours || 24);
      const tMark = taskOk ? `${C.green}READY${C.reset}` : `${C.yellow}WAIT${C.reset}`;
      const dMark = dailyOk ? `${C.green}READY${C.reset}` : `${C.yellow}WAIT${C.reset}`;
      console.log(`  ${a.name.padEnd(20)} task: ${tMark} (last: ${fmtCooldown(lastTask)}) | daily: ${dMark} (last: ${fmtCooldown(lastDaily)})`);
    }
    if (args[1] === 'reset') {
      if (args[2]) {
        if (state.accounts[args[2]]) delete state.accounts[args[2]];
        saveState(state);
        console.log(ok(`cooldown reset for ${args[2]}`));
      } else {
        saveState({ accounts: {} });
        console.log(ok('all cooldowns reset'));
      }
    }
    return;
  }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(`Usage: node grammine.js [command]
Commands:
  (no arg)              Interactive menu
  add <name> <initData> Tambah akun (paste initData dari TG WebApp)
                        Tambah --task / --daily / --full buat auto-run setelah add
  remove <name>         Hapus akun
  list                  List semua akun
  run [action]          Run sekali (mine|claim|task|daily|channel|full) — default full
                        --force / -f     bypass cooldown task/daily
                        --only <nama>    cuma akun tertentu (koma-separated)
  loop                  Loop mining forever (mine+claim only, smart scheduler)
  status                Cek status semua akun
  state                 Lihat cooldown task/daily per akun
  state reset           Reset semua cooldown
  state reset <name>    Reset cooldown 1 akun
  help                  Tampilkan help ini

Examples:
  node grammine.js add akun2 "initData=..." --full
  node grammine.js run task --only akun2
  node grammine.js run daily --force --only akun2,akun3
  node grammine.js run full`);
    return;
  }
  console.log(err(`Unknown command: ${cmd}. Try: help`));
}

main().catch((e) => { console.error(err(`Fatal: ${e.message}`)); console.error(e.stack); process.exit(1); });
