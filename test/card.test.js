import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ADMIN_PASSWORD = 'manager123';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'wareef-card-')), 'staff.db');
const { openDb } = await import('../src/db.js');
const { bootstrap } = await import('../src/auth.js');
const { createApp } = await import('../src/server.js');
const { saveSettings } = await import('../src/settings.js');
const { validUntil, cardNumber } = await import('../src/hr/card.js');

let server;
let base;
const db = openDb(':memory:');
const id = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u).id;

before(async () => {
  bootstrap(db);
  saveSettings(db, { notify: { manager_phone: '0500000009', remind_staff: true, shift_alerts: true, alert_manager: true, staff_account: false, daily_summary: true, summary_time: '21:30', alert_all: true, app_url: 'https://staff.example.com' } });
  server = createServer(createApp(db));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  const jar = {};
  return async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'X-Requested-With': 'fetch', Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
  };
}
const admin = client();
const safwan = client();
const anon = client();
// a small but real JPEG-sized payload (the server only checks type and size)
const PHOTO = `data:image/jpeg;base64,${Buffer.alloc(4000, 7).toString('base64')}`;

test('setup: logins', async () => {
  assert.equal((await admin('POST', '/api/login', { username: 'admin', password: 'manager123' })).status, 200);
  assert.equal((await admin('PUT', `/api/users/${id('safwan')}`, { password: 'safwan-pass1', salary: 3000, salary_reason: 'الراتب الأساسي' })).status, 200);
  assert.equal((await safwan('POST', '/api/login', { username: 'safwan', password: 'safwan-pass1' })).status, 200);
});

test('valid for a year from the issue date, the day before', () => {
  assert.equal(validUntil('2026-12-03'), '2027-12-02');
  assert.equal(validUntil('2028-02-29'), '2029-02-28');
  assert.equal(validUntil(null), null);
  assert.equal(cardNumber(7), 'WRF-0007');
});

let code;
test('an employee sees their own card with both models, and only their own', async () => {
  const r = await safwan('GET', '/api/card');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'none');
  assert.match(r.body.code, /^[A-Z2-9]{8}$/);
  assert.equal(r.body.verify, `https://staff.example.com/v/${r.body.code}`);
  assert.equal(r.body.style, '1');
  assert.match(r.body.html[1], /class="wc m1f"/);
  assert.match(r.body.html[2], /class="wc m2f"/);
  assert.match(r.body.html[1], /<svg[^>]*>/); // the QR
  assert.equal(r.body.people, undefined);
  code = r.body.code;
  assert.equal((await safwan('GET', `/api/card?user_id=${id('admin')}`)).status, 403);
  assert.equal((await safwan('POST', '/api/card/issue', { user_id: id('admin') })).status, 403);
  // not issued yet: nothing to download, and the check page says so
  assert.equal((await safwan('GET', '/card')).status, 409);
  const v = await anon('GET', `/v/${code}`);
  assert.equal(v.status, 200);
  assert.match(v.body, /البطاقة غير مُصدرة/);
  assert.doesNotMatch(v.body, /WRF-/);
});

test('picking a model, adding a photo and issuing', async () => {
  assert.equal((await safwan('PUT', '/api/card/style', { style: '3' })).status, 400);
  assert.equal((await safwan('PUT', '/api/card/style', { style: '2' })).status, 200);
  assert.equal((await safwan('POST', '/api/card/photo', { photo: 'data:text/html;base64,PGI+' })).status, 400);
  assert.equal((await safwan('POST', '/api/card/photo', { photo: PHOTO })).status, 200);
  const iss = await safwan('POST', '/api/card/issue', {});
  assert.equal(iss.status, 200);
  const r = await safwan('GET', '/api/card');
  assert.equal(r.body.status, 'valid');
  assert.equal(r.body.style, '2');
  assert.equal(r.body.code, code); // the code stays with the employee
  assert.equal(r.body.valid_until, validUntil(r.body.issued_on));
  assert.ok(r.body.photo.startsWith(`/card/photo/${code}`));
  const ph = await anon('GET', r.body.photo);
  assert.equal(ph.status, 200);
  assert.equal(ph.type, 'image/jpeg');
  const page = await safwan('GET', '/card');
  assert.equal(page.status, 200);
  assert.match(page.body, /class="wc m2f"/);
  assert.doesNotMatch(page.body, /<script>/); // CSP: no inline scripts
  assert.equal((await anon('GET', '/card')).status, 302);
});

test('the QR check page: valid, then stopped when the employee leaves', async () => {
  let v = await anon('GET', `/v/${code.toLowerCase()}`);
  assert.equal(v.status, 200);
  assert.match(v.body, /بطاقة سارية/);
  assert.match(v.body, new RegExp(`WRF-${String(id('safwan')).padStart(4, '0')}`));
  assert.match(v.body, /noindex/);
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(id('safwan'));
  v = await anon('GET', `/v/${code}`);
  assert.match(v.body, /البطاقة موقوفة/);
  db.prepare('UPDATE users SET active = 1 WHERE id = ?').run(id('safwan'));
  db.prepare('UPDATE users SET card_issued_on = ? WHERE id = ?').run('2020-01-01', id('safwan'));
  v = await anon('GET', `/v/${code}`);
  assert.match(v.body, /البطاقة منتهية/);
  assert.equal((await safwan('GET', '/api/card')).body.status, 'expired');
  assert.equal((await safwan('POST', '/api/card/issue', {})).status, 200); // renewal
  assert.equal((await safwan('GET', '/api/card')).body.status, 'valid');
  const bad = await anon('GET', '/v/ZZZZZZZZ');
  assert.equal(bad.status, 404);
  assert.match(bad.body, /رمز غير صحيح/);
});

test('the owner manages anyone\'s card and can replace a lost card\'s code', async () => {
  const r = await admin('GET', `/api/card?user_id=${id('safwan')}`);
  assert.equal(r.status, 200);
  assert.ok(r.body.people.some((p) => p.id === id('safwan')));
  assert.equal((await safwan('POST', '/api/card/new-code', {})).status, 403);
  assert.equal((await admin('POST', '/api/card/new-code', { user_id: id('safwan') })).status, 200);
  const fresh = (await safwan('GET', '/api/card')).body.code;
  assert.notEqual(fresh, code);
  assert.equal((await anon('GET', `/v/${code}`)).status, 404);
  assert.match((await anon('GET', `/v/${fresh}`)).body, /بطاقة سارية/);
  assert.equal((await admin('POST', '/api/card/photo', { user_id: id('safwan'), photo: null })).status, 200);
  assert.equal((await safwan('GET', '/api/card')).body.photo, null);
});
