// Flags: a paper index flag sticks out of the head of the book for every spread you bookmarked (only those —
// highlights and pen notes get none). They show on the shelf and in the reader, each at its own place along the
// edge so they don't hide one another; tapping one twice goes to its page.

import * as THREE from 'three';
import { makeSkin } from './binding.js';
import { fromOf, leavesOf, pageOf } from './leaves.js';
import { Numbers } from './text.js';

// a strip of coloured paper: how wide, how far it sticks out and is stuck down, how far a tap raises it (cm)
export const FLAG = { W: 0.95, H: 1.5, STUCK: 0.5, LIFT: 0.55 };
// one red, but no two strips of paper beside each other catch the light alike
const TONES = ['#d3252e', '#bd1d27', '#e03a36'];
const PHI = 0.6180339887;

// ------------------------------------------------------------------ which flags a book has
/** Where along the head edge (0 gutter … 1 fore-edge) a leaf's flag sits: spread out, the same every time. */
const slot = (k, off) => 0.3 + 0.58 * ((((k + 1) * PHI + off) % 1 + 1) % 1);

/** The flags of a book, one per bookmarked spread: [{ key, kind, k (leaf), page, label (the number printed
 *  there), name (if you gave it one), spread (to open), tone, front, u }]. */
export function flagsOf(meta) {
  const pages = meta.pages || 1;
  const from = fromOf(meta);
  const leaves = leavesOf(pages, from);
  const out = [];
  const nums = new Numbers(meta);
  const names = meta.flagNames || {};
  for (const s of meta.bookmarks || []) {
    if (!(s >= 0 && s <= leaves)) continue;
    const k = s < leaves ? s : leaves - 1;
    const page = pageOf(from, pages, s);
    out.push({ key: 'b' + s, kind: 'bookmark', k, page, label: nums.name(page), name: names[s] || '', spread: s, tone: TONES[0], front: s < leaves, u: slot(k, 0.5) });
  }
  [...out].sort((a, b) => a.u - b.u).forEach((f, i) => (f.tone = TONES[i % TONES.length]));
  return out.sort((a, b) => a.k - b.k);
}

