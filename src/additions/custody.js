// Cash custody (العهد النقدية): money handed to an employee for a purpose, settled by expense receipts
// or by cash returned.
// - A custody is paid out by a payment voucher of category «custody», so it goes through the owner's
//   approval like any voucher and the cash box sees it. It is numbered on its own (ع-2026-0001).
// - Its state comes from its voucher and its lines: pending (voucher waiting), open, overdue (past its
//   settle-by date with money left), settled (nothing left), void (voucher rejected or voided).
// - Every line (a receipt, or cash handed back) waits for the owner: only an approved line lowers what the
//   holder owes (ذمة المستلم). The owner's own lines are approved as written; a rejected line stays owed.
// - The cash still in the custody's box is counted by hand (جرد). Cash expected in the box = the custody
//   less every line handed in that wasn't rejected. Counted less than expected is a shortage (عجز),
//   more is a surplus. Each count keeps what was expected at that moment, so it can be traced later.
// - Approved expense lines are expenses of their category in the month's expenses; cash returned is not.
// - Nothing is deleted: a line is voided with a reason. A closed payroll month locks its lines.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { audit, tx } from '../db.js';
import { HttpError } from '../http.js';
import { addDays, localDate, localTime } from '../time.js';
import { assertOpen } from '../monthly.js';
import { notifyManager } from '../notify.js';
import * as msg from '../messages.js';
import { link, toUser } from './alerts.js';
import { logChange } from './changelog.js';
import { gregorian, hijri } from './decisions.js';
import { CATEGORIES, EXPENSE_CATEGORIES, METHODS, amountWords, createVoucher, saveFile, voidVoucher } from './vouchers.js';
import { escHtml as esc, needDate, num, requireFinance, text } from './util.js';
import { notesFor, notesSection } from './ledger.js';

export const DEFAULT_DAYS = 7;
export const CUSTODY_STATUS = { pending: 'بانتظار اعتماد السند', open: 'مفتوحة', overdue: 'معلّقة', settled: 'مسوّاة', void: 'ملغية' };
const ORG = 'مؤسسة تصاميم وريف التجارية';
const REMIND_AT = '10:00';
const fileDir = () => join(dirname(config.dbPath), 'uploads', 'custody');
const logo = () => `data:image/png;base64,${readFileSync(new URL('./assets/logo.png', import.meta.url)).toString('base64')}`;
const round2 = (v) => Math.round(v * 100) / 100;

const BASE = `SELECT c.*, u.name AS holder, v.number AS voucher_number, v.status AS voucher_status, v.method, v.method_ref, v.void_reason, v.response,
  cr.name AS created_name, d.name AS approved_name, v.decided_at,
  COALESCE((SELECT SUM(amount) FROM custody_lines l WHERE l.custody_id = c.id AND l.voided = 0 AND l.status = 'approved' AND l.kind = 'expense'), 0) AS spent,
  COALESCE((SELECT SUM(amount) FROM custody_lines l WHERE l.custody_id = c.id AND l.voided = 0 AND l.status = 'approved' AND l.kind = 'return'), 0) AS returned,
  COALESCE((SELECT SUM(amount) FROM custody_lines l WHERE l.custody_id = c.id AND l.voided = 0 AND l.status = 'pending' AND l.kind = 'expense'), 0) AS pending_spent,
  COALESCE((SELECT SUM(amount) FROM custody_lines l WHERE l.custody_id = c.id AND l.voided = 0 AND l.status = 'pending' AND l.kind = 'return'), 0) AS pending_returned
  FROM cash_custody c JOIN users u ON u.id = c.user_id JOIN vouchers v ON v.id = c.voucher_id
  LEFT JOIN users cr ON cr.id = c.created_by LEFT JOIN users d ON d.id = v.decided_by`;

/**
 * remaining: what the holder still owes (the custody less approved lines).
 * waiting: lines handed in, waiting for the owner. expected: the cash that should be in the box now.
 */
function state(c, today = localDate(), count = null) {
  const remaining = round2(c.amount - c.spent - c.returned);
  const waiting = round2(c.pending_spent + c.pending_returned);
  const expected = round2(remaining - waiting);
  const status = c.voucher_status === 'pending' ? 'pending'
    : c.voucher_status !== 'approved' ? 'void'
      : remaining <= 0 ? 'settled' : c.due_date < today ? 'overdue' : 'open';
  const out = { ...c, spent: round2(c.spent), returned: round2(c.returned), pending_spent: round2(c.pending_spent), pending_returned: round2(c.pending_returned),
    remaining, waiting, expected, status, status_name: CUSTODY_STATUS[status], count: null };
  if (count) {
    const diff = round2(count.counted - count.expected);
    out.count = { ...count, diff, shortage: diff < 0 ? -diff : 0, surplus: diff > 0 ? diff : 0 };
  }
  return out;
}

