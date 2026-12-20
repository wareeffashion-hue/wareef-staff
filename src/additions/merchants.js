// Merchant accounts (ذمم التجار): what the store owes each merchant or supplier.
// - A merchant starts with an opening balance (what was owed on the day the account was opened).
// - Purchase invoices raise it; credit notes (returns, discounts) and approved payment vouchers of the
//   merchant lower it. Pending, rejected or voided vouchers don't count.
// - Payments and credit notes settle the oldest invoices first, so an invoice past its due date with
//   money still on it is overdue.
// - Entries are never deleted: a wrong one is voided with a reason. A closed payroll month locks them.
// - The goods and merchant returns that the warehouse records under the same merchant name are shown
//   beside the account as a reference; they are item lines, not invoices, so they don't change the balance.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { audit, tx } from '../db.js';
import { HttpError } from '../http.js';
import { addDays, localDate, localTime } from '../time.js';
import { assertOpen } from '../monthly.js';
import { logChange } from './changelog.js';
import { gregorian } from './decisions.js';
import { saveFile } from './vouchers.js';
import { escHtml as esc, needDate, num, requireFinance, text } from './util.js';
import { notesFor, notesSection } from './ledger.js';

const ORG = 'مؤسسة تصاميم وريف التجارية';
const KIND = { opening: 'رصيد افتتاحي', invoice: 'فاتورة مشتريات', credit: 'إشعار دائن', payment: 'سند صرف' };
const fileDir = () => join(dirname(config.dbPath), 'uploads', 'merchants');
const logo = () => `data:image/png;base64,${readFileSync(new URL('./assets/logo.png', import.meta.url)).toString('base64')}`;
const round2 = (v) => Math.round(v * 100) / 100;

const merchantOf = (db, id) => {
  const m = db.prepare('SELECT * FROM merchants WHERE id = ?').get(Number(id));
  if (!m) throw new HttpError(404, 'التاجر غير موجود');
  return m;
};

/** Every movement on the account, oldest first: opening, invoices, credit notes, approved payments. */
function movements(db, m) {
  const rows = [];
  if (m.opening_balance) rows.push({ date: m.opening_date, kind: 'opening', ref: '', description: 'الرصيد عند فتح الحساب', debit: 0, credit: m.opening_balance, id: 0, sort: 0 });
  for (const e of db.prepare('SELECT * FROM merchant_entries WHERE merchant_id = ? AND voided = 0 ORDER BY date, id').all(m.id)) {
    rows.push({ date: e.date, kind: e.kind, ref: e.ref_no, description: e.description, due_date: e.due_date, vat: e.vat,
      credit: e.kind === 'invoice' ? e.amount : 0, debit: e.kind === 'credit' ? e.amount : 0, id: e.id, sort: 1, attachment: !!e.attachment, created_by: e.created_by });
  }
  for (const v of db.prepare("SELECT * FROM vouchers WHERE merchant_id = ? AND category = 'merchant' AND status = 'approved' ORDER BY date, id").all(m.id)) {
    rows.push({ date: v.date, kind: 'payment', ref: v.number, description: v.description, debit: v.amount, credit: 0, id: v.id, sort: 2, voucher: true });
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.sort - b.sort || a.id - b.id);
  let bal = 0;
  return rows.map((r) => { bal = round2(bal + r.credit - r.debit); return { ...r, kind_name: KIND[r.kind], balance: bal }; });
}

/** Oldest invoices first: what is still owed on each, and how much of it is past due. */
function aging(rows, today = localDate(), terms = 0) {
  let paid = rows.filter((r) => r.debit).reduce((t, r) => t + r.debit, 0);
  let overdue = 0;
  let oldestDue = null;
  for (const r of rows.filter((x) => x.credit)) {
    const left = Math.max(0, r.credit - paid);
    paid = Math.max(0, paid - r.credit);
    const due = r.kind === 'opening' ? addDays(r.date, terms) : (r.due_date || r.date);
    if (left > 0 && due < today) { overdue += left; oldestDue ??= due; }
  }
  return { overdue: round2(overdue), oldestDue };
}

