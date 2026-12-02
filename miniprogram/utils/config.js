/**
 * 后端地址配置
 *
 * ⚠️ 发布前必须把下面的占位地址改成你自己的域名，且满足：
 *   1. 已备案、支持 HTTPS、证书有效
 *   2. 在「微信公众平台 → 开发管理 → 开发设置 → 服务器域名」里加入 request 合法域名
 *
 * 本地调试：开发者工具右下角「详情 → 本地设置」勾选「不校验合法域名…」，
 * 然后把 BASE_URL 临时改成 http://127.0.0.1:3000。
 * 注意：真机 / 正式版只能用 HTTPS，所以「关于」页里只允许保存 https 地址。
 */

/** 占位地址：开箱不可用，仅用于提醒开发者改配置（isConfigured 会把它判为未配置） */
const PLACEHOLDER_URL = 'https://codecamp.example.com';

const BASE_URL = PLACEHOLDER_URL;

/** Scratch 创作页、分享页走 web-view，域名需配置为「业务域名」并下载校验文件放到 public/ 根目录 */
const H5_BASE = BASE_URL;

/** 小程序版本号，显示在「关于」页 */
const APP_VERSION = '1.0.0';

/**
 * 判断某个地址是否已经配置成真实可用的后端
 * 规则：必须是 https，且不能还是 example.com 占位域名
 * @param {string} [url] 不传时检查 BASE_URL；运行时请传 getBase() 的结果
 */
function isConfigured(url) {
  const u = String(url === undefined ? BASE_URL : url).trim();
  return /^https:\/\//i.test(u) && u.indexOf('example.com') < 0;
}

module.exports = { BASE_URL, PLACEHOLDER_URL, H5_BASE, APP_VERSION, isConfigured };
