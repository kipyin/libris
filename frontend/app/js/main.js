// Folio — app bootstrap: renderer, scene, lights, camera framing, input routing, library state.

import * as THREE from 'three';
import { Shelf, SHELF_Z } from './shelf.js';
import { Reader } from './reader.js';
import { Lighting } from './lighting.js';
import { Palette, WALLS } from './palette.js';
import { Stage } from './stage.js';
import { LampShow } from './lampshow.js';
import { Titles } from './titles.js';
import { edgesPicture } from './bookmats.js';
import { loadBindings, setDefaultBinding } from './binding.js';
import { restyleBookMaterials } from './book3d.js';
import { UI } from './ui.js';
import { Loupe } from './loupe.js';
import * as store from './store.js';
import { makeBackup, openBackup, restoreBackup } from './backup.js';
import { importFiles, importNativeBooks, exportAnnotated, folderShelves, filesFromDrop } from './library.js';
import { fromFor, fromOf, relay } from './leaves.js';
import { closeBookDocument, openBookDocument, releaseCanvas, renderPageToCanvas, samplePages, TONE_V } from './pdfdoc.js';
import { COVER_V, coverCut, judgeCover } from './cover.js';
import { GROUPS, ORDERS, layout as arrangeLayout, sortBooks, loadShelves, saveShelves, reconcileShelves, newShelfId, seedManualOrder, orderBetween } from './arrange.js';
import { chooseLook, hexToRgb, luminance } from './textures.js';
import { PaperMaps } from './papermaps.js';
import { fromType, reliefOf, resolvePaper, loadLibraryPaper, saveLibraryPaper, loadLivingWear, saveLivingWear, loadStrongThrough, saveStrongThrough } from './paper.js';
import { clamp, lerp } from './anim.js';
import { createShelfLifecycle } from '../../three/scene-lifecycle.js';

const DEG = Math.PI / 180;
const FOV = 18;

/** Two colours the same but for rounding? */
const near = (a, b) => hexToRgb(a).every((v, i) => Math.abs(v - hexToRgb(b)[i]) <= 8);

function pref(key, fallback) {
  try {
    const v = localStorage.getItem('folio.' + key);
    return v ?? fallback;
  } catch {
    return fallback;
  }
}
function setPref(key, value) {
  try {
    localStorage.setItem('folio.' + key, value);
  } catch {}
}

/**
 * A font face that failed to load (a hiccup while the offline cache was filling, say) stays failed for the
 * whole visit, and the browser quietly draws with Georgia or the system mono instead. Load any such face again
 * from its own @font-face rule before the first spine or title is drawn.
 */
