// What a binder's brass dies stamp into a book: the spine's lettering and lines, and the typeset cover, a title and an
// ornament in gold (or in ink on a light cloth) inside a border pressed blind into the cloth.
//
// Everything is drawn in centimetres of the real book, as three coats in one picture: red where foil or ink goes, green
// where the bare die presses the cloth flat, blue where a leather label is laid on. `stamped` turns that into the
// artwork the binding's material reads (binding.js), whose alpha says how deep it was pressed.

import * as THREE from 'three';
import { clamp, hash01 } from './anim.js';
import { luminance, hexToRgb, FONTS } from './textures.js';

const TAU = Math.PI * 2;
const FOIL = '#f00';
const BLIND = '#0f0';
const LABEL = '#00f';

// ------------------------------------------------------------------ the picture
function sheet(w, h, res) {
  const c = document.createElement('canvas');
  c.width = Math.max(48, Math.round(w * res));
  c.height = Math.max(48, Math.round(h * res));
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#000';
  x.fillRect(0, 0, c.width, c.height);
  x.globalCompositeOperation = 'lighter';
  x.scale(c.width / w, c.height / h);
  x.lineJoin = 'round';
  return x;
}
const coat = (x, c) => {
  x.fillStyle = c;
  x.strokeStyle = c;
};

