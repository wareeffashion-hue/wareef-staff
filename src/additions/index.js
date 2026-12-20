// Routes and periodic jobs of the additions, registered from server.js with one call.
import { HttpError, parseJson, readBody, send } from '../http.js';
import { localDate } from '../time.js';
import { payMonthOf } from '../payperiod.js';
import { renderPayslip } from '../print.js';
import { payrollFor } from '../monthly.js';
import { debtRows, deductionRows, toCsv } from '../reports.js';
import { listChanges } from './changelog.js';
import { listBroadcasts, sendBroadcast } from './broadcasts.js';
import {
  ackByToken, ackInApp, ackPage, createDecision, decisionByToken, decisionDetail, decisionFilesTick, decisionPdf, deleteDecision,
  issueDecision, listDecisions, renderDecision, resendFiles, updateDecision,
} from './decisions.js';
import { chatMessages, chatPeople, chatRetentionTick, listChats, sendMessage, startChat, unreadTotal } from './chat.js';
import { addShortage, cancelShortage, listShortages, shortageDailyTick, shortageImage, supplyShortage, updateShortage } from './shortages.js';
import { decideCorrection, listCorrections, profile, requestCorrection } from './profile.js';
import {
  addDebt, addNote, decideDeduction, delegates, financeOverview, listDeductionRequests, listNotes, recordDeduction, setDelegate,
} from './finance.js';
import {
  additionSettings, decideCase, deleteException, listCases, listExceptions, resolveManualDays, reviewTick, saveAdditionSettings, saveException,
} from './cases.js';
import { listSelfies, selfieImage, selfieRetentionTick } from './selfie.js';
import {
  createVoucher, decideVoucher, listVouchers, renderExpenses, renderVoucher, updateVoucher, voidVoucher, voucherCsv, voucherDetail, voucherFile,
} from './vouchers.js';
import {
  addLine, countCash, createCustody, custodyCsv, custodyDetail, custodyTick, decideLine, lineFile, listCustody, renderCustody, voidCustody, voidLine,
} from './custody.js';
import {
  addEntry, createMerchant, entryFile, listMerchants, merchantsCsv, renderStatement, statement, updateMerchant, voidEntry,
} from './merchants.js';
import {
  addEntry as addCashEntry, addNote as addTreasuryNote, decideEntry, ledger, ledgerCsv, listNotes as listTreasuryNotes, renderLedger, renderNotes, voidCashEntry, voidNote as voidTreasuryNote,
} from './ledger.js';
import { PAGE_HEADERS, isFinance, people, requireFinance, requireSup } from './util.js';

/** Jobs run once a minute by the notifier. */
export const additionJobs = [decisionFilesTick, shortageDailyTick, chatRetentionTick, reviewTick, selfieRetentionTick, custodyTick];

