// The whole library in one file, to keep somewhere safe or take to another device: a ZIP with every PDF as it is (it can
// be opened without Folio, too), and library.json with everything Folio knows about them: titles, covers, shelves, where
// you were, bookmarks, all you marked and wrote, and the settings. Bringing one back never takes anything away.
import { loadShelves, saveShelves } from './arrange.js';
import { fromOf, relay } from './leaves.js';
import { loadBookBlob } from './pdfdoc.js';
import * as store from './store.js';
import { unzip, zip } from './zip.js';

const VERSION = 1;
const NOT_KEPT = /^folio\.(hint\.|test)/;

function folioZipName(made) {
  const day = [made.getFullYear(), made.getMonth() + 1, made.getDate()].map((x) => String(x).padStart(2, '0')).join('-');
  return `Folio ${day}.zip`;
}

/** `PDFs/<author - title>.pdf`, with the same sanitizing and dedup as the browser ZIP. */
function pdfEntryName(m, names) {
  const base = [m.author, m.title].filter(Boolean).join(' - ').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 110) || m.id;
  let name = base;
  for (let k = 2; names.has(name.toLowerCase()); k++) name = `${base} (${k})`;
  names.add(name.toLowerCase());
  return `PDFs/${name}.pdf`;
}

function keptSettings() {
  const settings = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k && k.startsWith('folio.') && !NOT_KEPT.test(k)) settings[k] = localStorage.getItem(k);
  }
  return settings;
}

function nativeCall() {
  const call = globalThis.mygo && globalThis.mygo.call;
  return typeof call === 'function' ? call : null;
}

async function postZipEntry(uploadUrl, name, body) {
  const res = await fetch(`${uploadUrl}?name=${encodeURIComponent(name)}`, { method: 'POST', body });
  if (!res.ok) throw new Error(`Backup upload failed (${res.status}) for ${name}`);
}

/**
 * Desktop backup: the save dialog and the ZIP live in Go. Native PDFs are copied from the
 * allowlisted path; IndexedDB books and covers are posted as Blobs, never as ArrayBuffers.
 */
async function makeNativeBackup(call, metas, step) {
  const made = new Date();
  const session = await call('Service.BackupBegin', folioZipName(made));
  if (!session || session.canceled) return { savedNative: true, canceled: true };
  try {
    const names = new Set();
    const books = [];
    const marks = {};
    const planned = [];
    for (const m of metas) {
      const file = pdfEntryName(m, names);
      books.push({ ...m, file });
      const its = await store.getMarks(m.id);
      if (its.size) marks[m.id] = [...its];
      planned.push({ m, file });
    }
    const json = JSON.stringify({ folio: VERSION, made: made.toISOString(), books, marks, shelves: loadShelves(), settings: keptSettings() });
    await postZipEntry(session.uploadUrl, 'library.json', json);
    for (let i = 0; i < planned.length; i++) {
      const { m, file } = planned[i];
      step(i, planned.length, m.title);
      if (m.nativeId != null) await call('Service.BackupAddNativeBook', session.jobId, Number(m.nativeId), file);
      else {
        const pdf = await store.getFile(m.id);
        if (!pdf) throw new Error(`The PDF file for "${m.title || m.id}" is missing.`);
        await postZipEntry(session.uploadUrl, file, pdf);
      }
      const cover = await store.getCover(m.id);
      if (cover) await postZipEntry(session.uploadUrl, `covers/${m.id}.jpg`, cover);
    }
    await call('Service.BackupCommit', session.jobId);
    return { savedNative: true, canceled: false, path: session.path };
  } catch (err) {
    await call('Service.BackupAbort', session.jobId).catch(() => {});
    throw err;
  }
}

/** → a File, or `{ savedNative, canceled, path }` when the desktop Go pipeline is used. `step(i, n, title)` as it goes. */
export async function makeBackup(metas, step = () => {}) {
  const call = nativeCall();
  if (call) return makeNativeBackup(call, metas, step);
  const files = [];
  const books = [];
  const marks = {};
  const names = new Set();
  for (const m of metas) {
    const pdf = await loadBookBlob(m);
    if (!pdf) throw new Error(`The PDF file for "${m.title || m.id}" is missing.`);
    const file = pdfEntryName(m, names);
    const cover = await store.getCover(m.id);
    files.push({ name: file, blob: pdf, title: m.title });
    if (cover) files.push({ name: `covers/${m.id}.jpg`, blob: cover, title: m.title });
    books.push({ ...m, file });
    const its = await store.getMarks(m.id);
    if (its.size) marks[m.id] = [...its];
  }
  const made = new Date();
  const json = new Blob([JSON.stringify({ folio: VERSION, made: made.toISOString(), books, marks, shelves: loadShelves(), settings: keptSettings() })], { type: 'application/json' });
  const out = await zip([{ name: 'library.json', blob: json }, ...files], (i) => step(i, files.length + 1, i ? files[i - 1].title : ''));
  return new File([out], folioZipName(made), { type: 'application/zip' });
}

