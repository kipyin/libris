// An open book's own panel: a search through its words, its contents, small pictures of its pages, and your notes in it.
// And two small things over the page: the finds to step through, and what can be done with words picked up.
import { ICON, nameIt } from './icons.js';
import { clamp } from './anim.js';
import { MARKER_COLORS, TOOL_KIND, drawStroke, inkSettings } from './ink.js';
import * as store from './store.js';
import { firstInside, pageOf } from './leaves.js';
import { $, esc, field, typing } from './ui-common.js';
import { wordsUnder } from './words.js';

const AT_ONCE = 120; // rows of finds laid out at a time

export class BookUI {
  initBook() {
    $('find-btn').addEventListener('click', () => this.openSearch());
    $('find-prev').addEventListener('click', () => this.app.reader.nextFind(-1));
    $('find-next').addEventListener('click', () => this.app.reader.nextFind(1));
    $('find-end').addEventListener('click', () => this.app.reader.endSearch());
    $('find-what').addEventListener('click', () => this.openSearch());
    $('picked').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      const r = this.app.reader;
      if (!b || !r.picked) return;
      if (b.dataset.mark) return r.markPicked(b.dataset.mark);
      const text = r.pickedText();
      if (b.dataset.act === 'find') {
        r.dropPicked();
        return this.openSearch(text);
      }
      this.copyPicked();
    });
  }

  copyPicked() {
    const r = this.app.reader;
    this.copy(r.pickedText()).then((ok) => ok && r.dropPicked());
  }

  async copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      this.toast('Copied', 1200);
      return true;
    } catch {
      this.toast('Could not copy', 2400);
      return false;
    }
  }

  /** The loupe: through the open book, or on the shelf through all of them. */
  openSearch(q = null) {
    const r = this.app.reader;
    if (!r.isOpen) {
      if (this.panelMode !== 'index') this.openIndex();
      $('f-books').focus();
      return;
    }
    if (this.panelMode !== 'book') this.openBook(null, true);
    const f = $('f-q');
    if (q != null) {
      f.value = q;
      this.runSearch();
    }
    f.focus();
    f.select();
  }

  // ------------------------------------------------------------------ the panel
  /** This book: its contents, pages and your notes; `finding`: at what was looked for last. */
  openBook(tab = null, finding = false) {
    const { app } = this;
    const r = app.reader;
    const { meta } = r;
    const outline = (r.outline || meta.outline || []).slice(0, 400);
    const page = r.pageHere();
    let here = -1;
    outline.forEach((o, i) => o.page && o.page <= page + (r.solo ? 0 : 1) && (here = i));
    const t = (key, icon, name) => `<button type="button" role="tab" data-tab="${key}" aria-label="${name}" title="${name}">${ICON[icon]}</button>`;
    const body = this.openPanel(
      'book',
      '',
      `<div class="meter" id="f-way" hidden><i></i></div>
       <div id="f-finds" hidden></div>
       <div id="f-rest">
         <div class="seg" role="tablist">${outline.length ? t('contents', 'index', 'Contents') : ''}${t('pages', 'pages', 'Pages')}${t('notes', 'mark', 'Your notes')}<button type="button" data-act="all" aria-label="All books" title="All books">${ICON.shelf}</button></div>
         <div data-pane="contents"><ul class="rows">${outline.map((o, i) => `<li><button type="button" class="d${Math.min(3, o.depth)}${i === here ? ' here' : ''}" data-page="${o.page || ''}"><span>${esc(o.title)}</span><span class="n">${o.page ? r.pageName(o.page) : ''}</span></button></li>`).join('')}</ul></div>
         <div data-pane="pages"><div class="thumbs" style="--shape:${(r.d.Wp / r.d.Hp).toFixed(4)}"></div></div>
         <div data-pane="notes"></div>
       </div>`,
      field('f-q', 'Search in this book', finding && r.search ? r.search.q : ''),
    );
    this.panel.setAttribute('aria-label', meta.title);
    const f = $('f-q');
    let wait = 0;
    f.addEventListener('input', () => {
      clearTimeout(wait);
      wait = setTimeout(() => this.runSearch(), 90);
    });
    typing(f, () => {
      clearTimeout(wait);
      this.runSearch();
      const s = r.search;
      if (!s || !s.hits.length) return;
      this.closePanel();
      r.goToFind(s.at < 0 ? r.findHere() : s.at + 1);
    });
    body.querySelector('[data-act="all"]').addEventListener('click', () => this.openIndex());
    body.addEventListener('click', this.goInBook ??= (e) => {
      if (this.panelMode !== 'book') return;
      const b = e.target.closest('[data-page], [data-find]');
      if (!b) return;
      if (b.dataset.find) {
        this.closePanel();
        app.reader.goToFind(+b.dataset.find);
        return;
      }
      const p = parseInt(b.dataset.page, 10);
      if (!p) return;
      this.closePanel();
      app.reader.goToPage(p);
    });
    const made = {};
    if (tab === 'contents' && !outline.length) tab = 'pages';
    const first = tab || (outline.length ? this.bookTab : this.bookTab === 'notes' ? 'notes' : 'pages') || 'contents';
    this.tabs(body, first, (k) => {
      if (k !== 'pages' || outline.length) this.bookTab = k;
      if (!made[k]) {
        made[k] = true;
        if (k === 'pages') this.fillPages(body.querySelector('.thumbs'));
        if (k === 'notes') this.fillNotes(body.querySelector('[data-pane="notes"]'));
      }
      const at = body.querySelector(`[data-pane="${k}"] .here`);
      if (at) at.scrollIntoView({ block: 'center' });
    });
    if (finding && r.search) this.runSearch();
    this.syncFinder();
  }

  // ------------------------------------------------------------------ the search
  runSearch() {
    const r = this.app.reader;
    const f = $('f-q');
    if (!f || !r.text) return;
    const q = f.value.trim();
    if (q) r.lookFor(q, r.search && r.search.q === q);
    else r.endSearch();
    this.showFinds();
  }

  /** The finds, each in the words around it; the list opens at your place. */
  showFinds(keep = false) {
    const r = this.app.reader;
    const box = $('f-finds');
    if (!box) return;
    const { search: s, text } = r;
    $('f-rest').hidden = !!s;
    box.hidden = !s;
    const n = this.panel.querySelector('.find .n');
    n.textContent = s && (s.hits.length || text.ready) ? s.hits.length : '';
    const way = $('f-way');
    way.hidden = !s || text.ready;
    way.firstElementChild.style.width = `${(100 * text.done) / r.meta.pages}%`;
    if (!s) return;
    if (!s.hits.length) {
      box.innerHTML = text.ready && text.empty ? '<p class="quiet">This scan has pictures of its pages, but no words to search.</p>' : '';
      return;
    }
    const row = (h, i) => {
      const [a, b, c] = text.around(h);
      return `<li><button type="button" data-find="${i}"${i === s.at ? ' class="here"' : ''}><span class="w">${a ? '… ' : ''}${esc(a)}<b>${esc(b)}</b>${esc(c)}</span><span class="n">${esc(r.pageName(h.n))}</span></button></li>`;
    };
    const from = keep && this.findsFrom != null ? this.findsFrom : Math.max(0, (s.at >= 0 ? s.at : r.findHere()) - 30);
    this.findsFrom = from;
    let to = Math.min(s.hits.length, from + AT_ONCE);
    const rows = (a, b) => s.hits.slice(a, b).map((h, k) => row(h, a + k)).join('');
    const top = this.panelBody.scrollTop;
    box.innerHTML = `${from ? `<button type="button" class="btn more" aria-label="The ones before">${ICON.up}</button>` : ''}<ul class="rows finds">${rows(from, to)}</ul><i class="end"></i>`;
    const list = box.querySelector('ul');
    const before = box.querySelector('.more');
    if (before)
      before.addEventListener('click', (e) => {
        e.stopPropagation();
        before.remove();
        const h = list.scrollHeight;
        list.insertAdjacentHTML('afterbegin', rows(0, from));
        this.panelBody.scrollTop += list.scrollHeight - h;
      });
    this.findsMore && this.findsMore.disconnect();
    this.findsMore = new IntersectionObserver(
      (all) => {
        if (!all.some((x) => x.isIntersecting) || to >= s.hits.length) return;
        list.insertAdjacentHTML('beforeend', rows(to, to + AT_ONCE));
        to = Math.min(s.hits.length, to + AT_ONCE);
      },
      { root: this.panelBody, rootMargin: '400px' },
    );
    this.findsMore.observe(box.querySelector('.end'));
    if (keep) this.panelBody.scrollTop = top;
    else {
      const i = s.at >= 0 ? s.at : r.findHere();
      this.panelBody.scrollTop = 0;
      if (i > 2) list.querySelector(`[data-find="${i}"]`).scrollIntoView({ block: 'start' });
    }
  }

  /** More of the book has been read. */
  onText() {
    if (this.panelMode === 'book' && this.app.reader.search) this.showFinds(true);
    this.syncFinder();
  }

  /** The finds to step through, over the page while the panel is shut. */
  syncFinder() {
    const r = this.app.reader;
    const s = r.isOpen && r.phase !== 'closing' ? r.search : null;
    const on = !!(s && this.panelMode !== 'book');
    $('finder').hidden = !on;
    $('bar-name').hidden = on || !$('bar-name').textContent;
    if (!on) return;
    $('find-what').innerHTML = `<span>${esc(s.q)}</span><small>${s.at >= 0 ? `${s.at + 1} / ` : ''}${s.hits.length}</small>`;
    nameIt($('find-what'), `${s.q}: ${s.at >= 0 ? `${s.at + 1} of ` : ''}${s.hits.length}`);
    for (const id of ['find-prev', 'find-next']) $(id).disabled = !s.hits.length;
  }

  // ------------------------------------------------------------------ pages, by their looks
  fillPages(box) {
    const r = this.app.reader;
    const { visit } = r;
    const { from, pages } = r.d;
    const now = new Set(r.solo ? [r.pageHere()] : Object.values(r.spreadPages()));
    const parts = [];
    const flags = new Set((r.meta.bookmarks || []).map((s) => pageOf(from, pages, s)));
    for (let n = firstInside(from); n <= pages; n++) parts.push(`<button type="button" data-page="${n}"${now.has(n) ? ' class="here"' : ''} aria-label="Page ${esc(r.pageName(n))}"><i${flags.has(n) ? ' class="flagged"' : ''}></i>${esc(r.pageName(n))}</button>`);
    box.innerHTML = parts.join('');
    const seen = new Set();
    const eye = new IntersectionObserver(
      (all) => {
        if (r.visit !== visit || !box.isConnected) {
          eye.disconnect();
          r.forgetThumbs();
          return;
        }
        for (const x of all) {
          const n = +x.target.dataset.page;
          if (!x.isIntersecting) seen.delete(n);
          else {
            seen.add(n);
            r.thumb(n).then((url) => {
              if (!url) return;
              x.target.firstElementChild.style.backgroundImage = `url(${url})`;
              eye.unobserve(x.target);
            });
          }
        }
        r.forgetThumbs((n) => seen.has(n));
      },
      { root: this.panelBody, rootMargin: '250px' },
    );
    for (const b of box.children) eye.observe(b);
  }

  // ------------------------------------------------------------------ what you marked and wrote
  /** In the order of the pages: bookmarks (with a name, if you give them one), highlighted words, a look at what you wrote. */
  fillNotes(box) {
    const r = this.app.reader;
    const { meta, ink } = r;
    const outline = r.outline || meta.outline || [];
    const chapter = (p) => {
      let t = '';
      for (const o of outline) if (o.page && o.page <= p + 1) t = o.title;
      return t;
    };
    const rows = [];
    for (const s of meta.bookmarks || []) rows.push({ page: pageOf(r.d.from, meta.pages, s), flag: s });
    for (const page of ink.pagesWithMarks()) for (const g of notesOn(ink.marks.get(page), ink.aspect)) rows.push({ page, ...g });
    rows.sort((a, b) => a.page - b.page || (a.flag != null ? -1 : a.y ?? 0) - (b.flag != null ? -1 : b.y ?? 0));
    if (!rows.length) {
      box.innerHTML = `<div class="none" role="img" aria-label="No bookmarks or marks yet">${ICON.flag}${ICON.mark}</div>`;
      return;
    }
    box.innerHTML = `<div class="line" style="justify-content:flex-end" hidden><button type="button" class="ib" data-act="copy-notes" aria-label="Copy the highlighted words" title="Copy the highlighted words">${ICON.copy}</button></div>
      <ul class="rows notes">${rows
        .map((x, i) =>
          x.flag != null
            ? `<li class="flag"><i></i><input data-flag="${x.flag}" value="${esc((meta.flagNames || {})[x.flag] || '')}" placeholder="${esc(chapter(x.page) || 'Bookmark')}" aria-label="The bookmark's name" autocomplete="off" enterkeyhint="done"><button type="button" class="n" data-page="${x.page}" aria-label="Go to page ${esc(r.pageName(x.page))}">${esc(r.pageName(x.page))}</button></li>`
            : `<li><button type="button" data-page="${x.page}" data-note="${i}"${x.color ? ` style="--c:rgb(${x.color.join(',')})"` : ''}>${x.color ? '<span class="w lit"></span>' : '<canvas></canvas>'}<span class="n">${esc(r.pageName(x.page))}</span></button></li>`,
        )
        .join('')}</ul>`;
    const tools = box.firstElementChild;
    for (const b of box.querySelectorAll('[data-note]')) {
      const x = rows[+b.dataset.note];
      const el = b.firstElementChild;
      if (!x.color) {
        scrap(el, x, ink.aspect);
        continue;
      }
      const say = (t) => {
        x.text = x.strokes.map((s) => (s.t != null || !t ? s.t : wordsUnder(t, s))).filter(Boolean).join(' ').replace(/(\p{L})[-\u00ad¬] (?=\p{Ll})/gu, '$1');
        if (x.text) {
          el.innerHTML = `<mark>${esc(x.text)}</mark>`;
          tools.hidden = false;
          return;
        }
        // (no words there: a scan without any) — as it looks
        const c = document.createElement('canvas');
        el.replaceWith(c);
        scrap(c, x, ink.aspect);
      };
      if (x.strokes.every((s) => s.t != null)) say(null);
      else {
        const t = r.text.words(x.page, say);
        if (t) say(t);
        else if (!r.doc) say(null);
      }
    }
    tools.firstElementChild.addEventListener('click', () => {
      const lines = rows.filter((x) => x.text).map((x) => `${x.text} (${r.pageName(x.page)})`);
      this.copy(`${[meta.author, meta.title].filter(Boolean).join(', ')}\n\n${lines.join('\n\n')}`);
    });
    for (const f of box.querySelectorAll('[data-flag]')) {
      typing(f);
      f.addEventListener('change', () => {
        const names = { ...(meta.flagNames || {}) };
        const v = f.value.trim();
        if (v) names[f.dataset.flag] = v;
        else delete names[f.dataset.flag];
        meta.flagNames = names;
        store.putBook(meta).catch(() => {});
        r.syncFlags();
      });
    }
  }

  // ------------------------------------------------------------------ words picked up
  showPicked() {
    const el = $('picked');
    for (const b of el.querySelectorAll('[data-mark]')) {
      const c = inkSettings.markerColor(b.dataset.mark);
      b.firstElementChild.style.background = c.ui;
      nameIt(b, `Highlight, ${c.name.toLowerCase()}`);
    }
    this.closePopovers();
    el.hidden = false;
    this.placePicked();
  }

  hidePicked() {
    $('picked').hidden = true;
  }

  /** Over the words, or under them where there is no room. */
  placePicked() {
    const el = $('picked');
    if (el.hidden) return;
    const box = this.app.reader.pickedBox();
    if (!box) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const W = window.innerWidth;
    const H = window.innerHeight;
    const over = box.t - h - 22;
    const under = box.b + 26;
    el.style.left = `${Math.round(clamp((box.l + box.r) / 2 - w / 2, 8, W - w - 8))}px`;
    el.style.top = `${Math.round(over > 8 ? over : under + h < H - 8 ? under : clamp(over, 8, H - h - 8))}px`;
  }
}