/** The coats as the binding's artwork: its colours, and in the alpha how far the grain is pressed out. */
function stamped(x, { cloth, foil, label }, aniso) {
  const { width: W, height: H } = x.canvas;
  const from = x.getImageData(0, 0, W, H).data;
  x.canvas.width = 0;
  x.canvas.height = 0;
  const out = new Uint8Array(W * H * 4);
  const all = new Uint32Array(out.buffer);
  const [cr, cg, cb] = hexToRgb(cloth);
  const [fr, fg, fb] = hexToRgb(foil);
  const [lr, lg, lb] = hexToRgb(label || '#000000');
  all.fill((cb << 16) | (cg << 8) | cr);
  for (let y = 0; y < H; y++) {
    let i = y * W * 4;
    let o = (H - 1 - y) * W * 4; // (rows from the bottom up)
    for (let k = 0; k < W; k++, i += 4, o += 4) {
      const r = from[i];
      const g = from[i + 1];
      const b = from[i + 2];
      if (!(r | g | b)) continue;
      const f = r / 255;
      const p = b / 255;
      const d = 1 - (0.2 * g) / 255;
      out[o] = (cr * d * (1 - p) + lr * p) * (1 - f) + fr * f;
      out[o + 1] = (cg * d * (1 - p) + lg * p) * (1 - f) + fg * f;
      out[o + 2] = (cb * d * (1 - p) + lb * p) * (1 - f) + fb * f;
      out[o + 3] = Math.max(r, 0.8 * g, 0.72 * b);
    }
  }
  const t = new THREE.DataTexture(out, W, H, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = aniso;
  t.needsUpdate = true;
  return t;
}

// ------------------------------------------------------------------ the engraver's strokes
/** A line whose width changes along it: pts [[x, y] …], width(t) at t 0 … 1. */
function ribbon(x, pts, width) {
  const n = pts.length - 1;
  const L = [];
  const R = [];
  for (let i = 0; i <= n; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(n, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const w = width(i / n) / 2;
    const nx = (-(b[1] - a[1]) / l) * w;
    const ny = ((b[0] - a[0]) / l) * w;
    L.push([pts[i][0] + nx, pts[i][1] + ny]);
    R.push([pts[i][0] - nx, pts[i][1] - ny]);
  }
  x.beginPath();
  L.concat(R.reverse()).forEach((p, i) => (i ? x.lineTo(p[0], p[1]) : x.moveTo(p[0], p[1])));
  x.closePath();
  x.fill();
}
const circle = (x, r, w) => {
  x.lineWidth = w;
  x.beginPath();
  x.arc(0, 0, r, 0, TAU);
  x.stroke();
};
const dot = (x, cx, cy, r) => {
  x.beginPath();
  x.arc(cx, cy, r, 0, TAU);
  x.fill();
};
const beads = (x, n, r, s, a0 = 0) => {
  for (let i = 0; i < n; i++) dot(x, r * Math.cos(a0 + (i / n) * TAU), r * Math.sin(a0 + (i / n) * TAU), s);
};
/** A petal's outline from r0 to r1 at the angle a, w wide at its widest. */
function petal(x, a, r0, r1, w) {
  const L = r1 - r0;
  x.save();
  x.rotate(a);
  x.beginPath();
  x.moveTo(r0, 0);
  for (const s of [1, -1]) {
    const to = s > 0 ? r1 : r0;
    const y = (s * w) / 2;
    if (s > 0) {
      x.bezierCurveTo(r0 + L * 0.22, y * 0.5, r0 + L * 0.42, y, r0 + L * 0.62, y);
      x.bezierCurveTo(r0 + L * 0.82, y, r1 - L * 0.05, y * 0.36, to, 0);
    } else {
      x.bezierCurveTo(r1 - L * 0.05, y * 0.36, r0 + L * 0.82, y, r0 + L * 0.62, y);
      x.bezierCurveTo(r0 + L * 0.42, y, r0 + L * 0.22, y * 0.5, to, 0);
    }
  }
  x.closePath();
  x.restore();
}

// a pattern that runs: (u, v) along it and up it, both in its own height, laid out straight or round a circle
const straight = (len, h) => (u, v) => [u * len, -v * h];
const round = (r, h) => (u, v) => [(r + v * h) * Math.sin(u * TAU), -(r + v * h) * Math.cos(u * TAU)];

/** Greek key: n times along `at` (u 0 … 1). */
function meander(x, at, n, w) {
  const step = (pts) => {
    x.beginPath();
    pts.forEach(([a, b], i) => {
      const from = pts[i - 1] || [a, b];
      for (let k = i ? 1 : 0; k <= (i ? 8 : 0); k++) {
        const t = i ? k / 8 : 0;
        const p = at(from[0] + (a - from[0]) * t, from[1] + (b - from[1]) * t);
        if (i || k) x.lineTo(...p);
        else x.moveTo(...p);
      }
    });
    x.stroke();
  };
  x.save();
  x.lineJoin = 'miter';
  x.lineCap = 'square';
  x.lineWidth = w;
  for (let i = 0; i < n; i++) step([[4, 0], [0, 0], [0, 3], [3, 3], [3, 1], [1, 1], [1, 2], [2, 2]].map(([a, b]) => [(i + a / 4) / n, b / 3]));
  x.restore();
}

/** The running wave: n crests, each curling over. */
function waves(x, at, n, w) {
  for (let i = 0; i < n; i++) {
    const pts = [];
    for (let k = 0; k <= 14; k++) {
      // from the last crest's foot up the back of this one …
      const t = k / 14;
      pts.push([-0.52 + 0.6 * t + 0.02 * Math.sin(t * Math.PI), 0.04 + 0.5 * Math.pow(t, 2.1)]);
    }
    for (let k = 1; k <= 40; k++) {
      // … and round into its curl
      const t = k / 40;
      const a = Math.PI * (1 - t * 2.9);
      const r = 0.42 * (1 - 0.82 * Math.pow(t, 0.8));
      pts.push([0.08 + 0.42 * 0.86 + r * Math.cos(a) * 0.86, 0.54 + r * Math.sin(a)]);
    }
    ribbon(x, pts.map(([u, v]) => at((i + 0.5 + u) / n, v)), (t) => w * (0.45 + 1.15 * Math.sin(Math.PI * Math.min(1, t * 0.8 + 0.12))));
  }
  x.lineWidth = w * 0.6;
  x.beginPath();
  for (let k = 0; k <= 200; k++) x.lineTo(...at(k / 200, 0));
  x.stroke();
}

/** Leaves in a row, a bead between each and the next. */
function leaves(x, at, n, w) {
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n;
    const half = 0.36 / n;
    x.lineWidth = w * 0.7;
    x.beginPath();
    for (let k = 0; k <= 24; k++) {
      const t = k / 24;
      const side = Math.sin(t * TAU);
      x.lineTo(...at(u + half * side * (0.75 + 0.25 * Math.cos(t * TAU)), 0.5 - 0.46 * Math.cos(t * TAU)));
    }
    x.closePath();
    x.stroke();
    const a = at(u, 0.16);
    const b = at(u, 0.78);
    ribbon(x, [a, b], (t) => w * (1.5 - 1.3 * t));
    const c = at(i / n, 0.3);
    dot(x, c[0], c[1], w * 1.05);
  }
}

/** Lozenges and beads. */
function lozenges(x, at, n, w) {
  for (let i = 0; i < n; i++) {
    const u = (i + 0.5) / n;
    const h = 0.33 / n;
    x.beginPath();
    for (const [a, b] of [[-h, 0.5], [0, 0.92], [h, 0.5], [0, 0.08]]) x.lineTo(...at(u + a, b));
    x.closePath();
    x.lineWidth = w * 0.7;
    x.stroke();
    const m = at(u, 0.5);
    dot(x, m[0], m[1], w * 1.1);
    const c = at(i / n, 0.5);
    dot(x, c[0], c[1], w * 0.95);
  }
}

/** Bead and reel. */
function reels(x, at, n, w) {
  for (let i = 0; i < n; i++) {
    const h = 0.27 / n;
    x.beginPath();
    for (let k = 0; k < 28; k++) x.lineTo(...at((i + 0.4) / n + h * Math.cos((k / 28) * TAU), 0.5 + 0.34 * Math.sin((k / 28) * TAU)));
    x.closePath();
    x.lineWidth = w * 0.8;
    x.stroke();
    for (const d of [0.82, 0.98]) ribbon(x, [at((i + d) / n, 0.2), at((i + d) / n, 0.8)], () => w * 0.85);
  }
}

// ------------------------------------------------------------------ the ornaments
// (the five kinds a book can have; their names are from when they were other pictures)
const swirl = (cx, cy, r, from, turns, dir, end = 0.12, n = 46) => {
  const pts = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = from + dir * t * turns * TAU;
    const k = r * (1 - (1 - end) * Math.pow(t, 0.75));
    pts.push([cx + k * Math.cos(a), cy + k * Math.sin(a)]);
  }
  return pts;
};

