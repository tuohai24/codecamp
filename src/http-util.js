'use strict';
/**
 * HTTP 基础设施：路由、JSON、静态文件、请求体读取。
 *
 * 性能要点（相比最初版本）：
 *  - 路由按「方法 + 二级路径」分桶，请求只跑同桶里的几条正则；
 *  - 静态文件带 ETag，浏览器二次访问直接 304（不重传、不解析）；
 *  - 文本资源（js/css/svg/json）按需 gzip，压缩结果按 mtime 缓存复用；
 *  - 目录穿越用 path.relative 判断，杜绝 /publicX 这类前缀绕过。
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const gzip = promisify(zlib.gzip);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.py': 'text/plain; charset=utf-8',
  '.cur': 'image/x-icon',
  '.hex': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.map': 'application/json; charset=utf-8',
};

// 值得压缩的文本类型
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.txt', '.md', '.map']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/* ------------------------------- 路由 ------------------------------- */

function createRouter() {
  const buckets = new Map(); // 'METHOD:segment' -> routes[]
  const add = (method, pattern, roles, handler, opts) => {
    const keys = [];
    const segs = pattern.split('/').filter((s) => s !== '');
    const re = new RegExp(
      '^/' +
        segs
          .map((seg) => {
            if (seg.startsWith(':')) {
              keys.push(seg.slice(1));
              return '([^/]+)';
            }
            return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          })
          .join('/') +
        '$'
    );
    // 二级路径分桶：/api/projects/1 -> projects
    const bucketSeg = segs[1];
    const bucketKey = bucketSeg && !bucketSeg.startsWith(':') ? `${method}:${bucketSeg}` : `${method}:*`;
    const route = { method, re, keys, roles, handler, opts: opts || {} };
    const list = buckets.get(bucketKey);
    if (list) list.push(route);
    else buckets.set(bucketKey, [route]);
  };
  return {
    get: (p, roles, h, o) => add('GET', p, roles, h, o),
    post: (p, roles, h, o) => add('POST', p, roles, h, o),
    put: (p, roles, h, o) => add('PUT', p, roles, h, o),
    patch: (p, roles, h, o) => add('PATCH', p, roles, h, o),
    delete: (p, roles, h, o) => add('DELETE', p, roles, h, o),
    match(method, pathname) {
      const segs = pathname.split('/');
      const key = `${method}:${segs[2] || ''}`;
      const list = buckets.get(key);
      const extra = buckets.get(`${method}:*`);
      const candidates = list && extra ? list.concat(extra) : list || extra;
      if (!candidates) return null;
      for (const r of candidates) {
        const m = r.re.exec(pathname);
        if (!m) continue;
        const params = {};
        for (let i = 0; i < r.keys.length; i++) params[r.keys[i]] = decodeURIComponent(m[i + 1]);
        return { route: r, params };
      }
      return null;
    },
  };
}

/* ------------------------------- 响应 ------------------------------- */

function acceptsGzip(req) {
  const ae = req.headers['accept-encoding'] || '';
  let gzipQ = null;
  let wildcardQ = null;
  for (const part of ae.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (name !== 'gzip' && name !== '*') continue;
    const match = params.map((p) => p.trim().match(/^q=([\d.]+)$/)).find(Boolean);
    const q = match ? Number(match[1]) : 1;
    if (name === 'gzip') gzipQ = q;
    else wildcardQ = q;
  }
  return Number.isFinite(gzipQ ?? wildcardQ) && (gzipQ ?? wildcardQ ?? 0) > 0;
}

/* ---------------------------- 安全响应头 ---------------------------- */

// 全站默认头：禁止被外站 iframe（防点击劫持）、禁止 MIME 嗅探、收紧 referrer。
// Scratch 编辑器宿主页需要被同源 iframe 使用，SAMEORIGIN 正好够用。
function securityHeaders(extra) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(), payment=(), usb=()',
    ...(extra || {}),
  };
}

// 应用页面（SPA / 创作页）的 CSP：不允许加载外域脚本，但保留 inline/worker/eval，
// 因为 Scratch 引擎与 CodeMirror 依赖它们。宿主页单独放宽（见 server.js）。
const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "child-src 'self' blob:",
  "frame-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'self'",
].join('; ');

async function sendJson(req, res, status, data) {
  let body = Buffer.from(JSON.stringify(data), 'utf8');
  const headers = securityHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  // 只对大响应压缩，避免小接口白跑一次 deflate 反而更慢
  if (body.length > 2048 && req && acceptsGzip(req)) {
    body = await gzip(body, { level: 6 });
    headers['Content-Encoding'] = 'gzip';
    headers['Vary'] = 'Accept-Encoding';
  }
  headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(body);
}

/**
 * 读 JSON 请求体。
 *
 * 超限时**不 destroy 连接**：把多余数据继续读掉（丢弃），让 413 响应能真正回到客户端。
 * 旧实现直接 req.destroy()，浏览器只能看到 "connection reset"，根本读不到「文件过大」。
 */
