// Spracovanie obrazu: detekcia dokumentu, narovnanie perspektívy, filtre.
// Používa OpenCV.js (vendor/opencv.js), ktoré sa načíta asynchrónne.

let cvPromise = null;

export function loadCV() {
  if (cvPromise) return cvPromise;
  cvPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'vendor/opencv.js';
    s.async = true;
    s.onerror = () => reject(new Error('Nepodarilo sa načítať OpenCV'));
    s.onload = () => {
      const c = window.cv;
      // Pozor: modul Emscripten má vlastné .then – nesmie sa predať do resolve(), inak nekonečná slučka.
      const done = (m) => { window.cv = m; resolve(true); };
      if (!c) return reject(new Error('OpenCV nie je dostupné'));
      if (c.Mat) return done(c);
      if (c instanceof Promise) {
        c.then((m) => {
          // Emscripten modul môže mať vlastné .then – odstránime ho, aby nevznikla slučka.
          if (m && typeof m.then === 'function') { try { delete m.then; } catch (_) {} }
          done(m);
        }, reject);
        return;
      }
      c.onRuntimeInitialized = () => done(c);
    };
    document.head.appendChild(s);
  });
  return cvPromise;
}

// ---------- pomocné ----------

function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

export function orderCorners(pts) {
  // vráti [tl, tr, br, bl]
  const bySum = [...pts].sort((a, b) => (a.x + a.y) - (b.x + b.y));
  const byDiff = [...pts].sort((a, b) => (a.y - a.x) - (b.y - b.x));
  const tl = bySum[0], br = bySum[3];
  const tr = byDiff[0], bl = byDiff[3];
  // ochrana pred degenerovaným prípadom (ten istý bod dvakrát)
  const set = new Set([tl, tr, br, bl]);
  if (set.size === 4) return [tl, tr, br, bl];
  // záloha: zoradenie podľa uhla okolo ťažiska
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // atan2 začína vľavo (-PI) → posunieme tak, aby prvý bol tl
  let start = 0, best = Infinity;
  sorted.forEach((p, i) => { const v = p.x + p.y; if (v < best) { best = v; start = i; } });
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]);
}

export function isConvexQuad(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const s = Math.sign(cross);
    if (sign === 0) sign = s; else if (s !== sign) return false;
  }
  return true;
}

function quadAngles(q) {
  const res = [];
  for (let i = 0; i < 4; i++) {
    const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
    const v1 = { x: p.x - c.x, y: p.y - c.y }, v2 = { x: n.x - c.x, y: n.y - c.y };
    const cos = (v1.x * v2.x + v1.y * v2.y) / (Math.hypot(v1.x, v1.y) * Math.hypot(v2.x, v2.y) || 1);
    res.push(Math.acos(Math.max(-1, Math.min(1, cos))) * 180 / Math.PI);
  }
  return res;
}

function polyArea(q) {
  let a = 0;
  for (let i = 0; i < q.length; i++) {
    const p = q[i], n = q[(i + 1) % q.length];
    a += p.x * n.y - n.x * p.y;
  }
  return Math.abs(a) / 2;
}

export function defaultCorners(w, h, inset = 0.04) {
  const dx = w * inset, dy = h * inset;
  return [
    { x: dx, y: dy }, { x: w - dx, y: dy },
    { x: w - dx, y: h - dy }, { x: dx, y: h - dy },
  ];
}

export function fullCorners(w, h) { return defaultCorners(w, h, 0); }

// ---------- detekcia dokumentu ----------

/**
 * Nájde 4 rohy dokumentu na obrázku. Vracia [tl,tr,br,bl] v súradniciach zdroja, alebo null.
 * @param {HTMLCanvasElement} source
 */
