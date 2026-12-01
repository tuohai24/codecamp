import { api, state } from '../api.js';
import { bindCards, esc, workCard } from '../ui.js';
import { openCreateDialog } from '../app.js';

export async function render(root) {
  const [site, latest, hot] = await Promise.all([
    api('/site'),
    api('/projects?limit=8&sort=new'),
    api('/projects?limit=4&sort=hot'),
  ]);
  const user = state.user;
  const slogan = site.slogan || '让每个孩子都能创造自己的作品';

  root.innerHTML = `
  <div class="container">
    <section class="hero">
      <div class="hero-copy">
        <span class="hero-badge">🌈 快乐学编程 · 从第一块积木开始</span>
        <h1>${esc(slogan)}</h1>
        <p>拖一拖积木，小猫咪就会走路；敲几行 Python，画出彩色星星。做好的作品，还能分享给全班同学看。</p>
        <div class="actions">
          <button class="btn lg primary" id="hero-create">✨ 开始创作</button>
          <a class="btn lg outline" href="#/explore">🌈 逛作品乐园</a>
        </div>
        <div class="stats">
          <div><b>${site.stats.works}</b><span>小作品</span></div>
          <div><b>${site.stats.students}</b><span>小创作者</span></div>
          <div><b>${site.stats.teachers}</b><span>编程老师</span></div>
          <div><b>${site.stats.assets}</b><span>素材贴纸</span></div>
        </div>
      </div>
      <div class="hero-art" aria-hidden="true">
        <div class="hero-ring"></div>
        <div class="hero-bubble b1"><span class="emoji">🐱</span>拖积木</div>
        <div class="hero-bubble b2"><span class="emoji">🐍</span>写代码</div>
        <div class="hero-bubble b3"><span class="emoji">🎨</span>做作品</div>
        <div class="hero-bubble b4"><span class="emoji">⭐</span>得星星</div>
        <div class="hero-rocket">🚀</div>
        <span class="hero-spark s1">✨</span>
        <span class="hero-spark s2">⭐</span>
        <span class="hero-spark s3">💫</span>
      </div>
    </section>

    <div class="section-title"><h2>想玩哪一种？</h2><span class="hint">点开就能用，作品会自动保存</span></div>
    <div class="split-even home-modes">
      <a class="mode-card scratch" href="/studio/scratch.html">
        <div class="mode-ico">🐱</div>
        <div class="grow">
          <h3>积木编程</h3>
          <div class="mode-desc">把积木拼一拼，让角色动起来</div>
        </div>
        <span class="mode-go">→</span>
      </a>
      <a class="mode-card python" href="/studio/python.html">
        <div class="mode-ico">🐍</div>
        <div class="grow">
          <h3>代码编程</h3>
          <div class="mode-desc">敲一敲代码，画出会跑的图形</div>
        </div>
        <span class="mode-go">→</span>
      </a>
    </div>

    <div class="section-title"><h2>三步做出小作品</h2><span class="hint">第一次玩也不会迷路</span></div>
    <div class="steps">
      <div class="step-card">
        <span class="step-num">1</span>
        <h3>选一个玩法</h3>
        <p>积木编程或代码编程，喜欢哪个点哪个。</p>
      </div>
      <div class="step-card">
        <span class="step-num">2</span>
        <h3>拖一拖、写一写</h3>
        <p>拼好积木或敲几行代码，按运行看看效果。</p>
      </div>
      <div class="step-card">
        <span class="step-num">3</span>
        <h3>分享给同学</h3>
        <p>点发布，作品就会出现在作品乐园里啦。</p>
      </div>
    </div>

    ${hot.items.length ? `<div class="section-title"><h2>🔥 大家都在玩</h2><span class="hint">按点赞和浏览排排队</span></div>
    <div class="grid cards">${hot.items.map(workCard).join('')}</div>` : ''}

    <div class="section-title"><h2>✨ 最新作品</h2><a class="hint" href="#/explore" style="margin-left:auto">看全部 →</a></div>
    <div class="grid cards" id="latest-grid">
      ${latest.items.length ? latest.items.map(workCard).join('') : '<div class="empty"><div class="icon">🫧</div><h3>还没有作品</h3><div>快来当第一个发布作品的小朋友吧</div></div>'}
    </div>

    <div class="section-title"><h2>这里还有什么</h2><span class="hint">给同学、老师和爸爸妈妈准备的小工具</span></div>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px">
      ${[
        ['📚', '作业小任务', '老师布置作业，你提交作品，老师会留下评语和分数'],
        ['🎨', '素材百宝箱', '小猫、小狗、星星、森林，都能拖进作品里'],
        ['🏫', '我的班级', '和同班同学一起学，作品互相看得见'],
        ['💬', '作品乐园', '发布、点赞、留言，让好作品被大家看见'],
      ]
        .map(
          ([i, t, d]) => `<div class="feature-card">
            <div class="feature-ico">${i}</div>
            <h3>${t}</h3>
            <p>${d}</p>
          </div>`
        )
        .join('')}
    </div>
    <div style="height:32px"></div>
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
