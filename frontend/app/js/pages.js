// The pages' images: rendered by pdf.js finer than the screen shows them (finer still when zoomed in), put on the leaves,
// a few spreads kept either side of your place. A scan whose pages take long to unpack gets a second worker, the pages
// ahead are got ready while you read, and what is done is kept (pagestore.js). Mixed into Reader (reader.js).
import { canvasTexture } from './textures.js';
import { clamp } from './anim.js';
import { canvasToBlob, innerMargin, innerOf, marginTone, openBookDocument, releaseCanvas, renderPageToCanvas, renderQueue, takeCanvas, TONE_V, toneOf } from './pdfdoc.js';
import { firstInside, onRight } from './leaves.js';
import * as pagestore from './pagestore.js';
import * as store from './store.js';

const HEAVY = 330; // a page that takes longer than this (ms) is worth keeping
const FINER = 1.6; // a page's image against its size on the screen
const AHEAD = 4; // spreads got ready beyond the neighbours of the open one

export class Pages {
  assignLeafTextures(leaf) {
    const [front, back] = this.sidesOf(leaf.k);
    const pic = (n) => (n ? this.pageTexture(n) : this.blankPaper);
    const ink = (n) => (n ? this.ink.texture(n) : null);
    leaf.setPages(pic(front), pic(back), ink(front), ink(back));
    this.ageLeaf(leaf);
  }


  /** What a page says about its book, if that isn't known yet (samplePages, in the background, usually saw to it). */
  samplePage(canvas, n) {
    this.sampleScanTone(canvas, n);
    if (this.meta.inner != null || !this.innerSamples || n < Math.min(9, this.d.pages / 8) || this.innerSamples.some(([p]) => p === n)) return;
    try {
      this.innerSamples.push([n, innerMargin(canvas, onRight(this.d.from, n))]);
    } catch {
      return;
    }
    const of = (odd) => this.innerSamples.filter(([p]) => p % 2 === odd).length;
    if (of(0) < 2 || of(1) < 2) return;
    this.meta.inner = innerOf(this.innerSamples);
    store.putBook(this.meta).catch(() => {});
    this.app.invalidate(); // (its fold eases to that: Reader.dive)
  }


  /**
   * A scan shows its own paper: measure it on the first few pages (the margins' colour, not the ink or a dark
   * scanner border) so the paper isn't tinted and toned twice. Stored with the book; white pages count too.
   */
  sampleScanTone(canvas, n) {
    if ((this.meta.pageTone && this.meta.toneV >= TONE_V) || n < Math.min(9, this.d.pages / 8) || !this.scanSamples || this.scanSamples.length >= 3) return;
    try {
      const t = marginTone(canvas);
      if (t) this.scanSamples.push(t);
    } catch {
      return;
    }
    if (this.scanSamples.length < 3) return;
    this.meta.pageTone = toneOf(this.scanSamples);
    this.meta.toneV = TONE_V;
    store.putBook(this.meta).catch(() => {});
    this.applyPaper();
  }


  refreshLeafTexturesFor(page) {
    const leaf = this.leafOf.get(this.leafWith(page));
    if (leaf) this.assignLeafTextures(leaf);
  }


  refreshAllLeafTextures() {
    if (!this.active) return;
    for (const leaf of this.leafOf.values()) this.assignLeafTextures(leaf);
    this.app.invalidate();
  }


  onInkChanged(page) {
    this.refreshLeafTexturesFor(page);
    this.app.invalidate();
  }


  // =============================================================== page textures
  computeTexHeight() {
    const app = this.app;
    const isTouch = app.isTouch;
    const max = Math.min(app.renderer.capabilities.maxTextureSize, isTouch ? 3072 : 4096);
    // how high a page stands on the screen, in its pixels; an image made just that size would be blurred once more as it
    // is laid on the tilted page, so it is made finer
    const fit = this.readFit();
    const onScreen = ((this.d.Hp * fit.scale) / (2 * Math.tan((app.camera.fov * Math.PI) / 360) * fit.dist)) * app.height * app.renderer.getPixelRatio();
    // (a page alone fills the screen: finer than this it needn't be, and the images are large)
    this.texH = Math.round(clamp(this.alone ? Math.max(onScreen * FINER, onScreen * this.alone * 1.25) : onScreen * FINER, 1600, max));
    this.texMax = max;
  }


