// 台南旅遊投票：極簡後端（零外部套件）
// Node 22.13+ 內建 node:sqlite；帳號、session、投票都存在單一 SQLite 檔。
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const INVITE_CODE = process.env.INVITE_CODE || '';           // 註冊要輸入的邀請碼，空字串 = 不需要
const ADMIN_USERS = (process.env.ADMIN_USERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const REGISTRATION_CLOSED = process.env.REGISTRATION === 'closed';   // 設成 closed 就完全不能註冊
const TRIP = process.env.TRIP || 'tainan';
const PUBLIC_DIR = path.join(__dirname, 'public');
const SESSION_DAYS = 60;
// Google Sheets 同步（服務帳號金鑰：data/google-sa.json、GOOGLE_SA_KEY_FILE 或 GOOGLE_SA_JSON）
const SYNC_INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS || 3600e3);   // 自動同步間隔，預設每小時
const SYNC_COOLDOWN_MS = 15e3;                                              // 手動「立即同步」最短間隔
const GOOGLE_API_BASE = process.env.GOOGLE_API_BASE || 'https://sheets.googleapis.com';
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const MAX_TABS = 30, MAX_ROWS = 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  pw_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS votes (
  trip TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  place_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (trip, user_id, place_id)
);
-- Muse 匯入的 Google Sheet：一份檔案(sheets) → 多張工作表＝投票頁(pages) → 每列一個地點(items)
-- 投票沿用 votes 表，place_id：Sheet 地點是 'i34'（items.id）。舊的內建收藏（'p12'）已移除
CREATE TABLE IF NOT EXISTS sheets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spreadsheet_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  added_by INTEGER REFERENCES users(id) ON DELETE SET NULL,   -- 預留：之後「會員」可自行上傳時，用來判斷誰能管理這份 Sheet
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  active INTEGER NOT NULL DEFAULT 1,
  last_synced_at INTEGER,
  last_attempt_at INTEGER,
  last_error TEXT
);
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sheet_id INTEGER NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  gid INTEGER NOT NULL,                  -- Google 工作表固定編號：改名不會變，所以改名後票還在
  title TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok',     -- ok | error（表頭不符，沿用舊資料）| missing（工作表被刪掉或隱藏，頁面先隱藏、票保留）
  error TEXT,
  warn TEXT,
  UNIQUE (sheet_id, gid)
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_id INTEGER NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL,                -- Sheet 的 id 欄
  name TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  post_url TEXT NOT NULL DEFAULT '',
  sheet_updated TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,     -- 那一列從 Sheet 消失就變 0（票保留）
  UNIQUE (page_id, item_key)
);
-- 行程：所有登入者共同編輯。day 從 1 開始，pos 是當天的順序
CREATE TABLE IF NOT EXISTS plan_items (
  place_id TEXT PRIMARY KEY,
  day INTEGER NOT NULL,
  pos INTEGER NOT NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);
// 預留權限分級：users.role（admin / member / invitee）。目前實際上只認 ADMIN_USERS，見下方 can()
if (!db.prepare('PRAGMA table_info(users)').all().some(c => c.name === 'role')) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
}

// 貼文標題（可選欄位）：同一支影片提到多個地點時，影片卡用它當標題
if (!db.prepare('PRAGMA table_info(items)').all().some(c => c.name === 'post_title')) {
  db.exec("ALTER TABLE items ADD COLUMN post_title TEXT NOT NULL DEFAULT ''");
}
// 一次性：移除已停用的「Instagram 收藏」（內建地點 p1、p2…）的投票和行程。
// 刪之前先把被刪的列存進 kv（removed_builtin_backup），需要時可以救回來。
if (!db.prepare("SELECT 1 FROM kv WHERE k = 'builtin_removed'").get()) {
  const votes = db.prepare("SELECT trip, user_id, place_id, created_at FROM votes WHERE place_id GLOB 'p[0-9]*'").all();
  const plan = db.prepare("SELECT place_id, day, pos FROM plan_items WHERE place_id GLOB 'p[0-9]*'").all();
  db.exec('BEGIN');
  try {
    db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES ('removed_builtin_backup', ?)").run(JSON.stringify({ at: new Date().toISOString(), votes, plan }));
    db.exec("DELETE FROM votes WHERE place_id GLOB 'p[0-9]*'");
    db.exec("DELETE FROM plan_items WHERE place_id GLOB 'p[0-9]*'");
    db.exec("INSERT OR REPLACE INTO kv (k, v) VALUES ('builtin_removed', '1')");
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  console.log('removed builtin collection votes:', votes.length, 'plan items:', plan.length);
}
// 目前看得到、可以投票/排行程的地點 id：啟用中 Sheet 裡還在的列
function visiblePlaceIds() {
  const set = new Set();
  for (const r of db.prepare(`SELECT i.id FROM items i JOIN pages p ON p.id = i.page_id JOIN sheets s ON s.id = p.sheet_id
    WHERE i.active = 1 AND p.status != 'missing' AND s.active = 1`).all()) set.add('i' + r.id);
  return set;
}

// ---------- 密碼 ----------
function hashPw(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64);
  return 'scrypt$' + salt.toString('hex') + '$' + key.toString('hex');
}
function checkPw(pw, stored) {
  const [, saltHex, keyHex] = String(stored).split('$');
  if (!saltHex || !keyHex) return false;
  const key = crypto.scryptSync(pw, Buffer.from(saltHex, 'hex'), 64);
  const want = Buffer.from(keyHex, 'hex');
  return want.length === key.length && crypto.timingSafeEqual(key, want);
}

