// The open book: how it opens and closes, its frame-by-frame life, flags, paper, tools and the bar. Turning leaves,
// gestures, the fit on screen and the pages' images are in modules of their own, joined on at the end.
import * as THREE from 'three';
import { OpenBook } from './openbook.js';
import { Leaf } from './leaf.js';
import { LV, NR } from './airleaf.js';
import { NARC, STATIONS } from './block.js';
import { BookLight } from './booklight.js';
import { seedOf } from './years.js';
import { END_TINT, dressOpenBook, lightUniforms, openBookMaterials } from './bookmats.js';
import { bindingKind, bindingMaps } from './binding.js';
import { firstInside, leavesOf, moved, onRight, pageOf, pagesAt, spreadOf } from './leaves.js';
import { FLAG, flagsOf, makeFlagMesh, flagMatrix, flagScreenBox, pickBox } from './markers.js';
import { applyPaper } from './paper.js';
import { InkLayer } from './ink.js';
import { clearPageCache, closeBookDocument, openBookDocument, releaseCanvas, renderQueue, readOutline } from './pdfdoc.js';
import * as pagestore from './pagestore.js';
import { canvasTexture, disposeTexture, standInPage } from './textures.js';
import * as store from './store.js';
import { DEG, _N, _P, _T, _U, _e, _m, _q, _v, _w } from './reader-common.js';
import { ReaderFit } from './reader-fit.js';
import { Pages } from './pages.js';
import { Turning } from './turning.js';
import { Gestures } from './gestures.js';
import { View } from './reader-view.js';
import { Words } from './words.js';
import { Thumbs } from './thumbs.js';
import { clamp, lerp, seg, easeInOutCubic, easeOutCubic, easeInOutSine, smoothDamp, smoothstep } from './anim.js';

// (s) A book opens a few leaves short of your place, as a hand opens it; those last ones fall over after the cover.
const OPEN = { lift: 0.42, travelAt: 0.3, travel: 1.15, coverAt: 0.45, cover: 1.0, gapAt: 0.15, gap: 1.0, short: 3 };
const CLOSE = { swing: 0.6, travelAt: 0.24, travel: 0.8, settleAt: 0.97, settle: 0.45, gapAt: 0.35, gap: 0.9, done: 1.47 };

/**
 * How deep a book's pages dive into the fold (BlockShape; 1: as deep as they like). Printed close to the spine, as a tightly
 * cropped scan is, it opens nearly flat, or its first letters would go round the bend. `inner`: pdfdoc.innerMargin.
 */
const diveFor = (inner) => lerp(0.2, 1, smoothstep(0.05, 0.09, inner ?? 1));

function pose() {
  return { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), scale: 1 };
}
function blendPose(out, a, b, t) {
  out.pos.copy(a.pos).lerp(b.pos, t);
  out.quat.copy(a.quat).slerp(b.quat, t);
  out.scale = lerp(a.scale, b.scale, t);
  return out;
}

export class Reader {
  constructor(app) {
    this.app = app;
    this.root = new THREE.Group();
    this.root.name = 'reader';
    this.root.visible = false;
    app.scene.add(this.root);
    this.penUpAt = -1e9;
    this.pool = [];
    this.leafOf = new Map();
    this.flights = []; // leaves on their way over (turning.js)
    this.lifted = null; // the leaf whose edge the mouse has raised
    this.fan = null; // a jump: many leaves going over in one block (jump.js)
    this.sheets = []; // the leaves in the air as the light and the shadow see them, from the right-hand side to the left
    this.airSheets = [];
    this.light = new BookLight(app);
    this.lightFrame = new THREE.Object3D(); // the book lying still, as the lamps' light is worked out for it
    this.lightFrame.matrixAutoUpdate = false;
    this.active = false;
    this.phase = null;
    this.tool = null;
    this.zoom = 1;
    this.zoomTarget = 1;
    this.zoomV = { v: 0 };
    this.pan = new THREE.Vector2();
    this.panTarget = new THREE.Vector2();
    this.panVX = { v: 0 };
    this.panVY = { v: 0 };
    this.pointers = new Map();
    this.gesture = null;
    // the mouse over a page's edge: which side, how far the edge is up, where it is (gu out from the gutter, gv up from
    // the middle) and where the peel is, following it (su, sv)
    this.hover = { side: 0, amount: 0, v: { v: 0 }, target: 0, gu: 0.9, gv: 0, su: 0.9, sv: 0 };
    this.raycaster = new THREE.Raycaster();
    this.lastTap = { t: 0, x: 0, y: 0 };
    this.poses = { a: pose(), b: pose(), c: pose(), out: pose(), from: pose() };
  }


  get isOpen() {
    return this.active;
  }


  /** The open book, made once for all books: its parts and its paper. */
  prepare() {
    if (this.model) return;
    const { app } = this;
    this.model = new OpenBook(openBookMaterials(app.shared.edges));
    this.leafGroup = new THREE.Group();
    this.model.group.add(this.leafGroup);
    for (let i = 0; i < 3; i++) this.pool.push(new Leaf(app.shared.paper));
    // the endpapers, seen where no leaves lie on a board
    this.ends = [0, 1].map((sd) => {
      const leaf = new Leaf(app.shared.paper);
      leaf.u.leafTint.value.copy(END_TINT);
      leaf.u.paperSeed.value.set(0.31 + sd * 0.4, 0.77 - sd * 0.5);
      leaf.mesh.visible = false;
      this.leafGroup.add(leaf.mesh);
      return leaf;
    });
  }