function summary(db, m, today = localDate()) {
  const rows = movements(db, m);
  const balance = rows.length ? rows[rows.length - 1].balance : 0;
  return { ...m, balance, ...aging(rows, today, m.terms_days), last: rows.length ? rows[rows.length - 1].date : null };
}

export function listMerchants(db, user, { all = false } = {}) {
  requireFinance(user);
  const today = localDate();
  const merchants = db.prepare(`SELECT * FROM merchants ${all ? '' : 'WHERE active = 1'} ORDER BY name`).all().map((m) => summary(db, m, today));
  return {
    merchants,
    totals: { owed: round2(merchants.reduce((t, m) => t + Math.max(0, m.balance), 0)), overdue: round2(merchants.reduce((t, m) => t + m.overdue, 0)),
      advance: round2(merchants.reduce((t, m) => t + Math.max(0, -m.balance), 0)) },
  };
}

function merchantFields(b) {
  const name = text(b.name, 120);
  if (!name) throw new HttpError(400, 'اكتب اسم التاجر');
  const vat = text(b.vat_number, 20).replace(/\s/g, '');
  if (vat && !/^3\d{13}3$/.test(vat)) throw new HttpError(400, 'الرقم الضريبي 15 رقماً يبدأ وينتهي بـ 3');
  return { name, vat_number: vat, phone: text(b.phone, 30), terms_days: Math.round(num(b.terms_days ?? 30, 0, 365)), note: text(b.note, 400) };
}