/** Is this file a backup? → what is in it, or null. */
export async function openBackup(file) {
  try {
    const parts = await unzip(file);
    const json = parts.get('library.json');
    if (!json) return null;
    const lib = JSON.parse(await json.text());
    return lib && lib.folio && Array.isArray(lib.books) ? { parts, lib } : null;
  } catch {
    return null;
  }
}

/**
 * Bring a backup back. Books that aren't here are added as they were. Those that are keep what they have, and get what is
 * only in the backup: marks on pages without any, bookmarks, their names; your place is the one you read at last. The
 * settings come along only into an empty library. `metas` are changed in place. → { added, joined, lost: titles of books
 * whose PDF is missing from the file, settings: true if they were taken over }
 */
export async function restoreBackup({ parts, lib }, metas, step = () => {}) {
  const fresh = !metas.length;
  const res = { added: [], joined: 0, lost: [], settings: false, marked: [] };
  const shelves = loadShelves();
  const shelfOf = new Map(); // the backup's shelf → the one here
  const shelfFor = (id, name) => {
    if (!id) return null;
    if (!shelfOf.has(id)) {
      let s = shelves.find((x) => x.id === id) || shelves.find((x) => name && x.name === name);
      if (!s) shelves.push((s = { id, name: name || 'Shelf' }));
      shelfOf.set(id, s);
    }
    return shelfOf.get(id);
  };
  if (fresh) for (const s of lib.shelves || []) if (s && s.id) shelfFor(s.id, s.name);
  const here = new Map(metas.filter((m) => m.fingerprint).map((m) => [m.fingerprint, m]));
  const ids = new Set(metas.map((m) => m.id));
  let i = 0;
  for (const { file, ...was } of lib.books) {
    step(i++, lib.books.length, was.title);
    const marks = new Map((lib.marks || {})[was.id] || []);
    const mine = here.get(was.fingerprint) || metas.find((m) => m.id === was.id && m.size === was.size);
    if (mine) {
      if (await join(mine, was, marks)) res.marked.push(mine.id);
      res.joined++;
      continue;
    }
    const pdf = parts.get(file);
    if (!pdf) {
      res.lost.push(was.title);
      continue;
    }
    const s = shelfFor(was.shelf, was.shelfName);
    const meta = { ...was, shelf: s ? s.id : null, shelfName: s ? s.name : null };
    if (ids.has(meta.id)) meta.id = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    ids.add(meta.id);
    const cover = parts.get(`covers/${was.id}.jpg`);
    // (copies: slices of the chosen file would be gone with it)
    await store.addBook(meta, new Blob([await pdf.arrayBuffer()], { type: 'application/pdf' }), cover && new Blob([await cover.arrayBuffer()], { type: 'image/jpeg' }));
    for (const [page, strokes] of marks) await store.putMarks(meta.id, page, strokes);
    if (meta.fingerprint) here.set(meta.fingerprint, meta);
    res.added.push(meta);
  }
  if (fresh && res.added.length) {
    for (const [k, v] of Object.entries(lib.settings || {})) if (k.startsWith('folio.') && !NOT_KEPT.test(k)) localStorage.setItem(k, v);
    res.settings = true;
  }
  saveShelves(shelves);
  return res;
}

async function join(mine, was, marks) {
  relay(was, fromOf(mine)); // (its places counted as they are here)
  const flags = new Set([...(mine.bookmarks || []), ...(was.bookmarks || [])]);
  mine.bookmarks = [...flags].sort((a, b) => a - b);
  const names = { ...(was.flagNames || {}), ...(mine.flagNames || {}) };
  if (Object.keys(names).length) mine.flagNames = names;
  if (!mine.own && was.own) mine.own = was.own;
  if ((was.openedAt || 0) > (mine.openedAt || 0)) {
    mine.spread = was.spread;
    mine.openedAt = was.openedAt;
  }
  await store.putBook(mine);
  let added = 0;
  if (marks.size) {
    const have = await store.getMarks(mine.id);
    for (const [page, strokes] of marks)
      if (!have.has(page)) {
        await store.putMarks(mine.id, page, strokes);
        added++;
      }
  }
  return added > 0;
}