function readBody(req, limit = 30 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      // 继续把剩余请求体读掉，避免客户端写阻塞 / 连接被重置
      req.on('data', () => {});
      reject(err);
    };
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        fail(new HttpError(413, `请求体过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'));
      }
    });
    req.on('error', (e) => {
      if (!failed) {
        failed = true;
        reject(e);
      }
    });
  });
}

function readBuffer(req, limit = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;
    const fail = (err) => {
      if (failed) return;
      failed = true;
      req.on('data', () => {});
      reject(err);
    };
    req.on('data', (c) => {
      if (failed) return;
      size += c.length;
      if (size > limit) {
        fail(new HttpError(413, `文件过大（上限 ${Math.round(limit / 1024 / 1024)}MB）`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (e) => {
      if (!failed) {
        failed = true;
        reject(e);
      }
    });
  });
}

function sendBuffer(res, buf, type = 'application/octet-stream', filename) {
  const headers = {
    'Content-Type': type,
    'Content-Length': buf.length,
    'Cache-Control': 'no-store',
  };
  if (filename) headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(filename)}"`;
  res.writeHead(200, headers);
  res.end(buf);
}

/* ---------------------------- 静态文件 ---------------------------- */

// 压缩结果缓存：key = 绝对路径，值随 mtime/size 失效
const gzipCache = new Map();
let gzipCacheBytes = 0;
const GZIP_CACHE_MAX_BYTES = 12 * 1024 * 1024;

function cacheGzip(file, mtimeMs, buf) {
  if (buf.length > 512 * 1024) return buf; // 单个大文件不缓存
  const old = gzipCache.get(file);
  if (old) gzipCacheBytes -= old.buf.length; // 文件已更新：先扣掉旧条目，避免计数虚高
  if (gzipCacheBytes + buf.length > GZIP_CACHE_MAX_BYTES) {
    gzipCache.clear();
    gzipCacheBytes = 0;
  }
  gzipCache.set(file, { mtimeMs, buf });
  gzipCacheBytes += buf.length;
  return buf;
}

function insideRoot(rootDir, full) {
  const rel = path.relative(rootDir, full);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 返回 true 表示已处理（含 304），false 表示文件不存在（交给上层回退）。
 */
async function serveStatic(req, res, rootDir, urlPath, extraHeaders) {
  let rel;
  try { rel = decodeURIComponent(urlPath.split('?')[0]); }
  catch { res.writeHead(400).end('Bad Request'); return true; }
  if (rel === '/' || rel === '') rel = '/index.html';
  const root = path.resolve(rootDir);
  const full = path.resolve(root, '.' + rel);
  if (!insideRoot(root, full)) { res.writeHead(403).end('Forbidden'); return true; }
  let stat;
  try { stat = await fs.promises.stat(full); } catch { return false; }
  if (stat.isDirectory()) return false;

  const ext = path.extname(full).toLowerCase();
  const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  const headers = securityHeaders({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600',
    ETag: etag,
    ...(COMPRESSIBLE.has(ext) ? { Vary: 'Accept-Encoding' } : {}),
    // 创作页 / 官方宿主页要跑 Scratch 引擎（worker + eval），那里只保留 X-Frame-Options
    ...(ext === '.html' && !rel.startsWith('/studio/') && !rel.startsWith('/vendor/')
      ? { 'Content-Security-Policy': APP_CSP }
      : {}),
    ...(extraHeaders || {}),
  });
  const inm = req.headers['if-none-match'];
  if (inm && (inm === etag || inm.includes(etag))) { res.writeHead(304, headers); res.end(); return true; }
  if (req.method === 'HEAD') { res.writeHead(200, { ...headers, 'Content-Length': stat.size }); res.end(); return true; }

  if (COMPRESSIBLE.has(ext) && stat.size > 1024 && acceptsGzip(req)) {
    const gzFile = full + '.gz';
    try {
      const gzStat = await fs.promises.stat(gzFile);
      if (gzStat.mtimeMs >= stat.mtimeMs - 1) {
        res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': gzStat.size });
        fs.createReadStream(gzFile).pipe(res);
        return true;
      }
    } catch {}

    if (stat.size <= 512 * 1024) {
      try {
        let cached = gzipCache.get(full);
        if (!cached || cached.mtimeMs !== stat.mtimeMs) {
          const raw = await fs.promises.readFile(full);
          cached = { mtimeMs: stat.mtimeMs, buf: cacheGzip(full, stat.mtimeMs, await gzip(raw, { level: 6 })) };
        }
        res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip', 'Content-Length': cached.buf.length });
        res.end(cached.buf);
        return true;
      } catch {}
    } else {
      res.writeHead(200, { ...headers, 'Content-Encoding': 'gzip' });
      const source = fs.createReadStream(full);
      const compressor = zlib.createGzip({ level: 6 });
      source.on('error', () => res.destroy());
      compressor.on('error', () => res.destroy());
      source.pipe(compressor).pipe(res);
      return true;
    }
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  fs.createReadStream(full).pipe(res);
  return true;
}

module.exports = {
  createRouter,
  securityHeaders,
  APP_CSP,
  sendJson,
  readBody,
  readBuffer,
  sendBuffer,
  serveStatic,
  HttpError,
  MIME,
  acceptsGzip,
};
