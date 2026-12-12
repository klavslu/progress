import { autoAlign, bodyFromPoints, bodyFromLegacy, defaultBody, preload } from './align.js';

const POSES = [
  { k: 'side', l: 'Side' },
  { k: 'front', l: 'Front' },
  { k: 'flexed', l: 'Flexed front' },
];
const poseLabel = (k) => POSES.find((p) => p.k === k).l;

const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const picker = $('#picker');
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayISO = () => isoOf(new Date());
const dateOf = (iso) => new Date(iso + 'T12:00:00');

const ICON = {
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  more: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24"><rect x="6" y="4.5" width="4" height="15" rx="1"/><rect x="14" y="4.5" width="4" height="15" rx="1"/></svg>',
  bw: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/></svg>',
  swap: '<svg viewBox="0 0 24 24"><path d="M7 4v16M7 20l-3-3M7 20l3-3M17 20V4M17 4l-3 3M17 4l3 3"/></svg>',
};

/* ---------- formatting ---------- */
const fmtMonth = (d) => dateOf(d).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const fmtShort = (d) => dateOf(d).toLocaleDateString('en-GB', { month: 'short', year: 'numeric' });
const fmtDay = (d) => dateOf(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtKg = (w) => (w == null ? '—' : w.toFixed(1));
const fmtDelta = (x) => (x > 0.05 ? '+' : x < -0.05 ? '−' : '±') + Math.abs(x).toFixed(1);
function monthsBetween(a, b) {
  const A = dateOf(a), B = dateOf(b);
  return Math.round((B - A) / (1000 * 60 * 60 * 24 * 30.44));
}
function spanText(a, b) {
  const m = Math.abs(monthsBetween(a, b));
  if (m >= 1) return `${m} month${m === 1 ? '' : 's'}`;
  const d = Math.round(Math.abs(dateOf(b) - dateOf(a)) / 864e5);
  return `${d} day${d === 1 ? '' : 's'}`;
}

/* ---------- storage (IndexedDB, on this device only) ---------- */
let dbp;
function db() {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('progress-photos', 3);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('checkins')) d.createObjectStore('checkins', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'key' });
        // alignment lives apart from the photo files: Safari breaks a photo's image
        // data when its record is rewritten, so photo records are written only once
        if (!d.objectStoreNames.contains('place')) d.createObjectStore('place', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const req = fn(t.objectStore(store));
    let out;
    if (req) req.onsuccess = () => { out = req.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const getAll = (s) => tx(s, 'readonly', (st) => st.getAll());
const put = (s, v) => tx(s, 'readwrite', (st) => st.put(v));
const del = (s, k) => tx(s, 'readwrite', (st) => st.delete(k));
const clear = (s) => tx(s, 'readwrite', (st) => st.clear());
const getOne = (s, k) => tx(s, 'readonly', (st) => st.get(k));

/* ---------- state ---------- */
const S = {
  checkins: [],
  photos: new Map(),
  fields: [], // custom measurements: { id, name, unit }
  view: 'timeline',
  bw: localStorage.getItem('bw') === '1', // black-and-white photo filter
  pose: 'front',
  cmp: { a: null, b: null, mode: 'overlay', opacity: 1, align: false },
  tl: { pose: 'front', playing: true, i: 0, timer: null, layer: 0 },
};
const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

async function load() {
  const [c, p, f] = await Promise.all([getAll('checkins'), getAll('photos'), getOne('meta', 'fields')]);
  S.fields = (f && f.list) || [];
  S.checkins = c.sort(byDate);
  S.photos = new Map(p.map((x) => [x.id, x]));
  const places = new Map((await getAll('place')).map((x) => [x.id, x]));
  for (const ph of S.photos.values()) {
    const pl = places.get(ph.id);
    if (pl) { ph.c = pl.c; ph.T = pl.T; ph.auto = pl.auto; delete ph.align; }
    else { migratePhoto(ph); await savePlace(ph); }
  }
}

const urls = new Map();
function url(id, kind = 'full') {
  const p = S.photos.get(id);
  if (!p) return '';
  let u = urls.get(id);
  if (!u) { u = {}; urls.set(id, u); }
  if (!u[kind]) u[kind] = URL.createObjectURL(kind === 'thumb' ? p.thumb : p.blob);
  return u[kind];
}
function dropUrl(id) {
  const u = urls.get(id);
  if (u) { Object.values(u).forEach((x) => URL.revokeObjectURL(x)); urls.delete(id); }
}

// delete photos that no saved check-in uses any more
async function gc() {
  const used = new Set(S.checkins.flatMap((c) => Object.values(c.photos).filter(Boolean)));
  for (const id of [...S.photos.keys()]) {
    if (!used.has(id)) { await del('photos', id); await del('place', id); S.photos.delete(id); dropUrl(id); }
  }
}

const savePlace = (ph) => put('place', { id: ph.id, c: ph.c, T: ph.T, auto: !!ph.auto });
async function saveFields() { await put('meta', { key: 'fields', list: S.fields }); }
const fmtNum = (v) => String(Math.round(v * 10) / 10);
const parseNum = (raw) => {
  const t = String(raw == null ? '' : raw).trim().replace(',', '.');
  if (!t) return null;
  const n = parseFloat(t);
  return isFinite(n) && n >= 0 && n < 10000 ? Math.round(n * 10) / 10 : NaN;
};
const esc = (t) => String(t).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
// latest value of a field before check-in number idx
function prevMeasure(idx, fid) {
  for (let i = idx - 1; i >= 0; i--) { const m = S.checkins[i].measures; if (m && m[fid] != null) return m[fid]; }
  return null;
}

async function saveCheckin(c) {
  await put('checkins', c);
  const i = S.checkins.findIndex((x) => x.id === c.id);
  if (i >= 0) S.checkins[i] = c; else S.checkins.push(c);
  S.checkins.sort(byDate);
}

/* ---------- image helpers ---------- */
// older versions stored a fixed-template placement; convert it once
function migratePhoto(ph) {
  if (ph.T) return false;
  Object.assign(ph, ph.align ? bodyFromLegacy(ph.align, ph.w, ph.h) : defaultBody(ph.w, ph.h));
  delete ph.align;
  return true;
}
// where photo pid sits inside a frame shaped like reference photo rid
function placed(pid, rid) {
  const P = S.photos.get(pid), R = S.photos.get(rid) || P;
  const k = R.T / P.T;
  return { w: (P.w * k) / R.w, l: (R.c.x - P.c.x * k) / R.w, t: (R.c.y - P.c.y * k) / R.h };
}
// inverse of placed(): store a hand-adjusted placement on the photo
function setPlaced(a, P, R) {
  const k = (a.w * R.w) / P.w;
  P.T = R.T / k;
  P.c = { x: (R.c.x - a.l * R.w) / k, y: (R.c.y - a.t * R.h) / k };
}
const aspectOf = (rid) => { const R = S.photos.get(rid); return R ? `aspect-ratio:${R.w}/${R.h}` : ''; };
const imgStyle = (a) => `left:${(a.l * 100).toFixed(3)}%;top:${(a.t * 100).toFixed(3)}%;width:${(a.w * 100).toFixed(3)}%`;
const imgTag = (id, ref = id) =>
  S.photos.get(id) ? `<img src="${url(id)}" style="${imgStyle(placed(id, ref))}" alt="" draggable="false">` : '';
// small cropped preview (timeline, pickers)
const frame = (id) =>
  `<div class="frame">${id && S.photos.get(id) ? `<img class="cover" src="${url(id, 'thumb')}" alt="" draggable="false">` : ''}</div>`;

function scaleTo(src, max) {
  const r = Math.min(1, max / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.round(src.width * r);
  c.height = Math.round(src.height * r);
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height);
  return c;
}
const toBlob = (c, q) => new Promise((res) => c.toBlob(res, 'image/jpeg', q));

async function makePhoto(source, { taken = null, body = null } = {}) {
  const full = scaleTo(source, 1600);
  const thumb = scaleTo(source, 420);
  let pose = null, auto = false;
  if (!body) {
    try {
      const r = await autoAlign(full, full.width, full.height);
      if (r) { body = r.body; pose = r.pose; auto = true; }
    } catch (e) { console.warn('auto-align unavailable', e); }
  }
  const rec = {
    id: uid(),
    blob: await toBlob(full, 0.86),
    thumb: await toBlob(thumb, 0.8),
    w: full.width, h: full.height,
    ...(body || defaultBody(full.width, full.height)),
    auto, taken,
  };
  return { rec, pose };
}

async function photoFromFile(file) {
  const taken = await exifDate(file);
  const bmp = await createImageBitmap(file);
  const out = await makePhoto(bmp, { taken: taken ? taken.getTime() : null });
  bmp.close && bmp.close();
  await put('photos', out.rec);
  await savePlace(out.rec);
  S.photos.set(out.rec.id, out.rec);
  return out;
}

// Reads the capture date from a JPEG's EXIF block (if present).
async function exifDate(file) {
  try {
    const v = new DataView(await file.slice(0, 262144).arrayBuffer());
    if (v.getUint16(0) !== 0xffd8) return null;
    let o = 2;
    while (o + 4 < v.byteLength) {
      const m = v.getUint16(o);
      if ((m & 0xff00) !== 0xff00 || m === 0xffda) return null;
      const len = v.getUint16(o + 2);
      if (m === 0xffe1 && v.getUint32(o + 4) === 0x45786966) return parseTiff(v, o + 10);
      o += 2 + len;
    }
  } catch (e) { /* no date */ }
  return null;
}
function parseTiff(v, t) {
  const le = v.getUint16(t) === 0x4949;
  const u16 = (o) => v.getUint16(o, le), u32 = (o) => v.getUint32(o, le);
  const ifd = (off) => {
    const n = u16(off), tags = {};
    for (let i = 0; i < n; i++) { const e = off + 2 + i * 12; tags[u16(e)] = { count: u32(e + 4), at: e + 8 }; }
    return tags;
  };
  const str = (tg) => {
    if (!tg) return null;
    const off = tg.count > 4 ? t + u32(tg.at) : tg.at;
    let s = '';
    for (let i = 0; i < tg.count - 1; i++) s += String.fromCharCode(v.getUint8(off + i));
    return s;
  };
  const i0 = ifd(t + u32(t + 4));
  let d = null;
  if (i0[0x8769]) { const ex = ifd(t + u32(i0[0x8769].at)); d = str(ex[0x9003]) || str(ex[0x9004]); }
  d = d || str(i0[0x0132]);
  const m = d && d.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : null;
}

// Opens the photo picker. Must be called directly from a tap.
function pickFiles({ multiple = false, accept = 'image/*' } = {}) {
  return new Promise((resolve) => {
    picker.value = '';
    picker.accept = accept;
    picker.multiple = multiple;
    picker.onchange = () => resolve([...picker.files]);
    picker.click();
  });
}

/* ---------- toast & sheets ---------- */
let toastT;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastT);
  if (ms) toastT = setTimeout(() => { t.hidden = true; }, ms);
}

