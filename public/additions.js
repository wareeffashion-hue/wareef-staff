// The additions (phase 1): change log, custom WhatsApp messages, decisions, chat, out-of-stock
// products, the employee's own page with correction requests, approvals, and the accounts page.
// app.js hands over its helpers once through mountAdditions(); nothing here changes existing pages.

let C = null; // helpers from app.js
const me = () => C.me();
const isSup = () => me().role === 'admin' || !!me().manager;
const has = (p) => me().role === 'admin' || me().perms.includes(p);
const isFinance = () => has('accountant');
const canShortages = () => isSup() || has('shortages') || has('stock') || has('shortages_notify');
const canRecord = () => isSup() || has('deduct_record');

const NEW_ICONS = {
  chat: '<path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/>',
  mega: '<path d="M3 10v4h4l6 4V6L7 10z"/><path d="M16 9a4 4 0 0 1 0 6M19 6a8 8 0 0 1 0 12"/>',
  stamp: '<path d="M9 3h6v5l-1 3h4a2 2 0 0 1 2 2v3H4v-3a2 2 0 0 1 2-2h4L9 8z"/><path d="M4 20h16"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>',
  check: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12l3 3 5-6"/>',
  pkg: '<path d="M3 7l9-4 9 4v10l-9 4-9-4z"/><path d="M3 7l9 4 9-4M12 11v10M15 15l4 4M19 15l-4 4"/>',
  idcard: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2.2"/><path d="M5.5 16a3.5 3.5 0 0 1 7 0M14 10h4M14 13h4"/>',
  calc: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M8 7h8M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15v3M8 18h4"/>',
  note: '<path d="M5 4h10l4 4v12H5z"/><path d="M15 4v4h4M8 12h8M8 16h5"/>',
  alert: '<path d="M12 3l9.5 17h-19z"/><path d="M12 10v4M12 17v.01"/>',
  shift: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M9 15l2 2 4-4"/>',
  receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M9 8h6M9 12h6M9 16h3"/>',
};

const CORR = { in: 'حضور', out: 'انصراف', leave: 'خروج مؤقت', back: 'عودة' };
const APPROVAL = { pending: ['بانتظار المراجعة', 'warn'], approved: ['معتمد', 'good'], rejected: ['مرفوض', 'bad'] };
const PRIORITY = { urgent: ['عاجل', 'bad'], high: ['مرتفع', 'warn'], normal: ['عادي', ''], low: ['منخفض', ''] };
const SHORT = { open: ['غير متوفر', 'bad'], partial: ['متوفر جزئياً', 'warn'], done: ['تم التوفير', 'good'], cancelled: ['ملغي', ''] };
const SEV = { create: 'أُضيف', update: 'تعديل', partial: 'توفير جزئي', done: 'تم التوفير', cancel: 'إلغاء' };
const LEAVE = { leave: 'إجازة', sick: 'مرضية', excused: 'عذر مقبول', permission: 'استئذان' };
const RQ = { pending: ['بانتظار المدير', 'warn'], approved: ['تمت الموافقة', 'info'], rejected: ['مرفوض', 'bad'], done: ['تم التنفيذ', 'good'] };
const TICKET = { open: ['مفتوحة', 'warn'], in_progress: ['قيد المعالجة', 'info'], closed: ['مغلقة', 'good'] };
const FILE = { pending: ['بالانتظار', 'warn'], sent: ['وصل الملف', 'good'], failed: ['تعثّر', 'bad'], no_phone: ['بدون رقم', 'bad'] };

const P = (map, k) => C.pill(...(map[k] || [k, '']));
const when = (ts) => (ts ? `${C.fmtDate(C.localIso(ts).slice(0, 10))} ${C.fmtT(ts)}` : '—');
const lines = (s) => C.esc(s).replace(/\n/g, '<br>');

/** Ask for the reason of an edit; null when cancelled. */
export function askReason(question = 'اكتب سبب التعديل') {
  for (;;) {
    const v = prompt(`${question} (يُحفظ في سجل التعديلات)`);
    if (v === null) return null;
    if (v.trim().length >= 3) return v.trim();
    alert('اكتب السبب بوضوح (3 أحرف على الأقل)');
  }
}

/**
 * Run a punch; if the server asks for a verification photo (new device, outside the location or
 * network), open the front camera, take it, and send the punch again with it.
 */
export async function withSelfie(run) {
  try { return await run({}); } catch (e) {
    if (e.message !== 'selfie_required') throw e;
    const selfie = await takeSelfie();
    if (!selfie) throw new Error('صورة التحقق مطلوبة لهذه البصمة');
    return run({ selfie });
  }
}

/** The front camera in a dialog; resolves to a JPEG data URL, or null when cancelled. */
function takeSelfie() {
  return new Promise((resolve) => {
    let stream = null;
    let done = false;
    const finish = (v) => { if (done) return; done = true; stream?.getTracks().forEach((t) => t.stop()); resolve(v); };
    const dl = C.modal('صورة تحقق', `<div class="ad-cam">
        <p class="small">البصمة هذي من جهاز جديد أو من خارج موقع العمل، فنحتاج صورة سريعة لوجهك. تُرسل للمشرف وتُحذف بعد 30 يوماً.</p>
        <video id="cam-v" playsinline autoplay muted></video>
        <canvas id="cam-c" hidden></canvas>
        <div class="acts"><button class="btn" id="cam-shot" type="button">التقط الصورة</button>
          <label class="btn ghost" id="cam-file-l" hidden>افتح الكاميرا<input type="file" accept="image/*" capture="user" id="cam-file" hidden></label></div>
      </div>`, async (d) => {
      const v = C.$('#cam-v', d);
      const shot = C.$('#cam-shot', d);
      const useFile = () => { v.hidden = true; shot.hidden = true; C.$('#cam-file-l', d).hidden = false; };
      C.$('#cam-file', d).onchange = (e) => { const f = e.target.files[0]; if (!f) return; const rd = new FileReader(); rd.onload = () => fit(rd.result).then((x) => { d.close(); finish(x); }); rd.readAsDataURL(f); };
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 720 } }, audio: false });
        v.srcObject = stream;
      } catch { useFile(); }
      shot.onclick = () => {
        if (!v.videoWidth) return;
        const k = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
        const cv = C.$('#cam-c', d);
        cv.width = Math.round(v.videoWidth * k); cv.height = Math.round(v.videoHeight * k);
        cv.getContext('2d').drawImage(v, 0, 0, cv.width, cv.height);
        const url = cv.toDataURL('image/jpeg', 0.8);
        d.close();
        finish(url);
      };
    });
    dl.addEventListener('close', () => finish(null));
  });
}

/** Scale a photo from the file picker down to 720px JPEG. */
function fit(src) {
  return new Promise((ok) => {
    const img = new Image();
    img.onload = () => { const k = Math.min(1, 720 / Math.max(img.width, img.height)); const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k); cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); ok(cv.toDataURL('image/jpeg', 0.8)); };
    img.onerror = () => ok(null);
    img.src = src;
  });
}

/** Add the new pages to the menu that app.js builds for this user. */
export function addNav(items) {
  if (!me()) return items;
  setTimeout(Chat.ensure, 0);
  const add = [];
  const emp = me().role === 'employee';
  if (emp) add.push(['profile', 'صفحتي', 'idcard']);
  else add.push(['profile', 'صفحات الموظفين', 'idcard']);
  if (isSup()) add.push(['cases', 'الحالات', 'alert'], ['approvals', 'طلبات الاعتماد', 'check']);
  else if (canRecord()) add.push(['record', 'خصم أو ملاحظة', 'note']);
  if (canShortages()) add.push(['shortages', 'المنتجات غير المتوفرة', 'pkg']);
  if (isSup()) add.push(['shifts', 'استثناءات الدوام', 'shift'], ['decisions', 'القرارات', 'stamp'], ['broadcast', 'رسالة واتساب', 'mega']);
  if (isFinance() && me().role !== 'admin') add.push(['finance', 'الحسابات', 'calc']);
  if (isFinance()) add.push(['treasury', 'السندات والمصروفات', 'receipt']);
  if (isSup() || isFinance()) add.push(['changes', 'سجل التعديلات', 'history']);
  const keys = new Set(items.map(([k]) => k));
  const fresh = add.filter(([k]) => !keys.has(k));
  const at = items.findIndex(([k]) => k === (me().role === 'admin' ? 'flags' : 'account'));
  return at < 0 ? [...items, ...fresh] : [...items.slice(0, at), ...fresh, ...items.slice(at)];
}

export function mountAdditions(ctx) {
  C = ctx;
  Object.assign(C.ICONS, NEW_ICONS);
  Object.assign(C.PAGES, { changes, broadcast, decisions, shortages, profile, approvals, record, finance, treasury, cases, shifts });
  // the owner's settings page gets one more panel: show or hide deduction amounts from employees
  const settingsPage = C.PAGES.settings;
  if (settingsPage) C.PAGES.settings = async () => { await settingsPage(); await settingsPanel(); };
}

// ------------------------------------------------------------------ people picker
const pickPeople = (people, name = 'uid', checked = []) => `<div class="ad-people">${people.map((p) => `<label class="check"><input type="checkbox" name="${name}" value="${p.id}" ${checked.includes(p.id) ? 'checked' : ''}>${C.esc(p.name)}</label>`).join('')}</div>`;
const picked = (root, name = 'uid') => C.$$(`input[name="${name}"]:checked`, root).map((x) => Number(x.value));

// ------------------------------------------------------------------ change log
async function changes() {
  const st = JSON.parse(sessionStorage.getItem('chg') || '{}');
  const q = new URLSearchParams({ area: st.area || '', user_id: st.user || '', from: st.from || '', to: st.to || '' });
  const [d, ppl] = await Promise.all([C.api(`/api/changes?${q}`), C.api('/api/staff-names')]);
  const areaName = (a) => d.areas[a] || a;
  const pg = C.render(`
    <div class="topline"><h1>سجل التعديلات</h1></div>
    <section class="panel"><form class="ad-filters" id="chF">
      <label class="f">القسم<select name="area">${C.opt('', 'كل الأقسام', st.area)}${Object.entries(d.areas).map(([k, v]) => C.opt(k, v, st.area)).join('')}</select></label>
      <label class="f">الموظف<select name="user">${C.opt('', 'الكل', st.user)}${ppl.people.map((p) => C.opt(p.id, p.name, st.user)).join('')}</select></label>
      <label class="f">من<input type="date" name="from" value="${d.from}"></label>
      <label class="f">إلى<input type="date" name="to" value="${d.to}"></label>
    </form></section>
    <section class="panel"><header><h2>${C.int(d.changes.length)} تعديل</h2><span class="muted small">كل تعديل محفوظ باسم من عدّله ووقته والقيمة قبل وبعد والسبب، ولا يُحذف</span></header>
      ${C.table(['الوقت', 'بواسطة', 'الإجراء', 'الموظف', 'التغيير', 'السبب'], d.changes.map((c) => `<tr>
        <td class="nowrap small">${when(c.ts)}</td><td>${C.esc(c.actor_name || '—')}</td><td><b>${C.esc(c.action)}</b><div class="muted small">${C.esc(areaName(c.area))}</div></td>
        <td>${C.esc(c.target_name || '—')}</td>
        <td class="wrap small"><span class="ad-before">${C.esc(c.before || '—')}</span> ← <span class="ad-after">${C.esc(c.after || '—')}</span>${c.ref ? `<div class="muted">${C.esc(c.ref)}</div>` : ''}</td>
        <td class="wrap small">${C.esc(c.reason)}</td></tr>`),
      { empty: 'لا توجد تعديلات في هذه الفترة' })}
    </section>`);
  C.$('#chF', pg).onchange = (e) => { sessionStorage.setItem('chg', JSON.stringify(C.formData(e.currentTarget))); C.refresh(); };
}

// ------------------------------------------------------------------ custom WhatsApp message
async function broadcast() {
  const [d, ppl] = await Promise.all([C.api('/api/broadcasts'), C.api('/api/staff-names')]);
  const pg = C.render(`
    <div class="topline"><h1>رسالة واتساب للموظفين</h1></div>
    <div class="grid2">
      <section class="panel"><header><h2>رسالة جديدة</h2></header>
        <form class="form" id="bcF">
          <label class="f">العنوان<input name="title" maxlength="80" placeholder="رسالة من الإدارة"></label>
          <label class="f">نص الرسالة<textarea name="body" rows="5" maxlength="1500" required placeholder="مثال: اجتماع للجميع الساعة 4 العصر"></textarea></label>
          <div class="seg" role="radiogroup" aria-label="المستلمون"><button type="button" class="on" data-to="all">كل الموظفين</button><button type="button" data-to="some">موظفين محددين</button></div>
          <div id="bc-some" hidden>${pickPeople(ppl.people)}</div>
          <button class="btn" type="submit">${C.icon('mega')}إرسال</button>
          <p class="muted small">توصل الرسالة على واتساب كل موظف مختار وكإشعار على جواله، بالتصميم المعتاد لرسائل النظام.</p>
        </form></section>
      <section class="panel"><header><h2>آخر الرسائل</h2></header>
        ${d.broadcasts.length ? `<div class="list">${d.broadcasts.map((b) => `<div class="item">
          <div class="top"><b class="small">${when(b.created_at)}</b><span class="muted small">${C.esc(b.by_name || '')}</span></div>
          <div class="ad-msg">${lines(b.body)}</div>
          <div class="ad-chips">${b.recipients.map((r) => `<span class="pill ${r.status === 'sent' ? 'good' : r.status === 'failed' || r.status === 'no_phone' ? 'bad' : 'warn'}" title="${C.esc(r.error)}">${C.esc(r.name)} · ${C.esc(r.label)}</span>`).join('')}</div>
        </div>`).join('')}</div>` : '<p class="empty">ما أرسلت رسائل بعد</p>'}
      </section>
    </div>`);
  const f = C.$('#bcF', pg);
  let to = 'all';
  C.$$('[data-to]', f).forEach((b) => { b.onclick = () => { to = b.dataset.to; C.$$('[data-to]', f).forEach((x) => x.classList.toggle('on', x === b)); C.$('#bc-some', f).hidden = to === 'all'; }; });
  f.onsubmit = async (e) => {
    e.preventDefault();
    const body = { ...C.formData(f), user_ids: to === 'all' ? 'all' : picked(f) };
    if (to === 'all' && !confirm('إرسال الرسالة لكل الموظفين؟')) return;
    const r = await C.act(C.$('button[type=submit]', f), () => C.api('/api/broadcasts', { method: 'POST', body }));
    if (r) { C.toast(`أُرسلت لـ ${r.recipients} موظف${r.noPhone.length ? ` · بدون رقم: ${r.noPhone.join('، ')}` : ''}`, !!r.noPhone.length); C.refresh(); }
  };
}

// ------------------------------------------------------------------ decisions
async function decisions() {
  const [d, ppl] = await Promise.all([C.api('/api/decisions'), C.api('/api/staff-names')]);
  const pg = C.render(`
    <div class="topline"><h1>القرارات الإدارية</h1><div class="tools"><button class="btn" id="dc-new" type="button">${C.icon('stamp')}قرار جديد</button></div></div>
    <section class="panel"><header><h2>القرارات</h2><span class="muted small">القرار يصدر بالقالب الرسمي برقم تسلسلي، ويوصل الموظف رابط يقرأه ويقرّ بالاطلاع، وملف PDF على واتساب. التوقيع والختم يطلعون بعد الإصدار، والإصدار للمدير ولمن عنده صلاحية التوقيع${d.canIssue ? '' : '، فمسوداتك توصل المدير يصدرها'}</span></header>
      ${d.decisions.length ? `<div class="list">${d.decisions.map((x) => `<div class="item">
        <div class="top"><b>${C.esc(x.title)}</b>${x.status === 'issued' ? C.pill(x.number, 'good') : C.pill('مسودة', 'warn')}</div>
        <div class="muted small">${x.status === 'issued' ? `صدر ${when(x.issued_at)} · ${C.int(x.recipients)} موظف · الملف وصل ${C.int(x.files_sent)} · فتحه ${C.int(x.seen)} · أقرّ ${C.int(x.acked)}` : `أُنشئ ${when(x.created_at)}${x.by_name ? ` · ${C.esc(x.by_name)}` : ''}`}</div>
        ${x.status === 'issued' ? `<div class="ad-bar"><i style="width:${x.recipients ? Math.round((x.acked / x.recipients) * 100) : 0}%"></i></div>` : ''}
        <div class="acts"><a class="link" href="/decision/${x.id}" target="_blank" rel="noopener">معاينة</a><a class="link" href="/decision/${x.id}/pdf" target="_blank" rel="noopener">PDF</a>
          ${x.status === 'draft' ? `<button class="link" data-edit="${x.id}">تعديل</button>${d.canIssue ? `<button class="link" data-issue="${x.id}"><b>إصدار وإرسال</b></button>` : '<span class="muted small">بانتظار إصدار المدير</span>'}<button class="link bad" data-del="${x.id}">حذف</button>`
            : `<button class="link" data-track="${x.id}">متابعة الإقرارات</button>`}</div>
      </div>`).join('')}</div>` : '<p class="empty">ما في قرارات بعد. اضغط «قرار جديد»</p>'}
    </section>`);
  C.$('#dc-new', pg).onclick = () => decisionEditor(null);
  C.$$('[data-edit]', pg).forEach((b) => { b.onclick = async () => { const r = await C.act(b, () => C.api(`/api/decisions/${b.dataset.edit}`)); if (r) decisionEditor(r.decision); }; });
  C.$$('[data-del]', pg).forEach((b) => { b.onclick = async () => { if (confirm('حذف المسودة؟') && await C.act(b, () => C.api(`/api/decisions/${b.dataset.del}`, { method: 'DELETE' }), 'حُذفت المسودة')) C.refresh(); }; });
  C.$$('[data-issue]', pg).forEach((b) => { b.onclick = () => issueDialog(+b.dataset.issue, ppl.people); });
  C.$$('[data-track]', pg).forEach((b) => { b.onclick = () => trackDialog(+b.dataset.track); });
}

