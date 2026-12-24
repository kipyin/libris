import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openByUrl } from '../../bridge/pdf-bridge.js';
import { makeBackup } from './backup.js';
import { exportAnnotated } from './library.js';
import { pageCache } from './pdfdoc.js';
import { unzip } from './zip.js';

const root = join(import.meta.dir, '../../..');
const memory = { files: new Map(), covers: new Map(), marks: [] };
let idbOpens = 0;
let fixtures = '';

function installLocalStorage() {
  const mem = new Map();
  globalThis.localStorage = {
    get length() {
      return mem.size;
    },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
    clear: () => mem.clear(),
  };
}

function request(result) {
  const req = {};
  queueMicrotask(() => {
    req.result = result;
    if (req.onsuccess) req.onsuccess();
  });
  return req;
}

function installIDB() {
  globalThis.IDBKeyRange = { only: (value) => ({ only: value }) };
  const db = {
    objectStoreNames: { contains: () => true },
    transaction() {
      const tx = {
        objectStore(name) {
          return {
            get: (id) => request(name === 'files' ? memory.files.get(id) : name === 'covers' ? memory.covers.get(id) : undefined),
            index() {
              return {
                getAll: (range) => request(memory.marks.filter((row) => row.bookId === range.only)),
              };
            },
          };
        },
      };
      setTimeout(() => tx.oncomplete && tx.oncomplete(), 0);
      return tx;
    },
  };
  globalThis.indexedDB = {
    open() {
      idbOpens++;
      return request(db);
    },
  };
}

function runGoFixtures(dir) {
  return new Promise((resolve, reject) => {
    const child = spawn('go', ['test', '-count=1', '-run', 'TestEmitInteropFixtures', '.'], {
      cwd: root,
      env: { ...process.env, LIBRIS_INTEROP_DIR: dir },
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    child.stderr.on('data', (b) => (out += b));
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(out || `go test exited ${code}`))));
  });
}

beforeAll(async () => {
  installLocalStorage();
  installIDB();
  fixtures = await mkdtemp(join(tmpdir(), 'libris-interop-'));
  await runGoFixtures(fixtures);
}, 120000);

afterEach(() => {
  delete globalThis.mygo;
  delete globalThis.fetch;
  memory.files.clear();
  memory.covers.clear();
  memory.marks.length = 0;
  localStorage.clear();
});