// ---------- session ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
// 經過 HTTPS 反向代理（Caddy / Cloudflare）時加上 Secure；區網 http 測試時不加，才能登入
function sessionCookie(req, token, maxAgeSec) {
  const https = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
  return `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}` + (https ? '; Secure' : '');
}
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)')
    .run(token, userId, Date.now() + SESSION_DAYS * 86400e3);
  return token;
}
function currentUser(req) {
  const token = parseCookies(req).sid;
  if (!token) return null;
  const row = db.prepare(`SELECT u.id, u.username, u.display_name, u.role, s.expires_at FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); return null; }
  const isAdmin = ADMIN_USERS.includes(row.username.toLowerCase()) || row.role === 'admin';
  return { id: row.id, username: row.username, displayName: row.display_name, token,
           role: isAdmin ? 'admin' : row.role, isAdmin };
}
// 所有權限判斷集中在這裡。目前只有管理者能貼 Sheet 連結、管理成員；所有登入者都能投票、編輯行程。
// 之後要加「會員」「被邀請人」：只改這個函式（依 u.role 判斷，需要時用 resource.added_by 判斷是不是自己加的 Sheet），
// 路由和前端不用動——前端只看 /api/me 回傳的 perms。
function can(u, action, resource) {
  if (!u) return false;
  switch (action) {
    case 'vote':
    case 'plan:edit':
    case 'sheet:sync':
      return true;
    case 'sheet:add':
    case 'sheet:remove':      // resource = sheets 那一列（含 added_by），目前不看，之後可放寬成「自己加的」
    case 'admin:users':
      return u.isAdmin;
    default:
      return false;
  }
}
function perms(u) { return { addSheet: can(u, 'sheet:add'), editPlan: can(u, 'plan:edit') }; }
function publicUser(u) { return u ? { username: u.username, displayName: u.displayName, isAdmin: u.isAdmin, role: u.role, perms: perms(u) } : null; }

// ---------- 簡單防暴力登入 ----------
const attempts = new Map(); // ip -> {n, until}
function tooMany(ip) {
  const a = attempts.get(ip);
  return a && a.n >= 10 && a.until > Date.now();
}
function fail(ip) {
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (a.until < Date.now()) { a.n = 0; }
  a.n++; a.until = Date.now() + 10 * 60e3;
  attempts.set(ip, a);
}

// ---------- 投票 ----------
function tally() {
  const rows = db.prepare(`SELECT v.place_id, u.display_name, u.id FROM votes v JOIN users u ON u.id = v.user_id
    WHERE v.trip = ? ORDER BY v.created_at`).all(TRIP);
  const counts = {}, byUser = new Map();
  for (const r of rows) {
    counts[r.place_id] = (counts[r.place_id] || 0) + 1;
    if (!byUser.has(r.id)) byUser.set(r.id, { nickname: r.display_name, placeIds: [] });
    byUser.get(r.id).placeIds.push(r.place_id);
  }
  return { counts, voters: [...byUser.values()] };
}
function myVotes(userId) {
  return db.prepare('SELECT place_id FROM votes WHERE trip = ? AND user_id = ?').all(TRIP, userId).map(r => r.place_id);
}

// ---------- Google 服務帳號（讀取 Muse 分享的 Sheet）----------
// 金鑰（JSON）依序找：GOOGLE_SA_JSON（原文或 base64）→ GOOGLE_SA_KEY_FILE → data/google-sa.json。金鑰不進 repo。
let saCache = { src: '', key: null };
function loadServiceAccount() {
  try {
    let raw = process.env.GOOGLE_SA_JSON || '', src = 'env';
    if (!raw) {
      const file = process.env.GOOGLE_SA_KEY_FILE || path.join(DATA_DIR, 'google-sa.json');
      const st = fs.statSync(file);
      src = file + ':' + st.mtimeMs;
      if (saCache.src === src) return saCache.key;
      raw = fs.readFileSync(file, 'utf8');
    } else if (saCache.src === 'env:' + raw.length) return saCache.key;
    else src = 'env:' + raw.length;
    if (!raw.trim().startsWith('{')) raw = Buffer.from(raw, 'base64').toString('utf8');
    const j = JSON.parse(raw);
    const key = (j.client_email && j.private_key) ? { email: String(j.client_email), privateKey: String(j.private_key) } : null;
    saCache = { src, key };
    return key;
  } catch { return null; }
}
const b64url = b => Buffer.from(b).toString('base64url');
let tokenCache = { token: '', exp: 0, email: '' };
async function googleToken(sa) {
  if (tokenCache.token && tokenCache.exp > Date.now() + 60e3 && tokenCache.email === sa.email) return tokenCache.token;
  const iat = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: sa.email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(head + '.' + claim), sa.privateKey).toString('base64url');
  const r = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }),
    signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new SyncError('Google 登入失敗（' + (j.error_description || j.error || r.status) + '）。請檢查服務帳號金鑰檔是否正確、是否被停用。');
  tokenCache = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000, email: sa.email };
  return tokenCache.token;
}
class SyncError extends Error {}
async function sheetsGet(sa, urlPath) {
  const token = await googleToken(sa);
  const r = await fetch(GOOGLE_API_BASE + urlPath, { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(30000) });
  const j = await r.json().catch(() => ({}));
  if (r.ok) return j;
  const e = j.error || {};
  const reason = JSON.stringify(e.details || '');
  if (r.status === 403 && /SERVICE_DISABLED|accessNotConfigured/.test(reason + (e.message || '')))
    throw new SyncError('Google Cloud 專案還沒啟用「Google Sheets API」，請到 Google Cloud 主控台啟用後再試。');
  if (r.status === 403 || r.status === 404)
    throw new SyncError('讀不到這份 Sheet：請確認已用「檢視者」權限分享給 ' + sa.email + '，而且連結是對的。');
  if (r.status === 429) throw new SyncError('Google 要求稍後再試（太頻繁），請幾分鐘後再同步。');
  throw new SyncError('Google 回應錯誤（' + r.status + '）' + (e.message ? '：' + String(e.message).slice(0, 120) : ''));
}
function parseSpreadsheetId(input) {
  const t = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{25,}$/.test(t)) return t;
  let u; try { u = new URL(t); } catch { return null; }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return null;
  const m = u.pathname.match(/^\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
  return m ? m[1] : null;
}

// ---------- Sheet → 投票頁同步 ----------
// 每張工作表第 1 列是表頭，必須包含這些欄位（順序不拘，多的欄位忽略）
const REQUIRED_HEADERS = ['id', '店名', '地址', '重點摘要', '標籤', '貼文網址', '更新時間'];
const clip = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
function cleanUrl(v) {
  const t = String(v || '').trim();
  try { const u = new URL(t); return (u.protocol === 'https:' || u.protocol === 'http:') ? u.href.slice(0, 500) : ''; } catch { return ''; }
}
// 「貼文網址」一格可以放多個連結（換行、空白或逗號分隔）：同一個地點出現在多支影片時用。以換行存。
function cleanUrls(v) {
  const out = [];
  for (const t of String(v || '').split(/[\s,，;；]+/)) { const u = cleanUrl(t); if (u && !out.includes(u)) out.push(u); }
  return out.slice(0, 6);
}
// 「貼文標題」一格可以放多個標題，用換行分隔，順序要和貼文網址一一對應
function cleanTitles(v, n) {
  const arr = String(v || '').split(/\r?\n/).map(t => clip(t, 100));
  while (arr.length < n) arr.push('');
  return arr.slice(0, n);
}
// 比對「可能是同一個地點」用：全形半形統一、去掉空白與標點、轉小寫
function dupKey(name, address) {
  const norm = t => String(t || '').normalize('NFKC').toLowerCase().replace(/[\s·・.,，。、\-—_()（）「」『』"'’]/g, '');
  return norm(name) + '|' + norm(address).replace(/^(臺|台)灣/, '').replace(/^臺/, '台');
}
function cleanTags(v) {
  const seen = new Set();
  for (const t of String(v || '').split(/[,，、;；\n]/)) { const x = clip(t, 20); if (x) seen.add(x); }
  return [...seen].slice(0, 12).join(',');
}
// 把一張工作表的儲存格轉成地點；表頭不符回傳 {error}
function parseTab(values) {
  const rows = values || [];
  if (!rows.length) return { error: '這張工作表是空的，第 1 列要放表頭：' + REQUIRED_HEADERS.join('、') };
  const idx = {};
  rows[0].forEach((h, i) => { const k = String(h || '').trim().toLowerCase(); if (k && !(k in idx)) idx[k] = i; });
  const missing = REQUIRED_HEADERS.filter(h => !(h.toLowerCase() in idx));
  if (missing.length) return { error: '表頭缺少欄位：' + missing.join('、') + '（第 1 列必須有：' + REQUIRED_HEADERS.join('、') + '）' };
  const cell = (row, h) => row[idx[h.toLowerCase()]];
  const items = new Map(); let skipped = 0, dup = 0;
  for (const row of rows.slice(1)) {
    if (!row || !row.some(c => String(c || '').trim())) continue;     // 空列
    const key = clip(cell(row, 'id'), 100), name = clip(cell(row, '店名'), 100);
    if (!key || !name) { skipped++; continue; }
    if (items.has(key)) dup++;
    const urls = cleanUrls(cell(row, '貼文網址'));
    items.set(key, { key, name, address: clip(cell(row, '地址'), 200), summary: clip(cell(row, '重點摘要'), 1000), tags: cleanTags(cell(row, '標籤')),
      postUrl: urls.join('\n'), postTitle: ('貼文標題' in idx ? cleanTitles(cell(row, '貼文標題'), urls.length).join('\n') : ''), updated: clip(cell(row, '更新時間'), 40) });
  }
  // 店名＋地址幾乎一樣的列＝可能重複的地點（不自動合併，只提醒，合併要由 Muse 改表格）
  const groups = new Map();
  for (const it of items.values()) { const k = dupKey(it.name, it.address); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); }
  const likely = [...groups.values()].filter(g => g.length > 1);
  const dupText = likely.length ? '可能重複的地點 ' + likely.length + ' 組：' + likely.slice(0, 5).map(g => g.map(i => i.name + '(' + i.key + ')').join(' = ')).join('、') + (likely.length > 5 ? ' …' : '') : '';
  const warn = [skipped && skipped + ' 列缺 id 或店名，已略過', dup && dup + ' 列 id 重複，只留最後一列', dupText].filter(Boolean).join('；');
  return { items: [...items.values()], warn, dupGroups: likely.length };
}

async function syncSheet(sheet, sa) {
  const sid = encodeURIComponent(sheet.spreadsheet_id);
  const meta = await sheetsGet(sa, `/v4/spreadsheets/${sid}?fields=properties.title,sheets.properties(sheetId,title,index,hidden,sheetType)`);
  const tabs = (meta.sheets || []).map(s => s.properties)
    .filter(p => p && !p.hidden && (!p.sheetType || p.sheetType === 'GRID') && !String(p.title).startsWith('_'))
    .sort((a, b) => a.index - b.index);
  if (tabs.length > MAX_TABS) throw new SyncError(`這份 Sheet 有 ${tabs.length} 張工作表，超過上限 ${MAX_TABS}。`);
  let parsed = [];
  if (tabs.length) {
    const qs = tabs.map(t => 'ranges=' + encodeURIComponent(`'${String(t.title).replace(/'/g, "''")}'!A1:Z${MAX_ROWS + 1}`)).join('&');
    const data = await sheetsGet(sa, `/v4/spreadsheets/${sid}/values:batchGet?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE&${qs}`);
    const vr = data.valueRanges || [];
    parsed = tabs.map((t, i) => ({ tab: t, ...parseTab((vr[i] || {}).values) }));
  }
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE sheets SET title = ? WHERE id = ?').run(clip(meta.properties && meta.properties.title, 200), sheet.id);
    const seenGids = [];
    for (const p of parsed) {
      const t = p.tab; seenGids.push(t.sheetId);
      const title = clip(t.title, 100);
      db.prepare(`INSERT INTO pages (sheet_id, gid, title, position, status) VALUES (?, ?, ?, ?, 'ok')
        ON CONFLICT(sheet_id, gid) DO UPDATE SET title = excluded.title, position = excluded.position`).run(sheet.id, t.sheetId, title, t.index);
      const page = db.prepare('SELECT id FROM pages WHERE sheet_id = ? AND gid = ?').get(sheet.id, t.sheetId);
      if (p.error) {   // 表頭不對：不匯入，保留舊資料，頁面顯示錯誤
        db.prepare("UPDATE pages SET status = 'error', error = ?, warn = NULL WHERE id = ?").run(p.error, page.id);
        continue;
      }
      db.prepare("UPDATE pages SET status = 'ok', error = NULL, warn = ? WHERE id = ?").run(p.warn || null, page.id);
      db.prepare('UPDATE items SET active = 0 WHERE page_id = ?').run(page.id);
      const up = db.prepare(`INSERT INTO items (page_id, item_key, name, address, summary, tags, post_url, post_title, sheet_updated, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(page_id, item_key) DO UPDATE SET name = excluded.name, address = excluded.address, summary = excluded.summary,
        tags = excluded.tags, post_url = excluded.post_url, post_title = excluded.post_title, sheet_updated = excluded.sheet_updated, active = 1`);
      for (const it of p.items) up.run(page.id, it.key, it.name, it.address, it.summary, it.tags, it.postUrl, it.postTitle, it.updated);
    }
    // 這次沒出現的工作表（被刪掉、隱藏、改成 _ 開頭）：頁面隱藏，票保留，回來時還在
    const gone = db.prepare('SELECT id, gid FROM pages WHERE sheet_id = ?').all(sheet.id).filter(r => !seenGids.includes(r.gid));
    for (const g of gone) db.prepare("UPDATE pages SET status = 'missing' WHERE id = ?").run(g.id);
    db.prepare('UPDATE sheets SET last_synced_at = ?, last_attempt_at = ?, last_error = NULL WHERE id = ?').run(Date.now(), Date.now(), sheet.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

let syncRunning = null, lastSyncStart = 0;
// 同步全部啟用中的 Sheet。force=false（手動按鈕）時，太頻繁就直接回傳目前狀態
async function syncAll(manual) {
  if (syncRunning) return syncRunning;
  if (manual && Date.now() - lastSyncStart < SYNC_COOLDOWN_MS) return;
  const sa = loadServiceAccount();
  if (!sa) return;
  lastSyncStart = Date.now();
  syncRunning = (async () => {
    for (const sheet of db.prepare('SELECT * FROM sheets WHERE active = 1 ORDER BY id').all()) {
      try { await syncSheet(sheet, sa); }
      catch (e) {
        const msg = e instanceof SyncError ? e.message : '同步失敗：' + (e && e.message ? e.message : e);
        if (!(e instanceof SyncError)) console.error('sync error', sheet.spreadsheet_id, e);
        db.prepare('UPDATE sheets SET last_attempt_at = ?, last_error = ? WHERE id = ?').run(Date.now(), msg.slice(0, 300), sheet.id);
      }
    }
  })().finally(() => { syncRunning = null; });
  return syncRunning;
}

const mapUrl = (name, address) => 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent((name + ' ' + address).trim());
function catalog() {
  const sheets = db.prepare(`SELECT s.id, s.spreadsheet_id AS spreadsheetId, s.title, s.last_synced_at AS lastSyncedAt, s.last_attempt_at AS lastAttemptAt, s.last_error AS lastError,
    u.display_name AS addedBy FROM sheets s LEFT JOIN users u ON u.id = s.added_by WHERE s.active = 1 ORDER BY s.id`).all()
    .map(s => ({ ...s, url: 'https://docs.google.com/spreadsheets/d/' + s.spreadsheetId }));
  const pages = db.prepare(`SELECT p.id, p.sheet_id AS sheetId, p.title, p.status, p.error, p.warn FROM pages p JOIN sheets s ON s.id = p.sheet_id
    WHERE s.active = 1 AND p.status != 'missing' ORDER BY s.id, p.position`).all();
  const itemsBy = new Map();
  for (const r of db.prepare(`SELECT i.id, i.page_id AS pageId, i.name, i.address, i.summary, i.tags, i.post_url AS postUrl, i.post_title AS postTitle, i.sheet_updated AS updated
    FROM items i JOIN pages p ON p.id = i.page_id JOIN sheets s ON s.id = p.sheet_id WHERE i.active = 1 AND p.status != 'missing' AND s.active = 1 ORDER BY i.id`).all()) {
    if (!itemsBy.has(r.pageId)) itemsBy.set(r.pageId, []);
    const postUrls = r.postUrl ? r.postUrl.split('\n') : [];
    const titles = (r.postTitle || '').split('\n');
    itemsBy.get(r.pageId).push({ id: 'i' + r.id, name: r.name, address: r.address, summary: r.summary, tags: r.tags ? r.tags.split(',') : [],
      postUrl: postUrls[0] || '', postTitle: titles[0] || '', postUrls, postTitles: postUrls.map((_, i) => titles[i] || ''),
      mapUrl: mapUrl(r.name, r.address), updated: r.updated });
  }
  const synced = sheets.map(s => s.lastSyncedAt).filter(Boolean);
  return {
    pages: pages.map(p => ({ id: 's' + p.id, sheetId: p.sheetId, title: p.title, status: p.status, error: p.error, warn: p.warn, items: itemsBy.get(p.id) || [] })),
    sheets,
    sync: { configured: !!loadServiceAccount(), running: !!syncRunning, lastSyncAt: synced.length ? Math.max(...synced) : null, intervalMs: SYNC_INTERVAL_MS },
  };
}

// ---------- 行程（所有登入者共同編輯）----------
function planState() {
  const days = Number((db.prepare("SELECT v FROM kv WHERE k = 'plan_days'").get() || {}).v) || 3;
  const items = db.prepare(`SELECT p.place_id AS placeId, p.day, p.pos, u.display_name AS updatedBy FROM plan_items p
    LEFT JOIN users u ON u.id = p.updated_by ORDER BY p.day, p.pos`).all();
  return { days, items };
}
// 把 placeId 移到第 day 天的第 index 個位置；day=null 表示移回候選池
function planMove(userId, placeId, day, index) {
  db.exec('BEGIN');
  try {
    const old = db.prepare('SELECT day FROM plan_items WHERE place_id = ?').get(placeId);
    db.prepare('DELETE FROM plan_items WHERE place_id = ?').run(placeId);
    const renumber = d => {
      db.prepare('SELECT place_id FROM plan_items WHERE day = ? ORDER BY pos').all(d)
        .forEach((r, i) => db.prepare('UPDATE plan_items SET pos = ? WHERE place_id = ?').run(i, r.place_id));
    };
    if (day != null) {
      const list = db.prepare('SELECT place_id FROM plan_items WHERE day = ? ORDER BY pos').all(day).map(r => r.place_id);
      const at = Number.isInteger(index) ? Math.max(0, Math.min(index, list.length)) : list.length;
      list.splice(at, 0, placeId);
      db.prepare('INSERT INTO plan_items (place_id, day, pos, updated_by) VALUES (?, ?, 0, ?)').run(placeId, day, userId);
      list.forEach((id, i) => db.prepare('UPDATE plan_items SET pos = ? WHERE place_id = ?').run(i, id));
    }
    if (old && old.day !== day) renumber(old.day);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- HTTP 工具 ----------
function send(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 64 * 1024) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res) {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

// ---------- 路由 ----------
async function api(req, res, url) {
  const route = req.method + ' ' + url.pathname;
  const ip = clientIp(req);
  // 寫入請求只接受同源（防 CSRF）
  if (req.method !== 'GET') {
    const origin = req.headers.origin;
    if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { ok: false, error: '來源不符' });
  }

  if (route === 'GET /api/me') {
    const u = currentUser(req);
    return send(res, 200, { ok: true, user: publicUser(u), myVotes: u ? myVotes(u.id) : [], inviteRequired: !!INVITE_CODE, registrationClosed: REGISTRATION_CLOSED });
  }

  if (route === 'POST /api/register') {
    if (tooMany(ip)) return send(res, 429, { ok: false, error: '嘗試太多次，請 10 分鐘後再試' });
    const b = await readJson(req);
    const username = String(b.username || '').trim();
    const password = String(b.password || '');
    const displayName = String(b.displayName || '').trim() || username;
    if (REGISTRATION_CLOSED) return send(res, 403, { ok: false, error: '目前不開放註冊' });
    if (INVITE_CODE && String(b.invite || '').trim() !== INVITE_CODE) { fail(ip); return send(res, 400, { ok: false, error: '邀請碼不對' }); }
    if (!/^[\p{L}\p{N}_.-]{2,20}$/u.test(username)) return send(res, 400, { ok: false, error: '帳號需 2–20 字，可用中英文、數字、_ . -' });
    if (password.length < 4 || password.length > 200) return send(res, 400, { ok: false, error: '密碼至少 4 個字' });
    if (displayName.length > 20) return send(res, 400, { ok: false, error: '暱稱最多 20 字' });
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) return send(res, 409, { ok: false, error: '這個帳號已經有人用了' });
    const info = db.prepare('INSERT INTO users (username, display_name, pw_hash) VALUES (?, ?, ?)').run(username, displayName, hashPw(password));
    const token = createSession(Number(info.lastInsertRowid));
    const u = currentUser({ headers: { cookie: 'sid=' + token } });
    return send(res, 200, { ok: true, user: publicUser(u), myVotes: [] }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }

  if (route === 'POST /api/login') {
    if (tooMany(ip)) return send(res, 429, { ok: false, error: '嘗試太多次，請 10 分鐘後再試' });
    const b = await readJson(req);
    const row = db.prepare('SELECT id, pw_hash FROM users WHERE username = ?').get(String(b.username || '').trim());
    if (!row || !checkPw(String(b.password || ''), row.pw_hash)) { fail(ip); return send(res, 401, { ok: false, error: '帳號或密碼錯誤' }); }
    const token = createSession(row.id);
    const u = currentUser({ headers: { cookie: 'sid=' + token } });
    return send(res, 200, { ok: true, user: publicUser(u), myVotes: myVotes(u.id) }, { 'Set-Cookie': sessionCookie(req, token, SESSION_DAYS * 86400) });
  }

  if (route === 'POST /api/logout') {
    const u = currentUser(req);
    if (u) db.prepare('DELETE FROM sessions WHERE token = ?').run(u.token);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  if (route === 'GET /api/votes') {
    return send(res, 200, { ok: true, ...tally() });
  }

  if (route === 'PUT /api/votes') {
    const u = currentUser(req);
    if (!u) return send(res, 401, { ok: false, error: '請先登入' });
    const b = await readJson(req);
    let ids = Array.isArray(b.placeIds) ? [...new Set(b.placeIds.map(String))] : null;
    if (!ids || ids.length > 1000) return send(res, 400, { ok: false, error: '投票資料格式不對' });
    // 只動「現在看得到」的地點；被隱藏的頁面（工作表被刪掉等）的舊票原封不動
    const visible = visiblePlaceIds();
    ids = ids.filter(id => visible.has(id));
    db.exec('BEGIN');
    try {
      const mine = db.prepare('SELECT place_id FROM votes WHERE trip = ? AND user_id = ?').all(TRIP, u.id).map(r => r.place_id);
      const del = db.prepare('DELETE FROM votes WHERE trip = ? AND user_id = ? AND place_id = ?');
      for (const id of mine) if (visible.has(id)) del.run(TRIP, u.id, id);
      const ins = db.prepare('INSERT INTO votes (trip, user_id, place_id) VALUES (?, ?, ?)');
      for (const id of ids) ins.run(TRIP, u.id, id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true, myVotes: myVotes(u.id), ...tally() });
  }

  if (route === 'POST /api/password') {
    const u = currentUser(req);
    if (!u) return send(res, 401, { ok: false, error: '請先登入' });
    const b = await readJson(req);
    const row = db.prepare('SELECT pw_hash FROM users WHERE id = ?').get(u.id);
    if (!checkPw(String(b.oldPassword || ''), row.pw_hash)) return send(res, 401, { ok: false, error: '舊密碼不對' });
    const np = String(b.newPassword || '');
    if (np.length < 4) return send(res, 400, { ok: false, error: '新密碼至少 4 個字' });
    db.prepare('UPDATE users SET pw_hash = ? WHERE id = ?').run(hashPw(np), u.id);
    return send(res, 200, { ok: true });
  }

  // 管理者：列出成員、重設某人密碼（朋友忘記密碼時用）
  if (route === 'GET /api/admin/users' || route === 'POST /api/admin/reset-password') {
    const u = currentUser(req);
    if (!can(u, 'admin:users')) return send(res, 403, { ok: false, error: '只有管理者可以用' });
    if (req.method === 'GET') {
      return send(res, 200, { ok: true, users: db.prepare('SELECT username, display_name AS displayName, created_at AS createdAt FROM users ORDER BY id').all() });
    }
    const b = await readJson(req);
    const np = String(b.newPassword || '');
    if (np.length < 4) return send(res, 400, { ok: false, error: '新密碼至少 4 個字' });
    const r = db.prepare('UPDATE users SET pw_hash = ? WHERE username = ?').run(hashPw(np), String(b.username || ''));
    if (!r.changes) return send(res, 404, { ok: false, error: '找不到這個帳號' });
    return send(res, 200, { ok: true });
  }

  // ----- Muse 的 Google Sheet 同步 -----
  if (route === 'GET /api/sheets/config') {
    const u = currentUser(req);
    if (!u) return send(res, 401, { ok: false, error: '請先登入' });
    const sa = loadServiceAccount();
    return send(res, 200, { ok: true, configured: !!sa, serviceAccountEmail: sa ? sa.email : null });
  }
  if (route === 'GET /api/catalog') {          // Sheet 地點要登入才看得到（內建收藏本來就在公開頁面裡）
    const u = currentUser(req);
    if (!u) return send(res, 401, { ok: false, error: '請先登入' });
    return send(res, 200, { ok: true, ...catalog() });
  }
  if (route === 'POST /api/sync') {
    const u = currentUser(req);
    if (!can(u, 'sheet:sync')) return send(res, 401, { ok: false, error: '請先登入' });
    if (!loadServiceAccount()) return send(res, 400, { ok: false, error: '網站還沒設定 Google 服務帳號金鑰（見 docs/google-service-account.md）' });
    await syncAll(true);
    return send(res, 200, { ok: true, ...catalog() });
  }
  if (route === 'POST /api/sheets') {
    const u = currentUser(req);
    if (!can(u, 'sheet:add')) return send(res, u ? 403 : 401, { ok: false, error: u ? '目前只有管理者可以加入 Sheet' : '請先登入' });
    const sa = loadServiceAccount();
    if (!sa) return send(res, 400, { ok: false, error: '網站還沒設定 Google 服務帳號金鑰（見 docs/google-service-account.md）' });
    const b = await readJson(req);
    const sid = parseSpreadsheetId(b.url);
    if (!sid) return send(res, 400, { ok: false, error: '這不是 Google 試算表連結（要像 https://docs.google.com/spreadsheets/d/… ）' });
    let sheet = db.prepare('SELECT * FROM sheets WHERE spreadsheet_id = ?').get(sid);
    const isNew = !sheet;
    if (isNew) {
      const info = db.prepare('INSERT INTO sheets (spreadsheet_id, added_by) VALUES (?, ?)').run(sid, u.id);
      sheet = db.prepare('SELECT * FROM sheets WHERE id = ?').get(Number(info.lastInsertRowid));
    } else if (!sheet.active) {
      db.prepare('UPDATE sheets SET active = 1 WHERE id = ?').run(sheet.id);
    }
    try { await syncSheet(sheet, sa); }
    catch (e) {
      const msg = e instanceof SyncError ? e.message : '同步失敗，請稍後再試';
      if (!(e instanceof SyncError)) console.error('add sheet error', e);
      if (isNew) db.prepare('DELETE FROM sheets WHERE id = ?').run(sheet.id);
      else db.prepare('UPDATE sheets SET last_attempt_at = ?, last_error = ? WHERE id = ?').run(Date.now(), msg, sheet.id);
      return send(res, 400, { ok: false, error: msg });
    }
    return send(res, 200, { ok: true, ...catalog() });
  }
  if (route === 'POST /api/sheets/remove') {     // 停用：頁面隱藏，資料與票保留；重新貼同一個連結會恢復
    const u = currentUser(req);
    const b = await readJson(req);
    const sheet = db.prepare('SELECT * FROM sheets WHERE id = ?').get(Number(b.id));
    if (!can(u, 'sheet:remove', sheet)) return send(res, u ? 403 : 401, { ok: false, error: u ? '目前只有管理者可以移除 Sheet' : '請先登入' });
    if (!sheet) return send(res, 404, { ok: false, error: '找不到這份 Sheet' });
    db.prepare('UPDATE sheets SET active = 0 WHERE id = ?').run(sheet.id);
    return send(res, 200, { ok: true, ...catalog() });
  }

  // ----- 行程 -----
  if (route === 'GET /api/plan') return send(res, 200, { ok: true, ...planState() });
  if (route === 'POST /api/plan/move') {
    const u = currentUser(req);
    if (!can(u, 'plan:edit')) return send(res, 401, { ok: false, error: '請先登入' });
    const b = await readJson(req);
    const placeId = String(b.placeId || '');
    const day = b.day == null ? null : Number(b.day);
    const { days } = planState();
    if (day !== null && !(Number.isInteger(day) && day >= 1 && day <= days)) return send(res, 400, { ok: false, error: '沒有這一天' });
    if (!visiblePlaceIds().has(placeId) && !db.prepare('SELECT 1 FROM plan_items WHERE place_id = ?').get(placeId)) return send(res, 400, { ok: false, error: '找不到這個地點' });
    planMove(u.id, placeId, day, b.index == null ? undefined : Number(b.index));
    return send(res, 200, { ok: true, ...planState() });
  }
  if (route === 'POST /api/plan/days') {
    const u = currentUser(req);
    if (!can(u, 'plan:edit')) return send(res, 401, { ok: false, error: '請先登入' });
    const b = await readJson(req);
    const n = Number(b.days);
    if (!Number.isInteger(n) || n < 1 || n > 14) return send(res, 400, { ok: false, error: '天數要在 1–14 之間' });
    const last = (db.prepare('SELECT MAX(day) AS d FROM plan_items').get() || {}).d || 0;
    if (n < last) return send(res, 400, { ok: false, error: '第 ' + last + ' 天還有行程，先把它們移走再減少天數' });
    db.prepare("INSERT INTO kv (k, v) VALUES ('plan_days', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(String(n));
    return send(res, 200, { ok: true, ...planState() });
  }

  if (route === 'GET /api/health') return send(res, 200, { ok: true });
  return send(res, 404, { ok: false, error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    return serveStatic(req, res);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { ok: false, error: '伺服器出錯了，請再試一次' });
  }
});

// 每小時同步一次 Sheet（啟動 5 秒後也跑一次）
setInterval(() => { syncAll(false).catch(e => console.error('auto sync', e)); }, SYNC_INTERVAL_MS).unref();
setTimeout(() => { syncAll(false).catch(e => console.error('first sync', e)); }, 5000).unref();
// 每小時清過期 session
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600e3).unref();

server.listen(PORT, () => console.log(`listening on :${PORT}  invite=${INVITE_CODE ? 'on' : 'off'}  admins=${ADMIN_USERS.join(',') || '-'}`));
