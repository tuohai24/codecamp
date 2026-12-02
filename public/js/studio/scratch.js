/* 创作页外壳：编辑能力全部由官方 scratch-gui 提供，这里只负责登录、保存、发布 */
import { api, state, loadMe } from '../api.js';
import { initTheme } from '../theme.js';
import { esc, initOfflineBanner, toast, withPending } from '../ui.js';
import { SaveQueue } from '../save-queue.js';
import { mountAssignmentBrief } from './assignment-brief.js';
import { openShareDialog } from '../share.js';

initTheme();
initOfflineBanner();

const $ = (s) => document.querySelector(s);

let project = null;
let frame = null;
let frameReady = false;
let dirty = false;
let saving = null;
let saveQueue = null;
let autoTimer = null;
let ignoreChangedUntil = 0;

const HOST_PAGE = '/vendor/scratch-gui/host.html';

function setState(text, tone = '') {
  const el = $('#save-state');
  if (!el) return;
  el.textContent = text;
  el.className = 'pill ' + tone;
}

function showFrameError(message) {
  const mask = $('#frame-mask');
  if (!mask) return;
  mask.classList.remove('hide');
  mask.innerHTML = `<div style="text-align:center;padding:24px;max-width:420px">
    <div style="font-size:34px">💥</div>
    <div style="margin:10px 0 14px;line-height:1.7">${esc(message)}</div>
    <button class="btn primary" id="frame-retry">重新加载编辑器</button>
  </div>`;
  mask.querySelector('#frame-retry')?.addEventListener('click', () => location.reload());
}

function post(msg) {
  if (!frame || !frame.contentWindow) return;
  frame.contentWindow.postMessage(msg, location.origin);
}

function requestSave() {
  if (saving) return saving.promise;
  if (!frameReady) return Promise.reject(new Error('编辑器还没准备好'));
  saving = {};
  saving.promise = new Promise((resolve, reject) => {
    saving.resolve = resolve;
    saving.reject = reject;
    saving.timer = setTimeout(() => {
      if (!saving) return;
      saving = null;
      reject(new Error('保存超时，请重试'));
    }, 25000);
    post({ cc: 'save' });
  });
  return saving.promise;
}

function onMessage(ev) {
  if (!frame || ev.source !== frame.contentWindow || ev.origin !== location.origin) return;
  const d = ev.data || {};
  if (!d.__cc) return;

  if (d.cc === 'ready') {
    frameReady = true;
    ignoreChangedUntil = Date.now() + 2000;
    $('#frame-mask').classList.add('hide');
    setState(project && project.published ? '已发布' : '已保存');
  } else if (d.cc === 'changed') {
    if (Date.now() < ignoreChangedUntil) return;
    saveQueue?.touch();
    scheduleAutoSave();
  } else if (d.cc === 'saved') {
    const p = saving;
    saving = null;
    if (p) { clearTimeout(p.timer); p.resolve(d); }
  } else if (d.cc === 'error') {
    const p = saving;
    saving = null;
    const err = new Error(d.message || '编辑器出错了');
    if (p) { clearTimeout(p.timer); p.reject(err); }
    else if (!frameReady) showFrameError(err.message);
    else toast(err.message, 'err');
  }
}

async function save({ silent = false } = {}) {
  if (!project || !frameReady || !saveQueue) return false;
  try {
    // force：点「保存」时必须真的向编辑器要一次工程，
    // 不能因为队列觉得自己「干净」就直接返回（会提示已保存但什么都没写）。
    await saveQueue.save(undefined, { force: true });
    if (!silent) toast('已保存', 'ok');
    return true;
  } catch (e) {
    toast('保存失败：' + e.message, 'err');
    return false;
  }
}

async function publish() {
  const ok = await save({ silent: true });
  if (!ok) return;
  try {
    await api('/projects/' + project.id, { method: 'PATCH', body: { published: 1 } });
    project.published = 1;
    setState('已发布');
    toast('作品已经发布到地图上', 'ok');
    // 发布完成后直接进入作品页并弹出分享设置，省掉「再找分享按钮」这一步
    setTimeout(() => (location.href = '/#/p/' + project.id + '?share=1'), 800);
  } catch (e) {
    toast(e.message, 'err');
  }
}

