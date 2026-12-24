import { describe, expect, test } from 'bun:test';
import { createShelfLifecycle, disposeSceneObject } from './scene-lifecycle.js';

function fakeTexture() {
  return { isTexture: true, disposed: 0, dispose() { this.disposed++; } };
}

function fakeMaterial() {
  const map = fakeTexture();
  const uniformTex = fakeTexture();
  const arrTex = fakeTexture();
  const mat = {
    map,
    uniforms: { map: { value: uniformTex }, maps: { value: [arrTex] }, count: { value: 1 } },
    disposed: 0,
    dispose() { this.disposed++; },
  };
  return { mat, textures: [map, uniformTex, arrTex] };
}

function fakeMesh() {
  const { mat, textures } = fakeMaterial();
  const mesh = {
    material: mat,
    textures,
    geometry: { disposed: 0, dispose() { this.disposed++; } },
    traverse(fn) { fn(this); },
  };
  return mesh;
}

function fakeScene() {
  const children = [];
  return {
    children,
    removed: 0,
    add(o) { children.push(o); },
    remove(o) {
      const i = children.indexOf(o);
      if (i >= 0) children.splice(i, 1);
      this.removed++;
    },
  };
}

function fakeRenderer() {
  return {
    loopStopped: 0,
    renderLists: { disposed: 0, dispose() { this.disposed++; } },
    disposed: 0,
    dispose() { this.disposed++; },
    lost: 0,
    forceContextLoss() { this.lost++; },
    domElement: { width: 1280, height: 720 },
    setAnimationLoop(v) { if (v === null) this.loopStopped++; },
  };
}

describe('disposeSceneObject', () => {
  test('disposes geometry, material and textures including uniform textures', () => {
    const mesh = fakeMesh();
    disposeSceneObject(mesh);
    expect(mesh.geometry.disposed).toBe(1);
    expect(mesh.material.disposed).toBe(1);
    for (const t of mesh.textures) expect(t.disposed).toBe(1);
  });
});

describe('createShelfLifecycle', () => {
  test('Libris mode keeps the shared renderer alive and calls release/restore/pause/resume', () => {
    const calls = [];
    const renderer = fakeRenderer();
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      disposeRenderer: false,
      pause: () => calls.push('pause'),
      resume: () => calls.push('resume'),
      release: () => calls.push('release'),
      restore: () => calls.push('restore'),
    });
    expect(lifecycle.enterReader()).toBe(true);
    expect(lifecycle.frozen).toBe(true);
    expect(calls).toEqual(['pause', 'release']);
    expect(renderer.disposed).toBe(0);
    expect(renderer.lost).toBe(0);
    expect(lifecycle.disposedRenderer).toBe(false);

    // idempotent while already in reader
    expect(lifecycle.enterReader()).toBe(false);
    expect(calls).toEqual(['pause', 'release']);

    expect(lifecycle.exitReader()).toBe(true);
    expect(lifecycle.frozen).toBe(false);
    expect(calls).toEqual(['pause', 'release', 'restore', 'resume']);
    expect(lifecycle.exitReader()).toBe(false);
    expect(calls.length).toBe(4);
  });

  test('default mode clears the scene, disposes the renderer and drops the WebGL context', () => {
    const renderer = fakeRenderer();
    const scene = fakeScene();
    const a = fakeMesh(), b = fakeMesh();
    scene.add(a);
    scene.add(b);
    let rebuilt = 0;
    const lifecycle = createShelfLifecycle(renderer, scene, { rebuild: () => rebuilt++ });

    expect(lifecycle.enterReader()).toBe(true);
    expect(scene.children.length).toBe(0);
    expect(scene.removed).toBe(2);
    for (const m of [a, b]) {
      expect(m.geometry.disposed).toBe(1);
      expect(m.material.disposed).toBe(1);
      for (const t of m.textures) expect(t.disposed).toBe(1);
    }
    expect(renderer.loopStopped).toBe(1);
    expect(renderer.renderLists.disposed).toBe(1);
    expect(renderer.disposed).toBe(1);
    expect(renderer.lost).toBe(1);
    expect(renderer.domElement.width).toBe(0);
    expect(renderer.domElement.height).toBe(0);
    expect(lifecycle.disposedRenderer).toBe(true);

    expect(lifecycle.exitReader()).toBe(true);
    expect(rebuilt).toBe(1);
    expect(lifecycle.disposedRenderer).toBe(false);
    expect(lifecycle.frozen).toBe(false);
  });

  test('repeated shelf/reader toggles stay balanced and idempotent', () => {
    let released = 0, restored = 0, paused = 0, resumed = 0;
    const lifecycle = createShelfLifecycle(fakeRenderer(), fakeScene(), {
      disposeRenderer: false,
      pause: () => paused++,
      resume: () => resumed++,
      release: () => released++,
      restore: () => restored++,
    });
    for (let i = 0; i < 5; i++) {
      expect(lifecycle.enterReader()).toBe(true);
      expect(lifecycle.enterReader()).toBe(false);
      expect(lifecycle.frozen).toBe(true);
      expect(lifecycle.exitReader()).toBe(true);
      expect(lifecycle.exitReader()).toBe(false);
      expect(lifecycle.frozen).toBe(false);
    }
    expect({ released, restored, paused, resumed }).toEqual({ released: 5, restored: 5, paused: 5, resumed: 5 });
  });
});