// ------------------------------------------------------------------ a page's marks, sorted into notes
/**
 * What belongs together: a highlighter's strokes line after line, and what was written close by. → [{ strokes, y, color
 * (highlighted) or null (written), x0, x1, y0, y1 }], from the top of the page down.
 */
function notesOn(strokes, aspect) {
  const all = strokes
    .filter((s) => s.pts && s.pts.length > 1)
    .map((s) => {
      const b = { s, x0: 1, x1: 0, y0: 1, y1: 0, lit: (TOOL_KIND[s.tool] || 'marker') === 'marker' };
      for (let i = 0; i < s.pts.length; i += 2) {
        b.x0 = Math.min(b.x0, s.pts[i]);
        b.x1 = Math.max(b.x1, s.pts[i]);
        b.y0 = Math.min(b.y0, s.pts[i + 1]);
        b.y1 = Math.max(b.y1, s.pts[i + 1]);
      }
      const r = (s.w / 2) * aspect;
      b.y0 -= r;
      b.y1 += r;
      return b;
    })
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const out = [];
  const like = (a, b) => a && b && a.join() === b.join();
  for (const b of all) {
    const color = b.lit ? b.s.c || MARKER_COLORS[0].rgb : null;
    const near = out.find((g) =>
      b.lit
        ? like(g.color, color) && b.y0 - g.y1 < 0.45 * (b.y1 - b.y0) && b.s.pts.length > 0 && !(b.s.t != null && g.last.s.t != null && b.x0 > 0.45 && g.last.x1 < 0.6)
        : !g.color && b.y0 - g.y1 < 0.03 && b.x0 - g.x1 < 0.12 && g.x0 - b.x1 < 0.12,
    );
    if (!near) {
      out.push({ strokes: [b.s], color, y: b.y0, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, last: b });
      continue;
    }
    near.strokes.push(b.s);
    near.last = b;
    near.x0 = Math.min(near.x0, b.x0);
    near.x1 = Math.max(near.x1, b.x1);
    near.y0 = Math.min(near.y0, b.y0);
    near.y1 = Math.max(near.y1, b.y1);
  }
  return out;
}

/** A look at what was written: cut out of the page, on its own. */
function scrap(cv, note, aspect) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pad = 0.012;
  const x0 = Math.max(0, note.x0 - pad);
  const y0 = Math.max(0, note.y0 - pad * aspect);
  const w = Math.min(1, note.x1 + pad) - x0;
  const h = Math.min(1, note.y1 + pad * aspect) - y0;
  // (as large as on the page, but no larger than the row)
  const page = Math.min(560, 284 / w, 110 / (h / aspect));
  const W = page * dpr;
  cv.width = Math.max(1, Math.round(w * W));
  cv.height = Math.max(1, Math.round((h * W) / aspect));
  cv.style.width = `${cv.width / dpr}px`;
  cv.style.height = `${cv.height / dpr}px`;
  const c = cv.getContext('2d');
  c.fillStyle = '#eeedea';
  c.fillRect(0, 0, cv.width, cv.height);
  c.globalCompositeOperation = 'multiply';
  c.translate(-x0 * W, (-y0 * W) / aspect);
  for (const s of note.strokes) drawStroke(c, s, W, W / aspect);
}
