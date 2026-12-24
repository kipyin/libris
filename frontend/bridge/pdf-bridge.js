// Adapter between Folio's pdfdoc.js and the Go PDF server.
// - Opens documents by URL so pdf.js issues Range requests (no whole-file ArrayBuffer
//   in the JS heap). The Go server streams the requested byte span with http.ServeContent.
// - Keeps a bounded LRU of rendered canvases and zeroes width/height on eviction
//   so the browser releases the backing store immediately.
import * as pdfjsLib from '../app/vendor/pdfjs/pdf.min.mjs';

const base = new URL('../app/vendor/pdfjs/', import.meta.url).href;
pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.mjs';

export const MAX_CANVASES = 6; // hard cap on live page bitmaps
export const RANGE_CHUNK_SIZE = 64 * 1024;


/** Open a PDF by URL (the loopback Go server, or a blob: fallback) using Range requests. */
export function openByUrl(url, overrides = {}) {
  return pdfjsLib.getDocument({
    url,
    rangeChunkSize: RANGE_CHUNK_SIZE,
    disableAutoFetch: true,
    disableStream: false,
    disableRange: false,
    cMapUrl: base + 'cmaps/',
    cMapPacked: true,
    standardFontDataUrl: base + 'standard_fonts/',
    isEvalSupported: false,
    enableXfa: false,
    maxImageSize: 16 * 1024 * 1024,
    ...overrides,
  }).promise;
}

const blobUrls = new WeakMap();

/** Browser/dev fallback: stream a Blob through an object URL instead of copying it into an ArrayBuffer. */
export async function openByBlob(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const doc = await openByUrl(url);
    blobUrls.set(doc, url);
    const destroy = doc.destroy.bind(doc);
    doc.destroy = async () => {
      try {
        await destroy();
      } finally {
        const u = blobUrls.get(doc);
        if (u) {
          blobUrls.delete(doc);
          URL.revokeObjectURL(u);
        }
      }
    };
    return doc;
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/** Release the backing store of a canvas immediately (also detaches it from the DOM). */
export function disposeCanvas(c) {
  if (!c) return;
  try {
    const ctx = c.getContext?.('2d');
    if (ctx) ctx.setTransform(1, 0, 0, 1, 0, 0);
  } catch {
    // a context that is already gone has nothing left to release
  }
  c.width = 0;
  c.height = 0;
  c.remove?.();
}

export function cacheKey(pageNum, boxW, boxH, background = '#ffffff') {
  return `${pageNum}@${Math.round(boxW)}x${Math.round(boxH)}:${background}`;
}

export class PageCache {
  constructor(max = MAX_CANVASES) {
    if (!Number.isInteger(max) || max < 1) throw new RangeError('PageCache max must be a positive integer');
    this.max = max;
    this.map = new Map(); // key -> canvas, insertion order = LRU
    this.keys = new WeakMap(); // canvas -> key (for releasing by reference)
  }
  get size() {
    return this.map.size;
  }
  has(key) {
    return this.map.has(key);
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
    if (!canvas) return;
    const old = this.map.get(key);
    if (old && old !== canvas) {
      this.keys.delete(old);
      disposeCanvas(old);
    }
    this.map.delete(key);
    this.map.set(key, canvas);
    this.keys.set(canvas, key);
    this.#evict();
  }
  /** Remove a canvas from the cache without disposing it (ownership passes to the caller). */
  take(key) {
    const c = this.map.get(key);
    if (c) {
      this.map.delete(key);
      this.keys.delete(c);
    }
    return c || null;
  }
  /** Forget a canvas without disposing it (e.g. before its texture upload finishes). */
  forget(canvas) {
    if (!canvas) return;
    const key = this.keys.get(canvas);
    if (key !== undefined && this.map.get(key) === canvas) {
      this.map.delete(key);
      this.keys.delete(canvas);
    }
  }
  /** Forget and dispose a specific canvas. */
  release(canvas) {
    if (!canvas) return;
    this.forget(canvas);
    disposeCanvas(canvas);
  }
  delete(key) {
    const c = this.map.get(key);
    if (!c) return;
    this.map.delete(key);
    this.keys.delete(c);
    disposeCanvas(c);
  }
  #evict() {
    while (this.map.size > this.max) {
      const [k, victim] = this.map.entries().next().value;
      this.map.delete(k);
      this.keys.delete(victim);
      disposeCanvas(victim);
    }
  }
  clear() {
    for (const c of this.map.values()) disposeCanvas(c);
    this.map.clear();
  }
}

// Page render with the cache. Caller must not hold onto returned canvases across evictions,
// or should call cache.take(key) to take ownership.
export async function renderPage(doc, cache, pageNum, boxW, boxH, opts = {}) {
  const background = opts.background || '#ffffff';
  const key = cacheKey(pageNum, boxW, boxH, background);
  const hit = cache.get(key);
  if (hit) return hit;
  const page = await doc.getPage(pageNum);
  let canvas = null;
  try {
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(boxW / vp1.width, boxH / vp1.height);
    const vp = page.getViewport({ scale });
    canvas = document.createElement('canvas');
    canvas.width = Math.round(boxW);
    canvas.height = Math.round(boxH);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const ox = Math.round((canvas.width - vp.width) / 2);
    const oy = Math.round((canvas.height - vp.height) / 2);
    ctx.save();
    ctx.translate(ox, oy);
    await page.render({ canvasContext: ctx, viewport: vp, intent: 'display', annotationMode: pdfjsLib.AnnotationMode.ENABLE }).promise;
    ctx.restore();
    cache.put(key, canvas);
    return canvas;
  } catch (err) {
    if (canvas) disposeCanvas(canvas);
    throw err;
  } finally {
    page.cleanup();
  }
}

// Call when a book is closed or the window goes to the background.
export async function closeDocument(doc, cache) {
  cache?.clear();
  if (doc) {
    try { await doc.cleanup(); } catch {}
    try { await doc.destroy(); } catch {}
  }
}
