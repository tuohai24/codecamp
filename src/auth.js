'use strict';
/**
 * 密码哈希与登录令牌。
 *
 * 令牌是无状态的 HMAC 签名串（不是 JWT，字段更少、代码更小）：
 *   base64url(JSON{uid, role, v, exp}) + '.' + base64url(HMAC-SHA256)
 *
 * 签名密钥的取用顺序：
 *   1) 环境变量 APP_SECRET（长度 >= 32 且不是占位值）
 *   2) data/.app-secret（首次启动自动生成并持久化，重启后令牌仍然有效）
 *   3) 随机生成（只写不进磁盘时退化为「重启即失效」，并在启动日志里告警）
 *
 * v 是用户的令牌版本号（users.token_epoch）：改密码 / 退出登录时 +1，
 * 旧令牌立刻失效，解决「无状态令牌无法吊销」的问题。
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TTL = 7 * 24 * 3600 * 1000;
/** 令牌剩余有效期不足这个值时就顺手续期（滑动会话） */
const RENEW_WHEN_LEFT = 6 * 24 * 3600 * 1000;

const ROOT = path.join(__dirname, '..');
/** 与 db.js 保持一致的取值方式；这里刻意不 require('./db')，避免循环依赖 */
const dataDir = () =>
  process.env.CODECAMP_DATA_DIR ? path.resolve(process.env.CODECAMP_DATA_DIR) : path.join(ROOT, 'data');

// 这些值曾经出现在示例 / 代码里，等于公开密钥，一律视为未配置
const PLACEHOLDERS = new Set([
  '',
  'change-me-to-a-long-random-string',
  'change-me',
  'changeme',
  'codecamp-dev-secret-change-me',
  'secret',
]);

let secretInfo = null;

function resolveSecret() {
  const fromEnv = String(process.env.APP_SECRET || '').trim();
  if (fromEnv.length >= 32 && !PLACEHOLDERS.has(fromEnv)) {
    return { secret: fromEnv, source: 'env' };
  }
  const file = path.join(dataDir(), '.app-secret');
  try {
    const saved = fs.readFileSync(file, 'utf8').trim();
    if (saved.length >= 32 && !PLACEHOLDERS.has(saved)) return { secret: saved, source: 'file' };
  } catch {}
  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(file, secret + '\n', { mode: 0o600 });
    return { secret, source: 'generated' };
  } catch (e) {
    return { secret, source: 'ephemeral', error: e.message };
  }
}

function secret() {
  if (!secretInfo) secretInfo = resolveSecret();
  return secretInfo;
}

/** 启动时打印一次密钥来源，避免运维以为令牌是「随机失效」 */
function reportSecret() {
  const info = secret();
  if (info.source === 'env') return { level: 'ok', text: '令牌签名密钥来自环境变量 APP_SECRET' };
  if (info.source === 'file') return { level: 'ok', text: `令牌签名密钥来自 ${path.join(dataDir(), '.app-secret')}` };
  if (info.source === 'generated') {
    return {
      level: 'warn',
      text: `未设置 APP_SECRET，已自动生成随机密钥并写入 ${path.join(dataDir(), '.app-secret')}（备份 data/ 时请一并备份）`,
    };
  }
  return {
    level: 'warn',
    text: `无法写入密钥文件（${info.error || '未知原因'}），本次使用临时密钥，重启后所有登录会失效；请设置 APP_SECRET`,
  };
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(plain, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  let calc;
  try {
    calc = crypto.scryptSync(String(plain), salt, 32).toString('hex');
  } catch {
    return false;
  }
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(calc, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');

function sign(payload) {
  const body = {
    uid: payload.uid,
    role: payload.role,
    v: Number(payload.v) || 0,
    exp: payload.exp || Date.now() + TTL,
  };
  const data = b64u(JSON.stringify(body));
  const sig = crypto.createHmac('sha256', secret().secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verify(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [data, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', secret().secret).update(data).digest('base64url');
  if (sig.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/** 剩余有效期不足一半时返回新令牌，否则返回 null（滑动续期） */
function renew(payload) {
  if (!payload || !payload.exp) return null;
  if (payload.exp - Date.now() > RENEW_WHEN_LEFT) return null;
  return sign(payload);
}

module.exports = {
  hashPassword,
  verifyPassword,
  sign,
  verify,
  renew,
  reportSecret,
  TTL,
  RENEW_WHEN_LEFT,
};
