export function initOfflineBanner() {
  const banner = document.getElementById('offline-banner');
  if (!banner) return;
  const paint = () => { banner.hidden = navigator.onLine; };
  paint();
  window.addEventListener('online', () => {
    paint();
    toast('网络恢复了，可以继续啦', 'ok');
  });
  window.addEventListener('offline', paint);
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function timeAgo(iso) {
  if (!iso) return '';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const d = Math.max(1, Math.floor((Date.now() - t) / 1000));
  if (d < 60) return '刚刚';
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)} 天前`;
  return new Date(iso).toLocaleDateString('zh-CN');
}

// 时间戳都是 UTC ISO 串：直接 slice(0,10) 会在凌晨显示成前一天（UTC+8 的 0:00-8:00）
export const fmtDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
export const fmtDateTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }).slice(0, 16) : '');

export function commentListHtml(comments, emptyText = '还没有评论，留下第一张鼓励便签吧') {
  return comments.length ? comments.map((c) => `<div class="comment">
    ${avatarHtml({ nickname: c.nickname, avatar: c.avatar })}
    <div class="grow"><div class="meta"><b style="color:var(--text)">${esc(c.nickname)}</b><span>${timeAgo(c.created_at)}</span></div><div class="content">${esc(c.content)}</div></div>
  </div>`).join('') : `<div class="muted tiny">${esc(emptyText)}</div>`;
}

export function toast(msg, type = '') {
  let box = document.getElementById('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.appendChild(box);
  }
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.setAttribute('role', type === 'err' ? 'alert' : 'status');
  el.innerHTML = `<span aria-hidden="true">${type === 'err' ? '⚠️' : type === 'ok' ? '✅' : '💡'}</span><span>${esc(msg)}</span>`;
  box.appendChild(el);
  setTimeout(() => {
    el.style.transition = '0.25s';
    el.style.opacity = '0';
    el.style.transform = 'translateX(16px)';
    setTimeout(() => el.remove(), 260);
  }, 2600);
}

export function avatarHtml(user, size = '') {
  if (!user) return `<span class="avatar ${size}">?</span>`;
  const name = user.nickname || user.username || '?';
  if (user.avatar) return `<img class="avatar ${size}" src="${esc(user.avatar)}" alt="${esc(name)}" />`;
  return `<span class="avatar ${size}">${esc(name.slice(0, 1))}</span>`;
}

export const typeLabel = (t) => (t === 'python' ? 'Python' : 'Scratch');
export const typeIcon = (t) => (t === 'python' ? '🐍' : '🐱');
export function typeBadge(t) {
  return `<span class="type-badge ${t === 'python' ? 'py' : 'sc'}">${typeIcon(t)} ${typeLabel(t)}</span>`;
}

let modalId = 0;
const openModals = new Set();
export function modal({ title, body, okText = '确定', cancelText = '取消', onOk, width, danger = false }) {
  const mask = document.createElement('div');
  const previousFocus = document.activeElement;
  const titleId = `modal-title-${++modalId}`;
  let pending = false;
  let closed = false;
  mask.className = 'modal-mask';
  mask.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="${titleId}" ${width ? `style="max-width:${width}px"` : ''}>
      <div class="modal-head"><h3 id="${titleId}">${esc(title)}</h3><button class="icon-btn" data-close aria-label="关闭对话框">✕</button></div>
      <div class="modal-body"></div>
      <div class="modal-foot">
        ${cancelText ? `<button class="btn ghost" data-close>${esc(cancelText)}</button>` : ''}
        <button class="btn ${danger ? 'danger' : 'primary'}" data-ok>${esc(okText)}</button>
      </div>
    </div>`;
  const bodyEl = mask.querySelector('.modal-body');
  if (typeof body === 'string') bodyEl.innerHTML = body;
  else if (body) bodyEl.appendChild(body);
  document.body.appendChild(mask);
  document.body.classList.add('modal-open');
  const close = (force = false) => {
    if (closed || (pending && !force)) return;
    closed = true;
    openModals.delete(close);
    mask.dispatchEvent(new CustomEvent('modalclose'));
    mask.remove();
    document.removeEventListener('keydown', onKey);
    if (!document.querySelector('.modal-mask')) document.body.classList.remove('modal-open');
    if (previousFocus?.isConnected) previousFocus.focus();
  };
  openModals.add(close);
  const onKey = (e) => {
    if ([...openModals].at(-1) !== close) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    if (e.key !== 'Tab') return;
    const items = [...mask.querySelectorAll('button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),select:not([disabled]),[tabindex="0"]')].filter((el) => el.offsetParent !== null);
    if (!items.length) return;
    const first = items[0], last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  document.addEventListener('keydown', onKey);
  mask.addEventListener('click', (e) => {
    if (e.target === mask || e.target.closest?.('[data-close]')) close();
  });
  mask.querySelector('[data-ok]').addEventListener('click', async (e) => {
    if (pending) return;
    if (!onOk) return close();
    const btn = e.currentTarget;
    pending = true;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      const r = await onOk(mask);
      pending = false;
      if (r !== false) close();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      pending = false;
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
    }
  });
  setTimeout(() => (mask.querySelector('input, textarea, select, button') || mask.querySelector('.modal')).focus(), 30);
  return { mask, close, body: bodyEl };
}

