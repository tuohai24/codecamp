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

(async () => {
  const files = await walk(ROOT);
  let count = 0, before = 0, after = 0;
  for (const file of files) {
    if (!TYPES.has(path.extname(file))) continue;
    const stat = await fs.promises.stat(file);
    if (stat.size < MIN_SIZE) continue;
    const target = file + '.gz';
    try {
      const old = await fs.promises.stat(target);
      if (Math.abs(old.mtimeMs - stat.mtimeMs) < 1) {
        count++; before += stat.size; after += old.size;
        continue;
      }
    } catch {}
    const compressed = await gzip(await fs.promises.readFile(file), { level: 9 });
    await fs.promises.writeFile(target, compressed);
    await fs.promises.utimes(target, stat.atime, stat.mtime);
    count++; before += stat.size; after += compressed.length;
  }
  console.log(`预压缩 ${count} 个文件：${(before / 1048576).toFixed(2)} MiB → ${(after / 1048576).toFixed(2)} MiB`);
})().catch((e) => { console.error(e); process.exitCode = 1; });