function rosette(x, r, fine) {
  if (!fine) {
    for (let i = 0; i < 8; i++) {
      petal(x, (i / 8) * TAU + TAU / 16, r * 0.24, r, r * 0.5);
      x.fill();
    }
    dot(x, 0, 0, r * 0.15);
    return;
  }
  const w = r * 0.014;
  circle(x, r, w * 1.6);
  circle(x, r * 0.955, w * 0.7);
  beads(x, 72, r * 0.905, r * 0.0135);
  circle(x, r * 0.855, w * 0.7);
  const n = 16;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    petal(x, a, r * 0.27, r * 0.82, r * 0.205);
    x.lineWidth = w * 1.1;
    x.stroke();
    petal(x, a, r * 0.4, r * 0.7, r * 0.066);
    x.fill();
    petal(x, a + TAU / n / 2, r * 0.6, r * 0.835, r * 0.075);
    x.fill();
  }
  circle(x, r * 0.255, w * 1.5);
  circle(x, r * 0.2, w * 0.7);
  for (let i = 0; i < 8; i++) {
    petal(x, (i / 8) * TAU + TAU / 16, r * 0.045, r * 0.18, r * 0.07);
    x.fill();
  }
  dot(x, 0, 0, r * 0.03);
}

function key(x, r, fine) {
  if (!fine) {
    // two square keys, back to back
    const s = r * 0.9;
    x.save();
    x.lineJoin = 'miter';
    x.lineWidth = r * 0.17;
    for (const m of [-1, 1]) {
      x.beginPath();
      for (const [a, b] of [[0, -0.8], [1.08, -0.8], [1.08, 0.8], [0.3, 0.8], [0.3, -0.22], [0.72, -0.22], [0.72, 0.3]]) x.lineTo(m * a * s, b * s);
      x.stroke();
    }
    x.restore();
    return;
  }
  const w = r * 0.014;
  circle(x, r, w * 1.6);
  meander(x, round(r * 0.745, r * 0.185), 20, r * 0.026);
  circle(x, r * 0.965, w * 0.7);
  circle(x, r * 0.69, w * 0.7);
  circle(x, r * 0.655, w * 1.4);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TAU + TAU / 24;
    petal(x, a, r * 0.17, r * 0.6, r * 0.2);
    x.lineWidth = w * 1.1;
    x.stroke();
    petal(x, a, r * 0.28, r * 0.5, r * 0.05);
    x.fill();
    dot(x, r * 0.575 * Math.cos(a + TAU / 24), r * 0.575 * Math.sin(a + TAU / 24), r * 0.016);
  }
  circle(x, r * 0.15, w * 1.4);
  dot(x, 0, 0, r * 0.07);
}

function wave(x, r, fine) {
  if (!fine) {
    // a scroll curling over at both ends
    const half = swirl(r * 0.5, -r * 0.02, r * 0.46, Math.PI * 0.86, 1.45, 1, 0.14, 40).reverse();
    const all = [...half, [0, 0], ...half.map(([a, b]) => [-a, -b]).reverse()];
    ribbon(x, all, (t) => r * (0.09 + 0.17 * Math.pow(Math.sin(Math.PI * t), 1.5)));
    for (const m of [-1, 1]) dot(x, m * r * 0.5, -m * r * 0.02, r * 0.1);
    return;
  }
  const w = r * 0.014;
  circle(x, r, w * 1.6);
  circle(x, r * 0.965, w * 0.7);
  waves(x, round(r * 0.725, r * 0.225), 16, r * 0.026);
  circle(x, r * 0.69, w * 0.7);
  circle(x, r * 0.655, w * 1.4);
  // a second ring running the other way, and a boss
  x.save();
  x.scale(-1, 1);
  waves(x, round(r * 0.355, r * 0.21), 9, r * 0.024);
  x.restore();
  circle(x, r * 0.325, w * 0.7);
  for (let i = 0; i < 10; i++) {
    petal(x, (i / 10) * TAU, r * 0.075, r * 0.29, r * 0.1);
    x.fill();
  }
  dot(x, 0, 0, r * 0.045);
}

