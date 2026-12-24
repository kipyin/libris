// Is a PDF's first page the book's cover? Then it is printed on the outside of the front board, and what lies behind it
// begins the leaves (leaves.js). Otherwise it belongs inside, where it can be read, and the board gets a stamped title.
//
// Colour alone doesn't tell: an old scan's first page of text is yellow, brown or grey all over. What tells is whether it is
// the same paper as the pages after it. A board, a wrapper, marbled paper are not; a title page is. And lines of print, one
// under the other, make it a page of the book, whatever its colour.
// (Measured on scans of real books, with their covers and with a leaf from inside in the cover's place: ANALYSIS.md §47.)

import { releaseCanvas, renderPageToCanvas, rgbToHsl } from './pdfdoc.js';
import { OPS, Util } from '../vendor/pdfjs/pdf.min.mjs';
import { pdfNames, printedNumbers, readPage } from './text.js';

/** How a book's cover was told (meta.coverV): before 2, by page 1 alone. */
export const COVER_V = 2;

const SAME = 13; // colours this near (in Lab) are the same paper: older leaves are browner, scanners drift
const LINES = 0.2; // the share of a page's height that lines of print must fill

// ------------------------------------------------------------------ looking at a page
/** A canvas made small, each pixel the mean of what it covers: { w, h, px: Float32 r g b … } */
function shrunk(canvas, w) {
  const W = canvas.width;
  const H = canvas.height;
  const src = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  w = Math.min(w, W);
  const h = Math.max(8, Math.round((H / W) * w));
  const px = new Float32Array(w * h * 3);
  const n = new Float32Array(w * h);
  for (let y = 0; y < H; y++) {
    const row = Math.min(h - 1, Math.floor((y * h) / H)) * w;
    for (let x = 0; x < W; x++) {
      const o = row + Math.floor((x * w) / W);
      const i = (y * W + x) * 4;
      px[3 * o] += src[i];
      px[3 * o + 1] += src[i + 1];
      px[3 * o + 2] += src[i + 2];
      n[o]++;
    }
  }
  for (let o = 0; o < n.length; o++) for (let k = 0; k < 3; k++) px[3 * o + k] /= n[o] || 1;
  return { w, h, px };
}

