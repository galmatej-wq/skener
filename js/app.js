import {
  loadCV, detectDocument, defaultCorners, fullCorners, orderCorners, isConvexQuad,
  warpToMat, applyFilter, matToCanvas, rotateCanvas, scaleCanvas, processPage, FILTERS,
} from './scan.js';
import { saveDoc, getDoc, deleteDoc, listDocs, purgeOld, daysLeft } from './db.js';
import { exportDoc, baseName, formatSize, canShareFiles, shareFiles, downloadFiles, QUALITY } from './export.js';

const $ = (sel) => document.querySelector(sel);
const MAX_SRC = 3000;      // max. strana uloženej fotky (px)
const MAX_OUT = 3000;      // max. strana spracovanej strany (px)

const state = {
  screen: 'home',
  doc: null,
  edit: null,     // { index, src: canvas, corners, rotation, filter, previews }
  queue: [],
  busyEditing: false,
  exportFiles: null,
};

// ---------------- pomocné ----------------

function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
function nextFrame() { return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); }
function canvasToBlob(c, type = 'image/jpeg', q = 0.92) { return new Promise((r) => c.toBlob(r, type, q)); }
function pagesLabel(n) { return n === 1 ? '1 strana' : (n >= 2 && n <= 4 ? `${n} strany` : `${n} strán`); }
function fmtDate(ts) {
  return new Date(ts).toLocaleString('sk-SK', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
function daysLabel(n) { return n === 1 ? '1 deň' : (n >= 2 && n <= 4 ? `${n} dni` : `${n} dní`); }

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

async function busy(text) {
  $('#busyText').textContent = text || 'Spracúvam…';
  $('#busy').hidden = false;
  await nextFrame();
}
function done() { $('#busy').hidden = true; }

async function blobToCanvas(blob, maxDim = Infinity) {
  let bmp;
  try { bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
  catch (_) { bmp = await createImageBitmap(blob); }
  const s = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return c;
}

let cvReady = null;
function ensureCV() {
  if (!cvReady) {
    cvReady = loadCV().then(
      () => { const s = $('#cvStatus'); s.textContent = 'Pripravené'; s.className = 'status ok'; },
      (e) => { const s = $('#cvStatus'); s.textContent = 'Chyba modulu'; s.className = 'status err'; cvReady = null; throw e; },
    );
  }
  return cvReady;
}

// ---------------- navigácia ----------------

function show(name) {
  const map = { home: '#scrHome', crop: '#scrCrop', filter: '#scrFilter', doc: '#scrDoc' };
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  $(map[name]).classList.add('active');
  const wasHome = state.screen === 'home';
  state.screen = name;
  if (wasHome && name !== 'home') history.pushState({ app: 1 }, '');
  if (name === 'crop') cropView.layout();
}

// Tlačidlo Späť v Androide
history.replaceState({ root: 1 }, '');
window.addEventListener('popstate', () => {
  if (!$('#exportSheet').hidden) closeExport();
  else if (!$('#busy').hidden) { /* počas spracovania ignorujeme */ }
  else if (state.screen === 'filter') show('crop');
  else if (state.screen === 'crop') cancelEdit();
  else if (state.screen === 'doc') { goHome(); return; }
  if (state.screen !== 'home') history.pushState({ app: 1 }, '');
});

// ---------------- domov ----------------

const urls = [];
function trackUrl(blob) { const u = URL.createObjectURL(blob); urls.push(u); return u; }
function releaseUrls() { while (urls.length) URL.revokeObjectURL(urls.pop()); }

async function renderHome() {
  releaseUrls();
  const list = $('#docList');
  list.innerHTML = '';
  let docs = [];
  try { docs = await listDocs(); } catch (e) { console.error(e); }
  $('#emptyHint').hidden = docs.length > 0;
  for (const d of docs) {
    const li = document.createElement('li');
    li.className = 'doc-item';
    const img = document.createElement('img');
    if (d.pages[0]) img.src = trackUrl(d.pages[0].thumb);
    img.alt = '';
    const info = document.createElement('div');
    info.className = 'info';
    info.innerHTML = `<div class="name"></div><div class="sub"></div>`;
    info.querySelector('.name').textContent = baseName(d);
    info.querySelector('.sub').textContent = `${pagesLabel(d.pages.length)} · zostáva ${daysLabel(daysLeft(d))}`;
    li.append(img, info);
    li.addEventListener('click', () => openDoc(d.id));
    list.appendChild(li);
  }
}

function goHome() {
  state.doc = null; state.edit = null; state.queue = [];
  if (state.screen !== 'home') {
    show('home');
    // odstránime záznam z histórie, ktorý sme pridali pri odchode z domova
    if (history.state && history.state.app) history.back();
  }
  renderHome();
}

async function openDoc(id) {
  const d = await getDoc(id);
  if (!d) { toast('Dokument už neexistuje'); renderHome(); return; }
  state.doc = d;
  renderDoc();
  show('doc');
}

function newDoc() {
  return { id: uid(), created: Date.now(), updated: Date.now(), pages: [] };
}

// ---------------- vstup fotiek ----------------

function pickCamera() { $('#inCamera').click(); }
function pickGallery() { $('#inGallery').click(); }

function onFiles(e) {
  const files = [...e.target.files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  e.target.value = '';
  if (!files.length) return;
  if (!state.doc) state.doc = newDoc();
  state.queue.push(...files);
  if (!state.edit) nextFromQueue();
}
$('#inCamera').addEventListener('change', onFiles);
$('#inGallery').addEventListener('change', onFiles);

async function nextFromQueue() {
  const file = state.queue.shift();
  if (!file) {
    if (state.doc && state.doc.pages.length) { renderDoc(); show('doc'); } else goHome();
    return;
  }
  await busy('Načítavam fotku…');
  try {
    const src = await blobToCanvas(file, MAX_SRC);
    await ensureCV();
    const found = detectDocument(src);
    state.edit = {
      index: -1, src,
      corners: found || defaultCorners(src.width, src.height),
      rotation: 0,
      filter: localStorage.getItem('lastFilter') || 'color',
    };
    done();
    show('crop');
    cropView.set(state.edit.src, state.edit.corners);
    setHint(found ? 'Dokument nájdený – skontrolujte rohy' : 'Okraje sa nenašli – nastavte rohy ručne', !found);
  } catch (err) {
    console.error(err);
    done();
    toast('Fotku sa nepodarilo načítať');
    state.edit = null;
    nextFromQueue();
  }
}

function cancelEdit() {
  state.edit = null;
  state.queue = [];
  if (state.doc && state.doc.pages.length) { renderDoc(); show('doc'); } else goHome();
}

// ---------------- orezanie ----------------

function setHint(text, warn = false) {
  const h = $('#cropHint');
  h.textContent = text;
  h.classList.toggle('warn', warn);
}

class CropView {
  constructor(wrap, canvas, loupe) {
    this.wrap = wrap; this.canvas = canvas; this.loupe = loupe;
    this.ctx = canvas.getContext('2d');
    this.lctx = loupe.getContext('2d');
    this.src = null; this.corners = null; this.drag = null;
    new ResizeObserver(() => this.layout()).observe(wrap);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
  }
  set(src, corners) { this.src = src; this.corners = corners; this.layout(); }
  layout() {
    if (!this.src) return;
    const dpr = window.devicePixelRatio || 1;
    const cw = this.wrap.clientWidth, ch = this.wrap.clientHeight;
    if (!cw || !ch) return;
    this.canvas.width = Math.round(cw * dpr); this.canvas.height = Math.round(ch * dpr);
    this.dpr = dpr; this.cw = cw; this.ch = ch;
    const pad = 26;
    this.s = Math.min((cw - pad * 2) / this.src.width, (ch - pad * 2) / this.src.height);
    this.ox = (cw - this.src.width * this.s) / 2;
    this.oy = (ch - this.src.height * this.s) / 2;
    this.render();
  }
  toView(p) { return { x: this.ox + p.x * this.s, y: this.oy + p.y * this.s }; }
  toImg(v) { return { x: (v.x - this.ox) / this.s, y: (v.y - this.oy) / this.s }; }
  clamp(p) {
    return { x: Math.max(0, Math.min(this.src.width, p.x)), y: Math.max(0, Math.min(this.src.height, p.y)) };
  }
  mids() {
    return this.corners.map((p, i) => {
      const n = this.corners[(i + 1) % 4];
      return { x: (p.x + n.x) / 2, y: (p.y + n.y) / 2 };
    });
  }
  render() {
    const { ctx, src } = this;
    if (!src || !this.s) return;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.cw, this.ch);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, this.ox, this.oy, src.width * this.s, src.height * this.s);
    const v = this.corners.map((p) => this.toView(p));
    // stmavenie mimo dokumentu
    ctx.beginPath();
    ctx.rect(0, 0, this.cw, this.ch);
    ctx.moveTo(v[0].x, v[0].y); for (let i = 3; i >= 1; i--) ctx.lineTo(v[i].x, v[i].y); ctx.closePath();
    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fill('evenodd');
    // obrys
    const ok = isConvexQuad(this.corners);
    ctx.beginPath();
    ctx.moveTo(v[0].x, v[0].y); for (let i = 1; i < 4; i++) ctx.lineTo(v[i].x, v[i].y); ctx.closePath();
    ctx.lineWidth = 2.5; ctx.strokeStyle = ok ? '#3d8bff' : '#ff6b5b';
    ctx.stroke();
    // úchopy strán
    for (const m of this.mids()) {
      const mv = this.toView(m);
      ctx.beginPath(); ctx.arc(mv.x, mv.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = ok ? '#3d8bff' : '#ff6b5b'; ctx.stroke();
    }
    // úchopy rohov
    v.forEach((p, i) => {
      const active = this.drag && this.drag.type === 'corner' && this.drag.i === i;
      ctx.beginPath(); ctx.arc(p.x, p.y, active ? 15 : 12, 0, Math.PI * 2);
      ctx.fillStyle = active ? 'rgba(61,139,255,0.35)' : 'rgba(255,255,255,0.25)'; ctx.fill();
      ctx.lineWidth = 3; ctx.strokeStyle = ok ? '#3d8bff' : '#ff6b5b'; ctx.stroke();
    });
  }
  pointerPos(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  down(e) {
    if (!this.src) return;
    const pos = this.pointerPos(e);
    let best = null, bestD = Infinity;
    this.corners.forEach((p, i) => {
      const d = Math.hypot(this.toView(p).x - pos.x, this.toView(p).y - pos.y);
      if (d < bestD) { bestD = d; best = { type: 'corner', i }; }
    });
    if (bestD > 34) {
      let mBest = null, mD = Infinity;
      this.mids().forEach((m, i) => {
        const d = Math.hypot(this.toView(m).x - pos.x, this.toView(m).y - pos.y);
        if (d < mD) { mD = d; mBest = { type: 'edge', i }; }
      });
      if (mD <= 30) { best = mBest; bestD = mD; }
      else if (bestD > 64) return;
    }
    e.preventDefault();
    this.canvas.setPointerCapture(e.pointerId);
    if (best.type === 'corner') {
      const cv = this.toView(this.corners[best.i]);
      best.off = { x: cv.x - pos.x, y: cv.y - pos.y };
    } else {
      best.last = this.toImg(pos);
    }
    this.drag = best;
    this.render();
    this.drawLoupe(pos);
  }
  move(e) {
    if (!this.drag) return;
    e.preventDefault();
    const pos = this.pointerPos(e);
    if (this.drag.type === 'corner') {
      const p = this.toImg({ x: pos.x + this.drag.off.x, y: pos.y + this.drag.off.y });
      this.corners[this.drag.i] = this.clamp(p);
    } else {
      const cur = this.toImg(pos);
      let dx = cur.x - this.drag.last.x, dy = cur.y - this.drag.last.y;
      const a = this.drag.i, b = (a + 1) % 4;
      // obmedzenie posunu, aby strana neopustila obrázok
      for (const k of [a, b]) {
        const p = this.corners[k];
        dx = Math.max(-p.x, Math.min(this.src.width - p.x, dx));
        dy = Math.max(-p.y, Math.min(this.src.height - p.y, dy));
      }
      this.corners[a] = { x: this.corners[a].x + dx, y: this.corners[a].y + dy };
      this.corners[b] = { x: this.corners[b].x + dx, y: this.corners[b].y + dy };
      this.drag.last = cur;
    }
    this.render();
    this.drawLoupe(pos);
  }
  up() {
    if (!this.drag) return;
    this.drag = null;
    this.loupe.style.display = 'none';
    this.render();
    if (!isConvexQuad(this.corners)) setHint('Rohy sa krížia – upravte ich', true);
    else setHint('Potiahnite rohy alebo strany na okraje dokumentu');
  }
  drawLoupe(pos) {
    const d = this.drag;
    const focus = d.type === 'corner' ? this.corners[d.i] : this.mids()[d.i];
    const L = this.loupe, ctx = this.lctx;
    const size = L.width;                 // vnútorné px (240)
    const zoom = this.s * 2.5 * (size / 120);  // img px → px lupy
    const sw = size / zoom;
    const sx = focus.x - sw / 2, sy = focus.y - sw / 2;
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, size, size);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(this.src, sx, sy, sw, sw, 0, 0, size, size);
    // obrys v lupe
    const lv = (p) => ({ x: (p.x - sx) * zoom, y: (p.y - sy) * zoom });
    const q = this.corners.map(lv);
    ctx.beginPath(); ctx.moveTo(q[0].x, q[0].y); for (let i = 1; i < 4; i++) ctx.lineTo(q[i].x, q[i].y); ctx.closePath();
    ctx.lineWidth = 3; ctx.strokeStyle = '#3d8bff'; ctx.stroke();
    // zameriavač
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(size / 2 - 16, size / 2); ctx.lineTo(size / 2 + 16, size / 2);
    ctx.moveTo(size / 2, size / 2 - 16); ctx.lineTo(size / 2, size / 2 + 16);
    ctx.stroke();
    L.classList.toggle('right', pos.x < this.cw / 2);
    L.style.display = 'block';
  }
}

const cropView = new CropView($('#cropWrap'), $('#cropCanvas'), $('#loupe'));

async function cropAuto() {
  await busy('Hľadám dokument…');
  await ensureCV();
  const found = detectDocument(state.edit.src);
  done();
  if (found) {
    state.edit.corners = found;
    setHint('Dokument nájdený – skontrolujte rohy');
  } else {
    state.edit.corners = defaultCorners(state.edit.src.width, state.edit.src.height);
    setHint('Okraje sa nenašli – nastavte rohy ručne', true);
  }
  cropView.set(state.edit.src, state.edit.corners);
}

function cropFull() {
  state.edit.corners = fullCorners(state.edit.src.width, state.edit.src.height);
  cropView.set(state.edit.src, state.edit.corners);
  setHint('Použije sa celá fotka');
}

function cropRotate() {
  const e = state.edit;
  const H = e.src.height;
  e.corners = orderCorners(e.corners.map((p) => ({ x: H - p.y, y: p.x })));
  e.src = rotateCanvas(e.src, 1);
  cropView.set(e.src, e.corners);
}

async function cropNext() {
  if (!isConvexQuad(state.edit.corners)) { setHint('Rohy sa krížia – upravte ich', true); return; }
  await busy('Pripravujem náhľady…');
  try {
    await ensureCV();
    buildPreviews();
    done();
    show('filter');
    renderFilter();
  } catch (err) {
    console.error(err); done(); toast('Spracovanie zlyhalo');
  }
}

// ---------------- filtre ----------------

function buildPreviews() {
  const e = state.edit;
  const warped = warpToMat(e.src, e.corners, 1100);
  e.previews = {};
  for (const f of FILTERS) {
    const m = applyFilter(warped, f.id);
    e.previews[f.id] = matToCanvas(m);
    m.delete();
  }
  warped.delete();
}

function drawInto(target, src, maxW, maxH) {
  const s = Math.min(maxW / src.width, maxH / src.height, 1);
  target.width = Math.max(1, Math.round(src.width * s));
  target.height = Math.max(1, Math.round(src.height * s));
  const ctx = target.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, target.width, target.height);
}

function renderFilter() {
  const e = state.edit;
  const prev = rotateCanvas(e.previews[e.filter], e.rotation);
  drawInto($('#filterPreview'), prev, 1400, 1400);
  const wrap = $('#filterThumbs');
  wrap.innerHTML = '';
  for (const f of FILTERS) {
    const b = document.createElement('button');
    b.className = 'fthumb' + (f.id === e.filter ? ' sel' : '');
    const box = document.createElement('div'); box.className = 'box';
    const c = document.createElement('canvas');
    drawInto(c, rotateCanvas(e.previews[f.id], e.rotation), 220, 260);
    box.appendChild(c);
    const lbl = document.createElement('span'); lbl.textContent = f.label;
    b.append(box, lbl);
    b.addEventListener('click', () => { e.filter = f.id; renderFilter(); });
    wrap.appendChild(b);
  }
}

async function filterDone() {
  const e = state.edit;
  const doc = state.doc;
  await busy('Spracúvam stranu…');
  try {
    await ensureCV();
    const out = processPage(e.src, e.corners, e.filter, e.rotation, MAX_OUT);
    const [outBlob, thumbBlob, srcBlob] = await Promise.all([
      canvasToBlob(out, 'image/jpeg', 0.92),
      canvasToBlob(scaleCanvas(out, 420), 'image/jpeg', 0.8),
      canvasToBlob(e.src, 'image/jpeg', 0.9),
    ]);
    const page = {
      id: e.index >= 0 ? doc.pages[e.index].id : uid(),
      src: srcBlob, corners: e.corners.map((p) => ({ x: p.x, y: p.y })),
      rotation: e.rotation, filter: e.filter,
      out: outBlob, thumb: thumbBlob, w: out.width, h: out.height,
    };
    if (e.index >= 0) doc.pages[e.index] = page; else doc.pages.push(page);
    localStorage.setItem('lastFilter', e.filter);
    await saveDoc(doc);
    state.edit = null;
    done();
    if (state.queue.length) nextFromQueue();
    else { renderDoc(); show('doc'); }
  } catch (err) {
    console.error(err); done();
    toast('Uloženie strany zlyhalo');
  }
}

// ---------------- dokument ----------------

const pageUrls = [];
function renderDoc() {
  const d = state.doc;
  while (pageUrls.length) URL.revokeObjectURL(pageUrls.pop());
  $('#docTitle').textContent = baseName(d);
  $('#docMeta').textContent = `${pagesLabel(d.pages.length)} · ${fmtDate(d.created)} · zostáva ${daysLabel(daysLeft(d))}`;
  const grid = $('#pageGrid');
  grid.innerHTML = '';
  d.pages.forEach((p, i) => {
    const li = document.createElement('li');
    li.className = 'page-card';
    const url = URL.createObjectURL(p.thumb); pageUrls.push(url);
    li.innerHTML = `
      <div class="thumb"><img alt=""><span class="num">${i + 1}</span></div>
      <div class="acts">
        <button data-a="left" aria-label="Posunúť dopredu" ${i === 0 ? 'disabled' : ''}>◀</button>
        <button data-a="edit" aria-label="Upraviť">✎</button>
        <button data-a="right" aria-label="Posunúť dozadu" ${i === d.pages.length - 1 ? 'disabled' : ''}>▶</button>
        <button data-a="del" class="del" aria-label="Zmazať stranu">🗑</button>
      </div>`;
    li.querySelector('img').src = url;
    li.querySelector('.thumb').addEventListener('click', () => editPage(i));
    li.querySelectorAll('.acts button').forEach((b) => b.addEventListener('click', () => pageAction(b.dataset.a, i)));
    grid.appendChild(li);
  });
}

async function pageAction(a, i) {
  const d = state.doc;
  if (a === 'edit') return editPage(i);
  if (a === 'left' && i > 0) [d.pages[i - 1], d.pages[i]] = [d.pages[i], d.pages[i - 1]];
  if (a === 'right' && i < d.pages.length - 1) [d.pages[i + 1], d.pages[i]] = [d.pages[i], d.pages[i + 1]];
  if (a === 'del') {
    if (!confirm(`Zmazať stranu ${i + 1}?`)) return;
    d.pages.splice(i, 1);
    if (!d.pages.length) { await deleteDoc(d.id); toast('Dokument bol zmazaný'); goHome(); return; }
  }
  await saveDoc(d);
  renderDoc();
}

async function editPage(i) {
  const p = state.doc.pages[i];
  await busy('Otváram stranu…');
  try {
    const src = await blobToCanvas(p.src);
    state.edit = { index: i, src, corners: p.corners.map((c) => ({ ...c })), rotation: p.rotation || 0, filter: p.filter };
    done();
    show('crop');
    cropView.set(state.edit.src, state.edit.corners);
    setHint('Potiahnite rohy alebo strany na okraje dokumentu');
  } catch (err) {
    console.error(err); done(); toast('Stranu sa nepodarilo otvoriť');
  }
}

async function deleteCurrentDoc() {
  if (!state.doc) return;
  if (!confirm('Zmazať celý dokument?')) return;
  await deleteDoc(state.doc.id);
  toast('Dokument bol zmazaný');
  goHome();
}

// ---------------- export ----------------

const exportOpts = Object.assign(
  { format: 'pdf', pageSize: 'a4', quality: 'standard' },
  JSON.parse(localStorage.getItem('exportOpts') || '{}'),
);

const HELP_PAGE = {
  a4: 'Strana A4, dokument vycentrovaný – na tlač a bežné dokumenty.',
  fit: 'Strana má presne tvar dokumentu – na bločky, vizitky, preukazy.',
};
const HELP_Q = {
  small: `${QUALITY.small.dpi} DPI – najmenší súbor, na e-mail a správy.`,
  standard: `${QUALITY.standard.dpi} DPI – dobre čitateľné, rozumná veľkosť.`,
  high: `${QUALITY.high.dpi} DPI – na tlač a archiváciu, väčší súbor.`,
};

function renderExport() {
  document.querySelectorAll('#exportSheet .seg').forEach((seg) => {
    const key = seg.dataset.opt;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === exportOpts[key]));
  });
  $('#fieldPageSize').hidden = exportOpts.format !== 'pdf';
  $('#helpPageSize').textContent = HELP_PAGE[exportOpts.pageSize];
  $('#helpQuality').textContent = HELP_Q[exportOpts.quality];
}

