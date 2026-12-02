const { BASE_URL } = require('./config');

const TOKEN_KEY = 'cc_token';
const BASE_KEY = 'cc_base';
/** 小程序页面等待上限：15s 足够慢网络返回，也不会让用户干等到 20s */
const TIMEOUT = 15000;

/** 简单去重：500ms 内相同文案只弹一次（页面 catch 和请求层各弹一遍的情况） */
let lastToastText = '';
let lastToastTime = 0;

function showError(message, fallback) {
  const text = String(message || fallback || '操作失败');
  const now = Date.now();
  if (text === lastToastText && now - lastToastTime < 500) return;
  lastToastText = text;
  lastToastTime = now;
  wx.showToast({ title: text, icon: 'none', duration: 2200 });
}

function getBase() {
  return wx.getStorageSync(BASE_KEY) || BASE_URL;
}

function setBase(url) {
  if (url) wx.setStorageSync(BASE_KEY, String(url).replace(/\/+$/, ''));
  else wx.removeStorageSync(BASE_KEY);
}

function getToken() {
  return wx.getStorageSync(TOKEN_KEY) || '';
}

function setToken(token) {
  if (token) wx.setStorageSync(TOKEN_KEY, token);
  else wx.removeStorageSync(TOKEN_KEY);
}

function currentRoute() {
  const pages = getCurrentPages();
  const cur = pages[pages.length - 1];
  return (cur && cur.route) || '';
}

let redirecting = false;
/** 登录态失效：清掉本地 token 后重启到登录页（reLaunch 避免用户按返回又回到需要登录的页面） */
function toLogin() {
  if (redirecting) return;
  if (currentRoute().indexOf('login') >= 0) return;
  redirecting = true;
  setTimeout(() => {
    redirecting = false;
  }, 1200);
  wx.reLaunch({
    url: '/pages/login/login',
    fail: () => {
      // reLaunch 极少失败（比如页面栈异常），退回普通跳转，至少能重新登录
      wx.navigateTo({ url: '/pages/login/login' });
      redirecting = false;
    },
  });
}

/**
 * 统一请求：自动带 token、统一错误提示、401 跳登录
 * @param {string} path 以 / 开头的接口路径
 * @param {{method?:string, data?:object, silent?:boolean, auth?:boolean}} options
 */
function request(path, options) {
  const opts = options || {};
  const method = opts.method || 'GET';
  const silent = !!opts.silent;
  return new Promise((resolve, reject) => {
    const header = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (opts.auth !== false && token) header.Authorization = 'Bearer ' + token;

    wx.request({
      url: getBase() + path,
      method,
      data: opts.data,
      header,
      timeout: TIMEOUT,
      success(res) {
        const body = res.data;
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body);
          return;
        }
        const message = (body && body.error) || '请求失败（' + res.statusCode + '）';
        if (res.statusCode === 401) {
          setToken('');
          try {
            const app = getApp();
            if (app) app.globalData.user = null;
          } catch (e) {
            // 冷启动阶段 getApp 可能还不可用，token 已清掉即可
          }
          if (currentRoute().indexOf('login') < 0) {
            showError('登录已过期，请重新登录');
            toLogin();
          }
        } else if (!silent) {
          showError(message);
        }
        const err = new Error(message);
        err.status = res.statusCode;
        err.body = body;
        reject(err);
      },
      fail(e) {
        const msg = String((e && e.errMsg) || '');
        let message = /timeout/i.test(msg) ? '请求超时，请检查网络后重试' : '网络异常，请稍后重试';
        if (/url not in domain list/i.test(msg)) {
          message = '域名未配置：请在小程序后台加入 request 合法域名';
        }
        if (!silent) showError(message);
        const err = new Error(message);
        err.status = 0;
        err.raw = e;
        err.timeout = /timeout/i.test(msg);
        reject(err);
      },
    });
  });
}

module.exports = { request, getToken, setToken, getBase, setBase, showError };
