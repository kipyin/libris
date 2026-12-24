// Freeze the 3D shelf on entering reader mode and fully release GPU resources on leave.
// Usage: const shelf = createShelfLifecycle(renderer, scene, { rebuild });
//   shelf.enterReader();  // stops the loop, disposes geometry/material/textures, drops the context
//   shelf.exitReader();   // rebuilds the scene via the rebuild() callback
export function createShelfLifecycle(renderer, scene, { rebuild }) {
  let frozen = false;

  function disposeObject(root) {
    root.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : obj.material ? [obj.material] : [];
      for (const m of mats) {
        for (const key of Object.keys(m)) {
          const v = m[key];
          if (v && v.isTexture) v.dispose();
        }
        m.dispose();
      }
    });
  }

  function clearScene() {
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
    enterReader() {
      if (frozen) return;
      frozen = true;
      renderer.setAnimationLoop(null); // stop the rAF-driven render loop
      clearScene();
      renderer.renderLists?.dispose?.();
      renderer.dispose(); // releases internal render targets and program caches
      // Drop the WebGL context so the GPU memory is returned while reading.
      renderer.forceContextLoss?.();
      renderer.domElement.width = 0;
      renderer.domElement.height = 0;
    },
    exitReader() {
      if (!frozen) return;
      frozen = false;
      // Recreate the context by letting the caller build a fresh renderer and scene.
      rebuild?.();
    },
  };
}
