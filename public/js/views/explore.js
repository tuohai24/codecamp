import { api, state } from '../api.js';
import { bindCards, empty, esc, toast, withPending, workCard } from '../ui.js';

export async function render(root, { query, signal }) {
  const type = query.type || '';
  const q = query.q || '';
  const sort = query.sort || 'new';
  const limit = 24;
  let offset = 0;
  let total = 0;

  root.innerHTML = `
  <div class="container page">
    <div class="page-title">
      <div><span class="eyebrow">EXPEDITION 02 · 发现路线</span><h1>作品地图</h1><div class="sub">沿着图章与路线，发现小伙伴们的奇妙创造</div></div>
      <div class="row">${state.user ? `<a class="btn primary" href="/studio/scratch.html">＋ 开始新探险</a>` : `<a class="btn primary" href="#/login?mode=register">领取探险通行证</a>`}</div>
    </div>
    <div class="card map-filter">
      <div class="row" id="type-filter">${[['', '全部作品'], ['scratch', '积木营地'], ['python', '代码小桥']].map(([v, l]) => `<button class="btn sm ${type === v ? 'primary' : 'ghost'}" data-type="${v}">${l}</button>`).join('')}</div>
      <div class="grow"></div>
      <div class="row" id="sort-filter">${[['new', '刚刚插旗'], ['hot', '最多脚印']].map(([v, l]) => `<button class="btn sm ${sort === v ? 'primary' : 'ghost'}" data-sort="${v}">${l}</button>`).join('')}</div>
      ${q ? `<span class="pill brand">搜索：${esc(q)}</span>` : ''}
    </div>
    <div id="list" aria-live="polite"></div>
    <div class="load-more"><button class="btn ghost hidden" id="more">继续沿地图发现</button></div>
  </div>`;

  const list = root.querySelector('#list');
  const moreBtn = root.querySelector('#more');
  const grid = document.createElement('div');
  grid.className = 'grid cards';

  async function load() {
    const requestedOffset = offset;
    const params = new URLSearchParams({ limit, offset: requestedOffset, sort });
    if (type) params.set('type', type);
    if (q) params.set('q', q);
    const res = await api('/projects?' + params, { signal });
    if (requestedOffset === 0) {
      list.innerHTML = '';
      if (!res.items.length) {
        list.innerHTML = empty('地图上暂时没有作品', '换一条路线，或者成为第一个插上作品小旗的探险家');
        moreBtn.classList.add('hidden');
        return;
      }
      list.appendChild(grid);
    }
    const page = document.createElement('div');
    page.className = 'contents';
    page.innerHTML = res.items.map(workCard).join('');
    bindCards(page);
    grid.append(...page.children);
    offset = requestedOffset + res.items.length;
    total = res.total;
    moreBtn.classList.toggle('hidden', offset >= total || !res.items.length);
    moreBtn.textContent = `继续沿地图发现（${offset} / ${total}）`;
  }

  // restore:false —— load() 会把按钮文案更新成新的分页计数，不能被 withPending 还原成旧值
  moreBtn.addEventListener('click', () => withPending(moreBtn, async () => {
    try { await load(); } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'err'); }
  }, '正在寻找…', { restore: false }));
  root.querySelectorAll('#type-filter button').forEach((b) => b.addEventListener('click', () => {
    // 切换类型时保留搜索词和排序，否则用户刚选的「最多脚印」会被悄悄重置
    const p = new URLSearchParams();
    if (b.dataset.type) p.set('type', b.dataset.type);
    if (q) p.set('q', q);
    if (sort && sort !== 'new') p.set('sort', sort);
    const qs = p.toString();
    location.hash = `#/explore${qs ? '?' + qs : ''}`;
  }));
  root.querySelectorAll('#sort-filter button').forEach((b) => b.addEventListener('click', () => {
    const p = new URLSearchParams();
    if (type) p.set('type', type);
    if (q) p.set('q', q);
    p.set('sort', b.dataset.sort);
    location.hash = '#/explore?' + p.toString();
  }));
  await load();
}
