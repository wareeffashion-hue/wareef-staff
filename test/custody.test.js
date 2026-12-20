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

test('the accountant hands in receipts; each waits for the owner and only an approved one lowers what is owed', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'merchant', amount: 10 })).status, 400, 'an expense category only');
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 600 })).status, 400, 'never more than what is left');
  const e1 = await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 230, vat: 30, vendor: 'مكتبة جرير', description: 'كراتين وشريط', attachment: PHOTO });
  assert.equal(e1.status, 200, JSON.stringify(e1.body));
  const x = e1.body.custody;
  assert.equal(x.remaining, 500, 'still owed until approved');
  assert.equal(x.waiting, 230);
  assert.equal(x.expected, 270, 'cash that should be in the box');
  assert.match(db.prepare("SELECT body FROM notifications WHERE kind = 'custody_line'").get().body, /بانتظار اعتمادك/);
  await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'hospitality', amount: 120 });
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'supplies', amount: 200 })).status, 400, 'the waiting lines count against the box too');
  const line = db.prepare("SELECT * FROM custody_lines WHERE category = 'supplies'").get();
  assert.equal((await acc('GET', `/custody-file/${line.id}`)).status, 200);
  assert.equal((await ali('GET', `/custody-file/${line.id}`)).status, 403);
  // waiting receipts are not the month's expenses yet
  assert.equal((await acc('GET', '/api/vouchers')).body.totals.expenses, 0);
  assert.equal((await acc('POST', `/api/custody-lines/${line.id}/decide`, { status: 'approved' })).status, 403, 'the owner approves');
  const ok = await admin('POST', `/api/custody-lines/${line.id}/decide`, { status: 'approved' });
  assert.equal(ok.body.custody.remaining, 270);
  assert.equal(ok.body.custody.waiting, 120);
  assert.equal(ok.body.custody.expected, 150);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE kind = 'custody_line_status' AND user_id = ?").get(id('safwan')));
  const v = (await acc('GET', '/api/vouchers')).body;
  assert.equal(v.totals.expenses, 230);
  assert.equal(v.totals.vat, 30);
  assert.equal(v.byCategory.find((k) => k.key === 'supplies').fromCustody, 230);
  // a rejected receipt stays owed: the box must hold it
  const hosp = db.prepare("SELECT * FROM custody_lines WHERE category = 'hospitality'").get();
  assert.equal((await admin('POST', `/api/custody-lines/${hosp.id}/decide`, { status: 'rejected' })).status, 400, 'a reason is needed');
  const no = await admin('POST', `/api/custody-lines/${hosp.id}/decide`, { status: 'rejected', response: 'بدون فاتورة' });
  assert.equal(no.body.custody.remaining, 270);
  assert.equal(no.body.custody.waiting, 0);
  assert.equal(no.body.custody.expected, 270);
});

test('cash count: less than the box should hold is a shortage, kept with what was expected at that moment', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'expense', category: 'shipping', amount: 70, description: 'توصيل' }); // waiting: box should hold 200
  const short = await acc('POST', `/api/custody/${c.id}/count`, { counted: 180, note: 'جرد نهاية اليوم' });
  assert.equal(short.status, 200, JSON.stringify(short.body));
  assert.equal(short.body.custody.count.expected, 200);
  assert.equal(short.body.custody.count.shortage, 20);
  assert.match(db.prepare("SELECT body FROM notifications WHERE kind = 'custody_short'").get().body, /عجز في عهدة/);
  // approving the waiting receipt moves it from waiting to approved: the box should still hold 200, the shortage stays 20
  const ship = db.prepare("SELECT id FROM custody_lines WHERE category = 'shipping'").get();
  const a = (await admin('POST', `/api/custody-lines/${ship.id}/decide`, { status: 'approved' })).body.custody;
  assert.equal(a.remaining, 200);
  assert.equal(a.expected, 200);
  assert.equal(a.count.shortage, 20);
  const list = (await acc('GET', '/api/custody')).body;
  assert.equal(list.counts.shortage, 1);
  // a matching count clears it
  const even = (await acc('POST', `/api/custody/${c.id}/count`, { counted: 200 })).body.custody;
  assert.equal(even.count.shortage, 0);
  assert.equal(even.count.surplus, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custody_counts').get().n, 2, 'every count is kept');
});