const linear = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const root = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
function lab(r, g, b) {
  r = linear(r);
  g = linear(g);
  b = linear(b);
  const x = root((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.9505);
  const y = root(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const z = root((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.089);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}
const apart = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const middle = (list) => list.sort((a, b) => a - b)[list.length >> 1];

/** What a page is made of: the colour of its lighter half, its edges left out. */
export function groundOf(canvas) {
  const { w, h, px } = shrunk(canvas, 96);
  const all = [];
  for (let y = Math.floor(h * 0.06); y < h * 0.94; y++)
    for (let x = Math.floor(w * 0.08); x < w * 0.92; x++) {
      const o = 3 * (y * w + x);
      all.push(lab(px[o], px[o + 1], px[o + 2]));
    }
  all.sort((a, b) => b[0] - a[0]);
  const top = all.slice(0, Math.max(1, Math.round(all.length * 0.45)));
  return [0, 1, 2].map((k) => middle(top.map((c) => c[k])));
}

/** Could paper have this colour, white to browned? (Some covers do too.) */
const papery = ([L, a, b]) => L >= 50 && a <= 14 && Math.hypot(a, b) <= 36;

/**
 * How much of a page's height holds lines of print (0 … 1). In five upright strips the ink comes and goes down the page;
 * where most of them do so at one and the same pitch, there are lines. A weave, marbling and ornaments don't.
 */
export function printLines(canvas) {
  const W = 512;
  const CELL = 16;
  const WIN = 96;
  const { w, h, px } = shrunk(canvas, W);
  const cw = Math.floor(w / CELL);
  const ch = Math.floor(h / CELL);
  if (w < W / 2 || ch * CELL < WIN) return 0;
  // the ink: how far below its own cell's paper each pixel is
  const ink = new Float32Array(w * ch * CELL);
  const cell = new Float32Array(CELL * CELL);
  const grey = (o) => 0.299 * px[3 * o] + 0.587 * px[3 * o + 1] + 0.114 * px[3 * o + 2];
  for (let cy = 0; cy < ch; cy++)
    for (let cx = 0; cx < cw; cx++) {
      let n = 0;
      for (let y = 0; y < CELL; y++) for (let x = 0; x < CELL; x++) cell[n++] = grey((cy * CELL + y) * w + cx * CELL + x);
      const paper = Math.max(24, Float32Array.from(cell).sort()[Math.round(0.85 * (n - 1))]);
      n = 0;
      for (let y = 0; y < CELL; y++)
        for (let x = 0; x < CELL; x++) {
          const v = 1 - cell[n++] / paper;
          ink[(cy * CELL + y) * w + cx * CELL + x] = v < 0.1 ? 0 : v;
        }
    }
  const x0 = Math.floor(w * 0.14);
  const x1 = Math.min(Math.floor(w * 0.86), cw * CELL);
  const strips = Array.from({ length: 5 }, (_, i) => [Math.round(x0 + ((x1 - x0) * i) / 5), Math.round(x0 + ((x1 - x0) * (i + 1)) / 5)]);
  const q = new Float32Array(WIN);
  let hits = 0;
  let windows = 0;
  for (let y = 0; y + WIN <= ch * CELL; y += 32) {
    windows++;
    const pitches = [];
    for (const [a, b] of strips) {
      let mean = 0;
      let dark = 0; // (letters are dark: a weave is not)
      for (let j = 0; j < WIN; j++) {
        let s = 0;
        for (let x = a; x < b; x++) {
          const v = ink[(y + j) * w + x];
          s += v;
          if (v >= 0.22) dark++;
        }
        q[j] = s / (b - a);
        mean += q[j] / WIN;
      }
      if (mean < 0.015 || dark < 0.03 * WIN * (b - a)) continue;
      let power = 0;
      for (let j = 0; j < WIN; j++) {
        q[j] -= mean;
        power += q[j] * q[j];
      }
      if (Math.sqrt(power / WIN) < 0.35 * mean) continue;
      let best = 0;
      let pitch = 0;
      for (let lag = 6; lag <= 32; lag++) {
        let s = 0;
        for (let j = 0; j + lag < WIN; j++) s += q[j] * q[j + lag];
        s *= WIN / (WIN - lag) / power;
        if (s > best) {
          best = s;
          pitch = lag;
        }
      }
      if (best > 0.42 && pitch > 6 && pitch < 32) pitches.push(pitch);
    }
    if (pitches.length < 3) continue;
    const m = middle([...pitches]);
    if (pitches.filter((p) => Math.abs(p - m) <= 1.5 || Math.abs(p - 2 * m) <= 2).length >= 3) hits++;
  }
  return windows ? hits / windows : 0;
}

/** Letters on an even ground, as on a title page? Marbled and rubbed boards are uneven, blank ones have none. */
function lettered(canvas) {
  const CELL = 16;
  const { w, h, px } = shrunk(canvas, 512);
  const cw = Math.floor(w / CELL);
  const ch = Math.floor(h / CELL);
  const cell = new Float32Array(CELL * CELL);
  const papers = [];
  let some = 0;
  for (let cy = Math.floor(ch * 0.08); cy < Math.floor(ch * 0.92); cy++)
    for (let cx = Math.floor(cw / 8); cx < Math.floor((7 * cw) / 8); cx++) {
      let n = 0;
      for (let y = 0; y < CELL; y++)
        for (let x = 0; x < CELL; x++) {
          const o = 3 * ((cy * CELL + y) * w + cx * CELL + x);
          cell[n++] = 0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2];
        }
      cell.sort();
      const paper = cell[Math.round(0.85 * (n - 1))];
      const dark = cell.findIndex((v) => v >= 0.62 * paper) / n;
      if (dark > 0.04 && dark < 0.5) some++;
      papers.push(paper);
    }
  if (!papers.length) return false;
  const mean = papers.reduce((s, v) => s + v, 0) / papers.length;
  const sd = Math.sqrt(papers.reduce((s, v) => s + (v - mean) ** 2, 0) / papers.length);
  return some / papers.length > 0.045 && sd < 0.055 * mean;
}

// ------------------------------------------------------------------ the verdict
/** Colour or pictures all over page 1? And the colours for a cloth that goes with it. */
export function analyseCover(canvas) {
  const { w, h, px } = shrunk(canvas, 48);
  let inked = 0;
  let satSum = 0;
  const buckets = new Map();
  const edge = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3;
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      const [, s, l] = rgbToHsl(r, g, b);
      satSum += s;
      if (l < 0.86 || s > 0.25) inked++;
      if (x < 4) {
        edge[0] += r;
        edge[1] += g;
        edge[2] += b;
        edge[3]++;
      }
      // coarse colour buckets for a dominant colour
      const key = `${Math.round(r / 32)},${Math.round(g / 32)},${Math.round(b / 32)}`;
      const bk = buckets.get(key) || { n: 0, r: 0, g: 0, b: 0 };
      bk.n++;
      bk.r += r;
      bk.g += g;
      bk.b += b;
      buckets.set(key, bk);
    }
  }
  const total = w * h;
  const inkFrac = inked / total;
  const meanSat = satSum / total;
  // dominant non-white bucket, weighted by saturation so a coloured block beats grey text
  let best = null;
  let bestScore = -1;
  for (const bk of buckets.values()) {
    const c = [bk.r / bk.n, bk.g / bk.n, bk.b / bk.n];
    const [, s, l] = rgbToHsl(...c);
    if (l > 0.9) continue;
    const score = bk.n * (0.35 + s);
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  const hex = (rgb) => (rgb ? '#' + rgb.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('') : null);
  return { designed: inkFrac > 0.5 || (meanSat > 0.2 && inkFrac > 0.3), dominant: hex(best), edge: hex(edge.slice(0, 3).map((v) => v / edge[3])) };
}

/**
 * Page 1 as a cover, from its picture and the pages after it: what analyseCover says, `designed` only if it is one, and
 *   filled   what `designed` was by page 1 alone (how it was told before COVER_V 2)
 *   text     page 1 is a page of print: it must be there to read, even if it is wanted on the outside
 * `doc` may be missing for a file too large to open on the side: `tone`, its paper as measured before, stands in.
 */
export async function judgeCover(canvas, doc, tone = null) {
  const a = analyseCover(canvas);
  const own = groundOf(canvas);
  const paper = papery(own);
  const text = (paper || !a.designed) && printLines(canvas) >= LINES;
  const v = { ...a, filled: a.designed, text };
  if (a.designed) v.designed = !text && (await differs(canvas, own, paper, doc, tone));
  return v;
}

/** Is page 1 something else than the paper the book is printed on? */
async function differs(canvas, own, paper, doc, tone) {
  const N = doc ? doc.numPages : 0;
  const inside = [];
  let least = Infinity;
  // (the middle of the book says it mostly; its first leaves are as browned as a title page)
  const some = [0.5 * N, 5, 0.35 * N, 7, 0.65 * N].map(Math.round).filter((n) => n > 1 && n <= N);
  for (const n of new Set(some.length ? some : N > 1 ? [N] : [])) {
    const page = await doc.getPage(n);
    const { width, height } = page.getViewport({ scale: 1 });
    const c = await renderPageToCanvas(doc, n, 240, Math.max(8, Math.round((240 * height) / width)));
    let g;
    try {
      g = groundOf(c);
    } finally {
      releaseCanvas(c);
    }
    const d = apart(own, g);
    // (one of the first leaves may be a coloured endpaper, or another wrapper: only the book's own paper counts)
    if (inside.length && n < 0.2 * N && inside.every((q) => apart(q, g) > 20)) continue;
    if (d < SAME) return !doc || !(await isPicture(doc, n)) ? pictured(canvas, own) : false;
    inside.push(g);
    least = Math.min(least, d);
    if (!paper && d > 30) return true; // (cloth, leather: no need to look further)
  }
  if (!inside.length && tone) {
    const g = lab(...[1, 3, 5].map((i) => parseInt(tone.slice(i, i + 2), 16)));
    least = apart(own, g);
    if (least < SAME) return false;
    inside.push(g);
  }
  if (!paper || !inside.length) return true;
  // the same paper, only browner, with a title on it
  if (least < 26 && inside.some((g) => own[2] > g[2] - 6) && lettered(canvas)) return false;
  // a lighter leaf than the rest is no cover; and where the rest is black on pure white, any old paper looks different
  if ((own[2] > 4 || own[0] > 96) && inside.every((g) => own[0] > g[0] + 3)) return false;
  if (own[0] > 66 && own[2] > 4 && inside.every((g) => g[0] > 98.5 && Math.hypot(g[1], g[2]) < 2)) return doc ? !(await isPicture(doc, Math.ceil(N / 2))) : false;
  return true;
}

/** A typeset book's white first page: is a picture over nearly half of it? */
function pictured(canvas, own) {
  const { w, h, px } = shrunk(canvas, 48);
  let n = 0;
  for (let o = 0; o < 3 * w * h; o += 3) if (apart(lab(px[o], px[o + 1], px[o + 2]), own) > 25) n++;
  return n / (w * h) > 0.4;
}

// ------------------------------------------------------------------ what lies behind it
const SOME = 14; // pages in a row, in two places: enough to tell

/**
 * Page 1 is outside: with which page do the leaves behind it begin (leaves.js)? Odd numbers are printed on right-hand
 * pages, so where those stand says it. Without any: in a scan page 2 is the cover's back; another PDF goes on with its
 * title page.
 */
export async function coverCut(doc) {
  const N = doc.numPages;
  if (N < 3) return N;
  const votes = [0, 0]; // odd numbers stand on the PDF's odd pages, on its even ones
  const labels = await pdfNames(doc);
  if (labels) labels.forEach((x, i) => /^\d+$/.test(x) && votes[(i + 1 - x) & 1]++);
  if (votes[0] === votes[1])
    for (const place of [0.35, 0.65]) {
      const a = Math.max(0, Math.min(N - SOME, Math.round(place * N)));
      const texts = [];
      for (let n = a + 1; n <= Math.min(N, a + SOME); n++) texts.push((await readPage(doc, n)).str);
      const runs = printedNumbers(texts);
      if (runs) for (const [, o] of runs.length ? runs : [[1, 0]]) if (o != null) votes[(a + o) & 1]++;
    }
  if (votes[0] !== votes[1]) return votes[0] > votes[1] ? 3 : 2;
  return (await isPicture(doc, Math.ceil(N / 2))) ? 3 : 2;
}

/** Is page n a picture of a page (a scan)? One image over most of it, that is. */
async function isPicture(doc, n) {
  const page = await doc.getPage(n);
  const [x0, y0, x1, y1] = page.view;
  const { fnArray, argsArray } = await page.getOperatorList();
  let m = [1, 0, 0, 1, 0, 0];
  const saved = [];
  for (let i = 0; i < fnArray.length; i++) {
    const op = fnArray[i];
    const a = argsArray[i];
    if (op === OPS.save) saved.push(m);
    else if (op === OPS.restore || op === OPS.paintFormXObjectEnd) m = saved.pop() || m;
    else if (op === OPS.transform) m = Util.transform(m, a);
    else if (op === OPS.paintFormXObjectBegin) {
      saved.push(m);
      if (a && a[0]) m = Util.transform(m, a[0]);
    } else if (op === OPS.paintImageXObject || op === OPS.paintImageMaskXObject || op === OPS.paintInlineImageXObject) {
      if (Math.abs(m[0] * m[3] - m[1] * m[2]) > 0.6 * (x1 - x0) * (y1 - y0)) return true;
    }
  }
  return false;
}
