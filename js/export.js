// Export do PDF / JPG, sťahovanie a zdieľanie.

export const QUALITY = {
  small:    { label: 'Malá',     dpi: 110, jpeg: 0.6 },
  standard: { label: 'Štandard', dpi: 160, jpeg: 0.75 },
  high:     { label: 'Vysoká',   dpi: 300, jpeg: 0.9 },
};

// A4 v bodoch (1 pt = 1/72 palca)
const A4 = { w: 595.28, h: 841.89 };

function pad(n) { return String(n).padStart(2, '0'); }

export function baseName(doc) {
  const d = new Date(doc.created);
  return `Sken_${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}

export function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024)).toLocaleString('sk-SK')} kB`;
  return `${(bytes / 1024 / 1024).toLocaleString('sk-SK', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} MB`;
}

async function blobToCanvas(blob) {
  const bmp = await createImageBitmap(blob);
  const c = document.createElement('canvas');
  c.width = bmp.width; c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  bmp.close && bmp.close();
  return c;
}

function resample(src, w, h) {
  w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
  if (w >= src.width && h >= src.height) return src; // nezväčšujeme
  // postupné zmenšovanie pre lepšiu kvalitu
  let cur = src;
  while (cur.width / 2 > w && cur.height / 2 > h) {
    const c = document.createElement('canvas');
    c.width = Math.round(cur.width / 2); c.height = Math.round(cur.height / 2);
    const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(cur, 0, 0, c.width, c.height);
    cur = c;
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d'); ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cur, 0, 0, w, h);
  return c;
}

function toJpeg(canvas, q) {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', q));
}

/** Rozmer strany v bodoch a veľkosť obrázka na nej. */
function layout(imgW, imgH, pageSize) {
  const landscape = imgW > imgH;
  const boxW = landscape ? A4.h : A4.w;
  const boxH = landscape ? A4.w : A4.h;
  const s = Math.min(boxW / imgW, boxH / imgH);
  const dw = imgW * s, dh = imgH * s;
  if (pageSize === 'a4') {
    return { pw: boxW, ph: boxH, x: (boxW - dw) / 2, y: (boxH - dh) / 2, dw, dh };
  }
  // podľa dokumentu: strana má presne pomer dokumentu, vojde sa do A4
  return { pw: dw, ph: dh, x: 0, y: 0, dw, dh };
}

/**
 * @param {Array} pages  strany dokumentu (page.out = Blob)
 * @param {{format:'pdf'|'jpg', pageSize:'a4'|'fit', quality:'small'|'standard'|'high'}} opts
 * @returns {Promise<File[]>}
 */
export async function exportDoc(doc, opts, onProgress) {
  const q = QUALITY[opts.quality] || QUALITY.standard;
  const name = baseName(doc);
  if (opts.format === 'jpg') {
    const files = [];
    for (let i = 0; i < doc.pages.length; i++) {
      onProgress && onProgress(i + 1, doc.pages.length);
      const c = await blobToCanvas(doc.pages[i].out);
      const L = layout(c.width, c.height, 'fit');
      const scale = (q.dpi / 72);
      const img = resample(c, L.dw * scale, L.dh * scale);
      const blob = await toJpeg(img, q.jpeg);
      const suffix = doc.pages.length > 1 ? `_${i + 1}` : '';
      files.push(new File([blob], `${name}${suffix}.jpg`, { type: 'image/jpeg' }));
    }
    return files;
  }

  const { PDFDocument } = window.PDFLib;
  const pdf = await PDFDocument.create();
  pdf.setTitle(name);
  pdf.setCreator('Skener');
  pdf.setProducer('Skener');
  pdf.setCreationDate(new Date(doc.created));
  for (let i = 0; i < doc.pages.length; i++) {
    onProgress && onProgress(i + 1, doc.pages.length);
    const c = await blobToCanvas(doc.pages[i].out);
    const L = layout(c.width, c.height, opts.pageSize);
    const scale = q.dpi / 72;
    const img = resample(c, L.dw * scale, L.dh * scale);
    const jpg = await toJpeg(img, q.jpeg);
    const embedded = await pdf.embedJpg(await jpg.arrayBuffer());
    const page = pdf.addPage([L.pw, L.ph]);
    page.drawImage(embedded, { x: L.x, y: L.y, width: L.dw, height: L.dh });
  }
  const bytes = await pdf.save();
  return [new File([bytes], `${name}.pdf`, { type: 'application/pdf' })];
}

export function canShareFiles(files) {
  try {
    return !!(navigator.canShare && navigator.share && navigator.canShare({ files }));
  } catch (_) { return false; }
}

export async function shareFiles(files) {
  // Iba súbory, bez nadpisu/textu – niektoré Android aplikácie inak zdieľanie odmietnu.
  await navigator.share({ files });
}

export async function downloadFiles(files) {
  for (const f of files) {
    const url = URL.createObjectURL(f);
    const a = document.createElement('a');
    a.href = url; a.download = f.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    if (files.length > 1) await new Promise((r) => setTimeout(r, 400));
  }
}