  /** … and its shaders compiled, while nothing else is going on: the first book then opens without a hitch. */
  async warm() {
    if (this.model) return;
    this.prepare();
    const { app } = this;
    const g = new THREE.Group();
    const leaf = this.pool[0];
    for (const m of [leaf.restMat, leaf.airMat, ...Object.values(this.model.mats)]) g.add(new THREE.Mesh(leaf.geometry, m));
    await app.renderer.compileAsync(g, app.camera, app.scene).catch(() => {});
  }


  // =============================================================== open / close
  /** `at`: open at this page instead of where you left off (a flag, the contents); your place is kept. */
  async open(entry, { at = null } = {}) {
    if (this.active) return;
    const app = this.app;
    this.entry = entry;
    this.meta = entry.meta;
    const d = (this.d = entry.d);
    this.active = true;
    this.phase = 'opening';
    this.tl = 0;
    const saved = clamp(this.meta.spread || 0, 0, d.leaves);
    this.sTarget = at != null ? clamp(this.spreadWith(at), 0, d.leaves) : saved;
    const { near } = this.meta; // (closed while close to a page: the spot of it)
    this.nearSpot = near && this.spreadWith(near.page) === saved ? { ...near, s: saved, side: this.sideWith(near.page) } : null;
    this.finger = at != null && saved > 0 && saved !== this.sTarget ? { s: saved, side: this.meta.side ?? (this.nearSpot ? this.nearSpot.side : 0), spot: this.nearSpot } : null;
    this.jumpLanded = at != null ? this.sTarget : null;
    this.s = Math.max(0, this.sTarget - OPEN.short);
    this.flights.length = 0;
    this.lifted = this.fan = null;
    this.hover.target = this.hover.amount = 0;
    this.startView();
    this.side = at != null ? this.sideWith(at) : this.meta.side ?? (saved ? 0 : 1); // (a new book: its first leaf)
    this.zoom = this.zoomTarget = 1;
    this.pan.set(0, 0);
    this.panTarget.set(0, 0);
    this.tool = null;
    this.pages = new Map();
    this.doc = null;
    this.docs = []; // (a heavy scan's pages are unpacked by two: pages.js)
    this.kept = null;
    this.heavy = false;
    const visit = (this.visit = {}); // this opening of a book: what comes back from an earlier one is dropped
    this.outline = null;

    // the outside is the shelf book's own: its boards, spine and what's printed on them
    this.app.shelf.buildModel(entry);
    const { cover, back, spine, cloth } = entry.mats;
    app.shelf.ensureCover(entry);
    this.prepare();
    const book = this.model;
    book.use(d, { cover, back, spine, cloth, hurt: entry.model.hurt });
    book.group.position.copy(d.center).multiplyScalar(-1);
    this.root.add(book.group);
    this.reach = OpenBook.reach(d);
    // lit as it will lie open, a little every frame while it's lifted off the shelf
    this.openness = 1;
    d.dive = diveFor(this.meta.inner);
    this.layStacks();
    this.placeLightFrame();
    this.rigNow();
    book.relight(true);
    this.lightStale = false;
    this.openness = 0;
    this.layStacks();
    book.lightPages();
    this.openText();
    this.initMarkers();

    this.scanSamples = [];
    this.innerSamples = [];
    this.applyPaper();
    this.placeholder = canvasTexture(standInPage(d.Wp / d.Hp, { tone: this.meta.pageTone }), { aniso: app.maxAniso });
    this.blankPaper = canvasTexture(standInPage(d.Wp / d.Hp, { lines: false, tone: this.meta.pageTone }), { aniso: 1 });

    this.shelfPose(this.poses.out);
    this.applyPose(this.poses.out);
    this.root.visible = true;
    app.shelf.hiddenEntry = entry;
    app.shelf.openGapWidth = this.computeGapWidth();

    this.ink = new InkLayer(this.meta.id, d.Wp / d.Hp, (page) => this.onInkChanged(page), () => app.invalidate());
    this.ink.onLost = () => app.ui.toast('No room left: your last marks could not be saved', 6000);
    this.ink.load().then(() => this.refreshAllLeafTextures());
    this.placeLightFrame();
    this.measureView();
    this.computeTexHeight();

    const known = pagestore.list(this.meta.id).then((kept) => {
      if (this.visit !== visit) return;
      this.kept = kept;
      if (!kept.size) return;
      this.heavy = true;
      this.prefetchSpread(this.sTarget, 0); // (those there are, already)
    });
    Promise.all([openBookDocument(this.meta), known])
      .then(([doc]) => {
        if (!this.active || this.visit !== visit) {
          closeBookDocument(doc).catch(() => {});
          return;
        }
        this.doc = doc;
        this.docs = [doc];
        this.readText(doc);
        if (this.meta.size / d.pages > 24e3) this.moreHands(); // (pictures of pages, then)
        // your place first, then the pages seen while opening
        this.prefetchSpread(this.sTarget, 0);
        this.requestPage(d.from + 1, 1);
        this.requestPage(d.from, 1);
        this.requestPage(d.from - 1, 1);
        readOutline(doc).then((o) => {
          this.outline = o;
          app.ui.onOutline && app.ui.onOutline(o);
        });
      })
      .catch((err) => {
        console.error(err);
        app.ui.toast(err.message || 'Could not open this PDF.');
      });

    this.meta.openedAt = Date.now();
    store.putBook(this.meta).catch(() => {});
    app.ui.setReading(true, this);
    this.updateBar();
    app.invalidate();
  }


