// Payment vouchers (سندات الصرف) and the expenses they make up, for the owner and the accounts employee.
// - Every voucher gets the next number of its year (ص-2026-0001) when it is written, and keeps it: a
//   voucher is never deleted, only rejected or voided with a reason, so the numbering has no gaps.
// - The accountant writes a voucher, the owner approves or rejects it (the owner's own vouchers are
//   approved as written). Only an approved voucher counts as money paid.
// - The voucher's category is the expense category; «دفعة لتاجر أو مورد» is a payment, not an expense.
// - A closed payroll month locks the vouchers dated in it, like deductions and loans.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { audit, tx } from '../db.js';
import { HttpError } from '../http.js';
import { addDays, localDate, localTime } from '../time.js';
import { assertOpen } from '../monthly.js';
import { payPeriod, payMonthOf } from '../payperiod.js';
import { notifyManager } from '../notify.js';
import * as msg from '../messages.js';
import { link, toUser } from './alerts.js';
import { logChange } from './changelog.js';
import { gregorian, hijri } from './decisions.js';
import { escHtml as esc, isFinance, needDate, num, requireFinance, text } from './util.js';

export const CATEGORIES = {
  rent: 'إيجار', utilities: 'كهرباء وماء', telecom: 'اتصالات وإنترنت', shipping: 'شحن وتوصيل',
  marketing: 'تسويق وإعلانات', maintenance: 'صيانة وإصلاح', hospitality: 'ضيافة ونظافة', supplies: 'أدوات ومستلزمات',
  government: 'رسوم حكومية', transport: 'نقل ومواصلات', merchant: 'دفعة لتاجر أو مورد', custody: 'عهدة نقدية', other: 'أخرى',
};
/** Categories that are not expenses (money that settles something owed). */
export const NOT_EXPENSE = new Set(['merchant', 'custody']);
/** Categories a custody's expense can take (no payments, no custody inside custody). */
export const EXPENSE_CATEGORIES = Object.fromEntries(Object.entries(CATEGORIES).filter(([k]) => !NOT_EXPENSE.has(k)));
export const METHODS = { cash: 'نقداً', transfer: 'تحويل بنكي', cheque: 'شيك', card: 'بطاقة' };
export const STATUS = { pending: 'بانتظار الاعتماد', approved: 'معتمد', rejected: 'مرفوض', void: 'ملغي' };

const ORG = 'مؤسسة تصاميم وريف التجارية';
const fileDir = () => join(dirname(config.dbPath), 'uploads', 'vouchers');
const logo = () => `data:image/png;base64,${readFileSync(new URL('./assets/logo.png', import.meta.url)).toString('base64')}`;
const round2 = (v) => Math.round(v * 100) / 100;

// ------------------------------------------------------------------ amount in words
const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة'];
const TEENS = ['عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مئة', 'مئتان', 'ثلاثمئة', 'أربعمئة', 'خمسمئة', 'ستمئة', 'سبعمئة', 'ثمانمئة', 'تسعمئة'];

/** 0–999 in words; `beforeScale` gives «مئتا» when 200 sits right before «ألف» or «مليون». */
function under1000(n, beforeScale = false) {
  const h = Math.floor(n / 100);
  const r = n % 100;
  const parts = [];
  if (h) parts.push(h === 2 && !r && beforeScale ? 'مئتا' : HUNDREDS[h]);
  if (r >= 20) parts.push(r % 10 ? `${ONES[r % 10]} و${TENS[Math.floor(r / 10)]}` : TENS[r / 10]);
  else if (r >= 10) parts.push(TEENS[r - 10]);
  else if (r) parts.push(ONES[r]);
  return parts.join(' و');
}