function openExport() {
  if (!state.doc || !state.doc.pages.length) return;
  state.exportFiles = null;
  $('#exportResult').hidden = true;
  $('#btnBuild').hidden = false;
  renderExport();
  $('#exportSheet').hidden = false;
}
function closeExport() { $('#exportSheet').hidden = true; state.exportFiles = null; }

document.querySelectorAll('#exportSheet .seg').forEach((seg) => {
  seg.addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    exportOpts[seg.dataset.opt] = b.dataset.v;
    localStorage.setItem('exportOpts', JSON.stringify(exportOpts));
    state.exportFiles = null;
    $('#exportResult').hidden = true;
    $('#btnBuild').hidden = false;
    renderExport();
  });
});

async function buildExport() {
  await busy('Vytváram súbor…');
  try {
    if (exportOpts.format === 'pdf' && !window.PDFLib) throw new Error('pdf-lib nie je načítané');
    const files = await exportDoc(state.doc, exportOpts, (i, n) => {
      $('#busyText').textContent = `Vytváram súbor… strana ${i}/${n}`;
    });
    state.exportFiles = files;
    const total = files.reduce((s, f) => s + f.size, 0);
    $('#exportName').textContent = files.length === 1 ? files[0].name : `${files.length} obrázkov JPG`;
    $('#exportSize').textContent = formatSize(total);
    $('#btnShare').hidden = !canShareFiles(files);
    $('#exportResult').hidden = false;
    $('#btnBuild').hidden = true;
  } catch (err) {
    console.error(err);
    toast('Vytvorenie súboru zlyhalo');
  } finally { done(); }
}

