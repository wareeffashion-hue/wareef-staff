// The accountant's running books (الدفاتر التراكمية) and notes.
//
// Cash book: two accounts, the cash box (الصندوق) and the bank (البنك). Each movement keeps a running balance.
// - Money in: an entry (sales takings, an owner's top-up, the opening balance), plus cash a custody holder
//   hands back once the owner approves it.
// - Money out: every approved payment voucher, from the cash box when paid in cash and from the bank otherwise
//   (transfer, cheque, card). That includes the vouchers that pay out a cash custody.
// - A transfer moves money between the box and the bank (a bank deposit, or cash drawn from the bank).
// Entries follow the vouchers' rule: the owner's own count at once, the accountant's wait for the owner's
// approval, and only approved ones count. Nothing is deleted: a wrong entry is voided with a reason and stays
// on the printed book. A closed payroll month locks its entries.
//
// Notes: dated, kept in full, on a voucher, a custody, a merchant, or general. A wrong note is voided with a
// reason, never edited or deleted.
import { readFileSync } from 'node:fs';
import { audit } from '../db.js';
import { HttpError } from '../http.js';
import { addDays, localDate, localTime } from '../time.js';
import { assertOpen } from '../monthly.js';
import { notifyManager } from '../notify.js';
import * as msg from '../messages.js';
import { link, toUser } from './alerts.js';
import { logChange } from './changelog.js';
import { gregorian } from './decisions.js';
import { escHtml as esc, needDate, num, requireFinance, text } from './util.js';

const ORG = 'مؤسسة تصاميم وريف التجارية';
export const ACCOUNTS = { cash: 'الصندوق', bank: 'البنك' };
const KINDS = { in: 'إيداع', transfer: 'تحويل' };
const STATUS = { pending: 'بانتظار الاعتماد', approved: 'معتمد', rejected: 'مرفوض', void: 'ملغي' };
const ROW_KIND = { in: 'إيداع', transfer_in: 'تحويل وارد', transfer_out: 'تحويل صادر', voucher: 'سند صرف', custody_return: 'مرجع من عهدة' };
export const NOTE_TYPES = { general: 'عامة', voucher: 'سند صرف', custody: 'عهدة', merchant: 'تاجر' };
const round2 = (v) => Math.round(v * 100) / 100;
const logo = () => `data:image/png;base64,${readFileSync(new URL('./assets/logo.png', import.meta.url)).toString('base64')}`;
const other = (a) => (a === 'cash' ? 'bank' : 'cash');
const account = (a) => (ACCOUNTS[a] ? a : null);

// ------------------------------------------------------------------ cash book

/** Every approved movement on one account, oldest first, with the balance after each. */
function movements(db, acc) {
  const rows = [];
  for (const e of db.prepare("SELECT * FROM cash_entries WHERE status = 'approved' AND (account = ? OR to_account = ?)").all(acc, acc)) {
    const kind = e.kind === 'in' ? 'in' : e.account === acc ? 'transfer_out' : 'transfer_in';
    const what = e.kind === 'in' ? e.source : `من ${ACCOUNTS[e.account]} إلى ${ACCOUNTS[e.to_account]}`;
    rows.push({ date: e.date, kind, ref: `د-${e.id}`, description: [what, e.description].filter(Boolean).join(' · '),
      in: kind === 'transfer_out' ? 0 : e.amount, out: kind === 'transfer_out' ? e.amount : 0, at: e.created_at, id: e.id, entry: true });
  }
  const paid = acc === 'cash' ? "method = 'cash'" : "method <> 'cash'";
  for (const v of db.prepare(`SELECT * FROM vouchers WHERE status = 'approved' AND ${paid}`).all()) {
    rows.push({ date: v.date, kind: 'voucher', ref: v.number, description: [v.payee, v.description].filter(Boolean).join(' · '), in: 0, out: v.amount, at: v.created_at, id: v.id });
  }
  if (acc === 'cash') {
    for (const l of db.prepare(`SELECT l.*, c.number, u.name AS holder FROM custody_lines l JOIN cash_custody c ON c.id = l.custody_id LEFT JOIN users u ON u.id = c.user_id
      WHERE l.kind = 'return' AND l.status = 'approved' AND l.voided = 0`).all()) {
      rows.push({ date: l.date, kind: 'custody_return', ref: l.number, description: [l.holder, l.description].filter(Boolean).join(' · '), in: l.amount, out: 0, at: l.created_at, id: l.id });
    }
  }
  rows.sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at || a.id - b.id);
  let bal = 0;
  return rows.map((r) => { bal = round2(bal + r.in - r.out); return { ...r, kind_name: ROW_KIND[r.kind], balance: bal }; });
}