function decisionEditor(dec) {
  const arts = dec ? JSON.parse(dec.articles || '[]') : [{ title: '', body: '' }];
  const artHtml = (a = {}) => `<fieldset class="ad-art"><div class="row"><label class="f">عنوان المادة<input name="a_title" value="${C.esc(a.title || '')}" maxlength="100"></label>
      <label class="check"><input type="checkbox" name="a_warn" ${a.warn ? 'checked' : ''}>تنبيه (تظهر بلون مميز)</label></div>
    <label class="f">نص المادة<textarea name="a_body" rows="3" maxlength="3000" placeholder="اكتب **كلمة** للتغميق، وابدأ السطر بـ - للنقاط">${C.esc(a.body || '')}</textarea></label>
    <button type="button" class="link bad" data-rm>حذف المادة</button></fieldset>`;
  C.modal(dec ? 'تعديل مسودة القرار' : 'قرار إداري جديد', `<form class="form" id="dcF">
      <label class="f">عنوان القرار<input name="title" required maxlength="140" value="${C.esc(dec?.title || '')}" placeholder="مثال: تنظيم أوقات الدوام"></label>
      <label class="f">عنوان فرعي<input name="subtitle" maxlength="140" value="${C.esc(dec?.subtitle || '')}"></label>
      <label class="f">الديباجة<textarea name="preamble" rows="2" maxlength="1500" placeholder="بناءً على مصلحة العمل…">${C.esc(dec?.preamble || '')}</textarea></label>
      <div class="row"><label class="f">تاريخ الإصدار<input type="date" name="issued_date" value="${dec?.issued_date || C.today()}"></label>
        <label class="f">يُعمل به من<input type="date" name="effective_date" value="${dec?.effective_date || C.today()}"></label></div>
      <div id="dc-arts">${arts.map(artHtml).join('')}</div>
      <button type="button" class="btn ghost" id="dc-add">+ إضافة مادة</button>
      <p class="muted small">رقم القرار يُعطى عند الإصدار. المسودة تقدر تعدّلها وتعاينها قبل الإرسال.</p>
      <button class="btn" type="submit">حفظ المسودة</button>
    </form>`, (dl) => {
    const box = C.$('#dc-arts', dl);
    const wire = () => C.$$('[data-rm]', box).forEach((b) => { b.onclick = () => { if (C.$$('.ad-art', box).length > 1) b.closest('.ad-art').remove(); }; });
    wire();
    C.$('#dc-add', dl).onclick = () => { box.insertAdjacentHTML('beforeend', artHtml()); wire(); C.$$('.ad-art', box).at(-1).querySelector('input').focus(); };
    C.$('#dcF', dl).onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = {
        title: f.title.value, subtitle: f.subtitle.value, preamble: f.preamble.value, issued_date: f.issued_date.value, effective_date: f.effective_date.value,
        articles: C.$$('.ad-art', box).map((a) => ({ title: C.$('[name=a_title]', a).value, body: C.$('[name=a_body]', a).value, warn: C.$('[name=a_warn]', a).checked })),
      };
      const r = await C.act(C.$('button[type=submit]', f), () => C.api(dec ? `/api/decisions/${dec.id}` : '/api/decisions', { method: dec ? 'PUT' : 'POST', body }), 'حُفظت المسودة');
      if (r) { dl.close(); C.refresh(); }
    };
  });
}

function issueDialog(id, people) {
  C.modal('إصدار القرار وإرساله', `<form class="form" id="isF">
      <div class="seg" role="radiogroup"><button type="button" class="on" data-to="all">كل الموظفين</button><button type="button" data-to="some">موظفين محددين</button></div>
      <div id="is-some" hidden>${pickPeople(people)}</div>
      <p class="muted small">بعد الإصدار يأخذ القرار رقمه ولا يُعدّل. كل موظف يوصله على واتساب رابط القرار ليقرّ بالاطلاع، ثم ملف PDF في رسالة مستقلة.</p>
      <button class="btn" type="submit">إصدار وإرسال</button></form>`, (dl) => {
    const f = C.$('#isF', dl);
    let to = 'all';
    C.$$('[data-to]', f).forEach((b) => { b.onclick = () => { to = b.dataset.to; C.$$('[data-to]', f).forEach((x) => x.classList.toggle('on', x === b)); C.$('#is-some', f).hidden = to === 'all'; }; });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const r = await C.act(C.$('button[type=submit]', f), () => C.api(`/api/decisions/${id}/issue`, { method: 'POST', body: { user_ids: to === 'all' ? 'all' : picked(f) } }));
      if (r) { dl.close(); C.toast(`صدر القرار ${r.number || ''} وأُرسل`); C.refresh(); }
    };
  });
}

async function trackDialog(id) {
  const d = await C.api(`/api/decisions/${id}`).catch((e) => { C.toast(e.message, true); return null; });
  if (!d) return;
  C.modal(`متابعة: ${d.decision.title}`, `<p class="muted small">${C.esc(d.decision.number)}</p>
    ${C.table(['الموظف', 'ملف PDF', 'فتح الرابط', 'الإقرار'], d.recipients.map((r) => `<tr><td>${C.esc(r.name)}</td><td>${P(FILE, r.file_status)}${r.file_error ? `<div class="muted small">${C.esc(r.file_error)}</div>` : ''}</td>
      <td class="small">${r.seen_at ? when(r.seen_at) : '—'}</td><td>${r.ack_at ? C.pill(`أقرّ ${when(r.ack_at)}`, 'good') : C.pill('لم يقرّ', 'warn')}</td></tr>`))}
    <div class="acts"><button class="btn ghost" id="tr-resend" type="button">إعادة إرسال الملف لمن تعثّر</button></div>`, (dl) => {
    C.$('#tr-resend', dl).onclick = async (e) => { const r = await C.act(e.target, () => C.api(`/api/decisions/${id}/resend`, { method: 'POST', body: {} })); if (r) { C.toast(`أُعيد ${r.queued ?? 0} ملف للإرسال`); dl.close(); } };
  });
}

