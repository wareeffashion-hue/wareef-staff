import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ADMIN_PASSWORD = 'manager123';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'wareef-merchants-')), 'staff.db');
const { openDb } = await import('../src/db.js');
const { bootstrap } = await import('../src/auth.js');
const { createApp } = await import('../src/server.js');
const { saveSettings } = await import('../src/settings.js');
const { localDate, addDays, at } = await import('../src/time.js');

let server;
let base;
const db = openDb(':memory:');
const id = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u).id;
const PHOTO = `data:image/jpeg;base64,${Buffer.alloc(3000, 5).toString('base64')}`;

before(async () => {
  bootstrap(db);
  saveSettings(db, { notify: { manager_phone: '0500000009', app_url: 'https://staff.example.com' } });
  db.prepare("UPDATE users SET phone = '966500000005' WHERE username = 'safwan'").run();
  db.prepare("UPDATE users SET phone = '966500000006' WHERE username = 'abdullah'").run();
  server = createServer(createApp(db));
  await new Promise((r) => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function client() {
  const jar = {};
  return async (method, path, body) => {
    const res = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { 'X-Requested-With': 'fetch', Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar[kv.slice(0, i)] = kv.slice(i + 1); }
    const type = res.headers.get('content-type') || '';
    return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.text() };
  };
}
const admin = client();
const acc = client(); // صفوان, accountant
const ali = client();
const year = localDate().slice(0, 4);
const today = localDate();

test('setup', async () => {
  await admin('POST', '/api/login', { username: 'admin', password: 'manager123' });
  await admin('PUT', `/api/users/${id('safwan')}`, { password: 'safwan-pass1', perms: ['accountant'] });
  await admin('PUT', `/api/users/${id('ali')}`, { password: 'ali-pass1' });
  assert.equal((await acc('POST', '/api/login', { username: 'safwan', password: 'safwan-pass1' })).status, 200);
  assert.equal((await ali('POST', '/api/login', { username: 'ali', password: 'ali-pass1' })).status, 200);
});


const voucher = { date: today, category: 'merchant', method: 'transfer', vat: 0 };
let mid;

test('a merchant is opened with a balance; only finance sees merchants', async () => {
  assert.equal((await ali('GET', '/api/merchants')).status, 403);
  assert.equal((await acc('POST', '/api/merchants', { name: 'مصنع النور', vat_number: '123' })).status, 400, 'a bad VAT number is refused');
  const r = await acc('POST', '/api/merchants', { name: 'مصنع النور', vat_number: '300000000000003', terms_days: 30, opening_balance: 2000, opening_date: addDays(today, -60) });
  assert.equal(r.status, 200);
  mid = r.body.merchant.id;
  assert.equal(r.body.merchant.balance, 2000);
  assert.equal(r.body.merchant.overdue, 2000, 'the opening balance was due 30 days after it, so it is late');
  assert.equal((await acc('POST', '/api/merchants', { name: 'مصنع النور' })).status, 400, 'no two merchants with one name');
});

test('invoices raise the balance, credit notes lower it, and the same invoice number is refused twice', async () => {
  let r = await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'invoice', date: today, amount: 1150, vat: 150, description: 'فساتين' });
  assert.equal(r.status, 400, 'an invoice needs the merchant\'s invoice number');
  r = await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'invoice', ref_no: 'F-77', date: today, amount: 1150, vat: 150, description: 'فساتين', attachment: PHOTO });
  assert.equal(r.status, 200);
  assert.equal(r.body.merchant.balance, 3150);
  assert.equal((await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'invoice', ref_no: 'F-77', date: today, amount: 10 })).status, 400);
  r = await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'credit', date: today, amount: 150, description: 'مرتجع 2 قطعة' });
  assert.equal(r.body.merchant.balance, 3000);
  assert.equal((await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'invoice', ref_no: 'F-1', date: addDays(today, -90), amount: 10 })).status, 400, 'nothing before the account was opened');
});

