// Adapter between Folio's pdfdoc.js and the Go PDF server.
// - Opens documents by URL so pdf.js issues Range requests (no whole-file ArrayBuffer).
// - Keeps a bounded LRU of rendered canvases and zeroes width/height on eviction
//   so the browser releases the backing store immediately.
import * as pdfjsLib from '../../vendor/pdfjs/pdf.min.mjs';

const base = new URL('../../vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';

const MAX_CANVASES = 6; // hard cap on live page bitmaps

export function openByUrl(url) {
  return pdfjsLib.getDocument({
    url,
    rangeChunkSize: 64 * 1024,
    disableAutoFetch: true,
    disableStream: false,
    disableRange: false,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    isEvalSupported: false,
    enableXfa: false,
    maxImageSize: 16 * 1024 * 1024,
  }).promise;
}

export function disposeCanvas(c) {
  if (!c) return;
  const ctx = c.getContext && c.getContext('2d');
  if (ctx) ctx.setTransform(1, 0, 0, 1, 0, 0);
  c.width = 0;
  c.height = 0;
  c.remove?.();
}

export class PageCache {
  constructor(max = MAX_CANVASES) {
    this.max = max;
    this.map = new Map(); // key -> canvas, insertion order = LRU
  }
  get(key) {
    const c = this.map.get(key);
    if (c) {
      this.map.delete(key);
      this.map.set(key, c);
    }
    return c;
  }
  put(key, canvas) {
    const old = this.map.get(key);
    if (old && old !== canvas) disposeCanvas(old);
    this.map.delete(key);
    this.map.set(key, canvas);
    while (this.map.size > this.max) {
      const [k, victim] = this.map.entries().next().value;
      this.map.delete(k);
      disposeCanvas(victim);
    }
  }
  clear() {
    for (const c of this.map.values()) disposeCanvas(c);
    this.map.clear();
  }
}

// Page render with the cache. Caller must not hold onto returned canvases across evictions.
export async function renderPage(doc, cache, pageNum, boxW, boxH, opts = {}) {
  const key = `${pageNum}@${Math.round(boxW)}x${Math.round(boxH)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const page = await doc.getPage(pageNum);
  try {
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(boxW / vp1.width, boxH / vp1.height);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = opts.background || '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, intent: 'display', annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
    cache.put(key, canvas);
    return canvas;
  } finally {
    page.cleanup();
  }
}

// Call when a book is closed or the window goes to the background.
export async function closeDocument(doc, cache) {
  cache.clear();
  if (doc) {
    try { await doc.cleanup(); } catch {}
    try { await doc.destroy(); } catch {}
  }
}
