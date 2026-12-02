import { api, state, loadMe, loadSite, logout } from './api.js';
import { avatarHtml, closeAllModals, esc, initOfflineBanner, loading, modal, toast, withPending } from './ui.js';
import { initTheme, themeButton } from './theme.js';

const view = document.getElementById('view');
window.__ccToast = toast;

function parseHash() {
  let h = location.hash.slice(1) || '/';
  const [path, qs] = h.split('?');
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  return { path: path || '/', query };
}

const routes = [
  { re: /^\/$/, load: () => import('./views/home.js') },
  { re: /^\/explore$/, load: () => import('./views/explore.js') },
  { re: /^\/p\/(\d+)$/, load: () => import('./views/project.js'), keys: ['id'] },
  { re: /^\/s\/([A-Za-z0-9_-]{4,32})$/, load: () => import('./views/share.js'), keys: ['token'] },
  { re: /^\/login$/, load: () => import('./views/auth.js') },
  { re: /^\/me$/, load: () => import('./views/me.js'), auth: true },
  { re: /^\/student$/, load: () => import('./views/me.js'), auth: true },
  { re: /^\/teacher$/, load: () => import('./views/teacher.js'), roles: ['teacher', 'admin'] },
  { re: /^\/admin$/, load: () => import('./views/admin.js'), roles: ['admin'] },
  { re: /^\/u\/(\d+)$/, load: () => import('./views/user.js'), keys: ['author'] },
];

const ROLE_HOME = { admin: '#/admin', teacher: '#/teacher', student: '#/student' };
const ROLE_LABEL = { admin: '管理员', teacher: '教师', student: '学生' };

function renderHeader() {
  const u = state.user;
  const area = document.getElementById('user-area');
  if (u) {
    const home = ROLE_HOME[u.role] || '#/student';
    area.innerHTML = `
      <div class="usermenu" id="usermenu">
        ${avatarHtml(u)}
        <div style="line-height:1.15">
          <div style="font-size:13px;font-weight:700">${esc(u.nickname)}</div>
          <div class="tiny muted">${ROLE_LABEL[u.role] || '用户'}</div>
        </div>
        <span class="muted" style="font-size:10px">▾</span>
      </div>`;
    const menu = area.querySelector('#usermenu');
    menu.addEventListener('click', () => {
      const links = [
        `<a class="btn ghost" href="${home}" data-close style="justify-content:flex-start">${u.role === 'admin' ? '⚙️ 管理后台' : u.role === 'teacher' ? '🏫 教师后台' : '🎒 学生后台'}</a>`,
        u.role === 'admin' ? `<a class="btn ghost" href="#/teacher" data-close style="justify-content:flex-start">🏫 教学中心</a>` : '',
        `<a class="btn ghost" href="#/me?tab=settings" data-close style="justify-content:flex-start">👤 账号设置</a>`,
      ].join('');
      modal({
        title: '账号',
        body: `<div class="col">${links}
          <button class="btn danger" id="do-logout" style="justify-content:flex-start">退出登录</button>
        </div>`,
        cancelText: '',
        okText: '关闭',
        onOk: () => true,
      }).mask.querySelector('#do-logout').addEventListener('click', () => {
        logout();
        location.hash = '#/';
        location.reload();
      });
    });
  } else {
    area.innerHTML = `<div class="row" style="gap:8px"><a class="btn ghost sm" href="#/login">登录</a><a class="btn primary sm" href="#/login?mode=register">注册</a></div>`;
  }

  const { path, query } = parseHash();
  const navKey = path === '/' ? '/' : path === '/explore' && query.type ? `/explore?type=${query.type}` : path;
  document.querySelectorAll('#nav a').forEach((a) => {
    a.classList.toggle('active', a.dataset.nav === navKey || (a.dataset.nav === '/explore' && path === '/explore' && !query.type));
  });
}

