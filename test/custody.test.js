import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ADMIN_PASSWORD = 'manager123';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'wareef-custody-')), 'staff.db');
const { openDb } = await import('../src/db.js');
const { bootstrap } = await import('../src/auth.js');
const { createApp } = await import('../src/server.js');
const { saveSettings } = await import('../src/settings.js');
const { localDate, addDays, at } = await import('../src/time.js');
const { custodyTick } = await import('../src/additions/custody.js');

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

test('a custody goes out by a payment voucher and waits for the owner like any voucher', async () => {
  assert.equal((await ali('POST', '/api/custody', { user_id: id('abdullah'), amount: 500, purpose: 'x' })).status, 403);
  assert.equal((await acc('POST', '/api/custody', { user_id: id('safwan'), amount: 500, purpose: 'لنفسي' })).status, 403, 'no custody to yourself');
  assert.equal((await acc('POST', '/api/custody', { user_id: id('abdullah'), amount: 500 })).status, 400, 'a purpose is needed');
  assert.equal((await acc('POST', '/api/vouchers', { payee: 'عبدالله', category: 'custody', method: 'cash', amount: 50 })).status, 400, 'custody only from its own tab');
  const r = await acc('POST', '/api/custody', { user_id: id('abdullah'), amount: 500, purpose: 'مشتريات تغليف وضيافة', method: 'cash' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const c = r.body.custody;
  assert.equal(c.number, `ع-${year}-0001`);
  assert.equal(c.status, 'pending');
  assert.equal(c.due_date, addDays(today, 7), 'settle within 7 days by default');
  assert.equal(r.body.voucher.category, 'custody');
  assert.match(r.body.voucher.description, new RegExp(`ع-${year}-0001`));
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 10 })).status, 400, 'nothing on it before approval');
  assert.equal((await acc('PUT', `/api/vouchers/${r.body.voucher.id}`, { amount: 900 })).status, 400, 'its voucher is not edited by hand');
  await admin('POST', `/api/vouchers/${r.body.voucher.id}/decide`, { status: 'approved' });
  const n = db.prepare("SELECT body FROM notifications WHERE kind = 'custody' AND user_id = ?").all(id('abdullah'));
  assert.equal(n.length, 1, 'the holder hears once approved');
  assert.match(n[0].body, /استلمت عهدة نقدية/);
  const list = (await acc('GET', '/api/custody')).body;
  assert.equal(list.custody[0].status, 'open');
  assert.equal(list.outstanding, 500);
  // the custody is cash out, not an expense
  const v = (await acc('GET', '/api/vouchers')).body;
  assert.equal(v.totals.custody, 500);
  assert.equal(v.totals.expenses, 0);
});

test('receipts and cash returned settle it; the receipts are the month\'s expenses', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'merchant', amount: 10 })).status, 400, 'an expense category only');
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 600 })).status, 400, 'never more than what is left');
  const e1 = await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 230, vat: 30, vendor: 'مكتبة جرير', description: 'كراتين وشريط', attachment: PHOTO });
  assert.equal(e1.status, 200, JSON.stringify(e1.body));
  assert.equal(e1.body.custody.remaining, 270);
  await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'hospitality', amount: 120 });
  const line = db.prepare("SELECT * FROM custody_lines WHERE category = 'supplies'").get();
  assert.equal((await acc('GET', `/custody-file/${line.id}`)).status, 200);
  assert.equal((await ali('GET', `/custody-file/${line.id}`)).status, 403);
  const v = (await acc('GET', '/api/vouchers')).body;
  assert.equal(v.totals.expenses, 350);
  assert.equal(v.totals.vat, 30);
  assert.equal(v.byCategory.find((x) => x.key === 'supplies').fromCustody, 230);
  const back = await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'return', amount: 150, description: 'الباقي' });
  assert.equal(back.body.custody.status, 'settled');
  assert.equal(back.body.custody.remaining, 0);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE kind = 'custody' AND body LIKE '%تسوّت عهدتك%'").get());
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'return', amount: 1 })).status, 400, 'settled is closed');
  // the returned cash is not an expense
  assert.equal((await acc('GET', '/api/vouchers')).body.totals.expenses, 350);
});

