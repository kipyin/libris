// What a book's PDF had to be read for, kept so it needn't be again: its words (text.js) and small pictures of its pages
// (thumbs.js). In a store of its own: nothing here that couldn't be made again, so when anything goes wrong it just isn't
// there.

const NAME = 'folio-text';
const VERSION = 1; // (of the way a page is read: text kept by another is read anew)
let dbp = null;

function open() {
  return (dbp ||= new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('text', { keyPath: 'id' });
      req.result.createObjectStore('thumbs', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = req.onblocked = () => reject(req.error || new Error('blocked'));
  }));
}
const done = (req) =>
  new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
const store = async (name, mode) => (await open()).transaction(name, mode).objectStore(name);
const of = (book) => IDBKeyRange.bound(`${book}|`, `${book}|\uffff`);

/** Every page's text, or null. */
export async function getText(id) {
  try {
    const r = await done((await store('text', 'readonly')).get(id));
    return r && r.v === VERSION ? r.pages : null;
  } catch {
    return null;
  }
}

export async function putText(id, pages) {
  try {
    await done((await store('text', 'readwrite')).put({ id, v: VERSION, pages }));
  } catch {}
}

/** The small pictures there are of a book's pages: Map(page → Blob). */
export async function getThumbs(id) {
  try {
    const all = await done((await store('thumbs', 'readonly')).getAll(of(id)));
    return new Map(all.map((r) => [+r.key.split('|')[1], r.blob]));
  } catch {
    return new Map();
  }
}

export async function putThumb(id, n, blob) {
  try {
    await done((await store('thumbs', 'readwrite')).put({ key: `${id}|${n}`, blob }));
  } catch {}
}

export async function drop(id) {
  try {
    await done((await store('text', 'readwrite')).delete(id));
    await done((await store('thumbs', 'readwrite')).delete(of(id)));
  } catch {}
}
