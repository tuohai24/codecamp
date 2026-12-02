'use strict';
/**
 * 极简内存限流（固定窗口计数）。
 *
 * 单进程部署足够用：没有引入 Redis，也不依赖外部服务。
 * 多实例部署时每个实例各自计数，限流是「每实例」而非「全站」，这点请在扩容时注意。
 */
const { HttpError } = require('./http-util');

const buckets = new Map(); // key -> { n, resetAt }
const MAX_BUCKETS = 20000;

/** 取客户端 IP：默认用 socket 地址；部署在反代后面时设置 TRUST_PROXY=1 */
function clientIp(req) {
  if (!req) return 'unknown';
  if (process.env.TRUST_PROXY === '1') {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff) return xff;
  }
  return req.socket?.remoteAddress || 'unknown';
}

/**
 * 记一次并判断是否超限。
 * @returns {{ok:boolean, retryAfter:number}}
 */
function hit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { n: 0, resetAt: now + windowMs };
    if (buckets.size >= MAX_BUCKETS) {
      for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
      if (buckets.size >= MAX_BUCKETS) buckets.clear();
    }
    buckets.set(key, b);
  }
  b.n += 1;
  if (b.n > limit) return { ok: false, retryAfter: Math.max(1, Math.ceil((b.resetAt - now) / 1000)) };
  return { ok: true, retryAfter: 0 };
}

/** 超限时抛 429；key 里带维度（ip / 用户名 / 用户 id） */
function guard(key, limit, windowMs, message) {
  const r = hit(key, limit, windowMs);
  if (!r.ok) {
    throw new HttpError(429, `${message || '操作太频繁'}，请 ${r.retryAfter} 秒后再试`);
  }
  return r;
}

/** 清掉某个 key 的计数（登录成功时用来「洗掉」失败次数） */
function reset(key) {
  buckets.delete(key);
}

/** 手动清空全部（测试用） */
function resetAll() {
  buckets.clear();
}

module.exports = { hit, guard, clientIp, reset, resetAll };
