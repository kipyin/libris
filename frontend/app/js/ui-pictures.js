// The interface's pictures: choices shown as the things themselves. The tools standing in the tray (rendered in Blender,
// tools/blender/tray.py, and inked here), lights, papers and boards (photographs of this app: tools/ui), and a book's
// own cover and spine, stamped by the same dies as the real ones (stamping.js).

import { bindingKind } from './binding.js';
import { bookDims } from './book3d.js';
import { coverArt, spineArt } from './stamping.js';
import * as store from './store.js';

const at = (name) => new URL(`../assets/ui/${name}.webp`, import.meta.url).href;

/** One picture of a strip of `n`, as a style. */
export const tile = (name, k, n) => `background-image:url(${at(name)});background-size:${n * 100}% 100%;background-position:${n > 1 ? (k / (n - 1)) * 100 : 0}% 0`;
export const LIGHT_TILES = ['candle', 'oil', 'desk', 'fire', 'sun', 'rain'];
export const BOARD_TILES = ['none', 'painted', 'oak', 'glass'];

function load(name) {
  return new Promise((ok, no) => {
    const im = new Image();
    im.onload = () => ok(im);
    im.onerror = no;
    im.src = at(name);
  });
}

// ------------------------------------------------------------------ the tools
// Each stands in the picture twice: above as it is with its coloured parts black, below how much light those parts give
// back in white. What colour they have is worked out between the two, in light, not in screen values.
const TOOLS = ['pen', 'pencil', 'marker', 'eraser'];
const LIN = Float32Array.from({ length: 256 }, (_, i) => (i / 255 <= 0.04045 ? i / 255 / 12.92 : Math.pow((i / 255 + 0.055) / 1.055, 2.4)));
const enc = (v) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(Math.min(1, v), 1 / 2.4) - 0.055);
let sheet = null;

function toolSheet() {
  sheet ??= load('tray').then((im) => {
    const c = document.createElement('canvas');
    c.width = im.width;
    c.height = im.height;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(im, 0, 0);
    return { px: x.getImageData(0, 0, c.width, c.height).data, W: c.width, w: c.width / TOOLS.length, h: c.height / 2 };
  });
  return sheet;
}

/** Draw a tool ('pen', 'pencil', 'marker', 'eraser') into a canvas, in an ink's colour [r, g, b]. */
export async function drawTool(canvas, kind, rgb = [0, 0, 0]) {
  const key = kind + rgb;
  if (canvas.dataset.key === key) return;
  canvas.dataset.key = key;
  const S = await toolSheet().catch(() => null);
  if (!S || canvas.dataset.key !== key) return;
  canvas.width = S.w;
  canvas.height = S.h;
  const x = canvas.getContext('2d');
  const out = x.createImageData(S.w, S.h);
  const ink = rgb.map((v) => LIN[v]);
  const x0 = TOOLS.indexOf(kind) * S.w;
  for (let r = 0; r < S.h; r++)
    for (let c = 0; c < S.w; c++) {
      const i = 4 * (r * S.W + x0 + c);
      const add = LIN[S.px[i + 4 * S.h * S.W]];
      const o = 4 * (r * S.w + c);
      for (let k = 0; k < 3; k++) out.data[o + k] = enc(LIN[S.px[i + k]] + add * ink[k]);
      out.data[o + 3] = S.px[i + 3];
    }
  x.putImageData(out, 0, 0);
}

// ------------------------------------------------------------------ a book's cover and spine
let grain = null;

/** What stamping.js made (rows from the bottom up), on its cloth, `h` CSS pixels high. */
async function bound(tex, look, h, cmW, cmH) {
  const { data, width, height } = tex.image;
  const art = document.createElement('canvas');
  art.width = width;
  art.height = height;
  const row = new ImageData(new Uint8ClampedArray(data.buffer, data.byteOffset, data.length).slice(), width, height);
  for (let i = 3; i < row.data.length; i += 4) row.data[i] = 255;
  art.getContext('2d').putImageData(row, 0, 0);
  tex.dispose();
  const c = blank(h, cmW / cmH);
  const x = c.getContext('2d');
  x.save();
  x.scale(1, -1);
  x.imageSmoothingQuality = 'high';
  x.drawImage(art, 0, -c.height, c.width, c.height);
  x.restore();
  grain ??= load('bindings').catch(() => null);
  const g = await grain;
  if (g) {
    x.globalCompositeOperation = 'multiply';
    const s = g.height;
    const k = bindingKind(look) === 'leather' ? 1 : 0;
    const t = Math.round(s * 0.9);
    for (let yy = 0; yy < c.height; yy += t) for (let xx = 0; xx < c.width; xx += t) x.drawImage(g, k * s, 0, s, s, xx, yy, t, t);
  }
  return c;
}

function blank(h, aspect) {
  const dpr = Math.min(3, window.devicePixelRatio || 1);
  const c = document.createElement('canvas');
  c.height = Math.round(h * dpr);
  c.width = Math.max(1, Math.round(h * aspect * dpr));
  c.style.height = `${h}px`;
  c.style.width = `${(h * aspect).toFixed(1)}px`;
  return c;
}

const dimsOf = (app, meta) => bookDims(meta.pages, meta.aspect, app.paperFor(meta).calRel);

/** A book's front cover as `look` binds it. */
export async function coverPic(app, meta, look, h) {
  const d = dimsOf(app, meta);
  if (look.coverMode === 'image') {
    const blob = await store.getCover(meta.id).catch(() => null);
    const im = blob && (await createImageBitmap(blob).catch(() => null));
    if (im) {
      const c = blank(h, d.Wc / d.Hc);
      const s = Math.max(c.width / im.width, c.height / im.height);
      const x = c.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.drawImage(im, (c.width - im.width * s) / 2, (c.height - im.height * s) / 2, im.width * s, im.height * s);
      im.close();
      return c;
    }
  }
  return bound(coverArt(meta, look, d.Wc, d.Hc, 1, 26), look, h, d.Wc, d.Hc);
}

/** Its spine. */
export async function spinePic(app, meta, look, h) {
  const d = dimsOf(app, meta);
  return bound(spineArt(meta, look, d.arc, d.Hc, d.T + 0.35, 1, 26), look, h, d.arc, d.Hc);
}

/** How thick and how tall a book is, in the pixels of a list's row. */
export function spineSize(app, meta) {
  const d = dimsOf(app, meta);
  return { w: Math.max(4, Math.min(22, d.T * 4.2)).toFixed(1), h: Math.max(20, Math.min(44, d.Hc * 1.72)).toFixed(1) };
}
