// node --test test/   （零套件；開一個暫時的資料庫跑真的 server.js）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createHash } = require('node:crypto');
const http = require('node:http');

const PORT = 3900 + (process.pid % 500);
const BASE = 'http://127.0.0.1:' + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-'));
let server, mock;
const mockCalls = { geocode: [], route: 0, valhalla: [] };   // route = 備援 OSRM 被呼叫的次數

async function call(method, url, { cookie, token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (cookie) h.cookie = cookie;
  if (token) Object.assign(h, { authorization: 'Bearer ' + token, 'x-forwarded-proto': headers['x-forwarded-proto'] || 'https' });
  if (body) h['content-type'] = 'application/json';
  const r = await fetch(BASE + url, { method, headers: h, body: body && JSON.stringify(body) });
  return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], ...(await r.json()) };
}
const sql = (q, ...a) => { const db = new DatabaseSync(path.join(dir, 'app.db')); db.exec('PRAGMA busy_timeout = 3000'); db.prepare(q).run(...a); db.close(); };

test.before(async () => {
  // 假的地址查詢與路線服務（路程估算用）：店3 查不到，其餘固定座標，路線固定 5 公里 / 10 分鐘
  mock = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/search') {
      const q = u.searchParams.get('q');
      mockCalls.geocode.push(q);
      if (q.includes('壞掉')) { res.statusCode = 503; return res.end('{}'); }
      res.end(JSON.stringify(q.includes('店3') || q.includes('3樓') ? [] : [{ lat: q.includes('店2') ? '22.99' : '22.97', lon: '120.20' }]));
    } else if (u.pathname === '/route') {       // 假的 Valhalla：固定 5 公里 / 10 分鐘；起點緯度 22.5 就回 503，用來測備援
      const j = JSON.parse(u.searchParams.get('json'));
      mockCalls.valhalla.push({ costing: j.costing, client: req.headers['x-client-id'] });
      if (j.locations[0].lat === 22.5) { res.statusCode = 503; return res.end('{}'); }
      res.end(JSON.stringify({ trip: { summary: { length: 5, time: 600 } } }));
    } else if (u.pathname.startsWith('/route/v1/driving/')) {
      mockCalls.route++;
      res.end(JSON.stringify({ code: 'Ok', routes: [{ distance: 5000, duration: 600 }] }));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const mockUrl = 'http://127.0.0.1:' + mock.address().port;
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: dir, ADMIN_USERS: 'boss', NODE_NO_WARNINGS: '1', GEOCODE_URL: mockUrl, ROUTE_URL: mockUrl, OSRM_URL: mockUrl, GEO_GAP_MS: '0' }, stdio: ['ignore', 'ignore', 'inherit'] });
  for (let i = 0; i < 100; i++) {
    try { await call('GET', '/api/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  // 放三個假地點（等同同步進來的表格）
  sql("INSERT INTO sheets (id, spreadsheet_id) VALUES (1, 'x')");
  sql("INSERT INTO pages (id, sheet_id, gid, title) VALUES (1, 1, 0, '台南')");
  for (const n of [1, 2, 3]) sql('INSERT INTO items (id, page_id, item_key, name) VALUES (?, 1, ?, ?)', n, 'k' + n, '店' + n);
});
test.after(() => { server.kill(); mock.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('AI 金鑰與行程版本', async t => {
  const reg = async name => (await call('POST', '/api/register', { body: { username: name, password: 'pass1234' } })).cookie;
  const boss = await reg('boss'), friend = await reg('friend');
  const access = (body, cookie = boss) => call('POST', '/api/admin/api-access', { cookie, body });
  const create = (cookie, extra = {}) => call('POST', '/api/tokens', { cookie, body: { name: 'bot', password: 'pass1234', ...extra } });
  let token;

  await t.test('預設全關，只有管理者能開', async () => {
    assert.equal((await create(boss)).status, 403);
    assert.equal((await access({ enabled: true }, friend)).status, 403);
    assert.equal((await access({ enabled: true })).status, 200);
    assert.equal((await create(friend)).status, 403);
    await access({ username: 'friend', enabled: true });
    assert.equal((await create(friend, { password: 'wrong' })).status, 401);
    assert.equal((await create(friend, { days: 91 })).status, 400);
    const r = await create(friend);
    assert.equal(r.status, 200);
    assert.match(r.token, /^rtt_[\w-]{43}$/);
    token = r.token;
  });

  await t.test('只能打白名單路由、要 HTTPS、不退回 cookie', async () => {
    assert.equal((await call('GET', '/api/plan/context', { token })).status, 200);
    for (const [m, u] of [['GET', '/api/me'], ['GET', '/api/catalog'], ['PUT', '/api/votes'], ['POST', '/api/tokens'], ['POST', '/api/password'], ['GET', '/api/admin/users'], ['POST', '/api/plan/restore'], ['POST', '/api/plan/move']])
      assert.equal((await call(m, u, { token })).status, 403, m + ' ' + u);
    assert.equal((await call('GET', '/api/plan/context', { token, headers: { 'x-forwarded-proto': 'http' } })).status, 403);
    assert.equal((await call('GET', '/api/plan/context', { token: 'rtt_nope', cookie: boss })).status, 401);
  });

  await t.test('版本衝突、dryRun、整份寫入、還原', async () => {
    await call('POST', '/api/plan/move', { cookie: boss, body: { placeId: 'i1', day: 1 } });
    const ctx = await call('GET', '/api/plan/context', { token });
    assert.deepEqual(ctx.days, [['i1'], [], []]);
    const put = body => call('PUT', '/api/plan', { token, body });
    assert.equal((await put({ days: [['i2']] })).status, 400);
    assert.equal((await put({ rev: ctx.rev - 1, days: [['i2']] })).status, 409);
    assert.equal((await put({ rev: ctx.rev, days: [['i2', 'i2']] })).status, 400);
    assert.equal((await put({ rev: ctx.rev, days: [['i99']] })).status, 400);
    const dry = await put({ rev: ctx.rev, days: [['i2'], ['i3']], dryRun: true });
    assert.equal(dry.diff.added.length, 2);
    assert.equal((await call('GET', '/api/plan', { cookie: boss })).rev, ctx.rev);
    assert.equal((await put({ rev: ctx.rev, days: [['i2'], ['i3']] })).status, 200);
    const { versions } = await call('GET', '/api/plan/versions', { cookie: boss });
    assert.equal(versions[0].via, 'bot');
    const prev = versions[1];
    const back = await call('POST', '/api/plan/restore', { cookie: boss, body: { id: prev.id } });
    assert.deepEqual(back.items.map(i => i.placeId), ['i1']);
    assert.equal(back.days, 3);
    assert.equal((await call('GET', '/api/plan/versions', { cookie: boss })).versions.length, versions.length + 1);
  });

  await t.test('撤銷、到期、關閉開關、改密碼都讓金鑰失效', async () => {
    const works = async tk => (await call('GET', '/api/plan/context', { token: tk, headers: { 'cf-connecting-ip': '10.0.0.' + Math.floor(Math.random() * 250) } })).status;
    const list = await call('GET', '/api/tokens', { cookie: friend });
    await call('POST', '/api/tokens/revoke', { cookie: friend, body: { id: list.tokens[0].id } });
    assert.equal(await works(token), 401);
    let tk = (await create(friend)).token;
    sql('UPDATE api_tokens SET expires_at = 1 WHERE revoked_at IS NULL');
    assert.equal(await works(tk), 401);
    tk = (await create(friend)).token;
    await access({ username: 'friend', enabled: false });
    assert.equal(await works(tk), 401);
    await access({ username: 'friend', enabled: true });
    assert.equal(await works(tk), 401, '重新開啟不會讓舊金鑰復活');
    tk = (await create(friend)).token;
    await call('POST', '/api/password', { cookie: friend, body: { oldPassword: 'pass1234', newPassword: 'pass1234' } });
    assert.equal(await works(tk), 401);
    tk = (await create(boss)).token;
    assert.equal(await works(tk), 200);
    await access({ enabled: false });
    assert.equal(await works(tk), 401);
  });

  await t.test('亂猜金鑰只鎖來源 IP', async () => {
    await access({ enabled: true });
    const tk = (await create(boss)).token;
    const from = ip => ({ headers: { 'cf-connecting-ip': ip, 'x-forwarded-for': String(Math.random()) } });
    for (let i = 0; i < 10; i++) await call('GET', '/api/plan/context', { token: 'rtt_bad' + i, ...from('203.0.113.9') });
    assert.equal((await call('GET', '/api/plan/context', { token: tk, ...from('203.0.113.9') })).status, 429);
    assert.equal((await call('GET', '/api/plan/context', { token: tk, ...from('203.0.113.10') })).status, 200);
    assert.equal((await call('GET', '/api/me', { cookie: boss })).status, 200);
  });
});

test('沒登入看不到票數和行程，網頁有安全標頭', async t => {
  const reg = async name => (await call('POST', '/api/register', { body: { username: name, password: 'pass1234' } })).cookie;
  const member = await reg('member');

  await t.test('票數、行程、目錄都要登入', async () => {
    for (const u of ['/api/votes', '/api/plan', '/api/plan/context', '/api/plan/versions', '/api/catalog'])
      assert.equal((await call('GET', u)).status, 401, u);
    const votes = await call('GET', '/api/votes', { cookie: member });
    assert.equal(votes.status, 200);
    assert.ok(votes.counts && Array.isArray(votes.voters));
    assert.equal((await call('GET', '/api/plan', { cookie: member })).status, 200);
    assert.equal((await call('GET', '/api/health')).status, 200);
    // 沒登入的 /api/me 只說「沒登入」，不帶任何票
    const me = await call('GET', '/api/me');
    assert.equal(me.user, null);
    assert.deepEqual(me.myVotes, []);
  });

  await t.test('AI 金鑰仍能讀行程', async () => {
    const boss = (await call('POST', '/api/login', { body: { username: 'boss', password: 'pass1234' } })).cookie;
    await call('POST', '/api/admin/api-access', { cookie: boss, body: { enabled: true } });
    const tk = (await call('POST', '/api/tokens', { cookie: boss, body: { name: 'bot2', password: 'pass1234' } })).token;
    assert.equal((await call('GET', '/api/plan', { token: tk })).status, 200);
    assert.equal((await call('GET', '/api/plan/context', { token: tk })).status, 200);
    assert.equal((await call('GET', '/api/votes', { token: tk })).status, 403, '金鑰不能讀票數');
  });

  await t.test('安全標頭', async () => {
    const page = await fetch(BASE + '/');
    const html = await page.text();
    const h = n => page.headers.get(n);
    assert.equal(h('x-content-type-options'), 'nosniff');
    assert.equal(h('x-frame-options'), 'DENY');
    assert.equal(h('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.match(h('permissions-policy'), /camera=\(\)/);
    assert.equal(h('strict-transport-security'), null, 'http 不送 HSTS');
    const csp = h('content-security-policy');
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /frame-src https:\/\/www\.instagram\.com/);
    assert.match(csp, /font-src https:\/\/fonts\.gstatic\.com/);
    assert.match(csp, /style-src [^;]*https:\/\/fonts\.googleapis\.com/);
    assert.doesNotMatch(csp.match(/script-src [^;]*/)[0], /unsafe-inline|unsafe-eval/);
    // 頁面上每一段行內 script 都有對應的雜湊
    const inline = [...html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]);
    assert.ok(inline.length >= 1);
    for (const code of inline) assert.ok(csp.includes("'sha256-" + createHash('sha256').update(code).digest('base64') + "'"));
    assert.doesNotMatch(html, /\son[a-z]+\s*=\s*["']/i, '頁面不能有行內事件屬性，CSP 會擋掉');
    // API 也有基本標頭，走 HTTPS 才送 HSTS
    const api = await fetch(BASE + '/api/health', { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(api.headers.get('x-content-type-options'), 'nosniff');
    assert.match(api.headers.get('strict-transport-security'), /^max-age=\d+$/);
    assert.doesNotMatch(api.headers.get('strict-transport-security'), /includeSubDomains/);
  });
});

test('行程時間軸：時間、memo、交通、自訂起訖點', async t => {
  const login = async (name, pw = 'pass1234') => (await call('POST', '/api/login', { body: { username: name, password: pw } })).cookie;
  const boss = await login('boss');
  await call('POST', '/api/admin/api-access', { cookie: boss, body: { enabled: true } });
  const token = (await call('POST', '/api/tokens', { cookie: boss, body: { name: 'planner', password: 'pass1234' } })).token;
  const ctx = () => call('GET', '/api/plan/context', { token });
  const put = async (body, extra = {}) => call('PUT', '/api/plan', { token, body: { rev: (await ctx()).rev, ...body }, ...extra });
  const post = (url, body) => call('POST', '/api/plan/' + url, { cookie: boss, body });
  const stops = [{ id: 'c_hsr', name: '台南高鐵站', address: '台南市歸仁區高鐵三路', kind: 'transit' }, { id: 'c_hotel', name: '旅館', kind: 'lodging' }];

  await t.test('agent 整份寫入：stops、start/stay/memo、leg、日期、預設交通', async () => {
    const days = [[
      { id: 'c_hsr', start: '11:40', stay: 10, memo: '搭沙崙線', leg: { mode: 'taxi', minutes: 20, km: 9.5, note: '約略' } },
      { id: 'i1', memo: '先排隊', leg: { mode: 'scooter', minutes: 8, km: 2 } },
      { id: 'c_hotel', stay: 15 },
    ], ['i2']];
    const dry = await put({ days, stops, startDate: '2027-01-16', defaultMode: 'scooter', dryRun: true });
    assert.equal(dry.status, 200);
    assert.deepEqual(dry.diff.stops.added, ['c_hotel', 'c_hsr']);
    assert.ok(dry.diff.edited.some(e => e.id === 'c_hsr' && e.fields.includes('memo')));
    assert.equal(dry.diff.legs.added.length, 2);
    assert.equal((await ctx()).stops.length, 0, 'dryRun 不寫入');
    const r = await put({ days, stops, startDate: '2027-01-16', defaultMode: 'scooter' });
    assert.equal(r.status, 200);
    const c = await ctx();
    assert.equal(c.startDate, '2027-01-16');
    assert.equal(c.schedule[0].weekday, '六');
    assert.equal(c.schedule[1].weekday, '日');
    assert.equal(c.schedule[1].date, '2027-01-17');
    const [a, b, h] = c.schedule[0].items;
    assert.deepEqual([a.id, a.start, a.stay, a.memo, a.leg.mode, a.leg.minutes, a.leg.km, a.leg.source], ['c_hsr', '11:40', 10, '搭沙崙線', 'taxi', 20, 9.5, 'agent']);
    assert.deepEqual([b.id, b.leg.minutes, b.start, b.memo], ['i1', 8, null, '先排隊']);
    assert.equal(h.leg, undefined);
    assert.equal(c.days[0].length, 3);
    // 同樣的內容再送一次：沒有變更、不產生新版本
    const rev = (await ctx()).rev;
    const same = await put({ days, stops, dryRun: true });
    assert.deepEqual([same.diff.edited, same.diff.legs.added, same.diff.legs.changed, same.diff.moved], [[], [], [], []]);
    assert.equal((await ctx()).rev, rev);
  });

  await t.test('只送 id 字串＝只排順序，時間、memo、交通沿用', async () => {
    const r = await put({ days: [['c_hsr', 'i1', 'c_hotel'], ['i2']] });
    assert.equal(r.status, 200);
    const [a, b] = (await ctx()).schedule[0].items;
    assert.equal(a.memo, '搭沙崙線');
    assert.equal(b.leg.minutes, 8);
    // 物件裡只寫要改的欄位；null 清掉
    await put({ days: [[{ id: 'c_hsr', start: null }, { id: 'i1', leg: { minutes: 12 } }, 'c_hotel'], ['i2']] });
    const c = await ctx();
    assert.equal(c.schedule[0].items[0].start, null);
    assert.equal(c.schedule[0].items[0].memo, '搭沙崙線');
    assert.deepEqual([c.schedule[0].items[1].leg.mode, c.schedule[0].items[1].leg.minutes], ['scooter', 12]);
  });

  await t.test('格式不對一律 400，不會寫入', async () => {
    const bad = async (days, extra = {}) => assert.equal((await put({ days, stops, ...extra })).status, 400, JSON.stringify(days) + JSON.stringify(extra));
    await bad([[{ id: 'i1', start: '9:30' }]]);
    await bad([[{ id: 'i1', start: '25:00' }]]);
    await bad([[{ id: 'i1', stay: -5 }]]);
    await bad([[{ id: 'i1', stay: 1.5 }]]);
    await bad([[{ id: 'i1', memo: 'x'.repeat(501) }]]);
    await bad([[{ id: 'i1', memo: 5 }]]);
    await bad([[{ id: 'i1', leg: { mode: 'rocket', minutes: 5 } }, 'i2']]);
    await bad([[{ id: 'i1', leg: { mode: 'taxi' } }, 'i2']]);
    await bad([[{ id: 'i1', leg: { mode: 'taxi', minutes: 5000 } }, 'i2']]);
    await bad([[{ id: 'i1', leg: 'taxi' }, 'i2']]);
    await bad([['c_nowhere']]);
    await bad([[{ nope: 1 }]]);
    await bad([['i1']], { startDate: '2027-02-30' });
    await bad([['i1']], { defaultMode: 'rocket' });
    await bad([['i1']], { stops: [{ id: 'hotel', name: 'x' }] });
    await bad([['i1']], { stops: [{ id: 'c_x', name: '' }] });
    await bad([['i1']], { stops: [{ id: 'c_x', name: 'x', kind: 'zzz' }] });
    // 最後一站的 leg 只給警告
    const w = await put({ days: [['c_hsr', 'i1', { id: 'c_hotel', leg: { mode: 'walk', minutes: 3 } }], ['i2']], dryRun: true });
    assert.equal(w.status, 200);
    assert.equal(w.warnings.length, 1);
  });

  await t.test('網頁小動作：note、leg、stop、settings', async () => {
    assert.equal((await post('note', { placeId: 'i3', memo: 'x' })).status, 400, '沒排進行程的不能寫 memo');
    assert.equal((await post('note', { placeId: 'i1', start: '9:5' })).status, 400);
    let r = await post('note', { placeId: 'i1', start: '12:30', stay: 45 });
    assert.deepEqual(r.items.filter(i => i.placeId === 'i1').map(i => [i.start, i.stay, i.memo]), [['12:30', 45, '先排隊']]);
    r = await post('note', { placeId: 'i1', memo: '' });
    assert.equal(r.items.find(i => i.placeId === 'i1').memo, '');
    assert.equal((await post('leg', { from: 'c_hsr', to: 'c_hotel', mode: 'walk', minutes: 3 })).status, 400, '不相鄰');
    r = await post('leg', { from: 'i1', to: 'c_hotel', mode: 'walk', minutes: 6, km: 0.4, note: '走路' });
    assert.deepEqual(r.legs.find(l => l.from === 'i1'), { from: 'i1', to: 'c_hotel', mode: 'walk', minutes: 6, meters: 400, note: '走路', source: 'manual' });
    r = await post('leg', { from: 'i1', to: 'c_hotel', remove: true });
    assert.equal(r.legs.some(l => l.from === 'i1'), false);
    // 新增、改名、拿掉自訂地點
    r = await post('stop', { name: '火車站', kind: 'transit', day: 2 });
    const sid = r.stops.find(s => s.name === '火車站').id;
    assert.match(sid, /^c_[0-9a-f]{8}$/);
    assert.deepEqual(r.items.filter(i => i.day === 2).map(i => i.placeId), ['i2', sid]);
    assert.equal((await post('stop', { id: sid, name: '台南火車站', address: '中西區北門路' })).stops.find(s => s.id === sid).name, '台南火車站');
    assert.equal((await post('stop', { name: 'x' })).status, 400);
    assert.equal((await post('stop', { id: 'c_zzz', name: 'x' })).status, 404);
    r = await post('move', { placeId: sid, day: null });
    assert.equal(r.stops.some(s => s.id === sid), false, '拿出行程就刪掉');
    r = await post('settings', { startDate: '2027-02-01', defaultMode: 'taxi' });
    assert.deepEqual([r.startDate, r.defaultMode], ['2027-02-01', 'taxi']);
    assert.equal((await post('settings', { startDate: 'abc' })).status, 400);
    r = await post('settings', { startDate: '2027-01-16', defaultMode: 'scooter' });
    assert.equal((await ctx()).schedule[0].weekday, '六');
  });

  await t.test('版本：新舊格式都能列出、還原；memo 與交通跟著還原', async () => {
    await post('note', { placeId: 'i1', memo: '版本一的 memo' });
    await post('leg', { from: 'c_hsr', to: 'i1', mode: 'taxi', minutes: 22 });
    await post('versions', { label: '存檔 A' });
    const named = (await call('GET', '/api/plan/versions', { cookie: boss })).versions.find(v => v.label === '存檔 A');
    assert.deepEqual(named.days[0], ['c_hsr', 'i1', 'c_hotel']);
    assert.equal(named.stopNames.c_hsr, '台南高鐵站');
    assert.equal(named.memos, 2);
    // 改掉，再還原
    await post('note', { placeId: 'i1', memo: '改過了' });
    await post('leg', { from: 'c_hsr', to: 'i1', mode: 'walk', minutes: 99 });
    await post('move', { placeId: 'c_hotel', day: null });
    let r = await post('restore', { id: named.id });
    assert.equal(r.items.find(i => i.placeId === 'i1').memo, '版本一的 memo');
    assert.deepEqual(r.legs.find(l => l.from === 'c_hsr'), { from: 'c_hsr', to: 'i1', mode: 'taxi', minutes: 22, meters: 9500, note: '約略', source: 'manual' });
    assert.ok(r.stops.some(s => s.id === 'c_hotel'), '被刪掉的自訂地點跟著還原');
    // 舊格式（PR 13 的版本，只有順序）：能列出，還原只換順序，不動 memo
    sql("INSERT INTO plan_versions (saved_at, kind, label, data) VALUES (?, 'named', '舊格式', ?)", Date.now(), JSON.stringify([['i1', 'i2'], [], []]));
    const old = (await call('GET', '/api/plan/versions', { cookie: boss })).versions.find(v => v.label === '舊格式');
    assert.deepEqual(old.days, [['i1', 'i2'], [], []]);
    assert.equal(old.memos, 0);
    r = await post('restore', { id: old.id });
    assert.deepEqual(r.items.map(i => i.placeId), ['i1', 'i2']);
    assert.equal(r.items.find(i => i.placeId === 'i1').memo, '版本一的 memo');
    assert.equal(r.stops.length, 0);
  });

  await t.test('路程估算：只在按下去時查，結果標示估算、查不到就拒絕', async () => {
    await put({ days: [['i1', 'i2', 'i3'], []] });
    mockCalls.geocode.length = 0;
    let r = await post('estimate', { from: 'i1', to: 'i2' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.legs.find(l => l.from === 'i1'), { from: 'i1', to: 'i2', mode: 'scooter', minutes: 10, meters: 5000, note: '估算：地圖機車路線', source: 'estimate' });
    assert.deepEqual(mockCalls.valhalla, [{ costing: 'motor_scooter', client: 'reels-to-travel' }], '機車用 Valhalla 的機車模式');
    assert.equal(mockCalls.route, 0, 'Valhalla 正常就不碰備援');
    const n = mockCalls.geocode.length;
    await post('estimate', { from: 'i1', to: 'i2', mode: 'taxi' });
    assert.equal(mockCalls.geocode.length, n, '座標有快取，不重查');
    r = await post('estimate', { from: 'i2', to: 'i3' });
    assert.equal(r.status, 422);
    assert.match(r.error, /找不到「店3」/);
    r = await post('estimate', { from: 'i1', to: 'i2', mode: 'hsr' });
    assert.equal(r.status, 422);
    assert.equal((await post('estimate', { from: 'i1', to: 'i3' })).status, 400, '不相鄰');
    // 帶樓層的地址：完整地址查不到，放寬成去掉樓層的地址就查得到
    const putc = async body => call('PUT', '/api/plan', { cookie: boss, body: { rev: (await call('GET', '/api/plan', { cookie: boss })).rev, ...body } });   // 用 cookie，免得金鑰撞到每分鐘 60 次的上限
    r = await putc({ days: [['i1', 'c_fl', 'c_bad'], []], stops: [{ id: 'c_fl', name: '有樓層的店', address: '台南市中西區忠義路二段1號3樓' }, { id: 'c_bad', name: '壞掉的服務', address: '壞掉路1號' }] });
    assert.equal(r.status, 200);
    mockCalls.geocode.length = 0;
    r = await post('estimate', { from: 'i1', to: 'c_fl' });
    assert.equal(r.status, 200);
    assert.ok(mockCalls.geocode.includes('臺南市中西區忠義路二段1號'), '放寬後的地址：' + mockCalls.geocode.join(' | '));
    // 外部服務出錯時，說明是哪一種問題，不是一律「查不到」
    r = await post('estimate', { from: 'c_fl', to: 'c_bad' });
    assert.equal(r.status, 422);
    assert.match(r.error, /沒有正常回應.*HTTP 503/);
    assert.equal((await call('POST', '/api/admin/geo-check', { cookie: boss })).steps.length, 2);
    // 金鑰不能打這些路由
    assert.equal((await call('POST', '/api/plan/estimate', { token, body: { from: 'i1', to: 'i2' } })).status, 403);
    assert.equal((await call('POST', '/api/plan/note', { token, body: { placeId: 'i1', memo: 'x' } })).status, 403);
  });

  await t.test('agent 提供的座標：驗證、存取、清除、版本、估算直接用', async () => {
    const putc = async body => call('PUT', '/api/plan', { cookie: boss, body: { rev: (await call('GET', '/api/plan', { cookie: boss })).rev, ...body } });
    const ctxc = async () => (await call('GET', '/api/plan/context', { cookie: boss }));
    const bad = async (e, re) => { const r = await putc({ days: [[e], []] }); assert.equal(r.status, 400, JSON.stringify(e)); assert.match(r.error, re); };
    await bad({ id: 'i1', lat: 22.99 }, /一起給/);
    await bad({ id: 'i1', lat: '22.99', lng: '120.2' }, /數字/);
    await bad({ id: 'i1', lat: 0, lng: 0 }, /台灣範圍/);
    await bad({ id: 'i1', lat: 120.2, lng: 22.99 }, /填反/);
    await bad({ id: 'i1', lat: NaN, lng: 120 }, /數字|一起給/);
    let r = await putc({ days: [[{ id: 'i1', lat: 22.99, lng: 120.2 }, { id: 'i2', lat: 22.98, lng: 120.21 }], []], dryRun: true });
    assert.equal(r.status, 200);
    assert.ok(r.diff.edited.some(e => e.id === 'i1' && e.fields.join() === 'lat,lng'));
    r = await putc({ days: [[{ id: 'i1', lat: 22.99, lng: 120.2 }, { id: 'i2', lat: 22.98, lng: 120.21 }], []] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.items.filter(i => i.lat != null).map(i => [i.placeId, i.lat, i.lng]), [['i1', 22.99, 120.2], ['i2', 22.98, 120.21]]);
    let c = await ctxc();
    assert.deepEqual([c.schedule[0].items[0].lat, c.schedule[0].items[0].lng], [22.99, 120.2]);
    assert.ok(c.places[0].mapUrl.startsWith('https://www.google.com/maps/search/'));
    // 只排順序時座標沿用
    r = await putc({ days: [['i2', 'i1'], []] });
    assert.equal(r.items.find(i => i.placeId === 'i1').lat, 22.99);
    // 有座標就不查地址：店3 沒有任何地址查得到，給了座標就能估
    mockCalls.geocode.length = 0; const routes = mockCalls.valhalla.length;
    r = await putc({ days: [['i1', 'i3'], []] });
    assert.equal((await call('POST', '/api/plan/estimate', { cookie: boss, body: { from: 'i1', to: 'i3' } })).status, 422, '店3沒座標：查不到');
    r = await putc({ days: [['i1', { id: 'i3', lat: 22.95, lng: 120.19 }], []] });
    mockCalls.geocode.length = 0;
    r = await call('POST', '/api/plan/estimate', { cookie: boss, body: { from: 'i1', to: 'i3' } });
    assert.equal(r.status, 200);
    assert.equal(mockCalls.geocode.length, 0, '兩邊都有座標：完全不查地址');
    assert.equal(mockCalls.valhalla.length, routes + 1);
    assert.doesNotMatch(r.legs.find(l => l.from === 'i1').note, /路段/);
    // Valhalla 連不上：備援 OSRM（汽車，機車多抓 10%）；步行走 Valhalla 的步行模式
    r = await putc({ days: [[{ id: 'i1', lat: 22.5, lng: 120.2 }, 'i2'], []] });
    r = await call('POST', '/api/plan/estimate', { cookie: boss, body: { from: 'i1', to: 'i2' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.legs.find(l => l.from === 'i1'), { from: 'i1', to: 'i2', mode: 'scooter', minutes: 11, meters: 5000, note: '估算：備援地圖汽車路線，機車視同', source: 'estimate' });
    assert.equal(mockCalls.route, 1);
    r = await call('POST', '/api/plan/estimate', { cookie: boss, body: { from: 'i1', to: 'i2', mode: 'walk' } });
    assert.equal(r.status, 200);
    assert.equal(r.legs.find(l => l.from === 'i1').note, '估算：直線距離×1.3，時速 4.5 公里', '備援只有汽車，步行退回直線換算');
    r = await putc({ days: [[{ id: 'i1', lat: 22.99, lng: 120.2 }, { id: 'i3', lat: 22.95, lng: 120.19 }], []] });
    r = await call('POST', '/api/plan/estimate', { cookie: boss, body: { from: 'i1', to: 'i3', mode: 'walk' } });
    assert.equal(r.legs.find(l => l.from === 'i1').note, '估算：地圖步行路線');
    assert.equal(mockCalls.valhalla.at(-1).costing, 'pedestrian');
    // 自訂地點：寫在 stops 裡；名稱或地址改了又沒給新座標，舊座標清掉
    r = await putc({ days: [['i1', 'c_pt']], stops: [{ id: 'c_pt', name: '某旅館', address: '台南市中西區神農街73號', lat: 22.9969, lng: 120.1986 }] });
    assert.equal(r.status, 200);
    assert.equal((await ctxc()).stops.find(s => s.id === 'c_pt').lat, 22.9969);
    r = await putc({ days: [['i1', 'c_pt']], stops: [{ id: 'c_pt', name: '某旅館', address: '台南市中西區神農街75號' }] });
    assert.equal((await ctxc()).stops.find(s => s.id === 'c_pt').lat, null);
    r = await putc({ days: [['i1', 'c_pt']], stops: [{ id: 'c_pt', name: '某旅館', lat: 22.9969, lng: 120.1986 }] });
    r = await call('POST', '/api/plan/stop', { cookie: boss, body: { id: 'c_pt', name: '改名旅館' } });
    assert.equal(r.items.find(i => i.placeId === 'c_pt').lat, null, '網頁改名也清座標');
    // 清除：null 兩個一起
    r = await putc({ days: [[{ id: 'i1', lat: null, lng: null }, 'c_pt']] });
    assert.equal(r.items.find(i => i.placeId === 'i1').lat, null);
    // 版本：座標跟著版本存、還原
    r = await putc({ days: [[{ id: 'i1', lat: 22.99, lng: 120.2 }], []] });
    const saved = await call('POST', '/api/plan/versions', { cookie: boss, body: { label: '有座標' } });
    await putc({ days: [[{ id: 'i1', lat: null, lng: null }], []] });
    const v = (await call('GET', '/api/plan/versions', { cookie: boss })).versions.find(x => x.label === '有座標');
    r = await call('POST', '/api/plan/restore', { cookie: boss, body: { id: v.id } });
    assert.equal(r.items.find(i => i.placeId === 'i1').lat, 22.99);
  });
});