const balanceOf = (db, acc) => { const m = movements(db, acc); return m.length ? m[m.length - 1].balance : 0; };

const entryView = (db, e) => ({ ...e, kind_name: KINDS[e.kind], account_name: ACCOUNTS[e.account], to_name: e.to_account ? ACCOUNTS[e.to_account] : '', status_name: STATUS[e.status],
  created_name: db.prepare('SELECT name FROM users WHERE id = ?').get(e.created_by)?.name || '', decided_name: e.decided_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(e.decided_by)?.name || '' : '' });

const entryRow = (db, id) => {
  const e = db.prepare('SELECT * FROM cash_entries WHERE id = ?').get(Number(id));
  if (!e) throw new HttpError(404, 'الحركة غير موجودة');
  return e;
};

/** The book for one account and period: balance brought forward, movements, totals; plus both balances and the entries waiting. */
export function ledger(db, user, { account: a, from, to } = {}) {
  requireFinance(user);
  const acc = account(a) || 'cash';
  const t = needDate(to, localDate());
  const f = needDate(from, `${t.slice(0, 7)}-01`);
  if (f > t) throw new HttpError(400, 'تاريخ البداية بعد تاريخ النهاية');
  const all = movements(db, acc);
  const before = all.filter((r) => r.date < f);
  const rows = all.filter((r) => r.date >= f && r.date <= t);
  const opening = before.length ? before[before.length - 1].balance : 0;
  const closing = rows.length ? rows[rows.length - 1].balance : opening;
  const entries = db.prepare(`SELECT * FROM cash_entries WHERE (status = 'pending') OR (date BETWEEN ? AND ? AND (account = ? OR to_account = ?)) ORDER BY date DESC, id DESC`)
    .all(f, t, acc, acc).map((e) => entryView(db, e));
  return {
    account: acc, account_name: ACCOUNTS[acc], from: f, to: t, opening, closing, rows,
    totals: { in: round2(rows.reduce((x, r) => x + r.in, 0)), out: round2(rows.reduce((x, r) => x + r.out, 0)) },
    balances: { cash: balanceOf(db, 'cash'), bank: balanceOf(db, 'bank') },
    entries, pending: db.prepare("SELECT COUNT(*) n FROM cash_entries WHERE status = 'pending'").get().n,
    voided: db.prepare("SELECT * FROM cash_entries WHERE status IN ('void', 'rejected') AND date BETWEEN ? AND ? AND (account = ? OR to_account = ?) ORDER BY date, id").all(f, t, acc, acc).map((e) => entryView(db, e)),
    accounts: ACCOUNTS, canDecide: user.role === 'admin',
  };
}