export function registerAdditions(r, db) {
  resolveManualDays(db); // days fixed by hand before the manual-punch rule: close their absence cases
  const body = async (req) => parseJson(await readBody(req));
  const auth = { auth: true };
  const page = { auth: true, page: true };

  // ---------------------------------------------------------- change log
  r.get('/api/changes', ({ url, user }) => listChanges(db, user, {
    area: url.searchParams.get('area') || '', userId: Number(url.searchParams.get('user_id')) || null,
    from: url.searchParams.get('from'), to: url.searchParams.get('to'),
  }), auth);

  // ---------------------------------------------------------- custom WhatsApp messages
  r.get('/api/broadcasts', ({ user }) => listBroadcasts(db, user), auth);
  r.post('/api/broadcasts', async ({ req, user }) => sendBroadcast(db, user, await body(req)), auth);

  // ---------------------------------------------------------- decisions
  r.get('/api/decisions', ({ user }) => listDecisions(db, user), auth);
  r.post('/api/decisions', async ({ req, user }) => createDecision(db, user, await body(req)), auth);
  r.get('/api/decisions/:id', ({ params, user }) => decisionDetail(db, user, params.id), auth);
  r.put('/api/decisions/:id', async ({ req, params, user }) => updateDecision(db, user, params.id, await body(req)), auth);
  r.delete('/api/decisions/:id', ({ params, user }) => deleteDecision(db, user, params.id), auth);
  r.post('/api/decisions/:id/issue', async ({ req, params, user }) => issueDecision(db, user, params.id, await body(req)), auth);
  r.post('/api/decisions/:id/resend', async ({ req, params, user }) => resendFiles(db, user, params.id, await body(req)), auth);
  r.post('/api/my/decisions/:id/ack', ({ params, user }) => ackInApp(db, user, params.id), auth);
  r.get('/decision/:id', ({ params, res, user }) => {
    requireSup(user);
    send(res, 200, renderDecision(decisionDetail(db, user, params.id).decision), PAGE_HEADERS);
  }, page);
  r.get('/decision/:id/pdf', async ({ params, res, user }) => {
    requireSup(user);
    const d = decisionDetail(db, user, params.id).decision;
    let pdf;
    try { pdf = await decisionPdf(d); } catch (e) { console.error('decision pdf', e.message); throw new HttpError(503, 'تعذّر إنشاء PDF الآن'); }
    send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="decision-${d.id}.pdf"` });
  }, page);
  // the link in the WhatsApp message: read and acknowledge, no login needed (the token is the key)
  r.get('/ack/:token', ({ params, res }) => {
    const html = ackPage(db, params.token);
    if (!html) throw new HttpError(404, 'الرابط غير صحيح');
    send(res, 200, html, PAGE_HEADERS);
  });
  r.post('/ack/:token', ({ params, res }) => {
    if (!ackByToken(db, params.token)) throw new HttpError(404, 'الرابط غير صحيح');
    res.writeHead(303, { Location: `/ack/${encodeURIComponent(params.token)}` });
    res.end();
  });
  r.get('/ack/:token/pdf', async ({ params, res }) => {
    const d = decisionByToken(db, params.token);
    if (!d) throw new HttpError(404, 'الرابط غير صحيح');
    let pdf;
    try { pdf = await decisionPdf(d); } catch (e) { console.error('decision pdf', e.message); throw new HttpError(503, 'تعذّر إنشاء PDF الآن'); }
    send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="decision.pdf"' });
  });

  // ---------------------------------------------------------- chat
  r.get('/api/chat', ({ url, user }) => listChats(db, user, { all: url.searchParams.get('all') === '1' }), auth);
  r.get('/api/chat/unread', ({ user }) => ({ unread: unreadTotal(db, user) }), auth);
  r.get('/api/chat/people', ({ user }) => chatPeople(db, user), auth);
  r.post('/api/chat', async ({ req, user }) => startChat(db, user, await body(req)), auth);
  r.get('/api/chat/:id', ({ url, params, user }) => chatMessages(db, user, params.id, { after: url.searchParams.get('after') }), auth);
  r.post('/api/chat/:id', async ({ req, params, user }) => sendMessage(db, user, params.id, await body(req)), auth);

  // ---------------------------------------------------------- out-of-stock products
  r.get('/api/shortages', ({ url, user }) => listShortages(db, user, { status: url.searchParams.get('status') || 'active' }), auth);
  r.post('/api/shortages', async ({ req, user }) => addShortage(db, user, await body(req)), auth);
  r.put('/api/shortages/:id', async ({ req, params, user }) => updateShortage(db, user, params.id, await body(req)), auth);
  r.post('/api/shortages/:id/supply', async ({ req, params, user }) => supplyShortage(db, user, params.id, await body(req)), auth);
  r.post('/api/shortages/:id/cancel', async ({ req, params, user }) => cancelShortage(db, user, params.id, await body(req)), auth);
  r.get('/shortage-image/:id', ({ params, res, user }) => {
    const img = shortageImage(db, user, params.id);
    send(res, 200, img.buf, { 'Content-Type': img.type, 'Cache-Control': 'private, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
  }, page);

  // ---------------------------------------------------------- profile & corrections
  r.get('/api/profile', ({ url, user }) => profile(db, user, { userId: url.searchParams.get('user_id'), month: url.searchParams.get('month') }), auth);
  r.get('/api/profile/people', ({ user }) => {
    if (user.role !== 'admin' && !user.perms.includes('supervisor') && !isFinance(user)) throw new HttpError(403, 'غير مسموح');
    return { people: people(db).filter((p) => p.role === 'employee') };
  }, auth);
  r.get('/api/corrections', ({ url, user }) => listCorrections(db, user, { status: url.searchParams.get('status') || 'pending' }), auth);
  r.post('/api/corrections', async ({ req, user }) => requestCorrection(db, user, await body(req)), auth);
  r.put('/api/corrections/:id', async ({ req, params, user }) => decideCorrection(db, user, params.id, await body(req)), auth);

  // ---------------------------------------------------------- payment vouchers and expenses
  r.get('/api/vouchers', ({ url, user }) => listVouchers(db, user, { month: url.searchParams.get('month'), status: url.searchParams.get('status') || '' }), auth);
  r.post('/api/vouchers', async ({ req, user }) => createVoucher(db, user, await body(req)), auth);
  r.get('/api/vouchers/:id', ({ params, user }) => voucherDetail(db, user, params.id), auth);
  r.put('/api/vouchers/:id', async ({ req, params, user }) => updateVoucher(db, user, params.id, await body(req)), auth);
  r.post('/api/vouchers/:id/decide', async ({ req, params, user }) => decideVoucher(db, user, params.id, await body(req)), auth);
  r.post('/api/vouchers/:id/void', async ({ req, params, user }) => voidVoucher(db, user, params.id, await body(req)), auth);
  r.get('/voucher-file/:id', ({ params, res, user }) => {
    const f = voucherFile(db, user, params.id);
    send(res, 200, f.buf, { 'Content-Type': f.type, 'Cache-Control': 'private, no-store' });
  }, page);
  r.get('/voucher/:id', ({ params, res, user }) => send(res, 200, renderVoucher(voucherDetail(db, user, params.id).voucher), PAGE_HEADERS), page);
  r.get('/treasury/expenses', ({ url, res, user }) => send(res, 200, renderExpenses(listVouchers(db, user, { month: url.searchParams.get('month') })), PAGE_HEADERS), page);
  r.get('/api/export/vouchers', ({ url, res, user }) => {
    const d = voucherCsv(db, user, { from: url.searchParams.get('from'), to: url.searchParams.get('to') });
    send(res, 200, toCsv(d.sections), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="vouchers-${d.from}-${d.to}.csv"` });
  }, page);

  // ---------------------------------------------------------- cash custody
  r.get('/api/custody', ({ url, user }) => listCustody(db, user, { status: url.searchParams.get('status') || 'active' }), auth);
  r.post('/api/custody', async ({ req, user }) => createCustody(db, user, await body(req)), auth);
  r.get('/api/custody/:id', ({ params, user }) => custodyDetail(db, user, params.id), auth);
  r.post('/api/custody/:id/lines', async ({ req, params, user }) => addLine(db, user, params.id, await body(req)), auth);
  r.post('/api/custody/:id/void', async ({ req, params, user }) => voidCustody(db, user, params.id, await body(req)), auth);
  r.post('/api/custody-lines/:id/void', async ({ req, params, user }) => voidLine(db, user, params.id, await body(req)), auth);
  r.post('/api/custody-lines/:id/decide', async ({ req, params, user }) => decideLine(db, user, params.id, await body(req)), auth);
  r.post('/api/custody/:id/count', async ({ req, params, user }) => countCash(db, user, params.id, await body(req)), auth);
  r.get('/custody-file/:id', ({ params, res, user }) => {
    const f = lineFile(db, user, params.id);
    send(res, 200, f.buf, { 'Content-Type': f.type, 'Cache-Control': 'private, no-store' });
  }, page);
  r.get('/custody/:id', ({ params, res, user }) => send(res, 200, renderCustody(custodyDetail(db, user, params.id).custody), PAGE_HEADERS), page);
  r.get('/api/export/custody', ({ url, res, user }) => {
    const d = custodyCsv(db, user, { from: url.searchParams.get('from'), to: url.searchParams.get('to') });
    send(res, 200, toCsv(d.sections), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="custody-${d.from}-${d.to}.csv"` });
  }, page);

  // ---------------------------------------------------------- merchant accounts
  const range = (url) => ({ from: url.searchParams.get('from'), to: url.searchParams.get('to') });
  r.get('/api/merchants', ({ url, user }) => listMerchants(db, user, { all: url.searchParams.get('all') === '1' }), auth);
  r.post('/api/merchants', async ({ req, user }) => createMerchant(db, user, await body(req)), auth);
  r.put('/api/merchants/:id', async ({ req, params, user }) => updateMerchant(db, user, params.id, await body(req)), auth);
  r.get('/api/merchants/:id', ({ url, params, user }) => statement(db, user, params.id, range(url)), auth);
  r.post('/api/merchants/:id/entries', async ({ req, params, user }) => addEntry(db, user, params.id, await body(req)), auth);
  r.post('/api/merchant-entries/:id/void', async ({ req, params, user }) => voidEntry(db, user, params.id, await body(req)), auth);
  r.get('/merchant-file/:id', ({ params, res, user }) => {
    const f = entryFile(db, user, params.id);
    send(res, 200, f.buf, { 'Content-Type': f.type, 'Cache-Control': 'private, no-store' });
  }, page);
  r.get('/merchant/:id', ({ url, params, res, user }) => send(res, 200, renderStatement(statement(db, user, params.id, range(url))), PAGE_HEADERS), page);
  r.get('/api/export/merchants', ({ url, res, user }) => {
    const d = merchantsCsv(db, user, range(url));
    send(res, 200, toCsv(d.sections), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="merchants-${d.from}-${d.to}.csv"` });
  }, page);

  // ---------------------------------------------------------- cash book and the accountant's notes
  const noteQuery = (url) => ({ type: url.searchParams.get('type') || '', ref: url.searchParams.get('ref') || '', q: url.searchParams.get('q') || '', ...range(url) });
  r.get('/api/ledger', ({ url, user }) => ledger(db, user, { account: url.searchParams.get('account'), ...range(url) }), auth);
  r.post('/api/ledger', async ({ req, user }) => addCashEntry(db, user, await body(req)), auth);
  r.post('/api/ledger/:id/decide', async ({ req, params, user }) => decideEntry(db, user, params.id, await body(req)), auth);
  r.post('/api/ledger/:id/void', async ({ req, params, user }) => voidCashEntry(db, user, params.id, await body(req)), auth);
  r.get('/treasury/ledger', ({ url, res, user }) => send(res, 200, renderLedger(ledger(db, user, { account: url.searchParams.get('account'), ...range(url) })), PAGE_HEADERS), page);
  r.get('/api/export/ledger', ({ url, res, user }) => {
    const d = ledgerCsv(db, user, range(url));
    send(res, 200, toCsv(d.sections), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="ledger-${d.from}-${d.to}.csv"` });
  }, page);
  r.get('/api/treasury-notes', ({ url, user }) => listTreasuryNotes(db, user, noteQuery(url)), auth);
  r.post('/api/treasury-notes', async ({ req, user }) => addTreasuryNote(db, user, await body(req)), auth);
  r.post('/api/treasury-notes/:id/void', async ({ req, params, user }) => voidTreasuryNote(db, user, params.id, await body(req)), auth);
  r.get('/treasury/notes', ({ url, res, user }) => send(res, 200, renderNotes(listTreasuryNotes(db, user, noteQuery(url))), PAGE_HEADERS), page);

  // ---------------------------------------------------------- finance, delegated deductions, notes
  r.get('/api/finance', ({ url, user }) => financeOverview(db, user, { month: url.searchParams.get('month') }), auth);
  r.post('/api/finance/debts', async ({ req, user }) => addDebt(db, user, await body(req)), auth);
  r.get('/finance/payslip', ({ url, res, user }) => {
    requireFinance(user);
    const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(url.searchParams.get('month') || '') ? url.searchParams.get('month') : payMonthOf(db, localDate());
    const userId = Number(url.searchParams.get('user_id'));
    const { rows, closed, period } = payrollFor(db, month);
    const row = rows.find((x) => x.userId === userId);
    if (!row) throw new HttpError(404, 'لا توجد قسيمة');
    const { from, to } = period;
    send(res, 200, renderPayslip({ month, period, row, closed, deductions: deductionRows(db, from, to, userId), debts: debtRows(db, userId).filter((d) => d.date >= from && d.date <= to) }), PAGE_HEADERS);
  }, page);
  r.get('/api/delegates', ({ user }) => { requireSup(user); return { delegates: delegates(db), people: people(db).filter((p) => p.role === 'employee') }; }, auth);
  r.put('/api/delegates', async ({ req, user }) => setDelegate(db, user, await body(req)), auth);
  r.get('/api/deduction-requests', ({ url, user }) => listDeductionRequests(db, user, { status: url.searchParams.get('status') || 'pending' }), auth);
  r.post('/api/deduction-requests', async ({ req, user }) => recordDeduction(db, user, await body(req)), auth);
  r.put('/api/deduction-requests/:id', async ({ req, params, user }) => decideDeduction(db, user, params.id, await body(req)), auth);
  r.get('/api/notes', ({ url, user }) => listNotes(db, user, { userId: url.searchParams.get('user_id') }), auth);
  r.post('/api/notes', async ({ req, user }) => addNote(db, user, await body(req)), auth);

  // ---------------------------------------------------------- review cases, shift exceptions, settings
  r.get('/api/cases', ({ url, user }) => listCases(db, user, { status: url.searchParams.get('status') || 'pending', userId: url.searchParams.get('user_id') }), auth);
  r.put('/api/cases/:id', async ({ req, params, user }) => decideCase(db, user, params.id, await body(req)), auth);
  r.get('/api/shift-exceptions', ({ url, user }) => listExceptions(db, user, { from: url.searchParams.get('from') }), auth);
  r.post('/api/shift-exceptions', async ({ req, user }) => saveException(db, user, await body(req)), auth);
  r.delete('/api/shift-exceptions/:id', async ({ req, params, user }) => deleteException(db, user, params.id, await body(req)), auth);
  r.get('/api/addition-settings', ({ user }) => additionSettings(db, user), auth);
  r.put('/api/addition-settings', async ({ req, user }) => saveAdditionSettings(db, user, await body(req)), auth);
  r.get('/api/selfies', ({ user }) => listSelfies(db, user), auth);
  r.get('/selfie/:id', ({ params, res, user }) => {
    const img = selfieImage(db, user, params.id);
    send(res, 200, img.buf, { 'Content-Type': img.type, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  }, page);
  r.get('/api/staff-names', ({ user }) => ({ people: people(db).filter((p) => p.role === 'employee' && p.id !== user.id) }), auth);
}