function scaled(n, [one, two, few, many]) {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${under1000(n)} ${few}`;
  return `${under1000(n, true)} ${many}`;
}

/** A whole number up to 999,999,999 in Arabic words. */
export function numberWords(n) {
  n = Math.floor(Math.abs(n));
  if (!n) return 'صفر';
  const millions = Math.floor(n / 1e6);
  const thousands = Math.floor((n % 1e6) / 1000);
  const rest = n % 1000;
  const parts = [];
  if (millions) parts.push(scaled(millions, ['مليون', 'مليونان', 'ملايين', 'مليون']));
  if (thousands) parts.push(scaled(thousands, ['ألف', 'ألفان', 'آلاف', 'ألف']));
  if (rest) parts.push(under1000(rest));
  return parts.join(' و');
}

/** «فقط ألف ومئتان وخمسون ريالاً سعودياً وخمس وعشرون هللة لا غير» — written as it appears on Saudi vouchers. */
export function amountWords(amount) {
  const halalas = Math.round(Number(amount) * 100);
  const riyals = Math.floor(halalas / 100);
  const h = halalas % 100;
  const parts = [];
  if (riyals) parts.push(`${numberWords(riyals)} ريال سعودي`);
  if (h) parts.push(`${numberWords(h)} هللة`);
  return `فقط ${parts.join(' و') || 'صفر ريال'} لا غير`;
}

// ------------------------------------------------------------------ data
const row = (db, id) => {
  const v = db.prepare(`SELECT v.*, c.name AS created_name, d.name AS decided_name, x.name AS voided_name FROM vouchers v
    LEFT JOIN users c ON c.id = v.created_by LEFT JOIN users d ON d.id = v.decided_by LEFT JOIN users x ON x.id = v.voided_by WHERE v.id = ?`).get(Number(id));
  if (!v) throw new HttpError(404, 'السند غير موجود');
  return v;
};

const view = (v) => ({ ...v, category_name: CATEGORIES[v.category] || v.category, method_name: METHODS[v.method] || v.method,
  status_name: STATUS[v.status], words: amountWords(v.amount), net: round2(v.amount - v.vat), attachment: !!v.attachment });

export function saveFile(id, dataUrl, dir = fileDir()) {
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) throw new HttpError(400, 'صيغة صورة الفاتورة غير مدعومة');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3_000_000) throw new HttpError(400, 'صورة الفاتورة كبيرة جداً');
  mkdirSync(dir, { recursive: true });
  const file = `${id}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  writeFileSync(join(dir, file), buf);
  return file;
}

/** The voucher's fields from a request body, checked. */
function fields(b, { internal = false, db = null } = {}) {
  const category = CATEGORIES[b.category] ? b.category : null;
  if (!category) throw new HttpError(400, 'اختر بند الصرف');
  if (category === 'custody' && !internal) throw new HttpError(400, 'العهدة النقدية تنصرف من تبويب «العهد»');
  const method = METHODS[b.method] ? b.method : null;
  if (!method) throw new HttpError(400, 'اختر طريقة الدفع');
  // a merchant payment names the merchant from the merchants list, so it lands on their account
  let merchant = null;
  if (category === 'merchant') {
    merchant = db?.prepare('SELECT * FROM merchants WHERE id = ? AND active = 1').get(Number(b.merchant_id)) || null;
    if (!merchant) throw new HttpError(400, 'اختر التاجر من القائمة (يضاف من تبويب «التجار»)');
  }
  const payee = merchant ? merchant.name : text(b.payee, 120);
  if (!payee) throw new HttpError(400, 'اكتب اسم المستفيد');
  const amount = num(b.amount, 0.01, 1e8);
  const vat = b.vat === '' || b.vat === undefined || b.vat === null ? 0 : num(b.vat, 0, 1e8);
  if (vat > amount) throw new HttpError(400, 'الضريبة أكبر من المبلغ');
  const payeeVat = (text(b.payee_vat, 20) || merchant?.vat_number || '').replace(/\s/g, '');
  if (payeeVat && !/^3\d{13}3$/.test(payeeVat)) throw new HttpError(400, 'الرقم الضريبي 15 رقماً يبدأ وينتهي بـ 3');
  return {
    date: needDate(b.date, localDate()), payee, payee_vat: payeeVat, category, method, method_ref: text(b.method_ref, 60),
    amount, vat, description: text(b.description, 600), merchant_id: merchant ? merchant.id : null,
  };
}

const canEdit = (user, v) => v.status === 'pending' && (user.role === 'admin' || v.created_by === user.id);
const ref = (v) => `${v.number} · ${v.payee}`;