/** Money into the box or the bank, or a transfer between them. The owner's count at once; the accountant's wait for approval. */
export function addEntry(db, user, b) {
  requireFinance(user);
  const kind = KINDS[b.kind] ? b.kind : null;
  if (!kind) throw new HttpError(400, 'اختر نوع الحركة');
  const acc = account(b.account);
  if (!acc) throw new HttpError(400, kind === 'transfer' ? 'اختر من وين ينتقل المبلغ' : 'اختر الصندوق أو البنك');
  const date = needDate(b.date, localDate());
  assertOpen(db, date);
  const amount = num(b.amount, 0.01, 1e8);
  const source = text(b.source, 120);
  if (kind === 'in' && !source) throw new HttpError(400, 'اكتب مصدر المبلغ (مثال: مبيعات اليوم، تغذية من المالك، رصيد افتتاحي)');
  if (kind === 'transfer') {
    const bal = balanceOf(db, acc);
    if (amount > bal) throw new HttpError(400, `رصيد ${ACCOUNTS[acc]} في الدفتر ${bal} ر.س بس. سجّل الرصيد الافتتاحي أو الإيداع أول`);
  }
  const owner = user.role === 'admin';
  const now = Date.now();
  const id = Number(db.prepare(`INSERT INTO cash_entries (date, kind, account, to_account, amount, source, description, status, created_by, created_at, decided_by, decided_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(date, kind, acc, kind === 'transfer' ? other(acc) : null, amount, kind === 'in' ? source : '', text(b.description, 400),
    owner ? 'approved' : 'pending', user.id, now, owner ? user.id : null, owner ? now : null).lastInsertRowid);
  const e = entryView(db, entryRow(db, id));
  const what = kind === 'in' ? `إيداع في ${e.account_name}` : `تحويل من ${e.account_name} إلى ${e.to_name}`;
  audit(db, user.id, `cash.${kind}`, null, { id, amount, account: acc });
  logChange(db, { actor: user, area: 'treasury', action: owner ? `${what} (معتمد)` : what, ref: `د-${id}`, after: `${amount} ر.س`, reason: [source, e.description].filter(Boolean).join(' · ') });
  if (!owner) {
    notifyManager(db, 'cash_entry', msg.card({ icon: '🏦', title: 'حركة صندوق بانتظار اعتمادك', manager: true,
      fields: [['الحركة', what], ['المبلغ', `${amount} ر.س`], ['التاريخ', date], ['أعدّها', e.created_name]],
      quote: [source, e.description].filter(Boolean).join(' · ') || undefined, link: link(db, '#/treasury') }), `cash:new:${id}`);
  }
  return { ok: true, entry: e };
}

export function decideEntry(db, user, id, b) {
  requireFinance(user);
  if (user.role !== 'admin') throw new HttpError(403, 'اعتماد حركات الصندوق عند المدير');
  const e = entryRow(db, id);
  if (e.status !== 'pending') throw new HttpError(400, 'الحركة مو بانتظار الاعتماد');
  const status = b.status === 'approved' ? 'approved' : b.status === 'rejected' ? 'rejected' : null;
  if (!status) throw new HttpError(400, 'اختر اعتماد أو رفض');
  const response = text(b.response, 300);
  if (status === 'rejected' && !response) throw new HttpError(400, 'اكتب سبب الرفض');
  assertOpen(db, e.date);
  if (status === 'approved' && e.kind === 'transfer' && e.amount > balanceOf(db, e.account)) {
    throw new HttpError(400, `رصيد ${ACCOUNTS[e.account]} في الدفتر ما يغطي التحويل`);
  }
  db.prepare('UPDATE cash_entries SET status = ?, response = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, response, user.id, Date.now(), e.id);
  audit(db, user.id, `cash.${status}`, null, { id: e.id });
  logChange(db, { actor: user, area: 'treasury', action: status === 'approved' ? 'اعتماد حركة صندوق' : 'رفض حركة صندوق', ref: `د-${e.id}`, before: STATUS.pending, after: STATUS[status], reason: response });
  if (e.created_by && e.created_by !== user.id) {
    toUser(db, e.created_by, 'cash_entry_status', msg.card({ icon: status === 'approved' ? '✅' : '↩️', title: status === 'approved' ? 'اعتُمدت حركة الصندوق' : 'رُفضت حركة الصندوق',
      fields: [['الحركة', `${KINDS[e.kind]} · ${ACCOUNTS[e.account]}`], ['المبلغ', `${e.amount} ر.س`]], quote: response || undefined, link: link(db, '#/treasury') }), `cash:${status}:${e.id}`);
  }
  return { ok: true, entry: entryView(db, entryRow(db, e.id)) };
}

/** The owner voids any entry; the accountant only their own that is not approved. It stays on the book as voided. */
export function voidCashEntry(db, user, id, b) {
  requireFinance(user);
  const e = entryRow(db, id);
  if (e.status === 'void') throw new HttpError(400, 'الحركة ملغية من قبل');
  if (user.role !== 'admin' && (e.created_by !== user.id || e.status === 'approved')) throw new HttpError(403, 'إلغاء الحركة المعتمدة عند المدير');
  const reason = text(b.reason, 300);
  if (!reason) throw new HttpError(400, 'اكتب سبب الإلغاء');
  assertOpen(db, e.date);
  db.prepare("UPDATE cash_entries SET status = 'void', void_reason = ? WHERE id = ?").run(reason, e.id);
  audit(db, user.id, 'cash.void', null, { id: e.id, reason });
  logChange(db, { actor: user, area: 'treasury', action: 'إلغاء حركة صندوق', ref: `د-${e.id}`, before: `${STATUS[e.status]} · ${e.amount} ر.س`, after: 'ملغية', reason });
  return { ok: true };
}

// ------------------------------------------------------------------ notes

/** What a note is about, by type and id, or by number for vouchers and custody. */
function resolveRef(db, type, b) {
  if (type === 'general') return null;
  const byNumber = text(b.ref_number, 30);
  if (type === 'voucher') {
    const v = byNumber ? db.prepare('SELECT id FROM vouchers WHERE number = ?').get(byNumber) : db.prepare('SELECT id FROM vouchers WHERE id = ?').get(Number(b.ref_id));
    if (!v) throw new HttpError(400, 'ما لقيت سند بهذا الرقم');
    return v.id;
  }
  if (type === 'custody') {
    const c = byNumber ? db.prepare('SELECT id FROM cash_custody WHERE number = ?').get(byNumber) : db.prepare('SELECT id FROM cash_custody WHERE id = ?').get(Number(b.ref_id));
    if (!c) throw new HttpError(400, 'ما لقيت عهدة بهذا الرقم');
    return c.id;
  }
  const m = db.prepare('SELECT id FROM merchants WHERE id = ?').get(Number(b.ref_id));
  if (!m) throw new HttpError(400, 'اختر التاجر');
  return m.id;
}

function refLabel(db, type, id) {
  if (type === 'voucher') { const v = db.prepare('SELECT number, payee FROM vouchers WHERE id = ?').get(id); return v ? `${v.number} · ${v.payee}` : ''; }
  if (type === 'custody') { const c = db.prepare('SELECT c.number, u.name FROM cash_custody c LEFT JOIN users u ON u.id = c.user_id WHERE c.id = ?').get(id); return c ? `${c.number} · ${c.name}` : ''; }
  if (type === 'merchant') return db.prepare('SELECT name FROM merchants WHERE id = ?').get(id)?.name || '';
  return '';
}

const noteView = (db, n) => ({ ...n, type_name: NOTE_TYPES[n.ref_type], ref_label: refLabel(db, n.ref_type, n.ref_id),
  created_name: db.prepare('SELECT name FROM users WHERE id = ?').get(n.created_by)?.name || '' });

export function addNote(db, user, b) {
  requireFinance(user);
  const type = NOTE_TYPES[b.ref_type] ? b.ref_type : 'general';
  const body = text(b.body, 2000);
  if (!body) throw new HttpError(400, 'اكتب الملاحظة');
  const refId = resolveRef(db, type, b);
  const date = needDate(b.date, localDate());
  const id = Number(db.prepare('INSERT INTO treasury_notes (date, ref_type, ref_id, body, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(date, type, refId, body, user.id, Date.now()).lastInsertRowid);
  const n = noteView(db, db.prepare('SELECT * FROM treasury_notes WHERE id = ?').get(id));
  audit(db, user.id, 'treasury.note', null, { id, type });
  logChange(db, { actor: user, area: 'treasury', action: 'ملاحظة محاسب', ref: n.ref_label ? `${n.type_name} · ${n.ref_label}` : NOTE_TYPES.general, after: body.slice(0, 120) });
  return { ok: true, note: n };
}

export function voidNote(db, user, id, b) {
  requireFinance(user);
  const n = db.prepare('SELECT * FROM treasury_notes WHERE id = ?').get(Number(id));
  if (!n) throw new HttpError(404, 'الملاحظة غير موجودة');
  if (n.voided) throw new HttpError(400, 'الملاحظة ملغية من قبل');
  if (user.role !== 'admin' && n.created_by !== user.id) throw new HttpError(403, 'تلغي ملاحظاتك بس');
  const reason = text(b.reason, 300);
  if (!reason) throw new HttpError(400, 'اكتب سبب الإلغاء');
  db.prepare('UPDATE treasury_notes SET voided = 1, void_reason = ? WHERE id = ?').run(reason, n.id);
  logChange(db, { actor: user, area: 'treasury', action: 'إلغاء ملاحظة محاسب', ref: NOTE_TYPES[n.ref_type], before: n.body.slice(0, 120), after: 'ملغية', reason });
  return { ok: true };
}

/** Notes, newest first: all of a period, or every note on one voucher, custody or merchant. Voided ones stay, marked. */
export function listNotes(db, user, { type = '', ref = '', from, to, q = '' } = {}) {
  requireFinance(user);
  const where = [];
  const args = [];
  if (NOTE_TYPES[type]) { where.push('ref_type = ?'); args.push(type); }
  if (NOTE_TYPES[type] && type !== 'general' && ref) { where.push('ref_id = ?'); args.push(Number(ref)); }
  let f = null;
  let t = null;
  if (!ref) {
    t = needDate(to, localDate());
    f = needDate(from, addDays(t, -90));
    where.push('date BETWEEN ? AND ?'); args.push(f, t);
  }
  const words = text(q, 80);
  if (words) { where.push('body LIKE ?'); args.push(`%${words}%`); }
  const notes = db.prepare(`SELECT * FROM treasury_notes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY date DESC, id DESC LIMIT 500`).all(...args).map((n) => noteView(db, n));
  return { notes, from: f, to: t, types: NOTE_TYPES, canVoidAll: user.role === 'admin',
    merchants: db.prepare('SELECT id, name FROM merchants ORDER BY name').all() };
}

/** Every note on one item, oldest first, for its printed page. */
export const notesFor = (db, type, id) => db.prepare('SELECT n.*, u.name AS created_name FROM treasury_notes n LEFT JOIN users u ON u.id = n.created_by WHERE ref_type = ? AND ref_id = ? ORDER BY date, id').all(type, id);

// ------------------------------------------------------------------ export and printing

export function ledgerCsv(db, user, { from, to }) {
  const cash = ledger(db, user, { account: 'cash', from, to });
  const bank = ledger(db, user, { account: 'bank', from, to });
  const notes = listNotes(db, user, { from: cash.from, to: cash.to }).notes;
  const book = (l) => ({ title: `دفتر ${l.account_name} من ${l.from} إلى ${l.to}`, head: ['التاريخ', 'النوع', 'المرجع', 'البيان', 'وارد', 'صادر', 'الرصيد'],
    rows: [[l.from, 'رصيد منقول', '', '', '', '', l.opening], ...l.rows.map((r) => [r.date, r.kind_name, r.ref, r.description, r.in || '', r.out || '', r.balance]),
      [l.to, 'الرصيد في نهاية الفترة', '', '', l.totals.in, l.totals.out, l.closing]] });
  return {
    from: cash.from, to: cash.to,
    sections: [book(cash), book(bank),
      { title: 'حركات ملغية أو مرفوضة', head: ['المرجع', 'التاريخ', 'الحركة', 'المبلغ', 'الحالة', 'السبب'],
        rows: [...cash.voided, ...bank.voided.filter((e) => !cash.voided.some((x) => x.id === e.id))].map((e) => [`د-${e.id}`, e.date, `${e.kind_name} · ${e.account_name}${e.to_name ? ` ← ${e.to_name}` : ''}`, e.amount, e.status_name, e.void_reason || e.response]) },
      { title: `ملاحظات المحاسب من ${cash.from} إلى ${cash.to}`, head: ['التاريخ', 'النوع', 'تخص', 'الملاحظة', 'كتبها', 'الحالة'],
        rows: notes.map((n) => [n.date, n.type_name, n.ref_label, n.body, n.created_name, n.voided ? `ملغية: ${n.void_reason}` : '']) }],
  };
}

const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const CSS = `@font-face { font-family: Brackets; src: url("/fonts/brackets.ttf") format("truetype"); unicode-range: U+0028-0029, U+005B-005D, U+007B-007D; }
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
.kp { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; margin: 5mm 0; } .kp div { border: 1px solid var(--line); border-radius: 3mm; padding: 2mm 3mm; }
.kp b { display: block; font-size: 15px; font-variant-numeric: tabular-nums; } .kp span { color: var(--muted); font-size: 10.5px; } .kp .main { border: 1.5px solid var(--ink); }
table { width: 100%; border-collapse: collapse; font-size: 11.5px; font-variant-numeric: tabular-nums; }
th { background: var(--sunk); text-align: start; padding: 1.5mm 2mm; } td.d { white-space: nowrap; } td { border-bottom: 1px solid var(--line); padding: 1.5mm 2mm; vertical-align: top; }
tr.carry td { background: var(--sunk); font-weight: 700; } h3 { font-size: 13.5px; margin: 6mm 0 2mm; } .muted { color: var(--muted); } s { color: var(--muted); }
.sign { display: grid; grid-template-columns: 1fr 1fr; gap: 14mm; margin-top: 14mm; text-align: center; } .sign div { border-top: 1px solid var(--ink); padding-top: 1.5mm; }
.foot { margin-top: 8mm; display: flex; justify-content: space-between; color: var(--muted); font-size: 10px; border-top: 1px solid var(--line); padding-top: 1.5mm; }
.bar { text-align: center; margin: 10px; } .bar button { font: 700 14px Gamila, sans-serif; border: 0; border-radius: 10px; padding: 9px 22px; cursor: pointer; background: var(--ink); color: #fff; }
@media print { body { background: #fff; } .doc { margin: 0; } .bar { display: none; } tr { break-inside: avoid; } }`;

const page = (title, head, body) => `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | وريف</title><link rel="icon" href="/img/favicon.png"><style>${CSS}</style></head><body>
<div class="bar"><button type="button" id="print">طباعة أو حفظ PDF</button></div>
<article class="doc"><div class="band"></div>
  <header><img src="${logo()}" alt="وريف"><div><h1>${esc(title)}</h1><span class="sub">${esc(ORG)}</span></div><dl>${head}</dl></header>
  ${body}
  <div class="foot"><span>${esc(ORG)} · ${esc(title)}</span><span>صدر ${esc(gregorian(localDate()))} ${esc(localTime(Date.now()))}</span></div>
</article><script src="/print.js"></script></body></html>`;

export function renderLedger(l) {
  return page(`دفتر ${l.account_name}`, `<dt>الحساب</dt><dd>${esc(l.account_name)}</dd><dt>الفترة</dt><dd>${esc(l.from)} – ${esc(l.to)}</dd>`, `
  <div class="kp"><div><b>${money(l.opening)}</b><span>رصيد أول الفترة</span></div><div><b>${money(l.totals.in)}</b><span>الوارد</span></div>
    <div><b>${money(l.totals.out)}</b><span>الصادر</span></div><div class="main"><b>${money(l.closing)}</b><span>الرصيد في نهاية الفترة</span></div></div>
  <table><thead><tr><th>التاريخ</th><th>النوع</th><th>المرجع</th><th>البيان</th><th>وارد</th><th>صادر</th><th>الرصيد</th></tr></thead><tbody>
    <tr class="carry"><td class="d">${esc(l.from)}</td><td colspan="5">رصيد منقول</td><td>${money(l.opening)}</td></tr>
    ${l.rows.map((r) => `<tr><td class="d">${esc(r.date)}</td><td>${esc(r.kind_name)}</td><td>${esc(r.ref)}</td><td>${esc(r.description)}</td><td>${r.in ? money(r.in) : ''}</td><td>${r.out ? money(r.out) : ''}</td><td>${money(r.balance)}</td></tr>`).join('')}
    <tr class="carry"><td class="d">${esc(l.to)}</td><td colspan="5">الرصيد في نهاية الفترة</td><td>${money(l.closing)}</td></tr>
  </tbody></table>
  <p class="muted">الوارد: الإيداعات المعتمدة والتحويلات الواردة${l.account === 'cash' ? ' والمبالغ المرجعة من العهد بعد اعتمادها' : ''}. الصادر: سندات الصرف المعتمدة ${l.account === 'cash' ? 'المدفوعة نقداً' : 'بالتحويل والشيك والبطاقة'} والتحويلات الصادرة.</p>
  ${l.voided.length ? `<h3>حركات ملغية أو مرفوضة في الفترة</h3><table><thead><tr><th>المرجع</th><th>التاريخ</th><th>الحركة</th><th>المبلغ</th><th>الحالة</th><th>السبب</th></tr></thead><tbody>
    ${l.voided.map((e) => `<tr><td>د-${e.id}</td><td class="d">${esc(e.date)}</td><td>${esc(e.kind_name)} · ${esc(e.account_name)}${e.to_name ? ` ← ${esc(e.to_name)}` : ''}</td><td><s>${money(e.amount)}</s></td><td>${esc(e.status_name)}</td><td>${esc(e.void_reason || e.response)}</td></tr>`).join('')}</tbody></table>` : ''}
  <div class="sign"><div>المحاسب</div><div>المدير</div></div>`);
}

export function renderNotes(d) {
  return page('ملاحظات المحاسب', d.from ? `<dt>الفترة</dt><dd>${esc(d.from)} – ${esc(d.to)}</dd><dt>العدد</dt><dd>${d.notes.length}</dd>` : `<dt>العدد</dt><dd>${d.notes.length}</dd>`, `
  <table style="margin-top:5mm"><thead><tr><th>التاريخ</th><th>تخص</th><th>الملاحظة</th><th>كتبها</th></tr></thead><tbody>
    ${d.notes.map((n) => `<tr><td class="d">${esc(n.date)}</td><td>${esc(n.type_name)}${n.ref_label ? `<br><span class="muted">${esc(n.ref_label)}</span>` : ''}</td>
      <td>${n.voided ? `<s>${esc(n.body)}</s><br><span class="muted">ملغية: ${esc(n.void_reason)}</span>` : esc(n.body)}</td><td>${esc(n.created_name)}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">ما فيه ملاحظات</td></tr>'}
  </tbody></table>`);
}

/** A notes section for another printed page (merchant statement, custody statement). */
export const notesSection = (notes) => (notes.length ? `<h3>ملاحظات المحاسب</h3><table><thead><tr><th>التاريخ</th><th>الملاحظة</th><th>كتبها</th></tr></thead><tbody>
  ${notes.map((n) => `<tr><td class="d">${esc(n.date)}</td><td>${n.voided ? `<s>${esc(n.body)}</s> <span class="muted">ملغية: ${esc(n.void_reason)}</span>` : esc(n.body)}</td><td>${esc(n.created_name || '')}</td></tr>`).join('')}</tbody></table>` : '');