async function createProject(type, button) {
  if (!state.user) {
    toast('请先登录后再创作', 'err');
    location.hash = '#/login';
    return;
  }
  const run = async () => {
    try {
      const p = await api('/projects', { method: 'POST', body: { type } });
      location.href = `/studio/${type === 'python' ? 'python' : 'scratch'}.html?id=${p.id}`;
    } catch (e) {
      toast(e.message, 'err');
    }
  };
  return button ? withPending(button, run, '正在准备…') : run();
}

export function openCreateDialog() {
  const m = modal({
    title: '选择创作类型',
    body: `<div class="grid" style="grid-template-columns:1fr 1fr;gap:12px">
      <div class="card" data-t="scratch" role="button" tabindex="0" style="padding:18px;cursor:pointer;text-align:center">
        <div style="font-size:34px">🐱</div>
        <h3 style="margin:8px 0 4px;font-size:15px">Scratch 积木</h3>
        <div class="tiny muted">拖拽积木，让角色动起来</div>
      </div>
      <div class="card" data-t="python" role="button" tabindex="0" style="padding:18px;cursor:pointer;text-align:center">
        <div style="font-size:34px">🐍</div>
        <h3 style="margin:8px 0 4px;font-size:15px">Python 代码</h3>
        <div class="tiny muted">真实运行，可装第三方库</div>
      </div>
    </div>`,
    cancelText: '取消',
    okText: '',
    onOk: () => true,
  });
  m.mask.querySelectorAll('[data-t]').forEach((el) => {
    const choose = () => {
      if (el.getAttribute('aria-busy') === 'true') return;
      createProject(el.dataset.t, el);
    };
    el.addEventListener('click', choose);
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(); }
    });
  });
  m.mask.querySelector('[data-ok]').style.display = 'none';
}

document.getElementById('btn-create').addEventListener('click', (e) => {
  e.preventDefault();
  openCreateDialog();
});

/* ---------- 外观切换与离线提示 ---------- */
initTheme();
initOfflineBanner();
document.getElementById('theme-slot').appendChild(themeButton());

// 令牌过期 / 被吊销：统一跳登录页，并记下原本要去的页面（登录后自动回去）
window.addEventListener('cc:unauthorized', () => {
  if (location.hash.startsWith('#/login')) return;
  const next = location.hash || '#/';
  toast('登录已过期，请重新登录', 'err');
  location.hash = '#/login?next=' + encodeURIComponent(next);
});

/* ---------- 移动端导航 ---------- */
const navToggle = document.getElementById('nav-toggle');
const navScrim = document.getElementById('nav-scrim');
function setMenu(open) {
  document.body.classList.toggle('menu-open', open);
  navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}
navToggle.addEventListener('click', () => setMenu(!document.body.classList.contains('menu-open')));
navScrim.addEventListener('click', () => setMenu(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') setMenu(false);
});

function bindSearch(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    const q = el.value.trim();
    setMenu(false);
    el.blur();
    location.hash = q ? `#/explore?q=${encodeURIComponent(q)}` : '#/explore';
  });
}
bindSearch('global-search');
bindSearch('global-search-m');

let routeSeq = 0;
let routeController = null;
let viewCleanup = null;

