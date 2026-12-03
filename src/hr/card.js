// Work ID card (2026-12). Every employee issues their own card from «بطاقة العمل» and picks one of two
// models: 1 «فاتح» (light) or 2 «ليلي» (night). The back carries a QR to /v/<code>, a public page that
// says whether the card is valid: «سارية» while the employee is active and the year is not over,
// otherwise «منتهية» or «موقوفة». The owner can issue, change and renew anyone's card, and can replace
// the code so a lost card stops verifying.
// The faces are drawn here once, as HTML with /card.css, and reused by the app page, the printable
// page, the PDF (54 × 85.6 mm, one face per page) and the PNG.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import QR from 'qrcode';
import { config } from '../config.js';
import { audit } from '../db.js';
import { HttpError, parseJson, rateLimiter, readBody, send, clientIp } from '../http.js';
import { localDate, addDays } from '../time.js';
import { appLink } from '../notify.js';
import { htmlToPdf, htmlToPng } from '../pdf.js';
import { PAGE_HEADERS, escHtml as e } from '../additions/util.js';

export const CARD_STYLES = { 1: 'فاتح', 2: 'ليلي' };
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: read aloud or typed without mistakes
const photosDir = () => join(dirname(config.dbPath), 'uploads', 'photos');
const dmy = (d) => (d ? d.split('-').reverse().join('/') : '—');

export const cardNumber = (id) => `WRF-${String(id).padStart(4, '0')}`;

/** A year from the issue date, the day before (issued 2026-12-03 → valid until 2027-12-02). */
export function validUntil(issued) {
  if (!issued) return null;
  const d = new Date(`${issued}T00:00:00Z`);
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return addDays(d.toISOString().slice(0, 10), -1);
}

