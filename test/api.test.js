// node --test test/   （零套件；開一個暫時的資料庫跑真的 server.js）
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const PORT = 3900 + (process.pid % 500);
const BASE = 'http://127.0.0.1:' + PORT;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rtt-'));
let server;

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
  server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT, DATA_DIR: dir, ADMIN_USERS: 'boss', NODE_NO_WARNINGS: '1' }, stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try { await call('GET', '/api/health'); break; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  // 放三個假地點（等同同步進來的表格）
  sql("INSERT INTO sheets (id, spreadsheet_id) VALUES (1, 'x')");
  sql("INSERT INTO pages (id, sheet_id, gid, title) VALUES (1, 1, 0, '台南')");
  for (const n of [1, 2, 3]) sql('INSERT INTO items (id, page_id, item_key, name) VALUES (?, 1, ?, ?)', n, 'k' + n, '店' + n);
});
test.after(() => { server.kill(); fs.rmSync(dir, { recursive: true, force: true }); });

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
    assert.equal((await call('GET', '/api/plan')).rev, ctx.rev);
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