  close() {
    if (!this.active || this.phase === 'closing') return;
    this.showShelf(true);
    // whatever is in the air lands where it was going (a leaf in your hand, on the nearer side)
    this.lifted = null;
    this.hover.target = this.hover.amount = 0;
    for (const fl of this.flights) if (fl.mode === 'drag') fl.goal = fl.t > 0.5 ? 1 : 0;
    this.finishFlights(true);
    if (this.fan) {
      this.fan.jump.stop();
      this.s = this.fan.s1;
      this.fan = null;
    }
    clearTimeout(this._saveT);
    this.saveSpread(); // (as long as it is known where you were)
    if (this.follow) this.followEnd();
    this.ink && this.ink.cancel();
    this.closeText();
    this.tool = null;
    this.drawing = this.gesture = null;
    this.riding = null;
    this.panSoft = 0.14;
    this.zoomTarget = 1;
    this.panTarget.set(0, 0);
    this.phase = 'closing';
    this.tl = 0;
    this.closeFrom = this.openness;
    this.layStacks();
    this.poses.from.pos.copy(this.root.position);
    this.poses.from.quat.copy(this.root.quaternion);
    this.poses.from.scale = this.root.scale.x;
    this.app.clearPeek();
    this.app.ui.setReading(false, this);
    this.app.invalidate();
  }


  finishClose() {
    const app = this.app;
    for (const leaf of this.leafOf.values()) this.releaseLeaf(leaf);
    this.leafOf.clear();
    this.root.remove(this.model.group);
    this.model.dress(null);
    this.sheets.length = 0;
    app.stage.strength = 1;
    disposeTexture(this.placeholder);
    disposeTexture(this.blankPaper);
    this.placeholder = this.blankPaper = null;
    for (const rec of this.pages.values()) {
      rec.tex && rec.tex.__release && rec.tex.__release();
      rec.tex && rec.tex.dispose();
      if (rec.canvas) releaseCanvas(rec.canvas);
    }
    this.pages.clear();
    clearPageCache();
    renderQueue.cancelWhere((j) => j.key.startsWith(this.meta.id + ':'));
    for (const doc of this.docs) closeBookDocument(doc).catch(() => {});
    this.docs = [];
    this.doc = this.visit = null;
    this.dropThumbs();
    this.text = this.nums = null;
    clearTimeout(this._ahead);
    clearTimeout(this._years);
    renderQueue.lanes = 1;
    pagestore.trim();
    this.ink.dispose();
    this.disposeMarkers();
    this.root.visible = false;
    app.shelf.hiddenEntry = null;
    app.shelf.openGap = 0;
    this.active = false;
    for (const leaf of this.ends) this.ageLeaf(leaf); // (its endpapers' stains are given back)
    this.phase = null;
    app.camera.zoom = 1;
    app.exitReaderView && app.exitReaderView(this);
    app.shelf.syncMarkers(this.entry); // its flags as you left them
    app.shelf.syncPaper(this.entry); // and its page block, a little more read
    app.onReaderClosed && app.onReaderClosed(this.entry);
    this.entry = null;
    app.invalidate();
  }


  // =============================================================== poses
  shelfPose(out) {
    const slot = this.entry.slot;
    out.pos.copy(slot.position);
    out.quat.setFromEuler(_e.set(0, slot.rotation.y, 0));
    out.scale = slot.scale.x;
    return out;
  }


  liftPose(out) {
    this.shelfPose(out);
    out.pos.y += 1.5;
    out.pos.z += 4;
    _q.setFromAxisAngle(_v.set(1, 0, 0), 7 * DEG);
    out.quat.premultiply(_q);
    out.scale *= 1.02;
    return out;
  }


  applyPose(p) {
    this.root.position.copy(p.pos);
    this.root.quaternion.copy(p.quat);
    this.root.scale.setScalar(p.scale);
  }