// ------------------------------------------------------------------ out-of-stock products
async function shortages() {
  const status = sessionStorage.getItem('sh-status') || 'active';
  const d = await C.api(`/api/shortages?status=${status}`);
  const pg = C.render(`
    <div class="topline"><h1>المنتجات غير المتوفرة</h1><div class="tools">
      <div class="seg" role="tablist">${[['active', 'قيد المتابعة'], ['done', 'تم توفيرها'], ['all', 'الكل']].map(([k, l]) => `<button type="button" data-st="${k}" class="${k === status ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>
    <div class="kpis">
      <div class="kpi ${d.counts.active ? 'bad' : 'good'}"><b>${C.int(d.counts.active)}</b><span>منتج غير متوفر</span></div>
      <div class="kpi ${d.counts.partial ? 'warn' : ''}"><b>${C.int(d.counts.partial)}</b><span>متوفر جزئياً</span></div>
      <div class="kpi ${d.counts.late ? 'bad' : ''}"><b>${C.int(d.counts.late)}</b><span>تجاوز الموعد المتوقع</span></div>
    </div>
    ${d.canManage ? `<section class="panel"><header><h2>إضافة منتج غير متوفر</h2><span class="muted small">يوصل تذكير يومي على واتساب الساعة 10 صباحاً حتى تضغط «تم توفير الطلب»</span></header>
      <form class="form" id="shF">
        <div class="row"><label class="f">كود المنتج<input name="sku" dir="ltr" required autocomplete="off"></label><label class="f">اسم المنتج<input name="name" maxlength="120"></label></div>
        <div class="row"><label class="f">الكمية<input type="number" name="qty" min="1" value="1" required></label>
          <label class="f">الأولوية<select name="priority">${Object.entries(PRIORITY).map(([k, [v]]) => C.opt(k, v, 'normal')).join('')}</select></label></div>
        <div class="row"><label class="f">المسؤول عن توفيره<select name="assignee_id">${C.opt('', 'بدون')}${d.people.map((p) => C.opt(p.id, p.name)).join('')}</select></label>
          <label class="f">موعد التوفير المتوقع<input type="date" name="due_date"></label></div>
        <label class="f">ملاحظة<input name="note" maxlength="500"></label>
        <label class="f">صورة المنتج (اختياري)<input type="file" accept="image/*" id="sh-img"></label>
        <button class="btn" type="submit">إضافة</button>
      </form></section>` : ''}
    <section class="panel"><header><h2>${status === 'active' ? 'قيد المتابعة' : status === 'done' ? 'المغلقة' : 'كل الطلبات'}</h2></header>
      ${d.shortages.length ? `<div class="list">${d.shortages.map((s) => `<div class="item ad-sh${s.late ? ' over' : ''}">
        <div class="top"><b dir="ltr" class="num">${C.esc(s.sku)}</b><span>${P(SHORT, s.status)} ${P(PRIORITY, s.priority)}</span></div>
        <div class="ad-shrow">${s.image ? `<a href="/shortage-image/${s.id}" target="_blank" rel="noopener"><img class="ad-thumb" src="/shortage-image/${s.id}" alt="" loading="lazy"></a>` : ''}
          <div>${s.name ? `<div>${C.esc(s.name)}</div>` : ''}
            <div class="small">توفّر <b>${C.int(s.qty_done)}</b> من <b>${C.int(s.qty)}</b>${s.assignee_name ? ` · المسؤول: ${C.esc(s.assignee_name)}` : ''}${s.due_date ? ` · المتوقع ${C.fmtDate(s.due_date)}${s.late ? ' (متأخر)' : ''}` : ''}</div>
            <div class="ad-bar"><i style="width:${Math.round((s.qty_done / s.qty) * 100)}%"></i></div>
            <div class="muted small">أضافه ${C.esc(s.created_name || '')} ${when(s.created_at)}${s.done_at ? ` · وفّره ${C.esc(s.done_name || '')} ${when(s.done_at)}` : ''}</div>
            ${s.note ? `<div class="exnote small">📝 ${C.esc(s.note)}</div>` : ''}</div></div>
        ${s.events.length > 1 ? `<details class="small"><summary>السجل (${s.events.length})</summary><ul class="ad-ev">${s.events.map((e) => `<li>${when(e.ts)} · ${SEV[e.kind] || e.kind}${e.qty && e.kind !== 'create' ? ` ${e.qty}` : ''} · ${C.esc(e.name || '')}${e.note ? ` · ${C.esc(e.note)}` : ''}</li>`).join('')}</ul></details>` : ''}
        ${d.canManage && (s.status === 'open' || s.status === 'partial') ? `<div class="acts"><button class="btn sm" data-done="${s.id}">تم توفير الطلب</button>
          ${s.qty - s.qty_done > 1 ? `<button class="link" data-part="${s.id}">توفير جزئي</button>` : ''}<button class="link" data-edit="${s.id}">تعديل</button><button class="link bad" data-cancel="${s.id}">إلغاء</button></div>` : ''}
      </div>`).join('')}</div>` : `<p class="empty">${status === 'active' ? 'كل المنتجات متوفرة 👌' : 'لا توجد طلبات'}</p>`}
    </section>`);
  C.$$('[data-st]', pg).forEach((b) => { b.onclick = () => { sessionStorage.setItem('sh-status', b.dataset.st); C.refresh(); }; });
  const row = (id) => d.shortages.find((x) => x.id === +id);
  const f = C.$('#shF', pg);
  if (f) f.onsubmit = async (e) => {
    e.preventDefault();
    const body = C.formData(f);
    const file = C.$('#sh-img', f).files[0];
    const r = await C.act(C.$('button[type=submit]', f), async () => {
      if (file) body.image = await shrink(file);
      return C.api('/api/shortages', { method: 'POST', body });
    }, 'أُضيف المنتج ووصل التنبيه');
    if (r) C.refresh();
  };
  C.$$('[data-done]', pg).forEach((b) => { b.onclick = async () => { if (confirm(`تم توفير ${row(b.dataset.done).sku} بالكامل؟`) && await C.act(b, () => C.api(`/api/shortages/${b.dataset.done}/supply`, { method: 'POST', body: { all: true } }), 'تم التوفير ووقف التذكير')) C.refresh(); }; });
  C.$$('[data-part]', pg).forEach((b) => { b.onclick = async () => {
    const s = row(b.dataset.part);
    const v = prompt(`كم قطعة توفرت من ${s.sku}؟ (المتبقي ${s.qty - s.qty_done})`);
    if (v && await C.act(b, () => C.api(`/api/shortages/${s.id}/supply`, { method: 'POST', body: { qty: Number(v) } }), 'تم التسجيل')) C.refresh();
  }; });
  C.$$('[data-cancel]', pg).forEach((b) => { b.onclick = async () => { const why = prompt('سبب الإلغاء'); if (why && await C.act(b, () => C.api(`/api/shortages/${b.dataset.cancel}/cancel`, { method: 'POST', body: { reason: why } }), 'أُلغي الطلب')) C.refresh(); }; });
  C.$$('[data-edit]', pg).forEach((b) => { b.onclick = () => {
    const s = row(b.dataset.edit);
    C.modal(`تعديل ${s.sku}`, `<form class="form" id="seF">
        <div class="row"><label class="f">اسم المنتج<input name="name" value="${C.esc(s.name)}"></label><label class="f">الكمية<input type="number" name="qty" min="${Math.max(1, s.qty_done)}" value="${s.qty}"></label></div>
        <div class="row"><label class="f">الأولوية<select name="priority">${Object.entries(PRIORITY).map(([k, [v]]) => C.opt(k, v, s.priority)).join('')}</select></label>
          <label class="f">المسؤول<select name="assignee_id">${C.opt('', 'بدون', s.assignee_id || '')}${d.people.map((p) => C.opt(p.id, p.name, s.assignee_id || '')).join('')}</select></label></div>
        <label class="f">موعد التوفير المتوقع<input type="date" name="due_date" value="${s.due_date || ''}"></label>
        <label class="f">ملاحظة<input name="note" value="${C.esc(s.note)}"></label>
        <label class="f">تغيير الصورة<input type="file" accept="image/*" id="se-img"></label>
        <button class="btn" type="submit">حفظ</button></form>`, (dl) => {
      C.$('#seF', dl).onsubmit = async (e) => {
        e.preventDefault();
        const body = C.formData(e.target);
        const file = C.$('#se-img', dl).files[0];
        const r = await C.act(C.$('button[type=submit]', e.target), async () => { if (file) body.image = await shrink(file); return C.api(`/api/shortages/${s.id}`, { method: 'PUT', body }); }, 'تم الحفظ');
        if (r) { dl.close(); C.refresh(); }
      };
    });
  }; });
}

/** Photos from the phone camera are large: scale to 1280px and JPEG before upload. */
function shrink(file, max = 1280) {
  return new Promise((ok, fail) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const cv = document.createElement('canvas');
      cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      ok(cv.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => fail(new Error('تعذّر قراءة الصورة'));
    // a data: URL, since the page's security policy allows no blob: images
    const rd = new FileReader();
    rd.onload = () => { img.src = rd.result; };
    rd.onerror = () => fail(new Error('تعذّر قراءة الصورة'));
    rd.readAsDataURL(file);
  });
}

// ------------------------------------------------------------------ the employee's page
async function profile() {
  const viewer = isSup() || isFinance();
  const month = sessionStorage.getItem('pf-month') || ''; // empty = the current payroll month (server decides)
  let uid = sessionStorage.getItem('pf-user') || '';
  const ppl = viewer ? (await C.api('/api/profile/people')).people : [];
  if (me().role === 'admin' && !uid && ppl.length) uid = String(ppl[0].id);
  const d = await C.api(`/api/profile?month=${month}${uid ? `&user_id=${uid}` : ''}`);
  const self = d.user.id === me().id;
  const s = d.attendance.summary || {};
  const pend = (list) => list.filter((x) => x.status === 'pending').length;
  const reqs = [
    ...d.requests.corrections.map((x) => `<div class="item"><div class="top"><b>تصحيح ${CORR[x.type]} ${x.time}</b>${P(APPROVAL, x.status)}</div><div class="small">${C.fmtDate(x.date)} · ${C.esc(x.reason)}</div>${x.response ? `<div class="muted small">الرد: ${C.esc(x.response)}</div>` : ''}</div>`),
    ...d.requests.leaves.map((x) => `<div class="item"><div class="top"><b>${LEAVE[x.kind] || x.kind} ${x.from_date}${x.to_date && x.to_date !== x.from_date ? ` → ${x.to_date}` : ''}</b>${P(APPROVAL, x.status)}</div>${x.response ? `<div class="muted small">الرد: ${C.esc(x.response)}</div>` : ''}</div>`),
    ...d.requests.requests.map((x) => `<div class="item"><div class="top"><b>${x.kind === 'release' ? 'فسح' : 'نواقص'} <span dir="ltr">${C.esc(x.sku)}</span></b>${P(RQ, x.status)}</div><div class="small">${C.esc(x.date)}</div></div>`),
    ...d.requests.tickets.map((x) => `<div class="item"><div class="top"><b>🎫 ${C.esc(x.title)}</b>${P(TICKET, x.status)}</div></div>`),
  ];
  const pg = C.render(`
    <div class="topline"><h1>${self ? 'صفحتي' : `صفحة ${C.esc(d.user.name)}`}</h1><div class="tools">
      ${viewer ? `<select id="pf-user" aria-label="الموظف">${me().role === 'employee' ? C.opt('', 'صفحتي', uid) : ''}${ppl.filter((p) => p.id !== me().id).map((p) => C.opt(p.id, p.name, uid)).join('')}</select>` : ''}
      <input type="month" id="pf-month" value="${d.month}" aria-label="الشهر"></div></div>
    <section class="panel ad-hero"><div class="ad-avatar">${C.esc(d.user.name.slice(0, 1))}</div>
      <div><h2>${C.esc(d.user.name)}</h2><div class="muted small">@${C.esc(d.user.username)} · معنا من ${C.esc(d.user.since)}${d.user.day_off ? ` · الإجازة الأسبوعية: ${C.esc(d.user.day_off)}` : ''}</div></div></section>
    <div class="kpis">
      <div class="kpi good"><b>${C.int(s.presentDays)}</b><span>أيام الحضور</span></div>
      <div class="kpi ${s.absentDays ? 'bad' : ''}"><b>${C.int(s.absentDays)}</b><span>أيام الغياب</span></div>
      <div class="kpi ${s.lateMinutes ? 'warn' : ''}"><b>${C.int(s.lateMinutes)}</b><span>دقائق التأخير</span></div>
      <div class="kpi"><b>${C.int((s.exitMinutes || 0) + (s.earlyMinutes || 0))}</b><span>دقائق الخروج والانصراف المبكر</span></div>
      ${d.salary ? `<div class="kpi"><b>${C.money(d.salary.net)}</b><span>صافي الراتب (ر.س)</span></div>` : ''}
    </div>
    <div class="grid2">
      <section class="panel"><header><h2>الدوام هذا الأسبوع</h2><span class="muted small">السماح ${C.int(d.shift.grace)} دقيقة</span></header>
        ${C.table(['اليوم', 'الفترات'], d.shift.week.map((w) => `<tr><td>${w.day}${w.changed ? ` ${C.pill('دوام معدّل', 'info')}` : ''}</td><td>${w.periods.length ? w.periods.map((p) => `<span class="pill" dir="ltr">${p.start}–${p.end}</span>`).join(' ') : '<span class="muted">إجازة</span>'}</td></tr>`))}
      </section>
      <section class="panel"><header><h2>المهام</h2></header>
        ${d.tasks.decisions.length || d.tasks.shortages.length || d.tasks.tickets.length || d.tasks.cases.length ? `<div class="list">
          ${d.tasks.cases.map((x) => `<div class="item"><div class="top"><b>${x.kind === 'missing_out' ? `🕘 لم تسجّل انصراف ${C.esc(x.period_name)}` : `🚪 خروج بدون إذن ${x.minutes} دقيقة`}</b>${C.pill('بانتظار المراجعة', 'warn')}</div><div class="small">${C.fmtDate(x.date)} · إذا نسيت البصمة قدّم طلب تصحيح تحت</div></div>`).join('')}
          ${d.tasks.decisions.map((x) => `<div class="item"><div class="top"><b>📜 ${C.esc(x.title)}</b>${C.pill('بانتظار إقرارك', 'warn')}</div><div class="acts"><a class="link" href="/ack/${encodeURIComponent(x.token)}" target="_blank" rel="noopener">قراءة القرار</a><button class="link" data-ack="${x.id}"><b>أقرّ بالاطلاع</b></button></div></div>`).join('')}
          ${d.tasks.shortages.map((x) => `<div class="item"><div class="top"><b>📦 توفير <span dir="ltr">${C.esc(x.sku)}</span></b>${P(PRIORITY, x.priority)}</div><div class="small">${C.esc(x.name || '')} · ${C.int(x.qty_done)} من ${C.int(x.qty)}${x.due_date ? ` · المتوقع ${C.fmtDate(x.due_date)}` : ''}</div></div>`).join('')}
          ${d.tasks.tickets.map((x) => `<div class="item"><div class="top"><b>🎫 ${C.esc(x.title)}</b>${P(TICKET, x.status)}</div></div>`).join('')}
        </div>` : '<p class="empty">ما عليك مهام مفتوحة 👌</p>'}
      </section>
    </div>
    ${d.salary ? `<section class="panel"><header><h2>الراتب · ${C.esc(d.salary.month)} <span class="muted small">${d.salary.period ? `${C.esc(d.salary.period.from)} → ${C.esc(d.salary.period.to)}` : ''}</span></h2>${d.salary.closed ? C.pill('مقفل', 'good') : C.pill('مفتوح، الأرقام تتحدث', 'warn')}</header>
      <div class="ad-money"><div><span>الراتب الأساسي</span><b>${C.money(d.salary.base)}</b></div>${d.salary.hidden ? '' : `<div><span>الخصومات</span><b class="bad">− ${C.money(d.salary.deductions)}</b></div>`}
        <div><span>أقساط السلف</span><b class="bad">− ${C.money(d.salary.repayments)}</b></div><div class="net"><span>الصافي</span><b>${C.money(d.salary.net)}</b></div><div><span>متبقي السلف</span><b>${C.money(d.salary.loanBalance)}</b></div></div>
      ${d.salary.list.length ? C.table(['التاريخ', 'الخصم', 'المبلغ', 'التفاصيل'], d.salary.list.map((x) => `<tr><td>${x.date}</td><td>${C.esc(C.DED[x.category] || x.category)}</td><td>${C.money(x.amount)}</td><td class="wrap">${C.esc(x.reason)}</td></tr>`)) : ''}
    </section>` : ''}
    <div class="grid2">
      <section class="panel"><header><h2>حالة الطلبات</h2>${pend([...d.requests.corrections, ...d.requests.leaves]) ? C.pill(`${pend([...d.requests.corrections, ...d.requests.leaves])} بانتظار المراجعة`, 'warn') : ''}</header>
        ${reqs.length ? `<div class="list">${reqs.join('')}</div>` : '<p class="empty">لا توجد طلبات</p>'}
      </section>
      ${self && me().role === 'employee' ? `<section class="panel"><header><h2>طلب تصحيح بصمة</h2><span class="muted small">لآخر 31 يوماً · يراجعه المشرف</span></header>
        <form class="form" id="crF">
          <div class="row"><label class="f">اليوم<input type="date" name="date" max="${C.today()}" value="${C.today()}" required></label>
            <label class="f">البصمة<select name="type">${Object.entries(CORR).map(([k, v]) => C.opt(k, v)).join('')}</select></label></div>
          <label class="f">الوقت الصحيح<input type="time" name="time" required></label>
          <label class="f">السبب<input name="reason" required maxlength="400" placeholder="مثال: نسيت أبصم الانصراف"></label>
          <button class="btn" type="submit">إرسال الطلب</button>
        </form></section>` : `<section class="panel"><header><h2>الإجازات هذه السنة</h2></header>
        ${C.table(['التاريخ', 'النوع', 'ملاحظة'], d.leaves.map((x) => `<tr><td>${C.fmtDate(x.date)}</td><td>${LEAVE[x.kind] || x.kind}</td><td class="wrap">${C.esc(x.note || '')}</td></tr>`), { empty: 'لا توجد إجازات مسجلة' })}</section>`}
    </div>
    ${self && me().role === 'employee' ? `<section class="panel"><header><h2>الإجازات هذه السنة</h2><span class="muted small">يضيفها المشرف</span></header>
      ${C.table(['التاريخ', 'النوع', 'ملاحظة'], d.leaves.map((x) => `<tr><td>${C.fmtDate(x.date)}</td><td>${LEAVE[x.kind] || x.kind}</td><td class="wrap">${C.esc(x.note || '')}</td></tr>`), { empty: 'لا توجد إجازات مسجلة' })}</section>` : ''}
    ${d.decisions.length ? `<section class="panel"><header><h2>القرارات</h2></header><div class="list">${d.decisions.map((x) => `<div class="item"><div class="top"><b>${C.esc(x.title)}</b>${x.ack_at ? C.pill(`أقررت ${when(x.ack_at)}`, 'good') : C.pill('بانتظار إقرارك', 'warn')}</div>
      <div class="muted small">${C.esc(x.number)}${x.effective_date ? ` · يُعمل به من ${C.esc(x.effective_date)}` : ''}</div><div class="acts"><a class="link" href="/ack/${encodeURIComponent(x.token)}" target="_blank" rel="noopener">قراءة</a><a class="link" href="/ack/${encodeURIComponent(x.token)}/pdf" target="_blank" rel="noopener">PDF</a>${x.ack_at ? '' : `<button class="link" data-ack="${x.id}"><b>أقرّ بالاطلاع</b></button>`}</div></div>`).join('')}</div></section>` : ''}
    <section class="panel"><header><h2>أيام ${C.esc(d.month)}</h2></header>
      ${C.table(['اليوم', 'الحالة', 'الحضور', 'الانصراف', 'تأخير', 'خروج'], d.attendance.days.slice().reverse().map((r) => `<tr><td>${C.fmtDate(r.date)}</td><td>${C.statusPill(r.status)}</td><td>${C.fmtT(r.firstIn)}</td><td>${C.fmtT(r.lastOut)}</td><td>${C.mn(r.lateMinutes)}</td><td>${C.mn((r.exitMinutes || 0) + (r.earlyMinutes || 0))}</td></tr>`), { empty: 'لا توجد أيام' })}
    </section>`);
  C.$('#pf-month', pg).onchange = (e) => { sessionStorage.setItem('pf-month', e.target.value || ''); C.refresh(); };
  const sel = C.$('#pf-user', pg);
  if (sel) sel.onchange = () => { sessionStorage.setItem('pf-user', sel.value); C.refresh(); };
  C.$$('[data-ack]', pg).forEach((b) => { b.onclick = async () => { if (await C.act(b, () => C.api(`/api/my/decisions/${b.dataset.ack}/ack`, { method: 'POST' }), 'تم تسجيل إقرارك')) C.refresh(); }; });
  const f = C.$('#crF', pg);
  if (f) f.onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button', f), () => C.api('/api/corrections', { method: 'POST', body: C.formData(f) }), 'وصل طلبك للمشرف')) C.refresh(); };
}

// ------------------------------------------------------------------ approvals (supervisors)
async function approvals() {
  const [cr, dr, notes, dg] = await Promise.all([C.api('/api/corrections'), C.api('/api/deduction-requests'), C.api('/api/notes'), C.api('/api/delegates')]);
  const pg = C.render(`
    <div class="topline"><h1>طلبات الاعتماد</h1></div>
    <div class="kpis"><div class="kpi ${cr.corrections.length ? 'warn' : ''}"><b>${C.int(cr.corrections.length)}</b><span>تصحيح بصمة</span></div>
      <div class="kpi ${dr.requests.length ? 'warn' : ''}"><b>${C.int(dr.requests.length)}</b><span>خصم بانتظار الاعتماد</span></div></div>
    <section class="panel"><header><h2>طلبات تصحيح البصمة</h2></header>
      ${cr.corrections.length ? `<div class="list">${cr.corrections.map((c) => `<div class="item"><div class="top"><b>${C.esc(c.name)}</b><span class="small">${C.fmtDate(c.date)} · ${CORR[c.type]} <b dir="ltr">${c.time}</b></span></div>
        <div class="small">${C.esc(c.reason)}</div><div class="muted small">طُلب ${when(c.created_at)}</div>
        <div class="acts">${c.user_id === me().id && me().role !== 'admin' ? '<span class="muted small">طلبك يعتمده المدير</span>' : `<button class="btn sm" data-cok="${c.id}">اعتماد وإضافة البصمة</button><button class="link bad" data-cno="${c.id}">رفض</button>`}</div></div>`).join('')}</div>` : '<p class="empty">ما في طلبات تصحيح</p>'}
    </section>
    <section class="panel"><header><h2>خصومات مسجّلة بانتظار الاعتماد</h2><span class="muted small">ما يدخل الخصم في الراتب إلا بعد اعتمادك، وتقدر تعدّل المبلغ قبل الاعتماد. ما تعتمد خصماً سجّلته أنت أو عليك</span></header>
      ${dr.requests.length ? `<div class="list">${dr.requests.map((r) => `<div class="item"><div class="top"><b>${C.esc(r.name)} · ${C.money(r.amount)} ر.س</b><span class="small">${C.esc(dr.labels[r.category] || r.category)} · ${C.fmtDate(r.date)}</span></div>
        <div class="small">${C.esc(r.reason)}</div><div class="muted small">سجّله ${C.esc(r.created_name || '')} ${when(r.created_at)}</div>
        <div class="acts">${r.created_by === me().id || r.user_id === me().id ? '<span class="muted small">يعتمده مشرف آخر أو المدير</span>' : `<label class="ad-amt small">المبلغ (ر.س)<input type="number" id="damt-${r.id}" value="${r.amount}" min="0.01" step="0.01" inputmode="decimal" aria-label="مبلغ الخصم قبل الاعتماد"></label><button class="btn sm" data-dok="${r.id}">اعتماد الخصم</button><button class="link bad" data-dno="${r.id}">رفض</button>`}</div></div>`).join('')}</div>` : '<p class="empty">ما في خصومات بانتظار الاعتماد</p>'}
    </section>
    <div class="grid2">
      <section class="panel"><header><h2>تسجيل خصم أو ملاحظة</h2></header>${recordForms(dg.people, dr.labels)}</section>
      <section class="panel"><header><h2>صلاحية تسجيل الخصومات والملاحظات</h2><span class="muted small">الموظف المفوّض يسجّل، وأنت تعتمد</span></header>
        <div class="list">${dg.people.filter((p) => p.id !== me().id).map((p) => { const on = dg.delegates.some((x) => x.id === p.id); return `<div class="item"><div class="top"><b>${C.esc(p.name)}</b>${on ? `<span>${C.pill('مفوّض', 'good')} <button class="link bad" data-dg="${p.id}" data-on="0">سحب</button></span>` : `<button class="link" data-dg="${p.id}" data-on="1">منح الصلاحية</button>`}</div></div>`; }).join('')}</div>
      </section>
    </div>
    <section class="panel"><header><h2>الملاحظات على الموظفين</h2></header>
      ${C.table(['الوقت', 'الموظف', 'الملاحظة', 'رفعها'], notes.notes.map((n) => `<tr><td class="nowrap small">${when(n.created_at)}</td><td>${C.esc(n.name)}</td><td class="wrap">${C.esc(n.body)}</td><td>${C.esc(n.created_name || '')}</td></tr>`), { empty: 'لا توجد ملاحظات' })}
    </section>`);
  const decide = (sel, url, status, ok) => C.$$(sel, pg).forEach((b) => { b.onclick = async () => {
    const id = Object.values(b.dataset)[0];
    let response = '';
    if (status === 'rejected') { response = prompt('سبب الرفض'); if (!response) return; }
    const amt = b.dataset.dok ? C.$(`#damt-${id}`, pg) : null; // the amount can be changed before approving
    const body = { status, response, ...(amt ? { amount: amt.value } : {}) };
    if (await C.act(b, () => C.api(`${url}/${id}`, { method: 'PUT', body }), ok)) C.refresh();
  }; });
  decide('[data-cok]', '/api/corrections', 'approved', 'اعتُمد وأُضيفت البصمة');
  decide('[data-cno]', '/api/corrections', 'rejected', 'رُفض الطلب');
  decide('[data-dok]', '/api/deduction-requests', 'approved', 'اعتُمد الخصم');
  decide('[data-dno]', '/api/deduction-requests', 'rejected', 'رُفض الخصم');
  C.$$('[data-dg]', pg).forEach((b) => { b.onclick = async () => { if (await C.act(b, () => C.api('/api/delegates', { method: 'PUT', body: { user_id: +b.dataset.dg, on: b.dataset.on === '1' } }), 'تم')) C.refresh(); }; });
  wireRecord(pg);
}

