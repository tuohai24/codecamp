/* 社区作品播放器：按需加载官方 Scratch 运行库 */
import { createEngine, loadSb3, STAGE_W, STAGE_H } from './engine.js';

let loading = null;
function loadLibs() {
  if (window.VirtualMachine && window.ScratchRender && window.ScratchStorage) return Promise.resolve();
  if (loading) return loading;
  const files = ['/vendor/scratch/scratch-storage.js', '/vendor/scratch/scratch-render.js', '/vendor/scratch/scratch-vm.js'];
  loading = Promise.all(files.map((src) => new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = false; // 并行下载，仍按依赖顺序执行
    s.onload = resolve;
    s.onerror = () => reject(new Error('Scratch 运行库加载失败：' + src));
    document.head.appendChild(s);
  }))).then(() => { loading = null; }).catch((e) => { loading = null; throw e; });
  return loading;
}

export async function mountPlayer(container, { projectId, maxWidth = 640, signal } = {}) {
  await loadLibs();
  if (signal?.aborted) throw new DOMException('Navigation cancelled', 'AbortError');
  container.innerHTML = `<canvas class="player-canvas" width="${STAGE_W}" height="${STAGE_H}"></canvas>`;
  const canvas = container.querySelector('canvas');
  canvas.style.cssText = `width:100%;max-width:${maxWidth}px;aspect-ratio:4/3;border-radius:10px;background:#87ceeb;display:block`;
  const engine = createEngine(canvas);
  const { vm } = engine;
  let destroyed = false;
  const instance = {
    vm,
    start: () => { if (!destroyed) vm.greenFlag(); },
    stop: () => { if (!destroyed) vm.stopAll(); },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      engine.detachInput();
      try { vm.stopAll(); } catch {}
      try { vm.runtime.dispose(); } catch {}
      try { engine.renderer.dispose(); } catch {}
      if (window.__lastPlayer === instance) delete window.__lastPlayer;
    },
  };
  try {
    await loadSb3(vm, `/api/projects/${projectId}/sb3`, { signal });
    if (signal?.aborted) throw new DOMException('Navigation cancelled', 'AbortError');
    window.__lastPlayer = instance;
    return instance;
  } catch (e) {
    instance.destroy();
    throw e;
  }
}