function openSheet(html, { full = false, dismiss = true } = {}) {
  const bg = document.createElement('div');
  bg.className = 'sheet-bg';
  bg.innerHTML = `<div class="sheet ${full ? 'full' : ''}">${html}</div>`;
  document.body.appendChild(bg);
  const close = () => bg.remove();
  if (dismiss) bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
  return { el: bg.firstElementChild, close };
}

// Action list; callbacks run inside the tap so they may open the photo picker.
function actions(title, items) {
  const { el, close } = openSheet(
    `<div class="actions">${title ? `<div class="t">${title}</div>` : ''}${items
      .map((it, i) => `<button class="btn ${it.danger ? 'danger' : ''}" data-i="${i}">${it.label}</button>`)
      .join('')}<button class="btn ghost" data-i="-1">Cancel</button></div>`
  );
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    close();
    const it = items[+b.dataset.i];
    if (it) it.run();
  });
}

/* ---------- navigation ---------- */
function go(view) {
  stopTimelapse();
  S.view = view;
  S.cmp.align = false;
  render();
  window.scrollTo(0, 0);
}
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('[data-go]');
  if (b) go(b.dataset.go);
});

function render() {
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('on', b.dataset.go === S.view));
  if (S.view === 'timeline') renderTimeline();
  else if (S.view === 'compare') renderCompare();
  else renderTimelapse();
}