const recordForms = (people, labels) => `<div class="seg" role="tablist" id="rc-tab"><button type="button" class="on" data-t="ded">خصم</button><button type="button" data-t="note">ملاحظة</button></div>
  <form class="form" id="rcD">
    <div class="row"><label class="f">الموظف<select name="user_id" required>${C.opt('', 'اختر الموظف')}${people.filter((p) => p.id !== me().id).map((p) => C.opt(p.id, p.name)).join('')}</select></label>
      <label class="f">النوع<select name="category">${Object.entries(labels).map(([k, v]) => C.opt(k, v, 'other')).join('')}</select></label></div>
    <div class="row"><label class="f">المبلغ (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required></label><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label></div>
    <label class="f">السبب<input name="reason" required maxlength="300"></label>
    <button class="btn" type="submit">تسجيل (بانتظار الاعتماد)</button></form>
  <form class="form" id="rcN" hidden>
    <label class="f">الموظف<select name="user_id" required>${C.opt('', 'اختر الموظف')}${people.filter((p) => p.id !== me().id).map((p) => C.opt(p.id, p.name)).join('')}</select></label>
    <label class="f">الملاحظة<textarea name="body" rows="3" required maxlength="1000"></textarea></label>
    <button class="btn" type="submit">رفع الملاحظة</button></form>`;

function wireRecord(pg) {
  C.$$('#rc-tab [data-t]', pg).forEach((b) => { b.onclick = () => { C.$$('#rc-tab [data-t]', pg).forEach((x) => x.classList.toggle('on', x === b)); C.$('#rcD', pg).hidden = b.dataset.t !== 'ded'; C.$('#rcN', pg).hidden = b.dataset.t !== 'note'; }; });
  C.$('#rcD', pg).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button', e.target), () => C.api('/api/deduction-requests', { method: 'POST', body: C.formData(e.target) }), 'سُجّل الخصم ووصل المشرف للاعتماد')) C.refresh(); };
  C.$('#rcN', pg).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button', e.target), () => C.api('/api/notes', { method: 'POST', body: C.formData(e.target) }), 'وصلت الملاحظة للمشرف')) C.refresh(); };
}

// ------------------------------------------------------------------ delegated recorder
async function record() {
  const [ppl, dr, notes] = await Promise.all([C.api('/api/staff-names'), C.api('/api/deduction-requests?status=all'), C.api('/api/notes')]);
  const pg = C.render(`
    <div class="topline"><h1>تسجيل خصم أو ملاحظة</h1></div>
    <div class="grid2">
      <section class="panel"><header><h2>جديد</h2><span class="muted small">الخصم ما يدخل الراتب إلا بعد اعتماد المشرف</span></header>${recordForms(ppl.people, dr.labels)}</section>
      <section class="panel"><header><h2>ما سجّلته</h2></header>
        ${dr.requests.length ? `<div class="list">${dr.requests.map((r) => `<div class="item"><div class="top"><b>${C.esc(r.name)} · ${C.money(r.amount)} ر.س</b>${P(APPROVAL, r.status)}</div><div class="small">${C.esc(r.reason)}</div>${r.response ? `<div class="muted small">الرد: ${C.esc(r.response)}</div>` : ''}</div>`).join('')}</div>` : '<p class="empty">ما سجّلت خصومات</p>'}
        ${notes.notes.length ? `<h3 class="small">الملاحظات</h3>${C.table(['الوقت', 'الموظف', 'الملاحظة'], notes.notes.map((n) => `<tr><td class="small nowrap">${when(n.created_at)}</td><td>${C.esc(n.name)}</td><td class="wrap">${C.esc(n.body)}</td></tr>`))}` : ''}
      </section>
    </div>`);
  wireRecord(pg);
}

// ------------------------------------------------------------------ accounts
async function finance() {
  const picked = sessionStorage.getItem('fn-month');
  const d = await C.api(`/api/finance${picked ? `?month=${picked}` : ''}`);
  const sum = (k) => d.payroll.reduce((t, r) => t + (r[k] || 0), 0);
  const DEBT = { loan: ['سلفة', 'warn'], repayment: ['سداد', 'good'] };
  const pg = C.render(`
    <div class="topline"><h1>الحسابات</h1><div class="tools"><input type="month" id="fn-month" value="${d.month}" aria-label="الشهر"></div></div>
    <section class="panel closebar ${d.closed ? 'done' : ''}"><p>${d.closed ? `${C.pill('مقفل', 'good')} الشهر مقفل والأرقام مجمّدة.` : `${C.pill('مفتوح', 'warn')} الأرقام تتحدث مع كل بصمة وخصم.`} <span class="muted small">الفترة من ${C.esc(d.period.from)} إلى ${C.esc(d.period.to)}</span>
      ${d.canLock ? (d.closed ? '<button class="btn sm ghost" id="fn-open" type="button">فتح الشهر للتعديل</button>' : '<button class="btn sm" id="fn-close" type="button">إقفال الشهر</button>') : ''}</p></section>
    <section class="panel"><header><h2>مسيّر الرواتب</h2></header>
      ${C.table(['الموظف', 'الراتب', 'حضور', 'غياب', 'الخصومات', 'أقساط السلف', 'الصافي', 'متبقي السلف', ''], d.payroll.map((r) => `<tr><td><b>${C.esc(r.name)}</b></td><td>${C.money(r.salary)}</td><td>${r.presentDays}/${r.workDays}</td><td>${r.absentDays}</td>
        <td>${C.money(r.deductions)}</td><td>${C.money(r.repayments)}</td><td><b>${C.money(r.net)}</b></td><td>${C.money(r.debtBalance)}</td><td><a class="link" href="/finance/payslip?month=${d.month}&user_id=${r.userId}" target="_blank" rel="noopener">القسيمة</a></td></tr>`),
      { foot: ['الإجمالي', C.money(sum('salary')), '', '', C.money(sum('deductions')), C.money(sum('repayments')), C.money(sum('net')), C.money(sum('debtBalance')), ''] })}
    </section>
    <div class="grid2">
      <section class="panel"><header><h2>تسجيل سلفة أو سداد</h2></header>
        <form class="form" id="fnL">
          <div class="row"><label class="f">الموظف<select name="user_id" required>${C.opt('', 'اختر الموظف')}${d.people.filter((p) => p.id !== me().id).map((p) => C.opt(p.id, p.name)).join('')}</select></label>
            <label class="f">النوع<select name="kind" id="fn-kind">${C.opt('loan', 'سلفة جديدة')}${C.opt('repayment', 'سداد / قسط')}</select></label></div>
          <div class="row"><label class="f">المبلغ (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required></label><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label></div>
          <label class="check" id="fn-sal-l" hidden><input type="checkbox" name="from_salary" checked>يُخصم من الراتب (وإلا فهو سداد نقدي)</label>
          <label class="f">ملاحظة<input name="note" maxlength="300"></label>
          <button class="btn" type="submit">حفظ</button></form></section>
      <section class="panel"><header><h2>أرصدة السلف</h2></header>
        ${C.table(['الموظف', 'المتبقي'], d.balances.map((b) => `<tr><td>${C.esc(b.name)}</td><td><b>${C.money(b.balance)}</b></td></tr>`), { empty: 'لا توجد سلف' })}</section>
    </div>
    <section class="panel"><header><h2>الخصومات المعتمدة</h2></header>
      ${C.table(['التاريخ', 'الموظف', 'النوع', 'المبلغ', 'التفاصيل'], d.deductions.map((x) => `<tr><td>${x.date}</td><td>${C.esc(x.user_name)}</td><td>${C.esc(C.DED[x.category] || x.category)}</td><td><b>${C.money(x.amount)}</b></td><td class="wrap">${C.esc(x.reason)}</td></tr>`), { empty: 'لا توجد خصومات هذا الشهر' })}
    </section>
    <section class="panel"><header><h2>السلف والسداد هذا الشهر</h2></header>
      ${C.table(['التاريخ', 'الموظف', 'النوع', 'المبلغ', 'ملاحظة'], d.debts.map((x) => `<tr><td>${x.date}</td><td>${C.esc(x.user_name)}</td><td>${P(DEBT, x.kind)}</td><td>${C.money(x.amount)}</td><td class="wrap">${C.esc(x.note)}</td></tr>`), { empty: 'لا توجد حركات' })}
    </section>`);
  C.$('#fn-month', pg).onchange = (e) => { sessionStorage.setItem('fn-month', e.target.value || C.today().slice(0, 7)); C.refresh(); };
  const reopen = C.$('#fn-open', pg);
  if (reopen) reopen.onclick = async () => { const reason = askReason('سبب فتح الشهر المقفل'); if (reason && await C.act(reopen, () => C.api(`/api/payroll/close/${d.month}`, { method: 'DELETE', body: { reason } }), 'فُتح الشهر')) C.refresh(); };
  const lock = C.$('#fn-close', pg);
  if (lock) lock.onclick = async () => { if (confirm(`إقفال مسيّر ${d.month}؟ تتجمّد الأرقام وتوصل القسائم للموظفين.`) && await C.act(lock, () => C.api('/api/payroll/close', { method: 'POST', body: { month: d.month } }), 'أُقفل الشهر')) C.refresh(); };
  C.$('#fn-kind', pg).onchange = (e) => { C.$('#fn-sal-l', pg).hidden = e.target.value !== 'repayment'; };
  C.$('#fnL', pg).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', e.target), () => C.api('/api/finance/debts', { method: 'POST', body: C.formData(e.target) }), 'تم الحفظ ووصل الموظف إشعار')) C.refresh(); };
}

// ------------------------------------------------------------------ payment vouchers and expenses
const VST = { pending: ['بانتظار الاعتماد', 'warn'], approved: ['معتمد', 'good'], rejected: ['مرفوض', 'bad'], void: ['ملغي', ''] };

function voucherForm(d, v = null) {
  const val = (k, f = '') => C.esc(v ? v[k] ?? f : f);
  return `<form class="form" id="${v ? 'vcE' : 'vcF'}">
    <div class="row"><label class="f">التاريخ<input type="date" name="date" value="${v ? v.date : C.today()}" required></label>
      <label class="f">البند<select name="category" required>${C.opt('', 'اختر البند', v?.category || '')}${Object.entries(d.categories).map(([k, l]) => C.opt(k, l, v?.category || '')).join('')}</select></label></div>
    <label class="f" data-payee ${v?.category === 'merchant' ? 'hidden' : ''}>يُصرف للسيد / السادة<input name="payee" maxlength="120" ${v?.category === 'merchant' ? '' : 'required'} value="${val('payee')}" placeholder="اسم المستفيد أو الجهة"></label>
    <label class="f" data-mer ${v?.category === 'merchant' ? '' : 'hidden'}>التاجر أو المورد<select name="merchant_id">${C.opt('', d.merchants.length ? 'اختر التاجر' : 'أضف التاجر أول من تبويب «التجار»', v?.merchant_id || '')}${d.merchants.map((m) => C.opt(m.id, m.name, v?.merchant_id || '')).join('')}</select></label>
    <div class="row"><label class="f">المبلغ شامل الضريبة (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required value="${val('amount')}"></label>
      <label class="f">منه ضريبة القيمة المضافة<input type="number" name="vat" min="0" step="0.01" value="${v ? v.vat || '' : ''}" placeholder="0"></label></div>
    <label class="check"><input type="checkbox" data-vat15>المبلغ يشمل ضريبة 15% (احسبها لي)</label>
    <div class="row"><label class="f">طريقة الدفع<select name="method">${Object.entries(d.methods).map(([k, l]) => C.opt(k, l, v?.method || 'cash')).join('')}</select></label>
      <label class="f">رقم الشيك أو مرجع التحويل<input name="method_ref" maxlength="60" value="${val('method_ref')}"></label></div>
    <label class="f">الرقم الضريبي للمورد (اختياري)<input name="payee_vat" inputmode="numeric" maxlength="15" value="${val('payee_vat')}" placeholder="15 رقماً"></label>
    <label class="f">وذلك مقابل<textarea name="description" rows="2" maxlength="600">${val('description')}</textarea></label>
    <label class="f">${v?.attachment ? 'تغيير صورة الفاتورة' : 'صورة الفاتورة أو الإيصال (اختياري)'}<input type="file" accept="image/*" data-file></label>
    ${v ? '<label class="f">سبب التعديل<input name="reason" maxlength="300" required></label>' : ''}
    <button class="btn" type="submit">${v ? 'حفظ التعديل' : d.canDecide ? 'حفظ السند (معتمد)' : 'حفظ وإرسال للاعتماد'}</button></form>`;
}

function wireVoucherForm(form, onSave) {
  const amount = C.$('[name=amount]', form);
  const vat = C.$('[name=vat]', form);
  const auto = C.$('[data-vat15]', form);
  const calc = () => { if (auto.checked && amount.value) vat.value = (Math.round((Number(amount.value) * 15 / 115) * 100) / 100).toFixed(2); };
  auto.onchange = calc; amount.oninput = calc;
  // a merchant payment picks the merchant from the list, so it lands on their account
  const cat = C.$('[name=category]', form);
  const payee = C.$('[name=payee]', form);
  const pick = () => { const m = cat.value === 'merchant'; C.$('[data-mer]', form).hidden = !m; C.$('[data-payee]', form).hidden = m; payee.required = !m; C.$('[name=merchant_id]', form).required = m; };
  cat.addEventListener('change', pick); pick();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = C.formData(form);
    const file = C.$('[data-file]', form).files[0];
    const r = await C.act(C.$('button[type=submit]', form), async () => { if (file) body.attachment = await shrink(file, 1600); return onSave(body); }, 'تم حفظ السند');
    if (r) C.refresh();
  };
}

const CST = { pending: ['بانتظار اعتماد السند', 'warn'], open: ['مفتوحة', 'info'], overdue: ['معلّقة', 'bad'], settled: ['مسوّاة', 'good'], void: ['ملغية', ''] };
const LST = { pending: ['بانتظار الاعتماد', 'warn'], approved: ['معتمد', 'good'], rejected: ['مرفوض', 'bad'] };
const BAR_COLORS = { approved: '#2e7a4d', waiting: '#e0a23a', box: '#5b7fe0', 'box-expected': 'repeating-linear-gradient(45deg, #5b7fe0 0 6px, #a9bcf0 6px 12px)', short: '#b02a22' };

/** Same parts as the printed statement: approved, waiting, cash in the box, shortage. */
function custodyBars(c) {
  const box = c.count ? c.count.counted : Math.max(0, c.expected);
  const parts = [
    ['approved', 'معتمد (نزل من الذمة)', c.spent + c.returned],
    ['waiting', 'بانتظار الاعتماد', c.waiting],
    [c.count ? 'box' : 'box-expected', c.count ? `بالصندوق (جرد ${C.fmtDate(c.count.date)})` : 'المفروض بالصندوق (ما انجرد)', box],
    ['short', 'عجز', c.count ? c.count.shortage : 0],
  ].filter(([, , v]) => v > 0);
  const total = parts.reduce((t, [, , v]) => t + v, 0) || 1;
  return `<div class="cu-bar" role="img" aria-label="${parts.map(([, l, v]) => `${l} ${C.money(v)}`).join('، ')}">${parts.map(([k, , v]) => `<i style="width:${(v / total) * 100}%;background:${BAR_COLORS[k]}"></i>`).join('')}</div>
    <div class="cu-legend">${parts.map(([k, l, v]) => `<span><i style="background:${BAR_COLORS[k]}"></i>${C.esc(l)} <b>${C.money(v)}</b></span>`).join('')}</div>`;
}