const lastCount = (db, id) => db.prepare(`SELECT k.*, u.name AS counted_by FROM custody_counts k LEFT JOIN users u ON u.id = k.created_by
  WHERE k.custody_id = ? ORDER BY k.id DESC LIMIT 1`).get(id) || null;

export const LINE_STATUS = { pending: 'بانتظار الاعتماد', approved: 'معتمد', rejected: 'مرفوض' };
const linesOf = (db, id) => db.prepare(`SELECT l.*, u.name AS created_name, d.name AS decided_name FROM custody_lines l LEFT JOIN users u ON u.id = l.created_by
  LEFT JOIN users d ON d.id = l.decided_by WHERE l.custody_id = ? ORDER BY l.date, l.id`).all(id)
  .map((l) => ({ ...l, category_name: CATEGORIES[l.category] || '', status_name: l.voided ? 'ملغية' : LINE_STATUS[l.status], attachment: !!l.attachment }));
const countsOf = (db, id) => db.prepare(`SELECT k.*, u.name AS counted_by FROM custody_counts k LEFT JOIN users u ON u.id = k.created_by
  WHERE k.custody_id = ? ORDER BY k.id DESC`).all(id).map((k) => ({ ...k, diff: round2(k.counted - k.expected) }));

const one = (db, id) => {
  const c = db.prepare(`${BASE} WHERE c.id = ?`).get(Number(id));
  if (!c) throw new HttpError(404, 'العهدة غير موجودة');
  return state(c, localDate(), lastCount(db, c.id));
};

/** Every custody, newest first (custody is followed until it is settled, whatever the month). */
export function listCustody(db, user, { status = 'active' } = {}) {
  requireFinance(user);
  const all = db.prepare(`${BASE} ORDER BY c.date DESC, c.id DESC LIMIT 1000`).all().map((c) => state(c, localDate(), lastCount(db, c.id)));
  const active = all.filter((c) => ['pending', 'open', 'overdue'].includes(c.status));
  const rows = status === 'active' ? active : status === 'closed' ? all.filter((c) => !active.includes(c)) : all;
  return {
    custody: rows.map((c) => ({ ...c, lines: linesOf(db, c.id) })),
    counts: { open: active.filter((c) => c.status !== 'pending').length, overdue: active.filter((c) => c.status === 'overdue').length, pending: active.filter((c) => c.status === 'pending').length,
      lines: db.prepare("SELECT COUNT(*) n FROM custody_lines WHERE status = 'pending' AND voided = 0").get().n,
      shortage: active.filter((c) => c.count?.shortage).length },
    mine: active.filter((c) => c.user_id === user.id),
    canDecide: user.role === 'admin',
    outstanding: round2(active.filter((c) => c.status !== 'pending').reduce((t, c) => t + c.remaining, 0)),
    people: db.prepare("SELECT id, name FROM users WHERE role = 'employee' AND active = 1 ORDER BY name").all(),
    categories: EXPENSE_CATEGORIES, methods: METHODS, statuses: CUSTODY_STATUS, defaultDays: DEFAULT_DAYS,
  };
}

export function custodyDetail(db, user, id) {
  requireFinance(user);
  const c = one(db, id);
  return { custody: { ...c, lines: linesOf(db, c.id), counts: countsOf(db, c.id), notes: notesFor(db, 'custody', c.id) } };
}

const nextNumber = (db, date) => {
  const year = Number(date.slice(0, 4));
  const seq = (db.prepare('SELECT MAX(seq) s FROM cash_custody WHERE year = ?').get(year).s || 0) + 1;
  return { year, seq, number: `ع-${year}-${String(seq).padStart(4, '0')}` };
};