async function retryFailedFonts() {
  const failed = [...document.fonts].filter((f) => f.status === 'error');
  if (!failed.length) return;
  const rules = [];
  for (const sheet of document.styleSheets) {
    let list;
    try {
      list = sheet.cssRules;
    } catch {
      continue;
    }
    for (const r of list) if (r.type === CSSRule.FONT_FACE_RULE) rules.push(r);
  }
  const norm = (v) => String(v || '').replace(/['"]/g, '').trim().toLowerCase();
  const jobs = [];
  for (const f of failed) {
    for (const r of rules) {
      const st = r.style;
      if (norm(st.getPropertyValue('font-family')) !== norm(f.family)) continue;
      if (norm(st.getPropertyValue('font-weight') || '400') !== norm(f.weight)) continue;
      if (norm(st.getPropertyValue('font-style') || 'normal') !== norm(f.style)) continue;
      const m = /url\((['"]?)(.*?)\1\)/.exec(st.getPropertyValue('src'));
      if (!m) continue;
      const url = new URL(m[2], r.parentStyleSheet.href || location.href).href;
      const range = st.getPropertyValue('unicode-range');
      const face = new FontFace(f.family, `url(${url})`, { weight: f.weight, style: f.style, ...(range ? { unicodeRange: range } : {}) });
      document.fonts.add(face);
      jobs.push(face.load().catch(() => {}));
    }
  }
  await Promise.all(jobs);
}

// with these you read on, or look closer: they don't call the bars over the text
const READING_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', ' ', 'PageUp', 'PageDown', '+', '=', '-', '0', 'Control', 'Shift', 'Alt', 'AltGraph', 'Meta', 'CapsLock']);

class App {
  constructor() {
    this.canvas = document.getElementById('stage');
    this.isTouch = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 1;
    this.penSeen = false;
    this.metas = [];
    this.sort = ORDERS.some((o) => o.key === pref('sort', 'added')) ? pref('sort', 'added') : 'added';
    this.group = GROUPS.some((g) => g.key === pref('group', 'none')) ? pref('group', 'none') : 'none';
    this.reverse = pref('reverse', '0') === '1';
    this.plank = pref('plank', 'none');
    this.shelves = loadShelves();
    this.marks = new Map();
    this.libraryPaper = loadLibraryPaper(); // the paper of every book that hasn't one of its own
    this.livingWear = loadLivingWear(); // books wear as you read them (an option in Settings)
    this.strongThrough = loadStrongThrough(); // the other side's print shows more than it would (another)
    this.handledCache = new WeakMap();
    this.theme = WALLS.some((w) => w.key === pref('theme', 'light')) ? pref('theme', 'light') : 'light';
    this.dirty = 3;
    this.lastT = performance.now() / 1000;
    this.pending = null;
    this.clock = 0; // app time in seconds (scaled), drives every animation
    this.timeScale = 1; // debugging: < 1 for slow motion
    this.tapMs = 450; // longest press that still counts as a tap
  }

  async init() {
    // canvas text needs the faces loaded before any spine / cover is drawn
    await Promise.all([
      document.fonts.load('400 40px "Folio Serif"'),
      document.fonts.load('italic 400 40px "Folio Serif"'),
      document.fonts.load('400 40px "Folio Caps"'),
      document.fonts.load('400 40px "Folio Display"'),
      document.fonts.load('italic 400 40px "Folio Display"'),
    ]).catch(() => {});
    await retryFailedFonts();

    this.initRenderer();
    this.initScene();
    this.ui = new UI(this);
    this.shelf = new Shelf(this);
    this.reader = new Reader(this);
    // The reader draws with the same WebGL renderer and scene, so entering it releases every shelf-only
    // GPU resource and freezes shelf updates instead of destroying the shared context (which would blank the book).
    this.shelfFrozen = false;
    this.shelfLifecycle = createShelfLifecycle(this.renderer, this.scene, {
      disposeRenderer: false,
      pause: () => (this.shelfFrozen = true),
      resume: () => (this.shelfFrozen = false),
      release: () => this.releaseShelfResources(),
      restore: () => this.restoreShelfResources(),
    });
    this.lighting = new Lighting(this);
    this.magnifier = new Loupe();
    this.shelf.onSelect = (e) => this.onSelect(e);
    this.setTheme(null, true);
    this.ui.setSortLabel(this.arrangeLabel());
    this.shelf.onRowChange = (row) => this.onRowChange(row);
    this.shelf.setPlank(this.plank, this.theme === 'dark');
    this.resize();
    this.bindInput();
    await this.loadLibrary();
    this.lighting.restore(); // the room light left on last time
    this.ui.syncLight(this.lighting);
    store.persist();
    requestAnimationFrame((t) => this.frame(t));
    setTimeout(() => this.reader.warm(), 1500); // the open book's parts and shaders, before the first one opens
  }

  // ================================================================= renderer & scene
  initRenderer() {
    const r = new THREE.WebGLRenderer({ canvas: this.canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.setClearColor(0x000000, 0);
    r.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer = r;
    this.maxAniso = Math.min(8, r.capabilities.getMaxAnisotropy());
    this.canvas.addEventListener('webglcontextlost', (e) => e.preventDefault()); // (it comes back)
    this.canvas.addEventListener('webglcontextrestored', () => this.repaint());
  }

  /** A book has finished opening: freeze the shelf and release its models, deco, titles and ghost books. */
  enterReaderView() {
    if (this.shelfLifecycle) this.shelfLifecycle.enterReader();
  }

  /** A book has closed: rebuild the shelf's GPU resources on demand. */
  exitReaderView() {
    if (this.shelfLifecycle) this.shelfLifecycle.exitReader();
  }

  releaseShelfResources() {
    const shelf = this.shelf;
    if (!shelf) return;
    shelf.lift = null;
    shelf.dragging = false;
    // The open book's outside is built from its shelf model's boards, spine and cover materials; dropping that
    // model here would dispose textures the reader still renders (and WebGL would re-upload them untracked).
    const reading = this.reader && this.reader.entry;
    for (const e of shelf.all.values()) if (e !== reading) shelf.dropModel(e);
    for (const row of shelf.rows) shelf.disposeDeco(row);
    shelf.clearGhosts();
    this.titles.set([]);
  }

  restoreShelfResources() {
    const shelf = this.shelf;
    if (!shelf) return;
    shelf.group.visible = true;
    if (!shelf.all.size) shelf.buildGhosts();
    for (const row of shelf.rows) shelf.buildDeco(row);
    this.titles.set(shelf.entries.map((e) => e.meta));
    this.titles.layout();
    shelf.update(0, true);
    this.invalidate();
  }

  /**
   * The system took the graphics chip away for a while, as an iPad may from an app in the background. What is still in
   * memory three.js sends again by itself; this draws again what was only kept on the chip.
   */
  repaint() {
    loadBindings(this.renderer, () => this.invalidate());
    this.shared.paper.restore();
    this.lighting.beams.restore();
    this.stage.stale = true;
    this.reader.repaint();
    this.invalidate();
  }

  initScene() {
    const scene = new THREE.Scene();
    this.scene = scene;
    this.camera = new THREE.PerspectiveCamera(FOV, 1, 1, 1200);
    this.cameraBase = new THREE.Vector3(0, 0, 54);

    this.palette = new Palette();
    this.stage = new Stage(this); // what the books stand on
    scene.add(this.stage.mesh);
    this.lamps = new LampShow(this); // the candle and the lamps
    scene.add(this.lamps.group);
    this.titles = new Titles(this); // the titles, in a row behind the books
    scene.add(this.titles.group);

    // shared textures / materials
    const redraw = () => this.invalidate();
    // (a paper's picture loads when a book opens, or once you rest on a book on the shelf: onSelect)
    const paper = new PaperMaps(this.renderer, { aniso: this.maxAniso, changed: redraw, relief: reliefOf });
    loadBindings(this.renderer, redraw); // cloth and leather
    this.shared = { paper, edges: edgesPicture(this.maxAniso, redraw) };
  }

  get width() {
    return this.w || window.innerWidth;
  }
  get height() {
    return this.h || window.innerHeight;
  }

  resize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.w = w;
    this.h = h;
    this.lightRate = 30; // how often a second moving light is drawn; frame() lowers it where the device can't keep up
    this.strain = 0;
    const ratio = Math.min(window.devicePixelRatio || 1, 2); // (another screen, or the browser's own zoom, changes it)
    if (this.renderer.getPixelRatio() !== ratio) this.renderer.setPixelRatio(ratio);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    // framing: books ≈ 64 % of the height, but always show a few volumes either side
    const tanH = Math.tan((FOV * DEG) / 2);
    const bookH = 24.3 * 0.8;
    const aspect = w / h;
    const dH = bookH / (0.64 * 2 * tanH);
    const minW = aspect < 0.8 ? 27 : 34;
    const dW = minW / (2 * tanH * aspect);
    const dist = Math.max(dH, dW);
    const centerPx = h * 0.515;
    const yOff = ((centerPx - h / 2) / h) * 2 * tanH * dist;
    this.cameraBase.set(0, yOff, SHELF_Z + dist);
    this.camera.position.copy(this.cameraBase);
    this.camera.updateProjectionMatrix();
    if (this.stage) this.stage.stale = true;
    this.magnifier && this.magnifier.setSize(w, h, this.renderer.getPixelRatio(), this.renderer.capabilities.maxTextureSize);
    this.titles.layout();
    if (this.reader) this.reader.resize();
    if (this.ui) this.ui.placePop();
    this.invalidate();
  }

  worldPerPx(z) {
    const dist = this.cameraBase.z - z;
    return (2 * Math.tan((FOV * DEG) / 2) * dist) / this.height;
  }

  invalidate() {
    this.dirty = Math.max(this.dirty, 2);
  }

  // ================================================================= library
  async loadLibrary(selectId, { animate = false } = {}) {
    this.metas = await store.listBooks();
    // books from before one type system for every spine were given a random style (serif, mono or sans): they
    // take the house style once; a style picked later in Details stays
    const retype = this.metas.filter((m) => m.look && (m.look.type || 0) < 2);
    for (const m of retype) {
      m.look = { ...m.look, spineStyle: 'serif', type: 2 };
      // and the foils that stood apart from the rest (coral, mint) become gold
      if (['#e58a6a', '#9fd0c0'].includes(m.look.accent)) m.look.accent = '#d9ab5f';
    }
    if (retype.length) store.putBooks(retype).catch((e) => console.warn('retype', e));
    this.marks = await store.countMarks().catch(() => new Map());
    const laid = [];
    for (const m of this.metas) if (await this.lay(m)) laid.push(m);
    if (laid.length) store.putBooks(laid).catch((e) => console.warn('lay', e));
    if (reconcileShelves(this.shelves, this.metas)) saveShelves(this.shelves);
    if (!selectId) {
      const recent = [...this.metas].sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))[0];
      selectId = recent ? recent.id : null;
    }
    this.arrange(selectId, { animate });
    this.ui.setCount(this.metas.length);
    this.invalidate();
    this.backfillPaperTone();
  }

  /**
   * A cover printed on the outside is not a page inside as well (leaves.js): when that has changed for a book, or more is
   * known about it, its pages are laid on the leaves anew. Whether anything changed (then it wants saving).
   */
  async lay(meta) {
    let kept = false;
    const r = this.reader;
    const open = r.isOpen && r.meta.id === meta.id;
    if (meta.cut == null && fromFor(meta) > 1) {
      // (you wrote on page 1: it stays inside too)
      const marks = open ? r.ink.marks : await store.getMarks(meta.id).catch(() => new Map());
      if ((marks.get(1) || []).length) {
        meta.cut = 1;
        kept = true;
      }
    }
    const to = fromFor(meta);
    if (to === fromOf(meta) || (open && r.phase !== 'reading')) return kept; // (one just being opened: once it is shut)
    relay(meta, to);
    if (open) r.relaid(to);
    else this.shelf.relaid(meta);
    return true;
  }

  /**
   * The colour of a book's pages (a scan's yellowed leaves), for its page block on the shelf: measured in the background
   * after it was added, one book at a time, never while one is being read (its own pages come first) and not the very
   * large files (they get it when opened).
   */
  async backfillPaperTone() {
    if (this.toneBusy) return;
    this.toneBusy = true;
    const tried = (this.toneTried = this.toneTried || new Set());
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
      for (;;) {
        await wait(1200);
        while (this.reader.active) await wait(2500);
        // (page 1 is outside: is it a cover, and what comes behind it?)
        const unsure = (x) => x.look && x.look.coverMode === 'image' && x.pages > 1 && (x.cut == null || x.coverV !== COVER_V);
        // (the books you are reading first)
        const m = this.metas
          .filter((x) => (!x.pageTone || x.inner == null || unsure(x)) && !tried.has(x.id))
          .sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))[0];
        if (!m) break;
        tried.add(m.id);
        if (m.nativeId == null) {
          const blob = await store.getFile(m.id).catch(() => null);
          if (!blob) continue;
          if (blob.size > 150e6) {
            if (unsure(m) && m.pageTone) await this.judge(m, null).catch((err) => console.warn('cover', m.title, err));
            continue;
          }
        }
        let doc = null;
        try {
          doc = await openBookDocument(m);
          if (unsure(m)) await this.judge(m, doc);
          if (m.pageTone && m.inner != null) continue;
          const { tone, inner } = await samplePages(doc, fromOf(m));
          // the library may have been reloaded meanwhile: write to the book as it is now
          const cur = this.metas.find((x) => x.id === m.id);
          if (!cur) continue;
          cur.inner ??= inner;
          const toned = !tone || cur.pageTone;
          if (!toned) {
            cur.pageTone = tone;
            cur.toneV = TONE_V;
          }
          await store.putBook(cur);
          const e = this.shelf.all.get(cur.id);
          if (e) e.meta.inner = cur.inner;
          if (toned) continue;
          if (e) {
            e.meta.pageTone = tone;
            if (e !== this.shelf.hiddenEntry) this.shelf.syncPaper(e);
          }
          this.invalidate();
        } catch (err) {
          console.warn('paper tone', m.title, err);
        } finally {
          if (doc) closeBookDocument(doc).catch(() => {});
        }
      }
    } finally {
      this.toneBusy = false;
    }
  }

  /**
   * Page 1 is on the outside of this book: is that right (cover.js)? If it only got there by its colour, as it did before
   * COVER_V 2, it comes back inside and the book gets a cloth like any other; what you chose yourself stays. A page of print
   * is inside either way. `doc` is null for a very large file: its cover's picture and its paper's colour have to do.
   */
  async judge(meta, doc) {
    let canvas;
    if (doc) {
      const first = await doc.getPage(1);
      let width, height;
      try {
        ({ width, height } = first.getViewport({ scale: 1 }));
      } finally {
        first.cleanup();
      }
      canvas = await renderPageToCanvas(doc, 1, 1024, Math.round((1024 * height) / width));
    } else {
      const pic = await createImageBitmap(await store.getCover(meta.id));
      canvas = document.createElement('canvas');
      canvas.width = pic.width;
      canvas.height = pic.height;
      canvas.getContext('2d').drawImage(pic, 0, 0);
      pic.close();
    }
    const v = await judgeCover(canvas, doc, meta.pageTone);
    releaseCanvas(canvas);
    const cut = v.text ? 1 : meta.cut ?? (doc ? await coverCut(doc) : undefined);
    const cur = this.metas.find((x) => x.id === meta.id); // (the library may have been reloaded meanwhile)
    const r = this.reader;
    if (!cur || !cur.look || cur.look.coverMode !== 'image') return;
    if (r.isOpen && r.meta.id === cur.id) {
      this.toneTried.delete(cur.id); // (its pages stay where they are while you read: again when it is shut)
      return;
    }
    const wrong = cur.coverV !== COVER_V && v.filled && !v.designed;
    if (cur.cut !== 1) cur.cut = cut;
    cur.coverV = COVER_V;
    if (wrong) {
      const was = chooseLook(cur.id, cur.title, { ...v, designed: true });
      const { cloth, ink, accent, coverMode } = chooseLook(cur.id, cur.title, v);
      // (a cloth of your own choice stays)
      this.setLook(cur, near(cur.look.cloth, was.cloth) ? { cloth, ink, accent, coverMode } : { coverMode });
    } else {
      await this.lay(cur);
      await store.putBook(cur);
    }
  }

  // ---------------------------------------------------------------- flags
  /**
   * A tap on a flag. The first only raises it and shows where it leads, so a stray tap never takes you away;
   * tapping it again (or its label) goes there, keeping your place to go back to.
   */
  flagTap(hit, where) {
    const pk = this.peek;
    if (pk && pk.where === where && pk.flag.key === hit.flag.key && pk.entry === hit.entry) {
      this.goToFlag();
      return;
    }
    this.clearPeek();
    this.peek = { ...hit, where };
    if (where === 'shelf') this.shelf.liftFlag(hit.entry, hit.flag.key);
    this.ui.showFlagTip(hit.flag, () => this.goToFlag());
    clearTimeout(this.peekT);
    this.peekT = setTimeout(() => this.clearPeek(), this.peekMs || 6000);
    this.invalidate();
  }

  clearPeek() {
    const pk = this.peek;
    if (!pk) return;
    this.peek = null;
    clearTimeout(this.peekT);
    if (pk.where === 'shelf') this.shelf.liftFlag(pk.entry, null);
    this.ui.hideFlagTip();
    this.invalidate();
  }

  goToFlag() {
    const pk = this.peek;
    if (!pk) return;
    this.clearPeek();
    if (pk.where === 'reader') this.reader.jumpTo(pk.flag.spread);
    else if (!this.reader.isOpen) {
      this.ui.closePanel();
      this.reader.open(pk.entry, { at: pk.flag.page });
    }
  }

  /** Keep a raised flag's label beside it (or drop the flag when it has gone from view). */
  placePeek() {
    const pk = this.peek;
    if (!pk) return;
    let box = null;
    if (pk.where === 'reader') box = this.reader.isOpen ? this.reader.flagBox(pk.flag.key) : null;
    else if (!this.reader.isOpen) {
      const it = this.shelf.flagBoxes(pk.entry).find((x) => x.flag.key === pk.flag.key);
      box = it ? it.box : null;
    }
    if (!box) this.clearPeek();
    else this.ui.placeFlagTip(box);
  }

  /** Stand the books on the shelf as the current grouping and order say. */
  arrange(selectId = null, { animate = false } = {}) {
    const L = arrangeLayout(this.metas, { group: this.group, order: this.sort, reverse: this.reverse, shelves: this.shelves, marks: this.marks });
    this.shelf.setLayout(L, selectId, { animate });
    this.titles.set(this.shelf.entries.map((e) => e.meta));
    this.ui.setSortLabel(this.arrangeLabel());
  }

  arrangeLabel() {
    const g = GROUPS.find((x) => x.key === this.group) || GROUPS[0];
    const o = ORDERS.find((x) => x.key === this.sort) || ORDERS[0];
    return `${g.title} · ${o.short}${this.reverse ? ' ↓' : ''}`;
  }

  /** Change how the books stand: { group, order, reverse, plank }. The books glide to their new places. */
  async setArrangement(patch) {
    if (patch.plank) {
      this.plank = patch.plank;
      setPref('plank', this.plank);
      this.shelf.setPlank(this.plank, this.theme === 'dark');
    }
    if (patch.group) {
      this.group = patch.group;
      setPref('group', this.group);
    }
    if (patch.order) {
      if (patch.order === 'manual' && this.sort !== 'manual' && !this.metas.some((m) => m.order != null)) {
        // "My order" starts from the order the shelf shows now
        store.putBooks(seedManualOrder(sortBooks(this.metas, this.sort, this.reverse, this.marks))).catch((e) => console.warn('save order', e));
      }
      this.sort = patch.order;
      setPref('sort', this.sort);
    }
    if (patch.reverse != null) {
      this.reverse = !!patch.reverse;
      setPref('reverse', this.reverse ? '1' : '0');
    }
    this.ui.setSortLabel(this.arrangeLabel());
    if (patch.group || patch.order || patch.reverse != null) {
      if (this.reader.isOpen) {
        this.libraryDirty = true;
        return;
      }
      if (patch.order === 'marked') this.marks = await store.countMarks().catch(() => this.marks);
      const cur = this.currentMeta();
      this.arrange(cur && cur.id, { animate: true });
    }
    this.invalidate();
  }

  // ---------------------------------------------------------------- paper
  /** A book's paper, ready for the renderer: its own, or the library's (paper.js). */
  paperFor(meta) {
    return resolvePaper(meta.paper || this.libraryPaper, {
      scanTone: meta.pageTone || null,
      lived: this.livingWear ? this.livedWear(meta) : 0,
      type: fromType(meta),
      strong: this.strongThrough,
    });
  }

  /**
   * Give a book its own paper (settings, see paper.fullSettings), or back to the library's (null). `final`:
   * the change is done (a slider let go): save it and stand the shelf again (a new weight is a new thickness).
   * While the slider moves, an open book shows it at once.
   */
  setBookPaper(meta, settings, { final = true } = {}) {
    if (settings) meta.paper = { ...settings };
    else delete meta.paper;
    if (this.reader.isOpen && this.reader.meta === meta) this.reader.applyPaper(!final);
    if (!final) return;
    store.putBook(meta).catch(() => {});
    this.repaper();
  }

  /** The library's paper (every book without its own). */
  setLibraryPaper(settings, { final = true } = {}) {
    this.libraryPaper = { ...settings };
    if (this.reader.isOpen && !this.reader.meta.paper) this.reader.applyPaper(!final);
    if (!final) return;
    saveLibraryPaper(this.libraryPaper);
    this.repaper();
  }

  setLivingWear(on) {
    this.livingWear = !!on;
    saveLivingWear(this.livingWear);
    if (this.reader.isOpen) this.reader.applyPaper();
    this.repaper();
  }

  setStrongThrough(on) {
    this.strongThrough = !!on;
    saveStrongThrough(this.strongThrough);
    if (this.reader.isOpen) this.reader.applyPaper();
    this.invalidate();
  }

  /** Papers changed: page blocks recoloured, and books whose paper got thicker or thinner rebuilt. */
  repaper() {
    if (this.reader.isOpen) {
      // the open book keeps its shape until it is closed
      this.libraryDirty = true;
      for (const e of this.shelf.all.values()) if (e !== this.shelf.hiddenEntry) this.shelf.syncPaper(e);
      return;
    }
    const cur = this.currentMeta();
    this.arrange(cur && cur.id);
    this.invalidate();
  }

  /** Wear from reading (0…1): grows with the pages turned by hand, ≈ 0.15 after reading a 600-page book once. */
  livedWear(meta) {
    return 1 - Math.exp(-(meta.turns || 0) / 1800);
  }

  /** Whether leaf k of a book has been turned by hand (books wear as you read them). */
  handled(meta, k) {
    const bits = this.handledBits(meta);
    return k >= 0 && (bits[k >> 3] & (1 << (k & 7))) !== 0;
  }

  handledBits(meta) {
    let c = this.handledCache.get(meta);
    if (!c || c.src !== meta.handled) {
      const n = Math.ceil(Math.ceil((meta.pages || 1) / 2) / 8);
      const bits = new Uint8Array(n);
      try {
        if (meta.handled) {
          const raw = atob(meta.handled);
          for (let i = 0; i < Math.min(n, raw.length); i++) bits[i] = raw.charCodeAt(i);
        }
      } catch {
        /* start afresh */
      }
      c = { src: meta.handled, bits };
      this.handledCache.set(meta, c);
    }
    return c.bits;
  }

  /** A leaf turned by hand: remember it and count the turn (saved a moment later). */
  noteTurn(meta, k) {
    const bits = this.handledBits(meta);
    if (k >> 3 < bits.length) bits[k >> 3] |= 1 << (k & 7);
    meta.handled = btoa(String.fromCharCode(...bits));
    this.handledCache.get(meta).src = meta.handled;
    meta.turns = (meta.turns || 0) + 1;
    clearTimeout(this.turnSaveT);
    this.turnSave = () => {
      this.turnSave = null;
      store.putBook(meta).catch(() => {});
    };
    this.turnSaveT = setTimeout(() => this.turnSave && this.turnSave(), 2000);
  }

  /** The app is being put away or closed: whatever was still waiting to be saved is saved at once. */
  saveNow() {
    clearTimeout(this.turnSaveT);
    if (this.turnSave) this.turnSave();
    this.reader.saveNow();
  }

  // ---------------------------------------------------------------- your shelves
  createShelf(name) {
    const s = { id: newShelfId(), name: (name || '').trim().slice(0, 40) || 'New shelf' };
    this.shelves.push(s);
    saveShelves(this.shelves);
    this.relayout(null, true);
    return s;
  }

  renameShelf(id, name) {
    const s = this.shelves.find((x) => x.id === id);
    const n = (name || '').trim().slice(0, 40);
    if (!s || !n) return;
    s.name = n;
    saveShelves(this.shelves);
    const books = this.metas.filter((m) => m.shelf === id);
    for (const m of books) m.shelfName = n;
    store.putBooks(books).catch(() => {});
    this.relayout();
  }

  moveShelf(id, dir) {
    const i = this.shelves.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= this.shelves.length) return;
    [this.shelves[i], this.shelves[j]] = [this.shelves[j], this.shelves[i]];
    saveShelves(this.shelves);
    this.relayout();
  }

  async deleteShelf(id) {
    const changed = this.metas.filter((m) => m.shelf === id);
    for (const m of changed) {
      m.shelf = null;
      m.shelfName = null;
      m.section = null;
    }
    await store.putBooks(changed);
    this.shelves = this.shelves.filter((x) => x.id !== id);
    saveShelves(this.shelves);
    this.relayout();
  }

  /** Put a book on one of your shelves (null: on none). One shelf per book. */
  async setBookShelf(meta, shelfId, section = null) {
    const s = this.shelves.find((x) => x.id === shelfId);
    // sections belong to a shelf: a book changing shelves leaves its section behind
    if ((meta.shelf || null) !== (s ? s.id : null) || section != null) meta.section = s && section ? section : null;
    meta.shelf = s ? s.id : null;
    meta.shelfName = s ? s.name : null;
    await store.putBook(meta);
    this.relayout(meta.id);
  }

  /** A book's section on its shelf ('' or null: none). */
  async setBookSection(meta, name) {
    const v = (name || '').trim().slice(0, 60) || null;
    if ((meta.section || null) === v) return;
    meta.section = meta.shelf ? v : null;
    await store.putBook(meta);
    this.relayout(meta.id);
  }

  /** Rename a section of a shelf (every book in it); an empty name dissolves it. */
  async renameSection(shelfId, from, to) {
    const v = (to || '').trim().slice(0, 60) || null;
    const books = this.metas.filter((m) => m.shelf === shelfId && m.section === from);
    if (!books.length || v === from) return;
    for (const m of books) m.section = v;
    await store.putBooks(books);
    this.relayout();
  }

  /** Re-stand the books after a change, keeping the face-out book (or `selectId`). */
  relayout(selectId = null, toNewShelf = false) {
    if (this.reader.isOpen) {
      this.libraryDirty = true;
      return;
    }
    const cur = this.currentMeta();
    this.arrange(selectId || (cur && cur.id), { animate: true });
    if (toNewShelf && this.group === 'shelves') this.shelf.goToRow(this.shelves.length - 1);
    this.invalidate();
  }

  onRowChange(row) {
    this.titles.set(row.entries.map((e) => e.meta));
    this.ui.setShelfName && this.ui.setShelfName(this.shelf.mode === 'case' ? row.label : null);
  }

  sortedMetas() {
    return sortBooks(this.metas, this.sort, this.reverse, this.marks);
  }

  currentMeta() {
    if (this.reader.isOpen) return this.reader.meta;
    const e = this.shelf.entries[this.shelf.selected];
    return e ? e.meta : null;
  }

  onSelect(entry) {
    if (this.peek && this.peek.where === 'shelf' && this.peek.entry !== entry) this.clearPeek();
    // its paper's maps, ready by the time it opens: once you've rested on it a moment (not for every book scrolled
    // past, nor at launch)
    clearTimeout(this.paperPrepT);
    const type = this.paperFor(entry.meta).type;
    this.paperPrepT = setTimeout(() => this.shared.paper.prepare(type), 2500);
    if (this.theme === 'color') this.setTheme(entry.look);
  }

  /** The theme's colours, or a book's ('color'). */
  setTheme(look, now = false) {
    this.ui.setTheme(this.theme);
    this.palette.set(this.theme, look, now);
    this.invalidate();
  }

  /** The wall: plaster ('light'), black ('dark'), or the colour of the book you are at ('color'). */
  setWall(theme) {
    this.theme = theme;
    setPref('theme', theme);
    const e = this.shelf.entries[this.shelf.selected];
    this.setTheme(this.reader.isOpen ? this.reader.entry.look : e && e.look);
    this.shelf.setPlank(this.plank, this.theme === 'dark');
  }

  selectBook(id) {
    if (this.reader.isOpen) return;
    this.shelf.selectById(id);
  }

  openSelected() {
    if (this.reader.isOpen || !this.shelf.entries.length) return;
    const e = this.shelf.entries[this.shelf.selected];
    if (!e) return;
    this.ui.closePanel();
    if (Math.abs(this.shelf.p - this.shelf.selected) > 0.02 || Math.abs(e.yaw) > 0.05) {
      // let the book finish turning face-out first
      this.pending = { id: e.meta.id };
      this.shelf.select(this.shelf.selected);
      return;
    }
    this.reader.open(e);
  }

  openBookById(id, page) {
    const meta = this.metas.find((m) => m.id === id);
    if (!meta) return;
    if (this.reader.isOpen) {
      if (this.reader.meta.id === id) {
        if (page) this.reader.goToPage(page);
        return;
      }
      this.pending = { id, page };
      this.reader.close();
      return;
    }
    // opened at a page: where you were reading is kept to go back to
    this.pending = { id, at: page || null };
    this.selectBook(id);
  }

  async onReaderClosed(entry) {
    if (this.magnifier.enabled) this.toggleMagnifier();
    if (this.theme === 'color') this.setTheme(this.shelf.entries[this.shelf.selected]?.look);
    if (await this.lay(entry.meta)) await store.putBook(entry.meta).catch(() => {});
    if (this.pending && this.pending.remove) {
      const meta = this.pending.remove;
      this.pending = null;
      this.removeBook(meta);
      return;
    }
    if (this.pending && this.pending.removeMany) {
      const metas = this.pending.removeMany;
      this.pending = null;
      this.removeBooks(metas);
      return;
    }
    if (this.libraryDirty) {
      // books were added or the order changed while reading
      this.libraryDirty = false;
      await this.loadLibrary(entry && entry.meta.id);
    }
    if (this.pending && this.pending.id) {
      const { id, page } = this.pending;
      this.pending = null;
      this.openBookById(id, page);
    }
  }

  async updateMeta(meta, { retexture = false } = {}) {
    await store.putBook(meta);
    if (retexture) {
      this.shelf.refreshEntry(meta);
      this.titles.set(this.shelf.entries.map((e) => e.meta));
    }
    this.invalidate();
  }

  setLook(meta, patch) {
    const look = { ...meta.look, ...patch };
    if (patch.cloth) {
      const dark = luminance(look.cloth) < 0.3;
      look.ink = dark ? '#efebe2' : '#1f1d1a';
      if (dark && luminance(look.accent) < 0.3) look.accent = '#d9ab5f';
      if (!dark && luminance(look.accent) > 0.4) look.accent = '#1d1b19';
    }
    meta.look = look;
    const e = this.shelf.all.get(meta.id);
    if (e) e.look = look;
    if (patch.coverMode) {
      if (meta.coverV !== COVER_V && meta.cut !== 1) delete meta.cut; // (a page of print, perhaps: to be looked at)
      meta.coverV = COVER_V;
      this.recover(meta);
    }
    this.updateMeta(meta, { retexture: true });
    if (this.theme === 'color') this.setTheme(look);
  }

  /** Its cover went outside or came back in. */
  async recover(meta) {
    if (await this.lay(meta)) await store.putBook(meta).catch(() => {});
    if (this.toneTried) this.toneTried.delete(meta.id);
    this.backfillPaperTone(); // (what isn't known about it yet)
  }

  /** Bind every book in cloth or leather, and new books too. */
  async setMaterialAll(kind) {
    setDefaultBinding(kind);
    for (const meta of this.metas) {
      if ((meta.look.material || 'cloth') === kind) continue;
      meta.look = { ...meta.look, material: kind };
      const e = this.shelf.entries.find((x) => x.meta.id === meta.id);
      if (e) {
        e.meta = meta;
        e.look = meta.look;
        if (e.mats) restyleBookMaterials(e.mats, meta.look);
      }
      await store.putBook(meta);
    }
    this.invalidate();
  }

  async removeBook(meta) {
    if (this.reader.isOpen && this.reader.meta.id === meta.id) {
      this.pending = { remove: meta };
      this.reader.close();
      return;
    }
    await store.deleteBook(meta.id);
    const row = this.shelf.entries;
    const idx = this.shelf.selected;
    const next = row[idx + 1] || row[idx - 1];
    await this.loadLibrary(next && next.meta.id !== meta.id ? next.meta.id : null);
  }

  /** Delete several books at once (the index's select mode): the open one closes first; the library reloads once. */
  async removeBooks(metas) {
    if (!metas.length) return;
    const ids = new Set(metas.map((m) => m.id));
    if (this.reader.isOpen && ids.has(this.reader.meta.id)) {
      this.pending = { removeMany: metas };
      this.reader.close();
      return;
    }
    for (const m of metas) await store.deleteBook(m.id);
    const cur = this.currentMeta();
    await this.loadLibrary(cur && !ids.has(cur.id) ? cur.id : null);
  }

  async exportBook(meta) {
    try {
      this.ui.toast('Exporting…', 6000);
      const res = await exportAnnotated(meta);
      if (res.savedNative) {
        this.ui.hideToast();
        if (res.canceled) return;
        this.ui.toast(res.count ? `Exported with ${res.count} mark${res.count === 1 ? '' : 's'}` : 'Exported');
        return;
      }
      const { blob, name, count } = res;
      if (await this.giveFile(new File([blob], name, { type: 'application/pdf' }), meta.title)) this.ui.toast(count ? `Exported with ${count} mark${count === 1 ? '' : 's'}` : 'Exported');
    } catch (err) {
      console.error(err);
      this.ui.toast('Export failed: ' + (err.message || err));
    }
  }

  /** Hand a file over: on a tablet to its share sheet, else as a download. False: it was turned down. */
  async giveFile(file, title, tapped = false) {
    if (navigator.canShare && this.isTouch && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title });
        return true;
      } catch (err) {
        if (err.name === 'AbortError') return false;
        // (it took longer to make than a tap counts for: one more)
        if (err.name === 'NotAllowedError' && !tapped) return (await this.ui.offer(file.name)) ? this.giveFile(file, title, true) : false;
      }
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = file.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    return true;
  }

  /** Everything in one file (backup.js). */
  async backUp() {
    if (this.backing) return;
    this.backing = true;
    try {
      this.saveNow();
      const file = await makeBackup(this.metas, (i, n, title) => this.ui.toast(title || 'Backup', 60000, (i + 0.5) / n));
      this.ui.hideToast();
      if (file && file.savedNative) {
        if (!file.canceled) this.ui.toast(`${this.metas.length} ${this.metas.length === 1 ? 'book' : 'books'} saved`, 3000);
        return;
      }
      if (await this.giveFile(file, 'Folio')) this.ui.toast(`${this.metas.length} ${this.metas.length === 1 ? 'book' : 'books'} saved`, 3000);
    } catch (err) {
      console.error('backup', err);
      this.ui.toast('The backup failed: ' + (err.message || err), 7000);
    } finally {
      this.backing = false;
    }
  }

  /** … and brought back: what is missing here is added, nothing is taken away. */
  bringBack(file) {
    return this.queueImport(1, async () => {
      const back = await openBackup(file);
      if (!back) return this.ui.toast('That is not a Folio backup', 5000);
      this.saveNow();
      const res = await restoreBackup(back, this.metas, (i, n, title) => this.ui.toast(title, 60000, (i + 0.5) / n));
      if (res.settings) {
        location.reload(); // (the settings came along: they count from the start)
        return;
      }
      this.shelves = loadShelves();
      const parts = [`${res.added.length} added`];
      if (res.joined) parts.push(`${res.joined} already here`);
      if (res.lost.length) parts.push(`no PDF for ${res.lost.slice(0, 2).join(', ')}${res.lost.length > 2 ? ` and ${res.lost.length - 2} more` : ''}`);
      this.ui.toast(parts.join(', '), res.lost.length ? 9000 : 3000);
      if (this.reader.isOpen) {
        this.metas = await store.listBooks().then((all) => all.map((m) => this.metas.find((x) => x.id === m.id) || m)); // (the open book stays the same object)
        this.libraryDirty = true;
        if (res.marked.includes(this.reader.meta.id)) await this.reader.reloadMarks();
        this.reader.syncFlags();
      } else await this.loadLibrary(res.added.length ? res.added[res.added.length - 1].id : null);
    });
  }

  async pickFiles() {
    const call = globalThis.mygo && globalThis.mygo.call;
    if (typeof call === 'function') {
      try {
        const books = await call('Service.ImportDialog');
        if (books && books.length) await this.addNativeBooks(books);
        return;
      } catch (err) {
        console.warn('native import', err);
      }
    }
    const input = document.getElementById('file-input');
    input.value = '';
    input.click();
  }

  addNativeBooks(books) {
    const shelfId = this.shelf.mode === 'case' ? this.shelf.row.shelfId : null;
    const s = this.shelves.find((x) => x.id === shelfId);
    return this.queueImport(books.length, async () => {
      const res = await importNativeBooks(books, this.metas, (i, n, name) => this.ui.toast(name, 60000, (i + 0.5) / n), {
        shelf: s ? s.id : null,
        shelfName: s ? s.name : null,
        order: this.sort === 'manual' ? Math.max(0, ...this.metas.map((m) => m.order || 0)) + 1024 : null,
      });
      this.importDone({ added: res.added.length, skipped: res.skipped.length, failed: res.failed }, 2200);
      if (res.added.length && !this.reader.isOpen) {
        this.metas = await store.listBooks();
        await this.loadLibrary(res.added[res.added.length - 1].id);
      } else if (res.added.length) {
        this.metas = await store.listBooks();
        this.libraryDirty = true;
      }
    });
  }

  pickFolder() {
    const input = document.getElementById('folder-input');
    input.value = '';
    input.click();
  }

  /**
   * Add a whole folder as one of your shelves; its subfolders become sections on it. Several folders (dropped
   * together) give several shelves. A shelf of the same name gets the new books; books already in the library
   * that stand on no shelf join it. The bookcase shows the shelf while it fills.
   */
  addFolder(files, pathOf) {
    return this.queueImport(files.length, () => this.takeFolder(files, pathOf));
  }

  async takeFolder(files, pathOf) {
    let groups = folderShelves(files, pathOf);
    if (!groups.length) {
      this.ui.toast('No PDFs in that folder', 2600);
      return;
    }
    // without folder paths (an older iPad) the files still make one new shelf; loose files dropped beside
    // folders are added the ordinary way
    const loose = groups.find((g) => !g.name);
    if (loose && groups.length === 1) loose.name = 'New shelf';
    else if (loose) groups = groups.filter((g) => g !== loose);
    const total = groups.reduce((n, g) => n + g.files.length, 0);
    const reading = this.reader.isOpen;
    let done = 0;
    let lastId = null;
    const report = { added: 0, moved: 0, skipped: 0, failed: [], shelves: [] };
    try {
      if (this.group !== 'shelves') {
        this.group = 'shelves';
        setPref('group', this.group);
        this.ui.setSortLabel(this.arrangeLabel());
      }
      for (const g of groups) {
        const name = g.name.trim().slice(0, 40) || 'New shelf';
        let s = this.shelves.find((x) => x.name.toLowerCase() === name.toLowerCase());
        if (!s) {
          s = { id: newShelfId(), name };
          this.shelves.push(s);
          saveShelves(this.shelves);
        }
        report.shelves.push(s);
        // show the shelf straight away, and let it fill
        if (!reading) {
          this.arrange(null, { animate: true });
          const ri = this.shelf.rows.findIndex((r) => r.shelfId === s.id);
          if (ri >= 0) this.shelf.goToRow(ri);
        }
        const order = this.sort === 'manual' ? Math.max(0, ...this.metas.map((m) => m.order || 0)) + 1024 : null;
        const res = await importFiles(
          g.files,
          this.metas,
          (i, n, fname) => this.ui.toast(fname, 60000, (done + i + 0.5) / total),
          {
            shelf: s.id,
            shelfName: s.name,
            order,
            sectionFor: (f) => g.sectionOf.get(f),
            onAdded: (m) => {
              this.metas.push(m);
              lastId = m.id;
              this.importTick(m.id);
            },
          },
        );
        done += g.files.length;
        const moved = [];
        for (const { meta, file } of res.known) {
          if (meta.shelf) continue;
          meta.shelf = s.id;
          meta.shelfName = s.name;
          meta.section = g.sectionOf.get(file) || null;
          moved.push(meta);
        }
        if (moved.length) await store.putBooks(moved);
        report.added += res.added.length;
        report.moved += moved.length;
        report.skipped += res.skipped.length - moved.length;
        report.failed.push(...res.failed);
      }
      // the summary
      const said = [];
      const shelfNames = report.shelves.map((x) => `“${x.name}”`).join(', ');
      if (report.added || report.moved) {
        const n = report.added + report.moved;
        const secs = new Set(this.metas.filter((m) => report.shelves.some((x) => x.id === m.shelf) && m.section).map((m) => m.shelf + '|' + m.section)).size;
        said.push(`${n} added to ${shelfNames}${secs ? ` in ${secs} section${secs === 1 ? '' : 's'}` : ''}`);
      } else said.push(`Nothing new for ${shelfNames}`);
      this.importDone({ skipped: report.skipped, failed: report.failed, said }, 4200);
      clearTimeout(this.importT);
      this.importT = 0;
      if (reading) this.libraryDirty = true;
      else {
        await this.loadLibrary(lastId || (this.currentMeta() && this.currentMeta().id));
        const last = report.shelves[report.shelves.length - 1];
        const ri = this.shelf.rows.findIndex((r) => r.shelfId === last.id);
        if (ri >= 0 && ri !== this.shelf.r) this.shelf.goToRow(ri);
      }
    } finally {
      clearTimeout(this.importT);
      this.importT = 0;
    }
    if (loose && loose.name === '') this.addFiles(loose.files); // (next in the queue)
  }

  /** While a folder comes in: stand the new books on the shelf every couple of seconds. */
  importTick(id) {
    if (this.reader.isOpen || this.importT) return;
    this.importT = setTimeout(() => {
      this.importT = 0;
      if (this.reader.isOpen || this.shelf.lift) return;
      const cur = this.currentMeta();
      const r = this.shelf.r;
      this.arrange(this.shelf.entries.length ? cur && cur.id : id, { animate: true });
      if (this.shelf.r !== r && r < this.shelf.rows.length) this.shelf.goToRow(r);
      this.ui.setCount(this.metas.length);
    }, 1800);
  }

  /** What a finished import has to say; while more waits, it is kept for the end. `said`: about a folder's shelves. */
  importDone({ added = 0, skipped = 0, failed = [], said = [] }, ms) {
    const t = (this.imported ||= { added: 0, skipped: 0, failed: [], said: [] });
    t.added += added;
    t.skipped += skipped;
    t.failed.push(...failed);
    t.said.push(...said);
    if (this.importing > 1) return;
    this.imported = null;
    const parts = t.said;
    if (t.added) parts.push(`${t.added} added`);
    if (t.skipped) parts.push(`${t.skipped} already here`);
    const n = t.failed.length;
    if (n) parts.push(`can’t read ${t.failed.slice(0, 2).join(', ')}${n > 2 ? ` and ${n - 2} more` : ''}`);
    const msg = parts.join(', ') || 'Nothing new';
    this.ui.toast(msg[0].toUpperCase() + msg.slice(1), n ? 9000 : ms);
  }

  /**
   * One lot of books comes in at a time. What is chosen meanwhile waits its turn, and says so. `importing`: how many lots
   * are still to be done.
   */
  queueImport(count, job) {
    if (this.importing) this.ui.toast(`${count} more to come`, 1600);
    this.importing = (this.importing || 0) + 1;
    this.imports = (this.imports || Promise.resolve()).then(job).catch((err) => {
      console.error('import', err);
      this.ui.toast('Import failed: ' + (err.message || err), 6000);
    }).finally(() => this.importing--);
    return this.imports;
  }

  addFiles(files) {
    const back = files.filter((f) => /\.zip$/i.test(f.name));
    for (const f of back) this.bringBack(f);
    files = files.filter((f) => !back.includes(f));
    if (!files.length) return this.imports;
    // in the bookcase, new books go onto the shelf you are looking at (now, not when their turn comes)
    const shelfId = this.shelf.mode === 'case' ? this.shelf.row.shelfId : null;
    return this.queueImport(files.length, () => this.takeFiles(files, shelfId));
  }

  async takeFiles(files, shelfId) {
    const s = this.shelves.find((x) => x.id === shelfId);
    const res = await importFiles(
      files,
      this.metas,
      (i, n, name) => this.ui.toast(name, 60000, (i + 0.5) / n),
      { shelf: s ? s.id : null, shelfName: s ? s.name : null, order: this.sort === 'manual' ? Math.max(0, ...this.metas.map((m) => m.order || 0)) + 1024 : null },
    );
    this.importDone({ added: res.added.length, skipped: res.skipped.length, failed: res.failed }, 2200);
    if (res.added.length && !this.reader.isOpen) {
      this.metas = await store.listBooks();
      await this.loadLibrary(res.added[res.added.length - 1].id);
    } else if (res.added.length) {
      this.metas = await store.listBooks();
      this.libraryDirty = true;
    }
  }

  toggleMagnifier() {
    this.magnifier.enabled = !this.magnifier.enabled;
    if (this.magnifier.enabled) this.magnifier.point(this.width / 2, this.height / 2, true);
    this.ui.setMagnifier(this.magnifier.enabled);
    this.reader.onZoomSettled(); // (finer pages for it to look at)
    this.invalidate();
  }

  // ================================================================= input
  bindInput() {
    const c = this.canvas;
    window.addEventListener('resize', () => this.resize());
    // moved to another screen: the same size, but other pixels
    const watch = () =>
      matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => (this.resize(), watch()), { once: true });
    watch();
    document.addEventListener('gesturestart', (e) => e.preventDefault());
    document.addEventListener('dblclick', (e) => e.preventDefault(), { passive: false });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    const input = document.getElementById('file-input');
    input.addEventListener('change', () => {
      const files = [...(input.files || [])];
      input.value = ''; // (so that the same file can be chosen again)
      if (files.length) this.addFiles(files);
    });
    const back = document.getElementById('backup-input');
    back.addEventListener('change', () => {
      const [file] = back.files || [];
      back.value = '';
      if (file) this.bringBack(file);
    });
    const folder = document.getElementById('folder-input');
    folder.addEventListener('change', () => {
      const files = [...(folder.files || [])];
      folder.value = '';
      if (files.length) this.addFolder(files);
    });

    c.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    window.addEventListener('pointermove', (e) => this.onPointerMove(e));
    window.addEventListener('pointerup', (e) => this.onPointerUp(e));
    window.addEventListener('pointercancel', (e) => this.onPointerUp(e));
    c.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    window.addEventListener('keydown', (e) => this.onKey(e));
    // is Ctrl (⌘) really held? a pinch on a touchpad only says so (see wheelZoom)
    for (const type of ['keydown', 'keyup']) window.addEventListener(type, (e) => (this.ctrlDown = e.ctrlKey || e.metaKey), true);
    window.addEventListener('blur', () => (this.ctrlDown = false));
    window.addEventListener('pagehide', () => this.saveNow());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.saveNow();
      else {
        this.lastT = performance.now() / 1000;
        this.invalidate();
      }
    });

    // drag & drop
    let dragDepth = 0;
    const drop = document.getElementById('drop');
    window.addEventListener('dragenter', (e) => {
      if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
      dragDepth++;
      drop.hidden = false;
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) drop.hidden = true;
    });
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragDepth = 0;
      drop.hidden = true;
      const files = [...(e.dataTransfer?.files || [])];
      const items = e.dataTransfer?.items;
      // a dropped folder becomes a shelf (the entries must be taken while the event lasts)
      const walk = items && items.length && items[0].webkitGetAsEntry ? filesFromDrop(items) : null;
      if (walk)
        walk
          .then(({ pairs, hasFolder }) => {
            if (!hasFolder) return files.length && this.addFiles(files);
            const paths = new Map(pairs);
            return this.addFolder(
              pairs.map((p) => p[0]),
              (f) => paths.get(f),
            );
          })
          .catch(() => files.length && this.addFiles(files));
      else if (files.length) this.addFiles(files);
    });
  }

  ndc(x, y) {
    return new THREE.Vector2((x / this.width) * 2 - 1, -(y / this.height) * 2 + 1);
  }

  onPointerDown(e) {
    if (this.reader.isOpen && this.ui.chromeHidden && (e.clientY < 70 || e.clientY > this.height - 90) && !this.reader.hitBook(e.clientX, e.clientY)) {
      this.ui.pokeChrome(); // a touch at the top or bottom edge brings the bars back (but a page's corner is there to be taken hold of)
      return;
    }
    try {
      this.canvas.setPointerCapture?.(e.pointerId);
    } catch {
      /* a pointer the browser no longer tracks: carry on without capture */
    }
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const beside = this.ui.panelMode && e.pointerType !== 'mouse'; // (a tap beside a panel closes it, and turns nothing)
    if (beside) this.ui.closePanel();
    // a touch beside a popover closes it, and does nothing else (but a pen that comes down writes at once)
    if (this.ui.closePopovers() && !(this.reader.isOpen && this.reader.tool)) return;
    if (this.lens) {
      // two fingers move and zoom the page, glass or not
      const l = this.lens;
      this.lens = null;
      this.reader.pointerDown({ pointerId: l.id, pointerType: 'touch', clientX: l.x, clientY: l.y, timeStamp: e.timeStamp });
    } else if (this.magnifier.enabled && this.reader.isOpen && e.pointerType === 'touch' && !this.reader.tool && !this.reader.pointers.size) {
      // take hold of it where the finger is; anywhere else, it comes to the finger
      const m = this.magnifier;
      const on = m.holds(e.clientX, e.clientY);
      this.lens = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: on ? m.target.x - e.clientX : 0, dy: on ? m.target.y - e.clientY : -70 };
      m.point(e.clientX + this.lens.dx, e.clientY + this.lens.dy);
      this.invalidate();
      return;
    }
    if (this.reader.isOpen) {
      this.reader.pointerDown(e);
      if (beside && this.reader.gesture) this.reader.gesture.quiet = true;
      return;
    }
    const sp = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: performance.now(), moved: false, lx: e.clientX, ly: e.clientY, lt: performance.now(), vx: 0, vy: 0, type: e.pointerType, axis: null, lift: false };
    this.shelfPointer = sp;
    // press and hold a book to lift it and carry it to a new place
    clearTimeout(this.liftTimer);
    this.liftTimer = setTimeout(() => {
      if (this.shelfPointer !== sp || sp.moved || this.reader.isOpen) return;
      const hit = this.shelf.pick(this.ndc(sp.x0, sp.y0));
      if (!hit || !hit.entry || hit.entry.row !== this.shelf.r) return;
      if (this.shelf.liftStart(hit.entry, sp.x0)) {
        sp.lift = true;
        navigator.vibrate && navigator.vibrate(8);
      }
    }, this.liftMs || 430);
  }

  onPointerMove(e) {
    if (this.reader.isOpen && e.pointerType === 'mouse' && !e.buttons) {
      // the mouse near the top or the bottom brings the bars; while you're close to the text, only right at the edge, and if it stays
      const near = this.reader.zoomed;
      clearTimeout(this.edgeT);
      if (e.clientY < (near ? 60 : 80) || e.clientY > this.height - (near ? 60 : 110)) {
        if (near && this.ui.chromeHidden) this.edgeT = setTimeout(() => this.reader.isOpen && this.ui.pokeChrome(), 200);
        else this.ui.pokeChrome();
      }
    }
    if (this.magnifier.enabled && this.reader.isOpen) {
      if (this.lens && this.lens.id === e.pointerId) {
        this.magnifier.point(e.clientX + this.lens.dx, e.clientY + this.lens.dy);
        this.lens.x = e.clientX;
        this.lens.y = e.clientY;
        this.invalidate();
        return;
      }
      if (e.pointerType === 'mouse') {
        this.magnifier.point(e.clientX, e.clientY);
        this.invalidate();
      }
    }
    if (this.reader.isOpen) {
      this.reader.pointerMove(e);
      return;
    }
    const sp = this.shelfPointer;
    if (sp && sp.id === e.pointerId) {
      const dx = e.clientX - sp.x0;
      const dy = e.clientY - sp.y0;
      const now = performance.now();
      const dt = Math.max(1, now - sp.lt);
      sp.vx = sp.vx * 0.5 + (((e.clientX - sp.lx) / dt) * 1000) * 0.5;
      sp.vy = sp.vy * 0.5 + (((e.clientY - sp.ly) / dt) * 1000) * 0.5;
      sp.lx = e.clientX;
      sp.ly = e.clientY;
      sp.lt = now;
      if (sp.lift) {
        this.shelf.liftMove(e.clientX);
        return;
      }
      if (!sp.moved && Math.hypot(dx, dy) > 6) {
        sp.moved = true;
        clearTimeout(this.liftTimer);
        this.clearPeek();
        // up and down moves between the bookcase's shelves; sideways browses
        sp.axis = this.shelf.mode === 'case' && Math.abs(dy) > Math.abs(dx) * 1.2 ? 'y' : 'x';
        if (sp.axis === 'y') this.shelf.rowDragStart();
        else this.shelf.dragStart();
      }
      if (sp.moved) {
        if (sp.axis === 'y') this.shelf.rowDragMove(dy);
        else this.shelf.dragMove(dx);
      }
      return;
    }
    if (e.pointerType === 'mouse' && !e.buttons) this.shelfHover(e.clientX, e.clientY);
  }

  onPointerUp(e) {
    if (this.lens && this.lens.id === e.pointerId) {
      this.lens = null;
      return;
    }
    if (this.reader.isOpen) {
      this.reader.pointerUp(e);
      return;
    }
    const sp = this.shelfPointer;
    if (!sp || sp.id !== e.pointerId) return;
    this.shelfPointer = null;
    clearTimeout(this.liftTimer);
    if (sp.lift) {
      this.placeLifted(this.shelf.liftEnd());
      return;
    }
    if (sp.moved) {
      const still = performance.now() - sp.lt > 80;
      if (sp.axis === 'y') this.shelf.rowDragEnd(still ? 0 : sp.vy);
      else this.shelf.dragEnd(still ? 0 : sp.vx);
      return;
    }
    if (e.type === 'pointercancel') return;
    // tap / click on the shelf: the face-out book opens; a spine is brought forward first; a section's label
    // brings that section; a shelf's name plate opens the shelf's settings
    // a flag on the face-out book: the first tap raises it, a second opens the book there
    const fh = this.shelf.pickFlag(e.clientX, e.clientY);
    if (fh) return void this.flagTap(fh, 'shelf');
    this.clearPeek();
    const hit = this.shelf.pick(this.ndc(e.clientX, e.clientY));
    if (!hit) return;
    if (hit.tab) return void this.shelf.select(hit.tab.section.from);
    if (hit.plate) return void this.ui.openShelfPanel(hit.plate.row);
    if (hit.entry.row !== this.shelf.r) {
      // a book on another shelf of the bookcase: go there
      this.shelf.selectById(hit.entry.meta.id);
      return;
    }
    const i = this.shelf.entryIndex(hit.entry);
    if (i === this.shelf.selected && Math.abs(hit.entry.yaw) < 0.3) this.openSelected();
    else this.shelf.select(i);
  }

  /** A carried book was put down: give it its place in your own order. */
  placeLifted(res) {
    if (!res) return Promise.resolve();
    let changed;
    // on your own shelves a book can be carried into another section
    const meta = res.entry.meta;
    const newSection = res.section !== undefined && (meta.section || '') !== res.section;
    if (newSection) meta.section = res.section || null;
    if (this.sort !== 'manual') {
      // from now on the shelf keeps the order you make; start from what it shows (with the move)
      const shown = [];
      for (const r of this.shelf.rows) for (const e of r.entries) shown.push(e.meta);
      const rest = this.metas.filter((m) => !shown.includes(m));
      changed = seedManualOrder([...shown, ...rest]);
      this.sort = 'manual';
      this.reverse = false;
      setPref('sort', this.sort);
      setPref('reverse', '0');
      this.ui.setSortLabel(this.arrangeLabel());
    } else {
      res.entry.meta.order = orderBetween(res.prev && res.prev.meta, res.next && res.next.meta);
      changed = [res.entry.meta];
    }
    if (newSection && !changed.includes(meta)) changed.push(meta);
    this.titles.set(this.shelf.entries.map((x) => x.meta));
    if (newSection) {
      // a section may have emptied: stand the shelf again from the books
      this.arrange(meta.id, { animate: true });
    }
    this.invalidate();
    return store.putBooks(changed).catch((e) => console.warn('save order', e));
  }

  shelfHover(x, y) {
    const hit = this.shelf.pickFlag(x, y) || this.shelf.pick(this.ndc(x, y));
    this.canvas.style.cursor = hit ? 'pointer' : 'default';
  }

  onWheel(e) {
    e.preventDefault();
    if (this.reader.isOpen) {
      this.reader.wheel(e);
      return;
    }
    // in the bookcase, a vertical wheel moves between shelves (one shelf per gesture)
    if (this.shelf.mode === 'case' && Math.abs(e.deltaY) > Math.abs(e.deltaX) * 1.5) {
      const now = performance.now();
      if (Math.abs(e.deltaY) > 4 && now - (this.rowWheelT || 0) > 380) this.shelf.stepRow(e.deltaY > 0 ? 1 : -1);
      if (Math.abs(e.deltaY) > 4) this.rowWheelT = now;
      return;
    }
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    this.shelf.wheel(e.deltaMode === 1 ? d * 30 : d);
  }

  onKey(e) {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;
    if (this.reader.isOpen && !READING_KEYS.has(e.key)) this.ui.pokeChrome();
    if (e.key === 'Escape') {
      if (this.ui.escape()) return;
      if (this.peek) return this.clearPeek();
    }
    if (e.key === '/' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f')) {
      if (this.metas.length) this.ui.openSearch();
      e.preventDefault();
      return;
    }
    const plain = !e.ctrlKey && !e.metaKey;
    if (plain && (e.key === 'l' || (e.key === 'c' && this.reader.isOpen))) {
      this.ui.toggleLightPop();
      e.preventDefault();
      return;
    }
    if (this.reader.isOpen) {
      if (e.key === 'm') {
        this.toggleMagnifier();
        e.preventDefault();
        return;
      }
      if (this.reader.key(e)) e.preventDefault();
      return;
    }
    switch (e.key) {
      case 'ArrowRight':
        this.shelf.step(1);
        e.preventDefault();
        break;
      case 'ArrowLeft':
        this.shelf.step(-1);
        e.preventDefault();
        break;
      case 'ArrowDown':
      case 'ArrowUp':
        if (this.shelf.mode === 'case') {
          this.shelf.stepRow(e.key === 'ArrowDown' ? 1 : -1);
          e.preventDefault();
        }
        break;
      case 'Enter':
      case ' ':
        this.openSelected();
        e.preventDefault();
        break;
      case 'd':
        this.ui.openDetails(this.currentMeta());
        break;
      case 'i':
        this.ui.openIndex();
        break;
      case 'o':
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          this.pickFiles();
        }
        break;
    }
  }

  /** The candle (kept for scripts and old tests). */
  get candle() {
    return this.lighting.candle;
  }
  lightCandle(minutes) {
    this.lighting.lightCandle(minutes);
    this.ui.syncLight(this.lighting);
  }

  /** Debug/testing: step the simulation by `sec` seconds without waiting for frames. */
  advance(sec, step = 1 / 60) {
    const n = Math.max(1, Math.round(sec / step));
    this.stepping = true; // (work that is spread over frames is done at once)
    for (let i = 0; i < n; i++) {
      const dt = sec / n;
      this.clock += dt;
      this.shelf.update(dt);
      this.reader.update(dt, this.clock);
      this.lighting.update(dt);
      this.palette.update(dt, this.lighting.evening);
    }
    this.stepping = false;
    this.invalidate();
  }

  // ================================================================= loop
  frame(tms) {
    requestAnimationFrame((t) => this.frame(t));
    if (document.hidden) return;
    const t = tms / 1000;
    const gap = t - this.lastT;
    const dt = Math.min(0.05, Math.max(0, gap)) * this.timeScale;
    this.lastT = t;
    if (this.lightOnly && gap < 1) this.strain += ((gap > 0.025 ? 1 : 0) - this.strain) * 0.08;
    this.lightOnly = false;
    if (this.strain > 0.5) this.lightRate = 15; // (this device can't draw them faster without working hard all the time)
    this.clock += dt;

    let busy = false;
    if (!this.shelfFrozen && this.shelf.update(dt)) busy = true;
    if (this.reader.update(dt, this.clock)) busy = true;
    if (this.magnifier.enabled && this.magnifier.update(dt)) busy = true;
    const lightFps = this.lighting.update(dt);
    if (this.palette.update(dt, this.lighting.evening)) busy = true;
    if (this.lighting.candleLit && t - (this.lightUiT || 0) > 0.5) {
      this.lightUiT = t;
      this.ui.syncLight(this.lighting);
    }

    // pending open once the shelf has settled
    if (this.pending && this.pending.id && !this.pending.page && !this.reader.isOpen) {
      const e = this.shelf.entries[this.shelf.selected];
      if (e && e.meta.id === this.pending.id && Math.abs(this.shelf.p - this.shelf.selected) < 0.02 && Math.abs(e.yaw) < 0.04) {
        const at = this.pending.at ?? null;
        this.pending = null;
        this.reader.open(e, { at });
      }
    }

    if (!this.shelfFrozen && this.titles.update(dt, this.shelf.p)) busy = true;
    if (this.peek) this.placePeek();

    // camera: zoom/pan while reading
    const cam = this.camera;
    const z = this.reader.isOpen ? this.reader.zoom : 1;
    const px = this.reader.isOpen ? this.reader.pan.x : 0;
    const py = this.reader.isOpen ? this.reader.pan.y : 0;
    if (cam.zoom !== z || cam.position.x !== this.cameraBase.x + px || cam.position.y !== this.cameraBase.y + py) {
      cam.zoom = z;
      cam.position.set(this.cameraBase.x + px, this.cameraBase.y + py, this.cameraBase.z);
      cam.updateProjectionMatrix();
      this.stage.stale = true;
      busy = true;
    }
    if (busy) this.dirty = Math.max(this.dirty, 2);
    // a light alone needs only the frames it asks for (flames, leaves and rain 30 a second, or 15 where that is
    // hard work, a lamp none): kinder to the battery during a long sitting
    if (lightFps && !busy && this.dirty === 0 && t - (this.lastRenderT || 0) >= 1 / (lightFps + 1)) {
      this.dirty = 1;
      this.lightOnly = true;
    }
    if (this.dirty > 0) {
      this.lastRenderT = t;
      this.dirty--;
      this.lighting.beforeRender(this.renderer);
      this.lamps.update();
      this.reader.beforeRender(this.renderer, cam);
      this.stage.render(this.renderer, cam);
      // The page's background is drawn here too, so that every pixel leaves this canvas finished. (A clear canvas over the
      // page would have to ask the browser to add light to it, and not every browser does: some cut it off.)
      this.renderer.setClearColor(this.palette.bg, 1);
      this.renderer.render(this.scene, cam);
      this.renderer.setClearColor(0x000000, 0);
      if (this.magnifier.enabled && this.reader.isOpen) this.magnifier.render(this.renderer, this.scene, cam, this.stage.uniforms.under.value, this.reader.model.group.position.z);
    }
  }
}

const app = new App();
window.folio = app;
app.init().catch((err) => {
  console.error(err);
  document.body.insertAdjacentHTML('beforeend', `<p style="position:fixed;left:16px;bottom:60px;font:12px monospace">Could not start: ${String(err.message || err)}</p>`);
});
