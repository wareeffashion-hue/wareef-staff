import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.ADMIN_PASSWORD = 'manager123';
process.env.DB_PATH = join(mkdtempSync(join(tmpdir(), 'wareef-ledger-')), 'staff.db');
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


const bal = async (who = admin) => (await who('GET', `/api/ledger?account=cash&from=${addDays(today, -5)}&to=${today}`)).body.balances;

test('money into the box counts once approved; the owner\'s own counts at once', async () => {
  assert.equal((await ali('GET', '/api/ledger')).status, 403);
  assert.equal((await acc('POST', '/api/ledger', { kind: 'in', account: 'cash', amount: 500 })).status, 400, 'a deposit names its source');
  const p = await acc('POST', '/api/ledger', { kind: 'in', account: 'cash', amount: 500, source: 'مبيعات اليوم', date: today });
  assert.equal(p.body.entry.status, 'pending');
  assert.equal((await bal()).cash, 0, 'pending does not count');
  assert.match(db.prepare("SELECT body FROM notifications WHERE kind = 'cash_entry'").get().body, /بانتظار اعتمادك/, 'the owner is told');
  assert.equal((await acc('POST', `/api/ledger/${p.body.entry.id}/decide`, { status: 'approved' })).status, 403, 'only the owner approves');
  assert.equal((await admin('POST', `/api/ledger/${p.body.entry.id}/decide`, { status: 'approved' })).status, 200);
  assert.ok(db.prepare("SELECT 1 FROM notifications WHERE kind = 'cash_entry_status' AND user_id = ?").get(id('safwan')), 'the accountant is told');
  const own = await admin('POST', '/api/ledger', { kind: 'in', account: 'bank', amount: 10000, source: 'رصيد افتتاحي', date: addDays(today, -3) });
  assert.equal(own.body.entry.status, 'approved');
  assert.deepEqual(await bal(), { cash: 500, bank: 10000 });
});

test('approved vouchers leave the box when cash and the bank otherwise; a transfer moves money; the box can\'t go below zero', async () => {
  await admin('POST', '/api/vouchers', { date: today, payee: 'محل الكهرباء', category: 'maintenance', method: 'cash', amount: 120 });
  await admin('POST', '/api/vouchers', { date: today, payee: 'شركة الإنترنت', category: 'utilities', method: 'transfer', amount: 300 });
  const pend = await acc('POST', '/api/vouchers', { date: today, payee: 'مطبعة', category: 'marketing', method: 'cash', amount: 50 });
  assert.equal(pend.body.voucher.status, 'pending');
  assert.deepEqual(await bal(), { cash: 380, bank: 9700 }, 'the pending voucher does not count');
  assert.equal((await acc('POST', '/api/ledger', { kind: 'transfer', account: 'cash', amount: 1000, date: today })).status, 400, 'more than the box holds');
  const t = await admin('POST', '/api/ledger', { kind: 'transfer', account: 'cash', amount: 300, date: today, description: 'إيداع في البنك' });
  assert.equal(t.body.entry.to_account, 'bank');
  assert.deepEqual(await bal(), { cash: 80, bank: 10000 });
  const l = (await admin('GET', `/api/ledger?account=cash&from=${today}&to=${today}`)).body;
  assert.equal(l.opening, 0);
  assert.deepEqual(l.rows.map((r) => r.kind), ['in', 'voucher', 'transfer_out']);
  assert.deepEqual(l.rows.map((r) => r.balance), [500, 380, 80]);
  assert.equal(l.closing, 80);
});