const bwBtn = () => `<button class="icon-btn bw-btn ${S.bw ? 'on' : ''}" data-act="bw" aria-label="Black and white" aria-pressed="${S.bw}">${ICON.bw}</button>`;
const topbar = (title, right = '') => `<header class="top"><h1>${title}</h1><div class="top-r">${bwBtn()}${right}</div></header>`;
function setBW(on) {
  S.bw = on;
  localStorage.setItem('bw', on ? '1' : '0');
  document.body.classList.toggle('bw', on);
  document.querySelectorAll('.bw-btn').forEach((b) => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
}
const poseSeg = (cur, act) =>
  `<div class="seg">${POSES.map((p) => `<button class="${p.k === cur ? 'on' : ''}" data-act="${act}" data-v="${p.k}">${p.l}</button>`).join('')}</div>`;

/* ---------- timeline ---------- */
function prevWeight(idx) {
  for (let i = idx - 1; i >= 0; i--) if (S.checkins[i].weight != null) return S.checkins[i].weight;
  return null;
}

function spark(ws) {
  const W = 300, H = 44;
  const ys = ws.map((c) => c.weight);
  const mn = Math.min(...ys), mx = Math.max(...ys), rng = mx - mn || 1;
  const t0 = +dateOf(ws[0].date), tr = (+dateOf(ws[ws.length - 1].date) - t0) || 1;
  const pts = ws.map((c) => `${(((+dateOf(c.date) - t0) / tr) * W).toFixed(1)},${(4 + (1 - (c.weight - mn) / rng) * (H - 8)).toFixed(1)}`);
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><polyline points="${pts.join(' ')}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

function measureChips(c, idx) {
  const m = c.measures || {};
  const items = S.fields.filter((f) => m[f.id] != null).map((f) => {
    const pv = prevMeasure(idx, f.id);
    return `<span class="mchip">${esc(f.name)} <b class="num">${fmtNum(m[f.id])}</b>${f.unit ? ' ' + esc(f.unit) : ''}${pv != null ? ` <span class="muted num">${fmtDelta(m[f.id] - pv)}</span>` : ''}</span>`;
  });
  return items.length ? `<div class="mchips">${items.join('')}</div>` : '';
}

function renderTimeline() {
  const more = `<button class="icon-btn" data-act="settings" aria-label="Settings">${ICON.more}</button>`;
  if (!S.checkins.length) {
    app.innerHTML = `${topbar('KK Fitness', more)}
      <div class="empty">
        <h2>No check-ins yet</h2>
        <p>Add your monthly photos (side, front, flexed front) and your weight.</p>
        <div class="stack">
          <button class="btn primary" data-act="new">Add a check-in</button>
          <button class="btn" data-act="import">Import past photos</button>
          <button class="btn ghost" data-act="demo">Try it with demo photos</button>
        </div>
      </div>`;
    return;
  }
  const ws = S.checkins.filter((c) => c.weight != null);
  let summary = '';
  if (ws.length) {
    const first = ws[0], last = ws[ws.length - 1];
    summary = `<section class="summary">
      <div><div class="label">Current</div><div class="big num">${fmtKg(last.weight)}<span class="unit">kg</span></div></div>
      <div class="right"><div class="label">Since ${fmtShort(first.date)}</div><div class="mid num">${ws.length > 1 ? `${fmtDelta(last.weight - first.weight)}<span class="unit">kg</span>` : '—'}</div></div>
      ${ws.length > 1 ? spark(ws) : ''}
    </section>`;
  }
  const items = [...S.checkins].reverse().map((c) => {
    const idx = S.checkins.indexOf(c);
    const prev = prevWeight(idx);
    const d = c.weight != null && prev != null ? `<div class="delta">${fmtDelta(c.weight - prev)} kg</div>` : '';
    const w = c.weight != null ? `${fmtKg(c.weight)}<span class="unit">kg</span>${d}` : '<span class="missing">Add weight</span>';
    return `<li class="card" data-act="edit" data-id="${c.id}">
      <div class="card-h">
        <div><div class="month">${fmtMonth(c.date)}${c.demo ? '<span class="demo-tag">DEMO</span>' : ''}</div><div class="day">${fmtDay(c.date)}</div></div>
        <div class="w num">${w}</div>
      </div>
      ${measureChips(c, idx)}
      <div class="thumbs">${POSES.map((p) => (c.photos[p.k] ? frame(c.photos[p.k]) : `<div class="frame empty-slot"><span>${p.l}</span></div>`)).join('')}</div>
    </li>`;
  }).join('');
  app.innerHTML = `${topbar('KK Fitness', more)}${summary}<ul class="list">${items}</ul>
    <button class="fab" data-act="new" aria-label="New check-in">${ICON.plus}</button>`;
}

/* ---------- check-in editor ---------- */
function openEditor(id) {
  preload();
  const orig = id ? S.checkins.find((c) => c.id === id) : null;
  const d = {
    id: orig ? orig.id : uid(),
    date: orig ? orig.date : todayISO(),
    weight: orig ? orig.weight : null,
    photos: { ...(orig ? orig.photos : {}) },
    demo: orig ? orig.demo : undefined,
  };
  let dateTouched = !!orig;
  const busy = new Set();
  const { el, close } = openSheet(
    `<div class="sheet-h"><button data-x="cancel">Cancel</button><div class="t">${orig ? 'Edit check-in' : 'New check-in'}</div><button data-x="save" class="strong">Save</button></div>
     <label class="field"><span>Date</span><input type="date" name="date" value="${d.date}" max="${todayISO()}"></label>
     <label class="field"><span>Weight</span><span class="kg"><input name="weight" inputmode="decimal" placeholder="0.0" autocomplete="off" value="${d.weight != null ? d.weight : ''}"><span>kg</span></span></label>
     <div class="mlist"></div>
     <button class="link" data-x="addfield">+ Add measurement</button>
     <div class="slots"></div>
     <p class="note">Photos are lined up automatically by detecting your shoulders and hips. You can fine-tune it in Compare → Overlay → Align.</p>
     ${orig ? '<button class="btn danger" data-x="delete" style="width:100%">Delete check-in</button>' : ''}`,
    { full: true, dismiss: false }
  );
  const slots = $('.slots', el);
  const dateIn = $('[name=date]', el), wIn = $('[name=weight]', el);
  const mlist = $('.mlist', el);
  const mv = { ...((orig && orig.measures) || {}) };
  const syncM = () => el.querySelectorAll('[data-m]').forEach((i) => { mv[i.dataset.m] = i.value; });
  function drawM() {
    syncM();
    mlist.innerHTML = S.fields.map((f) => `<label class="field"><span>${esc(f.name)}</span><span class="kg"><input data-m="${f.id}" inputmode="decimal" placeholder="—" autocomplete="off" value="${mv[f.id] != null ? esc(mv[f.id]) : ''}"><span>${esc(f.unit)}</span></span></label>`).join('');
  }
  drawM();
  dateIn.addEventListener('change', () => { dateTouched = true; d.date = dateIn.value; });

  function draw() {
    slots.innerHTML = POSES.map((p) => {
      const pid = d.photos[p.k];
      let inner;
      if (busy.has(p.k)) inner = `<div class="frame add busy"><span class="busy-l">Aligning…</span></div>`;
      else if (pid) inner = frame(pid);
      else inner = `<div class="frame add">+</div>`;
      return `<div class="slot" data-pose="${p.k}">${inner}<div class="slot-l">${p.l}</div></div>`;
    }).join('');
  }
  draw();

  async function addTo(pose) {
    const [file] = await pickFiles();
    if (!file) return;
    busy.add(pose); draw();
    try {
      const { rec } = await photoFromFile(file);
      d.photos[pose] = rec.id;
      if (!dateTouched && rec.taken) { d.date = isoOf(new Date(rec.taken)); dateIn.value = d.date; }
      if (!rec.auto) toast('Couldn’t detect a body, so this photo is centred instead. You can align it by hand in Compare.', 4200);
    } catch (e) {
      console.error(e);
      toast('Couldn’t read that photo.');
    }
    busy.delete(pose); draw();
  }

  slots.addEventListener('click', (e) => {
    const s = e.target.closest('.slot');
    if (!s || busy.has(s.dataset.pose)) return;
    const pose = s.dataset.pose;
    if (!d.photos[pose]) { addTo(pose); return; }
    const others = POSES.filter((p) => p.k !== pose);
    actions(poseLabel(pose), [
      { label: 'Replace photo', run: () => addTo(pose) },
      ...others.map((o) => ({
        label: `Move to ${o.l}`,
        run: () => { const tmp = d.photos[o.k]; d.photos[o.k] = d.photos[pose]; d.photos[pose] = tmp; if (!tmp) delete d.photos[pose]; draw(); },
      })),
      { label: 'Remove photo', danger: true, run: () => { delete d.photos[pose]; draw(); } },
    ]);
  });

  el.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    if (x.dataset.x === 'addfield') {
      fieldForm(null, drawM);
    } else if (x.dataset.x === 'cancel') {
      close(); await gc();
    } else if (x.dataset.x === 'save') {
      if (busy.size) { toast('Still aligning a photo…'); return; }
      const raw = wIn.value.trim().replace(',', '.');
      let weight = null;
      if (raw) {
        weight = parseFloat(raw);
        if (!isFinite(weight) || weight < 20 || weight > 400) { toast('Enter weight in kg, e.g. 78.4'); return; }
        weight = Math.round(weight * 10) / 10;
      }
      if (!dateIn.value) { toast('Pick a date'); return; }
      syncM();
      const measures = {};
      for (const f of S.fields) {
        const v = parseNum(mv[f.id]);
        if (Number.isNaN(v)) { toast(`Check the ${f.name} value`); return; }
        if (v != null) measures[f.id] = v;
      }
      if (weight == null && !Object.keys(measures).length && !Object.values(d.photos).some(Boolean)) { toast('Add a photo, weight or measurement'); return; }
      const c = { id: d.id, date: dateIn.value, weight, photos: d.photos, measures };
      if (d.demo) c.demo = true;
      await saveCheckin(c);
      close(); await gc(); render();
    } else if (x.dataset.x === 'delete') {
      if (!confirm('Delete this check-in and its photos?')) return;
      await del('checkins', d.id);
      S.checkins = S.checkins.filter((c) => c.id !== d.id);
      close(); await gc(); render();
    }
  });
}