/** Expense lines of approved custodies dated in a period (they are expenses too, paid from the custody). */
export const custodyExpenses = (db, from, to) => db.prepare(`SELECT l.*, c.number AS custody_number, u.name AS holder FROM custody_lines l
  JOIN cash_custody c ON c.id = l.custody_id JOIN vouchers v ON v.id = c.voucher_id JOIN users u ON u.id = c.user_id
  WHERE l.kind = 'expense' AND l.voided = 0 AND l.status = 'approved' AND v.status = 'approved' AND l.date BETWEEN ? AND ? ORDER BY l.date, l.id`).all(from, to);

/** Vouchers of a period with totals, the categories for the form and the expenses by category (vouchers and custody receipts). */
export function listVouchers(db, user, { month, status = '' } = {}) {
  requireFinance(user);
  const m = /^\d{4}-(0[1-9]|1[0-2])$/.test(month || '') ? month : payMonthOf(db, localDate());
  const { from, to } = payPeriod(db, m);
  const all = db.prepare(`SELECT v.*, c.name AS created_name, d.name AS decided_name, x.name AS voided_name FROM vouchers v
    LEFT JOIN users c ON c.id = v.created_by LEFT JOIN users d ON d.id = v.decided_by LEFT JOIN users x ON x.id = v.voided_by
    WHERE v.date BETWEEN ? AND ? ORDER BY v.date DESC, v.id DESC`).all(from, to).map(view);
  const approved = all.filter((v) => v.status === 'approved');
  const lines = custodyExpenses(db, from, to);
  const sum = (rows, k = 'amount') => round2(rows.reduce((t, v) => t + v[k], 0));
  const byCategory = Object.keys(CATEGORIES).map((k) => {
    const rows = approved.filter((v) => v.category === k);
    const fromCustody = lines.filter((l) => l.category === k);
    return { key: k, name: CATEGORIES[k], expense: !NOT_EXPENSE.has(k), count: rows.length + fromCustody.length,
      amount: round2(sum(rows) + sum(fromCustody)), vat: round2(sum(rows, 'vat') + sum(fromCustody, 'vat')), fromCustody: sum(fromCustody) };
  }).filter((c) => c.count);
  const expenses = approved.filter((v) => !NOT_EXPENSE.has(v.category));
  return {
    month: m, period: { from, to },
    vouchers: status ? all.filter((v) => v.status === status) : all,
    custodyLines: lines,
    totals: {
      paid: sum(approved), expenses: round2(sum(expenses) + sum(lines)), vat: round2(sum(approved, 'vat') + sum(lines, 'vat')),
      merchants: sum(approved.filter((v) => v.category === 'merchant')), custody: sum(approved.filter((v) => v.category === 'custody')),
    },
    pending: db.prepare("SELECT COUNT(*) n FROM vouchers WHERE status = 'pending'").get().n,
    byCategory, categories: Object.fromEntries(Object.entries(CATEGORIES).filter(([k]) => k !== 'custody')), expenseCategories: EXPENSE_CATEGORIES,
    methods: METHODS, statuses: STATUS, canDecide: user.role === 'admin',
    merchants: db.prepare('SELECT id, name, vat_number FROM merchants WHERE active = 1 ORDER BY name').all(),
  };
}

export function voucherDetail(db, user, id) {
  requireFinance(user);
  return { voucher: view(row(db, id)) };
}

/** Next number of the year, inside the insert's transaction so two vouchers never share one. */
const nextNumber = (db, date) => {
  const year = Number(date.slice(0, 4));
  const seq = (db.prepare('SELECT MAX(seq) s FROM vouchers WHERE year = ?').get(year).s || 0) + 1;
  return { year, seq, number: `ص-${year}-${String(seq).padStart(4, '0')}` };
};