test('a rejected or voided entry stays on the printed book with its reason', async () => {
  const p = await acc('POST', '/api/ledger', { kind: 'in', account: 'cash', amount: 70, source: 'تغذية', date: today });
  assert.equal((await admin('POST', `/api/ledger/${p.body.entry.id}/decide`, { status: 'rejected' })).status, 400, 'a reason is needed');
  await admin('POST', `/api/ledger/${p.body.entry.id}/decide`, { status: 'rejected', response: 'ما وصل المبلغ' });
  const own = await acc('POST', '/api/ledger', { kind: 'in', account: 'cash', amount: 40, source: 'مبيعات', date: today });
  assert.equal((await acc('POST', `/api/ledger/${own.body.entry.id}/void`, { reason: 'مكررة' })).status, 200);
  const approved = (await admin('GET', `/api/ledger?account=cash&from=${today}&to=${today}`)).body.entries.find((e) => e.status === 'approved' && e.kind === 'in');
  assert.equal((await acc('POST', `/api/ledger/${approved.id}/void`, { reason: 'x' })).status, 403, 'the accountant can\'t void an approved entry');
  const page = await acc('GET', `/treasury/ledger?account=cash&from=${today}&to=${today}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /دفتر الصندوق/);
  assert.match(page.body, /ما وصل المبلغ/);
  assert.match(page.body, /مكررة/);
  assert.equal((await bal()).cash, 80);
});

test('notes are kept on a voucher, a custody or a merchant, show on its printout, and are voided not deleted', async () => {
  const v = (await admin('GET', '/api/vouchers')).body.vouchers.find((x) => x.payee === 'محل الكهرباء');
  assert.equal((await acc('POST', '/api/treasury-notes', { ref_type: 'voucher', ref_number: 'ص-1999-0001', body: 'x' })).status, 400);
  const n = await acc('POST', '/api/treasury-notes', { ref_type: 'voucher', ref_number: v.number, body: 'الفاتورة الأصلية عند المدير' });
  assert.equal(n.status, 200);
  assert.equal(n.body.note.ref_label, `${v.number} · محل الكهرباء`);
  await acc('POST', '/api/treasury-notes', { ref_type: 'general', body: 'تذكير: جرد آخر الشهر' });
  const mid = Number(db.prepare("INSERT INTO merchants (name, opening_date, created_at) VALUES ('مصنع الحرير', ?, ?)").run(today, Date.now()).lastInsertRowid);
  await acc('POST', '/api/treasury-notes', { ref_type: 'merchant', ref_id: mid, body: 'وعد بخصم 5% على الدفعة الجاية' });
  const forV = (await acc('GET', `/api/treasury-notes?type=voucher&ref=${v.id}`)).body.notes;
  assert.equal(forV.length, 1);
  const all = (await acc('GET', '/api/treasury-notes')).body.notes;
  assert.equal(all.length, 3);
  assert.equal((await acc('GET', '/api/treasury-notes?q=جرد')).body.notes.length, 1);
  const st = await acc('GET', `/merchant/${mid}`);
  assert.match(st.body, /وعد بخصم 5%/);
  assert.equal((await admin('POST', `/api/treasury-notes/${forV[0].id}/void`, {})).status, 400, 'a reason is needed');
  await admin('POST', `/api/treasury-notes/${forV[0].id}/void`, { reason: 'انكتبت بالغلط' });
  const pr = await acc('GET', '/treasury/notes');
  assert.match(pr.body, /ملاحظات المحاسب/);
  assert.match(pr.body, /انكتبت بالغلط/);
  assert.match(pr.body, /<s>الفاتورة الأصلية عند المدير<\/s>/);
});

test('Excel export has both books, the voided entries and the notes', async () => {
  const csv = await acc('GET', `/api/export/ledger?from=${addDays(today, -5)}&to=${today}`);
  assert.equal(csv.status, 200);
  assert.match(csv.body, /دفتر الصندوق/);
  assert.match(csv.body, /دفتر البنك/);
  assert.match(csv.body, /رصيد افتتاحي/);
  assert.match(csv.body, /ما وصل المبلغ/);
  assert.match(csv.body, /تذكير: جرد آخر الشهر/);
});

test('printouts: dates stay on one line, brackets use their own font, the expenses report is A4 with an honest total', async () => {
  const month = today.slice(0, 7);
  const e = await acc('GET', `/treasury/expenses?month=${month}`);
  assert.match(e.body, /إجمالي السندات المعتمدة/);
  assert.doesNotMatch(e.body, /المصروف من الصندوق بالسندات/);
  assert.match(e.body, /@page \{ size: A4; margin: 0; \}/);
  assert.match(e.body, /td class="d"/);
  assert.match(e.body, /brackets\.ttf/);
  const f = await fetch(`${base}/fonts/brackets.ttf`);
  assert.equal(f.status, 200);
});