/* ---------- bulk import ---------- */
async function bulkImport() {
  preload();
  const files = await pickFiles({ multiple: true });
  if (!files.length) return;
  const recs = [];
  for (let i = 0; i < files.length; i++) {
    toast(`Importing and aligning ${i + 1} of ${files.length}…`, 0);
    try {
      const { rec, pose } = await photoFromFile(files[i]);
      recs.push({ rec, pose, t: rec.taken ?? files[i].lastModified ?? Date.now() });
    } catch (e) { console.error(e); }
  }
  recs.sort((a, b) => a.t - b.t);
  // group photos taken on the same day into one check-in
  const groups = [];
  for (const r of recs) {
    const day = isoOf(new Date(r.t));
    let g = groups[groups.length - 1];
    if (!g || g.day !== day || g.items.length >= 3) { g = { day, items: [] }; groups.push(g); }
    g.items.push(r);
  }
  for (const g of groups) {
    const photos = {};
    for (const r of g.items) if (r.pose && !photos[r.pose]) photos[r.pose] = r.rec.id;
    for (const r of g.items) {
      if (Object.values(photos).includes(r.rec.id)) continue;
      const free = POSES.find((p) => !photos[p.k]);
      if (free) photos[free.k] = r.rec.id;
    }
    await saveCheckin({ id: uid(), date: g.day, weight: null, photos });
  }
  await gc();
  render();
  toast(`Added ${groups.length} check-in${groups.length === 1 ? '' : 's'}. Tap each to check poses and add the weight.`, 5000);
}

/* ---------- compare ---------- */
const poseList = (pose) => S.checkins.filter((c) => c.photos[pose]);

function renderCompare() {
  const list = poseList(S.pose);
  let html = topbar('Compare') + poseSeg(S.pose, 'pose');
  if (list.length < 2) {
    app.innerHTML = html + `<div class="empty"><h2>Not enough photos</h2><p>You need at least two check-ins with a ${poseLabel(S.pose).toLowerCase()} photo to compare.</p></div>`;
    return;
  }
  const C = S.cmp;
  if (!list.find((c) => c.id === C.a)) C.a = list[0].id;
  if (!list.find((c) => c.id === C.b) || C.b === C.a) C.b = list[list.length - 1].id === C.a ? list[0].id : list[list.length - 1].id;
  const A = list.find((c) => c.id === C.a), B = list.find((c) => c.id === C.b);
  const pa = A.photos[S.pose], pb = B.photos[S.pose];
  const tag = (c, label) => `${label} · ${fmtShort(c.date)}${c.weight != null ? ` <span class="muted">${fmtKg(c.weight)} kg</span>` : ''}`;

  if (C.mode === 'sbs') {
    html += `<div class="sbs"><div class="frame" style="${aspectOf(pa)}">${imgTag(pa)}</div><div class="frame" style="${aspectOf(pa)}">${imgTag(pb, pa)}</div></div>`;
  } else {
    html += `<div class="stage ${C.align ? 'align-on' : ''}" id="stage">
      <div class="frame" id="ov" style="${aspectOf(pa)}">
        <div class="layer">${imgTag(pa)}</div>
        <div class="layer" id="topL" style="opacity:${C.align ? 0.5 : C.opacity}">${imgTag(pb, pa)}</div>
        <div class="badge" id="badge">${tag(B, 'After')}</div>
      </div>
    </div>`;
  }

  const delta = A.weight != null && B.weight != null
    ? `<b class="num">${fmtDelta(B.weight - A.weight)} kg</b><span>${spanText(A.date, B.date)}</span>`
    : `<span>${spanText(A.date, B.date)}</span>`;
  html += `<div class="pickers">
    <button class="pick" data-act="pick" data-v="a"><div class="label">Before</div><div class="v">${fmtShort(A.date)}</div><div class="k num">${fmtKg(A.weight)} kg</div></button>
    <div class="change">${delta}</div>
    <button class="pick" data-act="pick" data-v="b"><div class="label">After</div><div class="v">${fmtShort(B.date)}</div><div class="k num">${fmtKg(B.weight)} kg</div></button>
  </div>`;

  const ma = A.measures || {}, mb = B.measures || {};
  const md = S.fields.filter((f) => ma[f.id] != null && mb[f.id] != null)
    .map((f) => `<span class="mchip">${esc(f.name)} <b class="num">${fmtDelta(mb[f.id] - ma[f.id])}</b>${f.unit ? ' ' + esc(f.unit) : ''}</span>`);
  if (md.length) html += `<div class="mchips cmp">${md.join('')}</div>`;

  const modeSeg = `<div class="seg sub mini">
    <button class="${C.mode === 'overlay' ? 'on' : ''}" data-act="mode" data-v="overlay">Overlay</button>
    <button class="${C.mode === 'sbs' ? 'on' : ''}" data-act="mode" data-v="sbs">Side by side</button>
  </div>`;
  if (C.mode === 'sbs') {
    html += `<div class="tools">${modeSeg}</div>`;
  } else if (C.align) {
    html += `<div class="hint">Drag to move · pinch to resize the After photo</div>
      <div class="tools">
        <button class="btn small" data-act="zoom" data-v="0.98">−</button>
        <button class="btn small" data-act="zoom" data-v="1.02">+</button>
        <button class="btn small" data-act="auto">Auto</button>
        <button class="btn small" data-act="reset">Reset</button>
        <button class="btn small primary" data-act="align">Done</button>
      </div>`;
  } else {
    html += `<div class="ctrl"><span class="lbl">After opacity</span><input type="range" id="op" min="0" max="1" step="0.01" value="${C.opacity}"></div>
      <div class="tools">${modeSeg}
        <button class="btn small" data-act="swap" aria-label="Swap">${ICON.swap}</button>
        <button class="btn small" data-act="align">Align</button>
      </div>
      <div class="hint">Hold the photo to see Before</div>`;
  }
  app.innerHTML = html;
  if (C.mode === 'overlay') bindStage(A, B, pa, pb, tag);
}