function custodyCard(c, cu, { mine = false } = {}) {
  const k = c.count;
  const verdict = !k ? `<span class="muted small">ما انجرد الصندوق. المفروض فيه الحين <b>${C.money(c.expected)}</b> ر.س</span>`
    : k.shortage ? `<span class="pill bad">عجز ${C.money(k.shortage)} ر.س</span> <span class="muted small">جرد ${C.fmtDate(k.date)}: المفروض ${C.money(k.expected)} والموجود ${C.money(k.counted)}</span>`
      : k.surplus ? `<span class="pill warn">زيادة ${C.money(k.surplus)} ر.س</span> <span class="muted small">جرد ${C.fmtDate(k.date)}</span>`
        : `<span class="pill good">مطابق</span> <span class="muted small">جرد ${C.fmtDate(k.date)}: ${C.money(k.counted)} ر.س</span>`;
  return `<div class="item"><div class="top"><b>${C.esc(c.number)} · ${mine ? 'عهدتك' : C.esc(c.holder)}</b>${P(CST, c.status)}</div>
    <div class="cu-nums"><span>العهدة <b>${C.money(c.amount)}</b></span><span>معتمد <b>${C.money(c.spent + c.returned)}</b></span><span>بانتظار الاعتماد <b>${C.money(c.waiting)}</b></span><span>${mine ? 'ذمتك' : 'ذمة المستلم'} <b>${C.money(c.remaining)}</b></span></div>
    ${['open', 'overdue', 'settled'].includes(c.status) ? custodyBars(c) : ''}
    ${['open', 'overdue'].includes(c.status) ? `<div>${verdict}</div>` : ''}
    <div class="small wrap">${C.esc(c.purpose)}</div>
    <div class="muted small">${C.fmtDate(c.date)} · تُسوّى قبل ${C.fmtDate(c.due_date)} · سند ${C.esc(c.voucher_number)}</div>
    ${c.lines.length ? `<div class="ad-lines">${c.lines.map((l) => `<div class="small ${l.voided || l.status === 'rejected' ? 'muted' : ''}">${l.voided ? '<s>' : ''}${C.fmtDate(l.date)} · ${l.kind === 'expense' ? C.esc(l.category_name) : 'مبلغ مرجع'}${l.vendor ? ` · ${C.esc(l.vendor)}` : ''} · <b>${C.money(l.amount)}</b>${l.voided ? '</s> ملغية' : ` ${P(LST, l.status)}`}${l.status === 'rejected' && l.response ? ` <span class="muted">${C.esc(l.response)}</span>` : ''}
      ${l.attachment ? `<a class="link" href="/custody-file/${l.id}" target="_blank" rel="noopener">الفاتورة</a>` : ''}
      ${!l.voided && l.status === 'pending' && cu.canDecide ? `<button class="btn sm" data-lok="${l.id}">اعتماد</button><button class="link" data-lno="${l.id}">رفض</button>` : ''}
      ${!l.voided && (cu.canDecide || (l.created_by === me().id && l.status === 'pending')) ? ` <button class="link" data-lvoid="${l.id}">إلغاء</button>` : ''}</div>`).join('')}</div>` : ''}
    <div class="acts"><a class="link" href="/custody/${c.id}" target="_blank" rel="noopener">طباعة الكشف</a><button class="link" data-notes="custody:${c.id}" data-label="${C.esc(c.number)}">ملاحظات</button>
      ${['open', 'overdue'].includes(c.status) ? `<button class="btn sm" data-line="${c.id}">تسجيل فاتورة أو إرجاع</button><button class="btn sm ghost" data-count="${c.id}">جرد الصندوق</button>` : ''}
      ${['pending', 'open', 'overdue'].includes(c.status) && !c.lines.some((l) => !l.voided && l.status !== 'rejected') ? `<button class="link" data-cvoid="${c.id}">إلغاء العهدة</button>` : ''}</div>
  </div>`;
}

async function custodyTab(pg, d) {
  const st = sessionStorage.getItem('cu-status') || 'active';
  const cu = await C.api(`/api/custody?status=${st}`);
  const box = C.$('#tr-custody', pg);
  const all = [...cu.custody, ...cu.mine.filter((m) => !cu.custody.some((c) => c.id === m.id))];
  box.innerHTML = `
    ${cu.mine.length ? `<section class="panel"><header><h2>عهدتي</h2><span class="muted small">المصروف يُعتمد من المدير، وبعد اعتماده ينزل من ذمتك. المفروض بالصندوق = العهدة ناقص كل اللي سلّمته وما انرفض.</span></header>
      <div class="list">${cu.mine.map((c) => custodyCard(c, cu, { mine: true })).join('')}</div></section>` : ''}
    <div class="kpis">
      <div class="kpi"><b>${C.money(cu.outstanding)}</b><span>ذمم العهد عند الموظفين</span></div>
      <div class="kpi"><b>${C.int(cu.counts.open)}</b><span>عهد مفتوحة</span></div>
      <div class="kpi ${cu.counts.lines ? 'warn' : ''}"><b>${C.int(cu.counts.lines)}</b><span>${cu.canDecide ? 'مصروفات تنتظر اعتمادك' : 'مصروفات تنتظر الاعتماد'}</span></div>
      <div class="kpi ${cu.counts.shortage ? 'bad' : ''}"><b>${C.int(cu.counts.shortage)}</b><span>عهد فيها عجز بآخر جرد</span></div>
      <div class="kpi ${cu.counts.overdue ? 'bad' : ''}"><b>${C.int(cu.counts.overdue)}</b><span>معلّقة تجاوزت موعدها</span></div></div>
    <div class="grid2">
      <section class="panel"><header><h2>صرف عهدة نقدية</h2></header>
        <form class="form" id="cuF">
          <div class="row"><label class="f">الموظف المستلم<select name="user_id" required>${C.opt('', 'اختر الموظف')}${cu.people.filter((p) => p.id !== me().id || me().role === 'admin').map((p) => C.opt(p.id, p.name)).join('')}</select></label>
            <label class="f">المبلغ (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required></label></div>
          <label class="f">الغرض<input name="purpose" maxlength="300" required placeholder="مثال: صندوق مصروفات المحل اليومية"></label>
          <div class="row"><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label>
            <label class="f">تُسوّى قبل<input type="date" name="due_date" value="${C.addDays(C.today(), cu.defaultDays)}"></label></div>
          <div class="row"><label class="f">طريقة الصرف<select name="method">${Object.entries(cu.methods).map(([k, l]) => C.opt(k, l, 'cash')).join('')}</select></label>
            <label class="f">المرجع<input name="method_ref" maxlength="60"></label></div>
          <p class="muted small">تنصرف بسند صرف يمشي على الاعتماد، وكل فاتورة منها تنتظر اعتماد المدير قبل ما تنزل من ذمة المستلم. بعد ${cu.defaultDays} أيام بدون تسوية تصير معلّقة.</p>
          <button class="btn" type="submit">${d.canDecide ? 'صرف العهدة' : 'صرف وإرسال للاعتماد'}</button></form></section>
      <section class="panel"><header><h2>العهد</h2><div class="acts">
          <div class="seg" role="tablist">${[['active', 'الحالية'], ['closed', 'المقفلة'], ['all', 'الكل']].map(([k, l]) => `<button type="button" data-cst="${k}" class="${k === st ? 'on' : ''}">${l}</button>`).join('')}</div>
          <a class="btn sm ghost" href="/api/export/custody">تصدير Excel</a></div></header>
        ${cu.custody.length ? `<div class="list">${cu.custody.map((c) => custodyCard(c, cu)).join('')}</div>` : '<p class="empty">ما فيه عهد هنا</p>'}
      </section>
    </div>`;
  const byId = (id) => all.find((c) => c.id === Number(id));
  C.$$('[data-cst]', box).forEach((b) => { b.onclick = () => { sessionStorage.setItem('cu-status', b.dataset.cst); C.refresh(); }; });
  C.$('#cuF', box).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', e.target), () => C.api('/api/custody', { method: 'POST', body: C.formData(e.target) }), 'انصرفت العهدة')) C.refresh(); };
  C.$$('[data-cvoid]', box).forEach((b) => { b.onclick = async () => { const why = askReason('سبب إلغاء العهدة (يُلغى سندها ويبقى رقمه)'); if (why && await C.act(b, () => C.api(`/api/custody/${b.dataset.cvoid}/void`, { method: 'POST', body: { reason: why } }), 'أُلغيت العهدة')) C.refresh(); }; });
  C.$$('[data-lvoid]', box).forEach((b) => { b.onclick = async () => { const why = askReason('سبب إلغاء الحركة'); if (why && await C.act(b, () => C.api(`/api/custody-lines/${b.dataset.lvoid}/void`, { method: 'POST', body: { reason: why } }), 'أُلغيت الحركة')) C.refresh(); }; });
  C.$$('[data-lok]', box).forEach((b) => { b.onclick = async () => { if (await C.act(b, () => C.api(`/api/custody-lines/${b.dataset.lok}/decide`, { method: 'POST', body: { status: 'approved' } }), 'اعتُمدت ونزلت من الذمة')) C.refresh(); }; });
  C.$$('[data-lno]', box).forEach((b) => { b.onclick = async () => { const why = askReason('سبب الرفض (يبقى المبلغ على المستلم)'); if (why && await C.act(b, () => C.api(`/api/custody-lines/${b.dataset.lno}/decide`, { method: 'POST', body: { status: 'rejected', response: why } }), 'رُفضت')) C.refresh(); }; });
  C.$$('[data-count]', box).forEach((b) => { b.onclick = () => {
    const c = byId(b.dataset.count);
    C.modal(`جرد صندوق ${c.number}`, `<form class="form" id="ccF">
        <p class="small">المفروض بالصندوق الحين: <b>${C.money(c.expected)} ر.س</b> (العهدة ${C.money(c.amount)} ناقص اللي انسلّم: معتمد ${C.money(c.spent + c.returned)} وبانتظار الاعتماد ${C.money(c.waiting)}).</p>
        <div class="row"><label class="f">المبلغ الموجود فعلاً (ر.س)<input type="number" name="counted" min="0" step="0.01" required></label>
          <label class="f">تاريخ الجرد<input type="date" name="date" value="${C.today()}" required></label></div>
        <label class="f">ملاحظة<input name="note" maxlength="300"></label>
        <button class="btn" type="submit">حفظ الجرد</button></form>`, (dl) => {
      C.$('#ccF', dl).onsubmit = async (e) => {
        e.preventDefault();
        const r = await C.act(C.$('button[type=submit]', e.target), () => C.api(`/api/custody/${c.id}/count`, { method: 'POST', body: C.formData(e.target) }));
        if (r) { const k = r.custody.count; C.toast(k.shortage ? `عجز ${C.money(k.shortage)} ر.س` : k.surplus ? `زيادة ${C.money(k.surplus)} ر.س` : 'الصندوق مطابق'); dl.close(); C.refresh(); }
      };
    });
  }; });
  C.$$('[data-line]', box).forEach((b) => { b.onclick = () => {
    const c = byId(b.dataset.line);
    C.modal(`${c.number} · المفروض بالصندوق ${C.money(c.expected)} ر.س`, `<form class="form" id="clF">
        <div class="seg" role="radiogroup"><button type="button" class="on" data-k="expense">فاتورة مصروف</button><button type="button" data-k="return">إرجاع مبلغ نقداً</button></div>
        <input type="hidden" name="kind" value="expense">
        <div class="row"><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label>
          <label class="f">المبلغ (ر.س)<input type="number" name="amount" min="0.01" max="${c.expected}" step="0.01" required></label></div>
        <div data-exp><div class="row"><label class="f">البند<select name="category">${C.opt('', 'اختر البند')}${Object.entries(cu.categories).map(([k, l]) => C.opt(k, l)).join('')}</select></label>
          <label class="f">منه الضريبة<input type="number" name="vat" min="0" step="0.01" placeholder="0"></label></div>
          <label class="f">الجهة (المحل أو المورد)<input name="vendor" maxlength="120"></label>
          <label class="f">صورة الفاتورة<input type="file" accept="image/*" data-file></label></div>
        <label class="f">البيان<input name="description" maxlength="400"></label>
        ${cu.canDecide ? '' : '<p class="muted small">تنتظر اعتماد المدير، وبعدها تنزل من الذمة.</p>'}
        <button class="btn" type="submit">حفظ</button></form>`, (dl) => {
      const form = C.$('#clF', dl);
      C.$$('[data-k]', form).forEach((t) => { t.onclick = () => {
        C.$$('[data-k]', form).forEach((x) => x.classList.toggle('on', x === t));
        form.kind.value = t.dataset.k; C.$('[data-exp]', form).hidden = t.dataset.k !== 'expense';
      }; });
      form.onsubmit = async (e) => {
        e.preventDefault();
        const body = C.formData(form);
        const file = C.$('[data-file]', form).files[0];
        const r = await C.act(C.$('button[type=submit]', form), async () => { if (file && body.kind === 'expense') body.attachment = await shrink(file, 1600); return C.api(`/api/custody/${c.id}/lines`, { method: 'POST', body }); }, cu.canDecide ? 'تم التسجيل' : 'وصلت للمدير للاعتماد');
        if (r) { dl.close(); C.refresh(); }
      };
    });
  }; });
}

// ------------------------------------------------------------------ merchant accounts
const ENT = { opening: 'رصيد افتتاحي', invoice: 'فاتورة مشتريات', credit: 'إشعار دائن', payment: 'سند صرف' };