/** Hand a custody to an employee: its payment voucher goes to the owner like any voucher. */
export function createCustody(db, user, b) {
  requireFinance(user);
  const holder = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'employee' AND active = 1").get(Number(b.user_id));
  if (!holder) throw new HttpError(400, 'اختر الموظف المستلم');
  if (holder.id === user.id && user.role !== 'admin') throw new HttpError(403, 'ما تقدر تصرف عهدة لنفسك');
  const purpose = text(b.purpose, 300);
  if (!purpose) throw new HttpError(400, 'اكتب الغرض من العهدة');
  const amount = num(b.amount, 0.01, 1e7);
  const date = needDate(b.date, localDate());
  const due = needDate(b.due_date, addDays(date, DEFAULT_DAYS));
  if (due < date) throw new HttpError(400, 'موعد التسوية قبل تاريخ العهدة');
  let custodyId = null;
  let number = '';
  const r = createVoucher(db, user, {
    date, payee: holder.name, category: 'custody', method: b.method || 'cash', method_ref: b.method_ref, amount, vat: 0,
    description: `عهدة نقدية: ${purpose}`,
  }, {
    internal: true,
    after: (voucherId) => {
      const n = nextNumber(db, date);
      number = n.number;
      custodyId = Number(db.prepare(`INSERT INTO cash_custody (year, seq, number, user_id, voucher_id, date, due_date, amount, purpose, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(n.year, n.seq, n.number, holder.id, voucherId, date, due, amount, purpose, user.id, Date.now()).lastInsertRowid);
      db.prepare('UPDATE vouchers SET description = ? WHERE id = ?').run(`عهدة نقدية ${n.number}: ${purpose}`, voucherId);
    },
  });
  audit(db, user.id, 'custody.create', holder.id, { number, amount });
  // the owner's own custody is approved on the spot, so the holder hears now; otherwise when the voucher is approved
  if (r.voucher.status === 'approved') {
    toUser(db, holder.id, 'custody', msg.card({ icon: '💼', title: 'استلمت عهدة نقدية',
      fields: [['رقم العهدة', number], ['المبلغ', `${amount} ر.س`], ['سوّها قبل', due]], quote: purpose,
      steps: ['احتفظ بكل فاتورة وسلّمها للمحاسب', 'الباقي يرجع للمحاسب نقداً'], link: link(db) }), `custody:given:${custodyId}`);
  }
  return { ok: true, custody: one(db, custodyId), voucher: r.voucher };
}

const settledNotice = (db, c) => toUser(db, c.user_id, 'custody', msg.card({ icon: '✅', title: 'تسوّت عهدتك',
  fields: [['رقم العهدة', c.number], ['المبلغ', `${c.amount} ر.س`]], lines: ['شكراً، العهدة مقفلة.'], link: link(db) }), `custody:settled:${c.id}`);

/**
 * A receipt spent from the custody, or cash handed back. It waits for the owner (the owner's own line is
 * approved as written). Never more than the cash that should still be in the box.
 */
export function addLine(db, user, id, b) {
  requireFinance(user);
  const c = one(db, id);
  if (c.status === 'pending') throw new HttpError(400, 'سند العهدة لسا ما اعتُمد');
  if (c.status === 'void') throw new HttpError(400, 'العهدة ملغية');
  if (c.status === 'settled') throw new HttpError(400, 'العهدة مسوّاة بالكامل');
  const kind = b.kind === 'return' ? 'return' : 'expense';
  const amount = num(b.amount, 0.01, 1e7);
  if (amount > c.expected + 0.001) throw new HttpError(400, `المبلغ أكبر من المتبقي في العهدة (${c.expected} ر.س بعد الحركات اللي تنتظر الاعتماد)`);
  const date = needDate(b.date, localDate());
  if (date < c.date) throw new HttpError(400, 'التاريخ قبل تاريخ العهدة');
  assertOpen(db, date);
  let category = null;
  let vat = 0;
  if (kind === 'expense') {
    category = EXPENSE_CATEGORIES[b.category] ? b.category : null;
    if (!category) throw new HttpError(400, 'اختر بند المصروف');
    vat = b.vat === '' || b.vat === undefined || b.vat === null ? 0 : num(b.vat, 0, 1e7);
    if (vat > amount) throw new HttpError(400, 'الضريبة أكبر من المبلغ');
  }
  const owner = user.role === 'admin';
  const now = Date.now();
  const lineId = tx(db, () => Number(db.prepare(`INSERT INTO custody_lines (custody_id, date, kind, category, amount, vat, vendor, description, status, decided_by, decided_at, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(c.id, date, kind, category, amount, vat, text(b.vendor, 120), text(b.description, 400),
    owner ? 'approved' : 'pending', owner ? user.id : null, owner ? now : null, user.id, now).lastInsertRowid));
  if (b.attachment) db.prepare('UPDATE custody_lines SET attachment = ? WHERE id = ?').run(saveFile(lineId, b.attachment, fileDir()), lineId);
  const after = one(db, c.id);
  const what = kind === 'expense' ? `${CATEGORIES[category]} ${amount} ر.س` : `مبلغ مرجع ${amount} ر.س`;
  audit(db, user.id, `custody.${kind}`, c.user_id, { number: c.number, amount });
  logChange(db, { actor: user, area: 'treasury', action: kind === 'expense' ? 'مصروف من عهدة' : 'إرجاع مبلغ من عهدة', target: c.user_id,
    ref: `${c.number} · ${c.holder}`, before: `على المستلم ${c.remaining} ر.س`, after: owner ? `على المستلم ${after.remaining} ر.س` : `${what} بانتظار الاعتماد`,
    reason: text(b.description, 400) || (category ? CATEGORIES[category] : '') });
  if (!owner) {
    notifyManager(db, 'custody_line', msg.card({ icon: '🧾', title: kind === 'expense' ? 'فاتورة من عهدة بانتظار اعتمادك' : 'مبلغ مرجع من عهدة بانتظار تأكيدك', manager: true,
      fields: [['العهدة', `${c.number} · ${c.holder}`], ['المبلغ', `${amount} ر.س`], ...(category ? [['البند', CATEGORIES[category]]] : []), ['أدخلها', user.name]],
      quote: text(b.description, 400) || undefined, link: link(db, '#/treasury') }), `custody_line:${lineId}`);
  }
  if (after.status === 'settled') settledNotice(db, after);
  return { ok: true, custody: { ...after, lines: linesOf(db, c.id) } };
}

/** The owner approves a line (it then lowers what the holder owes) or rejects it with a reason (it stays owed). */
export function decideLine(db, user, lineId, b) {
  requireFinance(user);
  if (user.role !== 'admin') throw new HttpError(403, 'اعتماد مصروفات العهد عند المدير');
  const l = db.prepare('SELECT * FROM custody_lines WHERE id = ?').get(Number(lineId));
  if (!l || l.voided) throw new HttpError(404, 'الحركة غير موجودة');
  if (l.status !== 'pending') throw new HttpError(400, 'الحركة مو بانتظار الاعتماد');
  const status = b.status === 'approved' ? 'approved' : b.status === 'rejected' ? 'rejected' : null;
  if (!status) throw new HttpError(400, 'اختر اعتماد أو رفض');
  const response = text(b.response, 300);
  if (status === 'rejected' && !response) throw new HttpError(400, 'اكتب سبب الرفض');
  assertOpen(db, l.date);
  const c = one(db, l.custody_id);
  db.prepare('UPDATE custody_lines SET status = ?, response = ?, decided_by = ?, decided_at = ? WHERE id = ?').run(status, response, user.id, Date.now(), l.id);
  const after = one(db, c.id);
  audit(db, user.id, `custody.line.${status}`, c.user_id, { number: c.number, amount: l.amount });
  logChange(db, { actor: user, area: 'treasury', action: status === 'approved' ? 'اعتماد مصروف عهدة' : 'رفض مصروف عهدة', target: c.user_id, ref: `${c.number} · ${c.holder}`,
    before: `على المستلم ${c.remaining} ر.س`, after: `على المستلم ${after.remaining} ر.س`, reason: response });
  if (l.created_by && l.created_by !== user.id) {
    toUser(db, l.created_by, 'custody_line_status', msg.card({ icon: status === 'approved' ? '✅' : '↩️',
      title: status === 'approved' ? 'اعتُمدت حركة العهدة' : 'رُفضت حركة العهدة',
      fields: [['العهدة', c.number], ['المبلغ', `${l.amount} ر.س`], ['المتبقي على المستلم', `${after.remaining} ر.س`]],
      quote: response || undefined, link: link(db, '#/treasury') }), `custody_line:${status}:${l.id}`);
  }
  if (after.status === 'settled') settledNotice(db, after);
  return { ok: true, custody: { ...after, lines: linesOf(db, c.id) } };
}

/** Void a line with a reason: the owner any line, the accountant only their own line still waiting. */
export function voidLine(db, user, lineId, b) {
  requireFinance(user);
  const l = db.prepare('SELECT * FROM custody_lines WHERE id = ?').get(Number(lineId));
  if (!l) throw new HttpError(404, 'الحركة غير موجودة');
  if (l.voided) throw new HttpError(400, 'الحركة ملغية من قبل');
  if (user.role !== 'admin' && (l.created_by !== user.id || l.status !== 'pending')) throw new HttpError(403, 'إلغاء هذي الحركة عند المدير');
  const reason = text(b.reason, 300);
  if (!reason) throw new HttpError(400, 'اكتب سبب الإلغاء');
  assertOpen(db, l.date);
  const c = one(db, l.custody_id);
  db.prepare('UPDATE custody_lines SET voided = 1, void_reason = ? WHERE id = ?').run(reason, l.id);
  audit(db, user.id, 'custody.line.void', c.user_id, { number: c.number, amount: l.amount, reason });
  logChange(db, { actor: user, area: 'treasury', action: 'إلغاء حركة عهدة', target: c.user_id, ref: `${c.number} · ${c.holder}`,
    before: `${l.kind === 'expense' ? 'مصروف' : 'إرجاع'} ${l.amount} ر.س`, after: 'ملغية', reason });
  return { ok: true, custody: one(db, c.id) };
}

/**
 * Count the cash in the custody's box. The count is kept with what was expected at that moment
 * (the custody less every line handed in and not rejected), so the shortage or surplus stays traceable.
 */
export function countCash(db, user, id, b) {
  requireFinance(user);
  const c = one(db, id);
  if (!['open', 'overdue'].includes(c.status)) throw new HttpError(400, 'الجرد للعهدة المفتوحة فقط');
  const counted = num(b.counted, 0, 1e8);
  const date = needDate(b.date, localDate());
  const note = text(b.note, 300);
  db.prepare('INSERT INTO custody_counts (custody_id, date, counted, expected, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(c.id, date, counted, c.expected, note, user.id, Date.now());
  const after = one(db, c.id);
  const k = after.count;
  audit(db, user.id, 'custody.count', c.user_id, { number: c.number, counted, expected: c.expected });
  logChange(db, { actor: user, area: 'treasury', action: 'جرد صندوق عهدة', target: c.user_id, ref: `${c.number} · ${c.holder}`,
    before: `المفروض بالصندوق ${c.expected} ر.س`, after: `الموجود ${counted} ر.س${k.shortage ? ` · عجز ${k.shortage}` : k.surplus ? ` · زيادة ${k.surplus}` : ' · مطابق'}`, reason: note });
  if (k.shortage && user.role !== 'admin') {
    notifyManager(db, 'custody_short', msg.card({ icon: '⚠️', title: `عجز في عهدة ${c.number}`, manager: true,
      fields: [['المستلم', c.holder], ['المفروض بالصندوق', `${c.expected} ر.س`], ['الموجود بالجرد', `${counted} ر.س`], ['العجز', `${k.shortage} ر.س`], ['جرده', user.name]],
      quote: note || undefined, link: link(db, '#/treasury') }), `custody_short:${c.id}:${Date.now()}`);
  }
  return { ok: true, custody: { ...after, lines: linesOf(db, c.id) } };
}

/** Cancel a custody: its voucher is voided (same rules as any voucher). Only while nothing is recorded on it. */
export function voidCustody(db, user, id, b) {
  const c = one(db, id);
  voidVoucher(db, user, c.voucher_id, b);
  return { ok: true, custody: one(db, c.id) };
}

export function lineFile(db, user, lineId) {
  requireFinance(user);
  const l = db.prepare('SELECT attachment FROM custody_lines WHERE id = ?').get(Number(lineId));
  const path = l?.attachment ? join(fileDir(), l.attachment) : null;
  if (!path || !existsSync(path)) throw new HttpError(404, 'لا توجد صورة فاتورة');
  return { buf: readFileSync(path), type: l.attachment.endsWith('.png') ? 'image/png' : l.attachment.endsWith('.webp') ? 'image/webp' : 'image/jpeg' };
}

/** Every custody given in the range, with its lines, for Excel. */
export function custodyCsv(db, user, { from, to }) {
  requireFinance(user);
  const f = needDate(from, addDays(localDate(), -90));
  const t = needDate(to, localDate());
  if (f > t) throw new HttpError(400, 'تاريخ البداية بعد تاريخ النهاية');
  const rows = db.prepare(`${BASE} WHERE c.date BETWEEN ? AND ? ORDER BY c.year, c.seq`).all(f, t).map((c) => state(c));
  return {
    from: f, to: t,
    sections: [
      { title: `العهد النقدية من ${f} إلى ${t}`,
        head: ['رقم العهدة', 'سند الصرف', 'التاريخ', 'الموظف', 'الغرض', 'المبلغ', 'مصروف معتمد', 'مرجع معتمد', 'بانتظار الاعتماد', 'على المستلم', 'المفروض بالصندوق', 'آخر جرد', 'الموجود بالجرد', 'عجز', 'زيادة', 'موعد التسوية', 'الحالة'],
        rows: rows.map((c) => [c.number, c.voucher_number, c.date, c.holder, c.purpose, c.amount, c.spent, c.returned, c.waiting, c.remaining, c.expected,
          c.count?.date || '', c.count ? c.count.counted : '', c.count?.shortage || '', c.count?.surplus || '', c.due_date, c.status_name]) },
      { title: 'حركات العهد',
        head: ['رقم العهدة', 'التاريخ', 'النوع', 'البند', 'الجهة', 'المبلغ', 'منه الضريبة', 'البيان', 'الحالة'],
        rows: rows.flatMap((c) => linesOf(db, c.id).map((l) => [c.number, l.date, l.kind === 'expense' ? 'مصروف' : 'مبلغ مرجع', l.category_name, l.vendor, l.amount, l.vat, l.description,
          l.voided ? `ملغية: ${l.void_reason}` : l.status === 'rejected' ? `مرفوضة: ${l.response}` : l.status_name])) },
      { title: 'جرد الصناديق',
        head: ['رقم العهدة', 'التاريخ', 'المفروض بالصندوق', 'الموجود', 'الفرق', 'جرده', 'ملاحظة'],
        rows: rows.flatMap((c) => countsOf(db, c.id).map((k) => [c.number, k.date, k.expected, k.counted, k.diff, k.counted_by || '', k.note])) },
    ],
  };
}

// ------------------------------------------------------------------ reminders
let lastDaily = null;
/** Once a day: the owner hears of every overdue custody, and each holder of their own. */
export function custodyTick(db, now = Date.now()) {
  if (localTime(now) < REMIND_AT) return 0;
  const date = localDate(now);
  if (lastDaily === date) return 0;
  lastDaily = date;
  const late = db.prepare(`${BASE} WHERE v.status = 'approved' AND c.due_date < ?`).all(date).map((c) => state(c, date)).filter((c) => c.status === 'overdue');
  if (!late.length) return 0;
  notifyManager(db, 'custody_due', msg.card({ icon: '⏰', title: `عهد معلّقة: ${late.length}`, manager: true,
    lines: ['تجاوزت موعد تسويتها وفيها مبالغ:', '', ...late.slice(0, 15).map((c) => `• ${c.number} · ${c.holder} · ${c.remaining} ر.س من ${c.amount} (الموعد ${c.due_date})`)],
    link: link(db, '#/treasury') }), `custody_due:${date}`);
  for (const c of late) {
    toUser(db, c.user_id, 'custody_due', msg.card({ icon: '⏰', title: 'عهدتك تجاوزت موعد التسوية',
      fields: [['رقم العهدة', c.number], ['المتبقي', `${c.remaining} ر.س`], ['الموعد كان', c.due_date]], quote: c.purpose,
      steps: ['سلّم الفواتير للمحاسب', 'والباقي يرجع نقداً'], link: link(db) }), `custody_due:${c.id}:${date}`);
  }
  return late.length;
}

// ------------------------------------------------------------------ printing
/**
 * The custody as one bar: approved, waiting for approval, cash in the box and any shortage. The parts add up
 * to the custody (plus any surplus). Without a count, the box shows what should be in it.
 */
export function custodyBars(c) {
  const approved = round2(c.spent + c.returned);
  const box = c.count ? c.count.counted : Math.max(0, c.expected);
  const shortage = c.count ? c.count.shortage : 0;
  const parts = [
    ['approved', 'معتمد (نزل من الذمة)', approved],
    ['waiting', 'بانتظار الاعتماد', c.waiting],
    [c.count ? 'box' : 'box-expected', c.count ? `بالصندوق (جرد ${c.count.date})` : 'المفروض بالصندوق (ما انجرد)', box],
    ['short', 'عجز', shortage],
  ].filter(([, , v]) => v > 0);
  const total = parts.reduce((t, [, , v]) => t + v, 0) || 1;
  return parts.map(([key, label, value]) => ({ key, label, value: round2(value), pct: Math.round((value / total) * 1000) / 10 }));
}

const money = (v) => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The custody statement: the receipt the holder signs, its lines and what is left. */
export function renderCustody(c) {
  const live = c.lines.filter((l) => !l.voided && l.status !== 'rejected');
  const css = `@font-face { font-family: Brackets; src: url("/fonts/brackets.ttf") format("truetype"); unicode-range: U+0028-0029, U+005B-005D, U+007B-007D; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-400.ttf") format("truetype"); font-weight: 400; }
@font-face { font-family: Gamila; src: url("/fonts/gamila-700.ttf") format("truetype"); font-weight: 700; }
@page { size: A4; margin: 0; }
:root { --ink: #17131f; --muted: #6f6a66; --line: #dcd8d2; --sunk: #f6f4f1; }
* { box-sizing: border-box; }
body { margin: 0; background: #ecebe8; font: 13px/1.6 Brackets, Gamila, Tahoma, sans-serif; color: var(--ink); }
.doc { position: relative; width: 210mm; min-height: 297mm; margin: 14px auto; padding: 12mm 13mm; background: #fff; }
.band { position: absolute; inset: 0 0 auto; height: 2.4mm; background: linear-gradient(115deg, #5fe3cb, #86b0ff 28%, #ab86ff 50%, #ff8cc4 74%, #ffc27f); }
header { display: grid; grid-template-columns: auto 1fr auto; gap: 6mm; align-items: center; border-bottom: 1px solid var(--line); padding-bottom: 3mm; }
header img { height: 16mm; } h1 { margin: 0; font-size: 21px; text-align: center; } .sub { display: block; text-align: center; color: var(--muted); font-size: 11px; }
dl { display: grid; grid-template-columns: auto auto; gap: 0 4mm; margin: 0; font-size: 12px; } dt { color: var(--muted); } dd { margin: 0; font-weight: 700; }
.kp { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3mm; margin: 5mm 0; } .kp div { border: 1px solid var(--line); border-radius: 3mm; padding: 2mm 4mm; }
.kp b { display: block; font-size: 17px; font-variant-numeric: tabular-nums; } .kp span { color: var(--muted); font-size: 11px; }
.kp .left { border: 1.5px solid var(--ink); }
.bars { display: flex; height: 7mm; border-radius: 2mm; overflow: hidden; background: var(--sunk); margin: 2mm 0; }
.bars i, .legend i { display: block; height: 100%; } .legend { display: flex; flex-wrap: wrap; gap: 2mm 6mm; font-size: 11.5px; }
.legend span { display: inline-flex; align-items: center; gap: 1.5mm; } .legend i { width: 3.5mm; height: 3.5mm; border-radius: 1mm; }
.b-approved { background: #2e7a4d; } .b-waiting { background: #e0a23a; } .b-box { background: #5b7fe0; }
.b-box-expected { background: repeating-linear-gradient(45deg, #5b7fe0 0 2mm, #a9bcf0 2mm 4mm); } .b-short { background: #b02a22; }
.shortage { color: #b02a22; }
.receipt { background: var(--sunk); border-radius: 3mm; padding: 3mm 5mm; margin: 4mm 0; }
table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
th { background: var(--sunk); text-align: start; padding: 1.6mm 2mm; } td.d { white-space: nowrap; } td { border-bottom: 1px solid var(--line); padding: 1.6mm 2mm; vertical-align: top; }
tr.void td { color: var(--muted); text-decoration: line-through; }
h3 { font-size: 14px; margin: 6mm 0 2mm; }
.sign { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8mm; margin-top: 14mm; text-align: center; }
.sign div { border-top: 1px solid var(--ink); padding-top: 1.5mm; } .sign small { display: block; color: var(--muted); }
.foot { margin-top: 8mm; display: flex; justify-content: space-between; color: var(--muted); font-size: 10px; border-top: 1px solid var(--line); padding-top: 1.5mm; }
.mark { position: absolute; top: 40%; inset-inline: 0; text-align: center; font-size: 70px; font-weight: 700; transform: rotate(-14deg); opacity: .12; }
.bar { text-align: center; margin: 10px; } .bar button { font: 700 14px Gamila, sans-serif; border: 0; border-radius: 10px; padding: 9px 22px; cursor: pointer; background: var(--ink); color: #fff; }
@media print { body { background: #fff; } .doc { margin: 0; } .bar { display: none; } }`;
  const mark = c.status === 'void' ? 'ملغية' : c.status === 'pending' ? 'بانتظار الاعتماد' : c.status === 'settled' ? 'مسوّاة' : '';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>عهدة ${esc(c.number)} | وريف</title><link rel="icon" href="/img/favicon.png"><style>${css}</style></head><body>
<div class="bar"><button type="button" id="print">طباعة أو حفظ PDF</button></div>
<article class="doc"><div class="band"></div>${mark ? `<div class="mark">${mark}</div>` : ''}
  <header><img src="${logo()}" alt="وريف"><div><h1>كشف عهدة نقدية</h1><span class="sub">${esc(ORG)}</span></div>
    <dl><dt>رقم العهدة</dt><dd>${esc(c.number)}</dd><dt>سند الصرف</dt><dd>${esc(c.voucher_number)}</dd><dt>التاريخ</dt><dd>${esc(c.date)}</dd><dt></dt><dd style="font-weight:400">${esc(hijri(c.date))}</dd></dl></header>
  <div class="kp"><div><b>${money(c.amount)}</b><span>مبلغ العهدة</span></div><div><b>${money(c.spent + c.returned)}</b><span>معتمد (مصروف ومرجع)</span></div>
    <div><b>${money(c.waiting)}</b><span>بانتظار الاعتماد</span></div><div class="left"><b>${money(c.remaining)}</b><span>ذمة المستلم</span></div></div>
  <div class="bars">${custodyBars(c).map((p) => `<i class="b-${p.key}" style="width:${p.pct}%"></i>`).join('')}</div>
  <div class="legend">${custodyBars(c).map((p) => `<span><i class="b-${p.key}"></i>${esc(p.label)}: <b>${money(p.value)}</b></span>`).join('')}</div>
  ${c.count ? `<p class="${c.count.shortage ? 'shortage' : ''}">آخر جرد ${esc(c.count.date)}: المفروض بالصندوق ${money(c.count.expected)}، والموجود ${money(c.count.counted)}،
    ${c.count.shortage ? `<b>عجز ${money(c.count.shortage)} ر.س</b>` : c.count.surplus ? `<b>زيادة ${money(c.count.surplus)} ر.س</b>` : '<b>مطابق</b>'}.</p>` : `<p>ما انجرد الصندوق بعد. المفروض فيه الحين ${money(c.expected)} ر.س.</p>`}
  <div class="receipt">أقرّ أنا <b>${esc(c.holder)}</b> باستلام مبلغ <b>${money(c.amount)}</b> ريال (${esc(amountWords(c.amount))}) عهدةً نقدية بتاريخ ${esc(c.date)}،
    لغرض: <b>${esc(c.purpose)}</b>، وألتزم بتسويتها بالفواتير أو إرجاع المتبقي قبل ${esc(c.due_date)}.</div>
  <h3>حركات العهدة</h3>
  <table><thead><tr><th>التاريخ</th><th>النوع</th><th>البند</th><th>الجهة</th><th>البيان</th><th>المبلغ</th></tr></thead><tbody>
    ${c.lines.length ? c.lines.map((l) => `<tr class="${l.voided || l.status === 'rejected' ? 'void' : ''}"><td class="d">${esc(l.date)}</td><td>${l.kind === 'expense' ? 'مصروف' : 'مبلغ مرجع'}</td><td>${esc(l.category_name)}</td><td>${esc(l.vendor)}</td>
      <td>${esc(l.description)}${l.voided ? ` · ملغية: ${esc(l.void_reason)}` : l.status === 'rejected' ? ` · مرفوضة: ${esc(l.response)}` : l.status === 'pending' ? ' · بانتظار الاعتماد' : ''}</td><td>${money(l.amount)}</td></tr>`).join('') : '<tr><td colspan="6">لا توجد حركات بعد</td></tr>'}
    ${live.length ? `<tr><td colspan="5"><b>ذمة المستلم (بعد المعتمد)</b></td><td><b>${money(c.remaining)}</b></td></tr>` : ''}
  </tbody></table>
  ${c.counts?.length ? `<h3>جرد الصندوق</h3><table><thead><tr><th>التاريخ</th><th>المفروض بالصندوق</th><th>الموجود</th><th>الفرق</th><th>جرده</th><th>ملاحظة</th></tr></thead><tbody>
    ${c.counts.map((k) => `<tr><td class="d">${esc(k.date)}</td><td>${money(k.expected)}</td><td>${money(k.counted)}</td><td class="${k.diff < 0 ? 'shortage' : ''}">${k.diff < 0 ? `عجز ${money(-k.diff)}` : k.diff > 0 ? `زيادة ${money(k.diff)}` : 'مطابق'}</td><td>${esc(k.counted_by || '')}</td><td>${esc(k.note)}</td></tr>`).join('')}</tbody></table>` : ''}
  ${notesSection(c.notes || [])}
  <div class="sign"><div>المستلم<small>${esc(c.holder)}</small></div><div>المحاسب<small>${esc(c.created_name || '')}</small></div><div>المعتمد<small>${c.approved_name && c.status !== 'pending' ? esc(c.approved_name) : ''}</small></div></div>
  <div class="foot"><span>${esc(ORG)} · عهدة ${esc(c.number)}</span><span>${esc(gregorian(c.date))}</span></div>
</article><script src="/print.js"></script></body></html>`;
}