function bindStage(A, B, pa, pb, tag) {
  const stage = $('#stage'), topL = $('#topL'), badge = $('#badge'), ov = $('#ov');
  const op = $('#op');
  if (op) op.addEventListener('input', () => { S.cmp.opacity = +op.value; topL.style.opacity = op.value; });
  stage.addEventListener('gesturestart', (e) => e.preventDefault());
  stage.addEventListener('contextmenu', (e) => e.preventDefault());

  if (!S.cmp.align) {
    const hide = (e) => { e.preventDefault(); topL.style.visibility = 'hidden'; badge.innerHTML = tag(A, 'Before'); };
    const show = () => { topL.style.visibility = ''; badge.innerHTML = tag(B, 'After'); };
    stage.addEventListener('pointerdown', hide);
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => stage.addEventListener(ev, show));
    return;
  }

  // align mode: drag / pinch the top photo
  const photo = S.photos.get(pb), ref = S.photos.get(pa);
  const img = $('img', topL);
  const a = placed(pb, pa);
  const apply = () => { img.setAttribute('style', imgStyle(a)); };
  const pts = new Map();
  let saveT;
  const save = () => {
    clearTimeout(saveT);
    saveT = setTimeout(async () => { setPlaced(a, photo, ref); photo.auto = false; await savePlace(photo); }, 250);
  };
  stage._zoom = (f) => {
    const cx = 0.5, cy = 0.5;
    const R = ov.getBoundingClientRect();
    const lpx = a.l * R.width, tpx = a.t * R.height;
    a.w *= f;
    a.l = (cx * R.width - (cx * R.width - lpx) * f) / R.width;
    a.t = (cy * R.height - (cy * R.height - tpx) * f) / R.height;
    apply(); save();
  };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const R = ov.getBoundingClientRect();
    const prev = [...pts.values()].map((p) => ({ ...p }));
    const prevMid = midOf(prev), prevDist = distOf(prev);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const now = [...pts.values()];
    const m = midOf(now), dd = distOf(now);
    let lpx = a.l * R.width, tpx = a.t * R.height;
    if (now.length >= 2 && prevDist > 0) {
      const f = dd / prevDist;
      const cx = prevMid.x - R.left, cy = prevMid.y - R.top;
      a.w *= f;
      lpx = cx - (cx - lpx) * f;
      tpx = cy - (cy - tpx) * f;
    }
    lpx += m.x - prevMid.x;
    tpx += m.y - prevMid.y;
    a.l = lpx / R.width; a.t = tpx / R.height;
    apply(); save();
  });
  const up = (e) => { pts.delete(e.pointerId); };
  stage.addEventListener('pointerup', up);
  stage.addEventListener('pointercancel', up);
  stage.addEventListener('wheel', (e) => { e.preventDefault(); stage._zoom(e.deltaY < 0 ? 1.02 : 0.98); }, { passive: false });
}
const midOf = (p) => ({ x: p.reduce((s, q) => s + q.x, 0) / p.length, y: p.reduce((s, q) => s + q.y, 0) / p.length });
const distOf = (p) => (p.length < 2 ? 0 : Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y));

async function realign(photo) {
  const bmp = await createImageBitmap(photo.blob);
  const c = scaleTo(bmp, 1600);
  const r = await autoAlign(c, c.width, c.height);
  if (!r) return false;
  Object.assign(photo, r.body);
  photo.auto = true;
  await savePlace(photo);
  return true;
}

function openPicker(which) {
  const list = poseList(S.pose);
  const cur = S.cmp[which];
  const { el, close } = openSheet(
    `<div class="sheet-h"><button data-x="close">Close</button><div class="t">${which === 'a' ? 'Before' : 'After'}</div><span style="min-width:60px"></span></div>
     <div class="grid3">${[...list].reverse().map((c) => `<div class="it ${c.id === cur ? 'on' : ''}" data-id="${c.id}">${frame(c.photos[S.pose])}<div class="m">${fmtShort(c.date)}</div><div class="k num">${fmtKg(c.weight)} kg</div></div>`).join('')}</div>`
  );
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-x]')) { close(); return; }
    const it = e.target.closest('.it');
    if (!it) return;
    const other = which === 'a' ? 'b' : 'a';
    if (it.dataset.id === S.cmp[other]) S.cmp[other] = S.cmp[which];
    S.cmp[which] = it.dataset.id;
    close(); render();
  });
}

/* ---------- timelapse ---------- */
const FRAME_MS = 700, LAST_MS = 1800;
function stopTimelapse() { clearTimeout(S.tl.timer); S.tl.timer = null; }

