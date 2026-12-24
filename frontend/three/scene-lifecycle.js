// Freeze the 3D shelf on entering reader mode and release its GPU resources.
// Usage: const shelf = createShelfLifecycle(renderer, scene, { rebuild });
//   shelf.enterReader();  // pauses the loop, releases geometry/material/textures, drops the context
//   shelf.exitReader();   // rebuilds the scene via the rebuild() callback
//
// Apps whose reader shares the same WebGL renderer (Libris/Folio) pass
// `disposeRenderer: false` plus `release` / `restore` hooks so only the shelf's
// own resources are freed while the renderer stays alive for the open book.
//
// The default (`disposeRenderer: true`) force-loses the WebGL context. A lost
// context cannot be resumed: exitReader() requires rebuild (or restore) to
// return a new renderer on a fresh canvas and remounts that canvas.
function disposeMaterial(m) {
  if (!m) return;
  for (const key of Object.keys(m)) {
    const v = m[key];
    if (v && v.isTexture) v.dispose?.();
  }
  if (m.uniforms) {
    for (const u of Object.values(m.uniforms)) {
      const v = u && u.value;
      if (v && v.isTexture) v.dispose?.();
      else if (Array.isArray(v)) {
        for (const x of v) if (x && x.isTexture) x.dispose?.();
      }
    }
  }
  m.dispose?.();
}

function disposeObject(root) {
  if (!root) return;
  root.traverse?.((obj) => {
    obj.geometry?.dispose?.();
    const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
    for (const m of mats) disposeMaterial(m);
  });
}

function mountFreshCanvas(container, oldCanvas, nextCanvas) {
  if (!container || !nextCanvas) return;
  if (nextCanvas.parentNode === container) return;
  if (Array.isArray(container.children) && container.children.includes(nextCanvas)) return;
  if (oldCanvas && oldCanvas.parentNode === container) {
    if (typeof container.replaceChild === 'function') container.replaceChild(nextCanvas, oldCanvas);
    else oldCanvas.replaceWith?.(nextCanvas);
    return;
  }
  if (typeof container.appendChild === 'function') container.appendChild(nextCanvas);
}

export function createShelfLifecycle(renderer, scene, { rebuild, release, restore, pause, resume, disposeRenderer = true } = {}) {
  let frozen = false;
  let disposedRenderer = false;
  let currentRenderer = renderer;
  let currentScene = scene;
  let oldCanvas = null;
  let container = null;

  function clearScene() {
    const active = currentScene;
    if (!active) return;
    while (active.children.length) {
      const child = active.children[0];
      active.remove(child);
      disposeObject(child);
    }
  }

  return {
    get frozen() {
      return frozen;
    },
    get disposedRenderer() {
      return disposedRenderer;
    },
    get renderer() {
      return currentRenderer;
    },
    get scene() {
      return currentScene;
    },
    enterReader() {
      if (frozen) return false;
      frozen = true;
      if (pause) pause();
      else currentRenderer?.setAnimationLoop?.(null);

      if (release) release();
      else clearScene();

      if (disposeRenderer) {
        oldCanvas = currentRenderer?.domElement || null;
        container = oldCanvas?.parentNode || null;
        currentRenderer?.renderLists?.dispose?.();
        currentRenderer?.dispose?.();
        currentRenderer?.forceContextLoss?.();
        if (oldCanvas) {
          oldCanvas.width = 0;
          oldCanvas.height = 0;
        }
        disposedRenderer = true;
      }
      return true;
    },
    exitReader() {
      if (!frozen) return false;
      if (disposeRenderer && disposedRenderer) {
        const fn = rebuild || restore;
        if (!fn) {
          throw new Error('Cannot exit reader after WebGL context loss without a rebuild() callback');
        }
        const rebuilt = fn({ previousRenderer: currentRenderer, previousScene: currentScene, oldCanvas, container });
        if (!rebuilt || !rebuilt.renderer) {
          throw new Error('rebuild() must return a new renderer after WebGL context loss');
        }
        if (rebuilt.renderer === currentRenderer) {
          throw new Error('A disposed WebGLRenderer cannot be reused after context loss');
        }
        const nextCanvas = rebuilt.renderer.domElement;
        if (oldCanvas && nextCanvas && nextCanvas === oldCanvas) {
          throw new Error('A canvas whose WebGL context was force-lost must be replaced by a fresh canvas');
        }
        mountFreshCanvas(container, oldCanvas, nextCanvas);
        currentRenderer = rebuilt.renderer;
        if (rebuilt.scene !== undefined) currentScene = rebuilt.scene;
        disposedRenderer = false;
        frozen = false;
        oldCanvas = null;
        container = null;
        resume?.(currentRenderer, currentScene);
        return true;
      }
      frozen = false;
      (rebuild || restore)?.();
      resume?.(currentRenderer, currentScene);
      return true;
    },
  };
}

export { disposeObject as disposeSceneObject };
