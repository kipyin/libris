// The titles over the shelf, all on one straight line: the title of the book in front is large and upright, its
// neighbours smaller and in italic, paler the further they are. They run along with the shelf, their letters standing up
// one after the other as a title comes to the front, and the books pass before them.

import * as THREE from 'three';
import { clamp, lerp, smoothDamp, smoothstep } from './anim.js';
import { SHELF_Z } from './shelf.js';
import { roomLight } from './roomlight.js';
import { disposeTexture } from './textures.js';

const FACES = '"Folio Display", "Folio Serif", Georgia, serif';
const STYLES = ['normal', 'italic'];
const [PAD, UP, DOWN] = [0.16, 1.08, 0.36]; // round the letters in their picture, over and under the line (ems)
const LOOK = {
  side: 0.6, // how large a neighbour is, against the title in front
  gap: 0.5, // between two titles, in ems
  pale: [0.42, 0.56], // how strong the neighbours' ink is: dark letters, light ones
  over: 1.3, // how much finer the letters are drawn than the screen shows them
};
const KEEP = 8; // titles kept ready either way
const PER_FRAME = 2;

const VERT = /* glsl */ `
in vec3 letter; // where a letter begins, set upright and in italic (px at size 1); its place in the title
in float edge; // under the line, over it (px at size 1)
uniform vec2 view; // half the screen (px)
uniform float line; // the line the letters stand on (px down the screen)
uniform vec4 run; // where the title begins (px from the middle); its size; how far it has risen (px); its room depth
uniform vec4 fold; // up to which letter it has stood up; where that is upright and in italic; 1 from its first letter on, −1 from its last
uniform vec4 cardR; // its picture, upright: width, height; left of the first letter; under the line
uniform vec4 cardI; // … and in italic
uniform vec4 room; // the middle of the screen in the room, and how large a pixel is there
out vec2 vR;
out vec2 vI;
out float vK;
out float vX;
out vec3 vP;
void main() {
  vK = (letter.z - fold.x) * fold.w; // < 0: this one stands upright
  // the letters up to there are as wide as upright ones, the rest as italic ones
  float x = fold.w > 0.0 ? (vK < 0.0 ? letter.x : letter.y + fold.y - fold.z) : (vK < 0.0 ? letter.x + fold.z - fold.y : letter.y);
  vR = vec2(cardR.z + letter.x, cardR.w + edge) / cardR.xy;
  vI = vec2(cardI.z + letter.y, cardI.w + edge) / cardI.xy;
  vec2 p = vec2(run.x + x * run.y, line - edge * run.y - run.z);
  vX = p.x / view.x;
  vP = vec3(room.x + p.x * room.w, room.y + (view.y - p.y) * room.w, room.z);
  gl_Position = vec4(vX, 1.0 - p.y / view.y, run.w, 1.0);
}`;

const FRAG = /* glsl */ `
uniform sampler2D roman;
uniform sampler2D italic;
uniform float show;
uniform float chosen;
uniform vec3 ink;
uniform float lit; // in the evening the lamps light them
uniform vec4 flameP[2];
uniform vec3 flameC[2];
uniform vec3 shadeDir;
uniform vec2 shadeCone;
in vec2 vR;
in vec2 vI;
in float vK;
in float vX;
in vec3 vP;
out vec4 outColor;
vec3 from(int i) {
  vec3 d = flameP[i].xyz - vP;
  float k = i == 1 ? smoothstep(shadeCone.x, shadeCone.y, dot(normalize(-d), shadeDir)) : 1.0;
  return flameC[i] * k * max(0.0, d.z) / pow(dot(d, d), 1.5);
}
void main() {
  float lean = smoothstep(-0.7, 0.7, vK);
  float a = mix(texture(roman, vR, -0.6).r, texture(italic, vI, -0.6).r, lean);
  float far = abs(vX);
  a *= show * mix((1.0 - 0.5 * far * far) * smoothstep(1.0, 0.8, far), 1.0, chosen); // (the row goes off into the dark either side)
  if (a < 0.004) discard;
  vec3 c = ink;
  if (lit > 0.0) {
    vec3 e = from(0) + from(1);
    c *= mix(vec3(1.0), pow(0.62 + 0.8 * e / (e + 0.35), vec3(0.4545)), lit);
  }
  outColor = vec4(c, a);
}`;