function palmette(x, r, fine) {
  const half = (scale, n, w, spread) => {
    for (let i = -n; i <= n; i++) {
      const k = Math.abs(i) / n;
      const L = scale * (1 - 0.46 * Math.pow(k, 1.7));
      const pts = [];
      for (let j = 0; j <= 22; j++) {
        const t = j / 22;
        const a = (i / n) * spread * (0.5 + 0.62 * t);
        const d = L * (0.16 + 0.84 * t);
        pts.push([d * Math.sin(a), -d * Math.cos(a)]);
      }
      // narrow at the foot, a round club at the end
      ribbon(x, pts, (t) => w * scale * (0.28 + 0.72 * Math.pow(t, 0.9)) * Math.sqrt(Math.max(0, 1 - Math.pow(Math.max(0, (t - 0.86) / 0.14), 2))));
    }
  };
  if (!fine) {
    x.save();
    x.translate(0, r * 0.62);
    half(r * 1.55, 3, 0.2, 1.2);
    for (const s of [-1, 1]) ribbon(x, swirl(s * r * 0.4, r * 0.12, r * 0.3, s > 0 ? Math.PI : 0, 1.1, s, 0.2, 30), (t) => r * (0.15 - 0.07 * t));
    x.restore();
    return;
  }
  x.save();
  x.translate(0, r * 0.24);
  half(r * 1.02, 5, 0.088, 1.36);
  for (const s of [-1, 1]) {
    // the volutes it springs from, and the tendril that closes round it
    ribbon(x, swirl(s * r * 0.2, r * 0.07, r * 0.17, s > 0 ? Math.PI * 1.02 : -Math.PI * 0.02, 1.6, s, 0.1), (t) => r * (0.04 - 0.02 * t));
    const pts = [];
    for (let i = 0; i <= 60; i++) {
      const t = i / 60;
      const a = Math.PI * (0.93 - 0.93 * t);
      const k = r * (0.99 + 0.2 * Math.pow(t, 3)) * (1 - 0.3 * Math.pow(1 - t, 2));
      pts.push([s * k * Math.sin(a) * 0.93, -k * Math.cos(a)]);
    }
    ribbon(x, pts, (t) => r * (0.03 - 0.014 * t));
    ribbon(x, swirl(s * r * 0.31, r * 0.555, r * 0.14, s > 0 ? -Math.PI * 0.2 : -Math.PI * 0.8, 1.35, s, 0.12), (t) => r * (0.03 - 0.012 * t));
    dot(x, s * r * 0.31, r * 0.55, r * 0.022);
  }
  dot(x, 0, r * 0.02, r * 0.05);
  x.save();
  x.translate(0, r * 0.2);
  x.scale(1, -1);
  half(r * 0.4, 3, 0.13, 1.0);
  x.restore();
  x.restore();
}

function sun(x, r, fine) {
  const ray = (a, r0, r1, w) => {
    x.save();
    x.rotate(a);
    x.beginPath();
    x.moveTo(r0, -w / 2);
    x.lineTo(r1, 0);
    x.lineTo(r0, w / 2);
    x.closePath();
    x.restore();
  };
  if (!fine) {
    for (let i = 0; i < 12; i++) {
      ray((i / 12) * TAU, r * 0.46, i % 2 ? r * 0.8 : r, r * 0.17);
      x.fill();
    }
    dot(x, 0, 0, r * 0.33);
    return;
  }
  const w = r * 0.014;
  const n = 24;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * TAU;
    if (i % 2 === 0) {
      ray(a, r * 0.375, r, r * 0.09);
      x.lineWidth = w;
      x.stroke();
      ray(a, r * 0.42, r * 0.86, r * 0.036);
      x.fill();
    } else {
      // a flame between two straight rays
      const pts = [];
      for (let j = 0; j <= 40; j++) {
        const t = j / 40;
        const d = r * (0.375 + 0.5 * t);
        const b = a + ((0.05 * Math.sin(t * TAU * 1.35)) / (0.6 + t)) * Math.min(1, t * 3);
        pts.push([d * Math.cos(b), d * Math.sin(b)]);
      }
      ribbon(x, pts, (t) => r * 0.062 * Math.pow(1 - t, 0.8) + 0.001);
    }
  }
  circle(x, r * 0.35, w * 1.7);
  circle(x, r * 0.31, w * 0.7);
  beads(x, 30, r * 0.268, r * 0.0125);
  circle(x, r * 0.226, w * 0.7);
  for (let i = 0; i < 8; i++) {
    petal(x, (i / 8) * TAU, r * 0.05, r * 0.2, r * 0.082);
    x.fill();
  }
  dot(x, 0, 0, r * 0.034);
}