async function merchantsTab(pg, d) {
  const all = sessionStorage.getItem('mr-all') === '1';
  const mr = await C.api(`/api/merchants${all ? '?all=1' : ''}`);
  const box = C.$('#tr-merchants', pg);
  const owed = (m) => (m.balance < 0 ? `<span class="pill info">دفعة مقدمة ${C.money(-m.balance)}</span>` : `<b>${C.money(m.balance)}</b>`);
  box.innerHTML = `
    <div class="kpis">
      <div class="kpi"><b>${C.money(mr.totals.owed)}</b><span>المستحق للتجار</span></div>
      <div class="kpi ${mr.totals.overdue ? 'bad' : ''}"><b>${C.money(mr.totals.overdue)}</b><span>منه متأخر عن الاستحقاق</span></div>
      <div class="kpi"><b>${C.money(mr.totals.advance)}</b><span>دفعات مقدمة عند التجار</span></div>
      <div class="kpi"><b>${C.int(mr.merchants.length)}</b><span>${all ? 'كل التجار' : 'تجار نشطين'}</span></div></div>
    <div class="grid2">
      <section class="panel"><header><h2>تاجر جديد</h2></header>
        <form class="form" id="mrF">
          <label class="f">اسم التاجر أو المورد<input name="name" maxlength="120" required></label>
          <div class="row"><label class="f">الرقم الضريبي (اختياري)<input name="vat_number" inputmode="numeric" maxlength="15" placeholder="15 رقماً"></label>
            <label class="f">الجوال<input name="phone" inputmode="tel" maxlength="30"></label></div>
          <div class="row"><label class="f">مدة السداد (يوم)<input type="number" name="terms_days" min="0" max="365" value="30"></label>
            <label class="f">الرصيد الافتتاحي (ر.س)<input type="number" name="opening_balance" step="0.01" placeholder="0"></label></div>
          <label class="f">تاريخ الرصيد الافتتاحي<input type="date" name="opening_date" value="${C.today()}"></label>
          <p class="muted small">الرصيد الافتتاحي هو المستحق للتاجر يوم فتح الحساب، واكتبه بالسالب إذا كانت عنده دفعة مقدمة لنا. ما يتغير بعد فتح الحساب.</p>
          <label class="f">ملاحظة<input name="note" maxlength="400"></label>
          <button class="btn" type="submit">إضافة التاجر</button></form></section>
      <section class="panel"><header><h2>حسابات التجار</h2><div class="acts">
          <div class="seg" role="tablist">${[['0', 'النشطين'], ['1', 'الكل']].map(([k, l]) => `<button type="button" data-mall="${k}" class="${(all ? '1' : '0') === k ? 'on' : ''}">${l}</button>`).join('')}</div>
          <a class="btn sm ghost" href="/api/export/merchants">تصدير Excel</a></div></header>
        ${mr.merchants.length ? `<div class="list">${mr.merchants.map((m) => `<div class="item"><div class="top"><b>${C.esc(m.name)}</b>${m.active ? '' : '<span class="pill">موقوف</span>'}</div>
          <div class="cu-nums"><span>المستحق ${owed(m)}</span>${m.overdue ? `<span class="pill bad">متأخر ${C.money(m.overdue)} من ${C.fmtDate(m.oldestDue)}</span>` : ''}<span class="muted">يسدد خلال ${C.int(m.terms_days)} يوم</span></div>
          ${m.vat_number || m.phone ? `<div class="muted small">${[m.vat_number && `الرقم الضريبي ${C.esc(m.vat_number)}`, m.phone && C.esc(m.phone)].filter(Boolean).join(' · ')}</div>` : ''}
          <div class="acts">${m.active ? `<button class="btn sm" data-inv="${m.id}">فاتورة مشتريات</button><button class="btn sm ghost" data-cred="${m.id}">إشعار دائن</button>` : ''}
            <button class="link" data-mov="${m.id}">الحركات</button><a class="link" href="/merchant/${m.id}" target="_blank" rel="noopener">كشف الحساب</a>
            <button class="link" data-notes="merchant:${m.id}" data-label="${C.esc(m.name)}">ملاحظات</button><button class="link" data-medit="${m.id}">تعديل</button></div></div>`).join('')}</div>` : '<p class="empty">ما فيه تجار مضافين</p>'}
        <p class="muted small">الفواتير والإشعارات الدائنة تنسجل هنا، والسداد يكون بسند صرف بند «دفعة لتاجر أو مورد»، وما ينزل من الحساب إلا بعد اعتماده. السداد يغطي أقدم فاتورة أول.</p>
      </section>
    </div>`;
  const byId = (id) => mr.merchants.find((m) => m.id === Number(id));
  C.$$('[data-mall]', box).forEach((b) => { b.onclick = () => { sessionStorage.setItem('mr-all', b.dataset.mall); C.refresh(); }; });
  C.$('#mrF', box).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', e.target), () => C.api('/api/merchants', { method: 'POST', body: C.formData(e.target) }), 'انضاف التاجر')) C.refresh(); };
  const entry = (kind) => (b) => { b.onclick = () => {
    const m = byId(b.dataset[kind === 'invoice' ? 'inv' : 'cred']);
    C.modal(`${kind === 'invoice' ? 'فاتورة مشتريات' : 'إشعار دائن'} · ${m.name}`, `<form class="form" id="meF">
        <div class="row"><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label>
          <label class="f">${kind === 'invoice' ? 'رقم فاتورة التاجر' : 'رقم الإشعار (اختياري)'}<input name="ref_no" maxlength="60" ${kind === 'invoice' ? 'required' : ''}></label></div>
        <div class="row"><label class="f">المبلغ شامل الضريبة (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required></label>
          <label class="f">منه الضريبة<input type="number" name="vat" min="0" step="0.01" placeholder="0"></label></div>
        ${kind === 'invoice' ? `<label class="f">تاريخ الاستحقاق<input type="date" name="due_date" value="${C.addDays(C.today(), m.terms_days)}"></label>` : ''}
        <label class="f">البيان<input name="description" maxlength="400" placeholder="${kind === 'invoice' ? 'مثال: 40 قطعة فساتين سهرة' : 'مثال: مرتجع 5 قطع أو خصم'}"></label>
        <label class="f">صورة ${kind === 'invoice' ? 'الفاتورة' : 'الإشعار'} (اختياري)<input type="file" accept="image/*" data-file></label>
        <button class="btn" type="submit">حفظ</button></form>`, (dl) => {
      const form = C.$('#meF', dl);
      form.onsubmit = async (e) => {
        e.preventDefault();
        const body = { ...C.formData(form), kind };
        const file = C.$('[data-file]', form).files[0];
        const r = await C.act(C.$('button[type=submit]', form), async () => { if (file) body.attachment = await shrink(file, 1600); return C.api(`/api/merchants/${m.id}/entries`, { method: 'POST', body }); }, 'تم التسجيل');
        if (r) { dl.close(); C.refresh(); }
      };
    });
  }; };
  C.$$('[data-inv]', box).forEach(entry('invoice'));
  C.$$('[data-cred]', box).forEach(entry('credit'));
  C.$$('[data-medit]', box).forEach((b) => { b.onclick = () => {
    const m = byId(b.dataset.medit);
    C.modal(`تعديل ${m.name}`, `<form class="form" id="mrE">
        <label class="f">الاسم<input name="name" maxlength="120" required value="${C.esc(m.name)}"></label>
        <div class="row"><label class="f">الرقم الضريبي<input name="vat_number" inputmode="numeric" maxlength="15" value="${C.esc(m.vat_number)}"></label>
          <label class="f">الجوال<input name="phone" maxlength="30" value="${C.esc(m.phone)}"></label></div>
        <label class="f">مدة السداد (يوم)<input type="number" name="terms_days" min="0" max="365" value="${m.terms_days}"></label>
        <label class="f">ملاحظة<input name="note" maxlength="400" value="${C.esc(m.note)}"></label>
        <label class="check"><input type="checkbox" name="active" ${m.active ? 'checked' : ''}>الحساب نشط</label>
        <label class="f">سبب التعديل<input name="reason" maxlength="300"></label>
        <button class="btn" type="submit">حفظ</button></form>`, (dl) => {
      C.$('#mrE', dl).onsubmit = async (e) => {
        e.preventDefault();
        const body = C.formData(e.target);
        body.active = e.target.active.checked;
        if (await C.act(C.$('button[type=submit]', e.target), () => C.api(`/api/merchants/${m.id}`, { method: 'PUT', body }), 'تم الحفظ')) { dl.close(); C.refresh(); }
      };
    });
  }; });
  C.$$('[data-mov]', box).forEach((b) => { b.onclick = async () => {
    const m = byId(b.dataset.mov);
    const s = await C.api(`/api/merchants/${m.id}`);
    C.modal(`حركات ${m.name}`, `<p class="small">من ${C.fmtDate(s.from)} إلى ${C.fmtDate(s.to)} · رصيد أول الفترة <b>${C.money(s.opening)}</b> · الرصيد الحين <b>${C.money(s.closing)}</b></p>
      ${C.table(['التاريخ', 'النوع', 'المرجع', 'مدين', 'دائن', 'الرصيد', ''], s.rows.map((r) => `<tr><td>${C.fmtDate(r.date)}</td><td>${C.esc(ENT[r.kind])}</td><td>${C.esc(r.ref)}${r.attachment ? ` <a class="link" href="/merchant-file/${r.id}" target="_blank" rel="noopener">الصورة</a>` : ''}</td>
        <td>${r.debit ? C.money(r.debit) : ''}</td><td>${r.credit ? C.money(r.credit) : ''}</td><td><b>${C.money(r.balance)}</b></td>
        <td>${['invoice', 'credit'].includes(r.kind) && (s.canVoidAll || r.created_by === me().id) ? `<button class="link" data-evoid="${r.id}">إلغاء</button>` : ''}</td></tr>`), { empty: 'ما فيه حركات في الفترة' })}
      ${s.voided.length ? `<p class="muted small">${C.int(s.voided.length)} حركة ملغية في الفترة تطلع في كشف الحساب مع سببها.</p>` : ''}`, (dl) => {
      C.$$('[data-evoid]', dl).forEach((x) => { x.onclick = async () => { const why = askReason('سبب إلغاء الحركة (تبقى محفوظة في الكشف)'); if (why && await C.act(x, () => C.api(`/api/merchant-entries/${x.dataset.evoid}/void`, { method: 'POST', body: { reason: why } }), 'أُلغيت الحركة')) { dl.close(); C.refresh(); } }; });
    });
  }; });
}

// ------------------------------------------------------------------ cash book and the accountant's notes
const EST = { pending: ['بانتظار الاعتماد', 'warn'], approved: ['معتمد', 'good'], rejected: ['مرفوض', 'bad'], void: ['ملغي', ''] };
const noteLine = (n, canVoid) => `<div class="small ${n.voided ? 'muted' : ''}">${C.fmtDate(n.date)} · ${C.esc(n.created_name)}${n.ref_label ? ` · <b>${C.esc(n.type_name)} ${C.esc(n.ref_label)}</b>` : n.ref_type === 'general' ? ' · عامة' : ''}
  <div class="wrap">${n.voided ? `<s>${C.esc(n.body)}</s> ملغية: ${C.esc(n.void_reason)}` : C.esc(n.body)}</div>
  ${!n.voided && canVoid(n) ? `<button class="link" data-nvoid="${n.id}">إلغاء</button>` : ''}</div>`;

const wireNoteVoid = (root, after) => C.$$('[data-nvoid]', root).forEach((b) => { b.onclick = async () => { const why = askReason('سبب إلغاء الملاحظة (تبقى مشطوبة)'); if (why && await C.act(b, () => C.api(`/api/treasury-notes/${b.dataset.nvoid}/void`, { method: 'POST', body: { reason: why } }), 'أُلغيت الملاحظة')) after(); }; });

/** Notes on one voucher, custody or merchant, with a box to add one. */
function wireNotes(pg) {
  C.$$('[data-notes]', pg).forEach((b) => { b.onclick = async () => {
    const [type, ref] = b.dataset.notes.split(':');
    const d = await C.api(`/api/treasury-notes?type=${type}&ref=${ref}`);
    const canVoid = (n) => d.canVoidAll || n.created_by === me().id;
    C.modal(`ملاحظات ${b.dataset.label}`, `<div class="ad-lines">${d.notes.map((n) => noteLine({ ...n, ref_label: '' }, canVoid)).join('') || '<p class="muted small">ما فيه ملاحظات</p>'}</div>
      <form class="form" id="ntF"><label class="f">ملاحظة جديدة<textarea name="body" rows="3" maxlength="2000" required></textarea></label>
        <label class="f">التاريخ<input type="date" name="date" value="${C.today()}"></label>
        <p class="muted small">الملاحظة تنحفظ بتاريخها واسم كاتبها، وتطلع في الكشف المطبوع. ما تتعدّل، وتنلغي بسبب.</p>
        <button class="btn" type="submit">حفظ الملاحظة</button></form>`, (dl) => {
      wireNoteVoid(dl, () => { dl.close(); b.click(); });
      C.$('#ntF', dl).onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', e.target), () => C.api('/api/treasury-notes', { method: 'POST', body: { ...C.formData(e.target), ref_type: type, ref_id: ref } }), 'انحفظت الملاحظة')) { dl.close(); b.click(); } };
    });
  }; });
}

async function ledgerTab(pg) {
  const acc = sessionStorage.getItem('lg-acc') || 'cash';
  const from = sessionStorage.getItem('lg-from') || `${C.today().slice(0, 7)}-01`;
  const to = sessionStorage.getItem('lg-to') || C.today();
  const l = await C.api(`/api/ledger?account=${acc}&from=${from}&to=${to}`);
  const box = C.$('#tr-ledger', pg);
  const q = `account=${l.account}&from=${l.from}&to=${l.to}`;
  box.innerHTML = `
    <div class="kpis">
      <div class="kpi"><b>${C.money(l.balances.cash)}</b><span>رصيد الصندوق في الدفتر</span></div>
      <div class="kpi"><b>${C.money(l.balances.bank)}</b><span>رصيد البنك في الدفتر</span></div>
      <div class="kpi ${l.pending ? 'warn' : ''}"><b>${C.int(l.pending)}</b><span>${l.canDecide ? 'حركات تنتظر اعتمادك' : 'حركات تنتظر الاعتماد'}</span></div></div>
    <div class="grid2">
      <section class="panel"><header><h2>حركة جديدة</h2></header>
        <form class="form" id="lgF">
          <div class="seg" role="radiogroup"><button type="button" class="on" data-lk="in">إيداع</button><button type="button" data-lk="transfer">تحويل بين الصندوق والبنك</button></div>
          <input type="hidden" name="kind" value="in">
          <div class="row"><label class="f"><span data-acc-l>في</span><select name="account">${Object.entries(l.accounts).map(([k, n]) => C.opt(k, n, acc)).join('')}</select></label>
            <label class="f">المبلغ (ر.س)<input type="number" name="amount" min="0.01" step="0.01" required></label></div>
          <label class="f" data-src>المصدر<input name="source" maxlength="120" placeholder="مبيعات اليوم، تغذية من المالك، رصيد افتتاحي"></label>
          <div class="row"><label class="f">التاريخ<input type="date" name="date" value="${C.today()}" required></label>
            <label class="f">البيان<input name="description" maxlength="400"></label></div>
          <p class="muted small">الصرف يكون بسند صرف: النقدي ينزل من الصندوق، والتحويل والشيك والبطاقة من البنك. والمبلغ اللي يرجع من عهدة يدخل الصندوق بعد اعتماده.</p>
          <button class="btn" type="submit">${l.canDecide ? 'حفظ (معتمد)' : 'حفظ وإرسال للاعتماد'}</button></form>
        ${l.entries.length ? `<h3>الحركات اليدوية</h3><div class="list">${l.entries.map((e) => `<div class="item"><div class="top"><b>د-${e.id} · ${C.esc(e.kind_name)} ${e.kind === 'in' ? `في ${C.esc(e.account_name)}` : `من ${C.esc(e.account_name)} إلى ${C.esc(e.to_name)}`}</b>${P(EST, e.status)}</div>
          <div class="small"><b>${C.money(e.amount)} ر.س</b> · ${C.fmtDate(e.date)}${e.source ? ` · ${C.esc(e.source)}` : ''}${e.description ? ` · ${C.esc(e.description)}` : ''}</div>
          <div class="muted small">أعدّها ${C.esc(e.created_name)}${e.response ? ` · ${C.esc(e.response)}` : ''}${e.void_reason ? ` · ملغية: ${C.esc(e.void_reason)}` : ''}</div>
          <div class="acts">${e.status === 'pending' && l.canDecide ? `<button class="btn sm" data-eok="${e.id}">اعتماد</button><button class="link" data-eno="${e.id}">رفض</button>` : ''}
            ${e.status !== 'void' && (l.canDecide || (e.created_by === me().id && e.status !== 'approved')) ? `<button class="link" data-evd="${e.id}">إلغاء</button>` : ''}</div></div>`).join('')}</div>` : ''}
      </section>
      <section class="panel"><header><h2>دفتر ${C.esc(l.account_name)}</h2><div class="acts">
          <div class="seg" role="tablist">${Object.entries(l.accounts).map(([k, n]) => `<button type="button" data-lacc="${k}" class="${k === l.account ? 'on' : ''}">${n}</button>`).join('')}</div>
          <a class="btn sm ghost" href="/treasury/ledger?${q}" target="_blank" rel="noopener">طباعة أو PDF</a><a class="btn sm ghost" href="/api/export/ledger?from=${l.from}&to=${l.to}">تصدير Excel</a></div></header>
        <div class="row"><label class="f">من<input type="date" id="lg-from" value="${l.from}"></label><label class="f">إلى<input type="date" id="lg-to" value="${l.to}"></label></div>
        <div class="cu-nums"><span>رصيد منقول <b>${C.money(l.opening)}</b></span><span>وارد <b>${C.money(l.totals.in)}</b></span><span>صادر <b>${C.money(l.totals.out)}</b></span><span>الرصيد <b>${C.money(l.closing)}</b></span></div>
        ${C.table(['التاريخ', 'النوع', 'المرجع', 'البيان', 'وارد', 'صادر', 'الرصيد'], l.rows.map((r) => `<tr><td>${C.fmtDate(r.date)}</td><td>${C.esc(r.kind_name)}</td><td>${C.esc(r.ref)}</td><td class="wrap">${C.esc(r.description)}</td><td>${r.in ? C.money(r.in) : ''}</td><td>${r.out ? C.money(r.out) : ''}</td><td><b>${C.money(r.balance)}</b></td></tr>`), { empty: 'ما فيه حركات في الفترة' })}
      </section>
    </div>`;
  const form = C.$('#lgF', box);
  C.$$('[data-lk]', form).forEach((t) => { t.onclick = () => {
    C.$$('[data-lk]', form).forEach((x) => x.classList.toggle('on', x === t));
    form.kind.value = t.dataset.lk; C.$('[data-src]', form).hidden = t.dataset.lk !== 'in'; C.$('[data-acc-l]', form).textContent = t.dataset.lk === 'in' ? 'في' : 'من';
  }; });
  form.onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', form), () => C.api('/api/ledger', { method: 'POST', body: C.formData(form) }), l.canDecide ? 'انحفظت الحركة' : 'وصلت للمدير للاعتماد')) C.refresh(); };
  C.$$('[data-lacc]', box).forEach((b) => { b.onclick = () => { sessionStorage.setItem('lg-acc', b.dataset.lacc); C.refresh(); }; });
  C.$('#lg-from', box).onchange = (e) => { sessionStorage.setItem('lg-from', e.target.value); C.refresh(); };
  C.$('#lg-to', box).onchange = (e) => { sessionStorage.setItem('lg-to', e.target.value); C.refresh(); };
  C.$$('[data-eok]', box).forEach((b) => { b.onclick = async () => { if (await C.act(b, () => C.api(`/api/ledger/${b.dataset.eok}/decide`, { method: 'POST', body: { status: 'approved' } }), 'اعتُمدت')) C.refresh(); }; });
  C.$$('[data-eno]', box).forEach((b) => { b.onclick = async () => { const why = askReason('سبب الرفض'); if (why && await C.act(b, () => C.api(`/api/ledger/${b.dataset.eno}/decide`, { method: 'POST', body: { status: 'rejected', response: why } }), 'رُفضت')) C.refresh(); }; });
  C.$$('[data-evd]', box).forEach((b) => { b.onclick = async () => { const why = askReason('سبب الإلغاء (تبقى في الدفتر المطبوع)'); if (why && await C.act(b, () => C.api(`/api/ledger/${b.dataset.evd}/void`, { method: 'POST', body: { reason: why } }), 'أُلغيت')) C.refresh(); }; });
}