const pen = document.createElement('canvas').getContext('2d');

export class Titles {
  constructor(app) {
    this.app = app;
    this.group = new THREE.Group();
    this.group.renderOrder = -5;
    this.list = [];
    this.look = LOOK;
    this.shared = {
      view: { value: new THREE.Vector2() },
      line: { value: 0 },
      ink: { value: new THREE.Color() },
      room: { value: new THREE.Vector4() },
      lit: { value: 0 },
      flameP: roomLight.flameP,
      flameC: roomLight.flameC,
      shadeDir: roomLight.shadeDir,
      shadeCone: roomLight.shadeCone,
    };
    this.away = 0; // 0 on the shelf … 1 gone, while you read
    this.awayV = { v: 0 };
    this.fresh = 1; // a new set comes in
    this.p = -1;
  }

  /** The titles of the shelf you are at, in order. */
  set(metas) {
    const old = new Map(this.list.map((t) => [t.id, t]));
    let same = metas.length === this.list.length;
    this.list = metas.map((m, i) => {
      const t = old.get(m.id);
      if (t && t.text === m.title) {
        old.delete(m.id);
        if (this.list[i] !== t) same = false;
        return t;
      }
      same = false;
      return { id: m.id, text: m.title, w: null, mesh: null, tex: [null, null] };
    });
    for (const t of old.values()) this.drop(t);
    if (!same) this.fresh = Math.max(this.fresh, 0.999);
    this.p = -1;
    this.measure();
  }

  /** How large they can be and where they stand: between the bar and the books, wherever those are on this screen. */
  layout() {
    const { width: W, height: H, shelf } = this.app;
    if (!shelf) return;
    const top = shelf.headroom();
    const bar = 16 + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--t')) || 0);
    const em = Math.round(clamp(Math.min(W * 0.1, (top - bar) * 0.6), 34, 132));
    this.shared.view.value.set(W / 2, H / 2);
    this.shared.line.value = Math.round(top - 18 - em * 0.24 - Math.max(0, top - 190) * 0.12);
    const z = SHELF_Z - 4;
    this.shared.room.value.set(this.app.cameraBase.x, this.app.cameraBase.y, z, this.app.worldPerPx(z));
    if (em !== this.em) {
      this.em = em;
      for (const t of this.list) this.drop(t);
      this.measure();
    }
    this.p = -1;
  }

  measure() {
    if (!this.em) return;
    const { em } = this;
    const most = this.app.width * 0.92; // (so that its neighbours still show)
    for (const t of this.list) {
      if (t.w && t.em === em) continue;
      t.em = em;
      let text = t.text;
      const wide = (style, s) => {
        pen.font = `${style} 400 100px ${FACES}`;
        return (pen.measureText(s).width * em) / 100;
      };
      while (text.length > 12 && wide('normal', text) * 0.5 > most) text = text.slice(0, Math.floor(text.length * 0.92)).replace(/[\s,;:.–—-]+$/, '') + '…';
      t.set = text;
      t.w = [wide('normal', text), wide('italic', text)];
      t.at = null; // where each letter begins: measured when it is drawn
      t.front = Math.min(1, most / t.w[0]);
      t.side = Math.min(this.look.side, t.front * 0.94);
    }
  }

  /** One title as a picture: 0 upright, 1 italic. */
  draw(t, k) {
    const { em, look } = this;
    const res = this.app.renderer.getPixelRatio() * look.over * (k ? Math.min(0.8, t.side * 1.25) : t.front);
    const pad = PAD * em;
    const c = document.createElement('canvas');
    c.width = Math.min(this.app.renderer.capabilities.maxTextureSize, Math.ceil((t.w[k] + 2 * pad) * res));
    c.height = Math.ceil((UP + DOWN) * em * res);
    const x = c.getContext('2d');
    x.fillStyle = '#000';
    x.fillRect(0, 0, c.width, c.height);
    x.fillStyle = '#fff';
    x.font = `${STYLES[k]} 400 ${em * res}px ${FACES}`;
    x.fillText(t.set, pad * res, UP * em * res);
    const tex = new THREE.CanvasTexture(c);
    tex.format = THREE.RedFormat;
    tex.anisotropy = this.app.maxAniso;
    tex.card = [c.width / res, c.height / res, pad, c.height / res - UP * em];
    return tex;
  }

