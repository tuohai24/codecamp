const api = require('./utils/api');
const auth = require('./utils/auth');
const config = require('./utils/config');
const { getBase } = require('./utils/request');
const imageCache = require('./utils/image-cache');

/** 本次启动是否已经提示过地址未配置（只在冷启动时提醒，不跟着页面切换重复弹） */
let baseTipShown = false;
/** 本地标记：整个安装只提醒一次，用户嫌烦不会每次启动都被弹 */
const BASE_TIP_KEY = 'cc_base_tip';

App({
  globalData: {
    site: null,
    user: null,
    ready: null,
    // Scratch / 分享页走 web-view，域名在 config.js 里配置
    h5Base: '',
  },

  onLaunch() {
    this.globalData.h5Base = config.H5_BASE;
    // 上次异常退出可能残留运行结果图片，冷启动兜底清理一次（用户目录只有 10MB）
    imageCache.clearAll();
    this.globalData.ready = this.bootstrap();
    this.checkBase();
  },

  /** 后端地址还是占位符时给一次友好提示，避免用户面对满屏「网络异常」 */
  checkBase() {
    if (baseTipShown || config.isConfigured(getBase())) return;
    try {
      if (wx.getStorageSync(BASE_TIP_KEY)) return;
    } catch (e) {
      // 本地存储不可用时仍然提示一次，避免用户完全不知道要改地址
    }
    baseTipShown = true;
    // 等首个页面渲染出来再弹，避免启动瞬间 modal 被页面切换盖掉
    setTimeout(() => {
      wx.showModal({
        title: '还没配置服务器地址',
        content:
          '当前服务器地址不是可用的 HTTPS 域名（可能还是占位地址，或是本地调试用的 http 地址），真机 / 正式版会连不上后端。请修改 miniprogram/utils/config.js 的 BASE_URL，或在「我的 → 关于 → 服务器地址」里填写已备案的 HTTPS 域名（需在微信公众平台配置 request 合法域名）。',
        confirmText: '去设置',
        cancelText: '稍后',
        success: (r) => {
          if (!r.confirm) return;
          wx.navigateTo({
            url: '/pages/about/about',
            fail: () => {
              // 页面还没就绪时忽略，用户仍可从「我的 → 关于」进入
            },
          });
        },
        complete: () => {
          // 用户看过（确认或关闭）后再记标记，避免弹窗被系统吞掉却再也不提示
          try {
            wx.setStorageSync(BASE_TIP_KEY, 1);
          } catch (e) {
            // 写不进去就下次冷启动再提示一次，可接受
          }
        },
      });
    }, 800);
  },

  /** 启动时并行拉站点信息与当前用户，失败不阻塞页面渲染 */
  async bootstrap() {
    const [site, user] = await Promise.all([
      api.site().catch(() => null),
      auth.fetchMe().catch(() => null),
    ]);
    this.globalData.site = site;
    this.globalData.user = user;
    return { site, user };
  },

  /** 等待启动数据就绪（页面 onLoad 里 await） */
  whenReady() {
    return this.globalData.ready || this.bootstrap();
  },

  async refreshUser() {
    const user = await auth.fetchMe().catch(() => null);
    this.globalData.user = user;
    return user;
  },

  async refreshSite() {
    const site = await api.site().catch(() => null);
    this.globalData.site = site;
    return site;
  },
});
