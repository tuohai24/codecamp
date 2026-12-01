import { api, loadSite, state } from '../api.js';
import { bindCards, esc, workCard } from '../ui.js';

export async function render(root, { openCreateDialog, signal }) {
  const [site, latest, hot] = await Promise.all([
    state.site || loadSite(),
    api('/projects?limit=8&sort=new', { signal }),
    api('/projects?limit=4&sort=hot', { signal }),
  ]);
  const user = state.user;
  const slogan = site.slogan || '让每个孩子都能创造自己的作品';

  root.innerHTML = `
  <div class="container home-map">
    <section class="hero" aria-labelledby="hero-title">
      <div class="map-coordinate" aria-hidden="true">N 30° · 创造营地</div>
      <div class="hero-copy">
        <span class="hero-badge"><span class="stamp-dot"></span>小小探险家，准备出发</span>
        <h1 id="hero-title">${esc(slogan)}</h1>
        <p>沿着虚线路线，拼出会动的小猫，写下第一段代码。每一次尝试，都会在地图上留下新的足迹。</p>
        <div class="actions">
          <button class="btn lg primary" id="hero-create"><span aria-hidden="true">＋</span> 领取创作任务</button>
          <a class="btn lg outline" href="#/explore">打开作品地图 <span aria-hidden="true">↗</span></a>
        </div>
        <div class="hero-note"><span aria-hidden="true">✓</span> 自动保存足迹，随时可以回来继续</div>
        <div class="stats" aria-label="营地统计">
          <div><b>${site.stats.works}</b><span>件作品</span></div>
          <div><b>${site.stats.students}</b><span>位探险家</span></div>
          <div><b>${site.stats.teachers}</b><span>位领队</span></div>
          <div><b>${site.stats.assets}</b><span>份素材</span></div>
        </div>
      </div>
      <div class="hero-art" aria-label="从积木营地出发，经过代码小桥，到达作品山的探险地图" role="img">
        <svg class="map-drawing" viewBox="0 0 520 430" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <path class="map-island" d="M74 107C101 55 183 50 235 70C282 31 372 56 391 101C455 110 480 173 451 217C488 272 438 333 382 328C351 386 268 395 222 353C155 382 83 340 91 284C33 254 25 181 69 149L74 107Z"/>
          <path class="map-route" d="M116 282C131 212 206 264 224 188C244 109 320 190 354 121C375 79 404 90 418 108"/>
          <path class="map-river" d="M65 192C130 156 145 199 190 180C250 155 267 89 321 76"/>
          <g class="map-tree" transform="translate(102 121)"><path d="M17 43V61"/><path d="M17 0L0 39H34L17 0Z"/><path d="M17 12L4 48H30L17 12Z"/></g>
          <g class="map-tree" transform="translate(393 238)"><path d="M17 43V61"/><path d="M17 0L0 39H34L17 0Z"/><path d="M17 12L4 48H30L17 12Z"/></g>
          <g class="map-flag" transform="translate(383 73)"><path d="M4 0V65"/><path d="M6 3H49L38 20L49 36H6V3Z"/></g>
          <g class="map-camp" transform="translate(76 255)"><path d="M0 54L37 0L74 54H0Z"/><path d="M29 54L38 29L48 54"/></g>
          <g class="map-blocks" transform="translate(201 198)"><rect x="0" y="30" width="58" height="38" rx="7"/><rect x="55" y="4" width="66" height="42" rx="7"/><path d="M13 30V20H29V30M74 4V-6H91V4"/></g>
          <g class="map-code" transform="translate(272 129)"><rect width="85" height="66" rx="10"/><path d="M30 20L17 33L30 46M55 20L68 33L55 46M48 15L38 51"/></g>
          <g class="map-star" transform="translate(150 74)"><path d="M19 0L25 13L40 15L29 26L32 41L19 34L6 41L9 26L-2 15L13 13L19 0Z"/></g>
          <circle class="map-pin" cx="116" cy="282" r="9"/><circle class="map-pin" cx="224" cy="188" r="9"/><circle class="map-pin" cx="354" cy="121" r="9"/>
        </svg>
        <span class="map-label label-start">01 · 积木营地</span>
        <span class="map-label label-code">02 · 代码小桥</span>
        <span class="map-label label-top">03 · 作品山</span>
        <span class="map-compass" aria-hidden="true">N<span>＋</span></span>
        <span class="tape tape-a" aria-hidden="true"></span>
      </div>
    </section>

    <div class="section-title"><div><span class="section-kicker">CHOOSE YOUR TOOL</span><h2>今天，用什么来创造？</h2></div><span class="hint">两种工具，都能做出独一无二的作品</span></div>
    <div class="split-even home-modes">
      <a class="mode-card scratch" href="/studio/scratch.html">
        <div class="block-stack" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="grow"><span class="mode-index">路线 A / 拖一拖</span><h3>Scratch 积木工坊</h3><div class="mode-desc">把彩色积木拼起来，让角色走路、说话、玩游戏。</div><span class="mode-tags">适合第一次创作 · 自动保存</span></div>
        <span class="mode-go" aria-hidden="true">→</span>
      </a>
      <a class="mode-card python" href="/studio/python.html">
        <div class="code-ticket" aria-hidden="true"><span>&gt;_</span><i>print</i><i>(“你好”)</i></div>
        <div class="grow"><span class="mode-index">路线 B / 写一写</span><h3>Python 代码实验室</h3><div class="mode-desc">写下短短几行代码，画出图形，让想法真的运行。</div><span class="mode-tags">适合代码小达人 · 即时运行</span></div>
        <span class="mode-go" aria-hidden="true">→</span>
      </a>
    </div>

    <div class="section-title"><div><span class="section-kicker">YOUR FIRST EXPEDITION</span><h2>第一次探险，只要三步</h2></div><span class="hint">跟着路标走，不会迷路</span></div>
    <div class="steps">
      <div class="step-card"><span class="step-num">01</span><span class="step-mark" aria-hidden="true">⚑</span><h3>挑选一条路线</h3><p>喜欢拼图就选积木，喜欢打字就选代码。</p></div>
      <div class="step-card"><span class="step-num">02</span><span class="step-mark" aria-hidden="true">✎</span><h3>动手试一试</h3><p>拼一拼、写一写，点运行看看会发生什么。</p></div>
      <div class="step-card"><span class="step-num">03</span><span class="step-mark" aria-hidden="true">★</span><h3>插上作品小旗</h3><p>发布作品，让同学沿着地图找到你的创造。</p></div>
    </div>

    ${hot.items.length ? `<div class="section-title"><div><span class="section-kicker">POPULAR LANDMARKS</span><h2>大家常去的作品地标</h2></div><span class="hint">点赞和浏览最多的创造</span></div>
    <div class="grid cards">${hot.items.map(workCard).join('')}</div>` : ''}

    <div class="section-title"><div><span class="section-kicker">NEW DISCOVERIES</span><h2>刚刚被发现的新作品</h2></div><a class="map-link" href="#/explore">展开完整地图 →</a></div>
    <div class="grid cards" id="latest-grid">
      ${latest.items.length ? latest.items.map(workCard).join('') : '<div class="empty"><div class="icon">⚑</div><h3>地图上还没有小旗</h3><div>成为第一个发布作品的小探险家吧</div></div>'}
    </div>

    <section class="field-kit" aria-labelledby="kit-title">
      <div class="field-kit-head"><span class="section-kicker">FIELD NOTES</span><h2 id="kit-title">探险背包里的好帮手</h2><p>从课堂任务到素材工具，需要的东西都装在这里。</p></div>
      <div class="field-kit-grid">
        ${[['01','任务清单','接收老师布置的任务，提交作品后还能收到评语。'],['02','素材口袋','角色、背景和声音，都可以装进你的新作品。'],['03','同行班级','和同班同学一起学习，互相发现新的点子。'],['04','创作留言','给喜欢的作品点赞，也写下真诚的鼓励。']].map(([n,t,d]) => `<article><b>${n}</b><div><h3>${t}</h3><p>${d}</p></div></article>`).join('')}
      </div>
    </section>
    <div class="map-end" aria-hidden="true"><span>起点</span><i></i><b>每一次尝试，都是新发现</b><i></i><span>再出发</span></div>
  </div>`;

  bindCards(root);
  root.querySelectorAll('a[href^="/studio/"]').forEach((a) => {
    if (!user) {
      a.addEventListener('click', (e) => {
        e.preventDefault();
        location.hash = '#/login';
      });
    }
  });
  root.querySelector('#hero-create').addEventListener('click', () => openCreateDialog());
}
