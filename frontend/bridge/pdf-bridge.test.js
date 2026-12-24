import { describe, expect, test } from 'bun:test';
import * as bridge from './pdf-bridge.js';
import { MAX_CANVASES, PageCache, cacheKey, disposeCanvas } from './pdf-bridge.js';

function fakeCanvas(w = 800, h = 1000) {
  const calls = { setTransform: 0, remove: 0 };
  const canvas = {
    width: w,
    height: h,
    calls,
    getContext() {
      return { setTransform: () => calls.setTransform++ };
    },
    remove() {
      calls.remove++;
    },
  };
  return canvas;
}

describe('pdf-bridge exports', () => {
  test('does not export a page renderer', () => {
    expect('renderPage' in bridge).toBe(false);
  });
});

describe('disposeCanvas', () => {
  test('resets the transform, zeroes width and height, and detaches from the DOM', () => {
    const c = fakeCanvas();
    disposeCanvas(c);
    expect(c.width).toBe(0);
    expect(c.height).toBe(0);
    expect(c.calls.setTransform).toBe(1);
    expect(c.calls.remove).toBe(1);
  });

  test('tolerates null and canvases whose 2D context is gone', () => {
    expect(() => disposeCanvas(null)).not.toThrow();
    const c = { width: 10, height: 10, getContext() { throw new Error('gone'); } };
    expect(() => disposeCanvas(c)).not.toThrow();
    expect(c.width).toBe(0);
    expect(c.height).toBe(0);
  });
});

describe('PageCache', () => {
  test('defaults to the hard cap of six canvases', () => {
    expect(MAX_CANVASES).toBe(6);
    expect(new PageCache().max).toBe(6);
  });

  test('rejects invalid sizes', () => {
    expect(() => new PageCache(0)).toThrow();
    expect(() => new PageCache(1.5)).toThrow();
    expect(() => new PageCache(-3)).toThrow();
  });

  test('evicts the least recently used canvas once over the limit and disposes it', () => {
    const cache = new PageCache(3);
    const a = fakeCanvas(), b = fakeCanvas(), c = fakeCanvas(), d = fakeCanvas();
    cache.put('a', a);
    cache.put('b', b);
    cache.put('c', c);
    expect(cache.get('a')).toBe(a); // touch: now b is least recent
    cache.put('d', d);
    expect(cache.size).toBe(3);
    expect(cache.has('b')).toBe(false);
    expect(b.width).toBe(0);
    expect(b.calls.remove).toBe(1);
    expect(cache.has('a')).toBe(true);
    expect(cache.has('c')).toBe(true);
    expect(cache.has('d')).toBe(true);
  });

  test('never holds more than six canvases by default', () => {
    const cache = new PageCache();
    const canvases = Array.from({ length: 10 }, () => fakeCanvas());
    canvases.forEach((c, i) => cache.put(String(i), c));
    expect(cache.size).toBe(6);
    for (let i = 0; i < 4; i++) expect(canvases[i].width).toBe(0);
    for (let i = 4; i < 10; i++) expect(canvases[i].width).toBe(800);
  });

  test('replacing a key disposes the old canvas', () => {
    const cache = new PageCache(2);
    const old = fakeCanvas(), next = fakeCanvas();
    cache.put('k', old);
    cache.put('k', next);
    expect(old.width).toBe(0);
    expect(cache.get('k')).toBe(next);
    expect(cache.size).toBe(1);
  });

  test('take transfers ownership without disposing; forget and release detach by canvas', () => {
    const cache = new PageCache(2);
    const a = fakeCanvas(), b = fakeCanvas();
    cache.put('a', a);
    cache.put('b', b);
    expect(cache.take('a')).toBe(a);
    expect(a.width).toBe(800);
    expect(cache.size).toBe(1);
    cache.forget(b);
    expect(b.width).toBe(800);
    expect(cache.size).toBe(0);
    cache.put('x', b);
    cache.release(b);
    expect(b.width).toBe(0);
    expect(cache.size).toBe(0);
  });

  test('delete and clear zero every canvas they remove', () => {
    const cache = new PageCache(3);
    const a = fakeCanvas(), b = fakeCanvas(), c = fakeCanvas();
    cache.put('a', a);
    cache.put('b', b);
    cache.put('c', c);
    cache.delete('a');
    expect(a.width).toBe(0);
    expect(cache.has('a')).toBe(false);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(b.width).toBe(0);
    expect(c.width).toBe(0);
  });

  test('cacheKey rounds box dimensions and includes background', () => {
    expect(cacheKey(3, 100.4, 200.6)).toBe('3@100x201:#ffffff');
    expect(cacheKey(1, 10, 20, '#000000')).toBe('1@10x20:#000000');
  });
});
