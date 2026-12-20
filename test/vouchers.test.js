import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ADMIN_PASSWORD = 'manager123';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'wareef-vouchers-')), 'staff.db'); // invoice photos land next to it
const { openDb } = await import('../src/db.js');
const { bootstrap } = await import('../src/auth.js');
const { createApp } = await import('../src/server.js');
const { saveSettings } = await import('../src/settings.js');
const { localDate } = await import('../src/time.js');
const { amountWords, numberWords } = await import('../src/additions/vouchers.js');

let server;
let base;
const db = openDb(':memory:');
const id = (u) => db.prepare('SELECT id FROM users WHERE username = ?').get(u).id;
const PHOTO = `data:image/jpeg;base64,${Buffer.alloc(3000, 5).toString('base64')}`;

before(async () => {
  bootstrap(db);
  saveSettings(db, { notify: { manager_phone: '0500000009', app_url: 'https://staff.example.com' } });
  db.prepare("UPDATE users SET phone = '966500000005' WHERE username = 'safwan'").run();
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
const acc = client(); // صفوان with the accountant permission
const ali = client(); // no money permissions

test('amount in words, as written on Saudi vouchers', () => {
  assert.equal(numberWords(1), 'واحد');
  assert.equal(numberWords(25), 'خمسة وعشرون');
  assert.equal(numberWords(200), 'مئتان');
  assert.equal(numberWords(1250), 'ألف ومئتان وخمسون');
  assert.equal(numberWords(2000), 'ألفان');
  assert.equal(numberWords(7000), 'سبعة آلاف');
  assert.equal(numberWords(15300), 'خمسة عشر ألف وثلاثمئة');
  assert.equal(numberWords(200000), 'مئتا ألف');
  assert.equal(numberWords(1000001), 'مليون وواحد');
  assert.equal(amountWords(1250.25), 'فقط ألف ومئتان وخمسون ريال سعودي وخمسة وعشرون هللة لا غير');
  assert.equal(amountWords(0.5), 'فقط خمسون هللة لا غير');
});

test('setup', async () => {
  await admin('POST', '/api/login', { username: 'admin', password: 'manager123' });
  await admin('PUT', `/api/users/${id('safwan')}`, { password: 'safwan-pass1', perms: ['accountant'] });
  await admin('PUT', `/api/users/${id('ali')}`, { password: 'ali-pass1' });
  assert.equal((await acc('POST', '/api/login', { username: 'safwan', password: 'safwan-pass1' })).status, 200);
  assert.equal((await ali('POST', '/api/login', { username: 'ali', password: 'ali-pass1' })).status, 200);
});

const year = localDate().slice(0, 4);
const voucher = { date: localDate(), payee: 'شركة الكهرباء', category: 'utilities', method: 'transfer', method_ref: 'TR-889', amount: 1150, vat: 150, description: 'فاتورة الكهرباء للمحل' };

test('the accountant writes a numbered voucher; it waits for the owner, who is told', async () => {
  assert.equal((await ali('GET', '/api/vouchers')).status, 403, 'no money permission, no vouchers');
  assert.equal((await ali('POST', '/api/vouchers', voucher)).status, 403);
  assert.equal((await acc('POST', '/api/vouchers', { ...voucher, category: 'nope' })).status, 400);
  assert.equal((await acc('POST', '/api/vouchers', { ...voucher, vat: 2000 })).status, 400, 'tax bigger than the amount');
  assert.equal((await acc('POST', '/api/vouchers', { ...voucher, payee_vat: '12345' })).status, 400, 'a VAT number is 15 digits');
  const r = await acc('POST', '/api/vouchers', { ...voucher, payee_vat: '300000000000003', attachment: PHOTO });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.voucher.number, `ص-${year}-0001`);
  assert.equal(r.body.voucher.status, 'pending');
  assert.equal(r.body.voucher.net, 1000);
  assert.match(r.body.voucher.words, /^فقط ألف ومئة وخمسون ريال سعودي لا غير$/);
  const n = db.prepare("SELECT * FROM notifications WHERE kind = 'voucher'").all();
  assert.equal(n.length, 1);
  assert.match(n[0].body, /سند صرف بانتظار اعتمادك/);
  assert.match(n[0].body, new RegExp(`ص-${year}-0001`));
  // the invoice photo is for the money people only
  const file = await acc('GET', `/voucher-file/${r.body.voucher.id}`);
  assert.equal(file.status, 200);
  assert.equal(file.type, 'image/jpeg');
  assert.equal((await ali('GET', `/voucher-file/${r.body.voucher.id}`)).status, 403);
  // pending money doesn't count yet
  const list = (await acc('GET', '/api/vouchers')).body;
  assert.equal(list.totals.expenses, 0);
  assert.equal(list.pending, 1);
  assert.equal(list.canDecide, false);
});

test('only the owner approves; approved money counts; the accountant can no longer change it', async () => {
  const v = db.prepare('SELECT * FROM vouchers WHERE seq = 1').get();
  assert.equal((await acc('POST', `/api/vouchers/${v.id}/decide`, { status: 'approved' })).status, 403);
  assert.equal((await acc('PUT', `/api/vouchers/${v.id}`, { amount: 1200, vat: 156.52, reason: 'الفاتورة النهائية' })).status, 200, 'editable while pending');
  assert.equal((await admin('POST', `/api/vouchers/${v.id}/decide`, { status: 'rejected' })).status, 400, 'a rejection needs a reason');
  const ok = await admin('POST', `/api/vouchers/${v.id}/decide`, { status: 'approved' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.voucher.status, 'approved');
  assert.equal((await acc('PUT', `/api/vouchers/${v.id}`, { amount: 1 })).status, 400, 'approved vouchers are frozen');
  assert.equal((await acc('POST', `/api/vouchers/${v.id}/void`, { reason: 'خطأ' })).status, 403, 'voiding an approved voucher is the owner\'s');
  const list = (await admin('GET', '/api/vouchers')).body;
  assert.equal(list.totals.expenses, 1200);
  assert.equal(list.totals.vat, 156.52);
  assert.deepEqual(list.byCategory.map((c) => [c.key, c.amount]), [['utilities', 1200]]);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE kind = 'voucher_status' AND user_id = ?").get(id('safwan')), 'the accountant hears the decision');
});

test('the owner\'s own voucher is approved as written; a merchant payment is not an expense', async () => {
  assert.equal((await admin('POST', '/api/vouchers', { ...voucher, payee: 'مؤسسة الأقمشة', category: 'merchant', method: 'cheque', amount: 5000 })).status, 400, 'a merchant payment names a merchant from the list');
  const mid = Number(db.prepare("INSERT INTO merchants (name, opening_date, created_at) VALUES ('مؤسسة الأقمشة', ?, ?)").run(localDate(), Date.now()).lastInsertRowid);
  const r = await admin('POST', '/api/vouchers', { ...voucher, payee: 'أي اسم', merchant_id: mid, category: 'merchant', method: 'cheque', method_ref: '000412', amount: 5000, vat: 0, description: 'دفعة على فاتورة 77' });
  assert.equal(r.body.voucher.payee, 'مؤسسة الأقمشة', 'the merchant\'s own name');
  assert.equal(r.body.voucher.merchant_id, mid);
  assert.equal(r.body.voucher.status, 'approved');
  assert.equal(r.body.voucher.number, `ص-${year}-0002`);
  const list = (await admin('GET', '/api/vouchers')).body;
  assert.equal(list.totals.expenses, 1200);
  assert.equal(list.totals.merchants, 5000);
  assert.equal(list.totals.paid, 6200);
});

test('a voided voucher keeps its number and reason; numbers never repeat; nothing is deleted', async () => {
  const r = await acc('POST', '/api/vouchers', { ...voucher, payee: 'مطبعة', category: 'supplies', amount: 90, vat: 0 });
  const v = r.body.voucher;
  assert.equal(v.number, `ص-${year}-0003`);
  assert.equal((await acc('POST', `/api/vouchers/${v.id}/void`, {})).status, 400, 'a reason is needed');
  assert.equal((await acc('POST', `/api/vouchers/${v.id}/void`, { reason: 'تكرر مع سند آخر' })).status, 200, 'the accountant cancels their own pending voucher');
  assert.equal((await acc('POST', `/api/vouchers/${v.id}/void`, { reason: 'مرة ثانية' })).status, 400);
  const next = (await acc('POST', '/api/vouchers', { ...voucher, payee: 'نظافة', category: 'hospitality', amount: 60, vat: 0 })).body.voucher;
  assert.equal(next.number, `ص-${year}-0004`);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM vouchers').get().n, 4);
  const voided = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(v.id);
  assert.equal(voided.status, 'void');
  assert.equal(voided.void_reason, 'تكرر مع سند آخر');
  // and the change log keeps the story, readable by the money people
  const log = (await acc('GET', '/api/changes?area=treasury')).body;
  assert.ok(log.changes.some((c) => c.action === 'إلغاء سند صرف' && c.reason === 'تكرر مع سند آخر'));
  assert.ok(log.changes.some((c) => c.action === 'اعتماد سند صرف'));
});

test('printing: the voucher on A5 with the amount in words, the month\'s expenses, and the Excel file', async () => {
  const v = db.prepare('SELECT * FROM vouchers WHERE seq = 1').get();
  const page = await acc('GET', `/voucher/${v.id}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /سند صرف/);
  assert.match(page.body, new RegExp(v.number));
  assert.match(page.body, /فقط ألف ومئتان ريال سعودي لا غير/);
  assert.match(page.body, /size: A5 landscape/);
  assert.match(page.body, /المستلم/);
  assert.doesNotMatch(page.body, /بانتظار الاعتماد/, 'approved: no draft mark');
  const voided = db.prepare("SELECT id FROM vouchers WHERE status = 'void'").get();
  assert.match((await acc('GET', `/voucher/${voided.id}`)).body, /class="mark void">ملغي/);
  assert.equal((await ali('GET', `/voucher/${v.id}`)).status, 403);
  const exp = await admin('GET', `/treasury/expenses?month=${(await admin('GET', '/api/vouchers')).body.month}`);
  assert.equal(exp.status, 200);
  assert.match(exp.body, /كهرباء وماء/);
  assert.match(exp.body, /ليست مصروف/);
  const csv = await acc('GET', `/api/export/vouchers?from=${localDate()}&to=${localDate()}`);
  assert.equal(csv.status, 200);
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.body, new RegExp(`ص-${year}-0003`), 'voided vouchers stay in the file');
  assert.match(csv.body, /ملغي/);
  assert.match(csv.body, /المعتمد حسب البند/);
});

test('a closed payroll month locks its vouchers', async () => {
  const month = (await admin('GET', '/api/vouchers')).body.month;
  const pending = db.prepare("SELECT id FROM vouchers WHERE status = 'pending'").get();
  db.prepare('INSERT INTO payroll_closes (month, closed_by, closed_at, snapshot) VALUES (?, ?, ?, ?)').run(month, id('admin'), Date.now(), '[]');
  assert.equal((await acc('POST', '/api/vouchers', voucher)).status, 400);
  assert.equal((await admin('POST', `/api/vouchers/${pending.id}/decide`, { status: 'approved' })).status, 400);
  db.prepare('DELETE FROM payroll_closes WHERE month = ?').run(month);
});