// ornament, the running pattern of its border, how wide one of its units is (of the pattern's height), and the lines that
// close a spine at head and tail (cm: width, or space if negative)
const DIES = {
  rings: { draw: rosette, run: reels, unit: 1.5, lines: [0.085, -0.075, 0.03] },
  grid: { draw: key, run: meander, unit: 4 / 3, lines: [0.03, -0.07, 0.085, -0.07, 0.03] },
  waves: { draw: wave, run: waves, unit: 1.28, lines: [0.04, -0.09, 0.04] },
  stack: { draw: palmette, run: leaves, unit: 0.86, lines: [0.11] },
  orbit: { draw: sun, run: lozenges, unit: 1.15, lines: [0.03, -0.06, 0.03, -0.06, 0.03] },
};
const dieOf = (look) => DIES[look.motif] || DIES.rings;

// ------------------------------------------------------------------ lettering
const GREEK = /[\u0370-\u03ff\u1f00-\u1fff]/;
/** In capitals (Greek without its breathings and accents, as capitals are set). */
export function capitals(text) {
  return Array.from(String(text))
    .map((ch) => (GREEK.test(ch) ? ch.normalize('NFD').replace(/\u0345/g, 'ι').replace(/[\u0300-\u036f]/g, '') : ch))
    .join('')
    .toUpperCase();
}

