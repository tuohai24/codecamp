const api = require('../../utils/api');
const auth = require('../../utils/auth');
const imageCache = require('../../utils/image-cache');

const TEMPLATE = `# 试试修改数字，看看输出有什么变化
for i in range(1, 6):
    print("*" * i)

print("Hello, CodeCamp!")
`;

/** 离开页面时后端仍然失败，就把内容存在本地，下次进新建页再问是否恢复 */
const DRAFT_KEY = 'cc_draft_py';
const LEAVE_MESSAGE = '代码还没保存，确定离开吗？';

Page({
  data: {
    id: 0,
    title: '',
    code: '',
    loading: false,
    saving: false,
    running: false,
    dirty: false,
    published: false,
    result: null,
    images: [],
    snippetIndex: -1,
  },

  snippets: [
    {
      name: '打印星星',
      code: 'for i in range(1, 6):\n    print("*" * i)\n',
    },
    {
      name: '计算平均分',
      code: 'scores = [88, 92, 79, 95]\nprint("平均分：", sum(scores) / len(scores))\nprint("最高分：", max(scores))\n',
    },
    {
      name: '猜数字',
      code: `import random
answer = random.randint(1, 10)
for guess in [5, 3, 7]:
    print("猜", guess, "→", "大了" if guess > answer else ("小了" if guess < answer else "对了"))
print("答案是", answer)
`,
    },
    {
      name: '画折线图',
      code: `import matplotlib.pyplot as plt
x = [1, 2, 3, 4, 5]
y = [2, 4, 3, 7, 6]
plt.plot(x, y, marker="o")
plt.title("我的折线图")
plt.show()
`,
    },
  ],

  onLoad(query) {
    this._images = imageCache.createScope('py');
    this._leaveSaving = null;
    this._creating = null;
    this._unloaded = false;
    if (!auth.ensureLogin()) return;
    if (query && query.id) {
      this.setData({ id: Number(query.id) });
      // 先兜底开一次离开确认，等作品加载完再按「有无改动」切换
      this.toggleLeaveAlert(true);
      this.load();
    } else {
      this.setData({ code: TEMPLATE, title: '未命名 Python 作品' });
      this._initial = { title: this.data.title, code: this.data.code };
      this.tryRestoreDraft();
    }
  },

  async load() {
    this.setData({ loading: true });
    try {
      const p = await api.project(this.data.id);
      const code = (p.data && p.data.code) || TEMPLATE;
      this.setData({
        title: p.title || '',
        code,
        published: !!p.published,
        dirty: false,
      });
      this._initial = { title: p.title || '', code };
      // 刚打开还没有改动，先关掉离开确认，有改动时再打开
      this.toggleLeaveAlert(false);
      wx.setNavigationBarTitle({ title: p.title || 'Python 创作' });
    } catch (e) {
      this.toggleLeaveAlert(false);
      wx.showToast({ title: e.message || '作品读取失败', icon: 'none' });
    } finally {
      this.setData({ loading: false });
    }
  },

  /** 开启/关闭「返回前确认」（低版本基础库没有这个 API，忽略即可） */
  toggleLeaveAlert(enable) {
    try {
      if (enable) wx.enableAlertBeforeUnload({ message: LEAVE_MESSAGE });
      else wx.disableAlertBeforeUnload({});
    } catch (e) {
      // 基础库不支持时没有系统确认框，靠 onUnload/onHide 自动保存兜底
    }
  },

  /** 当前编辑内容与上次保存的基准是否不同 */
  changed() {
    const init = this._initial || {};
    return String(this.data.code || '') !== String(init.code || '') || String(this.data.title || '') !== String(init.title || '');
  },

  snapshot() {
    return {
      title: String(this.data.title || '未命名 Python 作品').slice(0, 40),
      code: String(this.data.code || ''),
    };
  },

  onTitle(e) {
    this.setData({ title: e.detail.value, dirty: true });
    this.toggleLeaveAlert(true);
  },

  onCode(e) {
    this.setData({ code: e.detail.value, dirty: true });
    this.toggleLeaveAlert(true);
  },

  pickSnippet() {
    wx.showActionSheet({
      itemList: this.snippets.map((s) => s.name),
      success: (r) => {
        const s = this.snippets[r.tapIndex];
        this.setData({ code: s.code, dirty: true });
        this.toggleLeaveAlert(true);
      },
    });
  },

  /** 新建作品；并发调用（手动保存 / 离开自动保存）共用同一个请求，避免建出两份草稿 */
  ensureProject(snap) {
    if (this.data.id) return Promise.resolve(this.data.id);
    if (this._creating) return this._creating;
    const s = snap || this.snapshot();
    this._creating = api
      .createProject({
        type: 'python',
        title: s.title || '未命名 Python 作品',
        code: s.code,
      })
      .then(
        (p) => {
          const id = (p && p.id) || 0;
          this._creating = null;
          // 页面已经卸载时不必再刷新 UI
          if (id && !this._unloaded) this.setData({ id });
          return id;
        },
        (e) => {
          this._creating = null;
          throw e;
        }
      );
    return this._creating;
  },

  /** 手动保存（bindtap 会传事件对象，这里忽略参数） */
  save() {
    return this.persist(false);
  },

  async persist(silent) {
    if (this.data.saving) return false;
    this.setData({ saving: true });
    const snap = this.snapshot();
    try {
      const id = await this.ensureProject(snap);
      await api.updateProject(id, { title: snap.title, data: { code: snap.code } });
      wx.removeStorageSync(DRAFT_KEY);
      this._initial = snap;
      const stillDirty = this.changed();
      this.setData({ dirty: stillDirty });
      // 保存成功后关掉系统返回确认；保存过程中又改了内容则保留
      if (!stillDirty) this.toggleLeaveAlert(false);
      else this.toggleLeaveAlert(true);
      if (!silent) wx.showToast({ title: '已保存', icon: 'success' });
      return true;
    } catch (e) {
      // 请求层已经弹过具体错误（网络异常/超时等），这里保留编辑内容
      this.setData({ dirty: true });
      return false;
    } finally {
      this.setData({ saving: false });
    }
  },

  /** 离开/切后台时尽力保存：没有 id 就先建一个草稿，失败再存本地 */
  async saveOnLeave() {
    const id = this.data.id;
    if (!this.changed()) return;
    const snap = this.snapshot();
    try {
      if (id) {
        await api.updateProject(id, { title: snap.title, data: { code: snap.code } });
      } else {
        // 没有 id：先 POST 建一个草稿，再把最新内容补一次保存
        const newId = await this.ensureProject(snap);
        await api.updateProject(newId, { title: snap.title, data: { code: snap.code } });
      }
      wx.removeStorageSync(DRAFT_KEY);
      this._initial = snap;
      if (!this._unloaded) {
        this.setData({ dirty: false });
        this.toggleLeaveAlert(false);
      }
    } catch (e) {
      // 后端不可用（离线/域名没配好），把稿子留在本地，下次新建页提示恢复
      wx.setStorageSync(DRAFT_KEY, {
        title: snap.title,
        code: snap.code,
        id: this.data.id || 0,
        savedAt: Date.now(),
      });
    }
  },

  /** onHide 和 onUnload 可能连续触发，复用同一个保存 Promise，避免重复建作品 */
  persistOnLeave() {
    if (this._leaveSaving) return this._leaveSaving;
    this._leaveSaving = this.saveOnLeave().then(
      () => {
        this._leaveSaving = null;
      },
      () => {
        this._leaveSaving = null;
      }
    );
    return this._leaveSaving;
  },

  /** 新建页启动时，询问是否恢复上次没能保存的草稿 */
  tryRestoreDraft() {
    let draft = null;
    try {
      draft = wx.getStorageSync(DRAFT_KEY);
    } catch (e) {
      return;
    }
    if (!draft || !draft.code) return;
    wx.showModal({
      title: '发现未保存的草稿',
      content: '上次离开时没能保存到服务器，要恢复「' + (draft.title || '未命名 Python 作品') + '」的内容吗？',
      confirmText: '恢复',
      cancelText: '丢弃',
      success: (r) => {
        if (r.confirm) {
          const patch = { title: draft.title || this.data.title, code: draft.code, dirty: true };
          // 上次已经建过作品但没保存成功时，恢复后继续保存到同一份，避免重复建稿
          if (draft.id) patch.id = Number(draft.id);
          this.setData(patch);
          this.toggleLeaveAlert(true);
        } else {
          wx.removeStorageSync(DRAFT_KEY);
        }
      },
    });
  },

  async run() {
    if (this.data.running) return;
    if (!this.data.code.trim()) {
      wx.showToast({ title: '代码为空', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '运行中', mask: true });
    this.setData({ running: true, result: null, images: [] });
    // 先清掉上一轮图片，避免用户目录里越积越多（上限 10MB）
    if (this._images) this._images.reset();
    try {
      const res = await api.runPython(this.data.code);
      // 图片写到本地临时文件再给 WXML，base64 直接 setData 会超过 1MB 被静默丢弃
      const images = this._images ? await this._images.save(res.images || []) : [];
      if (!this._unloaded) this.setData({ result: res, images });
    } catch (e) {
      if (!this._unloaded) {
        this.setData({ result: { ok: false, stdout: '', stderr: e.message || '运行失败', ms: 0 } });
      }
    } finally {
      wx.hideLoading();
      if (!this._unloaded) this.setData({ running: false });
    }
  },

  async publish() {
    const ok = await this.persist(true);
    if (!ok) return;
    try {
      await api.updateProject(this.data.id, { published: 1 });
      this.setData({ published: true });
      wx.showToast({ title: '已发布到广场', icon: 'success' });
    } catch (e) {
      wx.showToast({ title: e.message || '发布失败', icon: 'none' });
    }
  },

  async saveAndBack() {
    if (this.changed()) {
      const ok = await this.persist(true);
      if (!ok) return;
    }
    this.toggleLeaveAlert(false);
    wx.navigateBack();
  },

  onHide() {
    // 切后台、被其它页面遮挡时也保存一次，避免丢稿
    this.persistOnLeave();
  },

  onUnload() {
    this._unloaded = true;
    this.toggleLeaveAlert(false);
    if (this._images) this._images.clear();
    // 没有 id 的新建页也会先建草稿；保存失败则写本地草稿
    this.persistOnLeave();
  },
});
