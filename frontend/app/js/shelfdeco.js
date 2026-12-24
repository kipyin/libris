// The furniture of the shelf: the plank the books stand on (painted, oak or glass, or none), and the labels — little brass label holders on the plank's edge that name a section
// (like the strips on a library's shelves) or a whole shelf of the bookcase.

import * as THREE from 'three';
import { FONTS, disposeTexture } from './textures.js';
import { makeSkin } from './binding.js';
import { pictureFrom } from './bookmats.js';

export const PLANK_STYLES = [
  { key: 'none', label: 'None' },
  { key: 'painted', label: 'Painted' },
  { key: 'oak', label: 'Oak' },
  { key: 'glass', label: 'Glass' },
];
export const PLANK_T = 1.3; // thickness (world units)

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

// ------------------------------------------------------------------ the boards
const OAK_LONG = 44; // the oak repeats along the board after so much, and is this deep (tools/textures/oak.py)
const EDGE = 64 / 576; // the share of its picture that shows the front edge
let oak = null;
function oakPicture(arrived) {
  if (oak) return oak;
  oak = pictureFrom('assets/oak.webp', '#af865b', arrived);
  oak.colorSpace = THREE.SRGBColorSpace;
  oak.wrapS = THREE.RepeatWrapping;
  oak.anisotropy = 8;
  return oak;
}