export function createVoucher(db, user, b, { internal = false, after = null } = {}) {
  requireFinance(user);
  const f = fields(b, { internal, db });
  assertOpen(db, f.date);
  const owner = user.role === 'admin';
  const id = tx(db, () => {
    const n = nextNumber(db, f.date);
    const now = Date.now();
    const vid = Number(db.prepare(`INSERT INTO vouchers (year, seq, number, date, payee, payee_vat, category, method, method_ref, amount, vat, description, merchant_id,
        status, created_by, created_at, decided_by, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(n.year, n.seq, n.number, f.date, f.payee, f.payee_vat, f.category, f.method, f.method_ref, f.amount, f.vat, f.description, f.merchant_id,
        owner ? 'approved' : 'pending', user.id, now, owner ? user.id : null, owner ? now : null).lastInsertRowid);
    after?.(vid);
    return vid;
  });
  if (b.attachment) db.prepare('UPDATE vouchers SET attachment = ? WHERE id = ?').run(saveFile(id, b.attachment), id);
  const v = row(db, id);
  audit(db, user.id, 'voucher.create', null, { number: v.number, amount: v.amount, payee: v.payee });
  logChange(db, { actor: user, area: 'treasury', action: owner ? 'سند صرف معتمد' : 'سند صرف جديد', ref: ref(v), after: `${v.amount} ر.س · ${CATEGORIES[v.category]}`, reason: v.description });
  if (!owner) {
    notifyManager(db, 'voucher', msg.card({ icon: '🧾', title: 'سند صرف بانتظار اعتمادك', manager: true,
      fields: [['رقم السند', v.number], ['المستفيد', v.payee], ['المبلغ', `${v.amount} ر.س`], ['البند', CATEGORIES[v.category]], ['أعدّه', v.created_name]],
      quote: v.description || undefined, link: link(db, '#/treasury') }), `voucher:new:${v.id}`);
  }
  return { ok: true, voucher: view(v) };
}

export function updateVoucher(db, user, id, b) {
  requireFinance(user);
  const v = row(db, id);
  if (!canEdit(user, v)) throw new HttpError(400, 'يتعدّل السند فقط وهو بانتظار الاعتماد، ومن اللي أعدّه');
  if (v.category === 'custody') throw new HttpError(400, 'سند العهدة ما يتعدّل: ألغِ العهدة واصرف وحدة جديدة');
  const f = fields({ ...v, ...b }, { db });
  assertOpen(db, v.date);
  assertOpen(db, f.date);
  if (f.date.slice(0, 4) !== v.date.slice(0, 4)) throw new HttpError(400, 'ما يتغيّر تاريخ السند لسنة ثانية، لأن رقمه من سنته');
  db.prepare(`UPDATE vouchers SET date = ?, payee = ?, payee_vat = ?, category = ?, method = ?, method_ref = ?, amount = ?, vat = ?, description = ?, merchant_id = ? WHERE id = ?`)
    .run(f.date, f.payee, f.payee_vat, f.category, f.method, f.method_ref, f.amount, f.vat, f.description, f.merchant_id, v.id);
  if (b.attachment) db.prepare('UPDATE vouchers SET attachment = ? WHERE id = ?').run(saveFile(v.id, b.attachment), v.id);
  audit(db, user.id, 'voucher.update', null, { number: v.number });
  logChange(db, { actor: user, area: 'treasury', action: 'تعديل سند صرف', ref: ref(v), before: `${v.amount} ر.س · ${v.payee}`, after: `${f.amount} ر.س · ${f.payee}`, reason: text(b.reason, 300) });
  return { ok: true, voucher: view(row(db, v.id)) };
}

/** The owner approves or rejects a pending voucher. */
export function decideVoucher(db, user, id, b) {
  requireFinance(user);
  if (user.role !== 'admin') throw new HttpError(403, 'اعتماد السندات عند المدير');
  const v = row(db, id);
  if (v.status !== 'pending') throw new HttpError(400, 'السند مو بانتظار الاعتماد');
  const status = b.status === 'approved' ? 'approved' : b.status === 'rejected' ? 'rejected' : null;
  if (!status) throw new HttpError(400, 'اختر اعتماد أو رفض');
  const response = text(b.response, 300);
  if (status === 'rejected' && !response) throw new HttpError(400, 'اكتب سبب الرفض');
  assertOpen(db, v.date);
  db.prepare('UPDATE vouchers SET status = ?, response = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, response, user.id, Date.now(), v.id);
  audit(db, user.id, `voucher.${status}`, null, { number: v.number });
  logChange(db, { actor: user, area: 'treasury', action: status === 'approved' ? 'اعتماد سند صرف' : 'رفض سند صرف', ref: ref(v), before: STATUS.pending, after: STATUS[status], reason: response });
  const custody = v.category === 'custody' ? db.prepare('SELECT * FROM cash_custody WHERE voucher_id = ?').get(v.id) : null;
  if (custody && status === 'approved') {
    toUser(db, custody.user_id, 'custody', msg.card({ icon: '💼', title: 'استلمت عهدة نقدية',
      fields: [['رقم العهدة', custody.number], ['المبلغ', `${custody.amount} ر.س`], ['سوّها قبل', custody.due_date]],
      quote: custody.purpose, steps: ['احتفظ بكل فاتورة وسلّمها للمحاسب', 'الباقي يرجع للمحاسب نقداً'], link: link(db) }), `custody:given:${custody.id}`);
  }
  if (v.created_by && v.created_by !== user.id) {
    toUser(db, v.created_by, 'voucher_status', msg.card({ icon: status === 'approved' ? '✅' : '↩️', title: status === 'approved' ? 'اعتُمد سند الصرف' : 'رُفض سند الصرف',
      fields: [['رقم السند', v.number], ['المستفيد', v.payee], ['المبلغ', `${v.amount} ر.س`]], quote: response || undefined, link: link(db, '#/treasury') }), `voucher:${status}:${v.id}`);
  }
  return { ok: true, voucher: view(row(db, v.id)) };
}

/** Void a voucher: the owner any voucher, the accountant only their own one that is not approved. The number stays. */
export function voidVoucher(db, user, id, b) {
  requireFinance(user);
  const v = row(db, id);
  if (v.status === 'void') throw new HttpError(400, 'السند ملغي من قبل');
  if (user.role !== 'admin' && (v.created_by !== user.id || v.status === 'approved')) throw new HttpError(403, 'إلغاء السند المعتمد عند المدير');
  if (v.category === 'custody' && db.prepare('SELECT 1 FROM custody_lines l JOIN cash_custody c ON c.id = l.custody_id WHERE c.voucher_id = ? AND l.voided = 0 AND l.status <> \'rejected\'').get(v.id)) {
    throw new HttpError(400, 'على العهدة مصروفات أو مبالغ مرجعة، ألغِها أول');
  }
  const reason = text(b.reason, 300);
  if (!reason) throw new HttpError(400, 'اكتب سبب الإلغاء');
  assertOpen(db, v.date);
  db.prepare("UPDATE vouchers SET status = 'void', void_reason = ?, voided_by = ?, voided_at = ? WHERE id = ?").run(reason, user.id, Date.now(), v.id);
  audit(db, user.id, 'voucher.void', null, { number: v.number, reason });
  logChange(db, { actor: user, area: 'treasury', action: 'إلغاء سند صرف', ref: ref(v), before: STATUS[v.status], after: STATUS.void, reason });
  return { ok: true, voucher: view(row(db, v.id)) };
}

export function voucherFile(db, user, id) {
  requireFinance(user);
  const v = row(db, id);
  const path = v.attachment ? join(fileDir(), v.attachment) : null;
  if (!path || !existsSync(path)) throw new HttpError(404, 'لا توجد صورة فاتورة');
  return { buf: readFileSync(path), type: v.attachment.endsWith('.png') ? 'image/png' : v.attachment.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
}

/** Rows for the Excel file: every voucher dated in the range, whatever its status, with totals of the approved ones. */
export function voucherCsv(db, user, { from, to }) {
  requireFinance(user);
  const f = needDate(from, addDays(localDate(), -30));
  const t = needDate(to, localDate());
  if (f > t) throw new HttpError(400, 'تاريخ البداية بعد تاريخ النهاية');
  const rows = db.prepare(`SELECT v.*, c.name AS created_name, d.name AS decided_name FROM vouchers v LEFT JOIN users c ON c.id = v.created_by
    LEFT JOIN users d ON d.id = v.decided_by WHERE v.date BETWEEN ? AND ? ORDER BY v.year, v.seq`).all(f, t);
  const approved = rows.filter((v) => v.status === 'approved');
  return {
    from: f, to: t,
    sections: [
      { title: `سندات الصرف من ${f} إلى ${t}`,
        head: ['رقم السند', 'التاريخ', 'المستفيد', 'الرقم الضريبي', 'البند', 'طريقة الدفع', 'المرجع', 'المبلغ', 'منه الضريبة', 'البيان', 'الحالة', 'أعدّه', 'اعتمده', 'سبب الرفض أو الإلغاء'],
        rows: rows.map((v) => [v.number, v.date, v.payee, v.payee_vat, CATEGORIES[v.category] || v.category, METHODS[v.method], v.method_ref, v.amount, v.vat, v.description,
          STATUS[v.status], v.created_name || '', v.decided_name || '', v.void_reason || v.response || '']) },
      { title: 'مصروفات من العهد',
        head: ['التاريخ', 'رقم العهدة', 'الموظف', 'البند', 'الجهة', 'المبلغ', 'منه الضريبة', 'البيان'],
        rows: custodyExpenses(db, f, t).map((l) => [l.date, l.custody_number, l.holder, CATEGORIES[l.category] || '', l.vendor, l.amount, l.vat, l.description]) },
      { title: 'المعتمد حسب البند',
        head: ['البند', 'عدد السندات', 'المبلغ', 'منه الضريبة'],
        rows: Object.keys(CATEGORIES).map((k) => [CATEGORIES[k], approved.filter((v) => v.category === k)]).filter(([, r]) => r.length)
          .map(([name, r]) => [name, r.length, round2(r.reduce((x, v) => x + v.amount, 0)), round2(r.reduce((x, v) => x + v.vat, 0))]) },
    ],
  };
}

// ------------------------------------------------------------------ printing
const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const stamp = (ts) => (ts ? `${localDate(ts)} ${localTime(ts)}` : '');

const VOUCHER_CSS = `@font-face { font-family: Brackets; src: url("/fonts/brackets.ttf") format("truetype"); unicode-range: U+0028-0029, U+005B-005D, U+007B-007D; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-400.ttf") format("truetype"); font-weight: 400; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-700.ttf") format("truetype"); font-weight: 700; }
@page { size: A5 landscape; margin: 0; }
:root { --ink: #17131f; --muted: #6f6a66; --line: #dcd8d2; --sunk: #f6f4f1; }
* { box-sizing: border-box; }
body { margin: 0; background: #ecebe8; font: 13px/1.6 Brackets, Gamila, Tahoma, sans-serif; color: var(--ink); }
.doc { position: relative; width: 210mm; min-height: 148mm; margin: 14px auto; padding: 9mm 11mm 8mm; background: #fff; overflow: hidden; }
.band { position: absolute; inset: 0 0 auto; height: 2.2mm; background: linear-gradient(115deg, #5fe3cb, #86b0ff 28%, #ab86ff 50%, #ff8cc4 74%, #ffc27f); }
header { display: grid; grid-template-columns: auto 1fr auto; gap: 6mm; align-items: center; border-bottom: 1px solid var(--line); padding-bottom: 3mm; }
header .logo { height: 15mm; }
.org b { display: block; font-size: 14px; } .org span { color: var(--muted); font-size: 11px; }
.title { text-align: center; } .title h1 { margin: 0; font-size: 20px; letter-spacing: .5px; } .title span { color: var(--muted); font-size: 11px; }
.meta { display: grid; grid-template-columns: auto auto; gap: 0 4mm; margin: 0; font-size: 12px; }
.meta dt { color: var(--muted); } .meta dd { margin: 0; font-weight: 700; font-variant-numeric: tabular-nums; }
.amount { display: grid; grid-template-columns: auto 1fr; gap: 4mm; align-items: stretch; margin: 4mm 0 3mm; }
.amount .box { border: 1.5px solid var(--ink); border-radius: 3mm; padding: 2mm 5mm; text-align: center; min-width: 46mm; }
.amount .box b { display: block; font-size: 22px; font-variant-numeric: tabular-nums; } .amount .box span { color: var(--muted); font-size: 11px; }
.amount .words { background: var(--sunk); border-radius: 3mm; padding: 2mm 5mm; display: flex; align-items: center; font-weight: 700; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
td.d { white-space: nowrap; } td { border-bottom: 1px solid var(--line); padding: 1.6mm 2mm; vertical-align: top; } td:first-child { color: var(--muted); width: 32mm; white-space: nowrap; }
.sign { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8mm; margin-top: 7mm; text-align: center; font-size: 12px; }
.sign div { border-top: 1px solid var(--ink); padding-top: 1.5mm; } .sign small { display: block; color: var(--muted); min-height: 1.5em; }
.foot { display: flex; justify-content: space-between; margin-top: 5mm; color: var(--muted); font-size: 10px; border-top: 1px solid var(--line); padding-top: 1.5mm; }
.mark { position: absolute; inset: 40% 0 auto; text-align: center; font-size: 64px; font-weight: 700; transform: rotate(-14deg); opacity: .13; pointer-events: none; }
.mark.void { color: #b02a22; opacity: .2; }
.bar { text-align: center; margin: 10px; } .bar button { font: 700 14px Gamila, sans-serif; border: 0; border-radius: 10px; padding: 9px 22px; cursor: pointer; background: var(--ink); color: #fff; }
.list { width: 210mm; margin: 14px auto; background: #fff; padding: 9mm 11mm; } .list table td { color: var(--ink); width: auto; } .list th { text-align: start; background: var(--sunk); padding: 1.6mm 2mm; border-bottom: 1px solid var(--line); }
.list .tot td { font-weight: 700; border-top: 1.5px solid var(--ink); }
@media print { body { background: #fff; } .doc, .list { margin: 0; } .bar { display: none; } }`;

const shell = (title, body, css = '') => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | وريف</title><link rel="icon" href="/img/favicon.png"><style>${VOUCHER_CSS}${css}</style></head><body>
<div class="bar"><button type="button" id="print">طباعة أو حفظ PDF</button></div>${body}<script src="/print.js"></script></body></html>`;

export function renderVoucher(v) {
  const mark = v.status === 'void' ? '<div class="mark void">ملغي</div>' : v.status === 'pending' ? '<div class="mark">بانتظار الاعتماد</div>' : v.status === 'rejected' ? '<div class="mark void">مرفوض</div>' : '';
  return shell(`سند صرف ${v.number}`, `
<article class="doc">
  <div class="band"></div>${mark}
  <header>
    <img class="logo" src="${logo()}" alt="وريف">
    <div class="title"><h1>سند صرف</h1><span>Payment Voucher · ${esc(ORG)}</span></div>
    <dl class="meta"><dt>رقم السند</dt><dd>${esc(v.number)}</dd><dt>التاريخ</dt><dd>${esc(v.date)}</dd><dt></dt><dd style="font-weight:400">${esc(hijri(v.date))}</dd></dl>
  </header>
  <div class="amount"><div class="box"><b>${money(v.amount)}</b><span>ريال سعودي</span></div><div class="words">${esc(amountWords(v.amount))}</div></div>
  <table><tbody>
    <tr><td>يُصرف للسيد / السادة</td><td><b>${esc(v.payee)}</b>${v.payee_vat ? ` · الرقم الضريبي ${esc(v.payee_vat)}` : ''}</td></tr>
    <tr><td>وذلك مقابل</td><td>${esc(v.description || '—')}</td></tr>
    <tr><td>البند</td><td>${esc(CATEGORIES[v.category] || v.category)}</td></tr>
    <tr><td>طريقة الدفع</td><td>${esc(METHODS[v.method])}${v.method_ref ? ` · ${esc(v.method === 'cheque' ? 'رقم الشيك' : 'المرجع')} ${esc(v.method_ref)}` : ''}</td></tr>
    ${v.vat ? `<tr><td>الضريبة</td><td>المبلغ قبل الضريبة ${money(v.amount - v.vat)} · ضريبة القيمة المضافة ${money(v.vat)}</td></tr>` : ''}
    ${v.status === 'void' ? `<tr><td>سبب الإلغاء</td><td>${esc(v.void_reason)} · ${esc(v.voided_name || '')} ${esc(stamp(v.voided_at))}</td></tr>` : ''}
    ${v.status === 'rejected' ? `<tr><td>سبب الرفض</td><td>${esc(v.response)}</td></tr>` : ''}
  </tbody></table>
  <div class="sign">
    <div>المحاسب<small>${esc(v.created_name || '')}</small></div>
    <div>المعتمد<small>${v.status === 'approved' ? `${esc(v.decided_name || '')} · ${esc(stamp(v.decided_at).slice(0, 10))}` : ''}</small></div>
    <div>المستلم<small>الاسم والتوقيع</small></div>
  </div>
  <div class="foot"><span>${esc(ORG)} · سند صرف ${esc(v.number)}</span><span>${esc(gregorian(v.date))}</span></div>
</article>`);
}

/** The month's expenses by category, then every approved voucher: print or save as PDF. */
export function renderExpenses(d) {
  const rows = d.vouchers.filter((v) => v.status === 'approved');
  const cats = d.byCategory;
  return shell(`المصروفات ${d.month}`, `
<section class="list">
  <header style="grid-template-columns:auto 1fr auto"><img class="logo" src="${logo()}" alt="وريف">
    <div class="title"><h1>المصروفات وسندات الصرف</h1><span>${esc(ORG)} · من ${esc(d.period.from)} إلى ${esc(d.period.to)}</span></div>
    <dl class="meta"><dt>المصروفات</dt><dd>${money(d.totals.expenses)}</dd><dt>دفعات التجار</dt><dd>${money(d.totals.merchants)}</dd><dt>عهد مصروفة</dt><dd>${money(d.totals.custody)}</dd><dt>الضريبة</dt><dd>${money(d.totals.vat)}</dd></dl></header>
  <h3>حسب البند (المعتمد فقط)</h3>
  <table><thead><tr><th>البند</th><th>عدد السندات والفواتير</th><th>المبلغ</th><th>منه من العهد</th><th>منه الضريبة</th></tr></thead><tbody>
    ${cats.length ? cats.map((c) => `<tr><td>${esc(c.name)}${c.expense ? '' : ' <small>(ليست مصروف)</small>'}</td><td>${c.count}</td><td>${money(c.amount)}</td><td>${c.fromCustody ? money(c.fromCustody) : '—'}</td><td>${money(c.vat)}</td></tr>`).join('') : '<tr><td colspan="5">لا توجد سندات معتمدة</td></tr>'}
    <tr class="tot"><td>إجمالي السندات المعتمدة</td><td></td><td>${money(d.totals.paid)}</td><td></td><td></td></tr>
  </tbody></table>
  ${d.custodyLines.length ? `<h3>مصروفات من العهد</h3>
  <table><thead><tr><th>التاريخ</th><th>العهدة</th><th>الموظف</th><th>البند</th><th>الجهة</th><th>المبلغ</th><th>البيان</th></tr></thead><tbody>
    ${d.custodyLines.map((l) => `<tr><td class="d">${esc(l.date)}</td><td>${esc(l.custody_number)}</td><td>${esc(l.holder)}</td><td>${esc(CATEGORIES[l.category] || '')}</td><td>${esc(l.vendor)}</td><td>${money(l.amount)}</td><td>${esc(l.description)}</td></tr>`).join('')}
  </tbody></table>` : ''}
  <h3>السندات المعتمدة</h3>
  <table><thead><tr><th>رقم السند</th><th>التاريخ</th><th>المستفيد</th><th>البند</th><th>الدفع</th><th>المبلغ</th><th>البيان</th></tr></thead><tbody>
    ${rows.length ? rows.slice().reverse().map((v) => `<tr><td>${esc(v.number)}</td><td class="d">${esc(v.date)}</td><td>${esc(v.payee)}</td><td>${esc(v.category_name)}</td><td>${esc(v.method_name)}</td><td>${money(v.amount)}</td><td>${esc(v.description)}</td></tr>`).join('') : '<tr><td colspan="7">لا توجد سندات معتمدة</td></tr>'}
  </tbody></table>
  <div class="sign" style="grid-template-columns:1fr 1fr"><div>المحاسب</div><div>المدير</div></div>
  <p class="note">إجمالي السندات يشمل دفعات التجار والعهد المصروفة، وهي ما تنحسب مصروف. المصروفات = سندات بنود المصروفات + فواتير العهد المعتمدة.</p>
  <div class="foot"><span>${esc(ORG)}</span><span>صدر ${esc(stamp(Date.now()))}</span></div>
</section>`, '@page { size: A4; margin: 0; } .list { padding: 12mm 13mm; } .list tr { break-inside: avoid; } .note { color: var(--muted); font-size: 11px; margin: 3mm 0 0; }');
}

export const canSeeTreasury = isFinance;