export function createMerchant(db, user, b) {
  requireFinance(user);
  const f = merchantFields(b);
  if (db.prepare('SELECT 1 FROM merchants WHERE name = ?').get(f.name)) throw new HttpError(400, 'التاجر موجود بنفس الاسم');
  const opening = b.opening_balance === '' || b.opening_balance === undefined ? 0 : num(b.opening_balance, -1e8, 1e8);
  const openingDate = needDate(b.opening_date, localDate());
  const id = Number(db.prepare(`INSERT INTO merchants (name, vat_number, phone, terms_days, opening_balance, opening_date, note, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(f.name, f.vat_number, f.phone, f.terms_days, opening, openingDate, f.note, user.id, Date.now()).lastInsertRowid);
  audit(db, user.id, 'merchant.create', null, { name: f.name, opening });
  logChange(db, { actor: user, area: 'treasury', action: 'تاجر جديد', ref: f.name, after: `رصيد افتتاحي ${opening} ر.س بتاريخ ${openingDate}` });
  return { ok: true, merchant: summary(db, merchantOf(db, id)) };
}

/** Name, VAT number, phone, terms and note. The opening balance is fixed once there are entries. */
export function updateMerchant(db, user, id, b) {
  requireFinance(user);
  const m = merchantOf(db, id);
  const f = merchantFields({ ...m, ...b });
  if (f.name.toLowerCase() !== m.name.toLowerCase() && db.prepare('SELECT 1 FROM merchants WHERE name = ? AND id <> ?').get(f.name, m.id)) throw new HttpError(400, 'تاجر ثاني بنفس الاسم');
  const active = b.active === undefined ? m.active : (b.active ? 1 : 0);
  db.prepare('UPDATE merchants SET name = ?, vat_number = ?, phone = ?, terms_days = ?, note = ?, active = ? WHERE id = ?')
    .run(f.name, f.vat_number, f.phone, f.terms_days, f.note, active, m.id);
  if (f.name !== m.name) db.prepare("UPDATE vouchers SET payee = ? WHERE merchant_id = ? AND status = 'pending'").run(f.name, m.id);
  logChange(db, { actor: user, area: 'treasury', action: 'تعديل بيانات تاجر', ref: f.name, before: `${m.name} · ${m.vat_number}`, after: `${f.name} · ${f.vat_number}${active ? '' : ' · موقوف'}`, reason: text(b.reason, 300) });
  return { ok: true, merchant: summary(db, merchantOf(db, m.id)) };
}

/** A purchase invoice (owed to the merchant) or a credit note (returns, discounts). */
export function addEntry(db, user, id, b) {
  requireFinance(user);
  const m = merchantOf(db, id);
  if (!m.active) throw new HttpError(400, 'حساب التاجر موقوف');
  const kind = b.kind === 'credit' ? 'credit' : 'invoice';
  const date = needDate(b.date, localDate());
  if (date < m.opening_date) throw new HttpError(400, 'التاريخ قبل فتح حساب التاجر');
  assertOpen(db, date);
  const amount = num(b.amount, 0.01, 1e8);
  const vat = b.vat === '' || b.vat === undefined || b.vat === null ? 0 : num(b.vat, 0, 1e8);
  if (vat > amount) throw new HttpError(400, 'الضريبة أكبر من المبلغ');
  const refNo = text(b.ref_no, 60);
  if (kind === 'invoice' && !refNo) throw new HttpError(400, 'اكتب رقم فاتورة التاجر');
  if (refNo && db.prepare('SELECT 1 FROM merchant_entries WHERE merchant_id = ? AND kind = ? AND ref_no = ? AND voided = 0').get(m.id, kind, refNo)) {
    throw new HttpError(400, `${kind === 'invoice' ? 'الفاتورة' : 'الإشعار'} رقم ${refNo} مسجّل من قبل لهذا التاجر`);
  }
  const due = kind === 'invoice' ? needDate(b.due_date, addDays(date, m.terms_days)) : null;
  if (due && due < date) throw new HttpError(400, 'تاريخ الاستحقاق قبل تاريخ الفاتورة');
  const entryId = tx(db, () => Number(db.prepare(`INSERT INTO merchant_entries (merchant_id, date, kind, ref_no, amount, vat, due_date, description, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(m.id, date, kind, refNo, amount, vat, due, text(b.description, 400), user.id, Date.now()).lastInsertRowid));
  if (b.attachment) db.prepare('UPDATE merchant_entries SET attachment = ? WHERE id = ?').run(saveFile(entryId, b.attachment, fileDir()), entryId);
  audit(db, user.id, `merchant.${kind}`, null, { merchant: m.name, amount, ref: refNo });
  logChange(db, { actor: user, area: 'treasury', action: kind === 'invoice' ? 'فاتورة مشتريات' : 'إشعار دائن لتاجر', ref: `${m.name}${refNo ? ` · ${refNo}` : ''}`, after: `${amount} ر.س`, reason: text(b.description, 400) });
  return { ok: true, merchant: summary(db, m) };
}

export function voidEntry(db, user, entryId, b) {
  requireFinance(user);
  const e = db.prepare('SELECT * FROM merchant_entries WHERE id = ?').get(Number(entryId));
  if (!e) throw new HttpError(404, 'الحركة غير موجودة');
  if (e.voided) throw new HttpError(400, 'الحركة ملغية من قبل');
  if (user.role !== 'admin' && e.created_by !== user.id) throw new HttpError(403, 'إلغاء هذي الحركة عند المدير');
  const reason = text(b.reason, 300);
  if (!reason) throw new HttpError(400, 'اكتب سبب الإلغاء');
  assertOpen(db, e.date);
  const m = merchantOf(db, e.merchant_id);
  db.prepare('UPDATE merchant_entries SET voided = 1, void_reason = ? WHERE id = ?').run(reason, e.id);
  audit(db, user.id, 'merchant.entry.void', null, { merchant: m.name, amount: e.amount, reason });
  logChange(db, { actor: user, area: 'treasury', action: 'إلغاء حركة تاجر', ref: `${m.name}${e.ref_no ? ` · ${e.ref_no}` : ''}`, before: `${KIND[e.kind]} ${e.amount} ر.س`, after: 'ملغية', reason });
  return { ok: true, merchant: summary(db, m) };
}

export function entryFile(db, user, entryId) {
  requireFinance(user);
  const e = db.prepare('SELECT attachment FROM merchant_entries WHERE id = ?').get(Number(entryId));
  const path = e?.attachment ? join(fileDir(), e.attachment) : null;
  if (!path || !existsSync(path)) throw new HttpError(404, 'لا توجد صورة');
  return { buf: readFileSync(path), type: e.attachment.endsWith('.png') ? 'image/png' : e.attachment.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
}

/** The account for a period: balance brought forward, the period's movements with a running balance, and the warehouse's lines. */
export function statement(db, user, id, { from, to } = {}) {
  requireFinance(user);
  const m = merchantOf(db, id);
  const t = needDate(to, localDate());
  const f = needDate(from, m.opening_date < addDays(t, -365) ? addDays(t, -365) : m.opening_date);
  if (f > t) throw new HttpError(400, 'تاريخ البداية بعد تاريخ النهاية');
  const all = movements(db, m);
  const before = all.filter((r) => r.date < f);
  const rows = all.filter((r) => r.date >= f && r.date <= t);
  const opening = before.length ? before[before.length - 1].balance : 0;
  const closing = rows.length ? rows[rows.length - 1].balance : opening;
  const voided = db.prepare('SELECT * FROM merchant_entries WHERE merchant_id = ? AND voided = 1 AND date BETWEEN ? AND ? ORDER BY date, id').all(m.id, f, t);
  // the warehouse records goods and merchant returns by the merchant's name, line by line
  const goods = db.prepare(`SELECT date, kind, invoice_no, sku, description, quantity, value FROM stock_moves
    WHERE party = ? COLLATE NOCASE AND date BETWEEN ? AND ? ORDER BY date, id`).all(m.name, f, t);
  return {
    merchant: summary(db, m), from: f, to: t, opening, closing, rows,
    totals: { invoices: round2(rows.reduce((x, r) => x + (r.kind === 'invoice' ? r.credit : 0), 0)), credits: round2(rows.reduce((x, r) => x + (r.kind === 'credit' ? r.debit : 0), 0)),
      payments: round2(rows.reduce((x, r) => x + (r.kind === 'payment' ? r.debit : 0), 0)) },
    voided, goods, notes: notesFor(db, 'merchant', m.id), canVoidAll: user.role === 'admin',
  };
}

/** Every merchant's balance, then every movement of the period, for Excel. */
export function merchantsCsv(db, user, { from, to }) {
  requireFinance(user);
  const t = needDate(to, localDate());
  const f = needDate(from, addDays(t, -90));
  const list = listMerchants(db, user, { all: true }).merchants;
  return {
    from: f, to: t,
    sections: [
      { title: `أرصدة التجار في ${localDate()}`, head: ['التاجر', 'الرقم الضريبي', 'الجوال', 'مدة السداد (يوم)', 'الرصيد المستحق', 'منه متأخر', 'أقدم استحقاق متأخر', 'الحالة'],
        rows: list.map((m) => [m.name, m.vat_number, m.phone, m.terms_days, m.balance, m.overdue, m.oldestDue || '', m.active ? 'نشط' : 'موقوف']) },
      { title: `حركات التجار من ${f} إلى ${t}`, head: ['التاجر', 'التاريخ', 'النوع', 'المرجع', 'البيان', 'مدين (يخفض المستحق)', 'دائن (يزيد المستحق)', 'الرصيد بعدها'],
        rows: list.flatMap((m) => movements(db, m).filter((r) => r.date >= f && r.date <= t).map((r) => [m.name, r.date, r.kind_name, r.ref, r.description, r.debit || '', r.credit || '', r.balance])) },
    ],
  };
}

// ------------------------------------------------------------------ printing
const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function renderStatement(s) {
  const m = s.merchant;
  const css = `@font-face { font-family: Brackets; src: url("/fonts/brackets.ttf") format("truetype"); unicode-range: U+0028-0029, U+005B-005D, U+007B-007D; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-400.ttf") format("truetype"); font-weight: 400; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-700.ttf") format("truetype"); font-weight: 700; }
@page { size: A4; margin: 0; }
:root { --ink: #17131f; --muted: #6f6a66; --line: #dcd8d2; --sunk: #f6f4f1; }
* { box-sizing: border-box; }
body { margin: 0; background: #ecebe8; font: 12.5px/1.6 Brackets, Gamila, Tahoma, sans-serif; color: var(--ink); }
.doc { position: relative; width: 210mm; min-height: 297mm; margin: 14px auto; padding: 12mm 13mm; background: #fff; }
.band { position: absolute; inset: 0 0 auto; height: 2.4mm; background: linear-gradient(115deg, #5fe3cb, #86b0ff 28%, #ab86ff 50%, #ff8cc4 74%, #ffc27f); }
header { display: grid; grid-template-columns: auto 1fr auto; gap: 6mm; align-items: center; border-bottom: 1px solid var(--line); padding-bottom: 3mm; }
header img { height: 16mm; } h1 { margin: 0; font-size: 21px; text-align: center; } .sub { display: block; text-align: center; color: var(--muted); font-size: 11px; }
dl { display: grid; grid-template-columns: auto auto; gap: 0 4mm; margin: 0; font-size: 12px; } dt { color: var(--muted); } dd { margin: 0; font-weight: 700; }
.kp { display: grid; grid-template-columns: repeat(5, 1fr); gap: 3mm; margin: 5mm 0; } .kp div { border: 1px solid var(--line); border-radius: 3mm; padding: 2mm 3mm; }
.kp b { display: block; font-size: 15px; font-variant-numeric: tabular-nums; } .kp span { color: var(--muted); font-size: 10.5px; } .kp .main { border: 1.5px solid var(--ink); }
table { width: 100%; border-collapse: collapse; font-size: 11.5px; font-variant-numeric: tabular-nums; }
th { background: var(--sunk); text-align: start; padding: 1.5mm 2mm; } td.d { white-space: nowrap; } td { border-bottom: 1px solid var(--line); padding: 1.5mm 2mm; vertical-align: top; }
tr.carry td { background: var(--sunk); font-weight: 700; } h3 { font-size: 13.5px; margin: 6mm 0 2mm; } .muted { color: var(--muted); }
.sign { display: grid; grid-template-columns: 1fr 1fr; gap: 14mm; margin-top: 14mm; text-align: center; } .sign div { border-top: 1px solid var(--ink); padding-top: 1.5mm; }
.foot { margin-top: 8mm; display: flex; justify-content: space-between; color: var(--muted); font-size: 10px; border-top: 1px solid var(--line); padding-top: 1.5mm; }
.bar { text-align: center; margin: 10px; } .bar button { font: 700 14px Gamila, sans-serif; border: 0; border-radius: 10px; padding: 9px 22px; cursor: pointer; background: var(--ink); color: #fff; }
@media print { body { background: #fff; } .doc { margin: 0; } .bar { display: none; } tr { break-inside: avoid; } }`;
  const GOODS = { new_goods: 'بضاعة واردة', merchant_return: 'مرتجع للتاجر' };
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>كشف حساب ${esc(m.name)} | وريف</title><link rel="icon" href="/img/favicon.png"><style>${css}</style></head><body>
<div class="bar"><button type="button" id="print">طباعة أو حفظ PDF</button></div>
<article class="doc"><div class="band"></div>
  <header><img src="${logo()}" alt="وريف"><div><h1>كشف حساب تاجر</h1><span class="sub">${esc(ORG)}</span></div>
    <dl><dt>التاجر</dt><dd>${esc(m.name)}</dd>${m.vat_number ? `<dt>الرقم الضريبي</dt><dd>${esc(m.vat_number)}</dd>` : ''}<dt>الفترة</dt><dd>${esc(s.from)} – ${esc(s.to)}</dd></dl></header>
  <div class="kp"><div><b>${money(s.opening)}</b><span>رصيد أول الفترة</span></div><div><b>${money(s.totals.invoices)}</b><span>فواتير مشتريات</span></div>
    <div><b>${money(s.totals.credits)}</b><span>إشعارات دائنة</span></div><div><b>${money(s.totals.payments)}</b><span>مدفوعات</span></div>
    <div class="main"><b>${money(s.closing)}</b><span>${s.closing < 0 ? 'دفعة مقدمة عند التاجر' : 'المستحق للتاجر'}</span></div></div>
  ${m.overdue ? `<p><b>منه متأخر عن الاستحقاق: ${money(m.overdue)} ر.س</b> <span class="muted">(أقدم استحقاق ${esc(m.oldestDue)})</span></p>` : ''}
  <table><thead><tr><th>التاريخ</th><th>النوع</th><th>المرجع</th><th>البيان</th><th>مدين</th><th>دائن</th><th>الرصيد</th></tr></thead><tbody>
    <tr class="carry"><td class="d">${esc(s.from)}</td><td colspan="5">رصيد منقول</td><td>${money(s.opening)}</td></tr>
    ${s.rows.map((r) => `<tr><td class="d">${esc(r.date)}</td><td>${esc(r.kind_name)}</td><td>${esc(r.ref)}</td><td>${esc(r.description)}${r.due_date ? ` <span class="muted">· يستحق ${esc(r.due_date)}</span>` : ''}</td>
      <td>${r.debit ? money(r.debit) : ''}</td><td>${r.credit ? money(r.credit) : ''}</td><td>${money(r.balance)}</td></tr>`).join('')}
    <tr class="carry"><td class="d">${esc(s.to)}</td><td colspan="5">الرصيد في نهاية الفترة</td><td>${money(s.closing)}</td></tr>
  </tbody></table>
  <p class="muted">الدائن يزيد المستحق للتاجر (فواتير ورصيد افتتاحي)، والمدين يخفضه (مدفوعات بسندات معتمدة وإشعارات دائنة).</p>
  ${s.voided.length ? `<h3>حركات ملغية في الفترة</h3><table><thead><tr><th>التاريخ</th><th>النوع</th><th>المرجع</th><th>المبلغ</th><th>سبب الإلغاء</th></tr></thead><tbody>
    ${s.voided.map((e) => `<tr><td class="d">${esc(e.date)}</td><td>${esc(KIND[e.kind])}</td><td>${esc(e.ref_no)}</td><td>${money(e.amount)}</td><td>${esc(e.void_reason)}</td></tr>`).join('')}</tbody></table>` : ''}
  ${s.goods.length ? `<h3>حركات البضائع المسجّلة من المستودع (للمطابقة، ما تدخل في الرصيد)</h3><table><thead><tr><th>التاريخ</th><th>النوع</th><th>رقم الفاتورة</th><th>كود المنتج</th><th>العدد</th><th>القيمة</th></tr></thead><tbody>
    ${s.goods.map((g) => `<tr><td class="d">${esc(g.date)}</td><td>${esc(GOODS[g.kind] || g.kind)}</td><td>${esc(g.invoice_no)}</td><td>${esc(g.sku || g.description)}</td><td>${g.quantity}</td><td>${g.value ? money(g.value) : ''}</td></tr>`).join('')}</tbody></table>` : ''}
  ${notesSection(s.notes || [])}
  <div class="sign"><div>المحاسب</div><div>المدير</div></div>
  <div class="foot"><span>${esc(ORG)} · كشف حساب ${esc(m.name)}</span><span>صدر ${esc(gregorian(localDate()))} ${esc(localTime(Date.now()))}</span></div>
</article><script src="/print.js"></script></body></html>`;
}
