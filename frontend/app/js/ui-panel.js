// The panel: every book, one book, one of your shelves, the settings. What a book is made of is shown as swatches of the
// real thing and as this very book's covers and spines.
import { ICON, nameIt } from './icons.js';
import { sectionsOf } from './arrange.js';
import { fromOf, pageOf, readTo } from './leaves.js';
import { BINDINGS, bindingKind, defaultBinding, setDefaultBinding } from './binding.js';
import { GSM_RANGE, PAPER_ORDER, PAPER_TYPES, fullSettings } from './paper.js';
import { SPINES } from './stamping.js';
import * as store from './store.js';
import { CLOTHS, CLOTH_NAMES } from './textures.js';
import { flagsOf } from './markers.js';
import { Numbers, fold } from './text.js';
import { $, choose, esc, field, fill, slider, typing } from './ui-common.js';
import { coverPic, spinePic, spineSize, tile } from './ui-pictures.js';

const bytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(n > 1e7 ? 0 : 1)} MB` : `${Math.max(1, Math.round((n || 0) / 1e3))} KB`);
const byTitle = (a, b) => (a.title || '').localeCompare(b.title || '', undefined, { sensitivity: 'base', numeric: true });
const books = (n) => `${n} ${n === 1 ? 'book' : 'books'}`;
const read = (m) => (m.pages ? Math.min(100, Math.round((100 * readTo(m)) / m.pages)) : 0);

/** A bin that asks before it acts: ✓ does it, × doesn't. */
const binRow = (act, name, sure) => `<div class="confirm" data-ask="${act}">
  <button type="button" class="btn" data-act="${act}" aria-label="${name}" title="${name}">${ICON.trash}</button>
  <button type="button" class="btn red" data-act="${act}-yes" aria-label="${sure}" title="${sure}" hidden>${ICON.trash}${ICON.check}</button>
  <button type="button" class="btn" data-act="${act}-no" aria-label="Keep it" hidden>${ICON.close}</button></div>`;
function ask(body, act, go) {
  const row = body.querySelector(`[data-ask="${act}"]`);
  const [bin, yes, no] = row.children;
  const open = (on) => {
    bin.hidden = on;
    yes.hidden = no.hidden = !on;
  };
  bin.addEventListener('click', () => open(true));
  no.addEventListener('click', () => open(false));
  yes.addEventListener('click', go);
}

export class PanelUI {
  initPanel() {
    const toggle = (id, mode, open) => $(id).addEventListener('click', () => (this.panelMode === mode ? this.closePanel() : open()));
    $('now-btn').addEventListener('click', () => {
      if (this.panelMode === 'index' || this.panelMode === 'book') this.closePanel();
      else if (this.reading) this.openBook();
      else this.openIndex();
    });
    toggle('details-btn', 'details', () => this.openDetails(this.app.currentMeta()));
    toggle('settings-btn', 'settings', () => this.openSettings());
    $('panel-close').addEventListener('click', () => this.closePanel());
    // (a book's own head scrolls away: then its name stands beside the ×, on a strip of its own)
    this.panelBody.addEventListener('scroll', () => this.panel.toggleAttribute('data-scrolled', this.panelBody.scrollTop > 12), { passive: true });
    this.panel.addEventListener('keydown', (e) => e.key !== 'Escape' && e.target.matches('input, select') && e.stopPropagation());
  }

  openPanel(mode, name, html, tools = '') {
    this.closePopovers();
    this.panelMode = mode;
    this.panel.dataset.side = mode === 'index' || mode === 'book' ? 'left' : 'right';
    this.panel.setAttribute('aria-label', name || 'About this book');
    this.panel.toggleAttribute('data-bare', !name && !tools);
    $('panel-name').hidden = tools.includes('class="find"');
    $('panel-name').textContent = name;
    $('panel-tools').innerHTML = tools;
    this.panelBody.innerHTML = html;
    this.panel.hidden = false;
    this.panelBody.scrollTop = 0;
    this.panel.removeAttribute('data-scrolled');
    for (const [id, m] of [['now-btn', 'index'], ['now-btn', 'book'], ['details-btn', 'details'], ['settings-btn', 'settings']]) if (id !== 'now-btn' || m === mode || m === 'index') $(id).setAttribute('aria-pressed', String(m === mode));
    return this.panelBody;
  }

  closePanel() {
    const was = this.panelMode;
    if (this.panel.contains(document.activeElement)) document.activeElement.blur(); // (a name being typed is kept)
    this.panel.hidden = true;
    this.panelMode = null;
    if (was === 'book') {
      this.app.reader.forgetThumbs();
      this.syncFinder();
    }
    for (const id of ['now-btn', 'details-btn', 'settings-btn']) $(id).setAttribute('aria-pressed', 'false');
  }

  // ------------------------------------------------------------------ every book
  /** Tap one to go to it. With the ticks: tap several (or tick them all), and the bin takes them. */
  openIndex() {
    const app = this.app;
    const metas = app.sortedMetas();
    const cur = app.currentMeta();
    const body = this.openPanel(
      'index',
      books(metas.length),
      `<div class="confirm" id="bulk-confirm" style="margin:4px 0 12px" hidden><button type="button" class="btn red" data-act="yes" aria-label="Delete them">${ICON.trash}<b class="count"></b>${ICON.check}</button><button type="button" class="btn" data-act="no" aria-label="Keep them">${ICON.close}</button></div>
       <ul class="rows books">${metas
         .map((m) => {
           const s = spineSize(app, m);
           const p = read(m);
           return `<li><button type="button" data-id="${esc(m.id)}" class="${cur && cur.id === m.id ? 'here' : ''}"><span class="tick" aria-hidden="true">${ICON.check}</span><span class="sp" aria-hidden="true"><i class="cloth" data-kind="${bindingKind(m.look)}" style="--w:${s.w};--h:${s.h};--c:${m.look.cloth}"></i></span><span class="w"><b>${esc(m.title)}</b>${m.author ? `<small>${esc(m.author)}</small>` : ''}</span>${p ? `<span class="ring" style="--p:${p}" role="img" aria-label="${p} percent read"></span>` : ''}</button></li>`;
         })
         .join('')}</ul>`,
      `${field('f-books', 'Search your books')}<button type="button" class="ib" data-act="delete" aria-label="Delete the ticked books" title="Delete the ticked books" hidden>${ICON.trash}<b class="count"></b></button>
       <button type="button" class="ib" data-act="all" aria-label="Tick all" title="Tick all" hidden>${ICON.all}</button>
       <button type="button" class="ib" data-act="select" aria-label="Tick several" title="Tick several" aria-pressed="false">${ICON.select}</button>`,
    );
    const list = body.querySelector('.rows');
    const here = list.querySelector('.here');
    if (here) here.scrollIntoView({ block: 'center' });
    const find = $('f-books');
    if (find) {
      find.addEventListener('input', () => {
        const words = fold(find.value).f.split(' ').filter(Boolean);
        const its = new Map(metas.map((m) => [m.id, fold(`${m.title} ${m.author || ''}`).f]));
        let n = 0;
        for (const b of list.querySelectorAll('[data-id]')) {
          const hit = words.every((w) => its.get(b.dataset.id).includes(w));
          b.parentElement.hidden = !hit;
          n += hit;
        }
        this.panel.querySelector('.find .n').textContent = words.length ? n : '';
      });
      typing(find, () => {
        const b = [...list.querySelectorAll('[data-id]')].find((x) => !x.parentElement.hidden);
        if (b && !on()) b.click();
        else find.blur();
      });
    }
    const picked = new Set();
    const act = (a) => this.panel.querySelector(`[data-act="${a}"]`);
    const on = () => list.classList.contains('selecting');
    const sync = () => {
      act('select').setAttribute('aria-pressed', String(on()));
      act('all').hidden = !on();
      if (find) find.parentElement.hidden = on();
      $('panel-name').hidden = !!find && !on();
      act('delete').hidden = !on() || !picked.size;
      this.panel.querySelectorAll('.count').forEach((c) => (c.textContent = picked.size || ''));
      list.querySelectorAll('[data-id]').forEach((b) => b.parentElement.classList.toggle('picked', picked.has(b.dataset.id)));
      if (!picked.size) $('bulk-confirm').hidden = true;
    };
    act('select').addEventListener('click', () => {
      list.classList.toggle('selecting');
      picked.clear();
      sync();
    });
    act('all').addEventListener('click', () => {
      // (after a search: the ones it left)
      const seen = metas.filter((m) => !list.querySelector(`[data-id="${CSS.escape(m.id)}"]`).parentElement.hidden);
      const every = picked.size === seen.length;
      picked.clear();
      if (!every) for (const m of seen) picked.add(m.id);
      sync();
    });
    act('delete').addEventListener('click', () => {
      $('bulk-confirm').hidden = false;
      body.scrollTop = 0;
    });
    act('no').addEventListener('click', () => ($('bulk-confirm').hidden = true));
    act('yes').addEventListener('click', () => {
      const gone = metas.filter((m) => picked.has(m.id));
      this.closePanel();
      app.removeBooks(gone);
    });
    list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-id]');
      if (!b) return;
      const { id } = b.dataset;
      if (on()) {
        if (!picked.delete(id)) picked.add(id);
        sync();
        return;
      }
      this.closePanel();
      if (app.reader.isOpen) app.openBookById(id);
      else app.selectBook(id);
    });
  }

  // ------------------------------------------------------------------ one of your shelves
  openShelfPanel(row) {
    const app = this.app;
    if (!row) return;
    const s = app.shelves.find((x) => x.id === row.shelfId);
    if (!s) {
      // the books that stand on no shelf yet: they can be given one
      const body = this.openPanel('shelf', row.label || 'On no shelf', `<div class="card with"><input id="f-new" placeholder="New shelf" aria-label="Name of a new shelf" autocomplete="off" enterkeyhint="done"><button type="button" class="ib" data-act="create" aria-label="Make the shelf">${ICON.plus}</button></div>`);
      const f = body.querySelector('#f-new');
      const make = () => {
        const v = f.value.trim();
        if (!v) return f.focus();
        const made = app.createShelf(v);
        this.openShelfPanel({ shelfId: made.id, label: made.name });
      };
      body.querySelector('[data-act="create"]').addEventListener('click', make);
      typing(f, make);
      return;
    }
    const secs = sectionsOf(app.metas, s.id);
    const nameOf = (id) => (app.shelves.find((x) => x.id === id) || {}).name || '';
    const body = this.openPanel(
      'shelf',
      s.name,
      `<section><div class="card"><input id="f-shelf-name" value="${esc(s.name)}" aria-label="The shelf's name" autocomplete="off" enterkeyhint="done"></div></section>
       ${secs.length ? `<section><h3>Sections</h3><div class="card">${secs.map((x) => `<input data-sec="${esc(x)}" value="${esc(x)}" placeholder="No section" aria-label="A section's name" autocomplete="off" enterkeyhint="done">`).join('')}</div></section>` : ''}
       <section><ul class="rows checks">${[...app.metas]
         .sort(byTitle)
         .map((m) => `<li><label><input type="checkbox" data-id="${esc(m.id)}"${m.shelf === s.id ? ' checked' : ''}><span class="tick" aria-hidden="true">${ICON.check}</span><span class="w">${esc(m.title)}</span>${m.shelf && m.shelf !== s.id ? `<span class="n">${esc(nameOf(m.shelf))}</span>` : ''}</label></li>`)
         .join('')}</ul></section>
       <section>${binRow('shelf', 'Remove the shelf; its books stay', 'Remove the shelf')}</section>`,
    );
    body.querySelectorAll('[data-sec]').forEach((f) => {
      typing(f);
      f.addEventListener('change', async () => {
        await app.renameSection(s.id, f.dataset.sec, f.value);
        f.dataset.sec = f.value.trim();
      });
    });
    const name = body.querySelector('#f-shelf-name');
    typing(name);
    name.addEventListener('change', () => {
      app.renameShelf(s.id, name.value);
      $('panel-name').textContent = s.name;
    });
    body.querySelectorAll('[type="checkbox"]').forEach((c) =>
      c.addEventListener('change', async () => {
        const m = app.metas.find((x) => x.id === c.dataset.id);
        if (!m) return;
        await app.setBookShelf(m, c.checked ? s.id : null);
        const n = c.parentElement.querySelector('.n');
        if (n) n.remove();
      }),
    );
    ask(body, 'shelf', async () => {
      this.closePanel();
      await app.deleteShelf(s.id);
    });
  }

  // ------------------------------------------------------------------ settings
  openSettings(tab = 'app') {
    const app = this.app;
    const body = this.openPanel(
      'settings',
      'Settings',
      `<div class="seg" role="tablist"><button type="button" role="tab" data-tab="app" aria-label="Settings">${ICON.settings}</button><button type="button" role="tab" data-tab="help" aria-label="How to">${ICON.help}</button></div>
       <div data-pane="app">
         <section><h3>Paper</h3><div id="pe-lib"></div></section>
         <section><div class="line"><span>Wears as you read</span><button type="button" class="switch" id="st-wear" role="switch" aria-checked="${app.livingWear}" aria-label="Books wear as you read them"></button></div>
         <div class="line"><span>Strong shine-through</span><button type="button" class="switch" id="st-through" role="switch" aria-checked="${app.strongThrough}" aria-label="The other side’s print shows through more strongly"></button></div></section>
         <section><h3>New books</h3><div class="kinds" id="st-bind" role="radiogroup" aria-label="Binding for new books">${this.kinds(defaultBinding(), '#6b2238')}</div></section>
         <section><div class="line"><span>Storage</span><span class="quiet" id="st-storage"></span></div><div class="meter"><i id="st-bar"></i></div><div class="line" style="margin-top:6px"><span>Backup</span><span style="display:flex"><button type="button" class="ib" id="st-save" aria-label="Save everything in one file" title="Save everything in one file"${app.metas.length ? '' : ' disabled'}>${ICON.keep}</button><button type="button" class="ib" id="st-back" aria-label="Bring a backup back" title="Bring a backup back">${ICON.bring}</button></span></div><p class="quiet" id="st-keep" hidden>Add Folio to the Home Screen to keep your books safe.</p></section>
       </div>
       <div data-pane="help">${HOW}</div>`,
    );
    this.tabs(body, tab);
    this.mountPaperEditor(body.querySelector('#pe-lib'), app.libraryPaper, (st, final) => app.setLibraryPaper(st, { final }));
    const wear = body.querySelector('#st-wear');
    wear.addEventListener('click', () => {
      app.setLivingWear(!app.livingWear);
      wear.setAttribute('aria-checked', String(app.livingWear));
    });
    const through = body.querySelector('#st-through');
    through.addEventListener('click', () => {
      app.setStrongThrough(!app.strongThrough);
      through.setAttribute('aria-checked', String(app.strongThrough));
    });
    body.querySelector('#st-save').addEventListener('click', () => app.backUp());
    body.querySelector('#st-back').addEventListener('click', () => $('backup-input').click());
    const bind = body.querySelector('#st-bind');
    bind.addEventListener('click', (e) => {
      const b = e.target.closest('[data-material]');
      if (!b) return;
      setDefaultBinding(b.dataset.material);
      choose(bind, 'material', b.dataset.material);
    });
    const { storage } = navigator;
    Promise.all([storage && storage.estimate ? storage.estimate() : null, storage && storage.persisted ? storage.persisted() : null])
      .then(([est, kept]) => {
        if (est && est.usage != null) {
          body.querySelector('#st-storage').textContent = est.quota ? `${bytes(est.usage)} of ${bytes(est.quota)}` : bytes(est.usage);
          if (est.quota) body.querySelector('#st-bar').style.width = `${Math.max(1, (100 * est.usage) / est.quota).toFixed(1)}%`;
        }
        // (the one thing that has to be said: the browser may clear it all unless the app is on the Home Screen)
        body.querySelector('#st-keep').hidden = kept !== false;
      })
      .catch(() => {});
  }

  tabs(body, tab, then) {
    const show = (t) => {
      choose(body, 'tab', t, 'aria-selected');
      body.querySelectorAll('[data-pane]').forEach((p) => (p.hidden = p.dataset.pane !== t));
      if (then) then(t);
    };
    body.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
    show(tab);
  }

  kinds(now, cloth) {
    return Object.entries(BINDINGS)
      .map(([k, b]) => `<button type="button" role="radio" class="pic cloth" data-material="${k}" data-kind="${k}" style="--c:${cloth}" aria-checked="${k === now}" aria-label="${b.label}" title="${b.label}"></button>`)
      .join('');
  }

  // ------------------------------------------------------------------ paper
  /**
   * What a book is printed on, for the library (Settings) or one book (its details): the sheet, then what may be changed
   * about it. onChange(settings, final): final=false while a slider moves (an open book shows it at once).
   */
  mountPaperEditor(host, settings, onChange) {
    const s = fullSettings(settings);
    const own = fullSettings({ type: s.type });
    // weight on a logarithmic scale (20 … 300 g/m²), the rest 0 … 1
    const [g0, g1] = GSM_RANGE;
    const pos = (k, v) => (k === 'gsm' ? Math.log(v / g0) / Math.log(g1 / g0) : v);
    const val = (k, p) => (k === 'gsm' ? Math.round(g0 * Math.pow(g1 / g0, p)) : Math.round(p * 100) / 100);
    const said = (k) => (k === 'gsm' ? `${Math.round(s.gsm)} g` : '');
    const row = (k, name) => slider({ k, min: 0, max: 1, step: 0.005, value: pos(k, s[k]), name, from: `<span>${name}</span>`, to: `<span data-v="${k}">${said(k)}</span>` }).replace('</span><span data-v', `<i style="left:calc(13px + (100% - 26px) * ${pos(k, own[k]).toFixed(4)})"></i></span><span data-v`);
    host.innerHTML = `<div class="papers" role="radiogroup" aria-label="Paper">${PAPER_ORDER.map((k, i) => `<button type="button" role="radio" data-ptype="${k}" aria-checked="${k === s.type}"><span class="pic" style="${tile('papers', i, PAPER_ORDER.length)}"></span><small>${PAPER_TYPES[k].label}</small></button>`).join('')}
      <button type="button" class="ib" data-act="pe-reset" aria-label="${esc(PAPER_TYPES[s.type].label)} as it came" title="${esc(PAPER_TYPES[s.type].label)} as it came" style="justify-self:center;align-self:center">${ICON.reset}</button></div>
      ${row('gsm', 'Weight')}${row('surface', 'Tooth')}${row('sheen', 'Sheen')}${row('shade', 'Shade')}${row('age', 'Age')}${row('wear', 'Wear')}`;
    host.querySelectorAll('input[type="range"]').forEach((f) => {
      const { k } = f.dataset;
      f.addEventListener('input', () => {
        s[k] = val(k, parseFloat(f.value));
        // close to the paper's own value it falls into place, so that is easy to find again
        if (Math.abs(parseFloat(f.value) - pos(k, own[k])) < 0.012) s[k] = own[k];
        fill(f);
        host.querySelector(`[data-v="${k}"]`).textContent = said(k);
        onChange({ ...s }, false);
      });
      f.addEventListener('change', () => onChange({ ...s }, true));
    });
    const next = (st) => {
      this.mountPaperEditor(host, st, onChange);
      onChange(fullSettings(st), true);
    };
    host.querySelectorAll('[data-ptype]').forEach((b) =>
      b.addEventListener('click', () => {
        // another sheet comes with its own weight, tooth, sheen and shade; the book's age and wear stay
        if (b.dataset.ptype !== s.type) next({ type: b.dataset.ptype, age: s.age, wear: s.wear });
      }),
    );
    host.querySelector('[data-act="pe-reset"]').addEventListener('click', () => next({ type: s.type }));
  }

  // ------------------------------------------------------------------ one book
  async openDetails(meta) {
    if (!meta) return;
    const app = this.app;
    const reading = app.reader.isOpen && app.reader.meta && app.reader.meta.id === meta.id;
    const spread = reading ? app.reader.s : meta.spread || 0;
    const page = pageOf(fromOf(meta), meta.pages, spread);
    // (an open book has its contents and notes in a panel of their own: ui-book.js)
    const outline = reading ? [] : (meta.outline || []).slice(0, 400);
    let here = -1;
    outline.forEach((o, i) => o.page && o.page <= page + 1 && (here = i));
    const flags = reading ? [] : flagsOf(meta);
    const nums = new Numbers(meta);
    const { look } = meta;
    const cloths = CLOTHS.includes(look.cloth) ? CLOTHS : [look.cloth, ...CLOTHS];
    const go = spread ? `Go on reading at page ${nums.name(page)}` : 'Open the book';

    const body = this.openPanel(
      'details',
      '',
      `<div class="this-book"><div id="d-cover"></div><div><h1>${esc(meta.title)}</h1>${meta.author ? `<p>${esc(meta.author)}</p>` : ''}</div></div>
       <div class="goon">${reading ? '' : `<button type="button" class="btn main" data-act="open" aria-label="${go}" title="${go}">${ICON.open}${spread ? nums.name(page) : ''}</button>`}<div class="meter"><i style="width:${read({ ...meta, spread })}%"></i></div><span class="quiet">${reading ? `${nums.name(page)} / ` : ''}${reading ? nums.name(meta.pages) : meta.pages}</span></div>
       <div class="seg" role="tablist" style="margin-top:22px"${reading ? ' hidden' : ''}><button type="button" role="tab" data-tab="reading" aria-label="Contents and marks" title="Contents and marks">${ICON.index}</button><button type="button" role="tab" data-tab="book" aria-label="The book itself" title="The book itself">${ICON.book}</button></div>
       <div data-pane="reading">
         <section id="d-flags"${flags.length ? '' : ' hidden'}><div class="chips">${flags.map((f) => `<button type="button" class="strip" data-page="${f.page}" aria-label="Bookmark, page ${esc(f.label)}">${esc(f.name || f.label)}</button>`).join('')}</div></section>
         <section id="d-marks" hidden></section>
         ${outline.length ? `<section><ul class="rows">${outline.map((o, i) => `<li><button type="button" class="d${Math.min(3, o.depth)}${i === here ? ' here' : ''}" data-page="${o.page || ''}"><span>${esc(o.title)}</span><span class="n">${o.page ? esc(nums.name(o.page)) : ''}</span></button></li>`).join('')}</ul></section>` : ''}
       </div>
       <div data-pane="book">
         <section><div class="card"><input id="f-title" value="${esc(meta.title)}" aria-label="Title" autocomplete="off" enterkeyhint="done"><input id="f-author" value="${esc(meta.author)}" placeholder="Author" aria-label="Author" autocomplete="off" enterkeyhint="done"></div></section>
         <section><div class="card">
           <select id="f-shelf" aria-label="Shelf"><option value="">On no shelf</option>${app.shelves.map((x) => `<option value="${esc(x.id)}"${meta.shelf === x.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}<option value="__new">New shelf …</option></select>
           <input id="f-new-shelf" placeholder="Its name" aria-label="Name of the new shelf" autocomplete="off" enterkeyhint="done" hidden>
           <input id="f-section" value="${esc(meta.section || '')}" placeholder="Section" aria-label="Section" autocomplete="off" enterkeyhint="done" list="f-sections"${meta.shelf ? '' : ' hidden'}>
           <datalist id="f-sections">${sectionsOf(app.metas, meta.shelf).map((x) => `<option value="${esc(x)}">`).join('')}</datalist></div></section>
         <section><div class="cloths" role="radiogroup" aria-label="Colour">${cloths.map((c) => `<button type="button" role="radio" class="pic cloth" data-cloth="${c}" data-kind="${bindingKind(look)}" style="--c:${c}" aria-checked="${c === look.cloth}" aria-label="${CLOTH_NAMES[c] || 'Its own colour'}" title="${CLOTH_NAMES[c] || 'Its own colour'}"></button>`).join('')}</div></section>
         <section><div class="kinds" role="radiogroup" aria-label="Bound in">${this.kinds(bindingKind(look), look.cloth)}<button type="button" class="btn" data-act="material-all">All books</button></div></section>
         <section><div class="covers" id="d-covers"></div></section>
         <section><h3>Paper</h3><div id="pe-book"></div><button type="button" class="btn" data-act="paper-lib"${meta.paper ? '' : ' hidden'}>Like the others</button></section>
         <section><p class="quiet">${esc(meta.fileName || '')}<br>${bytes(meta.size)}, ${meta.pages} pages</p>
           <div class="confirm" style="margin-top:12px"><button type="button" class="btn" data-act="export" aria-label="Export the PDF with its marks" title="Export the PDF with its marks" style="flex:1">${ICON.share}</button><div style="flex:1">${binRow('remove', 'Remove the book', 'Remove it, with its marks')}</div></div></section>
       </div>`,
    );
    $('panel-name').textContent = meta.title;
    const q = (sel) => body.querySelector(sel);
    const still = () => this.panelMode === 'details' && body.contains(cover);
    const cover = q('#d-cover');
    const showCover = async () => {
      const c = await coverPic(app, meta, meta.look, 116);
      if (still()) cover.replaceChildren(c);
    };
    showCover();
    let made = false;
    this.tabs(body, reading ? 'book' : this.detailsTab || 'reading', (t) => {
      if (!reading) this.detailsTab = t;
      if (t === 'book' && !made) {
        made = true;
        this.bookLooks(meta, body, showCover);
      }
    });

    if (!reading)
      q('[data-act="open"]').addEventListener('click', () => {
        this.closePanel();
        app.openBookById(meta.id);
      });
    body.addEventListener('click', this.goPage ??= (e) => {
      const b = e.target.closest('[data-page]');
      const p = b && parseInt(b.dataset.page, 10);
      if (!p) return;
      this.closePanel();
      app.openBookById(this.detailsOf, p);
    });
    this.detailsOf = meta.id;

    const saveText = () => {
      const t = q('#f-title').value.trim();
      const a = q('#f-author').value.trim();
      if (!((t && t !== meta.title) || a !== (meta.author || ''))) return;
      if (t) meta.title = t;
      meta.author = a;
      app.updateMeta(meta, { retexture: true });
      q('h1').textContent = meta.title;
      showCover();
      this.syncName();
    };
    for (const id of ['#f-title', '#f-author']) {
      q(id).addEventListener('change', saveText);
      typing(q(id));
    }
    const sel = q('#f-shelf');
    const sec = q('#f-section');
    sel.addEventListener('change', async () => {
      const fresh = sel.value === '__new';
      q('#f-new-shelf').hidden = !fresh;
      if (fresh) return q('#f-new-shelf').focus();
      await app.setBookShelf(meta, sel.value || null);
      sec.hidden = !meta.shelf;
      sec.value = '';
      q('#f-sections').innerHTML = sectionsOf(app.metas, meta.shelf).map((x) => `<option value="${esc(x)}">`).join('');
    });
    typing(q('#f-new-shelf'), async () => {
      const v = q('#f-new-shelf').value.trim();
      if (!v) return;
      await app.setBookShelf(meta, app.createShelf(v).id);
      this.openDetails(meta);
    });
    typing(sec);
    sec.addEventListener('change', () => app.setBookSection(meta, sec.value));
    q('[data-act="export"]').addEventListener('click', () => app.exportBook(meta));
    ask(body, 'remove', () => {
      this.closePanel();
      app.removeBook(meta);
    });

    // the pages you wrote on
    if (reading) return;
    const marks = await store.getMarks(meta.id);
    if (!still()) return;
    const on = [...marks.keys()].filter((p) => marks.get(p).length).sort((a, b) => a - b);
    const box = q('#d-marks');
    box.hidden = !on.length;
    box.innerHTML = `<div class="chips"><span style="align-self:center;color:var(--text2)">${ICON.mark}</span>${on.slice(0, 300).map((p) => `<button type="button" data-page="${p}" aria-label="Your marks on page ${esc(nums.name(p))}">${esc(nums.name(p))}</button>`).join('')}</div>`;
  }

  /** How it is bound and what it is printed on. */
  bookLooks(meta, body, showCover) {
    const app = this.app;
    const q = (sel) => body.querySelector(sel);
    const box = q('#d-covers');
    let turn = 0;
    // its own two covers (the PDF's first page, a stamped one), and its spine in the three ways there are
    const covers = async () => {
      const t = ++turn;
      const { look } = meta;
      const pics = [];
      for (const [mode, name] of [['image', "The PDF's first page"], ['cloth', 'Stamped']]) pics.push([`data-cover="${mode}"`, name, look.coverMode === mode, await coverPic(app, meta, { ...look, coverMode: mode }, 104)]);
      for (const s of SPINES) pics.push([`data-spine="${s.key}"`, s.label, look.spineStyle === s.key, await spinePic(app, meta, { ...look, spineStyle: s.key }, 104)]);
      if (t !== turn || this.panelMode !== 'details' || !document.contains(box)) return;
      box.replaceChildren(
        ...pics.flatMap(([attr, name, on, pic], i) => {
          const b = document.createElement('div');
          b.innerHTML = `<button type="button" ${attr} aria-pressed="${on}"></button>`;
          const k = b.firstChild;
          nameIt(k, name);
          k.appendChild(pic);
          if (i !== 2) return [k];
          const gap = document.createElement('span');
          gap.className = 'gap';
          return [gap, k];
        }),
      );
    };
    covers();
    const change = (patch) => {
      app.setLook(meta, patch);
      covers();
      showCover();
    };
    box.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (b) change(b.dataset.cover ? { coverMode: b.dataset.cover } : { spineStyle: b.dataset.spine });
    });
    q('.cloths').addEventListener('click', (e) => {
      const b = e.target.closest('[data-cloth]');
      if (!b) return;
      change({ cloth: b.dataset.cloth });
      choose(q('.cloths'), 'cloth', b.dataset.cloth);
      q('.kinds').querySelectorAll('.pic').forEach((x) => x.style.setProperty('--c', b.dataset.cloth));
    });
    q('.kinds').addEventListener('click', (e) => {
      const b = e.target.closest('[data-material]');
      if (!b) return;
      change({ material: b.dataset.material });
      choose(q('.kinds'), 'material', b.dataset.material);
      q('.cloths').querySelectorAll('.pic').forEach((x) => (x.dataset.kind = b.dataset.material));
    });
    q('[data-act="material-all"]').addEventListener('click', () => app.setMaterialAll(bindingKind(meta.look)));

    // its paper: the library's, until changed here
    const back = q('[data-act="paper-lib"]');
    const own = (st, final) => {
      app.setBookPaper(meta, st, { final });
      back.hidden = false;
    };
    this.mountPaperEditor(q('#pe-book'), meta.paper || app.libraryPaper, own);
    back.addEventListener('click', () => {
      app.setBookPaper(meta, null);
      this.mountPaperEditor(q('#pe-book'), app.libraryPaper, own);
      back.hidden = true;
    });
  }

  onOutline() {
    if (this.panelMode === 'details') this.openDetails(this.app.currentMeta());
  }

  onOpened() {
    this.pokeChrome();
  }
}

