import { afterEach, describe, expect, test } from 'bun:test';
import { MAX_CANVASES, loadBookBlob, nativePdfUrl, pageCache, releaseCanvas, takeCanvas } from './pdfdoc.js';

afterEach(() => {
  delete globalThis.mygo;
  delete globalThis.fetch;
  pageCache.clear();
});

describe('nativePdfUrl', () => {
  test('calls the bound Go service with Service.PDFURL and returns its URL', async () => {
    const calls = [];
    globalThis.mygo = {
      call: async (method, ...args) => {
        calls.push([method, ...args]);
        return 'http://127.0.0.1:43210/pdf/7';
      },
    };
    expect(await nativePdfUrl(7)).toBe('http://127.0.0.1:43210/pdf/7');
    expect(calls).toEqual([['Service.PDFURL', 7]]);
  });

  test('fails clearly outside MyGo and when the book has no URL', async () => {
    await expect(nativePdfUrl(1)).rejects.toThrow(/bridge is unavailable/i);
    globalThis.mygo = { call: async () => '' };
    await expect(nativePdfUrl(1)).rejects.toThrow(/missing/i);
  });
});

describe('pdfdoc page cache bridge', () => {
  test('shares the six-canvas PageCache and can detach canvases for texture ownership', () => {
    expect(MAX_CANVASES).toBe(6);
    expect(pageCache.max).toBe(6);
    const c = { width: 100, height: 100, remove() {} };
    pageCache.put('k', c);
    expect(takeCanvas(c)).toBe(c);
    expect(pageCache.size).toBe(0);
    expect(c.width).toBe(100);
    pageCache.put('k', c);
    releaseCanvas(c);
    expect(c.width).toBe(0);
    expect(pageCache.size).toBe(0);
  });
});

describe('loadBookBlob', () => {
  test('reads native books from the loopback URL', async () => {
    globalThis.mygo = { call: async () => 'http://127.0.0.1:43210/pdf/7' };
    const blob = new Blob(['%PDF-1.7']);
    let asked = null;
    globalThis.fetch = async (url) => {
      asked = url;
      return { ok: true, status: 200, blob: async () => blob };
    };
    expect(await loadBookBlob({ id: 'b1', nativeId: 7 })).toBe(blob);
    expect(asked).toBe('http://127.0.0.1:43210/pdf/7');
  });

  test('fails clearly when the native file cannot be fetched', async () => {
    globalThis.mygo = { call: async () => 'http://127.0.0.1:43210/pdf/7' };
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    await expect(loadBookBlob({ id: 'b1', nativeId: 7 })).rejects.toThrow(/missing.*404/i);
  });
});
