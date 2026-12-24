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

function fakeCanvas(width = 1280, height = 720) {
  return { width, height, parentNode: null };
}

function fakeContainer() {
  return {
    children: [],
    appendChild(node) {
      if (node.parentNode && node.parentNode !== this && typeof node.parentNode.removeChild === 'function') {
        node.parentNode.removeChild(node);
      }
      if (!this.children.includes(node)) this.children.push(node);
      node.parentNode = this;
      return node;
    },
    replaceChild(next, prev) {
      const i = this.children.indexOf(prev);
      if (i < 0) throw new Error('replaceChild: old node is not a child');
      if (next.parentNode && next.parentNode !== this && typeof next.parentNode.removeChild === 'function') {
        next.parentNode.removeChild(next);
      }
      const existing = this.children.indexOf(next);
      if (existing >= 0) this.children.splice(existing, 1);
      const at = this.children.indexOf(prev);
      this.children[at] = next;
      prev.parentNode = null;
      next.parentNode = this;
      return prev;
    },
    removeChild(node) {
      const i = this.children.indexOf(node);
      if (i < 0) throw new Error('removeChild: node is not a child');
      this.children.splice(i, 1);
      node.parentNode = null;
      return node;
    },
  };
}

function fakeRenderer(domElement) {
  return {
    loopStopped: 0,
    renderLists: { disposed: 0, dispose() { this.disposed++; } },
    disposed: 0,
    dispose() { this.disposed++; },
    lost: 0,
    forceContextLoss() { this.lost++; },
    domElement: domElement || fakeCanvas(),
    setAnimationLoop(v) { if (v === null) this.loopStopped++; },
  };
}

function rendererIn(container) {
  const canvas = fakeCanvas();
  container.appendChild(canvas);
  return fakeRenderer(canvas);
}