  pageTexture(n) {
    const rec = this.pages.get(n);
    if (rec && rec.tex) return rec.tex;
    this.requestPage(n, 3);
    return this.placeholder;
  }


  /** Have page n's image ready, at least this high; one kept from another time comes at once. */
  requestPage(n, priority = 2, height = this.texH) {
    if (n < firstInside(this.d.from) || n > this.d.pages) return;
    const kept = this.kept && this.kept.get(n);
    if (!this.doc && !kept) return;
    let rec = this.pages.get(n);
    if (!rec) {
      rec = { tex: null, h: 0, pending: 0 };
      this.pages.set(n, rec);
    }
    const enough = height * 0.92;
    if (rec.h >= enough || rec.pending >= enough) return;
    const { visit } = this;
    if (kept && !rec.tex && !rec.fetched) {
      rec.fetched = true;
      rec.pending = kept;
      this.keptPage(n, kept).then((canvas) => {
        if (this.visit !== visit || this.pages.get(n) !== rec) return;
        rec.pending = 0;
        if (canvas) this.showPage(n, canvas, kept);
        else this.kept.delete(n);
        this.requestPage(n, priority, height); // (sharper, if need be)
      });
      return;
    }
    if (!this.doc) return;
    rec.pending = height;
    this.renderPage(n, priority, height)
      .then((canvas) => {
        if (this.visit === visit) this.showPage(n, canvas, height);
      })
      .catch(() => {
        if (rec.pending === height) rec.pending = 0; // (a finer one may have been asked for since)
      });
  }

  /** A page's image is there: onto its leaf. */
  showPage(n, canvas, height) {
    // The renderer hands ownership to this page: detach it from the shared LRU before anything can evict it
    // out from under the CanvasTexture upload.
    takeCanvas(canvas);
    let rec = this.pages.get(n);
    if (!rec) this.pages.set(n, (rec = { tex: null, h: 0, pending: 0, canvas: null }));
    this.samplePage(canvas, n);
    this.keepThumb(n, canvas);
    if (rec.pending === height) rec.pending = 0;
    if (rec.tex && rec.h >= height) {
      releaseCanvas(canvas); // (zoomed in meanwhile: the finer one was done first, and stays)
      return;
    }
    const tex = canvasTexture(canvas, { aniso: this.app.maxAniso });
    let live = true;
    const letGo = () => {
      if (!live) return;
      live = false;
      if (rec.canvas === canvas) rec.canvas = null;
      releaseCanvas(canvas);
    };
    tex.onUpdate = () => {
      // the pixels live on the GPU now — zero and detach the canvas backing store immediately
      letGo();
      tex.onUpdate = null;
    };
    tex.__release = letGo;
    if (rec.tex) {
      rec.tex.__release && rec.tex.__release();
      rec.tex.dispose();
    }
    if (rec.canvas && rec.canvas !== canvas) releaseCanvas(rec.canvas);
    rec.canvas = canvas;
    rec.tex = tex;
    rec.h = height;
    this.refreshLeafTexturesFor(n);
    this.evictPages();
    this.app.invalidate();
  }

  /** Render a page through the queue; one that took long is kept for another time. */
  renderPage(n, priority, height, ahead = false) {
    const { visit, meta } = this;
    const aspect = this.d.Wp / this.d.Hp;
    return renderQueue.push({
      key: `${meta.id}:${n}:${height}`,
      page: n,
      priority,
      ahead,
      run: async (lane) => {
        if (this.visit !== visit || !this.doc) throw new Error('stale');
        const t = performance.now();
        const canvas = await renderPageToCanvas(this.docs[lane] || this.doc, n, Math.round(height * aspect), height);
        if (this.visit !== visit) {
          releaseCanvas(canvas);
          throw new Error('stale');
        }
        const took = performance.now() - t;
        if (took > HEAVY && height <= this.texH && this.kept) {
          this.heavy = true;
          this.moreHands();
          const blob = canvasToBlob(canvas, 'image/jpeg', 0.93); // (as the canvas is now: it may be let go of right after)
          blob.then((b) => b && pagestore.put(meta.id, n, height, b)).then((ok) => ok && this.visit === visit && this.kept.set(n, height));
        }
        return canvas;
      },
    });
  }

  async keptPage(n, height) {
    const blob = await pagestore.get(this.meta.id, n, height);
    if (!blob) return null;
    try {
      const img = await createImageBitmap(blob);
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      img.close && img.close();
      return c;
    } catch {
      return null;
    }
  }