function newCode(db) {
  for (;;) {
    const bytes = randomBytes(8);
    const code = [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
    if (!db.prepare('SELECT 1 FROM users WHERE card_code = ?').get(code)) return code;
  }
}

/** The employee's code, made the first time it is needed (the card counts as issued only with an issue date). */
function ensureCode(db, u) {
  if (u.card_code) return u.card_code;
  const code = newCode(db);
  db.prepare('UPDATE users SET card_code = ? WHERE id = ?').run(code, u.id);
  u.card_code = code;
  return code;
}

/** Whose card: your own; the owner may name anyone with ?user_id / body.user_id. */
function target(db, user, id) {
  const uid = id && Number(id) !== user.id ? Number(id) : user.id;
  if (uid !== user.id && user.role !== 'admin') throw new HttpError(403, 'تقدر تفتح بطاقتك فقط');
  const u = db.prepare('SELECT id, name, role, active, job_title, card_code, card_style, card_issued_on, photo FROM users WHERE id = ?').get(uid);
  if (!u) throw new HttpError(404, 'الموظف غير موجود');
  return u;
}

/** The address the QR points at: the app's public link when set, else the address this request came in on. */
function baseUrl(db, req) {
  const set = String(appLink(db) || '').replace(/\/+$/, '');
  if (set) return set;
  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim();
  if (!host) return '';
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  return `${proto}://${host}`;
}

export function cardStatus(u, today = localDate()) {
  if (!u.card_issued_on) return 'none';
  if (!u.active) return 'stopped';
  return today > validUntil(u.card_issued_on) ? 'expired' : 'valid';
}

async function cardData(db, u, req) {
  const code = ensureCode(db, u);
  const verify = `${baseUrl(db, req)}/v/${code}`;
  const qr = await QR.toString(verify, { type: 'svg', margin: 0, errorCorrectionLevel: 'M', color: { dark: '#17131f', light: '#0000' } });
  return {
    user_id: u.id, name: u.name, job: u.job_title || 'فريق وريف', number: cardNumber(u.id),
    issued_on: u.card_issued_on, valid_until: validUntil(u.card_issued_on), status: cardStatus(u),
    style: CARD_STYLES[u.card_style] ? String(u.card_style) : '1', code, verify, qr,
    photo: u.photo ? `/card/photo/${code}?v=${encodeURIComponent(u.photo)}` : null,
  };
}

// ------------------------------------------------------------------ the faces
const SIL = '<svg viewBox="0 0 86 92" aria-hidden="true"><path class="sil" d="M43 10a20 20 0 1 1 0 40a20 20 0 1 1 0-40zM4 92c2-24 18-38 39-38s37 14 39 38z"/></svg>';
const LINES = '<img class="lines" src="/img/wareef-line.svg" alt="">';

function face1(c) {
  const ph = c.photo ? `<img src="${e(c.photo)}" alt="">` : SIL;
  return `<div class="wc m1f">${LINES}<div class="z">
      <img class="logo" src="/img/logo-full.png" alt="وريف">
      <div class="photo"><div>${ph}</div></div>
      <div class="name">${e(c.name)}</div><div class="job">${e(c.job)}</div><i class="hair"></i>
      <div class="facts"><div><span>الرقم الوظيفي</span><strong class="ltr">${e(c.number)}</strong></div><div><span>تاريخ الإصدار</span><strong class="ltr">${dmy(c.issued_on)}</strong></div><div><span>صالحة حتى</span><strong class="ltr">${dmy(c.valid_until)}</strong></div></div>
    </div><i class="strip"></i></div>`;
}
function back1(c) {
  return `<div class="wc m1b">${LINES}<div class="z">
      <div class="top"><h3>بطاقة عمل<i class="mark"></i></h3><img src="/img/logo-mark.png" alt=""></div>
      <div class="qr">${c.qr}</div>
      <p class="qcap">امسح الرمز للتحقق من البطاقة<b class="ltr">${e(c.code)}</b></p>
      <p class="terms">هذه البطاقة شخصية وملك لوريف، تُبرز عند الطلب وتُعاد عند انتهاء العمل. من وجدها نرجو إعادتها لوريف.</p>
    </div><p class="slogan">وريف فخامة تليق بك<small class="ltr">wareefsa.com</small></p><i class="strip"></i></div>`;
}
function face2(c) {
  const ph = c.photo ? `<img src="${e(c.photo)}" alt="">` : SIL;
  return `<div class="wc m2f"><i class="slot"></i><div class="ph">${ph}</div><i class="glow"></i>
      <b class="vword">فريق وريف</b><i class="mk"></i>
      <div class="txt"><div class="nm">${e(c.name)}</div><div class="jb">${e(c.job)}</div>
        <div class="rw"><div>الرقم الوظيفي<strong class="ltr">${e(c.number)}</strong></div><div>صالحة حتى<strong class="ltr">${dmy(c.valid_until)}</strong></div></div>
      </div><i class="strip"></i></div>`;
}
function back2(c) {
  return `<div class="wc m2b"><i class="slot"></i>${LINES}<i class="glow"></i>
      <div class="lg"><img src="/img/logo-full.png" alt="وريف"></div>
      <div class="qr">${c.qr}</div>
      <div class="info"><b>وريف فخامة تليق بك</b>امسح الرمز للتحقق من البطاقة<br><span class="code ltr">${e(c.code)}</span> · <span class="ltr">wareefsa.com</span></div>
      <i class="strip"></i></div>`;
}
/** Front and back of a model, side by side in a .wc-pair. */
export const cardPair = (c, style = c.style) => `<div class="wc-pair">${style === '2' ? face2(c) + back2(c) : face1(c) + back1(c)}</div>`;

const FONTS = [300, 400, 500, 700].map((w) => `@font-face{font-family:"Gamila";src:url("/fonts/gamila-${w}.ttf") format("truetype");font-weight:${w}}`).join('');

/** A whole page: `print` lays one face per 54 × 85.6 mm page; otherwise both faces on a soft background. */
function cardPage(c, style, { print = false, button = false, title = 'بطاقة العمل' } = {}) {
  const css = print
    ? `@page{size:54mm 85.6mm;margin:0}html,body{margin:0;background:#fff}.wc-pair{display:block}
       .wc{zoom:.599;width:341px;border-radius:0;box-shadow:none;break-after:page;page-break-after:always}.wc:last-child{break-after:auto;page-break-after:auto}.wc .slot{display:none}`
    : `html,body{margin:0;background:#f4f2ef}body{font-family:"Gamila",Tahoma,sans-serif;padding:28px 16px 40px;color:#17131f}
       .bar{display:flex;gap:10px;justify-content:center;margin:0 0 22px}.bar button,.bar a{font:inherit;font-size:15px;border:0;border-radius:12px;padding:10px 18px;background:#17131f;color:#fff;cursor:pointer;text-decoration:none}
       .bar a{background:#fff;color:#17131f;box-shadow:0 0 0 1px rgb(28 22 52/12%)}
       @media print{@page{size:54mm 85.6mm;margin:0}body{padding:0;background:#fff}.bar{display:none}.wc-pair{display:block}.wc{zoom:.599;width:341px;border-radius:0;box-shadow:none;break-after:page}.wc .slot{display:none}}`;
  const bar = button ? `<div class="bar"><button type="button" id="print">طباعة</button><a href="/card/pdf?user_id=${c.user_id}">تنزيل PDF</a></div><script src="/card-print.js"></script>` : '';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${e(title)}</title><link rel="stylesheet" href="/card.css"><style>${FONTS}${css}</style></head>
<body>${bar}${cardPair(c, style)}</body></html>`;
}

// ------------------------------------------------------------------ actions
function issue(db, user, b) {
  const u = target(db, user, b.user_id);
  ensureCode(db, u);
  const today = localDate();
  db.prepare('UPDATE users SET card_issued_on = ? WHERE id = ?').run(today, u.id);
  audit(db, user.id, 'card.issue', u.id, { issued_on: today });
  return { ok: true, issued_on: today, valid_until: validUntil(today) };
}
function setStyle(db, user, b) {
  const u = target(db, user, b.user_id);
  const style = String(b.style || '');
  if (!CARD_STYLES[style]) throw new HttpError(400, 'اختر النموذج ١ أو ٢');
  db.prepare('UPDATE users SET card_style = ? WHERE id = ?').run(style, u.id);
  return { ok: true, style };
}
/** The owner replaces the code: the old card's QR stops verifying (a lost card). */
function newCardCode(db, user, b) {
  if (user.role !== 'admin') throw new HttpError(403, 'للمدير فقط');
  const u = target(db, user, b.user_id);
  const code = newCode(db);
  db.prepare('UPDATE users SET card_code = ? WHERE id = ?').run(code, u.id);
  audit(db, user.id, 'card.new_code', u.id, {});
  return { ok: true };
}
function setPhoto(db, user, b) {
  const u = target(db, user, b.user_id);
  if (b.photo === null) {
    if (u.photo) try { unlinkSync(join(photosDir(), u.photo)); } catch { /* already gone */ }
    db.prepare('UPDATE users SET photo = NULL WHERE id = ?').run(u.id);
    return { ok: true };
  }
  const m = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.photo || ''));
  if (!m) throw new HttpError(400, 'الصورة لازم تكون JPG أو PNG');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length < 1500) throw new HttpError(400, 'الصورة غير واضحة');
  if (buf.length > 2_000_000) throw new HttpError(400, 'الصورة كبيرة جداً');
  mkdirSync(photosDir(), { recursive: true });
  const file = `${u.id}-${Date.now()}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  writeFileSync(join(photosDir(), file), buf);
  if (u.photo && u.photo !== file) try { unlinkSync(join(photosDir(), u.photo)); } catch { /* already gone */ }
  db.prepare('UPDATE users SET photo = ? WHERE id = ?').run(file, u.id);
  audit(db, user.id, 'card.photo', u.id, {});
  return { ok: true };
}

// ------------------------------------------------------------------ the public check page
const STATUS = {
  valid: ['بطاقة سارية', 'good', 'هذه بطاقة عمل صادرة من وريف وصاحبها من فريقنا.'],
  expired: ['البطاقة منتهية', 'warn', 'انتهت مدة هذه البطاقة. تواصل مع وريف للتأكد.'],
  stopped: ['البطاقة موقوفة', 'bad', 'صاحب هذه البطاقة لم يعد يعمل في وريف.'],
  none: ['البطاقة غير مُصدرة', 'bad', 'هذا الرمز لم يُصدر لبطاقة بعد.'],
  unknown: ['رمز غير صحيح', 'bad', 'ما وجدنا بطاقة بهذا الرمز. تأكد من مسح الرمز من البطاقة نفسها.'],
};
function verifyPage(u, code) {
  const st = u ? cardStatus(u) : 'unknown';
  const [label, tone, note] = STATUS[st];
  const show = u && st !== 'none';
  const ph = show && u.photo ? `<img class="ph" src="/card/photo/${e(code)}?v=${encodeURIComponent(u.photo)}" alt="">` : '';
  const person = show ? `${ph}<h1>${e(u.name)}</h1><p class="job">${e(u.job_title || 'فريق وريف')}</p>
    <dl><div><dt>الرقم الوظيفي</dt><dd dir="ltr">${cardNumber(u.id)}</dd></div><div><dt>صالحة حتى</dt><dd dir="ltr">${dmy(validUntil(u.card_issued_on))}</dd></div></dl>` : '';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>التحقق من بطاقة وريف</title><style>${FONTS}
*{box-sizing:border-box}html,body{margin:0}body{min-height:100vh;display:grid;place-items:center;padding:24px 16px;font:15px/1.7 "Gamila",Tahoma,sans-serif;color:#17131f;
background:radial-gradient(70% 40% at 85% 0%,rgb(171 134 255/16%),transparent 70%),radial-gradient(60% 35% at 0% 30%,rgb(95 227 203/14%),transparent 70%),#fbfaf8}
main{width:100%;max-width:380px;background:#fff;border-radius:22px;padding:30px 24px 26px;text-align:center;box-shadow:0 30px 60px -36px rgb(60 40 120/45%),0 0 0 1px rgb(28 22 52/7%);position:relative;overflow:hidden}
main::after{content:"";position:absolute;left:0;right:0;bottom:0;height:6px;background:linear-gradient(115deg,#5fe3cb,#86b0ff 28%,#ab86ff 50%,#ff8cc4 74%,#ffc27f)}
.logo{height:64px;display:block;margin:0 auto 18px}.ph{width:112px;height:112px;border-radius:50%;object-fit:cover;display:block;margin:0 auto 12px;border:3px solid #fff;box-shadow:0 0 0 3px #ab86ff}
h1{font-size:24px;margin:4px 0 0;line-height:1.3}.job{margin:2px 0 0;color:#4a4458}
.st{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:17px;padding:8px 18px;border-radius:999px;margin:18px 0 6px}
.st i{width:10px;height:10px;border-radius:50%;background:currentColor}.good{background:#e6f4ec;color:#2e7a4d}.warn{background:#fbf0e1;color:#a8661a}.bad{background:#fbe7e5;color:#b02a22}
.note{color:#4a4458;font-size:14px;margin:6px 0 0}dl{display:grid;grid-template-columns:1fr 1fr;margin:18px 0 0;background:rgb(28 22 52/4%);border-radius:14px;padding:10px 4px}
dl div+div{border-inline-start:1px solid rgb(28 22 52/10%)}dt{font-size:12px;color:#7d7690}dd{margin:0;font-weight:700}
.foot{margin:20px 0 0;font-size:12.5px;color:#7d7690}</style></head>
<body><main><img class="logo" src="/img/logo-full.png" alt="وريف">${person}
<div class="st ${tone}"><i></i>${label}</div><p class="note">${note}</p>
<p class="foot">وريف فخامة تليق بك · <span dir="ltr">wareefsa.com</span></p></main></body></html>`;
}

// ------------------------------------------------------------------ routes
export function registerCard(r, db) {
  const auth = { auth: true };
  const page = { auth: true, page: true };
  const body = async (req) => parseJson(await readBody(req));
  const checkLimit = rateLimiter({ limit: 60, windowMs: 60_000 });
  const fileName = (c) => `wareef-card-${c.number}`;

  r.get('/api/card', async ({ req, url, user }) => {
    const u = target(db, user, url.searchParams.get('user_id'));
    const c = await cardData(db, u, req);
    const out = { ...c, styles: CARD_STYLES, html: { 1: cardPair(c, '1'), 2: cardPair(c, '2') } };
    delete out.qr;
    if (user.role === 'admin') out.people = db.prepare('SELECT id, name, active, card_issued_on FROM users ORDER BY active DESC, role = \'admin\' DESC, id').all();
    return out;
  }, auth);
  r.post('/api/card/issue', async ({ req, user }) => issue(db, user, await body(req)), auth);
  r.put('/api/card/style', async ({ req, user }) => setStyle(db, user, await body(req)), auth);
  r.post('/api/card/photo', async ({ req, user }) => setPhoto(db, user, await body(req)), auth);
  r.post('/api/card/new-code', async ({ req, user }) => newCardCode(db, user, await body(req)), auth);

  const ready = async (req, url, user) => {
    const u = target(db, user, url.searchParams.get('user_id'));
    if (!u.card_issued_on) throw new HttpError(409, 'أصدر البطاقة أولاً من صفحة «بطاقة العمل»');
    const c = await cardData(db, u, req);
    const style = CARD_STYLES[url.searchParams.get('style')] ? url.searchParams.get('style') : c.style;
    return { c, style };
  };
  r.get('/card', async ({ req, res, url, user }) => {
    const { c, style } = await ready(req, url, user);
    send(res, 200, cardPage(c, style, { button: true, title: `بطاقة ${c.name}` }), PAGE_HEADERS);
  }, page);
  r.get('/card/pdf', async ({ req, res, url, user }) => {
    const { c, style } = await ready(req, url, user);
    let pdf;
    try { pdf = await htmlToPdf(cardPage(c, style, { print: true }), { size: { width: '54mm', height: '85.6mm' } }); } catch (err) { console.error('card pdf', err.message); throw new HttpError(503, 'تعذّر إنشاء PDF الآن. جرّب بعد قليل'); }
    send(res, 200, pdf, { 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${fileName(c)}.pdf"`, 'Cache-Control': 'no-store' });
  }, page);
  r.get('/card/png', async ({ req, res, url, user }) => {
    const { c, style } = await ready(req, url, user);
    const face = url.searchParams.get('face');
    const html = cardPage(c, style).replace('<body>', `<body class="png ${face === 'front' ? 'only-front' : ''}">`)
      .replace('</style>', 'body.png{padding:24px;display:inline-block}body.png .wc-pair{flex-wrap:nowrap}body.png.only-front .wc+.wc{display:none}</style>');
    let png;
    try { png = await htmlToPng(html, { selector: 'body', scale: 3, width: face === 'front' ? 400 : 780, height: 600 }); } catch (err) { console.error('card png', err.message); throw new HttpError(503, 'تعذّر إنشاء الصورة الآن. جرّب بعد قليل'); }
    send(res, 200, png, { 'Content-Type': 'image/png', 'Content-Disposition': `attachment; filename="${fileName(c)}${face === 'front' ? '-front' : ''}.png"`, 'Cache-Control': 'no-store' });
  }, page);

  // Public: the QR's check page and the photo on it (the 8-character code is the key).
  r.get('/v/:code', ({ req, res, params }) => {
    if (!checkLimit(clientIp(req))) throw new HttpError(429, 'محاولات كثيرة، جرّب بعد دقيقة');
    const code = String(params.code || '').toUpperCase();
    const u = /^[A-Z0-9]{8}$/.test(code) ? db.prepare('SELECT id, name, active, job_title, card_issued_on, photo FROM users WHERE card_code = ?').get(code) : null;
    send(res, u ? 200 : 404, verifyPage(u, code), PAGE_HEADERS);
  });
  r.get('/card/photo/:code', ({ res, params }) => {
    const u = db.prepare('SELECT photo FROM users WHERE card_code = ?').get(String(params.code || '').toUpperCase());
    const f = u?.photo && join(photosDir(), u.photo);
    if (!f || !existsSync(f)) throw new HttpError(404, 'لا توجد صورة');
    const ext = f.split('.').pop();
    send(res, 200, readFileSync(f), { 'Content-Type': ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  });
}