function renderTimelapse() {
  stopTimelapse();
  const list = poseList(S.tl.pose);
  let html = topbar('Timelapse') + poseSeg(S.tl.pose, 'tlpose');
  if (list.length < 2) {
    app.innerHTML = html + `<div class="empty"><h2>Not enough photos</h2><p>The timelapse needs at least two check-ins with a ${poseLabel(S.tl.pose).toLowerCase()} photo.</p></div>`;
    return;
  }
  if (S.tl.i >= list.length) S.tl.i = 0;
  html += `<div class="stage"><div class="frame tl" id="tl" style="${aspectOf(list[0].photos[S.tl.pose])}"><div class="layer" id="l0"></div><div class="layer" id="l1"></div>
    <div class="cap"><div class="cap-d" id="capd"></div><div class="cap-w num" id="capw"></div></div></div></div>
    <div class="tl-bar">
      <button class="play" data-act="playpause" aria-label="Play or pause">${S.tl.playing ? ICON.pause : ICON.play}</button>
      <input type="range" id="scrub" min="0" max="${list.length - 1}" step="1" value="${S.tl.i}" style="flex:1">
      <span class="counter num" id="cnt"></span>
    </div>
    <div class="hint">Tap the photo to pause</div>`;
  app.innerHTML = html;
  list.forEach((c) => { const im = new Image(); im.src = url(c.photos[S.tl.pose]); });
  const scrub = $('#scrub');
  scrub.addEventListener('input', () => { S.tl.playing = false; stopTimelapse(); updatePlayBtn(); tlShow(+scrub.value); });
  $('#tl').addEventListener('click', () => toggleTimelapse());
  tlShow(S.tl.i);
  if (S.tl.playing) tlSchedule();
}
function tlShow(i) {
  const list = poseList(S.tl.pose);
  const c = list[i];
  if (!c) return;
  S.tl.i = i;
  S.tl.layer ^= 1;
  const L = $('#l' + S.tl.layer), O = $('#l' + (S.tl.layer ^ 1));
  if (!L) return;
  L.innerHTML = imgTag(c.photos[S.tl.pose], list[0].photos[S.tl.pose]);
  L.classList.add('show');
  O.classList.remove('show');
  $('#capd').textContent = fmtShort(c.date);
  $('#capw').innerHTML = c.weight != null ? `${fmtKg(c.weight)}<span class="unit">kg</span>` : '';
  $('#cnt').textContent = `${i + 1}/${list.length}`;
  $('#scrub').value = i;
}
function tlSchedule() {
  const n = poseList(S.tl.pose).length;
  S.tl.timer = setTimeout(() => {
    tlShow((S.tl.i + 1) % n);
    tlSchedule();
  }, S.tl.i === n - 1 ? LAST_MS : FRAME_MS);
}
function updatePlayBtn() { const b = $('.play'); if (b) b.innerHTML = S.tl.playing ? ICON.pause : ICON.play; }
function toggleTimelapse() {
  S.tl.playing = !S.tl.playing;
  stopTimelapse();
  if (S.tl.playing) {
    const n = poseList(S.tl.pose).length;
    if (S.tl.i === n - 1) tlShow(0);
    tlSchedule();
  }
  updatePlayBtn();
}

/* ---------- settings, backup ---------- */
function openSettings() {
  const hasDemo = S.checkins.some((c) => c.demo);
  const { el, close } = openSheet(
    `<div class="sheet-h"><span style="min-width:60px"></span><div class="t">Settings</div><button data-x="close">Done</button></div>
     <div class="group-t">Photos</div>
     <div class="menu">
       <button data-x="import">Import past photos</button>
       <button data-x="realign">Re-run auto-align on all photos</button>
       <button data-x="demo">${hasDemo ? 'Remove demo photos' : 'Add demo photos'}</button>
     </div>
     <div class="group-t">Measurements</div>
     <div class="menu">
       <button data-x="fields">Edit measurements <span class="muted">${S.fields.length ? S.fields.map((f) => esc(f.name)).join(', ') : 'none yet'}</span></button>
     </div>
     <div class="group-t">Backup</div>
     <div class="menu">
       <button data-x="backup">Back up everything <span class="muted">to Files / Drive</span></button>
       <button data-x="restore">Restore from backup</button>
     </div>
     <p class="note">Your photos and weights are stored only on this phone, inside this app. Nothing is uploaded. Make a backup every few months and keep it in Files or Google Drive.</p>
     <div class="menu"><button class="danger" data-x="wipe">Delete all data</button></div>`
  );
  el.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    const k = x.dataset.x;
    if (k === 'close') close();
    else if (k === 'import') { close(); bulkImport(); }
    else if (k === 'fields') { close(); openFields(); }
    else if (k === 'demo') { close(); hasDemo ? removeDemo() : addDemo(); }
    else if (k === 'realign') { close(); realignAll(); }
    else if (k === 'backup') { close(); backup(); }
    else if (k === 'restore') { close(); restore(); }
    else if (k === 'wipe') {
      if (!confirm('Delete all check-ins and photos from this phone? This cannot be undone.')) return;
      await clear('checkins'); await clear('photos'); await clear('meta'); await clear('place');
      [...urls.keys()].forEach(dropUrl);
      S.checkins = []; S.photos = new Map(); S.fields = [];
      close(); render();
    }
  });
}

const PRESETS = [['Waist', 'cm'], ['Chest', 'cm'], ['Hips', 'cm'], ['Biceps', 'cm'], ['Thigh', 'cm'], ['Calf', 'cm'], ['Neck', 'cm'], ['Body fat', '%']];

function openFields() {
  const { el, close } = openSheet(
    `<div class="sheet-h"><span style="min-width:60px"></span><div class="t">Measurements</div><button data-x="close">Done</button></div>
     <div class="flist"></div>
     <button class="btn" data-x="add" style="width:100%;margin-top:10px">Add measurement</button>
     <p class="note">All measurements are optional: leave any of them empty on a check-in. Tap one to rename it, change its unit, move it up or delete it.</p>`
  );
  const flist = $('.flist', el);
  const draw = () => {
    flist.innerHTML = S.fields.length
      ? `<div class="menu">${S.fields.map((f) => `<button data-f="${f.id}">${esc(f.name)} <span class="muted">${esc(f.unit)}</span></button>`).join('')}</div>`
      : '<p class="note">No measurements yet. Add waist, biceps or anything else you track.</p>';
  };
  draw();
  el.addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]'), fb = e.target.closest('[data-f]');
    if (x && x.dataset.x === 'close') { close(); render(); return; }
    if (x && x.dataset.x === 'add') { fieldForm(null, draw); return; }
    if (!fb) return;
    const f = S.fields.find((q) => q.id === fb.dataset.f);
    const i = S.fields.indexOf(f);
    actions(esc(f.name), [
      { label: 'Rename or change unit', run: () => fieldForm(f, draw) },
      ...(i > 0 ? [{ label: 'Move up', run: async () => { S.fields.splice(i, 1); S.fields.splice(i - 1, 0, f); await saveFields(); draw(); } }] : []),
      { label: 'Delete', danger: true, run: async () => {
        if (!confirm(`Delete “${f.name}” and its values from all check-ins?`)) return;
        S.fields = S.fields.filter((q) => q !== f);
        await saveFields();
        for (const c of S.checkins) if (c.measures && c.measures[f.id] != null) { delete c.measures[f.id]; await put('checkins', c); }
        draw();
      } },
    ]);
  });
}