function freshPair() {
  return { renderer: fakeRenderer(fakeCanvas()), scene: fakeScene() };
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
    const scene = fakeScene();
    let resumedWith = null;
    const lifecycle = createShelfLifecycle(renderer, scene, {
      disposeRenderer: false,
      pause: () => calls.push('pause'),
      resume: (r, s) => { calls.push('resume'); resumedWith = [r, s]; },
      release: () => calls.push('release'),
      restore: () => calls.push('restore'),
    });
    expect(lifecycle.renderer).toBe(renderer);
    expect(lifecycle.scene).toBe(scene);

    expect(lifecycle.enterReader()).toBe(true);
    expect(lifecycle.frozen).toBe(true);
    expect(calls).toEqual(['pause', 'release']);
    expect(renderer.disposed).toBe(0);
    expect(renderer.lost).toBe(0);
    expect(lifecycle.disposedRenderer).toBe(false);
    expect(lifecycle.renderer).toBe(renderer);

    // idempotent while already in reader
    expect(lifecycle.enterReader()).toBe(false);
    expect(calls).toEqual(['pause', 'release']);

    expect(lifecycle.exitReader()).toBe(true);
    expect(lifecycle.frozen).toBe(false);
    expect(calls).toEqual(['pause', 'release', 'restore', 'resume']);
    expect(resumedWith).toEqual([renderer, scene]);
    expect(lifecycle.renderer).toBe(renderer);
    expect(lifecycle.scene).toBe(scene);
    expect(lifecycle.exitReader()).toBe(false);
    expect(calls.length).toBe(4);
  });

  test('default mode clears the scene, drops the context, and remounts a fresh renderer', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    const scene = fakeScene();
    const a = fakeMesh(), b = fakeMesh();
    scene.add(a);
    scene.add(b);
    const resumes = [];
    let rebuildArgs = null;
    let built = null;
    const lifecycle = createShelfLifecycle(renderer, scene, {
      rebuild(ctx) {
        rebuildArgs = ctx;
        built = freshPair();
        return built;
      },
      resume(r, s) { resumes.push([r, s]); },
    });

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
    expect(rebuildArgs).toEqual({
      previousRenderer: renderer,
      previousScene: scene,
      oldCanvas: renderer.domElement,
      container,
    });
    expect(built.renderer).not.toBe(renderer);
    expect(built.renderer.domElement).not.toBe(renderer.domElement);
    expect(container.children).toEqual([built.renderer.domElement]);
    expect(renderer.domElement.parentNode).toBe(null);
    expect(lifecycle.renderer).toBe(built.renderer);
    expect(lifecycle.scene).toBe(built.scene);
    expect(resumes).toEqual([[built.renderer, built.scene]]);
    expect(lifecycle.disposedRenderer).toBe(false);
    expect(lifecycle.frozen).toBe(false);
  });

  test('a second enter/exit disposes the rebuilt renderer and mounts a third canvas', () => {
    const container = fakeContainer();
    const renderer1 = rendererIn(container);
    const scene1 = fakeScene();
    const mesh1 = fakeMesh();
    scene1.add(mesh1);
    const built = [];

    const lifecycle = createShelfLifecycle(renderer1, scene1, {
      rebuild() {
        const pair = freshPair();
        pair.scene.add(fakeMesh());
        built.push(pair);
        return pair;
      },
    });

    expect(lifecycle.enterReader()).toBe(true);
    expect(renderer1.disposed).toBe(1);
    expect(renderer1.lost).toBe(1);
    expect(scene1.children.length).toBe(0);
    expect(mesh1.geometry.disposed).toBe(1);

    expect(lifecycle.exitReader()).toBe(true);
    const renderer2 = built[0].renderer;
    const scene2 = built[0].scene;
    const canvas2 = renderer2.domElement;
    const mesh2 = scene2.children[0];
    expect(lifecycle.renderer).toBe(renderer2);
    expect(lifecycle.scene).toBe(scene2);
    expect(container.children).toEqual([canvas2]);

    expect(lifecycle.enterReader()).toBe(true);
    expect(renderer1.disposed).toBe(1);
    expect(renderer1.lost).toBe(1);
    expect(renderer2.disposed).toBe(1);
    expect(renderer2.lost).toBe(1);
    expect(renderer2.loopStopped).toBe(1);
    expect(renderer2.renderLists.disposed).toBe(1);
    expect(canvas2.width).toBe(0);
    expect(canvas2.height).toBe(0);
    expect(scene2.children.length).toBe(0);
    expect(mesh2.geometry.disposed).toBe(1);
    expect(lifecycle.disposedRenderer).toBe(true);
    expect(lifecycle.renderer).toBe(renderer2);

    expect(lifecycle.exitReader()).toBe(true);
    const renderer3 = built[1].renderer;
    const canvas3 = renderer3.domElement;
    expect(renderer3).not.toBe(renderer2);
    expect(canvas3).not.toBe(canvas2);
    expect(lifecycle.renderer).toBe(renderer3);
    expect(lifecycle.scene).toBe(built[1].scene);
    expect(container.children).toEqual([canvas3]);
    expect(canvas2.parentNode).toBe(null);
    expect(lifecycle.disposedRenderer).toBe(false);
    expect(lifecycle.frozen).toBe(false);
    // The already-dead first renderer is not disposed a second time.
    expect(renderer1.disposed).toBe(1);
    expect(renderer1.lost).toBe(1);
    expect(renderer2.disposed).toBe(1);
    expect(renderer2.lost).toBe(1);
  });

  test('missing rebuild callback throws and stays frozen with a lost context', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    const lifecycle = createShelfLifecycle(renderer, fakeScene());
    expect(lifecycle.enterReader()).toBe(true);
    expect(() => lifecycle.exitReader()).toThrow(
      'Cannot exit reader after WebGL context loss without a rebuild() callback',
    );
    expect(lifecycle.frozen).toBe(true);
    expect(lifecycle.disposedRenderer).toBe(true);
    expect(lifecycle.renderer).toBe(renderer);
    expect(container.children).toEqual([renderer.domElement]);
  });

  test('rebuild returning nothing or no renderer throws and stays disposed', () => {
    const samples = [undefined, null, {}, { scene: fakeScene() }];
    for (const sample of samples) {
      const container = fakeContainer();
      const renderer = rendererIn(container);
      const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
        rebuild: () => sample,
      });
      expect(lifecycle.enterReader()).toBe(true);
      expect(() => lifecycle.exitReader()).toThrow(/renderer/);
      expect(lifecycle.frozen).toBe(true);
      expect(lifecycle.disposedRenderer).toBe(true);
      expect(lifecycle.renderer).toBe(renderer);
      expect(container.children).toEqual([renderer.domElement]);
    }
  });

  test('rebuild returning the disposed renderer throws and stays disposed', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      rebuild: ({ previousRenderer }) => ({ renderer: previousRenderer, scene: fakeScene() }),
    });
    expect(lifecycle.enterReader()).toBe(true);
    expect(() => lifecycle.exitReader()).toThrow(/cannot be reused after context loss/i);
    expect(lifecycle.frozen).toBe(true);
    expect(lifecycle.disposedRenderer).toBe(true);
    expect(lifecycle.renderer).toBe(renderer);
    expect(renderer.domElement.parentNode).toBe(container);
  });

  test('rebuild reusing the force-lost canvas throws and stays disposed', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    const canvas = renderer.domElement;
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      rebuild: ({ oldCanvas }) => ({ renderer: fakeRenderer(oldCanvas), scene: fakeScene() }),
    });
    expect(lifecycle.enterReader()).toBe(true);
    expect(() => lifecycle.exitReader()).toThrow(/fresh canvas/);
    expect(lifecycle.frozen).toBe(true);
    expect(lifecycle.disposedRenderer).toBe(true);
    expect(lifecycle.renderer).toBe(renderer);
    expect(container.children).toEqual([canvas]);
    expect(canvas.parentNode).toBe(container);
  });

  test('does not double-mount when rebuild already replaced the dead canvas', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    let appends = 0;
    let replaces = 0;
    const origAppend = container.appendChild.bind(container);
    const origReplace = container.replaceChild.bind(container);
    container.appendChild = (node) => { appends++; return origAppend(node); };
    container.replaceChild = (next, prev) => { replaces++; return origReplace(next, prev); };

    let next = null;
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      rebuild({ oldCanvas, container: parent }) {
        next = freshPair();
        parent.replaceChild(next.renderer.domElement, oldCanvas);
        return next;
      },
    });
    expect(lifecycle.enterReader()).toBe(true);
    appends = 0;
    replaces = 0;
    expect(lifecycle.exitReader()).toBe(true);
    expect(appends).toBe(0);
    expect(replaces).toBe(1);
    expect(container.children).toEqual([next.renderer.domElement]);
    expect(lifecycle.renderer).toBe(next.renderer);
    expect(lifecycle.frozen).toBe(false);
    expect(lifecycle.disposedRenderer).toBe(false);
  });

  test('uses oldCanvas.replaceWith when the container has no replaceChild', () => {
    const canvas = fakeCanvas();
    const container = {
      children: [canvas],
      appendChild() { throw new Error('appendChild should not run'); },
    };
    canvas.parentNode = container;
    canvas.replaceWith = (next) => {
      canvas.parentNode = null;
      next.parentNode = container;
      container.children = [next];
    };
    const renderer = fakeRenderer(canvas);
    const next = freshPair();
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      rebuild: () => next,
    });
    expect(lifecycle.enterReader()).toBe(true);
    expect(lifecycle.exitReader()).toBe(true);
    expect(container.children).toEqual([next.renderer.domElement]);
    expect(canvas.parentNode).toBe(null);
    expect(lifecycle.renderer).toBe(next.renderer);
  });

  test('restore can supply the rebuilt renderer when rebuild is omitted', () => {
    const container = fakeContainer();
    const renderer = rendererIn(container);
    const next = freshPair();
    const lifecycle = createShelfLifecycle(renderer, fakeScene(), {
      restore: () => next,
    });
    expect(lifecycle.enterReader()).toBe(true);
    expect(lifecycle.exitReader()).toBe(true);
    expect(lifecycle.renderer).toBe(next.renderer);
    expect(lifecycle.scene).toBe(next.scene);
    expect(container.children).toEqual([next.renderer.domElement]);
  });

  test('repeated shelf/reader toggles stay balanced and idempotent', () => {
    let released = 0, restored = 0, paused = 0, resumed = 0;
    const renderer = fakeRenderer();
    const scene = fakeScene();
    const lifecycle = createShelfLifecycle(renderer, scene, {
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
    expect(renderer.disposed).toBe(0);
    expect(renderer.lost).toBe(0);
    expect(lifecycle.renderer).toBe(renderer);
    expect(lifecycle.scene).toBe(scene);
  });
});