// ------------------------------------------------------------------ how it is done: each with a small drawing
const draw = (d) => `<svg viewBox="0 0 74 52" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path opacity=".45" d="M37 46c-6-4-17-5-30-3V11c13-2 24-1 30 3 6-4 17-5 30-3v32c-13-2-24-1-30 3zM37 14v32"/>${d}</svg>`;
const tip = (x, y) => `<circle cx="${x}" cy="${y}" r="5" fill="currentColor" stroke="none"/>`;
const HOW = `<section><div class="how">
  ${draw(`${tip(61, 29)}<path d="M53 29H33M38 24l-5 5 5 5"/>`)}<span>Swipe, tap a side, or take the page by a corner</span>
  ${draw(`${tip(37, 27)}<circle cx="37" cy="27" r="9.5"/>`)}<span>Tap the middle to show or hide the buttons</span>
  ${draw(`${tip(28, 34)}${tip(46, 20)}<path d="M23 38l-5 4M51 16l5-4"/>`)}<span>Pinch, or tap the text twice</span>
  ${draw(`<path d="M16 24h12M54 24h12"/><path d="M30 16h22v16H30z" fill="currentColor" fill-opacity=".3" stroke="none"/><path d="M34 24h14"/>${tip(43, 31)}`)}<span>Hold a word to copy, mark or look it up; draw on for more</span>
  ${draw(`<path d="M37 14C42 5 50 2 58 4c-7 7-12 17-21 42"/>${tip(54, 12)}`)}<span>Touch a page in the air and it stops</span>
  ${draw('<path d="M50 12V3h6v8" fill="var(--flag)" stroke="none"/><path d="M50 12V3h6v8" stroke="var(--flag)"/>')}<span>Tap a flag, then once more to go there</span>
  ${draw('<path d="M17 34c4-6 7-6 9-2s5 1 7-1"/><path d="M33 31l3-6L52 9l4 4-16 16z"/>')}<span>Hold a tool for its colours and more</span>
  ${draw(`<path d="M30 16h9v26h-9z" fill="var(--panel)"/>${tip(34.5, 29)}<path d="M21 29h-7M17 25l-4 4 4 4M48 29h8M53 25l4 4-4 4"/>`)}<span>Hold a book to move it along the shelf</span>
</div></section>
<section class="keys">${[
  ['← →', 'Page, or book'],
  ['Enter', 'Open'],
  ['Esc', 'Close'],
  ['H P G E', 'Highlighter, pen, pencil, eraser'],
  ['⌘ F', 'Search'],
  ['⌘ Z', 'Undo; with ⇧, redo'],
  ['B', 'Bookmark'],
  ['R', 'Back to where you were'],
  ['+ − 0', 'Zoom'],
  ['M', 'Reading glass'],
  ['L', 'Light and room'],
]
  .map(([k, w]) => `<kbd>${k}</kbd><span>${w}</span>`)
  .join('')}</section>`;