// ------------------------------------------------------------------ flag meshes
/** The strip, in centimetres: flat where it is stuck, then curling a little toward whoever reads; its corners rounded. */
const FLAG_GEO = (() => {
  const { W, H, STUCK } = FLAG;
  const R = 0.15;
  const COLS = 4;
  const ys = [-STUCK, 0, 0.3, 0.6, 0.9, 1.15];
  for (let i = 0; i <= 5; i++) ys.push(H - R + R * Math.sin((i / 5) * (Math.PI / 2)));
  const curl = (y) => 0.13 * Math.pow(Math.max(0, y) / H, 2.2);
  const pos = [];
  const nor = [];
  const idx = [];
  ys.forEach((y, j) => {
    const over = Math.max(0, y - (H - R));
    const half = W / 2 - R + Math.sqrt(Math.max(0, R * R - over * over));
    const slope = (curl(y + 0.01) - curl(y - 0.01)) / 0.02;
    const l = Math.hypot(1, slope);
    for (let i = 0; i <= COLS; i++) {
      const u = (i / COLS) * 2 - 1;
      pos.push(u * half, y, curl(y) + 0.02 * u * u * Math.min(1, Math.max(0, y)));
      nor.push(-0.05 * u, -slope / l, 1 / l);
      if (i && j) {
        const a = j * (COLS + 1) + i;
        idx.push(a - COLS - 2, a - COLS - 1, a, a - COLS - 2, a, a - 1);
      }
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setIndex(idx);
  return g;
})();
const matCache = new Map();
function flagMaterial(tone) {
  if (!matCache.has(tone)) {
    const m = makeSkin({ color: tone, rough: 0.6, byThePage: true });
    m.side = THREE.DoubleSide;
    matCache.set(tone, m);
  }
  return matCache.get(tone);
}

export function makeFlagMesh(flag) {
  const m = new THREE.Mesh(FLAG_GEO, flagMaterial(flag.tone));
  m.matrixAutoUpdate = false;
  m.renderOrder = 3;
  m.userData.flag = flag;
  m.userData.lift = 0;
  return m;
}

/**
 * Place a flag: P on the page's head edge; T across the page (away from the gutter), U out of the head, N = T×U
 * (all unit vectors in the parent's frame); `side` +1 when it is stuck on the page N faces, −1 on the other.
 */
export function flagMatrix(out, P, T, U, N, lift = 0, side = 1) {
  const off = 0.014 * side;
  out.set(
    T.x, U.x, N.x * side, P.x + U.x * lift + N.x * off,
    T.y, U.y, N.y * side, P.y + U.y * lift + N.y * off,
    T.z, U.z, N.z * side, P.z + U.z * lift + N.z * off,
    0, 0, 0, 1,
  );
  return out;
}

const _c = new THREE.Vector3();
/**
 * The part of a flag that sticks out, on screen: { l, r, t, b, z } (z: depth, for the front-most). `above`: how
 * far above the page's edge it starts counting (a shut book's boards stand a little higher than its pages).
 */
export function flagScreenBox(matrixWorld, camera, W, H, above = 0) {
  let l = Infinity;
  let r = -Infinity;
  let t = Infinity;
  let b = -Infinity;
  let z = 0;
  for (const [x, y] of [[-FLAG.W / 2, above], [FLAG.W / 2, above], [-FLAG.W / 2, FLAG.H], [FLAG.W / 2, FLAG.H]]) {
    _c.set(x, y, 0).applyMatrix4(matrixWorld).project(camera);
    const sx = (_c.x * 0.5 + 0.5) * W;
    const sy = (-_c.y * 0.5 + 0.5) * H;
    l = Math.min(l, sx);
    r = Math.max(r, sx);
    t = Math.min(t, sy);
    b = Math.max(b, sy);
    z += _c.z / 4;
  }
  return { l, r, t, b, z };
}

/**
 * Of `items` ({ box }), the one a tap at (x, y) is on: inside its box grown by `pad` px (but never below it —
 * below a flag is its page or its book), the front-most.
 */
export function pickBox(items, x, y, pad = 8) {
  let best = null;
  let bestD = Infinity;
  for (const it of items) {
    const bx = it.box;
    if (!bx || x < bx.l - pad || x > bx.r + pad || y < bx.t - pad || y > bx.b) continue;
    const cx = (bx.l + bx.r) / 2;
    const cy = (bx.t + bx.b) / 2;
    // nearest centre, then the front-most
    const d = Math.hypot(x - cx, (y - cy) * 0.5) + bx.z * 4;
    if (d < bestD) [best, bestD] = [it, d];
  }
  return best;
}

// ------------------------------------------------------------------ flags of a closed book (the shelf)
const _m = new THREE.Matrix4();
const _P = new THREE.Vector3();
const AX = { T: new THREE.Vector3(1, 0, 0), U: new THREE.Vector3(0, 1, 0), N: new THREE.Vector3(0, 0, 1) };

/** Where a closed book's leaf lies (book frame): leaf 0 just under the front cover, at z = tp. */
export function closedLeafZ(d, k) {
  return (d.tp * (d.leaves - k - 0.5)) / d.leaves;
}

/**
 * The flags of a book standing shut, merged into one mesh (one draw call a book). `lifted`: the key of a flag
 * raised for a tap. Returns { mesh, items: [{ flag, matrix (book frame) }] }.
 */
export function shelfFlagMesh(d, flags, lifted = null) {
  if (!flags.length) return null;
  const pos = [];
  const nor = [];
  const col = [];
  const idx = [];
  const gp = FLAG_GEO.attributes.position;
  const gn = FLAG_GEO.attributes.normal;
  const gi = FLAG_GEO.index.array;
  const nm = new THREE.Matrix3();
  const v = new THREE.Vector3();
  const color = new THREE.Color();
  const items = [];
  for (const f of flags) {
    _P.set(f.u * d.Wp, d.Hp / 2, closedLeafZ(d, f.k));
    const lift = f.key === lifted ? FLAG.LIFT : 0;
    const m = flagMatrix(new THREE.Matrix4(), _P, AX.T, AX.U, AX.N, lift, f.front ? 1 : -1);
    items.push({ flag: f, matrix: m });
    nm.getNormalMatrix(m);
    color.set(f.tone);
    const base = pos.length / 3;
    for (let i = 0; i < gp.count; i++) {
      v.fromBufferAttribute(gp, i).applyMatrix4(m);
      pos.push(v.x, v.y, v.z);
      v.fromBufferAttribute(gn, i).applyMatrix3(nm).normalize();
      nor.push(v.x, v.y, v.z);
      col.push(color.r, color.g, color.b);
    }
    for (const i of gi) idx.push(base + i);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  const mesh = new THREE.Mesh(g, SHELF_FLAG_MAT);
  return { mesh, items };
}
const SHELF_FLAG_MAT = makeSkin({ tinted: true, rough: 0.6 });
SHELF_FLAG_MAT.side = THREE.DoubleSide;