async function notesTab(pg) {
  const type = sessionStorage.getItem('nt-type') || '';
  const qtext = sessionStorage.getItem('nt-q') || '';
  const d = await C.api(`/api/treasury-notes?type=${type}&q=${encodeURIComponent(qtext)}`);
  const box = C.$('#tr-notes', pg);
  const canVoid = (n) => d.canVoidAll || n.created_by === me().id;
  box.innerHTML = `<div class="grid2">
      <section class="panel"><header><h2>ملاحظة جديدة</h2></header>
        <form class="form" id="ntN">
          <div class="row"><label class="f">تخص<select name="ref_type">${Object.entries(d.types).map(([k, n]) => C.opt(k, n, 'general')).join('')}</select></label>
            <label class="f">التاريخ<input type="date" name="date" value="${C.today()}"></label></div>
          <label class="f" data-rn hidden>رقم السند أو العهدة<input name="ref_number" maxlength="30" placeholder="ص-${C.today().slice(0, 4)}-0001 أو ع-${C.today().slice(0, 4)}-0001"></label>
          <label class="f" data-rm hidden>التاجر<select name="ref_id">${C.opt('', 'اختر التاجر')}${d.merchants.map((m) => C.opt(m.id, m.name)).join('')}</select></label>
          <label class="f">الملاحظة<textarea name="body" rows="4" maxlength="2000" required></textarea></label>
          <button class="btn" type="submit">حفظ الملاحظة</button></form></section>
      <section class="panel"><header><h2>الملاحظات</h2><div class="acts">
          <a class="btn sm ghost" href="/treasury/notes?type=${type}&q=${encodeURIComponent(qtext)}&from=${d.from}&to=${d.to}" target="_blank" rel="noopener">طباعة أو PDF</a></div></header>
        <div class="row"><label class="f">النوع<select id="nt-type">${C.opt('', 'الكل', type)}${Object.entries(d.types).map(([k, n]) => C.opt(k, n, type)).join('')}</select></label>
          <label class="f">بحث<input id="nt-q" value="${C.esc(qtext)}" placeholder="كلمة من الملاحظة"></label></div>
        <p class="muted small">آخر 90 يوم، من ${C.fmtDate(d.from)} إلى ${C.fmtDate(d.to)}.</p>
        <div class="ad-lines">${d.notes.map((n) => noteLine(n, canVoid)).join('') || '<p class="empty">ما فيه ملاحظات</p>'}</div></section></div>`;
  const form = C.$('#ntN', box);
  const pick = () => { const t = form.ref_type.value; C.$('[data-rn]', form).hidden = !['voucher', 'custody'].includes(t); C.$('[data-rm]', form).hidden = t !== 'merchant'; };
  form.ref_type.onchange = pick; pick();
  form.onsubmit = async (e) => { e.preventDefault(); if (await C.act(C.$('button[type=submit]', form), () => C.api('/api/treasury-notes', { method: 'POST', body: C.formData(form) }), 'انحفظت الملاحظة')) C.refresh(); };
  C.$('#nt-type', box).onchange = (e) => { sessionStorage.setItem('nt-type', e.target.value); C.refresh(); };
  C.$('#nt-q', box).onchange = (e) => { sessionStorage.setItem('nt-q', e.target.value.trim()); C.refresh(); };
  wireNoteVoid(box, () => C.refresh());
}

async function treasury() {
  const picked = sessionStorage.getItem('tr-month');
  const tab = sessionStorage.getItem('tr-tab') || 'vouchers';
  const d = await C.api(`/api/vouchers${picked ? `?month=${picked}` : ''}`);
  const mine = (v) => v.created_by === me().id;
  const list = d.vouchers;
  const pg = C.render(`
    <div class="topline"><h1>السندات والمصروفات</h1><div class="tools">
      <div class="seg" role="tablist">${[['vouchers', 'سندات الصرف'], ['custody', 'العهد'], ['merchants', 'التجار'], ['ledger', 'الدفتر'], ['notes', 'الملاحظات'], ['expenses', 'المصروفات']].map(([k, l]) => `<button type="button" data-tab="${k}" class="${k === tab ? 'on' : ''}">${l}</button>`).join('')}</div>
      <input type="month" id="tr-month" value="${d.month}" aria-label="الشهر"></div></div>
    <div class="kpis">
      <div class="kpi"><b>${C.money(d.totals.expenses)}</b><span>المصروفات المعتمدة</span></div>
      <div class="kpi"><b>${C.money(d.totals.merchants)}</b><span>دفعات التجار</span></div>
      <div class="kpi"><b>${C.money(d.totals.custody)}</b><span>عهد انصرفت</span></div>
      <div class="kpi"><b>${C.money(d.totals.vat)}</b><span>ضريبة المشتريات</span></div>
      <div class="kpi ${d.pending ? 'warn' : ''}"><b>${C.int(d.pending)}</b><span>${d.canDecide ? 'بانتظار اعتمادك' : 'بانتظار الاعتماد'}</span></div></div>
    <p class="muted small">الفترة من ${C.esc(d.period.from)} إلى ${C.esc(d.period.to)} · السند المعتمد فقط ينحسب، والسندات ما تنحذف: الإلغاء يحفظ الرقم والسبب.</p>
    ${tab === 'custody' ? '<div id="tr-custody"><p class="muted">جاري التحميل…</p></div>' : tab === 'merchants' ? '<div id="tr-merchants"><p class="muted">جاري التحميل…</p></div>' : ['ledger', 'notes'].includes(tab) ? `<div id="tr-${tab}"><p class="muted">جاري التحميل…</p></div>` : tab === 'vouchers' ? `
    <div class="grid2">
      <section class="panel"><header><h2>سند صرف جديد</h2></header>${voucherForm(d)}</section>
      <section class="panel"><header><h2>سندات الشهر</h2><a class="btn sm ghost" href="/api/export/vouchers?from=${d.period.from}&to=${d.period.to}">تصدير Excel</a></header>
        ${list.length ? `<div class="list">${list.map((v) => `<div class="item"><div class="top"><b>${C.esc(v.number)} · ${C.esc(v.payee)}</b>${P(VST, v.status)}</div>
          <div class="small"><b>${C.money(v.amount)} ر.س</b> · ${C.esc(v.category_name)} · ${C.esc(v.method_name)} · ${C.fmtDate(v.date)}</div>
          ${v.description ? `<div class="small wrap">${C.esc(v.description)}</div>` : ''}
          <div class="muted small">أعدّه ${C.esc(v.created_name || '—')}${v.decided_name && v.status !== 'void' ? ` · ${v.status === 'approved' ? 'اعتمده' : 'رفضه'} ${C.esc(v.decided_name)}` : ''}${v.response ? ` · ${C.esc(v.response)}` : ''}${v.status === 'void' ? ` · ألغاه ${C.esc(v.voided_name || '')}: ${C.esc(v.void_reason)}` : ''}</div>
          <div class="acts"><a class="link" href="/voucher/${v.id}" target="_blank" rel="noopener">طباعة</a><button class="link" data-notes="voucher:${v.id}" data-label="${C.esc(v.number)}">ملاحظات</button>${v.attachment ? `<a class="link" href="/voucher-file/${v.id}" target="_blank" rel="noopener">الفاتورة</a>` : ''}
            ${v.status === 'pending' && d.canDecide ? `<button class="btn sm" data-ok="${v.id}">اعتماد</button><button class="link" data-no="${v.id}">رفض</button>` : ''}
            ${v.status === 'pending' && v.category !== 'custody' && (d.canDecide || mine(v)) ? `<button class="link" data-edit="${v.id}">تعديل</button>` : ''}
            ${v.status !== 'void' && (d.canDecide || (mine(v) && v.status !== 'approved')) ? `<button class="link" data-void="${v.id}">إلغاء السند</button>` : ''}</div>
        </div>`).join('')}</div>` : '<p class="empty">ما فيه سندات هذا الشهر</p>'}
      </section>
    </div>` : `
    <section class="panel"><header><h2>المصروفات حسب البند</h2><div class="acts"><a class="btn sm ghost" href="/treasury/expenses?month=${d.month}" target="_blank" rel="noopener">طباعة أو PDF</a><a class="btn sm ghost" href="/api/export/vouchers?from=${d.period.from}&to=${d.period.to}">تصدير Excel</a></div></header>
      ${C.table(['البند', 'سندات وفواتير', 'المبلغ', 'منه من العهد', 'منه الضريبة'], d.byCategory.map((c) => `<tr><td>${C.esc(c.name)}${c.expense ? '' : ' <span class="muted small">(ليست مصروف)</span>'}</td><td>${c.count}</td><td><b>${C.money(c.amount)}</b></td><td>${c.fromCustody ? C.money(c.fromCustody) : '—'}</td><td>${C.money(c.vat)}</td></tr>`),
        { empty: 'ما فيه سندات معتمدة هذا الشهر', foot: d.byCategory.length ? ['المصروفات', '', C.money(d.totals.expenses), '', C.money(d.totals.vat)] : null })}
    </section>`}`);
  const byId = (id) => list.find((v) => v.id === Number(id));
  if (tab === 'custody') await custodyTab(pg, d);
  if (tab === 'merchants') await merchantsTab(pg, d);
  if (tab === 'ledger') await ledgerTab(pg);
  if (tab === 'notes') await notesTab(pg);
  wireNotes(pg);
  C.$('#tr-month', pg).onchange = (e) => { sessionStorage.setItem('tr-month', e.target.value || C.today().slice(0, 7)); C.refresh(); };
  C.$$('[data-tab]', pg).forEach((b) => { b.onclick = () => { sessionStorage.setItem('tr-tab', b.dataset.tab); C.refresh(); }; });
  const f = C.$('#vcF', pg);
  if (f) wireVoucherForm(f, (body) => C.api('/api/vouchers', { method: 'POST', body }));
  C.$$('[data-ok]', pg).forEach((b) => { b.onclick = async () => { const v = byId(b.dataset.ok); if (confirm(`اعتماد السند ${v.number} بمبلغ ${C.money(v.amount)} ر.س؟`) && await C.act(b, () => C.api(`/api/vouchers/${v.id}/decide`, { method: 'POST', body: { status: 'approved' } }), 'اعتُمد السند')) C.refresh(); }; });
  C.$$('[data-no]', pg).forEach((b) => { b.onclick = async () => { const why = askReason('سبب الرفض'); if (why && await C.act(b, () => C.api(`/api/vouchers/${b.dataset.no}/decide`, { method: 'POST', body: { status: 'rejected', response: why } }), 'رُفض السند')) C.refresh(); }; });
  C.$$('[data-void]', pg).forEach((b) => { b.onclick = async () => { const why = askReason('سبب إلغاء السند (يبقى رقمه محفوظاً)'); if (why && await C.act(b, () => C.api(`/api/vouchers/${b.dataset.void}/void`, { method: 'POST', body: { reason: why } }), 'أُلغي السند')) C.refresh(); }; });
  C.$$('[data-edit]', pg).forEach((b) => { b.onclick = () => {
    const v = byId(b.dataset.edit);
    C.modal(`تعديل ${v.number}`, voucherForm(d, v), (dl) => wireVoucherForm(C.$('#vcE', dl), (body) => C.api(`/api/vouchers/${v.id}`, { method: 'PUT', body }).then((r) => { dl.close(); return r; })));
  }; });
}

// ------------------------------------------------------------------ review cases
async function cases() {
  const status = sessionStorage.getItem('cs-status') || 'pending';
  const [d, sf] = await Promise.all([C.api(`/api/cases?status=${status}`), C.api('/api/selfies')]);
  const range = (c) => (c.kind === 'unauthorized_exit' ? `${C.fmtT(c.started_at)} ← ${C.fmtT(c.ended_at)} · ${c.minutes} دقيقة` : `${C.esc(c.period_name)} · انتهت ${C.fmtT(c.started_at)}${c.note ? ` · ${C.esc(c.note)}` : ''}`);
  const CS = { pending: ['بانتظار المراجعة', 'warn'], approved: ['معتمدة', 'bad'], dismissed: ['ملغاة', 'good'] };
  const pg = C.render(`
    <div class="topline"><h1>الحالات</h1><div class="tools">
      <div class="seg" role="tablist">${[['pending', 'بانتظار المراجعة'], ['done', 'تمت مراجعتها']].map(([k, l]) => `<button type="button" data-st="${k}" class="${k === status ? 'on' : ''}">${l}</button>`).join('')}</div></div></div>
    <div class="kpis"><div class="kpi ${d.counts.missing ? 'warn' : ''}"><b>${C.int(d.counts.missing)}</b><span>لم يسجّل انصراف</span></div>
      <div class="kpi ${d.counts.exits ? 'warn' : ''}"><b>${C.int(d.counts.exits)}</b><span>خروج بدون إذن</span></div></div>
    <section class="panel"><header><h2>${status === 'pending' ? 'بانتظار قرارك' : 'آخر الحالات'}</h2><span class="muted small">عدم تسجيل الانصراف: الاعتماد يحسب الفترة غياب. الخروج بدون إذن: الاعتماد يسجّل الخصم (ريال لكل ${d.lateRate} دقائق، × ${d.multiplier || 1})</span></header>
      ${d.cases.length ? `<div class="list">${d.cases.map((c) => `<div class="item"><div class="top"><b>${C.esc(c.name)} · ${C.esc(d.kinds[c.kind])}</b>${P(CS, c.status)}</div>
        <div class="small">${C.fmtDate(c.date)} · ${range(c)}</div>
        ${c.kind === 'unauthorized_exit' ? `<div class="small">الخصم ${c.status === 'pending' ? 'المقترح' : ''}: <b>${C.money(c.amount)} ر.س</b></div>` : ''}
        ${c.status !== 'pending' ? `<div class="muted small">${C.esc(c.decided_name || '')} ${when(c.decided_at)}${c.response ? ` · ${C.esc(c.response)}` : ''}</div>` : ''}
        ${c.status === 'pending' ? `<div class="acts">${c.user_id === me().id && me().role !== 'admin' ? '<span class="muted small">حالتك يراجعها المدير</span>'
          : c.kind === 'unauthorized_exit' ? `<label class="ad-amt">الخصم<input type="number" min="0" step="0.5" value="${c.amount}" data-amt="${c.id}"></label><button class="btn sm" data-ok="${c.id}">اعتماد الخصم</button><button class="link" data-no="${c.id}">إلغاء (بعذر)</button>`
          : `<button class="btn sm" data-ok="${c.id}">اعتماد الغياب</button><button class="link" data-no="${c.id}">إلغاء (كان حاضراً)</button>`}</div>` : ''}
      </div>`).join('')}</div>` : `<p class="empty">${status === 'pending' ? 'ما في حالات بانتظار المراجعة 👌' : 'لا توجد حالات'}</p>`}
    </section>
    <section class="panel"><header><h2>صور التحقق</h2><span class="muted small">تُلتقط فقط مع البصمة المشتبه بها، وتُحذف تلقائياً بعد ${sf.keepDays} يوماً. يشوفها المدير والمشرفون فقط</span></header>
      ${sf.selfies.length ? `<div class="ad-selfies">${sf.selfies.map((x) => `<a class="ad-selfie" href="/selfie/${x.punch_id}" target="_blank" rel="noopener"><img src="/selfie/${x.punch_id}" alt="" loading="lazy">
        <b>${C.esc(x.name)}</b><small>${when(x.created_at)} · ${C.esc(x.flags.join('، '))}</small></a>`).join('')}</div>` : '<p class="empty">ما في صور تحقق</p>'}
    </section>`);
  C.$$('[data-st]', pg).forEach((b) => { b.onclick = () => { sessionStorage.setItem('cs-status', b.dataset.st); C.refresh(); }; });
  C.$$('[data-ok]', pg).forEach((b) => { b.onclick = async () => {
    const amt = C.$(`[data-amt="${b.dataset.ok}"]`, pg);
    if (await C.act(b, () => C.api(`/api/cases/${b.dataset.ok}`, { method: 'PUT', body: { status: 'approved', ...(amt ? { amount: amt.value } : {}) } }), 'تم الاعتماد')) C.refresh();
  }; });
  C.$$('[data-no]', pg).forEach((b) => { b.onclick = async () => {
    const response = prompt('سبب الإلغاء');
    if (response && await C.act(b, () => C.api(`/api/cases/${b.dataset.no}`, { method: 'PUT', body: { status: 'dismissed', response } }), 'أُلغيت الحالة')) C.refresh();
  }; });
}