  // =============================================================== frame
  update(dt, time) {
    if (!this.active) return false;
    this.tl += dt;
    let busy = false;
    const P = this.poses;
    const d = this.d;

    let open = 1;
    if (this.phase === 'opening') {
      busy = true;
      const tl = this.tl;
      this.shelfPose(P.a);
      this.liftPose(P.b);
      this.readPose(P.c);
      blendPose(P.out, P.a, P.b, seg(tl, 0, OPEN.lift, easeOutCubic));
      const way = seg(tl, OPEN.travelAt, OPEN.travel, easeInOutCubic);
      blendPose(P.out, P.out, P.c, way);
      this.applyPose(P.out);
      open = seg(tl, OPEN.coverAt, OPEN.cover, easeInOutSine);
      this.app.shelf.openGap = seg(tl, OPEN.gapAt, OPEN.gap, easeInOutCubic);
      this.app.stage.strength = 1 - way; // (off the shelf: it's the table under it now, openbook.js)
    } else if (this.phase === 'closing') {
      busy = true;
      const tl = this.tl;
      open = this.closeFrom * (1 - seg(tl, 0, CLOSE.swing, easeInOutCubic));
      this.liftPose(P.b);
      this.shelfPose(P.a);
      const way = seg(tl, CLOSE.travelAt, CLOSE.travel, easeInOutCubic);
      blendPose(P.out, P.from, P.b, way);
      this.app.stage.strength = way;
      blendPose(P.out, P.out, P.a, seg(tl, CLOSE.settleAt, CLOSE.settle, easeOutCubic));
      this.applyPose(P.out);
      this.app.shelf.openGap = 1 - seg(tl, CLOSE.gapAt, CLOSE.gap, easeInOutCubic);
      if (tl >= CLOSE.done) {
        this.finishClose();
        return true;
      }
    } else {
      // reading
      this.readPose(P.c);
      const r = this.root;
      const k = 1 - Math.exp(-dt * 10);
      r.position.lerp(P.c.pos, k);
      r.quaternion.slerp(P.c.quat, k);
      r.scale.setScalar(lerp(r.scale.x, P.c.scale, k));
      if (r.position.distanceToSquared(P.c.pos) > 1e-6 || 1 - Math.abs(r.quaternion.dot(P.c.quat)) > 1e-7) busy = true;
    }

    // zoom & pan
    if (this.moveView(dt, smoothDamp)) {
      busy = true;
      if (this.picked) this.app.ui.placePicked();
      this.zoomSettleAt = time + 0.3;
    }
    if (this.zoomSettleAt && time > this.zoomSettleAt) {
      this.zoomSettleAt = 0;
      if (this.refit && !this.zoomed) this.resize();
      this.onZoomSettled();
      if ((this.zoomed || this.meta.near) && this.phase === 'reading') {
        clearTimeout(this._saveT); // (where you are on the page belongs to your place)
        this._saveT = setTimeout(() => this.saveSpread(), 600);
      }
    }

    // leaves in the air, and the stacks they leave and land on
    this.openness = open;
    if (this.updateHover(dt)) busy = true;
    if (this.updateFlights(dt)) busy = true;
    if (this.easeFold(dt)) busy = true;
    this.layStacks();
    if (this.phase === 'opening' && open >= 1) this.opened();
    this.syncLeaves();
    if (this.updateMarkers(dt, this.leftCount())) busy = true;
    this.updateLight();
    // ink drawn since the last frame: just the changed pixels, onto the GPU in place
    if (this.ink) this.ink.flush(this.uploadRect);
    return busy;
  }


  /** A book found to be printed close to the spine, while it is open: its fold eases flatter. True while it does. */
  easeFold(dt) {
    const { d } = this;
    const to = diveFor(this.meta.inner);
    if (d.dive === to || this.fan) return false;
    d.dive += (to - d.dive) * (1 - Math.exp(-dt * 7));
    if (Math.abs(d.dive - to) < 0.004) d.dive = to;
    this.lightStale = true;
    return true;
  }


  /** The covers are down: you can read, and the last few leaves fall over to your place. */
  opened() {
    this.phase = 'reading';
    this.app.enterReaderView && this.app.enterReaderView(this);
    this.showShelf(false); // read alone: nothing else to draw
    this.app.stage.strength = 0;
    this.app.ui.pokeChrome();
    this.app.ui.onOpened && this.app.ui.onOpened();
    this.lightStale = true;
    this.side = this.sideOf(this.sTarget, this.side);
    this.home();
    if (this.sTarget !== this.s) this.jump(this.sTarget);
    // closed while you were close to a page: back to that spot
    if (this.nearSpot && this.jumpLanded == null) this.toSpot(this.nearSpot, true);
  }


  // =============================================================== light
  /**
   * The light the book lies in is worked out for how it lies (lightfield.js), a few milliseconds every frame, and
   * shown when it's done. While covers or a block of leaves swing, the pages' own light is worked out every frame.
   */
  updateLight() {
    const book = this.model;
    const air = this.flights.length || this.lifted || this.fan;
    if (this.openness < 1) book.lightPages();
    else if (this.rigStale || (this.lightStale && !air)) {
      this.rigStale = this.lightStale = false;
      book.relight();
    }
    if (book.job && !book.work(this.app.stepping ? 1e9 : air ? 2 : 5)) this.app.invalidate();
  }


  /** Where the book lies for the lamps: its reading place, without the zoom's levelling. */
  placeLightFrame() {
    const { pos, quat, scale } = this.readPose(this.poses.c, 1);
    this.lightFrame.matrix.compose(pos, quat, _v.setScalar(scale)).multiply(_m.makeTranslation(-this.d.center.x, -this.d.center.y, -this.d.center.z));
  }


  /** The lamps as they are now; what they give the book is worked out again when one has moved. */
  rigNow() {
    const rig = this.light.read(this.lightFrame);
    if (!rig) return;
    this.model.setRig(rig);
    this.rigStale = true;
    this.app.invalidate();
  }


  /** The table's colour, and the lamps standing on it. */
  setTable() {
    const u = this.model.mats.table.uniforms;
    const { palette, lighting } = this.app;
    palette.under(u);
    const here = smoothstep(0.6, 1, lighting.at);
    u.dish.value.forEach((v, i) => {
      const l = lighting.slots && lighting.slots[i];
      if (!l || !l.active || l.far || l.cone || !l.feet || here <= 0) v.set(0, 0, 0, 0);
      else {
        _v.copy(l.feet[1]).applyMatrix4(_m.copy(this.lightFrame.matrix).invert());
        v.set(_v.x, _v.y, l.foot, here * l.there); // (there as much as you see of it: lampshow.js)
      }
    });
  }

  /** The graphics were reset: the pages come back from their PDF, the shadows are worked out again. */
  repaint() {
    this.flew = true;
    if (this.model) this.model.shade.on = true;
    if (!this.active) return;
    for (const rec of this.pages.values()) rec.tex && rec.tex.dispose();
    this.pages.clear();
    this.refreshAllLeafTextures();
    this.prefetchSpread(this.s, 0);
  }