export function closeAllModals() {
  for (const close of [...openModals]) close(true);
}

export function confirmDialog(text, { okText = '确定删除', danger = true } = {}) {
  return new Promise((resolve) => {
    const m = modal({
      title: '请确认',
      body: `<p class="muted" style="margin:0">${esc(text)}</p>`,
      okText,
      danger,
      onOk: () => {
        resolve(true);
        return true;
      },
      cancelText: '取消',
    });
    m.mask.addEventListener('modalclose', () => resolve(false), { once: true });
  });
}

export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = reject;
    fr.readAsDataURL(file);
  });
}

export function workCard(p) {
  const thumb = p.thumb
    ? `<img src="${esc(p.thumb)}" alt="${esc(p.title)}" loading="lazy" />`
    : `<div class="ph">${typeIcon(p.type)}</div>`;
  return `
  <article class="work-card" data-id="${p.id}" tabindex="0" role="link" aria-label="打开作品：${esc(p.title)}">
    <a class="work-card-link" href="#/p/${p.id}" tabindex="-1" aria-hidden="true">
    <div class="work-thumb">${thumb}${typeBadge(p.type)}</div>
    <div class="work-body">
      <h3>${esc(p.title)}</h3>
      <div class="desc">${esc(p.description || '这个作品还没有简介')}</div>
      <div class="work-meta">
        <span>${avatarHtml({ nickname: p.nickname, avatar: p.avatar }, 'sm')}</span>
        <span>${esc(p.nickname || '匿名')}</span>
        <span class="dot">·</span>
        <span>❤ ${p.likes ?? 0}</span>
        <span class="grow"></span>
        <span>👁 ${p.views ?? 0}</span>
      </div>
    </div>
    </a>
  </article>`;
}

export function bindCards(root) {
  root.querySelectorAll('.work-card[data-id]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (!e.target.closest('a')) location.hash = '#/p/' + el.dataset.id;
    });
    el.addEventListener('keydown', (e) => {
      if (e.target === el && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        location.hash = '#/p/' + el.dataset.id;
      }
    });
  });
}

const pendingButtons = new WeakSet();
/**
 * 按钮「处理中」包装。
 * restore=false 时不再把按钮文案还原成旧 HTML —— 任务自己改了文案（例如分页计数）时需要。
 */
export async function withPending(button, task, label = '处理中…', { restore = true } = {}) {
  if (!button || pendingButtons.has(button)) return undefined;
  pendingButtons.add(button);
  const oldHtml = button.innerHTML;
  const wasDisabled = button.disabled;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  if (label) button.textContent = label;
  try { return await task(); }
  finally {
    pendingButtons.delete(button);
    if (button.isConnected) {
      button.disabled = wasDisabled;
      if (label && restore) button.innerHTML = oldHtml;
      button.removeAttribute('aria-busy');
    }
  }
}

export function stateBlock(kind, title, desc = '', action = '') {
  const icons = { loading: '⌛', empty: '⚑', error: '!', offline: '×' };
  return `<div class="empty state-${esc(kind)}" role="${kind === 'error' || kind === 'offline' ? 'alert' : 'status'}"><div class="icon" aria-hidden="true">${icons[kind] || '🗺️'}</div><h3>${esc(title)}</h3><div>${esc(desc)}</div>${action}</div>`;
}

export function loading(root, text = '加载中...') {
  root.innerHTML = `<div class="container page">${stateBlock('loading', text, '马上就好，请稍等一下')}</div>`;
}

export function empty(title, desc = '', action = '') {
  return `<div class="empty"><div class="icon">⚑</div><h3>${esc(title)}</h3><div>${esc(desc)}</div>${action}</div>`;
}