function fieldForm(f, done) {
  const free = PRESETS.filter(([n]) => !S.fields.some((q) => q.name.toLowerCase() === n.toLowerCase()));
  const { el, close } = openSheet(
    `<div class="sheet-h"><button data-x="cancel">Cancel</button><div class="t">${f ? 'Edit measurement' : 'New measurement'}</div><button data-x="save" class="strong">Save</button></div>
     <label class="field"><span>Name</span><input name="fname" placeholder="e.g. Waist" value="${f ? esc(f.name) : ''}" autocomplete="off" maxlength="24"></label>
     <label class="field"><span>Unit</span><input name="funit" placeholder="cm" value="${f ? esc(f.unit) : 'cm'}" autocomplete="off" maxlength="8"></label>
     ${!f && free.length ? `<div class="group-t">Suggestions</div><div class="chips">${free.map(([n, u]) => `<button class="chip" data-n="${n}" data-u="${u}">${n}</button>`).join('')}</div>` : ''}`,
    { dismiss: false }
  );
  el.addEventListener('click', async (e) => {
    const chip = e.target.closest('.chip');
    if (chip) { $('[name=fname]', el).value = chip.dataset.n; $('[name=funit]', el).value = chip.dataset.u; return; }
    const x = e.target.closest('[data-x]');
    if (!x) return;
    if (x.dataset.x === 'cancel') { close(); return; }
    const name = $('[name=fname]', el).value.trim(), unit = $('[name=funit]', el).value.trim();
    if (!name) { toast('Give it a name'); return; }
    if (S.fields.some((q) => q !== f && q.name.toLowerCase() === name.toLowerCase())) { toast('You already have that one'); return; }
    if (f) { f.name = name; f.unit = unit; } else S.fields.push({ id: uid(), name, unit });
    await saveFields();
    close();
    if (done) done();
  });
}

async function realignAll() {
  const ids = S.checkins.filter((c) => !c.demo).flatMap((c) => Object.values(c.photos).filter(Boolean));
  if (!ids.length) { toast('No photos to align.'); return; }
  let ok = 0;
  for (let i = 0; i < ids.length; i++) {
    toast(`Aligning ${i + 1} of ${ids.length}…`, 0);
    try { if (await realign(S.photos.get(ids[i]))) ok++; } catch (e) { console.warn(e); toast('Auto-align needs an internet connection the first time.'); return; }
  }
  render();
  toast(`Aligned ${ok} of ${ids.length} photos.`);
}

const blobToB64 = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1]); r.onerror = () => res(null); r.readAsDataURL(b); });
const b64ToBlob = async (s) => (await fetch('data:image/jpeg;base64,' + s)).blob();

async function backup() {
  toast('Preparing backup…', 0);
  const photos = [];
  for (const p of S.photos.values()) {
    const data = await blobToB64(p.blob);
    if (data) photos.push({ id: p.id, w: p.w, h: p.h, c: p.c, T: p.T, auto: p.auto, taken: p.taken || null, data });
  }
  const json = JSON.stringify({ app: 'progress-photos', v: 1, exported: new Date().toISOString(), checkins: S.checkins, fields: S.fields, photos });
  const name = `kk-fitness-backup-${todayISO()}.json`;
  const file = new File([json], name, { type: 'application/json' });
  $('#toast').hidden = true;
  const mb = (file.size / 1048576).toFixed(1);
  // sharing must start from a tap, so offer a button once the file is ready
  const { el, close } = openSheet(
    `<div class="actions"><div class="t">Backup ready · ${S.checkins.length} check-ins · ${mb} MB</div>
     <button class="btn primary" data-x="save">Save backup file</button>
     <button class="btn ghost" data-x="close">Cancel</button></div>`
  );
  el.addEventListener('click', (e) => {
    const x = e.target.closest('[data-x]');
    if (!x) return;
    close();
    if (x.dataset.x !== 'save') return;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      navigator.share({ files: [file] }).catch(() => {});
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(file);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }
  });
}

async function restore() {
  const [file] = await pickFiles({ accept: '.json,application/json' });
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { data = null; }
  if (!data || data.app !== 'progress-photos') { toast('That isn’t a KK Fitness backup file.'); return; }
  const when = data.exported ? new Date(data.exported).toLocaleDateString('en-GB') : 'unknown date';
  if (!confirm(`Replace everything on this phone with the backup from ${when} (${data.checkins.length} check-ins)?`)) return;
  toast('Restoring…', 0);
  await clear('checkins'); await clear('photos'); await clear('place');
  [...urls.keys()].forEach(dropUrl);
  S.photos = new Map();
  for (const p of data.photos) {
    if (!p.data) continue;
    const blob = await b64ToBlob(p.data);
    const bmp = await createImageBitmap(blob);
    const thumb = await toBlob(scaleTo(bmp, 420), 0.8);
    const rec = { id: p.id, blob, thumb, w: p.w, h: p.h, c: p.c, T: p.T, align: p.align, auto: p.auto, taken: p.taken };
    migratePhoto(rec);
    await put('photos', rec);
    await savePlace(rec);
    S.photos.set(rec.id, rec);
  }
  await clear('meta');
  S.fields = data.fields || [];
  await saveFields();
  for (const c of data.checkins) await put('checkins', c);
  S.checkins = data.checkins.sort(byDate);
  render();
  toast('Backup restored.');
}