describe('native backup', () => {
  test('a canceled save dialog reads no books', async () => {
    const before = idbOpens;
    globalThis.mygo = {
      call: async (method) => {
        if (method === 'Service.BackupBegin') return { canceled: true };
        throw new Error(method);
      },
    };
    const res = await makeBackup([{ id: 'n1', title: 'Native', nativeId: 4 }], () => {});
    expect(res).toEqual({ savedNative: true, canceled: true });
    expect(idbOpens).toBe(before);
  });

  test('streams native books through Go and IndexedDB books through POST', async () => {
    const pdf = new Blob(['%PDF-indexed'], { type: 'application/pdf' });
    const cover = new Blob(['jpeg'], { type: 'image/jpeg' });
    memory.files.set('web', { id: 'web', blob: pdf });
    memory.covers.set('n1', { id: 'n1', blob: cover });
    memory.marks.push({ bookId: 'n1', page: 1, strokes: [{ tool: 'pen', pts: [0, 0, 1, 1] }] });
    localStorage.setItem('folio.theme', 'ink');
    localStorage.setItem('folio.hint.welcome', 'no');
    localStorage.setItem('folio.shelves', JSON.stringify([{ id: 's', name: 'Desk' }]));
    const calls = [];
    const posts = [];
    globalThis.mygo = {
      call: async (method, ...args) => {
        calls.push([method, ...args]);
        if (method === 'Service.BackupBegin') {
          return { canceled: false, jobId: 'job1', path: '/tmp/Folio.zip', uploadUrl: 'http://127.0.0.1:9/backup/tok/job1/entry' };
        }
        return null;
      },
    };
    globalThis.fetch = async (url, init) => {
      posts.push({ name: new URL(url).searchParams.get('name'), body: init.body, method: init.method });
      return { ok: true, status: 204 };
    };
    const stepped = [];
    const res = await makeBackup(
      [
        { id: 'n1', title: 'Native', author: 'Ada', nativeId: 4 },
        { id: 'web', title: 'Native', author: 'Ada' },
      ],
      (i, n, title) => stepped.push([i, n, title]),
    );
    expect(res).toEqual({ savedNative: true, canceled: false, path: '/tmp/Folio.zip' });
    expect(calls[0][0]).toBe('Service.BackupBegin');
    expect(calls[0][1]).toMatch(/^Folio \d{4}-\d{2}-\d{2}\.zip$/);
    expect(calls.some((c) => c[0] === 'Service.BackupAddNativeBook' && c[1] === 'job1' && c[2] === 4 && c[3] === 'PDFs/Ada - Native.pdf')).toBe(true);
    expect(calls.some((c) => c[0] === 'Service.BackupAddNativeBook' && String(c[3]).includes('web'))).toBe(false);
    expect(calls.at(-1)).toEqual(['Service.BackupCommit', 'job1']);
    expect(posts.map((p) => p.name)).toEqual(['library.json', 'covers/n1.jpg', 'PDFs/Ada - Native (2).pdf']);
    expect(posts[1].body).toBe(cover);
    expect(posts[2].body).toBe(pdf);
    const lib = JSON.parse(posts[0].body);
    expect(lib.folio).toBe(1);
    expect(lib.books.map((b) => b.file)).toEqual(['PDFs/Ada - Native.pdf', 'PDFs/Ada - Native (2).pdf']);
    expect(lib.marks.n1.length).toBe(1);
    expect(lib.settings['folio.theme']).toBe('ink');
    expect(lib.settings['folio.hint.welcome']).toBeUndefined();
    expect(lib.shelves).toEqual([{ id: 's', name: 'Desk' }]);
    expect(stepped).toEqual([
      [0, 2, 'Native'],
      [1, 2, 'Native'],
    ]);
    expect(calls.some((c) => c[0] === 'Service.BackupAbort')).toBe(false);
  });

  test('aborts the Go session when an upload fails', async () => {
    memory.files.set('web', { id: 'web', blob: new Blob(['%PDF']) });
    const calls = [];
    globalThis.mygo = {
      call: async (method, ...args) => {
        calls.push([method, ...args]);
        if (method === 'Service.BackupBegin') return { jobId: 'job9', uploadUrl: 'http://127.0.0.1:9/backup/tok/job9/entry', path: '/tmp/x.zip' };
        return null;
      },
    };
    globalThis.fetch = async () => {
      throw new Error('network');
    };
    await expect(makeBackup([{ id: 'web', title: 'Web' }], () => {})).rejects.toThrow(/network/);
    expect(calls.at(-1)).toEqual(['Service.BackupAbort', 'job9']);
  });
});