test('a wrong line is voided, never deleted, and reopens the custody; a custody with lines can\'t be cancelled', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  const back = db.prepare("SELECT * FROM custody_lines WHERE kind = 'return'").get();
  assert.equal((await acc('POST', `/api/custody-lines/${back.id}/void`, {})).status, 400, 'a reason is needed');
  const r = await acc('POST', `/api/custody-lines/${back.id}/void`, { reason: 'المبلغ ما وصل' });
  assert.equal(r.body.custody.status, 'open');
  assert.equal(r.body.custody.remaining, 150);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custody_lines').get().n, 3, 'still there');
  assert.equal((await admin('POST', `/api/custody/${c.id}/void`, { reason: 'خطأ' })).status, 400, 'lines first');
  const log = (await acc('GET', '/api/changes?area=treasury')).body.changes;
  assert.ok(log.some((x) => x.action === 'إلغاء حركة عهدة' && x.reason === 'المبلغ ما وصل'));
});

test('past its date with money left it is pending (معلّقة): the owner and the holder hear once a day', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  db.prepare('UPDATE cash_custody SET due_date = ? WHERE id = ?').run(addDays(today, -1), c.id);
  const list = (await acc('GET', '/api/custody')).body;
  assert.equal(list.custody[0].status, 'overdue');
  assert.equal(list.counts.overdue, 1);
  assert.equal(custodyTick(db, at(today, '09:00')), 0, 'not before 10:00');
  assert.equal(custodyTick(db, at(today, '10:01')), 1);
  assert.equal(custodyTick(db, at(today, '15:00')), 0, 'once a day');
  const mgr = db.prepare("SELECT body FROM notifications WHERE kind = 'custody_due' AND user_id IS NULL").all();
  assert.equal(mgr.length, 1);
  assert.match(mgr[0].body, /عهد معلّقة: 1/);
  assert.match(mgr[0].body, new RegExp(`ع-${year}-0001`));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notifications WHERE kind = 'custody_due' AND user_id = ?").get(id('abdullah')).n, 1);
});

test('a pending custody can be cancelled; its voucher is voided and both numbers stay', async () => {
  const r = await acc('POST', '/api/custody', { user_id: id('abdullah'), amount: 80, purpose: 'مشوار' });
  const c = r.body.custody;
  assert.equal(c.number, `ع-${year}-0002`);
  const x = await acc('POST', `/api/custody/${c.id}/void`, { reason: 'ما احتاجها' });
  assert.equal(x.status, 200, JSON.stringify(x.body));
  assert.equal(x.body.custody.status, 'void');
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE id = ?').get(c.voucher_id).status, 'void');
});

test('printing the custody statement and the Excel file', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  const page = await acc('GET', `/custody/${c.id}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /كشف عهدة نقدية/);
  assert.match(page.body, /أقرّ أنا <b>عبدالله<\/b> باستلام مبلغ/);
  assert.match(page.body, /فقط خمسمئة ريال سعودي لا غير/);
  assert.match(page.body, /مكتبة جرير/);
  assert.match(page.body, /class="void"/, 'the voided line shows struck through');
  assert.equal((await ali('GET', `/custody/${c.id}`)).status, 403);
  const csv = await acc('GET', `/api/export/custody?from=${today}&to=${today}`);
  assert.equal(csv.status, 200);
  assert.match(csv.body, /حركات العهد/);
  assert.match(csv.body, /ملغية: المبلغ ما وصل/);
  const exp = await acc('GET', `/treasury/expenses?month=${(await acc('GET', '/api/vouchers')).body.month}`);
  assert.match(exp.body, /مصروفات من العهد/);
  const vcsv = await acc('GET', `/api/export/vouchers?from=${today}&to=${today}`);
  assert.match(vcsv.body, /مصروفات من العهد/);
});