export function detectDocument(source) {
  const cv = window.cv;
  const W = source.width, H = source.height;
  const scale = Math.min(1, 640 / Math.max(W, H));
  const sw = Math.round(W * scale), sh = Math.round(H * scale);
  const small = document.createElement('canvas');
  small.width = sw; small.height = sh;
  small.getContext('2d').drawImage(source, 0, 0, sw, sh);

  const imgArea = sw * sh;
  const mats = [];
  const keep = (m) => { mats.push(m); return m; };
  const candidates = [];

  try {
    const src = keep(cv.imread(small));
    const gray = keep(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    const blur = keep(new cv.Mat());
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    const consider = (bin, method) => {
      const contours = new cv.MatVector();
      const hier = new cv.Mat();
      cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const a = cv.contourArea(c);
        if (a < imgArea * 0.12) { c.delete(); continue; }
        const hull = new cv.Mat();
        cv.convexHull(c, hull, false, true);
        const peri = cv.arcLength(hull, true);
        for (const eps of [0.02, 0.03, 0.045, 0.065, 0.09]) {
          const approx = new cv.Mat();
          cv.approxPolyDP(hull, approx, eps * peri, true);
          if (approx.rows === 4) {
            const pts = [];
            for (let k = 0; k < 4; k++) pts.push({ x: approx.data32S[k * 2], y: approx.data32S[k * 2 + 1] });
            const q = orderCorners(pts);
            const area = polyArea(q);
            const angles = quadAngles(q);
            const okAngles = angles.every((ang) => ang > 35 && ang < 145);
            // celý obrázok (okraj fotky) nie je dokument
            const touchesAllEdges = q.every((p) => p.x <= 2 || p.y <= 2 || p.x >= sw - 3 || p.y >= sh - 3);
            if (isConvexQuad(q) && okAngles && !touchesAllEdges && area < imgArea * 0.985) {
              // pomer plochy štvoruholníka k ploche obrysu – čím bližšie k 1, tým istejšie
              const fit = Math.min(1, a / area);
              candidates.push({ q, area, score: area * (0.6 + 0.4 * fit), method });
            }
            approx.delete();
            break;
          }
          approx.delete();
        }
        hull.delete();
        c.delete();
      }
      contours.delete();
      hier.delete();
    };

    const kernel3 = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
    const kernel5 = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)));

    // 1) hrany Canny
    for (const [lo, hi] of [[50, 150], [25, 80], [75, 200]]) {
      const edges = keep(new cv.Mat());
      cv.Canny(blur, edges, lo, hi);
      cv.dilate(edges, edges, kernel3, new cv.Point(-1, -1), 2);
      consider(edges, 'canny');
    }

    // 2) prah Otsu (svetlý papier na tmavšom pozadí)
    const th = keep(new cv.Mat());
    cv.threshold(blur, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(th, th, cv.MORPH_CLOSE, kernel5, new cv.Point(-1, -1), 2);
    consider(th, 'otsu');

    // 3) prah podľa sýtosti/jasu – papier je zvyčajne nesýtený a svetlý
    const hsv = keep(new cv.Mat());
    const rgb = keep(new cv.Mat());
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const ch = keep(new cv.MatVector());
    cv.split(hsv, ch);
    const sat = ch.get(1); keep(sat);
    const satInv = keep(new cv.Mat());
    cv.threshold(sat, satInv, 0, 255, cv.THRESH_BINARY_INV + cv.THRESH_OTSU);
    const paper = keep(new cv.Mat());
    cv.bitwise_and(satInv, th, paper);
    cv.morphologyEx(paper, paper, cv.MORPH_CLOSE, kernel5, new cv.Point(-1, -1), 2);
    consider(paper, 'paper');
  } catch (e) {
    console.warn('Detekcia zlyhala', e);
  } finally {
    mats.forEach((m) => { try { m.delete(); } catch (_) {} });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0].q;
  // obrys z rozšírených hrán je o pár px väčší – posunieme rohy mierne dovnútra
  const cx = best.reduce((s, p) => s + p.x, 0) / 4;
  const cy = best.reduce((s, p) => s + p.y, 0) / 4;
  const inset = 4; // px v zmenšenom obrázku
  return best.map((p) => {
    const dx = cx - p.x, dy = cy - p.y, len = Math.hypot(dx, dy) || 1;
    return { x: (p.x + dx / len * inset) / scale, y: (p.y + dy / len * inset) / scale };
  });
}

// ---------- narovnanie ----------

export function outputSize(corners, maxDim) {
  const [tl, tr, br, bl] = corners;
  let w = Math.max(dist(tl, tr), dist(bl, br));
  let h = Math.max(dist(tl, bl), dist(tr, br));
  const s = Math.min(1, maxDim / Math.max(w, h));
  return { w: Math.max(10, Math.round(w * s)), h: Math.max(10, Math.round(h * s)) };
}

/** Vráti cv.Mat (RGBA) narovnaného dokumentu. Volajúci musí Mat uvoľniť. */
export function warpToMat(source, corners, maxDim = 3000) {
  const cv = window.cv;
  const { w, h } = outputSize(corners, maxDim);
  const src = cv.imread(source);
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, corners.flatMap((p) => [p.x, p.y]));
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
  const M = cv.getPerspectiveTransform(from, to);
  const out = new cv.Mat();
  cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
  src.delete(); from.delete(); to.delete(); M.delete();
  return out;
}

// ---------- filtre ----------

export const FILTERS = [
  { id: 'color', label: 'Farebný sken' },
  { id: 'gray', label: 'Odtiene sivej' },
  { id: 'bw', label: 'Čiernobiely' },
  { id: 'original', label: 'Originál' },
];

/** Odhad pozadia (papiera vrátane tieňov) pre 1-kanálový obraz. */
function estimateBackground(ch) {
  const cv = window.cv;
  const W = ch.cols, H = ch.rows;
  const s = Math.min(1, 500 / Math.max(W, H));
  const sw = Math.max(8, Math.round(W * s)), sh = Math.max(8, Math.round(H * s));
  const small = new cv.Mat();
  cv.resize(ch, small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
  let k = Math.max(3, Math.round(Math.max(sw, sh) / 45));
  if (k % 2 === 0) k += 1;
  const kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(k, k));
  cv.dilate(small, small, kernel);           // odstráni tmavé písmo
  let mk = Math.min(k * 2 + 1, 51); if (mk % 2 === 0) mk += 1;
  cv.medianBlur(small, small, mk);           // vyhladí zvyšky
  cv.GaussianBlur(small, small, new cv.Size(mk, mk), 0);

  // obmedzenie: veľmi tmavé plochy (fotky, čierne bloky) nie sú tieň
  const d = small.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < d.length; i++) hist[d[i]]++;
  let acc = 0, p90 = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= d.length * 0.9) { p90 = v; break; } }
  const floor = Math.max(1, Math.round(p90 * 0.45));
  for (let i = 0; i < d.length; i++) if (d[i] < floor) d[i] = floor;

  const bg = new cv.Mat();
  cv.resize(small, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
  small.delete(); kernel.delete();
  return bg;
}

