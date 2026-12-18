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
`);

// 只接受頁面上真的存在的地點 id（從 index.html 的 DATA 讀出）
const VALID_PLACES = (() => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const m = html.match(/var DATA = (\{.*\});\s*$/m);
  if (!m) return null;
  try { return new Set(JSON.parse(m[1]).places.map(p => p.id)); } catch { return null; }
})();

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
  const row = db.prepare(`SELECT u.id, u.username, u.display_name, s.expires_at FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token);
  if (!row) return null;
  if (row.expires_at < Date.now()) { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); return null; }
  return { id: row.id, username: row.username, displayName: row.display_name, token,
           isAdmin: ADMIN_USERS.includes(row.username.toLowerCase()) };
}
function publicUser(u) { return u ? { username: u.username, displayName: u.displayName, isAdmin: u.isAdmin } : null; }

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
    if (!ids || ids.length > 500) return send(res, 400, { ok: false, error: '投票資料格式不對' });
    if (VALID_PLACES) ids = ids.filter(id => VALID_PLACES.has(id));
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM votes WHERE trip = ? AND user_id = ?').run(TRIP, u.id);
      const ins = db.prepare('INSERT INTO votes (trip, user_id, place_id) VALUES (?, ?, ?)');
      for (const id of ids) ins.run(TRIP, u.id, id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true, myVotes: ids, ...tally() });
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
    if (!u || !u.isAdmin) return send(res, 403, { ok: false, error: '只有管理者可以用' });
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

// 每小時清過期 session
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()), 3600e3).unref();

server.listen(PORT, () => console.log(`listening on :${PORT}  invite=${INVITE_CODE ? 'on' : 'off'}  admins=${ADMIN_USERS.join(',') || '-'}`));
