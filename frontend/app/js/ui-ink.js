// The tools in the tray, and what can be set about the one in hand: shown on a scrap of printed paper, in its own ink.
import { ICON } from './icons.js';
import { clamp } from './anim.js';
import { inkSettings, PEN_COLORS, MARKER_COLORS, PENCIL_COLORS, PENCIL_GRADES, RANGES, TOOL_KIND, makeStroke, drawStroke, pointFactors } from './ink.js';
import { $, choose, fill, slider } from './ui-common.js';
import { drawTool } from './ui-pictures.js';

const NAMES = { pen: 'Pen', pencil: 'Pencil', marker: 'Highlighter', eraser: 'Eraser' };
const HOLD = 420; // ms: this long on a tool opens its settings
const hexRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const css = (rgb, a = 1) => `rgba(${rgb.join(',')},${a})`;

export class InkUI {
  initInk() {
    this.tools = [...document.querySelectorAll('#tray [data-tool]')];
    for (const b of this.tools) {
      const { tool } = b.dataset;
      b.appendChild(document.createElement('canvas'));
      // a tap takes it up or puts it back; held (or right-clicked) it shows its settings
      let timer = 0;
      let held = false;
      b.addEventListener('pointerdown', () => {
        held = false;
        clearTimeout(timer);
        timer = setTimeout(() => {
          held = true;
          this.toolSettings(tool);
        }, HOLD);
      });
      for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, () => clearTimeout(timer));
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        clearTimeout(timer);
        held = true;
        this.toolSettings(tool);
      });
      b.addEventListener('click', () => {
        if (!held) this.toolTap(tool);
        held = false;
      });
    }
    $('tray-mini').appendChild(document.createElement('canvas'));
    $('tray-mini').addEventListener('click', () => this.pokeChrome(4200));

    const pop = $('ink-pop');
    pop.addEventListener('input', (e) => {
      const { k } = e.target.dataset;
      if (!k) return;
      inkSettings.set(this.inkTool, k, parseFloat(e.target.value));
      fill(e.target);
      this.drawInkPreview();
    });
    pop.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const { color, grade, tip, reset, lines } = b.dataset;
      if (lines) {
        inkSettings.set(this.inkTool, 'lines', inkSettings.get(this.inkTool).lines === false);
        this.buildInkPop();
      }
      if (color) inkSettings.set(this.inkTool, 'color', color);
      if (grade) inkSettings.set('pencil', 'grade', grade);
      if (tip) inkSettings.set(this.inkTool, 'tip', tip);
      if (reset) inkSettings.reset(this.inkTool);
      if (color || grade || tip || reset) this.buildInkPop();
    });
    pop.addEventListener('keydown', (e) => e.key !== 'Escape' && e.stopPropagation());
    inkSettings.onChange(() => this.inkTools());
    this.inkTools();
  }

  /** Each tool in its ink. */
  inkTools() {
    for (const b of this.tools) {
      const { tool } = b.dataset;
      const kind = TOOL_KIND[tool] || 'eraser';
      const name = this.inkName(tool);
      b.setAttribute('aria-label', name);
      b.title = `${name}: hold for its settings`;
      drawTool(b.firstChild, kind, this.inkRgb(tool));
    }
    this.syncMini();
  }

  inkRgb(tool) {
    if (tool === 'eraser') return [0, 0, 0];
    if (tool === 'pen') return inkSettings.penColor().rgb;
    if (tool === 'pencil') return inkSettings.pencilColor().rgb || inkSettings.pencilGrade().rgb;
    return hexRgb(inkSettings.markerColor(tool).ui);
  }

  inkName(tool) {
    if (tool === 'eraser') return NAMES.eraser;
    if (tool === 'pen') return `${NAMES.pen}, ${inkSettings.penColor().name.toLowerCase()}`;
    if (tool === 'pencil') return `${NAMES.pencil}, ${inkSettings.pencilColor().name.toLowerCase()}`;
    return `${NAMES.marker}, ${inkSettings.markerColor(tool).name.toLowerCase()}`;
  }

  syncTools(tool) {
    if (tool) this.body.dataset.tool = tool;
    else delete this.body.dataset.tool;
    for (const b of this.tools) b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
    this.syncMini();
  }

  /** The tool in hand, at the foot of the page while the tray is away. */
  syncMini() {
    const { tool } = this.body.dataset;
    if (tool) drawTool($('tray-mini').firstChild, TOOL_KIND[tool] || 'eraser', this.inkRgb(tool));
  }

  /** Tap: take a tool up or put it back. With settings open, a tap on another tool shows that one's. */
  toolTap(tool) {
    const r = this.app.reader;
    if (this.popped && this.popped.id === 'ink-pop') {
      if (this.inkTool === tool) this.toggleInkPop(false);
      else this.toolSettings(tool);
      return;
    }
    r.setTool(tool);
    this.pokeChrome();
    if (r.tool === tool) this.settingsHint();
  }

  /** Hold: take it up (if it isn't in hand) and open its settings. */
  toolSettings(tool) {
    const r = this.app.reader;
    if (r.tool !== tool) r.setTool(tool);
    this.toggleInkPop(true, tool);
  }

  /** Once: the tool bobs, to say there is more to it. */
  settingsHint() {
    try {
      if (localStorage.getItem('folio.hint.ink')) return;
      localStorage.setItem('folio.hint.ink', '1');
    } catch {
      return;
    }
    const b = this.tools.find((x) => x.dataset.tool === this.app.reader.tool);
    if (!b) return;
    b.classList.add('pulse');
    setTimeout(() => b.classList.remove('pulse'), 2300);
  }

  toggleInkPop(force, tool = this.inkTool) {
    if (force !== false && !tool) return;
    this.inkTool = tool;
    if (!this.pop('ink-pop', force, `rb-${tool}`)) return;
    this.buildInkPop();
  }

  buildInkPop() {
    const tool = this.inkTool;
    const kind = TOOL_KIND[tool] || 'eraser';
    const st = inkSettings.get(tool);
    const rng = RANGES[kind];
    const lead = inkSettings.pencilGrade();
    const colours = kind === 'pen' ? PEN_COLORS : kind === 'pencil' ? PENCIL_COLORS : kind === 'marker' ? MARKER_COLORS : [];
    const rgb = this.inkRgb(tool);
    const pop = $('ink-pop');
    pop.setAttribute('aria-label', NAMES[kind]);
    const reset = `<button type="button" class="ib" data-reset="1" aria-label="As it came" title="As it came" style="min-width:40px;height:40px">${ICON.reset}</button>`;
    pop.innerHTML = [
      '<canvas id="ip-preview" aria-hidden="true"></canvas>',
      colours.length
        ? `<div class="inks" role="radiogroup" aria-label="Colour">${colours
            .map((c) => `<button type="button" class="dot" role="radio" data-color="${c.id}" aria-checked="${c.id === st.color}" aria-label="${c.name}" title="${c.name}" style="background:${c.ui && kind === 'marker' ? c.ui : css(c.rgb || lead.rgb.map((v) => Math.round(v + (255 - v) * 0.18)))}"></button>`)
            .join('')}${reset}</div>`
        : '',
      kind === 'pencil'
        ? `<div class="leads" role="radiogroup" aria-label="Lead">${PENCIL_GRADES.map((g) => `<button type="button" role="radio" data-grade="${g.id}" aria-checked="${g.id === st.grade}" aria-label="${g.name}" title="${g.name}"><canvas></canvas>${g.id}</button>`).join('')}</div>`
        : '',
      slider({ k: 'size', min: rng.size[0], max: rng.size[1], step: 0.05, value: st.size, name: 'Thickness', cls: 'wedge' }).replace(/<\/div>$/, kind === 'eraser' ? `${reset}</div>` : '</div>'),
      rng.opacity ? slider({ k: 'opacity', min: rng.opacity[0], max: rng.opacity[1], step: 0.05, value: st.opacity, name: 'Strength', style: `--tr:linear-gradient(90deg,${css(rgb, 0.25)},${css(rgb)})` }) : '',
      kind !== 'eraser' ? slider({ k: 'pressure', min: 0, max: 1, step: 0.05, value: st.pressure, name: 'How much it follows your pressure', from: 'press' }) : '',
      kind !== 'eraser' ? slider({ k: 'smooth', min: 0, max: 1, step: 0.05, value: st.smooth, name: 'Steadiness', from: 'steady' }) : '',
      kind === 'marker'
        ? `<div class="line"><div class="seg" role="radiogroup" aria-label="Tip" style="width:112px"><button type="button" role="radio" data-tip="chisel" aria-label="Chisel tip" title="Chisel tip">${ICON.chisel}</button><button type="button" role="radio" data-tip="round" aria-label="Round tip" title="Round tip">${ICON.round}</button></div><button type="button" class="ib toggle" data-lines="1" aria-pressed="${st.lines !== false}" aria-label="Keep to the lines of text" title="Keep to the lines of text">${ICON.lines}</button></div>`
        : '',
    ].join('');
    choose(pop, 'tip', st.tip);
    // each lead, as it writes
    const grade = st.grade;
    for (const b of pop.querySelectorAll('[data-grade]')) {
      const was = inkSettings.v.pencil.grade;
      inkSettings.v.pencil.grade = b.dataset.grade;
      this.scribble(b.firstChild, 'pencil', 0.5);
      inkSettings.v.pencil.grade = was ?? grade;
    }
    this.drawInkPreview();
    this.placePop();
  }

  drawInkPreview() {
    const cv = $('ip-preview');
    if (cv) this.scribble(cv, this.inkTool, 0.42, true);
  }

  /** A line of a tool on a scrap of paper, about as large as it will be on the page (which is `share` of the screen wide). */
  scribble(cv, tool, share, print = false) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = (cv.width = Math.round((cv.clientWidth || 300) * dpr));
    const H = (cv.height = Math.round((cv.clientHeight || 40) * dpr));
    const x = cv.getContext('2d');
    x.fillStyle = '#eeedea';
    x.fillRect(0, 0, W, H);
    const kind = TOOL_KIND[tool] || 'eraser';
    const page = Math.min(700, window.innerWidth * share) * dpr;
    const lh = 0.0118 * page * 1.62;
    if (print) {
      // a few lines of words, to see the ink over print
      x.font = `${(0.0225 * page).toFixed(1)}px "Folio Serif", Georgia, serif`;
      x.fillStyle = 'rgba(38,34,30,0.82)';
      x.textBaseline = 'middle';
      const LINES = ['μῆνιν ἄειδε θεὰ Πηληϊάδεω Ἀχιλῆος', 'οὐλομένην, ἣ μυρί’ Ἀχαιοῖς ἄλγε’ ἔθηκε,', 'πολλὰς δ’ ἰφθίμους ψυχὰς Ἄϊδι προΐαψεν'];
      LINES.forEach((t, i) => x.fillText(t, W * 0.045, H / 2 + (i - 1) * lh * 1.7));
    }
    if (kind === 'eraser') {
      x.strokeStyle = 'rgba(25,23,21,0.7)';
      x.fillStyle = 'rgba(255,255,255,0.72)';
      x.lineWidth = 1.5 * dpr;
      x.beginPath();
      x.arc(W / 2, H / 2, Math.min(H * 0.46, 0.018 * inkSettings.get('eraser').size * page), 0, Math.PI * 2);
      x.fill();
      x.stroke();
      return;
    }
    const s = makeStroke(tool);
    const sens = inkSettings.get(tool).pressure;
    const turns = print ? 3.2 : 5;
    for (let i = 0; i <= 110; i++) {
      const t = i / 110;
      const px = W * (0.07 + 0.86 * t);
      const py = kind === 'marker' ? H / 2 + Math.sin(t * 7) * lh * 0.05 : H * (0.5 + 0.25 * Math.sin(t * Math.PI * turns));
      // as a Pencil writes: light in, firm through the middle, lifting off
      const f = pointFactors(tool, 0.06 + 0.5 * Math.sin(Math.PI * clamp(t * 1.15, 0, 1)), sens);
      s.pts.push(px / page, py / page);
      s.wf.push(f.wf);
      if (s.gf) s.gf.push(f.gf);
    }
    x.save();
    if (kind !== 'pen') x.globalCompositeOperation = 'multiply';
    drawStroke(x, s, page, page);
    x.restore();
  }
}