describe('native annotated export', () => {
  test('with no drawable marks asks Go for a byte copy and does not open the PDF', async () => {
    memory.marks.push({ bookId: 'n1', page: 1, strokes: [{ pts: [0.1] }] });
    const calls = [];
    globalThis.fetch = async () => {
      throw new Error('fetch');
    };
    globalThis.mygo = {
      call: async (method, ...args) => {
        calls.push([method, ...args]);
        return { canceled: false, path: '/tmp/out.pdf', count: 0 };
      },
    };
    const res = await exportAnnotated({ id: 'n1', nativeId: 9, title: 'Native.pdf', pages: 3, aspect: 0.7 });
    expect(res).toEqual({ savedNative: true, canceled: false, path: '/tmp/out.pdf', name: 'Native (annotated).pdf', count: 0 });
    expect(calls).toEqual([['Service.ExportAnnotatedPDF', { bookId: 9, defaultName: 'Native (annotated).pdf', pages: [] }]]);
  });

  test('maps marked pages through pdf.js and ExportAnnotatedPDF without buffering the file', async () => {
    memory.marks.push({
      bookId: 'n1',
      page: 1,
      strokes: [{ tool: 'pen', pts: [0.2, 0.2, 0.5, 0.4], w: 0.02, c: [255, 0, 0], a: 1 }],
    });
    memory.marks.push({
      bookId: 'n1',
      page: 9,
      strokes: [{ tool: 'pen', pts: [0.1, 0.1, 0.2, 0.2], w: 0.02 }],
    });
    const calls = [];
    let fetched = false;
    globalThis.fetch = async () => {
      fetched = true;
      throw new Error('fetch');
    };
    globalThis.mygo = {
      call: async (method, ...args) => {
        calls.push([method, ...args]);
        if (method === 'Service.PDFURL') return pathToFileURL(join(fixtures, 'classic.pdf')).href;
        if (method === 'Service.ExportAnnotatedPDF') return { canceled: false, path: '/tmp/marked.pdf', count: args[0].pages.length };
        throw new Error(method);
      },
    };
    const res = await exportAnnotated({ id: 'n1', nativeId: 3, fileName: 'classic.pdf', pages: 1, aspect: 0.75 });
    expect(fetched).toBe(false);
    expect(res.savedNative).toBe(true);
    expect(res.canceled).toBe(false);
    expect(res.name).toBe('classic (annotated).pdf');
    const exported = calls.find((c) => c[0] === 'Service.ExportAnnotatedPDF');
    expect(exported[1].bookId).toBe(3);
    expect(exported[1].pages.map((p) => p.page)).toEqual([1]);
    const stroke = exported[1].pages[0].strokes[0];
    expect(stroke.blendMode).toBe('Normal');
    expect(stroke.rgb[0]).toBeCloseTo(1);
    expect(stroke.polygons.length).toBeGreaterThan(0);
    expect(stroke.polygons[0].length).toBeGreaterThanOrEqual(6);
    expect(Math.max(...stroke.polygons[0].filter((_, i) => i % 2 === 1))).toBeGreaterThan(0);
    expect(calls.some((c) => c[0] === 'Service.PDFURL' && c[1] === 3)).toBe(true);
  }, 60000);

  test('destroys the temporary pdf.js document before the save dialog and keeps the reader page cache', async () => {
    const probe = await openByUrl(pathToFileURL(join(fixtures, 'classic.pdf')).href);
    const proto = Object.getPrototypeOf(probe);
    const origCleanup = proto.cleanup;
    const origDestroy = proto.destroy;
    await origDestroy.call(probe);
    const order = [];
    proto.cleanup = async function cleanup() {
      order.push('cleanup');
      return origCleanup.call(this);
    };
    proto.destroy = async function destroy() {
      order.push('destroy');
      return origDestroy.call(this);
    };
    const canvas = { width: 40, height: 50, getContext() { return { setTransform() {} }; }, remove() {} };
    pageCache.put('reader-page', canvas);
    memory.marks.push({
      bookId: 'n1',
      page: 1,
      strokes: [{ tool: 'pen', pts: [0.2, 0.2, 0.5, 0.4], w: 0.02, c: [255, 0, 0], a: 1 }],
    });
    globalThis.mygo = {
      call: async (method, ...args) => {
        if (method === 'Service.ExportAnnotatedPDF') order.push('export');
        if (method === 'Service.PDFURL') return pathToFileURL(join(fixtures, 'classic.pdf')).href;
        if (method === 'Service.ExportAnnotatedPDF') return { canceled: false, path: '/tmp/marked.pdf', count: 1 };
        throw new Error(method);
      },
    };
    try {
      await exportAnnotated({ id: 'n1', nativeId: 3, fileName: 'classic.pdf', pages: 1, aspect: 0.75 });
      const cleanupAt = order.indexOf('cleanup');
      const destroyAt = order.indexOf('destroy');
      const exportAt = order.indexOf('export');
      expect(cleanupAt).toBeGreaterThanOrEqual(0);
      expect(destroyAt).toBeGreaterThan(cleanupAt);
      expect(exportAt).toBeGreaterThan(destroyAt);
      expect(pageCache.get('reader-page')).toBe(canvas);
      expect(canvas.width).toBe(40);
      expect(canvas.height).toBe(50);
    } finally {
      proto.cleanup = origCleanup;
      proto.destroy = origDestroy;
      pageCache.delete('reader-page');
    }
  }, 60000);
});

describe('Go fixtures round-trip', () => {
  test('zip.js unpacks the backup and pdf-lib loads the annotated PDFs', async () => {
    const { PDFDocument } = await import('../vendor/pdf-lib/pdf-lib.esm.min.js');
    const zip = new Blob([await readFile(join(fixtures, 'backup.zip'))]);
    const parts = await unzip(zip);
    const lib = JSON.parse(await parts.get('library.json').text());
    expect(lib.folio).toBe(1);
    expect(new TextDecoder().decode(await parts.get('PDFs/Book.pdf').arrayBuffer())).toBe('%PDF-1.4 fixture\n');
    for (const name of ['annotated.pdf', 'annotated-xrefstm.pdf']) {
      const bytes = await readFile(join(fixtures, name));
      const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
      expect(doc.getPageCount()).toBeGreaterThan(0);
    }
  });
});