  /**
   * Unpacking a big scan's page keeps one worker busy for a second or more: a second worker does the page beside it. It
   * needs the file in memory once more, so not for the very large ones.
   */
  async moreHands() {
    if (this.docs.length > 1 || this.hiring || this.meta.size > 150e6 || (navigator.hardwareConcurrency || 4) < 4) return;
    this.hiring = true;
    const { visit } = this;
    try {
      const doc = await openBookDocument(this.meta);
      if (this.visit !== visit) return doc.destroy();
      this.docs.push(doc);
      renderQueue.lanes = 2;
      renderQueue.pump();
    } catch {
    } finally {
      this.hiring = false;
    }
  }

  /** While you read a heavy scan, the pages to come are got ready one by one, and kept. */
  readAhead() {
    if (!this.active || !this.doc || !this.heavy || this.phase !== 'reading' || document.hidden) return;
    const { visit } = this;
    const want = [];
    const l = 2 * this.s + this.d.from - 1; // (the left-hand page)
    for (let i = 2; i <= AHEAD; i++) want.push(l + 2 * i, l + 2 * i + 1);
    want.push(l - 4, l - 3);
    want.forEach((n, i) => {
      if (n < firstInside(this.d.from) || n > this.d.pages || this.kept.has(n) || this.pages.has(n)) return;
      this.renderPage(n, 10 + i, this.texH, true)
        .then((canvas) => {
          const rec = this.pages.get(n);
          if (this.visit === visit && rec && rec.pending) return; // (it's wanted by now: its own request takes it)
          this.samplePage(canvas, n);
          setTimeout(() => releaseCanvas(canvas), 1500); // (once it has been put away)
        })
        .catch(() => {});
    });
  }


  prefetchSpread(s, priority = 1) {
    const l = 2 * s + this.d.from - 1;
    const r = l + 1;
    // the place you are at comes first: what was meant for later, or for pages already leafed past, can go
    renderQueue.cancelWhere((j) => j.ahead || j.page < l - 4 || j.page > r + 4);
    clearTimeout(this._ahead);
    this._ahead = setTimeout(() => this.readAhead(), 1800);
    this.ageAhead();
    this.requestPage(r, priority);
    this.requestPage(l, priority);
    // neighbours (what the next turn reveals)
    this.requestPage(r + 2, priority + 2);
    this.requestPage(r + 1, priority + 2);
    this.requestPage(l - 1, priority + 3);
    this.requestPage(l - 2, priority + 3);
    if (this.search) this.markFinds();
    this.readyWords();
  }


  evictPages() {
    // ink layers (two page-sized canvases each) only for the pages on the leaves in use
    if (this.ink) {
      const keep = new Set();
      for (const k of this.leafOf.keys()) for (const n of this.sidesOf(k)) keep.add(n);
      this.ink.evict(keep);
    }
    // page images kept: this spread and two either side (each ≈ 18 MB on the GPU at an iPad's resolution)
    const two = this.texH < 2700; // (one of the larger ones: that many more bytes)
    if (this.pages.size <= (two ? 10 : 7)) return;
    const l = 2 * this.s + this.d.from - 1;
    const lo = l - (two ? 4 : 2);
    const hi = l + (two ? 5 : 3);
    for (const [n, rec] of this.pages) {
      if ((n < lo || n > hi) && rec.tex) {
        let inUse = false;
        if (this.leafOf.has(this.leafWith(n))) inUse = true;
        if (!inUse) {
          rec.tex.__release && rec.tex.__release();
          rec.tex.dispose();
          if (rec.canvas) releaseCanvas(rec.canvas);
          this.pages.delete(n);
        }
      }
    }
  }


  onZoomSettled() {
    if (!this.doc) return;
    const glass = this.app.magnifier.enabled ? 1.9 : 1;
    const near = (this.zoom / (this.alone || 1)) * glass;
    const want = Math.round(clamp(this.texH * Math.max(1, near * 0.95), 0, this.texMax));
    const l = 2 * this.s + this.d.from - 1;
    this.ink.sharpen(this.zoom * glass > 1.25 ? [l, l + 1] : []);
    if (want > this.texH * 1.1) {
      this.requestPage(l, 0, want);
      this.requestPage(l + 1, 0, want);
    }
  }

}