  /** … and the strip that carries it, a piece to every letter. */
  make(t) {
    const { em } = this;
    const letters = [...t.set];
    const n = letters.length;
    const at = STYLES.map((style) => {
      pen.font = `${style} 400 100px ${FACES}`;
      let s = '';
      return [0, ...letters.map((l) => (pen.measureText((s += l)).width * em) / 100)];
    });
    t.at = at;
    const letter = [];
    const edge = [];
    const index = [];
    const put = (r, i, k) => {
      for (const y of [-DOWN * em, UP * em]) {
        letter.push(r, i, k);
        edge.push(y);
      }
      const j = edge.length;
      if (j > 2) index.push(j - 4, j - 2, j - 3, j - 3, j - 2, j - 1);
    };
    put(-PAD * em, -PAD * em, -1);
    for (let k = 0; k <= n; k++) put(at[0][k], at[1][k], k);
    put(at[0][n] + PAD * em, at[1][n] + PAD * em, n + 1);
    const g = new THREE.BufferGeometry();
    g.setAttribute('letter', new THREE.Float32BufferAttribute(letter, 3));
    g.setAttribute('edge', new THREE.Float32BufferAttribute(edge, 1));
    g.setIndex(index);
    const v = () => ({ value: new THREE.Vector4() });
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: VERT,
      fragmentShader: FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: { ...this.shared, run: v(), fold: v(), cardR: v(), cardI: v(), roman: { value: null }, italic: { value: null }, chosen: { value: 0 }, show: { value: 0 } },
    });
    t.mesh = new THREE.Mesh(g, mat);
    t.mesh.frustumCulled = false;
    t.mesh.renderOrder = -5;
    this.group.add(t.mesh);
  }

  drop(t) {
    if (t.mesh) {
      this.group.remove(t.mesh);
      t.mesh.geometry.dispose();
      t.mesh.material.dispose();
      t.mesh = null;
    }
    t.tex.forEach((x) => disposeTexture(x));
    t.tex = [null, null];
  }

  /** Follow the shelf (p: where it stands, in books). True while there is something to draw. */
  update(dt, p) {
    const { app, list, look } = this;
    const reading = app.reader.isOpen && app.reader.phase !== 'closing';
    let busy = false;
    const was = this.away;
    if (this.away !== (reading ? 1 : 0)) {
      this.away = dt > 0 ? smoothDamp(this.away, reading ? 1 : 0, this.awayV, reading ? 0.2 : 0.26, dt) : reading ? 1 : 0;
      if (Math.abs(this.away - (reading ? 1 : 0)) < 0.002) this.away = reading ? 1 : 0;
    }
    if (this.fresh > 0) {
      this.fresh = Math.max(0, this.fresh - dt * 4.5);
      busy = true;
    }
    this.group.visible = this.away < 0.995 && list.length > 0;
    if (!this.group.visible) return was !== this.away;
    const ink = app.palette.fg;
    if (!ink.equals(this.inkWas || (this.inkWas = new THREE.Color(-1, 0, 0)))) {
      this.inkWas.copy(ink);
      this.shared.ink.value.copy(ink).convertLinearToSRGB();
      busy = true;
    }
    // light letters are lit by the lamps; dark ones, by day, are just dark
    const light = ink.r + ink.g + ink.b > 1.5;
    this.shared.lit.value = app.palette.night ? 1 : 0;
    const pale = look.pale[light ? 1 : 0];
    const n = list.length;
    const at = clamp(p, 0, n - 1);
    let made = 0;
    if (at === this.p && was === this.away && !busy && !this.waiting) return false;
    this.p = at;
    this.waiting = false;
    const i0 = Math.min(n - 1, Math.floor(at));
    const from = Math.max(0, i0 - KEEP);
    const to = Math.min(n - 1, i0 + KEEP + 1);
    // how large each is now, and so how much of the line it takes
    const { em } = this;
    for (let i = from; i <= to; i++) {
      const t = list[i];
      t.f = smoothstep(0, 1, clamp(1 - Math.abs(i - at), 0, 1));
      t.size = lerp(t.side, t.front, t.f);
      // its letters stand up one after the other, the one nearest the front first
      t.up = smoothstep(0.22, 0.86, t.f);
      t.long = lerp(t.w[1], t.w[0], t.up) * t.size;
    }
    const step = (a, b) => a.long / 2 + b.long / 2 + look.gap * em * (a.size + b.size) * 0.5;
    const next = list[Math.min(n - 1, i0 + 1)];
    let u = i0 < n - 1 ? -step(list[i0], next) * (at - i0) : 0;
    const spots = new Map([[i0, u]]);
    for (let i = i0 + 1, x = u; i <= to; i++) spots.set(i, (x += step(list[i - 1], list[i])));
    for (let i = i0 - 1, x = u; i >= from; i--) spots.set(i, (x -= step(list[i], list[i + 1])));
    const edge = app.width / 2;
    const deep = this.depth();
    // (the nearest first: they are drawn a few at a time while the shelf runs)
    const order = [...spots.keys()].sort((a, b) => Math.abs(a - at) - Math.abs(b - at));
    for (const i of order) {
      const t = list[i];
      const c = spots.get(i);
      const seen = Math.abs(c) - t.long / 2 < edge;
      if (!seen) {
        if (t.mesh) t.mesh.visible = false;
        continue;
      }
      for (const k of [0, 1]) {
        if (t.tex[k] || (k ? t.up === 1 : t.up === 0 && Math.abs(i - at) > 1.4)) continue;
        if (made >= PER_FRAME && dt > 0) {
          this.waiting = true;
          continue;
        }
        t.tex[k] = this.draw(t, k);
        made++;
      }
      const have = t.tex[0] && t.tex[1] ? null : t.tex[0] || t.tex[1];
      if (!t.tex[0] && !t.tex[1]) continue;
      if (!t.mesh) this.make(t);
      const q = t.mesh.material.uniforms;
      q.roman.value = have || t.tex[0];
      q.italic.value = have || t.tex[1];
      q.cardR.value.set(...q.roman.value.card);
      q.cardI.value.set(...q.italic.value.card);
      const way = i - at >= 0 ? 1 : -1;
      const count = t.at[0].length - 1;
      const upright = have ? (t.tex[0] ? 1 : 0) : t.up;
      const k = way > 0 ? upright * (count + 4) - 2 : (1 - upright) * (count + 4) - 2; // (off either end: all of one kind)
      const spot = (A) => {
        const j = clamp(k, 0, count);
        const j0 = Math.min(count - 1, Math.floor(j));
        return lerp(A[j0], A[j0 + 1], j - j0);
      };
      q.fold.value.set(k, spot(t.at[0]), spot(t.at[1]), way);
      // a book opens: the row parts, its own title goes up
      const side = Math.sign(c) * (1 - t.f);
      const g = this.away;
      const size = t.size * (1 - 0.5 * g * t.f);
      q.run.value.set(c - (t.long * size) / t.size / 2 + side * g * app.width * 0.35, size, g * t.f * em * 0.9 + this.fresh * -0.12 * em, deep);
      q.show.value = lerp(pale, 1, t.f) * (1 - this.fresh) * (1 - smoothstep(0.1, t.f > 0.5 ? 0.95 : 0.7, g));
      q.chosen.value = t.f;
      t.mesh.visible = q.show.value > 0.004;
    }
    for (let i = 0; i < n; i++) if ((i < from || i > to) && (list[i].mesh || list[i].tex[0] || list[i].tex[1])) this.drop(list[i]);
    return busy || made > 0 || this.waiting || was !== this.away;
  }

  /** Where they stand in the room, for what passes in front of them: behind every book on the shelf. */
  depth() {
    return _v.set(0, 0, SHELF_Z - 16).project(this.app.camera).z;
  }
}
const _v = new THREE.Vector3();