/** A title and what follows it: "Flatland: A Romance of Many Dimensions" → [Flatland, A Romance of Many Dimensions]. */
export function titleParts(title) {
  const t = String(title || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
  const m = t.match(/^(.{3,}?)(?:\s*[:;]\s+|\s+[–—-]\s+|\s+(?=[([]))(.{2,})$/);
  return m ? [m[1].trim(), m[2].replace(/^[([]\s*(.*?)\s*[)\]]$/, '$1').trim()] : [t, ''];
}

/** An author, from the whole name to the shortest a spine may have room for: the family name. */
function names(author) {
  const all = String(author || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  if (!all) return [];
  const people = all.split(/\s*(?:;|&| and | und )\s*/).filter(Boolean);
  const family = people.map((p) => (p.includes(',') ? p.split(',')[0] : p.replace(/\s+(jr|sr|i{1,3})\.?$/i, '').split(' ').pop()));
  const out = [people.join(' · ')];
  for (const s of [family.length < 3 ? family.join(' · ') : family[0] + ' et al.', family[0]]) if (s.length < out.at(-1).length) out.push(s);
  return out;
}

/** A run of type: { font, size, track (between letters, em), up: how far below the middle its baseline goes (em) }. */
const FACE = {
  caps: { font: (s) => `400 ${s}px ${FONTS.serif}`, track: 0.105, up: 0.345 },
  roman: { font: (s) => `400 ${s}px ${FONTS.serif}`, track: 0.006, up: 0.26 },
  italic: { font: (s) => `italic 400 ${s}px ${FONTS.serif}`, track: 0.006, up: 0.26 },
  small: { font: (s) => `400 ${s}px ${FONTS.caps}`, track: 0.085, up: 0.235 },
};
// (type is measured and drawn at a hundred times its size in cm: a canvas rounds small sizes)
const BIG = 100;
function width(x, text, face, size) {
  x.font = FACE[face].font(BIG);
  return ((x.measureText(text).width / BIG) + FACE[face].track * (Array.from(text).length - 1)) * size;
}
/** Write at (px, py): the middle of the letters' height at py; align 0 left … 0.5 middle … 1 right. */
function write(x, text, face, size, px, py, align = 0) {
  const F = FACE[face];
  const all = width(x, text, face, size);
  x.save();
  x.translate(px - all * align, py + F.up * size);
  x.scale(size / BIG, size / BIG);
  x.font = F.font(BIG);
  x.textAlign = 'left';
  x.textBaseline = 'alphabetic';
  // letter by letter where it is spaced (with the kerning of each pair)
  let at = 0;
  const cs = Array.from(text);
  if (F.track < 0.03) x.fillText(text, 0, 0);
  else
    cs.forEach((c, i) => {
      x.fillText(c, at, 0);
      const pair = i < cs.length - 1 ? x.measureText(c + cs[i + 1]).width - x.measureText(cs[i + 1]).width : 0;
      at += pair + F.track * BIG;
    });
  x.restore();
  return all;
}
function cut(x, text, face, size, room) {
  if (width(x, text, face, size) <= room) return text;
  let t = Array.from(text);
  while (t.length > 1 && width(x, t.join('') + '…', face, size) > room) t = t.slice(0, -1);
  return t.join('').replace(/[\s,.:;·–—-]+$/, '') + '…';
}
/** Break a text into n lines as even as they can be. */
function evenly(x, text, face, n) {
  const words = text.split(' ');
  if (n <= 1 || words.length < 2) return [text];
  const w = (a, b) => width(x, words.slice(a, b).join(' '), face, 1);
  let best = null;
  const go = (from, left, lines, worst) => {
    if (best && worst >= best.worst) return;
    if (left === 1) {
      const m = Math.max(worst, w(from, words.length));
      if (!best || m < best.worst) best = { worst: m, lines: [...lines, words.slice(from).join(' ')] };
      return;
    }
    for (let i = from + 1; i <= words.length - left + 1; i++) go(i, left - 1, [...lines, words.slice(from, i).join(' ')], Math.max(worst, w(from, i)));
  };
  go(0, Math.min(n, words.length), [], 0);
  return best.lines;
}

// ------------------------------------------------------------------ the spine
const LEATHERS = ['#4a1417', '#14211c', '#181a2b', '#1a1512', '#3a2314'];
/** A label's leather: dark, and not the binding's own colour. */
function labelOf(look, seed) {
  const [r, g, b] = hexToRgb(look.cloth);
  const far = (h) => {
    const [x, y, z] = hexToRgb(h);
    return Math.hypot(x - r * 0.4, y - g * 0.4, z - b * 0.4);
  };
  const best = [...LEATHERS].sort((p, q) => far(q) - far(p));
  return best[Math.floor(hash01(seed, 5) * 2)];
}
const GOLD = '#d9ab5f';
const foilOf = (look) => (luminance(look.cloth) < 0.3 ? look.accent : look.ink);

/** What stamps a spine: how its styles are called by the ones who look after a book's details (ui.js). */
export const SPINES = [
  { key: 'serif', label: 'Lettering' },
  { key: 'mono', label: 'Label' },
  { key: 'sans', label: 'Compartments' },
];

/**
 * A spine's artwork. arc: the width it covers, round the curve; face: the width seen from the front, which the lettering
 * is sized for; H: its height (all cm).
 */
export function spineArt(meta, look, arc, H, face, aniso, res = 66) {
  const style = look.spineStyle === 'mono' || look.spineStyle === 'sans' ? look.spineStyle : 'serif';
  const x = sheet(arc, H, Math.min(res, 1536 / H));
  const k = H / 23; // everything in proportion to a book 23 cm high
  const die = dieOf(look);
  const label = style === 'mono' ? labelOf(look, meta.title || '') : null;
  const flat = Math.min(face, arc);
  const mid = arc / 2;

  /** The lines that close it, from y on, going down (dir 1) or up (−1). Returns where they end. */
  const lines = (y, dir, set = die.lines) => {
    for (const w of dir > 0 ? set : [...set].reverse()) {
      if (w > 0) x.fillRect(0, dir > 0 ? y : y - w * k, arc, w * k);
      y += dir * Math.abs(w) * k;
    }
    return y;
  };
  const device = (y, r) => {
    x.save();
    x.translate(mid, y);
    die.draw(x, r, false);
    x.restore();
  };
  coat(x, FOIL);
  const small = Math.min(0.5 * k, flat * 0.27);
  let from = lines(0.62 * k, 1) + 0.62 * k;
  let to = lines(H - 0.62 * k, -1);
  device(to - 0.5 * k - small, small);
  to -= 0.5 * k + 2 * small + 0.62 * k;

  if (style === 'sans') {
    // compartments between double lines, as on a tooled leather spine: a device, author and title, a device
    const pair = [0.035, -0.08, 0.035];
    const box = 2 * small + 1.05 * k;
    device(from - 0.62 * k + box / 2, small);
    from = lines(from - 0.62 * k + box, 1, pair) + 0.55 * k;
    to = lines(to + 0.1 * k, -1, pair) - 0.55 * k;
  }

  // turned to run down the spine: x along it, y across
  x.save();
  x.translate(mid, 0);
  x.rotate(Math.PI / 2);
  const [main, rest] = titleParts(meta.title);
  const who = names(meta.author);
  const tall = Math.min(0.98 * k, (flat * 0.6) / 0.69); // capitals no taller than the flat of the spine takes
  const text = Math.min(1.02 * k, (flat * 0.78) / 0.95);
  const aSize = Math.min(0.72 * k, (flat * 0.42) / 0.47);

  /** The title as it fits into `room`: [{ text, face, size, y }], and how long it gets. */
  const setTitle = (room) => {
    const caps = capitals(main);
    const full = rest ? `${main}: ${rest}` : main;
    const out = (rows) => ({ rows, long: Math.max(...rows.map((r) => width(x, r.text, r.face, r.size))) });
    // capitals, with what follows them in italics (beside them, or under them on a thick spine)
    if (rest) {
      const w = width(x, caps, 'caps', tall);
      const wr = width(x, rest, 'italic', tall * 0.8);
      const next = w + tall * 0.7;
      if (next + wr <= room) return { rows: [{ text: caps, face: 'caps', size: tall, y: 0, dx: 0 }, { text: rest, face: 'italic', size: tall * 0.8, y: 0, dx: next }], long: next + wr };
      const s = tall * 0.86;
      if (flat > s * 2.5 && w * 0.86 <= room && width(x, rest, 'italic', s * 0.8) <= room) return out([{ text: caps, face: 'caps', size: s, y: -s * 0.57 }, { text: rest, face: 'italic', size: s * 0.8, y: s * 0.52 }]);
      for (const k of [1, 0.86, 0.74]) if (width(x, full, 'roman', text * k) <= room) return out([{ text: full, face: 'roman', size: text * k, y: 0 }]);
    }
    // the title alone: capitals, then upper and lower case, then in two lines, and smaller only after that
    for (const s of [1, 0.88]) if (width(x, caps, 'caps', tall * s) <= room) return out([{ text: caps, face: 'caps', size: tall * s, y: 0 }]);
    for (const s of [1, 0.86, 0.74]) if (width(x, main, 'roman', text * s) <= room) return out([{ text: main, face: 'roman', size: text * s, y: 0 }]);
    const size = text * 0.76;
    if (flat > size * 2.3) {
      const two = evenly(x, main, 'roman', 2);
      if (two.every((t) => width(x, t, 'roman', size) <= room)) return out(two.map((t, i) => ({ text: t, face: 'roman', size, y: (i - (two.length - 1) / 2) * size * 1.08 })));
    }
    for (const s of [0.66, 0.58]) if (width(x, main, 'roman', text * s) <= room) return out([{ text: main, face: 'roman', size: text * s, y: 0 }]);
    return out([{ text: cut(x, main, 'roman', text * 0.58, room), face: 'roman', size: text * 0.58, y: 0 }]);
  };
  const put = (T, at) => {
    for (const r of T.rows) write(x, r.text, r.face, r.size, r.dx === undefined ? at + T.long / 2 : at + r.dx, r.y, r.dx === undefined ? 0.5 : 0);
  };

  // the fullest name that leaves the title its capitals
  const run = to - from;
  const gap = who.length ? 0.95 * k : 0;
  let author = '';
  let aw = 0;
  let T = null;
  for (const name of who.length ? who : ['']) {
    author = name;
    aw = name ? width(x, name, 'small', aSize) : 0;
    T = setTitle(Math.max(run * 0.3, run - aw - gap - (label ? 1.1 * k : 0)));
    if (aw < run * 0.5 && T.rows[0].face === 'caps' && T.rows[0].size > tall * 0.84) break;
  }
  if (aw > run * 0.45) {
    author = cut(x, author, 'small', aSize, run * 0.45);
    aw = width(x, author, 'small', aSize);
    T = setTitle(run - aw - gap - (label ? 1.1 * k : 0));
  }
  if (label) {
    // a leather label holding both, closed by a line at either end
    const pad = 0.55 * k;
    const long = Math.min(run, aw + gap + T.long + 2 * pad);
    x.restore();
    coat(x, LABEL);
    x.fillRect(0, from, arc, long);
    coat(x, FOIL);
    lines(from + 0.1 * k, 1, [0.05]);
    lines(from + long - 0.1 * k, -1, [0.05]);
    if (author) x.fillRect(0, from + pad + T.long + gap / 2 - 0.0175 * k, arc, 0.035 * k);
    x.save();
    x.translate(mid, 0);
    x.rotate(Math.PI / 2);
    put(T, from + pad);
    if (author) write(x, author, 'small', aSize, from + pad + T.long + gap, 0);
  } else {
    if (author) write(x, author, 'small', aSize, from, 0);
    // the title in the middle of what is left
    const a = from + aw + gap;
    put(T, a + (to - a - T.long) / 2);
  }
  x.restore();
  return stamped(x, { cloth: look.cloth, foil: label ? GOLD : foilOf(look), label }, aniso);
}

// ------------------------------------------------------------------ the cover
/** A typeset cover W × H cm: title, ornament and author in a border. */
export function coverArt(meta, look, W, H, aniso, res = 72) {
  const x = sheet(W, H, Math.min(res, 1024 / W));
  const k = Math.min(W / 15.5, H / 22);
  const die = dieOf(look);
  const mid = W / 2;

  // the border: pressed blind between two lines, a rosette in each corner, and a gold line inside it
  const at = 0.72 * k;
  const band = 0.62 * k;
  coat(x, BLIND);
  const frame = (d, w) => {
    x.lineWidth = w;
    x.save();
    x.lineJoin = 'miter';
    x.strokeRect(d, d, W - 2 * d, H - 2 * d);
    x.restore();
  };
  frame(at, 0.07 * k);
  frame(at + band, 0.045 * k);
  const inset = 0.13 * k;
  const h = band - 2 * inset;
  for (const [ox, oy, turn, len] of [[at + band, at + band - inset, 0, W - 2 * (at + band)], [W - at - band + inset, at + band, Math.PI / 2, H - 2 * (at + band)], [W - at - band, H - at - band + inset, Math.PI, W - 2 * (at + band)], [at + band - inset, H - at - band, -Math.PI / 2, H - 2 * (at + band)]]) {
    x.save();
    x.translate(ox, oy);
    x.rotate(turn);
    const pad = 0.16 * k;
    x.translate(pad, 0);
    die.run(x, straight(len - 2 * pad, h), Math.round((len - 2 * pad) / (h * die.unit)), 0.045 * k);
    x.restore();
  }
  for (const cx of [at + band / 2, W - at - band / 2])
    for (const cy of [at + band / 2, H - at - band / 2]) {
      x.save();
      x.translate(cx, cy);
      rosette(x, band * 0.36, false);
      x.restore();
    }
  coat(x, FOIL);
  const inner = at + band + 0.26 * k;
  frame(inner, 0.035 * k);

  // the title, in capitals broken as evenly as they go
  const [main, rest] = titleParts(meta.title);
  const room = W - 2 * (inner + 0.95 * k);
  const caps = capitals(main);
  let set = null;
  for (const [face, sizes, most] of [['caps', [1.42, 1.24, 1.06, 0.92], 3], ['caps', [0.8], 4], ['roman', [1.0, 0.86, 0.74], 5]]) {
    for (const s of sizes) {
      for (let n = 1; n <= most && !set; n++) {
        const lines = evenly(x, face === 'caps' ? caps : main, face, n);
        if (lines.length === n && lines.every((l) => width(x, l, face, s * k) <= room)) set = { face, size: s * k, lines };
      }
      if (set) break;
    }
    if (set) break;
  }
  if (!set) set = { face: 'roman', size: 0.74 * k, lines: evenly(x, main, 'roman', 5).map((l) => cut(x, l, 'roman', 0.74 * k, room)) };
  const lead = set.size * (set.face === 'caps' ? 1.24 : 1.16);
  const foot = H - inner - 1.25 * k;
  let y = inner + 1.55 * k + set.size * 0.35;
  for (const l of set.lines) {
    write(x, l, set.face, set.size, mid, y, 0.5);
    y += lead;
  }
  y -= lead - set.size * 0.36;
  if (rest) {
    const s = 0.66 * k;
    const n = Math.min(3, Math.ceil(width(x, rest, 'italic', s) / room));
    y += 0.72 * k;
    for (const l of evenly(x, rest, 'italic', n)) {
      write(x, cut(x, l, 'italic', s, room), 'italic', s, mid, y, 0.5);
      y += s * 1.2;
    }
    y -= s * 0.75;
  }

  // the author at the foot
  const who = names(meta.author)[0];
  let end = foot + 0.55 * k;
  if (who) {
    const s = 0.74 * k;
    const n = Math.min(2, Math.ceil(width(x, who, 'small', s) / room));
    const lines = evenly(x, who, 'small', n);
    lines.forEach((l, i) => write(x, cut(x, l, 'small', s, room), 'small', s, mid, foot - (lines.length - 1 - i) * s * 1.1, 0.5));
    end = foot - (lines.length - 1) * s * 1.1 - 0.45 * k;
  }

  // the ornament in the middle of what is left between them
  const space = end - y;
  const r = clamp(space * 0.4, 0, Math.min(3.7 * k, room * 0.4));
  if (r > 0.9 * k) {
    x.translate(mid, y + space * 0.49);
    die.draw(x, r, true);
  } else if (r > 0.3 * k) {
    x.translate(mid, y + space * 0.5);
    die.draw(x, Math.min(r, 0.7 * k), false);
  }
  return stamped(x, { cloth: look.cloth, foil: foilOf(look) }, aniso);
}