function scheduleAutoSave() {
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (dirty && !saving) save({ silent: true });
  }, 45000);
}

/* ---------- 页面初始化 ---------- */
async function init() {
  await loadMe();
  if (!state.user) {
    location.href = '/#/login';
    return;
  }

  const id = new URLSearchParams(location.search).get('id');
  try {
    if (id) {
      project = await api('/projects/' + String(Number(id)));
      if (!project.isOwner && state.user.role !== 'admin') {
        document.body.innerHTML = `<div class="empty" style="padding-top:120px"><div class="icon">🔒</div><h3>不能编辑别人的作品</h3><a class="btn ghost" href="/#/p/${Number(id)}">查看作品</a></div>`;
        return;
      }
    } else {
      project = await api('/projects', { method: 'POST', body: { type: 'scratch' } });
      history.replaceState(null, '', '/studio/scratch.html?id=' + project.id);
    }
  } catch (e) {
    document.body.innerHTML = `<div class="empty" style="padding-top:120px"><div class="icon">💥</div><h3>${e.message}</h3><a class="btn ghost" href="/">返回首页</a></div>`;
    return;
  }

  $('#title').value = project.title || '未命名作品';
  saveQueue = new SaveQueue(async () => {
    const res = await requestSave();
    const body = { title: $('#title').value.trim() || '未命名作品' };
    if (res.thumb) body.thumb = res.thumb;
    await api('/projects/' + project.id, { method: 'PATCH', body });
  }, (status) => {
    dirty = status === 'dirty' || status === 'error';
    if (status === 'saving') setState('保存中…');
    else if (status === 'saved') setState(project.published ? '已发布' : '已保存');
    else if (status === 'dirty') setState('有未保存的修改', 'amber');
    else setState('保存失败，修改还在', 'pink');
  });

  // 从作业入口进入时展示作业要求；普通入口不会渲染任何东西
  mountAssignmentBrief({ projectId: project.id, onSave: () => save({ silent: true }) }).catch(() => {});

  frame = $('#gui');
  window.addEventListener('message', onMessage);
  // 官方 GUI 支持 ?locale= 参数，用它把界面语言固定成简体中文
  frame.src = HOST_PAGE + '?id=' + project.id + '&locale=zh-cn&v=20261018b';

  // 官方 GUI 首次加载体积较大，超时后给出提示但保留界面
  setTimeout(() => {
    const mask = $('#frame-mask');
    if (mask && !frameReady) {
      mask.innerHTML = '<div>编辑器加载较慢，请稍候…</div>';
    }
  }, 15000);

  $('#btn-save').addEventListener('click', (e) => withPending(e.currentTarget, () => save(), '保存中…'));
  $('#btn-publish').addEventListener('click', (e) => withPending(e.currentTarget, publish, '发布中…'));
  $('#btn-share').addEventListener('click', (e) => withPending(e.currentTarget, async () => {
    if (!project) return;
    // 分享页只对已发布作品开放：没发布就先保存并发布一次
    if (!project.published) {
      const ok = await save({ silent: true });
      if (!ok) return;
      try {
        await api('/projects/' + project.id, { method: 'PATCH', body: { published: 1 } });
        project.published = 1;
        setState('已发布');
        toast('作品已发布，可以分享啦', 'ok');
      } catch (e) {
        return toast(e.message, 'err');
      }
    }
    openShareDialog(project.id);
  }, '准备中…'));
  $('#title').addEventListener('input', () => {
    saveQueue.touch();
    scheduleAutoSave();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      save();
    }
  });

  window.addEventListener('beforeunload', (e) => {
    if (dirty) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

init().catch((e) => {
  console.error('创作页初始化失败', e);
  toast('页面初始化失败：' + e.message, 'err');
});