async function doShare() {
  if (!state.exportFiles) return;
  try { await shareFiles(state.exportFiles); }
  catch (err) {
    if (err && err.name === 'AbortError') return; // používateľ zavrel ponuku
    console.error(err);
    const detail = err ? `${err.name || ''}${err.message ? ': ' + err.message : ''}` : 'neznáma chyba';
    toast(`Zdieľanie zlyhalo (${detail}). Použite Stiahnuť a zdieľajte súbor zo Stiahnutých.`, 9000);
  }
}

async function doDownload() {
  if (!state.exportFiles) return;
  await downloadFiles(state.exportFiles);
  toast('Súbor sa ukladá do priečinka Stiahnuté');
}

// ---------------- akcie ----------------

const actions = {
  newCamera: () => { state.doc = newDoc(); state.queue = []; ensureCV(); pickCamera(); },
  newGallery: () => { state.doc = newDoc(); state.queue = []; ensureCV(); pickGallery(); },
  addCamera: pickCamera,
  addGallery: pickGallery,
  cropCancel: cancelEdit,
  cropAuto, cropFull, cropRotate, cropNext,
  filterBack: () => show('crop'),
  filterRotate: () => { state.edit.rotation = (state.edit.rotation + 1) % 4; renderFilter(); },
  filterDone,
  docBack: goHome,
  docDelete: deleteCurrentDoc,
  openExport, closeExport, buildExport,
  share: doShare,
  download: doDownload,
};

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const fn = actions[b.dataset.act];
  if (fn) fn();
});
$('#exportSheet').addEventListener('click', (e) => { if (e.target.id === 'exportSheet') closeExport(); });

// ---------------- štart ----------------

(async function init() {
  try { await purgeOld(); } catch (e) { console.warn(e); }
  renderHome();
  ensureCV().catch((e) => console.error(e));
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  }
})();

// pre testy
window.__skener = { state, cropView };