async function route() {
  const seq = ++routeSeq;
  routeController?.abort();
  routeController = new AbortController();
  if (viewCleanup) {
    try { viewCleanup(); } catch {}
    viewCleanup = null;
  }
  const { path, query } = parseHash();
  const assertActive = () => {
    if (seq !== routeSeq || routeController.signal.aborted) throw new DOMException('Navigation cancelled', 'AbortError');
  };
  setMenu(false);
  closeAllModals();
  document.body.classList.toggle('share-mode', /^\/s\//.test(path));
  document.body.classList.toggle('dash-mode', /\/(admin|teacher|student|me)$/.test(path));
  renderHeader();
  let matched = null;
  for (const r of routes) {
    const m = path.match(r.re);
    if (m) { matched = { r, m }; break; }
  }
  if (!matched) {
    view.innerHTML = `<div class="container page"><div class="empty"><div class="icon">🧭</div><h3>这张地图还没有路线</h3><div class="muted">一起回到出发营地看看吧</div><a class="btn primary" href="#/">回到首页</a></div></div>`;
    return;
  }
  const { r, m } = matched;
  const params = {};
  (r.keys || []).forEach((k, i) => (params[k] = m[i + 1]));
  if (r.auth && !state.user) { location.hash = '#/login'; return; }
  if (r.roles && (!state.user || !r.roles.includes(state.user.role))) {
    const roleText = r.roles.includes('admin') && r.roles.includes('teacher') ? '老师或管理员' : r.roles.includes('admin') ? '管理员' : '老师';
    view.innerHTML = `<div class="container page"><div class="empty"><div class="icon">🔒</div><h3>这里需要${roleText}的钥匙</h3><div class="muted">换一个账号登录，就能进来啦</div><a class="btn primary" href="#/login" style="margin-top:12px">去登录</a></div></div>`;
    return;
  }
  window.scrollTo({ top: 0 });
  loading(view, '正在展开探险地图…');
  view.setAttribute('aria-busy', 'true');
  try {
    const mod = await r.load();
    assertActive();
    // 视图可以自己设 document.title（分享页会这么做），路由只负责兜底
    const titleBefore = document.title;
    let registeredCleanup = null;
    // 先登记清理函数再 assertActive：render 内部可能已经注册了定时器/监听器，
    // 如果这时恰好发生导航（assertActive 抛错），原来的写法会把清理函数丢掉，定时器继续跑。
    const registerCleanup = (fn) => {
      if (typeof fn === 'function') registeredCleanup = fn;
    };
    const cleanup = await mod.render(view, {
      params, query, signal: routeController.signal, assertActive,
      openCreateDialog, rerender: route,
      onCleanup: registerCleanup,
    });
    if (registeredCleanup || typeof cleanup === 'function') {
      const localCleanup = cleanup;
      viewCleanup = () => {
        if (registeredCleanup) { try { registeredCleanup(); } catch {} }
        if (typeof localCleanup === 'function') localCleanup();
      };
    }
    assertActive();
    if (document.title === titleBefore) {
      document.title = path === '/' ? (state.site?.name || 'CodeCamp') : `${({ '/explore': '作品地图', '/login': '探险通行证', '/student': '任务日志', '/me': '任务日志', '/teacher': '领队工作台', '/admin': '营地工具柜' })[path] || '作品探险'} · ${state.site?.name || 'CodeCamp'}`;
    }
  } catch (e) {
    if (e.name === 'AbortError' || seq !== routeSeq) return;
    view.innerHTML = `<div class="container page"><div class="empty"><div class="icon">🧭</div><h3>这条路暂时走不通</h3><div class="muted">${esc(e.message)}</div><button class="btn primary" id="retry-route" style="margin-top:12px">重新试试</button></div></div>`;
    view.querySelector('#retry-route')?.addEventListener('click', () => route());
  } finally {
    if (seq === routeSeq) view.removeAttribute('aria-busy');
  }
}

window.addEventListener('hashchange', route);

(async function boot() {
  const [siteResult, meResult] = await Promise.allSettled([loadSite(), loadMe()]);
  if (siteResult.status === 'fulfilled') {
    const site = siteResult.value;
    document.getElementById('site-name').textContent = site.name;
    document.title = site.name;
    const ver = document.getElementById('site-ver');
    if (ver) ver.textContent = site.version ? `CodeCamp v${site.version} · 本地部署` : '';
    document.querySelector('.brand')?.setAttribute('title', site.version ? `CodeCamp v${site.version}` : 'CodeCamp');
  }
  if (meResult.status === 'rejected' && meResult.reason?.code === 'NETWORK_ERROR') {
    toast(meResult.reason.message, 'err');
  }
  await route();
})();

export { createProject, route as rerender };
