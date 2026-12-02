const api = require('../../utils/api');
const auth = require('../../utils/auth');
const { APP_VERSION, BASE_URL, isConfigured } = require('../../utils/config');
const { getBase, setBase } = require('../../utils/request');

/** 去掉首尾空白和结尾多余的 / */
const normalizeBase = (v) => String(v || '').trim().replace(/\/+$/, '');

Page({
  data: {
    appVersion: APP_VERSION,
    server: '',
    base: '',
    configured: false,
    siteName: '',
    allowRegister: false,
    editing: false,
    baseInput: '',
    wxBound: false,
  },

  onShow() {
    this.load();
  },

  async load() {
    const user = auth.current();
    const base = getBase();
    this.setData({
      base,
      configured: isConfigured(base),
      wxBound: !!(user && user.wxBound),
    });
    try {
      const s = await api.site();
      this.setData({
        server: (s && s.version) || '-',
        siteName: (s && s.name) || '',
        allowRegister: !!(s && s.allowRegister),
      });
    } catch (e) {
      // 地址没配置好时拿不到站点信息，保持默认文案即可
      this.setData({ server: '-' });
    }
  },

  openEdit() {
    this.setData({ editing: true, baseInput: this.data.base });
  },
  closeEdit() {
    this.setData({ editing: false });
  },
  onBaseInput(e) {
    this.setData({ baseInput: e.detail.value });
  },
  saveBase() {
    const raw = String(this.data.baseInput || '').trim();
    // 清空 = 恢复 config.js 里的默认地址
    if (!raw) {
      setBase('');
      wx.showToast({ title: '已恢复默认地址', icon: 'success' });
      this.setData({ editing: false, base: getBase(), configured: isConfigured(getBase()) });
      this.load();
      return;
    }
    const v = normalizeBase(raw);
    if (!/^https:\/\//i.test(v)) {
      wx.showToast({ title: '微信小程序只能用 https 且需在公众平台配置合法域名', icon: 'none', duration: 3000 });
      return;
    }
    if (/example\.com/i.test(v)) {
      wx.showToast({
        title: '不能用 example.com 占位地址：微信小程序只能用 https 且需在公众平台配置合法域名',
        icon: 'none',
        duration: 3000,
      });
      return;
    }
    setBase(v === normalizeBase(BASE_URL) ? '' : v);
    wx.showToast({ title: '已切换服务器', icon: 'success' });
    this.setData({ editing: false, base: getBase(), configured: isConfigured(getBase()) });
    this.load();
  },

  clearCache() {
    wx.showModal({
      title: '清除本地数据',
      content: '会清除登录状态与本地设置，需要重新登录（服务器上的作品和作业不受影响）',
      success: (r) => {
        if (!r.confirm) return;
        auth.logout();
        setBase('');
        wx.showToast({ title: '已清除', icon: 'success' });
        this.load();
      },
    });
  },

  copyBase() {
    wx.setClipboardData({ data: this.data.base, success: () => wx.showToast({ title: '已复制', icon: 'none' }) });
  },

  goLogin() {
    wx.navigateTo({ url: '/pages/login/login' });
  },
});