/** ch / bg * 255 – vyrovná osvetlenie, papier bude biely. Výsledok zapíše do ch. */
function flatten(ch) {
  const cv = window.cv;
  const bg = estimateBackground(ch);
  const out = new cv.Mat();
  cv.divide(ch, bg, out, 255, -1);
  bg.delete();
  out.copyTo(ch);
  out.delete();
}

function makeLut(lo, hi, gamma = 1) {
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) {
    let t = (v - lo) / (hi - lo);
    t = Math.max(0, Math.min(1, t));
    t = Math.pow(t, gamma);
    lut[v] = Math.round(t * 255);
  }
  return lut;
}

function applyLut(mat, lut) {
  const d = mat.data;
  for (let i = 0; i < d.length; i++) d[i] = lut[d[i]];
}

function percentile(mat, p) {
  const d = mat.data, hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(d.length / 400000));
  let n = 0;
  for (let i = 0; i < d.length; i += step) { hist[d[i]]++; n++; }
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * p) return v; }
  return 255;
}

/**
 * Aplikuje filter na RGBA Mat. Vráti nový Mat (RGBA alebo GRAY). Vstup neuvoľňuje.
 */
export function applyFilter(rgba, mode) {
  const cv = window.cv;
  if (mode === 'original') {
    const out = new cv.Mat(); rgba.copyTo(out); return out;
  }
  if (mode === 'color') {
    const rgb = new cv.Mat();
    cv.cvtColor(rgba, rgb, cv.COLOR_RGBA2RGB);
    const chans = new cv.MatVector();
    cv.split(rgb, chans);
    const merged = new cv.MatVector();
    const lut = makeLut(28, 240, 1.15);
    for (let i = 0; i < 3; i++) {
      const c = chans.get(i);
      flatten(c);
      applyLut(c, lut);
      merged.push_back(c);
      c.delete();
    }
    const out3 = new cv.Mat();
    cv.merge(merged, out3);
    // jemné zvýšenie sýtosti farieb (pečiatky, podpisy)
    const hsv = new cv.Mat();
    cv.cvtColor(out3, hsv, cv.COLOR_RGB2HSV);
    const hd = hsv.data;
    for (let i = 1; i < hd.length; i += 3) hd[i] = Math.min(255, Math.round(hd[i] * 1.25));
    cv.cvtColor(hsv, out3, cv.COLOR_HSV2RGB);
    const out = new cv.Mat();
    cv.cvtColor(out3, out, cv.COLOR_RGB2RGBA);
    rgb.delete(); chans.delete(); merged.delete(); out3.delete(); hsv.delete();
    return out;
  }
  // gray / bw
  const gray = new cv.Mat();
  cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);
  flatten(gray);
  if (mode === 'gray') {
    const lo = Math.min(90, percentile(gray, 0.01) + 10);
    applyLut(gray, makeLut(lo, 238, 1.35));
    return gray;
  }
  // čiernobiely
  const sm = new cv.Mat();
  cv.GaussianBlur(gray, sm, new cv.Size(3, 3), 0);
  const bin = new cv.Mat();
  let t = cv.threshold(sm, bin, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
  // Otsu na takmer bielej strane môže prah posunúť príliš vysoko/nízko
  const clamped = Math.max(150, Math.min(205, t));
  if (clamped !== t) cv.threshold(sm, bin, clamped, 255, cv.THRESH_BINARY);
  sm.delete(); gray.delete();
  return bin;
}

// ---------- výstup ----------

export function matToCanvas(mat, canvas) {
  const c = canvas || document.createElement('canvas');
  window.cv.imshow(c, mat);
  return c;
}

export function rotateCanvas(src, quarterTurns) {
  const q = ((quarterTurns % 4) + 4) % 4;
  if (q === 0) return src;
  const c = document.createElement('canvas');
  const swap = q % 2 === 1;
  c.width = swap ? src.height : src.width;
  c.height = swap ? src.width : src.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(q * Math.PI / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

export function scaleCanvas(src, maxDim) {
  const s = Math.min(1, maxDim / Math.max(src.width, src.height));
  if (s === 1) return src;
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * s));
  c.height = Math.max(1, Math.round(src.height * s));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

/** Kompletné spracovanie strany: narovnanie → filter → otočenie. Vracia canvas. */
export function processPage(source, corners, filter, rotation, maxDim = 3000) {
  const warped = warpToMat(source, corners, maxDim);
  const filtered = applyFilter(warped, filter);
  const canvas = matToCanvas(filtered);
  warped.delete(); filtered.delete();
  return rotateCanvas(canvas, rotation);
}