/* ---------- demo data (drawn figures, for trying the app) ---------- */
function drawFigure(pose, prog, jitter) {
  const W = 1200, H = 1600;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const g = c.getContext('2d');
  const wall = g.createLinearGradient(0, 0, 0, H);
  wall.addColorStop(0, '#3a3a3c'); wall.addColorStop(1, '#2a2a2b');
  g.fillStyle = wall; g.fillRect(0, 0, W, H);
  g.fillStyle = '#1f1f20'; g.fillRect(0, H * 0.86, W, H * 0.14);
  const s = jitter.s, cx = W / 2 + jitter.x, floor = H * 0.9 + jitter.y;
  const top = floor - 1250 * s;
  const Y = (v) => top + v * s, X = (v) => cx + v * s;
  const skin = '#cfd3d6', shorts = '#141416';
  const waist = 150 - prog * 34, belly = 70 - prog * 45, chest = 205 + prog * 12, arm = 44 + prog * 9;
  g.lineCap = 'round'; g.lineJoin = 'round';
  g.fillStyle = skin; g.strokeStyle = skin;
  const limb = (pts, w) => { g.lineWidth = w * s; g.beginPath(); g.moveTo(X(pts[0][0]), Y(pts[0][1])); pts.slice(1).forEach((p) => g.lineTo(X(p[0]), Y(p[1]))); g.stroke(); };
  if (pose === 'side') {
    limb([[0, 640], [10, 940], [0, 1240]], 95);
    g.beginPath();
    g.moveTo(X(-60), Y(230)); g.lineTo(X(70), Y(230));
    g.quadraticCurveTo(X(95 + prog * 10), Y(330), X(70), Y(430));
    g.quadraticCurveTo(X(70 + belly), Y(540), X(60), Y(660));
    g.lineTo(X(-75), Y(660)); g.quadraticCurveTo(X(-90), Y(420), X(-60), Y(230));
    g.fill();
    limb([[5, 250], [15, 450], [25, 640]], arm + 4);
    g.beginPath(); g.arc(X(5), Y(110), 85 * s, 0, Math.PI * 2); g.fill();
    g.fillStyle = shorts; g.fillRect(X(-80), Y(600), 150 * s, 200 * s);
  } else {
    limb([[-70, 650], [-80, 950], [-85, 1240]], 92);
    limb([[70, 650], [80, 950], [85, 1240]], 92);
    g.beginPath();
    g.moveTo(X(-chest), Y(240)); g.lineTo(X(chest), Y(240));
    g.quadraticCurveTo(X(chest - 20), Y(400), X(waist), Y(530));
    g.lineTo(X(165), Y(660)); g.lineTo(X(-165), Y(660)); g.lineTo(X(-waist), Y(530));
    g.quadraticCurveTo(X(-chest + 20), Y(400), X(-chest), Y(240));
    g.fill();
    if (pose === 'flexed') {
      limb([[-chest + 15, 260], [-chest - 120, 270], [-chest - 110, 90]], arm + 14);
      limb([[chest - 15, 260], [chest + 120, 270], [chest + 110, 90]], arm + 14);
    } else {
      limb([[-chest + 15, 260], [-chest - 15, 460], [-chest - 5, 650]], arm);
      limb([[chest - 15, 260], [chest + 15, 460], [chest + 5, 650]], arm);
    }
    g.fillRect(X(-40), Y(170), 80 * s, 80 * s);
    g.beginPath(); g.arc(X(0), Y(110), 85 * s, 0, Math.PI * 2); g.fill();
    g.fillStyle = shorts; g.fillRect(X(-170), Y(600), 340 * s, 200 * s);
  }
  return { canvas: c, sm: { x: cx, y: Y(240) }, hm: { x: cx, y: Y(650) } };
}

async function addDemo() {
  toast('Adding demo photos…', 0);
  const months = 6;
  const start = new Date();
  start.setDate(1);
  start.setMonth(start.getMonth() - months);
  for (let m = 0; m < months; m++) {
    const d = new Date(start.getFullYear(), start.getMonth() + m, 3 + (m % 3));
    const photos = {};
    for (const p of POSES) {
      const j = { s: 0.88 + Math.random() * 0.2, x: (Math.random() - 0.5) * 140, y: (Math.random() - 0.5) * 60 };
      const f = drawFigure(p.k, m / (months - 1), j);
      const { rec } = await makePhoto(f.canvas, { body: bodyFromPoints(f.sm, f.hm) });
      await put('photos', rec);
      await savePlace(rec);
      S.photos.set(rec.id, rec);
      photos[p.k] = rec.id;
    }
    const weight = Math.round((86.2 - m * 1.35 + (Math.random() - 0.5) * 0.8) * 10) / 10;
    await saveCheckin({ id: uid(), date: isoOf(d), weight, photos, demo: true });
  }
  render();
  toast('Demo added. Remove it later from Settings.');
}
async function removeDemo() {
  for (const c of S.checkins.filter((x) => x.demo)) await del('checkins', c.id);
  S.checkins = S.checkins.filter((c) => !c.demo);
  await gc();
  render();
  toast('Demo photos removed.');
}

/* ---------- events ---------- */
app.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act, v = b.dataset.v;
  if (act === 'new') openEditor();
  else if (act === 'edit') openEditor(b.dataset.id);
  else if (act === 'settings') openSettings();
  else if (act === 'import') bulkImport();
  else if (act === 'demo') addDemo();
  else if (act === 'pose') { S.pose = v; S.cmp.align = false; render(); }
  else if (act === 'mode') { S.cmp.mode = v; S.cmp.align = false; render(); }
  else if (act === 'pick') openPicker(v);
  else if (act === 'swap') { [S.cmp.a, S.cmp.b] = [S.cmp.b, S.cmp.a]; render(); }
  else if (act === 'align') { S.cmp.align = !S.cmp.align; render(); }
  else if (act === 'zoom') { const st = $('#stage'); st && st._zoom && st._zoom(+v); }
  else if (act === 'reset' || act === 'auto') {
    const A = S.checkins.find((c) => c.id === S.cmp.a);
    const B = S.checkins.find((c) => c.id === S.cmp.b);
    const photo = B && S.photos.get(B.photos[S.pose]);
    const ref = A && S.photos.get(A.photos[S.pose]);
    if (!photo || !ref) return;
    if (act === 'reset') {
      const s = Math.min(ref.w / photo.w, ref.h / photo.h); // fit inside, centred
      const w = (photo.w * s) / ref.w, hh = (photo.h * s) / ref.h;
      setPlaced({ w, l: (1 - w) / 2, t: (1 - hh) / 2 }, photo, ref);
      photo.auto = false;
      await savePlace(photo);
    } else {
      toast('Detecting body…', 0);
      try {
        const ok = await realign(photo);
        toast(ok ? 'Aligned.' : 'Couldn’t find a body in this photo.');
      } catch (err) { toast('Auto-align needs an internet connection the first time.'); }
    }
    render();
  }
  else if (act === 'tlpose') { S.tl.pose = v; S.tl.i = 0; S.tl.playing = true; render(); }
  else if (act === 'playpause') toggleTimelapse();
  else if (act === 'bw') { setBW(!S.bw); toast(S.bw ? 'Black & white on' : 'Black & white off', 1200); }
});

/* ---------- start ---------- */
(async () => {
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) { /* optional */ }
  document.body.classList.toggle('bw', S.bw);
  await load();
  render();
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