/** A board's cross-section drawn along x: its top (y = 0), the eased front edge and the underside. */
function boardGeometry(W, t, z0, z1, r) {
  const pts = [[z0, 0, 0, 1, 1]]; // z, y, normal z, normal y, how far up the picture
  const arc = (cz, cy, from, v0, v1) => {
    for (let i = 0; i <= 5; i++) {
      const a = from + (i / 5) * (Math.PI / 2);
      pts.push([cz + r * Math.sin(a), cy + r * Math.cos(a), Math.sin(a), Math.cos(a), v0 + ((v1 - v0) * i) / 5]);
    }
  };
  const soft = (EDGE * r) / t;
  arc(z1 - r, -r, 0, EDGE + soft * 0.3, EDGE - soft);
  arc(z1 - r, -t + r, Math.PI / 2, soft, 0);
  pts.push([z0, -t, 0, -1, 0.9]);
  const pos = [];
  const nor = [];
  const uv = [];
  const idx = [];
  pts.forEach(([z, y, nz, ny, v], i) => {
    for (const x of [-W / 2, W / 2]) {
      pos.push(x, y, z);
      nor.push(0, ny, nz);
      uv.push(x / OAK_LONG, v);
    }
    if (i) idx.push(2 * i - 2, 2 * i, 2 * i - 1, 2 * i - 1, 2 * i, 2 * i + 1);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/** A plank, very wide (it reaches past the screen's edges), its top at y = 0, spanning z0 (back) … z1 (front). */
export function makePlank(style, dark, z0, z1, app) {
  if (style !== 'oak' && style !== 'painted' && style !== 'glass') return null;
  const ground = app.stage.uniforms;
  const mat =
    style === 'oak'
      ? makeSkin({ map: oakPicture(() => app.invalidate()), rough: 0.42, gloss: 0.8, ground })
      : style === 'glass'
        ? makeSkin({ color: 0xd9ece4, rough: 0.2, gloss: 1, opacity: 0.42 })
        : makeSkin({ color: dark ? 0x26241f : 0xdcd8cc, rough: 0.5, gloss: 0.7, ground });
  const g = new THREE.Group();
  const depth = z1 - z0;
  const W = 600;
  const t = style === 'glass' ? 0.36 : PLANK_T;
  const mesh = new THREE.Mesh(boardGeometry(W, t, z0, z1, style === 'glass' ? 0.05 : 0.08), mat);
  if (style === 'glass') mesh.renderOrder = 2;
  g.add(mesh);
  g.userData.mats = [mat];
  if (style === 'glass') {
    // its edge, where you look into all its green depth between two bright arrises, and brass brackets under it
    const c = canvas(4, 32);
    const ctx = c.getContext('2d');
    const deep = ctx.createLinearGradient(0, 0, 0, 32);
    for (const [at, tone] of [[0, '#f2fffa'], [0.1, '#cfe9de'], [0.2, '#6fa593'], [0.5, '#4d8a76'], [0.8, '#7db09f'], [0.92, '#bfe0d3'], [1, '#e9fbf4']]) deep.addColorStop(at, tone);
    ctx.fillStyle = deep;
    ctx.fillRect(0, 0, 4, 32);
    const map = new THREE.CanvasTexture(c);
    map.colorSpace = THREE.SRGBColorSpace;
    const edge = makeSkin({ map, rough: 0.2, gloss: 1, opacity: 0.94 });
    const lip = new THREE.Mesh(new THREE.PlaneGeometry(W, t), edge);
    lip.position.set(0, -t / 2, z1 + 0.005);
    lip.renderOrder = 3;
    g.add(lip);
    const brackets = makeSkin({ color: 0xc79a4e, metal: 1, rough: 0.3 });
    for (const x of [-34, 34]) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(0.5, 2.2, depth * 0.8), brackets);
      b.position.set(x, -t - 1.1, z0 + depth * 0.45);
      g.add(b);
    }
    g.userData.mats.push(edge, brackets, map);
  }
  g.userData.thickness = t;
  return g;
}

// ------------------------------------------------------------------ labels
/**
 * What a label says: for a folder's section only its own name ("3_Commentaries / Protagoras" → "Protagoras"),
 * without the number that orders it or underscores; the shelf behind it already says the rest.
 */
export function labelText(name) {
  const last = String(name || '').split(' / ').pop();
  return last.replace(/^\d+[\s._-]+/, '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || last;
}

const FRAME = 0.075; // how wide the holder's rim is, of the label's height
const TAB = 0.42; // … and the ends it is nailed on by
let brass = null;

/** The holder: a thin plate with an end to either side, a rounded rim round the card, and two nails. */
function holderGeometry(w, h) {
  const pos = [];
  const nor = [];
  const idx = [];
  const quad = (p, n) => {
    const i = pos.length / 3;
    p.forEach((v, k) => {
      pos.push(...v);
      nor.push(...n[k]);
    });
    idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
  };
  // the plate, its edges eased
  const W = w / 2 + h * TAB;
  const H = h / 2;
  const e = 0.035 * h;
  const z = 0.04 * h;
  const up = [0, 0, 1];
  quad([[-W + e, -H + e, z], [W - e, -H + e, z], [W - e, H - e, z], [-W + e, H - e, z]], [up, up, up, up]);
  const ease = (a, b, c, d, n) => quad([a, b, c, d], [n, n, up, up]);
  ease([-W, -H, 0], [W, -H, 0], [W - e, -H + e, z], [-W + e, -H + e, z], [0, -0.8, 0.6]);
  ease([W, H, 0], [-W, H, 0], [-W + e, H - e, z], [W - e, H - e, z], [0, 0.8, 0.6]);
  ease([W, -H, 0], [W, H, 0], [W - e, H - e, z], [W - e, -H + e, z], [0.8, 0, 0.6]);
  ease([-W, H, 0], [-W, -H, 0], [-W + e, -H + e, z], [-W + e, H - e, z], [-0.8, 0, 0.6]);
  // the rim, half a rod bent round the card with mitred corners
  const r = (FRAME * h) / 2;
  const steps = 6;
  for (const [sx, sy, along] of [[0, -1, 1], [1, 0, 1], [0, 1, -1], [-1, 0, -1]]) {
    for (let i = 0; i < steps; i++) {
      const at = (k) => {
        const a = (k / steps) * Math.PI;
        const out = r * Math.cos(a); // from its middle outward
        const hx = w / 2 - r + out;
        const hy = H - r - 0.02 * h + out;
        const nz = Math.sin(a);
        const zz = z + r * 1.5 * nz;
        const p = (s) => (sx ? [sx * hx, s * along * hy, zz] : [s * along * hx, sy * hy, zz]);
        return { a: p(-1), b: p(1), n: [sx * Math.cos(a), sy * Math.cos(a), nz] };
      };
      const p = at(i);
      const q = at(i + 1);
      quad([p.a, p.b, q.b, q.a], [p.n, p.n, q.n, q.n]);
    }
  }
  // the nails
  const R = 0.1 * h;
  for (const s of [-1, 1]) {
    const cx = s * (w / 2 + h * TAB * 0.5);
    for (let j = 0; j < 4; j++)
      for (let i = 0; i < 14; i++) {
        const at = (u, v) => {
          const b = (v / 4) * (Math.PI / 2);
          const c = (u / 14) * 2 * Math.PI;
          const n = [Math.cos(b) * Math.cos(c), Math.cos(b) * Math.sin(c), Math.sin(b)];
          return { p: [cx + R * n[0], R * n[1], z + R * 0.6 * n[2]], n };
        };
        const c = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        quad(c.map((x) => x.p), c.map((x) => x.n));
      }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
  g.setIndex(idx);
  return g;
}

/**
 * A brass label holder with a paper card: `text` in mono caps. Returns a mesh facing +z, its height `h`
 * world units, centred on its origin; userData.width is its width.
 */
export function makeLabel(text, h, { strong = false } = {}) {
  // set like the books' own spines: capitals and small capitals, well apart
  const t = text;
  const px = 128; // canvas pixels per world unit of height
  const H = Math.round(h * px);
  const probe = canvas(8, 8).getContext('2d');
  const fs = Math.round(H * (strong ? 0.74 : 0.7));
  const font = `400 ${fs}px ${FONTS.caps}`;
  const spacing = fs * 0.06;
  probe.font = font;
  const tw = probe.measureText(t).width + spacing * t.length;
  const rim = H * FRAME;
  const W = Math.ceil(Math.max(tw + H * 0.8 + rim * 2, H * 1.9)); // a single letter still gets a proper card
  const c = canvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#f1ebdc';
  ctx.fillRect(0, 0, W, H);
  // the rim's shadow on the card: from the top and the left, where the window is
  for (const [x0, y0, x1, y1, a] of [[0, rim * 0.8, 0, rim * 2.6, 0.4], [rim * 0.8, 0, rim * 2.4, 0, 0.32], [0, H - rim * 0.9, 0, H - rim * 1.7, 0.22], [W - rim * 0.9, 0, W - rim * 1.7, 0, 0.22]]) {
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(58,40,16,${a})`);
    g.addColorStop(1, 'rgba(58,40,16,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }
  ctx.fillStyle = '#2b2723';
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${spacing.toFixed(1)}px`;
  ctx.fillText(t, W / 2 + spacing / 2, H * 0.5 + fs * 0.235);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  const mat = makeSkin({ map: tex, rough: 0.8, gloss: 0.4 });
  const w = (W / H) * h;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(w - FRAME * h, h - FRAME * h * 1.4).translate(0, 0, 0.05 * h), mat);
  const u = mesh.geometry.attributes.uv; // (the card runs on under the rim)
  for (let i = 0; i < u.count; i++) u.setXY(i, 0.5 + (u.getX(i) - 0.5) * (1 - (FRAME * h) / w), 0.5 + (u.getY(i) - 0.5) * (1 - FRAME * 1.4));
  brass = brass || makeSkin({ color: 0xc9a05a, metal: 1, rough: 0.34 });
  mesh.add(new THREE.Mesh(holderGeometry(w, h), brass));
  mesh.userData.width = w + 2 * h * TAB;
  mesh.userData.dispose = () => {
    mesh.geometry.dispose();
    mesh.children[0].geometry.dispose();
    mat.dispose();
    disposeTexture(tex);
  };
  return mesh;
}
