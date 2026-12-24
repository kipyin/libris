// Import PDFs into the library and export them back out with annotations flattened in.

import { openBlobPdf, openNativePdf, loadBookBlob, releaseCanvas, readMeta, readOutline, renderPageToCanvas, canvasToBlob } from './pdfdoc.js';
import { chooseLook } from './textures.js';
import { bookDims } from './book3d.js';
import { strokePolygons, strokeLook } from './ink.js';
import { fromFor } from './leaves.js';
import * as store from './store.js';
import { COVER_V, coverCut, judgeCover } from './cover.js';

function newId() {
  return 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * Import files one at a time (keeps memory low on iPad).
 *   shelf, shelfName  put the new books on one of your shelves
 *   sectionFor(file)  their section on it (a folder's subfolder), or null
 *   onAdded(meta)     after each book is stored
 * @returns {Promise<{added: object[], skipped: string[], failed: string[], known: {meta, file}[]}>}
 *   known: files that were already in the library, with the book they are
 */
export async function importFiles(files, existing, onProgress, { shelf = null, shelfName = null, order = null, sectionFor = null, onAdded = null } = {}) {
  const added = [];
  const skipped = [];
  const failed = [];
  const already = [];
  const byPrint = new Map(existing.filter((m) => m.fingerprint).map((m) => [m.fingerprint, m]));
  const known = new Set(byPrint.keys());
  const list = [...files];
  for (let i = 0; i < list.length; i++) {
    const file = list[i];
    if (!/pdf/i.test(file.type) && !/\.pdf$/i.test(file.name)) {
      skipped.push(file.name);
      continue;
    }
    onProgress && onProgress(i, list.length, file.name);
    let doc = null;
    try {
      doc = await openBlobPdf(file);
      const fp = `${(doc.fingerprints && doc.fingerprints[0]) || ''}:${file.size}`;
      if (known.has(fp)) {
        skipped.push(file.name);
        if (byPrint.has(fp)) already.push({ meta: byPrint.get(fp), file });
        continue;
      }
      const m = await readMeta(doc, file.name);
      const outline = await readOutline(doc);
      const coverW = 1024;
      const cover = await renderPageToCanvas(doc, 1, coverW, Math.round(coverW / m.coverAspect));
      const analysis = await judgeCover(cover, doc);
      const coverBlob = await canvasToBlob(cover, 'image/jpeg', 0.86);
      releaseCanvas(cover);
      const id = newId();
      const look = chooseLook(id, m.title, analysis);
      const meta = {
        id,
        title: m.title,
        author: m.author,
        pages: m.pages,
        aspect: m.aspect,
        pageW: m.pageW,
        pageH: m.pageH,
        size: file.size,
        fileName: file.name,
        addedAt: Date.now() + i,
        openedAt: 0,
        spread: 0,
        bookmarks: [],
        outline: outline.slice(0, 400),
        fingerprint: fp,
        look,
        coverV: COVER_V,
        shelf,
        shelfName,
        section: (shelf && sectionFor && sectionFor(file)) || null,
        ...(order != null ? { order: order + i } : {}),
      };
      if (analysis.text) meta.cut = 1; // (should you want it on the outside, it is still there to read)
      else if (look.coverMode === 'image') meta.cut = await coverCut(doc).catch(() => undefined);
      if (fromFor(meta) > 1) meta.from = fromFor(meta);
      await store.addBook(meta, file, coverBlob);
      known.add(fp);
      added.push(meta);
      onAdded && onAdded(meta);
    } catch (err) {
      console.error('import failed', file.name, err);
      failed.push(file.name);
    } finally {
      if (doc) {
        try { await doc.cleanup(); } catch {}
        await doc.destroy().catch(() => {});
      }
    }
  }
  return { added, skipped, failed, known: already };
}


/**
 * Import PDFs chosen through the native MyGo file picker. The file stays where it is on disk; only its
 * metadata and cover are kept in IndexedDB, and the document is streamed from the loopback Go server.
 */
export async function importNativeBooks(books, existing, onProgress, { shelf = null, shelfName = null, order = null } = {}) {
  const added = [];
  const skipped = [];
  const failed = [];
  const byNative = new Map(existing.filter((m) => m.nativeId != null).map((m) => [String(m.nativeId), m]));
  const list = [...(books || [])];
  for (let i = 0; i < list.length; i++) {
    const b = list[i];
    const name = (b.path || b.title || `Book ${b.id}`).split(/[\\/]/).pop();
    if (!/\.pdf$/i.test(name)) {
      skipped.push(name);
      continue;
    }
    if (byNative.has(String(b.id))) {
      skipped.push(name);
      continue;
    }
    onProgress && onProgress(i, list.length, name);
    let doc = null;
    try {
      doc = await openNativePdf(b.id);
      const m = await readMeta(doc, name);
      const outline = await readOutline(doc);
      const coverW = 1024;
      const cover = await renderPageToCanvas(doc, 1, coverW, Math.round(coverW / m.coverAspect));
      let analysis;
      let coverBlob;
      try {
        analysis = await judgeCover(cover, doc);
        coverBlob = await canvasToBlob(cover, 'image/jpeg', 0.86);
      } finally {
        releaseCanvas(cover);
      }
      const id = newId();
      const look = chooseLook(id, m.title, analysis);
      const fp = `${(doc.fingerprints && doc.fingerprints[0]) || ''}:${b.size || ''}`;
      const meta = {
        id,
        nativeId: b.id,
        title: m.title,
        author: m.author,
        pages: m.pages,
        aspect: m.aspect,
        pageW: m.pageW,
        pageH: m.pageH,
        size: b.size || 0,
        fileName: name,
        addedAt: Date.now() + i,
        openedAt: 0,
        spread: 0,
        bookmarks: [],
        outline: outline.slice(0, 400),
        fingerprint: fp,
        look,
        coverV: COVER_V,
        shelf,
        shelfName,
        section: null,
        ...(order != null ? { order: order + i } : {}),
      };
      if (analysis.text) meta.cut = 1;
      else if (look.coverMode === 'image') meta.cut = await coverCut(doc).catch(() => undefined);
      if (fromFor(meta) > 1) meta.from = fromFor(meta);
      await store.addBook(meta, null, coverBlob);
      byNative.set(String(b.id), meta);
      added.push(meta);
    } catch (err) {
      console.error('native import failed', name, err);
      failed.push(name);
    } finally {
      if (doc) {
        try {
          await doc.cleanup();
        } catch {}
        await doc.destroy().catch(() => {});
      }
    }
  }
  return { added, skipped, failed };
}

// ------------------------------------------------------------------ folders
const HIDDEN = (seg) => seg.startsWith('.') || seg === '__MACOSX';

/**
 * Sort a folder's files into shelves: the folder itself becomes a shelf (several dropped folders, several
 * shelves) and each subfolder a section on it ("Ancient / Greek" for a folder inside a folder). Hidden files
 * and macOS's "._" companions are left out. `pathOf(file)` gives "Folder/Sub/file.pdf".
 * @returns {{ name: string, files: File[], sectionOf: Map<File, string|null> }[]}
 */
export function folderShelves(files, pathOf = (f) => f.webkitRelativePath || f.name) {
  const out = new Map();
  const isPdf = (f) => /pdf/i.test(f.type) || /\.pdf$/i.test(f.name);
  const list = [...files]
    .map((f) => ({ f, parts: pathOf(f).split('/').filter(Boolean) }))
    .filter(({ f, parts }) => isPdf(f) && !parts.some(HIDDEN))
    .sort((a, b) => collator.compare(a.parts.join('/'), b.parts.join('/')));
  for (const { f, parts } of list) {
    const name = parts.length > 1 ? parts[0] : '';
    if (!out.has(name)) out.set(name, { name, files: [], sectionOf: new Map() });
    const g = out.get(name);
    g.files.push(f);
    const sub = parts.slice(1, -1);
    g.sectionOf.set(f, sub.length ? sub.join(' / ') : null);
  }
  return [...out.values()];
}
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

/** Every file under the folders dropped on the page (desktop browsers), as [File, "Folder/Sub/file.pdf"]. */
export async function filesFromDrop(items) {
  const entries = [...items].map((it) => (it.webkitGetAsEntry ? it.webkitGetAsEntry() : null)).filter(Boolean);
  const out = [];
  const readAll = (dir) =>
    new Promise((resolve) => {
      const reader = dir.createReader();
      const all = [];
      const more = () =>
        reader.readEntries(
          (batch) => {
            if (!batch.length) return resolve(all);
            all.push(...batch);
            more();
          },
          () => resolve(all),
        );
      more();
    });
  const walk = async (entry, path) => {
    if (entry.isFile) {
      const file = await new Promise((res) => entry.file(res, () => res(null)));
      if (file) out.push([file, path + entry.name]);
    } else if (entry.isDirectory && !HIDDEN(entry.name)) {
      for (const child of await readAll(entry)) await walk(child, `${path}${entry.name}/`);
    }
  };
  for (const e of entries) await walk(e, '');
  return { pairs: out, hasFolder: entries.some((e) => e.isDirectory) };
}

/** Map a point in the book's page box (u across, v down) to PDF user space for this page.
 * `page` is a pdf-lib page, or `{ crop: {x, y, width, height}, rot }` from pdf.js. */
function boxToPdf(u, v, page, boxAspect) {
  let crop;
  let rot;
  if (page && typeof page.getCropBox === 'function') {
    crop = page.getCropBox();
    rot = page.getRotation().angle;
  } else {
    crop = page.crop;
    rot = page.rot || 0;
  }
  rot = ((rot % 360) + 360) % 360;
  // size of the page as displayed (rotation applied)
  const vw = rot % 180 === 0 ? crop.width : crop.height;
  const vh = rot % 180 === 0 ? crop.height : crop.width;
  // the page was fitted (letterboxed) into the box when rendered
  const pageAspect = vw / vh;
  let fw = 1;
  let fh = 1;
  if (pageAspect > boxAspect) fh = boxAspect / pageAspect;
  else fw = pageAspect / boxAspect;
  const pu = (u - (1 - fw) / 2) / fw;
  const pv = (v - (1 - fh) / 2) / fh;
  let X;
  let Y;
  switch (rot) {
    case 90:
      X = crop.x + pv * crop.width;
      Y = crop.y + pu * crop.height;
      break;
    case 180:
      X = crop.x + crop.width - pu * crop.width;
      Y = crop.y + pv * crop.height;
      break;
    case 270:
      X = crop.x + crop.width - pv * crop.width;
      Y = crop.y + crop.height - pu * crop.height;
      break;
    default:
      X = crop.x + pu * crop.width;
      Y = crop.y + crop.height - pv * crop.height;
  }
  return { X, Y, boxW: vw / fw };
}

function annotatedName(meta) {
  const base = (meta.fileName || meta.title || 'book').replace(/\.pdf$/i, '');
  return `${base} (annotated).pdf`;
}

function strokeVectors(s, frame, boxAspect) {
  const o = boxToPdf(0, 0, frame, boxAspect);
  const ex = boxToPdf(1, 0, frame, boxAspect);
  const ey = boxToPdf(0, 1, frame, boxAspect);
  const W = o.boxW;
  const H = W / boxAspect;
  const look = strokeLook(s);
  const polygons = [];
  let path = '';
  for (const poly of strokePolygons(s, W, H)) {
    const flat = [];
    for (let i = 0; i < poly.length; i += 2) {
      const u = poly[i] / W;
      const v = poly[i + 1] / H;
      const X = o.X + (ex.X - o.X) * u + (ey.X - o.X) * v;
      const Y = o.Y + (ex.Y - o.Y) * u + (ey.Y - o.Y) * v;
      flat.push(X, Y);
      // drawSvgPath draws relative to (0,0) with y pointing down → negate Y
      path += `${i ? 'L' : 'M'}${X.toFixed(2)} ${(-Y).toFixed(2)}`;
    }
    path += 'Z';
    polygons.push(flat);
  }
  return {
    look,
    path,
    polygons,
    rgb: [look.rgb[0] / 255, look.rgb[1] / 255, look.rgb[2] / 255],
    opacity: look.alpha * look.cover,
    blendMode: look.kind === 'pen' ? 'Normal' : 'Multiply',
  };
}

/** Native books: stream the marked pages and let Go append an incremental update. */
async function exportAnnotatedNative(meta, name) {
  const call = globalThis.mygo && globalThis.mygo.call;
  if (typeof call !== 'function') throw new Error('Native PDF bridge is unavailable.');
  const marks = await store.getMarks(meta.id);
  const drawable = [...marks.values()].some((strokes) => strokes.some((s) => s.pts && s.pts.length >= 2));
  if (!drawable) {
    const res = await call('Service.ExportAnnotatedPDF', { bookId: Number(meta.nativeId), defaultName: name, pages: [] });
    return { savedNative: true, canceled: !!res?.canceled, path: res?.path || '', name, count: res?.count || 0 };
  }
  const doc = await openNativePdf(meta.nativeId);
  const pages = [];
  let count = 0;
  try {
    const d = bookDims(meta.pages, meta.aspect);
    const boxAspect = d.Wp / d.Hp;
    for (const [pageNum, strokes] of marks) {
      if (pageNum < 1 || pageNum > doc.numPages) continue;
      const page = await doc.getPage(pageNum);
      try {
        const view = page.view;
        const frame = {
          crop: { x: view[0], y: view[1], width: view[2] - view[0], height: view[3] - view[1] },
          rot: page.rotate || 0,
        };
        const out = [];
        for (const s of strokes) {
          if (!s.pts || s.pts.length < 2) continue;
          const vec = strokeVectors(s, frame, boxAspect);
          out.push({ rgb: vec.rgb, opacity: vec.opacity, blendMode: vec.blendMode, polygons: vec.polygons });
          count++;
        }
        if (out.length) pages.push({ page: pageNum, strokes: out });
      } finally {
        page.cleanup();
      }
    }
  } finally {
    // Drop the temporary document before the Save dialog blocks inside Go.
    // closeBookDocument would also wipe the reader's shared page cache.
    try { await doc.cleanup(); } catch {}
    await doc.destroy().catch(() => {});
  }
  const res = await call('Service.ExportAnnotatedPDF', { bookId: Number(meta.nativeId), defaultName: name, pages });
  return { savedNative: true, canceled: !!res?.canceled, path: res?.path || '', name, count: res?.count ?? count };
}

export async function exportAnnotated(meta) {
  const name = annotatedName(meta);
  if (meta && meta.nativeId != null) return exportAnnotatedNative(meta, name);
  const { PDFDocument, rgb, BlendMode } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
  const blob = await loadBookBlob(meta);
  if (!blob) throw new Error('The PDF file is missing.');
  const bytes = await blob.arrayBuffer();
  const marks = await store.getMarks(meta.id);
  const d = bookDims(meta.pages, meta.aspect);
  const boxAspect = d.Wp / d.Hp;
  const pdf = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  let count = 0;
  const blend = { Normal: BlendMode.Normal, Multiply: BlendMode.Multiply };
  for (const [pageNum, strokes] of marks) {
    if (pageNum < 1 || pageNum > pdf.getPageCount()) continue;
    const page = pdf.getPage(pageNum - 1);
    for (const s of strokes) {
      if (!s.pts || s.pts.length < 2) continue;
      const vec = strokeVectors(s, page, boxAspect);
      // one nonzero fill per stroke: like on screen, a stroke never darkens where it crosses itself
      page.drawSvgPath(vec.path, {
        x: 0,
        y: 0,
        color: rgb(vec.rgb[0], vec.rgb[1], vec.rgb[2]),
        // a pencil's grain stays on screen; in the PDF it is an even grey of the same weight
        opacity: vec.opacity,
        blendMode: blend[vec.blendMode],
      });
      count++;
    }
  }
  const out = await pdf.save();
  return { blob: new Blob([out], { type: 'application/pdf' }), name, count };
}