test('a merchant payment voucher counts only once the owner approves it, and settles the oldest first', async () => {
  const pend = await acc('POST', '/api/vouchers', { ...voucher, merchant_id: mid, amount: 2000, description: 'سداد الرصيد القديم' });
  assert.equal(pend.body.voucher.status, 'pending');
  let m = (await acc('GET', '/api/merchants')).body.merchants.find((x) => x.id === mid);
  assert.equal(m.balance, 3000, 'a pending voucher does not count');
  assert.equal((await admin('POST', `/api/vouchers/${pend.body.voucher.id}/decide`, { status: 'approved' })).status, 200);
  m = (await acc('GET', '/api/merchants')).body.merchants.find((x) => x.id === mid);
  assert.equal(m.balance, 1000);
  assert.equal(m.overdue, 0, 'the payment covered the late opening balance first');
  const list = (await acc('GET', '/api/merchants')).body;
  assert.equal(list.totals.owed, 1000);
});

test('the statement runs a balance, keeps voided entries with their reason, and prints', async () => {
  const s = (await acc('GET', `/api/merchants/${mid}?from=${addDays(today, -60)}&to=${today}`)).body;
  assert.equal(s.opening, 0);
  assert.equal(s.closing, 1000);
  assert.deepEqual(s.rows.map((r) => r.kind), ['opening', 'invoice', 'credit', 'payment']);
  assert.deepEqual(s.rows.map((r) => r.balance), [2000, 3150, 3000, 1000]);
  const credit = s.rows.find((r) => r.kind === 'credit');
  assert.equal((await ali('POST', `/api/merchant-entries/${credit.id}/void`, { reason: 'x' })).status, 403);
  assert.equal((await acc('POST', `/api/merchant-entries/${credit.id}/void`, {})).status, 400, 'a reason is needed');
  const v = await acc('POST', `/api/merchant-entries/${credit.id}/void`, { reason: 'المرتجع ما وصل' });
  assert.equal(v.body.merchant.balance, 1150);
  const s2 = (await acc('GET', `/api/merchants/${mid}?from=${addDays(today, -60)}&to=${today}`)).body;
  assert.equal(s2.voided.length, 1);
  assert.equal(s2.voided[0].void_reason, 'المرتجع ما وصل');
  const p = await acc('GET', `/merchant/${mid}?from=${addDays(today, -60)}&to=${today}`);
  assert.equal(p.status, 200);
  assert.match(p.body, /كشف حساب تاجر/);
  assert.match(p.body, /المرتجع ما وصل/);
  assert.match(p.body, /1,150\.00/);
  const inv = s2.rows.find((r) => r.kind === 'invoice');
  const f = await acc('GET', `/merchant-file/${inv.id}`);
  assert.equal(f.status, 200);
  assert.equal(f.type, 'image/jpeg');
});

test('Excel export lists balances and movements; a paused merchant takes no new entries', async () => {
  const csv = await acc('GET', `/api/export/merchants?from=${addDays(today, -60)}&to=${today}`);
  assert.equal(csv.status, 200);
  assert.match(csv.body, /أرصدة التجار/);
  assert.match(csv.body, /مصنع النور/);
  assert.match(csv.body, /F-77/);
  const u = await acc('PUT', `/api/merchants/${mid}`, { active: false, reason: 'توقف التعامل' });
  assert.equal(u.status, 200);
  assert.equal((await acc('POST', `/api/merchants/${mid}/entries`, { kind: 'invoice', ref_no: 'F-90', date: today, amount: 10 })).status, 400);
  assert.equal((await acc('GET', '/api/merchants')).body.merchants.length, 0, 'paused merchants are hidden by default');
  assert.equal((await acc('GET', '/api/merchants?all=1')).body.merchants.length, 1);
  assert.equal((await acc('POST', '/api/vouchers', { ...voucher, merchant_id: mid, amount: 5 })).status, 400, 'no payment to a paused merchant');
});
