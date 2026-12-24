// Freeze the 3D shelf on entering reader mode and release its GPU resources.
// Usage: const shelf = createShelfLifecycle(renderer, scene, { rebuild });
//   shelf.enterReader();  // pauses the loop, releases geometry/material/textures, drops the context
//   shelf.exitReader();   // rebuilds the scene via the rebuild() callback
//
// Apps whose reader shares the same WebGL renderer (Libris/Folio) pass
// `disposeRenderer: false` plus `release` / `restore` hooks so only the shelf's
// own resources are freed while the renderer stays alive for the open book.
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


export function createShelfLifecycle(renderer, scene, { rebuild, release, restore, pause, resume, disposeRenderer = true } = {}) {
  let frozen = false;
  let disposedRenderer = false;

  function clearScene() {
    if (!scene) return;
    while (scene.children.length) {
      const child = scene.children[0];
      scene.remove(child);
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
    enterReader() {
      if (frozen) return false;
      frozen = true;
      if (pause) pause();
      else renderer?.setAnimationLoop?.(null); // stop the rAF-driven render loop

      if (release) release();
      else clearScene();

      if (disposeRenderer) {
        renderer?.renderLists?.dispose?.();
        renderer?.dispose?.(); // releases internal render targets and program caches
        // Drop the WebGL context so the GPU memory is returned while reading.
        renderer?.forceContextLoss?.();
        if (renderer?.domElement) {
          renderer.domElement.width = 0;
          renderer.domElement.height = 0;
        }
        disposedRenderer = true;
      }
      return true;
    },
    exitReader() {
      if (!frozen) return false;
      frozen = false;
      if (disposeRenderer && disposedRenderer) {
        // A lost context cannot be resumed: the caller builds a fresh renderer and scene.
        disposedRenderer = false;
      }
      (rebuild || restore)?.();
      if (resume) resume();
      return true;
    },
  };
}

export { disposeObject as disposeSceneObject };