// ------------------------------------------------------------------ shift exceptions
async function shifts() {
  const d = await C.api('/api/shift-exceptions');
  const regular = (date) => d.schedule.days[new Date(`${date}T00:00:00Z`).getUTCDay()] || [];
  const row = (p = {}) => `<div class="row ad-per"><input type="hidden" name="pid" value="${C.esc(p.id || '')}"><label class="f">الفترة<input name="pname" value="${C.esc(p.name || '')}" placeholder="مثال: الصباحية"></label>
    <label class="f">من<input type="time" name="pstart" value="${p.start || ''}" required></label><label class="f">إلى<input type="time" name="pend" value="${p.end || ''}" required></label><button type="button" class="link bad" data-rm>حذف</button></div>`;
  const show = (list) => (list.length ? list.map((p) => `<span class="pill" dir="ltr">${p.start}–${p.end}</span>`).join(' ') : C.pill('بدون دوام', 'warn'));
  const pg = C.render(`
    <div class="topline"><h1>استثناءات الدوام</h1></div>
    <div class="grid2">
      <section class="panel"><header><h2>استثناء جديد</h2><span class="muted small">يتقدّم على الجدول المعتاد لهذا اليوم فقط</span></header>
        <form class="form" id="shxF">
          <div class="row"><label class="f">اليوم<input type="date" name="date" id="shx-date" value="${C.today()}" required></label>
            <label class="f">لمن<select name="user_id" id="shx-user">${C.opt('', 'كل الموظفين')}${d.people.filter((p) => me().role === 'admin' || p.id !== me().id).map((p) => C.opt(p.id, p.name)).join('')}</select></label></div>
          <label class="check"><input type="checkbox" name="off" id="shx-off">بدون دوام هذا اليوم</label>
          <div id="shx-pers"></div>
          <button type="button" class="btn ghost" id="shx-add">+ فترة</button>
          <label class="f">السبب<input name="note" required maxlength="200" placeholder="مثال: جرد المستودع، دوام رمضان، يوم بديل"></label>
          <button class="btn" type="submit">حفظ وإبلاغ الموظفين</button>
        </form></section>
      <section class="panel"><header><h2>الاستثناءات</h2></header>
        ${d.exceptions.length ? `<div class="list">${d.exceptions.map((e) => `<div class="item"><div class="top"><b>${C.fmtDate(e.date)} · ${e.user_id ? C.esc(e.name) : 'كل الموظفين'}</b><span>${show(e.periods)}</span></div>
          <div class="small">${C.esc(e.note)}</div><div class="muted small">${C.esc(e.created_name || '')} ${when(e.created_at)}</div>
          ${e.date >= C.today() ? `<div class="acts"><button class="link bad" data-del="${e.id}">حذف</button></div>` : ''}</div>`).join('')}</div>` : '<p class="empty">ما في استثناءات. الدوام يمشي على الجدول المعتاد</p>'}
      </section>
    </div>`);
  const f = C.$('#shxF', pg);
  const box = C.$('#shx-pers', f);
  const wire = () => C.$$('[data-rm]', box).forEach((b) => { b.onclick = () => b.closest('.ad-per').remove(); });
  const fill = () => { box.innerHTML = (C.$('#shx-off', f).checked ? [] : regular(f.date.value)).map(row).join(''); wire(); };
  fill();
  f.date.onchange = fill;
  C.$('#shx-off', f).onchange = () => { fill(); C.$('#shx-add', f).hidden = C.$('#shx-off', f).checked; };
  C.$('#shx-add', f).onclick = () => { box.insertAdjacentHTML('beforeend', row()); wire(); };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const periods = C.$$('.ad-per', box).map((r) => ({ id: C.$('[name=pid]', r).value, name: C.$('[name=pname]', r).value, start: C.$('[name=pstart]', r).value, end: C.$('[name=pend]', r).value }));
    const body = { date: f.date.value, user_id: f.user_id.value || null, off: C.$('#shx-off', f).checked, periods, note: f.note.value };
    if (await C.act(C.$('button[type=submit]', f), () => C.api('/api/shift-exceptions', { method: 'POST', body }), 'حُفظ الاستثناء ووصل الموظفين')) C.refresh();
  };
  C.$$('[data-del]', pg).forEach((b) => { b.onclick = async () => { const reason = askReason('سبب حذف الاستثناء'); if (reason && await C.act(b, () => C.api(`/api/shift-exceptions/${b.dataset.del}`, { method: 'DELETE', body: { reason } }), 'حُذف')) C.refresh(); }; });
}

// ------------------------------------------------------------------ a panel on the owner's settings page
async function settingsPanel() {
  if (me()?.role !== 'admin' || C.$('#ad-set')) return;
  const s = await C.api('/api/addition-settings').catch(() => null);
  const main = document.getElementById('page');
  if (!s || !main) return;
  const panel = document.createElement('section');
  panel.className = 'panel';
  panel.id = 'ad-set';
  panel.innerHTML = `<header><h2>إعدادات الإضافات</h2></header>
    <label class="check"><input type="checkbox" id="ad-hide" ${s.hide_deductions ? 'checked' : ''}>إخفاء مبالغ الخصومات عن الموظفين (يشوف الصافي فقط في «سجلي» والقسيمة والرسائل)</label>
    <p class="muted small">المدير والحسابات يشوفون كل التفاصيل دائماً.</p>
    <label class="check"><input type="checkbox" id="ad-selfie" ${s.selfie_on_suspicion ? 'checked' : ''}>صورة تحقق عند البصمة المشتبه بها (جهاز جديد، خارج الموقع أو الشبكة)</label>
    <p class="muted small">الصورة تُلتقط لحظة البصمة فقط وتُحذف بعد 30 يوماً. ما فيه تتبع للموقع بين البصمات ولا خارج الدوام.</p>
    <div class="row"><label class="f">يوم بداية شهر الرواتب<input type="number" id="ad-payday" min="1" max="28" step="1" value="${s.payroll_start_day}"></label></div>
    <p class="muted small" id="ad-payday-note"></p>`;
  (C.$('.topline', main)?.nextElementSibling ? main.insertBefore(panel, C.$('.topline', main).nextElementSibling) : main.append(panel));
  const sc = C.$('#ad-selfie', panel);
  sc.onchange = async () => {
    const r = await C.act(null, () => C.api('/api/addition-settings', { method: 'PUT', body: { selfie_on_suspicion: sc.checked } }), sc.checked ? 'فُعّلت صورة التحقق' : 'أُوقفت صورة التحقق');
    if (!r) sc.checked = !sc.checked;
  };
  const pd = C.$('#ad-payday', panel);
  const pdNote = (x) => {
    C.$('#ad-payday-note', panel).innerHTML = `${x.payroll_start_day === 1 ? 'مسيّر الرواتب بالشهر الميلادي (من 1 إلى آخر الشهر).' : `مسيّر كل شهر من يوم ${x.payroll_start_day} في الشهر السابق إلى يوم ${x.payroll_start_day - 1} فيه، ويُقفل من يوم ${x.payroll_start_day}.`}
      المسيّر الحالي (${C.esc(x.payroll_month)}): من <b>${C.esc(x.payroll_period.from)}</b> إلى <b>${C.esc(x.payroll_period.to)}</b>. الأشهر المقفلة تبقى على فترتها.`;
  };
  pdNote(s);
  pd.onchange = async () => {
    const r = await C.act(null, () => C.api('/api/addition-settings', { method: 'PUT', body: { payroll_start_day: Number(pd.value) || 1 } }), 'تم حفظ بداية شهر الرواتب');
    if (r) { pd.value = r.payroll_start_day; pdNote(r); } else pd.value = s.payroll_start_day;
  };
  const cb = C.$('#ad-hide', panel);
  cb.onchange = async () => {
    const r = await C.act(null, () => C.api('/api/addition-settings', { method: 'PUT', body: { hide_deductions: cb.checked } }), cb.checked ? 'أُخفيت الخصومات عن الموظفين' : 'الخصومات ظاهرة للموظفين');
    if (!r) cb.checked = !cb.checked;
  };
}

// ------------------------------------------------------------------ floating chat
const Chat = {
  el: null, open: false, view: 'list', chatId: null, lastId: 0, all: false, poll: null, badge: null,
  ensure() {
    const host = document.getElementById('app');
    if (!me() || !document.querySelector('.shell')) { Chat.teardown(); return; }
    if (Chat.el?.isConnected) return;
    Chat.el = document.createElement('div');
    Chat.el.className = 'cw';
    Chat.el.innerHTML = `<button type="button" class="cw-btn" aria-label="المحادثات">${C.icon('chat')}<span class="cw-badge" hidden>0</span></button><div class="cw-panel" hidden role="dialog" aria-label="المحادثات"></div>`;
    host.append(Chat.el);
    C.$('.cw-btn', Chat.el).onclick = () => (Chat.open ? Chat.close() : Chat.show());
    clearInterval(Chat.badge);
    Chat.badge = setInterval(() => { if (document.visibilityState === 'visible') Chat.unread(); }, 30000);
    Chat.unread();
  },
  teardown() { clearInterval(Chat.badge); clearInterval(Chat.poll); Chat.el?.remove(); Chat.el = null; Chat.open = false; },
  async unread() {
    if (!Chat.el) return;
    try {
      const { unread } = await Chat.get('/api/chat/unread');
      const b = C.$('.cw-badge', Chat.el);
      if (!b) return;
      b.hidden = !unread; b.textContent = unread > 99 ? '99+' : unread;
    } catch { /* offline or signed out */ }
  },
  // chat requests are not tied to the page on screen, so a page change must not drop them
  async get(path) {
    const res = await fetch(path, { headers: { 'X-Requested-With': 'fetch' }, credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'تعذّر تنفيذ الطلب');
    return data;
  },
  panel() { return C.$('.cw-panel', Chat.el); },
  show() { Chat.open = true; Chat.panel().hidden = false; Chat.el.classList.add('on'); Chat.list(); },
  close() { Chat.open = false; clearInterval(Chat.poll); Chat.panel().hidden = true; Chat.el.classList.remove('on'); Chat.unread(); },
  head(title, back = false) {
    return `<div class="cw-head">${back ? '<button type="button" class="cw-back" aria-label="رجوع">›</button>' : ''}<b>${C.esc(title)}</b><button type="button" class="cw-x" aria-label="إغلاق">×</button></div>`;
  },
  wireHead() {
    C.$('.cw-x', Chat.panel()).onclick = Chat.close;
    const back = C.$('.cw-back', Chat.panel());
    if (back) back.onclick = Chat.list;
  },
  async list() {
    clearInterval(Chat.poll);
    Chat.view = 'list';
    const p = Chat.panel();
    let d;
    try { d = await Chat.get(`/api/chat${Chat.all ? '?all=1' : ''}`); } catch (e) { C.toast(e.message, true); return; }
    if (!Chat.open || Chat.view !== 'list') return;
    p.innerHTML = `${Chat.head('المحادثات')}
      <div class="cw-tools"><button type="button" class="btn sm" id="cw-new">+ محادثة جديدة</button>${isSup() ? `<label class="check small"><input type="checkbox" id="cw-all" ${Chat.all ? 'checked' : ''}>كل محادثات الفريق</label>` : ''}</div>
      <div class="cw-list">${d.chats.length ? d.chats.map((c) => `<button type="button" class="cw-row${c.unread ? ' new' : ''}" data-c="${c.id}">
        <span class="cw-av">${c.is_group ? '👥' : C.esc(c.title.slice(0, 1))}</span>
        <span class="cw-meta"><b>${C.esc(c.title)}</b><small>${c.last_by ? `${C.esc(c.last_by)}: ` : ''}${C.esc(c.last_body.slice(0, 60)) || '<i>لا رسائل بعد</i>'}</small></span>
        <span class="cw-side"><small>${C.fmtT(c.last_at)}</small>${c.unread ? `<em>${c.unread}</em>` : ''}${c.mine ? '' : '<small class="muted">اطلاع</small>'}</span></button>`).join('') : '<p class="empty">ما عندك محادثات. ابدأ واحدة 👋</p>'}</div>`;
    Chat.wireHead();
    C.$('#cw-new', p).onclick = Chat.compose;
    const all = C.$('#cw-all', p);
    if (all) all.onchange = () => { Chat.all = all.checked; Chat.list(); };
    C.$$('[data-c]', p).forEach((b) => { b.onclick = () => Chat.thread(+b.dataset.c); });
    Chat.poll = setInterval(() => { if (Chat.open && Chat.view === 'list' && document.visibilityState === 'visible') Chat.list(); }, 20000);
  },
  async compose() {
    clearInterval(Chat.poll);
    Chat.view = 'new';
    const p = Chat.panel();
    let d;
    try { d = await Chat.get('/api/chat/people'); } catch (e) { C.toast(e.message, true); return; }
    p.innerHTML = `${Chat.head('محادثة جديدة', true)}<form class="cw-new" id="cwF">
      <input name="q" placeholder="ابحث بالاسم" autocomplete="off">
      <div class="cw-pick">${d.people.map((x) => `<label class="check"><input type="checkbox" name="uid" value="${x.id}"><span>${C.esc(x.name)}</span></label>`).join('')}</div>
      <input name="title" maxlength="60" placeholder="اسم المجموعة (اختياري، لأكثر من شخص)">
      <button class="btn" type="submit">ابدأ المحادثة</button></form>`;
    Chat.wireHead();
    const f = C.$('#cwF', p);
    f.q.oninput = () => C.$$('.cw-pick label', f).forEach((l) => { l.hidden = !l.textContent.includes(f.q.value.trim()); });
    f.onsubmit = async (e) => {
      e.preventDefault();
      const r = await C.act(C.$('button', f), () => C.api('/api/chat', { method: 'POST', body: { user_ids: picked(f), title: f.title.value } }));
      if (r) Chat.thread(r.id);
    };
  },
  async thread(id) {
    clearInterval(Chat.poll);
    Chat.view = 'thread'; Chat.chatId = id; Chat.lastId = 0;
    const p = Chat.panel();
    let d;
    try { d = await Chat.get(`/api/chat/${id}`); } catch (e) { C.toast(e.message, true); return; }
    if (!Chat.open || Chat.chatId !== id) return;
    const title = d.chat.title || d.chat.members.filter((m) => m.id !== me().id).map((m) => m.name).join('، ');
    p.innerHTML = `${Chat.head(title, true)}<div class="cw-sub small muted">${d.chat.members.map((m) => C.esc(m.name)).join('، ')}</div>
      <div class="cw-msgs" aria-live="polite"></div>
      ${d.chat.mine ? `<form class="cw-send" id="cwS"><textarea name="body" rows="1" maxlength="2000" placeholder="اكتب رسالة" required></textarea><button class="btn sm" type="submit">إرسال</button></form>` : '<p class="cw-ro small muted">تطّلع على المحادثة بصفتك مشرفاً، ولا تقدر تكتب فيها</p>'}`;
    Chat.wireHead();
    Chat.append(d.messages);
    const f = C.$('#cwS', p);
    if (f) {
      const ta = f.body;
      ta.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); f.requestSubmit(); } };
      f.onsubmit = async (e) => {
        e.preventDefault();
        const text = ta.value.trim();
        if (!text) return;
        const r = await C.act(C.$('button', f), () => C.api(`/api/chat/${id}`, { method: 'POST', body: { body: text } }));
        if (r) { ta.value = ''; Chat.append([r.message]); ta.focus(); }
      };
      ta.focus();
    }
    Chat.poll = setInterval(async () => {
      if (!Chat.open || Chat.view !== 'thread' || Chat.chatId !== id || document.visibilityState !== 'visible') return;
      try { const n = await Chat.get(`/api/chat/${id}?after=${Chat.lastId}`); if (Chat.chatId === id) Chat.append(n.messages); } catch { /* try again next tick */ }
    }, 4000);
  },
  append(msgs) {
    const box = C.$('.cw-msgs', Chat.panel());
    if (!box) return;
    const fresh = msgs.filter((m) => m.id > Chat.lastId);
    if (!fresh.length) { if (!box.children.length) box.innerHTML = '<p class="empty small">ابدأ المحادثة</p>'; return; }
    C.$('.empty', box)?.remove();
    const nearEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.insertAdjacentHTML('beforeend', fresh.map((m) => `<div class="cw-m${m.user_id === me().id ? ' me' : ''}">${m.user_id === me().id ? '' : `<b>${C.esc(m.name || '')}</b>`}<p>${lines(m.body)}</p><small>${C.fmtT(m.ts)}</small></div>`).join(''));
    Chat.lastId = fresh[fresh.length - 1].id;
    if (nearEnd || fresh.some((m) => m.user_id === me().id) || fresh.length === msgs.length) box.scrollTop = box.scrollHeight;
  },
};