  /** Just before a frame is drawn: the lamps, what leaves in the air do to the light, and where the eye is. */
  beforeRender(renderer, camera) {
    if (!this.active) return;
    this.placeLightFrame();
    this.rigNow();
    this.setTable();
    if (this.sheets.length || this.flew) this.model.fly(renderer, this.sheets);
    this.flew = this.sheets.length > 0;
    const g = this.model.group;
    g.updateWorldMatrix(true, false);
    lightUniforms.eye.value.copy(camera.position).applyMatrix4(_m.copy(g.matrixWorld).invert());
    lightUniforms.toWorld.value.setFromMatrix4(_m.extractRotation(g.matrixWorld));
  }

  /**
   * Put one rectangle of an ink layer's canvas onto its texture on the GPU (texSubImage2D), instead of sending
   * the whole page again. Returns false when the texture isn't on the GPU yet (three then uploads all of it).
   */
  uploadRect = (tex, canvas, r) => {
    const renderer = this.app.renderer;
    const props = renderer.properties.get(tex);
    const glTex = props.__webglTexture;
    if (!glTex || props.__version !== tex.version) return false;
    try {
      const gl = renderer.getContext();
      const img = canvas.getContext('2d', { willReadFrequently: true }).getImageData(r.x, r.y, r.w, r.h);
      renderer.state.bindTexture(gl.TEXTURE_2D, glTex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, tex.flipY);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, tex.premultiplyAlpha);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      // three flipped the canvas on its way up: count rows from the bottom
      gl.texSubImage2D(gl.TEXTURE_2D, 0, r.x, tex.flipY ? canvas.height - r.y - r.h : r.y, gl.RGBA, gl.UNSIGNED_BYTE, img);
      if (tex.generateMipmaps) gl.generateMipmap(gl.TEXTURE_2D);
      return true;
    } catch {
      return false;
    }
  };



  // =============================================================== flags
  initMarkers() {
    this.flagMeshes = new Map();
    this.flags = [];
    this.flagsUp = false; // the book is fitted with room for them
    this.syncFlags();
    this.syncFinger();
  }


  disposeMarkers() {
    for (const m of this.flagMeshes.values()) if (m.parent) m.parent.remove(m);
    this.flagMeshes.clear();
    this.flags = [];
    this.finger = null;
    this.app.ui.setFinger(null);
  }


  /** Marks came in from outside (a backup): show them. */
  async reloadMarks() {
    await this.ink.load();
    this.refreshAllLeafTextures();
    this.app.invalidate();
  }

  /** The flags follow the book's bookmarks. */
  syncFlags() {
    const flags = flagsOf(this.meta);
    const keep = new Set(flags.map((f) => f.key + f.tone));
    for (const [key, m] of this.flagMeshes)
      if (!keep.has(key + m.userData.flag.tone)) {
        if (m.parent) m.parent.remove(m);
        this.flagMeshes.delete(key);
      }
    for (const f of flags) {
      let m = this.flagMeshes.get(f.key);
      if (!m) {
        m = makeFlagMesh(f);
        m.visible = false;
        this.flagMeshes.set(f.key, m);
      }
      m.userData.flag = f;
    }
    this.flags = flags;
    // (flags need room over the page)
    this.refit = this.flagsUp !== flags.length > 0;
    if (this.phase !== 'reading') {
      this.refit = false;
      this.flagsUp = flags.length > 0;
    } else if (this.refit && !this.zoomed) this.resize();
    this.app.invalidate();
  }


  /** Where a flag stands on a leaf that is a sheet of its own (resting on top of a stack, or turning). */
  leafFlagFrame(leaf, f) {
    const { P } = leaf;
    const n = NARC + 1;
    let i = 1;
    while (i < NARC - 1 && STATIONS[i] < f.u) i++;
    const top = (NR - 1) * n;
    const at = (k, out) => out.set(P[k * 3], P[k * 3 + 1], P[k * 3 + 2]);
    at(top + i, _P);
    at(top + i + 1, _T);
    at(top + i - 1, _w);
    _T.sub(_w).normalize();
    let j = NR - 2;
    while (j > 0 && LV[NR - 1] - LV[j] < 0.02) j--;
    at(j * n + i, _w);
    _U.copy(_P).sub(_w).normalize();
    _N.crossVectors(_T, _U).normalize();
  }


  /**
   * Every frame: each flag rides its leaf — on a sheet that is turning, or at its depth in a stack. One on a leaf
   * inside a block that is crossing waits until it lands.
   */
  updateMarkers(dt, c) {
    let busy = false;
    const { d, fan } = this;
    const N = d.leaves;
    const { shape } = this.model;
    const at = (this._at ||= {});
    const peek = this.app.peek && this.app.peek.where === 'reader' ? this.app.peek.flag.key : null;
    for (const f of this.flags) {
      const mesh = this.flagMeshes.get(f.key);
      const ud = mesh.userData;
      const want = f.key === peek ? FLAG.LIFT : 0;
      if (Math.abs(ud.lift - want) > 0.002 && dt > 0) {
        ud.lift += (want - ud.lift) * (1 - Math.exp(-dt * 16));
        busy = true;
      } else ud.lift = want;
      const leaf = this.leafOf.get(f.k);
      if (leaf) this.leafFlagFrame(leaf, f);
      else {
        if (fan && f.k >= fan.kMin && f.k <= fan.kMax) {
          mesh.visible = false;
          continue;
        }
        // (kept a little under the stack's top, so the part stuck to its page never shows through the leaf above)
        const sd = f.k < c ? 1 : 0;
        const n = sd ? (fan ? shape.hL / (d.tp / N) : c) : fan ? shape.hR / (d.tp / N) : N - c;
        const from = sd ? (f.k + 0.5) / Math.max(n, 0.5) : (N - f.k - 0.5) / Math.max(n, 0.5);
        shape.at(sd, Math.min(from, 1 - 0.05 / Math.max(0.06, shape.side[sd].h)), f.u * d.Wp, at);
        _P.set(at.x, d.Hp / 2, at.z);
        _T.set(Math.cos(at.a), 0, Math.sin(at.a));
        _U.set(0, 1, 0);
        _N.crossVectors(_T, _U).normalize();
      }
      if (mesh.parent !== this.model.group) this.model.group.add(mesh);
      mesh.visible = true;
      flagMatrix(mesh.matrix, _P, _T, _U, _N, ud.lift, f.front ? 1 : -1);
      mesh.matrixWorldNeedsUpdate = true;
    }
    return busy;
  }


  /** A flag under a tap (never over a page: a tap on a page stays a tap on the page). */
  pickFlag(x, y) {
    if (!this.flags.length || this.phase !== 'reading' || this.fan) return null;
    if (this.hitPage(x, y)) return null;
    const hit = pickBox(this.flagItems(), x, y, this.app.isTouch ? 10 : 4);
    return hit ? hit.flag : null;
  }


  flagItems() {
    const items = [];
    for (const f of this.flags) {
      const m = this.flagMeshes.get(f.key);
      if (!m.visible || !m.parent) continue;
      m.updateWorldMatrix(true, false);
      items.push({ flag: f, box: flagScreenBox(m.matrixWorld, this.app.camera, this.app.width, this.app.height) });
    }
    return items;
  }


  /** A flag's place on screen (for its label). */
  flagBox(key) {
    const m = this.flagMeshes && this.flagMeshes.get(key);
    if (!m || !m.visible || !m.parent) return null;
    m.updateWorldMatrix(true, false);
    return flagScreenBox(m.matrixWorld, this.app.camera, this.app.width, this.app.height);
  }


  /** A leaf turned by hand: with "books wear as you read them", it is remembered (see App.noteTurn). */
  noteTurn(k) {
    if (!this.app.livingWear) return;
    this.app.noteTurn(this.meta, k);
    const leaf = this.leafOf.get(k);
    if (leaf) this.ageLeaf(leaf);
  }


  // =============================================================== keeping your place
  /** Go somewhere on purpose (a flag, the contents, a page number): where you were reading is kept, to go back to. */
  jumpTo(s, side = 0) {
    if (!this.canTurn()) return;
    this.finishFlights(true);
    s = clamp(s, 0, this.d.leaves);
    side = this.sideOf(s, side);
    if (s === this.s) {
      if (this.zoomed || (this.solo && side !== this.side)) this.look(side, 1, true); // (zoomed in: to the head of that page)
      return;
    }
    if (this.finger && this.finger.s === s) return this.returnToFinger(side);
    if (!this.finger && this.s > 0) this.finger = { s: this.s, side: this.side, spot: this.zoomed ? this.spot() : null };
    this.jumpLanded = s;
    this.syncFinger();
    this.goToSpread(s, side);
  }


  /** Back to where you were reading. */
  returnToFinger(side = null) {
    const f = this.finger;
    if (!f || !this.canTurn()) return;
    this.finger = null;
    this.jumpLanded = null;
    this.syncFinger();
    this.goToSpread(f.s, side ?? f.side);
    if (f.spot && (side == null || side === f.spot.side)) this.toSpot(f.spot, true); // (to the very line)
  }


  syncFinger() {
    const f = this.finger;
    this.app.ui.setFinger(f ? this.pageName(this.pageHere(f.s, f.side)) : null);
    this.app.invalidate();
  }


  // =============================================================== paper
  /** The book's paper (its own, or the library's) on the leaves; again whenever it changes. quick: a slider is moving. */
  applyPaper(quick = false) {
    if (!this.meta) return;
    const r = this.app.paperFor(this.meta);
    this.paperRes = r;
    this.app.shared.paper.use(r.type); // the type's own fibres, formation and surface
    applyPaper(this.app.shared.paper.u, r, this.d.Wp, this.d.Hp);
    const { look } = this.meta;
    const { Wp: W, Hp: H, leaves } = this.d;
    this.past = { seed: seedOf(this.meta), leaves, W, H, leather: bindingKind(look) === 'leather' };
    if (r.wear > 0 || r.settings.age > 0) this.app.shared.paper.years.scuff();
    this.model.hurt = { wear: r.wear, seed: this.past.seed };
    dressOpenBook(this.model.mats, { cloth: look.cloth, maps: bindingMaps(look), paper: r, book: this.past });
    if (this.entry) this.app.shelf.syncPaper(this.entry, r); // the page block's colour and edges too
    this.quick = quick;
    for (const leaf of this.leafOf.values()) this.ageLeaf(leaf);
    this.ends.forEach((leaf, sd) => this.ageLeaf(leaf, sd ? -1 : leaves));
    this.quick = false;
    if (!quick) this.ageAhead();
    this.app.invalidate();
  }


  /** What years and hands left on a leaf (years.js), as far as this book's have come; on a leaf put away, nothing. */
  ageLeaf(leaf, k = leaf.k) {
    const { years } = this.app.shared.paper;
    const r = this.paperRes;
    const was = leaf.past;
    const end = this.ends.includes(leaf);
    leaf.setPast(r && this.active && (k != null || end) ? years.take(k, this.past, r, this.soilFor(k), this.quick) : null, r ? r.cockleK : 0);
    years.release(was);
  }

  /** The leaves the next turns will show get their years' marks while the book lies still, one at a time. */
  ageAhead(wait = 200) {
    clearTimeout(this._years);
    this._years = setTimeout(() => {
      const r = this.paperRes;
      if (!this.active || !r || !this.past) return;
      if (this.phase !== 'reading' || this.flights.length) return this.ageAhead();
      const { years } = this.app.shared.paper;
      for (const k of [this.s + 1, this.s - 2, this.s + 2, this.s - 3])
        if (k >= 0 && k < this.d.leaves && years.ready(k, this.past, r, this.soilFor(k))) return this.ageAhead(60);
    }, wait);
  }

  /** How much a leaf was handled: the book's wear, or (when books wear as you read) more on the leaves you turned. */
  soilFor(k) {
    const r = this.paperRes;
    if (!r) return 0;
    const manual = r.settings.wear;
    if (!this.app.livingWear) return manual;
    return this.app.handled(this.meta, k) ? Math.max(manual, 0.25 + 0.75 * this.app.livedWear(this.meta)) : manual;
  }


  goToPage(page) {
    if (!this.active) return;
    page = clamp(page, firstInside(this.d.from), this.d.pages);
    this.jumpTo(this.spreadWith(page), this.sideWith(page));
  }


  goToSpread(s, side = 0) {
    if (!this.canTurn()) return;
    s = clamp(s, 0, this.d.leaves);
    if (s === this.s && !this.flights.length) return;
    this.finishFlights(true);
    const dir = Math.sign(s - this.s);
    if (Math.abs(s - this.s) === 1) this.turnOne(dir);
    else this.jump(s);
    // where you look when it has come down
    side = this.sideOf(s, side);
    if (this.riding && side === this.side) return;
    this.riding = null;
    this.side = side;
    this.setRest();
    this.cameFrom = null;
    if (this.zoomed) this.arrive(1, side, s);
    else this.home();
  }


  onSpreadChanged() {
    if (this.finger && !this.fan) {
      if (this.s === this.finger.s) {
        // back where you were (page by page)
        this.finger = null;
        this.jumpLanded = null;
        this.syncFinger();
      } else if (this.jumpLanded != null && Math.abs(this.s - this.jumpLanded) >= 3) {
        // reading on from where you went: this is your place now
        this.finger = null;
        this.jumpLanded = null;
        this.syncFinger();
        this.app.ui.toast('Reading on from here', 1800);
      }
    }
    this.side = this.sideOf(this.s, this.side);
    this.prefetchSpread(this.s, 1);
    this.evictPages();
    this.updateBar();
    clearTimeout(this._saveT);
    this._saveT = setTimeout(() => this.saveSpread(), 600);
  }


  /** The app is being closed or put away: the last strokes and your place go in now. */
  saveNow() {
    if (!this.active) return;
    if (this.ink) this.ink.saveNow();
    if (!this._saveT) return;
    clearTimeout(this._saveT);
    this.saveSpread();
  }


  saveSpread() {
    this._saveT = 0;
    if (!this.meta || !this.active) return;
    // your place is where you were reading: a look elsewhere doesn't move it
    const at = this.finger || this;
    this.meta.spread = at.s;
    if (this.solo) this.meta.side = at.side;
    else delete this.meta.side;
    // zoomed in, also the spot of the page
    const spot = this.finger ? at.spot : this.zoomed ? this.spot() : null;
    const page = spot && this.spreadPages(at.s)[spot.side ? 'right' : 'left'];
    if (page) this.meta.near = { page, u: +spot.u.toFixed(4), v: +spot.v.toFixed(4), cm: +spot.cm.toFixed(3) };
    else delete this.meta.near;
    this.meta.openedAt = Date.now();
    store.putBook(this.meta).catch(() => {});
  }


  // =============================================================== tools & bar
  setTool(tool) {
    this.tool = this.tool === tool ? null : tool;
    if (!this.tool) this.app.ui.toggleInkPop(false);
    this.hover.target = 0;
    this.dropPicked();
    this.readyWords();
    this.app.canvas.style.cursor = this.tool ? 'crosshair' : 'default';
    this.updateBar();
  }


  undo(again = false) {
    if (!this.ink) return;
    const page = again ? this.ink.redo() : this.ink.undo();
    this.updateBar();
    if (page) {
      const s = this.spreadWith(page);
      if (s !== this.s && this.phase === 'reading') this.jumpTo(s, this.sideWith(page));
    }
    this.app.invalidate();
  }


  // =============================================================== which page lies where (leaves.js)
  spreadPages(s = this.s) {
    return pagesAt(this.d.from, this.d.pages, s);
  }

  /** The spread page n is on, and the side it has there (1: the right). */
  spreadWith(n) {
    return spreadOf(this.d.from, n);
  }
  sideWith(n) {
    return onRight(this.d.from, n) ? 1 : 0;
  }

  /** The two sides of leaf k: page numbers, null for a side with nothing on it. */
  sidesOf(k) {
    const { from, pages } = this.d;
    const on = (n) => (n >= firstInside(from) && n <= pages ? n : null);
    return [on(2 * k + from), on(2 * k + from + 1)];
  }
  leafWith(n) {
    return Math.floor((n - this.d.from) / 2);
  }

  /** The cover has gone outside, or come back in: the pages lie on other leaves now, begun with page `to`. */
  relaid(to) {
    const { from, pages } = this.d;
    if (from === to) return;
    this.finishFlights(true);
    if (this.fan) {
      this.fan.jump.stop();
      this.s = this.fan.s1;
      this.fan = null;
    }
    this.lifted = null;
    this.dropPicked();
    const go = (s, side) => {
      if (!this.solo) return { s: clamp(moved(s, from, to), 0, leavesOf(pages, to)), side };
      const n = clamp(2 * s + from - 1 + side, firstInside(to), pages);
      return { s: spreadOf(to, n), side: onRight(to, n) ? 1 : 0 };
    };
    const at = go(this.s, this.side);
    if (this.finger) this.finger = go(this.finger.s, this.finger.side);
    this.d.from = to;
    this.d.leaves = leavesOf(pages, to);
    this.jumpLanded = null;
    this.s = this.sTarget = at.s;
    this.side = this.sideOf(at.s, at.side);
    for (const leaf of this.leafOf.values()) this.releaseLeaf(leaf);
    this.leafOf.clear();
    if ((to - from) % 2) this.innerSamples = [];
    this.layStacks();
    this.applyPaper();
    this.syncFinger();
    this.syncFlags();
    this.home();
    this.lightStale = true;
    this.prefetchSpread(this.s, 0);
    this.updateBar();
    this.app.invalidate();
  }


  toggleBookmark() {
    const b = new Set(this.meta.bookmarks || []);
    if (b.has(this.s)) {
      b.delete(this.s);
      if (this.meta.flagNames) delete this.meta.flagNames[this.s];
    } else b.add(this.s);
    this.meta.bookmarks = [...b].sort((a, c) => a - c);
    store.putBook(this.meta).catch(() => {});
    this.syncFlags();
    this.updateBar();
  }


  updateBar() {
    if (!this.active) return;
    let { left, right } = this.spreadPages();
    const { solo } = this;
    if (solo) [left, right] = [this.pageHere(), null];
    this.app.ui.updateReaderBar({
      left: left ?? (right ? null : this.d.pages), // (the last leaf's blank back: you are still at the last page)
      right,
      first: firstInside(this.d.from),
      pages: this.d.pages,
      tool: this.tool,
      bookmarked: (this.meta.bookmarks || []).includes(this.s),
      canPrev: this.s > 0 || this.across(-1),
      canNext: this.s < this.d.leaves || this.across(1),
      undo: this.ink ? this.ink.undoStack.length > 0 : false,
      redo: this.ink ? this.ink.redoStack.length > 0 : false,
    });
  }


  resize() {
    if (!this.active) return;
    const near = this.zoomed;
    if (near || !this.makeRoom()) this.measureView();
    if (this.phase === 'reading') {
      if (!near) this.home();
      this.updateBar();
    }
    this.computeTexHeight();
    this.app.shelf.openGapWidth = this.computeGapWidth();
    if (this.phase === 'reading') this.prefetchSpread(this.s, 1); // (a larger window wants finer pages)
  }


  key(e) {
    if (!this.active) return false;
    const k = e.key;
    if (e.metaKey || e.ctrlKey) {
      const c = k.toLowerCase();
      if (c === 'z') this.undo(e.shiftKey);
      else if (c === 'y') this.undo(true);
      else if (c === 'g') this.nextFind(e.shiftKey ? -1 : 1);
      else if (c === 'c' && this.picked) this.app.ui.copyPicked();
      else return false;
      return true;
    }
    switch (k) {
      case 'ArrowRight':
      case 'PageDown':
      case ' ':
        this.next();
        return true;
      case 'ArrowLeft':
      case 'PageUp':
        this.prev();
        return true;
      case 'Home':
        this.jumpTo(0);
        return true;
      case 'End':
        this.jumpTo(this.d.leaves);
        return true;
      case 'Enter':
      case 'F3':
        if (!this.search) return false;
        this.nextFind(e.shiftKey ? -1 : 1);
        return true;
      case 'r':
        this.returnToFinger();
        return true;
      case 'ArrowUp':
      case 'ArrowDown': {
        if (!this.zoomed) return false;
        // (held down, by small steps one after another)
        const by = (e.repeat ? 0.035 : 0.12) * this.app.height * this.worldPerPx(this.zoomTarget);
        this.panTarget.y += k === 'ArrowUp' ? by : -by;
        this.clampPan();
        this.app.invalidate();
        return true;
      }
      case '+':
      case '=':
        this.setZoom(this.zoomStep(1.12));
        return true;
      case '-':
        this.setZoom(this.zoomStep(1 / 1.12));
        return true;
      case '0':
        this.home();
        return true;
      case 'h':
        this.setTool('yellow');
        return true;
      case 'p':
        this.setTool('pen');
        return true;
      case 'g':
        this.setTool('pencil');
        return true;
      case 'e':
        this.setTool('eraser');
        return true;
      case 'b':
        this.toggleBookmark();
        return true;
      case 'Escape':
        if (this.tool) this.setTool(this.tool);
        else if (this.picked) this.dropPicked();
        else if (this.search) this.endSearch();
        else if (this.zoomed) this.home();
        else this.close();
        return true;
    }
    return false;
  }
}

// The reader's parts, each in its own module, joined into one class: the fit (reader-fit.js), one page or both
// (reader-view.js), the pages' images (pages.js) and small pictures (thumbs.js), turning leaves (turning.js), gestures
// (gestures.js) and the words (words.js).
for (const part of [ReaderFit, View, Pages, Turning, Gestures, Words, Thumbs]) {
  const props = Object.getOwnPropertyDescriptors(part.prototype);
  delete props.constructor;
  Object.defineProperties(Reader.prototype, props);
}
