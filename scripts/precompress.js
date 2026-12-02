'use strict';
/* 开发/部署期预压缩：避免在请求主线程反复压缩大型 Scratch vendor。 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const gzip = promisify(zlib.gzip);

const ROOT = path.join(__dirname, '..', 'public');
const TYPES = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.txt', '.md', '.map']);
const MIN_SIZE = 128 * 1024;

// gzip 头里的 MTIME 字段偏移；trailer 最后 4 字节是原文件长度（ISIZE）。
// 只靠 mtime 判断「.gz 是否新鲜」会漏掉「源文件被替换但 mtime 没变 / 被 cp -p 保留」
// 的情况，所以压缩时把源文件的 mtime（秒）写进 gzip 头，并依赖 gzip 自带的 ISIZE
// 校验源文件大小；两者都对得上才复用旧 .gz。
const GZIP_MTIME_OFFSET = 4;
const GZIP_TRAILER_BYTES = 8;

async function walk(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

/**
 * 检查 .gz 是否仍然对应当前源文件。
 * 返回 { size } 表示可以复用；返回 null 表示需要重新压缩。
 */
async function freshGzip(target, stat) {
  let gzStat;
  try {
    gzStat = await fs.promises.stat(target);
  } catch {
    return null;
  }
  if (gzStat.size <= GZIP_TRAILER_BYTES + 10) return null;
  // 生成 .gz 时会把它的 mtime 设成和源文件一致：源文件被替换（即使仍落在同一秒内）
  // 时这里立刻就能发现，同时也满足 src/http-util.js「.gz 的 mtime >= 源文件 mtime」
  // 的判定。文件系统只保留毫秒，utimes 会丢亚毫秒，所以给 1ms 容差。
  if (Math.abs(gzStat.mtimeMs - stat.mtimeMs) >= 1) return null;

  let fh;
  try {
    fh = await fs.promises.open(target, 'r');
    const header = Buffer.alloc(10);
    const trailer = Buffer.alloc(GZIP_TRAILER_BYTES);
    const h = await fh.read(header, 0, header.length, 0);
    const t = await fh.read(trailer, 0, trailer.length, gzStat.size - trailer.length);
    if (h.bytesRead < 10 || t.bytesRead < GZIP_TRAILER_BYTES) return null;
    // gzip 魔数 + deflate（CM=8），否则不是本脚本写出来的 .gz
    if (header[0] !== 0x1f || header[1] !== 0x8b || header[2] !== 0x08) return null;
    const stampedMtime = header.readUInt32LE(GZIP_MTIME_OFFSET);
    const stampedSize = trailer.readUInt32LE(4); // ISIZE：原文件长度 mod 2^32
    if (stampedMtime !== Math.floor(stat.mtimeMs / 1000) >>> 0) return null;
    if (stampedSize !== stat.size >>> 0) return null;
    return { size: gzStat.size };
  } catch {
    return null;
  } finally {
    if (fh) {
      try {
        await fh.close();
      } catch {}
    }
  }
}

// 把源文件的 mtime（秒）写进 gzip 头，供下次判断；其它字节（CRC、数据）不动
function stampGzip(buf, stat) {
  const out = Buffer.from(buf);
  out.writeUInt32LE(Math.floor(stat.mtimeMs / 1000) >>> 0, GZIP_MTIME_OFFSET);
  return out;
}

(async () => {
  const files = await walk(ROOT);
  let count = 0, pressed = 0, reused = 0, before = 0, after = 0;
  for (const file of files) {
    if (!TYPES.has(path.extname(file))) continue;
    const stat = await fs.promises.stat(file);
    if (stat.size < MIN_SIZE) continue;
    const target = file + '.gz';
    const old = await freshGzip(target, stat);
    if (old) {
      reused++;
      count++; before += stat.size; after += old.size;
      continue;
    }
    const compressed = stampGzip(await gzip(await fs.promises.readFile(file), { level: 9 }), stat);
    await fs.promises.writeFile(target, compressed);
    // 保留源文件的 mtime：src/http-util.js 用「.gz 的 mtime >= 源文件 mtime」判断可用
    await fs.promises.utimes(target, stat.atime, stat.mtime);
    pressed++;
    count++; before += stat.size; after += compressed.length;
  }
  console.log(
    `预压缩 ${count} 个文件（重新压缩 ${pressed}，复用 ${reused}）：` +
      `${(before / 1048576).toFixed(2)} MiB → ${(after / 1048576).toFixed(2)} MiB`
  );
})().catch((e) => { console.error(e); process.exitCode = 1; });
