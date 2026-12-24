// The page's own colours behind and around the books: the theme's by day, and in the evening what a lamp leaves of them,
// with the text turning light. They are eased here rather than by CSS because the canvas draws on the same background
// (stage.js, the open book's table) and has to know it exactly.

import * as THREE from 'three';
import { themePalette } from './textures.js';

/** What a wall can be painted: plaster, black, or the colour of the book you are at (its cloth, deepened). */
export const WALLS = [
  { key: 'light', label: 'Plaster', bg: '#e6e3db', fg: '#1a1917' },
  { key: 'dark', label: 'Black', bg: '#000000', fg: '#f4f4f0' },
  { key: 'color', label: 'The colour of the book', bg: null },
];
const wall = (key) => WALLS.find((w) => w.key === key && w.bg) || WALLS[0];
const CREAM = new THREE.Color('#f3e8d3');
const hex = (c) => '#' + c.getHexString();

export class Palette {
  constructor() {
    this.paint = new THREE.Color(WALLS[0].bg); // what the ground and the walls are painted
    this.bg = this.paint.clone(); // … as it looks in the light there is: the page's background
    this.ink = new THREE.Color(WALLS[0].fg);
    this.fg = this.ink.clone();
    this.toPaint = this.paint.clone();
    this.toInk = this.ink.clone();
    this.shown = '';
    this.at = 1;
    this._t = new THREE.Color();
  }

  /** A theme, or the colours of a book ('color'). */
  set(theme, look, now = false) {
    this.theme = theme;
    const T = theme === 'color' && look ? themePalette(look) : wall(theme);
    this.toPaint.set(T.bg);
    this.toInk.set(T.fg);
    if (now) {
      this.paint.copy(this.toPaint);
      this.fg.copy(this.toInk);
      this.at = 0;
    }
  }

  /** For a ground laid over the page (stage.js, the table): its paint, and the page's background as the screen has it. */
  under(u) {
    const { paint, bg } = this;
    u.paint.value.set(paint.r, paint.g, paint.b);
    this._t.copy(bg).convertLinearToSRGB();
    u.under.value.set(this._t.r, this._t.g, this._t.b);
    u.black.value = this.theme === 'dark' ? 1 : 0; // (a black ground shows nothing by day)
  }

  /** Ease toward the theme and the evening (Lighting.evening: what's left of the light). True while it moves. */
  update(dt, evening) {
    const k = 1 - Math.exp(-dt * 7);
    const near = (a, b) => Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b) < 0.0015;
    if (near(this.paint, this.toPaint)) this.paint.copy(this.toPaint);
    else this.paint.lerp(this.toPaint, k);
    this.bg.copy(this.paint).multiply(evening);
    // dark text while the page is light enough for it
    const lum = 0.2126 * this.bg.r + 0.7152 * this.bg.g + 0.0722 * this.bg.b;
    const dark = this.toInk.r + this.toInk.g + this.toInk.b < 0.9;
    this.night = dark && lum < (this.night ? 0.24 : 0.2);
    const want = this.night ? CREAM : this.toInk;
    if (near(this.fg, want)) this.fg.copy(want);
    else this.fg.lerp(want, 1 - Math.exp(-dt * 12));
    const bg = hex(this.bg);
    const fg = hex(this.fg);
    const now = bg + fg + (this.night ? 'n' : '');
    if (now === this.shown) return false;
    this.shown = now;
    const { body } = document;
    body.style.setProperty('--bg', bg);
    body.style.setProperty('--fg', fg);
    if (this.night) body.dataset.night = '';
    else delete body.dataset.night;
    this.bg.set(bg); // (exactly as the page shows it)
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = bg;
    return true;
  }
}