test('cash handed back is approved too; at nothing owed the custody is settled', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  const back = await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'return', amount: 200, description: 'الباقي' });
  assert.equal(back.body.custody.status, 'open', 'not settled until the owner confirms');
  const line = db.prepare("SELECT id FROM custody_lines WHERE kind = 'return'").get();
  const done = (await admin('POST', `/api/custody-lines/${line.id}/decide`, { status: 'approved' })).body.custody;
  assert.equal(done.status, 'settled');
  assert.equal(done.remaining, 0);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE kind = 'custody' AND body LIKE '%تسوّت عهدتك%'").get());
  assert.equal((await acc('POST', `/api/custody/${c.id}/lines`, { kind: 'return', amount: 1 })).status, 400, 'settled is closed');
  assert.equal((await acc('GET', '/api/vouchers')).body.totals.expenses, 300, 'cash returned is not an expense');
});

test('a wrong line is voided, never deleted; the accountant voids only their own waiting line; a custody with lines can\'t be cancelled', async () => {
  const c = db.prepare('SELECT * FROM cash_custody WHERE seq = 1').get();
  const back = db.prepare("SELECT * FROM custody_lines WHERE kind = 'return'").get();
  assert.equal((await acc('POST', `/api/custody-lines/${back.id}/void`, { reason: 'x' })).status, 403, 'approved: the owner\'s');
  assert.equal((await admin('POST', `/api/custody-lines/${back.id}/void`, {})).status, 400, 'a reason is needed');
  const r = await admin('POST', `/api/custody-lines/${back.id}/void`, { reason: 'المبلغ ما وصل' });
  assert.equal(r.body.custody.status, 'open');
  assert.equal(r.body.custody.remaining, 200);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM custody_lines').get().n, 4, 'still there');
  assert.equal((await admin('POST', `/api/custody/${c.id}/void`, { reason: 'خطأ' })).status, 400, 'lines first');
  const log = (await acc('GET', '/api/changes?area=treasury')).body.changes;
  assert.ok(log.some((x) => x.action === 'إلغاء حركة عهدة' && x.reason === 'المبلغ ما وصل'));
  assert.ok(log.some((x) => x.action === 'جرد صندوق عهدة'));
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
  assert.equal(db.prepare("SELECT COUNT(*) n FROM notifications WHERE kind = 'custody_due' AND user_id = ?").get(id('abdullah')).n, 1);
});

test('the accountant\'s own custody: given by the owner, shown as «عهدتي» with its parts', async () => {
  const r = await admin('POST', '/api/custody', { user_id: id('safwan'), amount: 1000, purpose: 'صندوق المصروفات اليومية' });
  assert.equal(r.body.custody.status, 'open', 'the owner\'s custody is approved as written');
  const k = r.body.custody.id;
  await acc('POST', `/api/custody/${k}/lines`, { kind: 'expense', category: 'hospitality', amount: 300 });
  const l = db.prepare('SELECT id FROM custody_lines WHERE custody_id = ?').get(k);
  await admin('POST', `/api/custody-lines/${l.id}/decide`, { status: 'approved' });
  await acc('POST', `/api/custody/${k}/lines`, { kind: 'expense', category: 'shipping', amount: 150 });
  await acc('POST', `/api/custody/${k}/count`, { counted: 500 });
  const mine = (await acc('GET', '/api/custody')).body.mine;
  assert.equal(mine.length, 1);
  const m = mine[0];
  assert.deepEqual([m.amount, m.spent, m.waiting, m.remaining, m.expected, m.count.counted, m.count.shortage], [1000, 300, 150, 700, 550, 500, 50]);
  const page = (await acc('GET', `/custody/${k}`)).body;
  assert.match(page, /class="bars"/);
  assert.match(page, /عجز 50\.00 ر\.س/);
  assert.match(page, /جرد الصندوق/);
});

test('a pending custody can be cancelled; its voucher is voided and both numbers stay', async () => {
  const r = await acc('POST', '/api/custody', { user_id: id('abdullah'), amount: 80, purpose: 'مشوار' });
  const c = r.body.custody;
  assert.equal(c.number, `ع-${year}-0003`);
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
  assert.match(page.body, /class="void"/, 'voided and rejected lines show struck through');
  assert.equal((await ali('GET', `/custody/${c.id}`)).status, 403);
  const csv = await acc('GET', `/api/export/custody?from=${today}&to=${today}`);
  assert.equal(csv.status, 200);
  assert.match(csv.body, /حركات العهد/);
  assert.match(csv.body, /ملغية: المبلغ ما وصل/);
  assert.match(csv.body, /مرفوضة: بدون فاتورة/);
  assert.match(csv.body, /جرد الصناديق/);
  const exp = await acc('GET', `/treasury/expenses?month=${(await acc('GET', '/api/vouchers')).body.month}`);
  assert.match(exp.body, /مصروفات من العهد/);
  const vcsv = await acc('GET', `/api/export/vouchers?from=${today}&to=${today}`);
  assert.match(vcsv.body, /مصروفات من العهد/);
});
