'use strict';
/**
 * 把官方 Scratch 素材库（角色 / 背景 / 声音）全量镜像到 data/scratch-assets/。
 *
 *   node scripts/fetch-scratch-assets.js            # 全量，跳过已存在
 *   node scripts/fetch-scratch-assets.js --retry 3  # 失败重试次数
 *   node scripts/fetch-scratch-assets.js --only sprites
 *
 * 说明：cdn.assets.scratch.mit.edu 在境内 TLS 被阻断，走 src/scratch-mirror.js
 * 里的「明文本地 IP + Host 头」通道抓取；也可以用 SCRATCH_ASSET_BASE 指定私有镜像。
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const mirror = require('../src/scratch-mirror');

const LIB_DIR = path.join(__dirname, '..', 'public', 'vendor', 'scratch-gui', 'libraries');

const argv = process.argv.slice(2);
const argOf = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 ? argv[i + 1] || def : def;
};
const RETRY = Number(argOf('retry', 2)) || 2;
const ONLY = argOf('only', '');

function collect() {
  const groups = { sprites: new Set(), backdrops: new Set(), sounds: new Set() };
  const add = (set, item) => {
    if (item && item.md5ext) set.add(item.md5ext);
  };

  const sprites = JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'sprites.json'), 'utf8'));
  for (const s of sprites) {
    (s.costumes || []).forEach((c) => add(groups.sprites, c));
    (s.sounds || []).forEach((s2) => add(groups.sprites, s2));
  }
  for (const b of JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'backdrops.json'), 'utf8'))) {
    add(groups.backdrops, b);
  }
  for (const s of JSON.parse(fs.readFileSync(path.join(LIB_DIR, 'sounds.json'), 'utf8'))) {
    add(groups.sounds, s);
  }
  return groups;
}

(async () => {
  const groups = collect();
  const keys = ONLY ? [ONLY] : Object.keys(groups);
  const all = [];
  for (const k of keys) {
    if (!groups[k]) throw new Error('未知分组：' + k);
    for (const f of groups[k]) if (!all.includes(f)) all.push(f);
  }

  const local = mirror.stat();
  console.log(`[镜像] 目标 ${all.length} 个文件，本地已有 ${local.files} 个（${(local.bytes / 1048576).toFixed(1)} MB）`);
  console.log('[镜像] 目录：' + local.dir);

  const t0 = Date.now();
  let done = 0;
  let ok = 0;
  let skip = 0;
  let invalid = 0;
  let bytes = 0;
  const failed = [];
  const failedReasons = new Map();

  // 素材文件名就是内容 md5：拿到内容后必须能对上，否则说明下载被劫持 / 返回了错误页
  const md5Of = (buf) => crypto.createHash('md5').update(buf).digest('hex');
  const expectedId = (file) => String(file).split('.')[0].toLowerCase();
  const dropLocal = (file) => {
    const info = mirror.normalize(file);
    try {
      fs.rmSync(path.join(mirror.ASSET_DIR, info ? info.name : file), { force: true });
    } catch {}
  };

  const queue = all.slice();
  const worker = async () => {
    for (;;) {
      const file = queue.shift();
      if (!file) return;
      if (mirror.getLocal(file)) {
        skip++;
        done++;
        continue;
      }
      let got = null;
      let reason = '';
      for (let i = 0; i <= RETRY && !got; i++) {
        const res = await mirror.getAsset(file);
        if (!res || !res.buf || !res.buf.length) {
          reason = '下载失败';
          continue;
        }
        const actual = md5Of(res.buf);
        if (actual !== expectedId(file)) {
          // 内容对不上文件名：丢弃（包括 mirror 刚写进缓存的副本）并计数
          invalid++;
          reason = `md5 不匹配（期望 ${expectedId(file)}，实际 ${actual}）`;
          dropLocal(file);
          continue;
        }
        got = res;
        reason = '';
      }
      if (got) {
        ok++;
        bytes += got.buf.length;
      } else {
        failed.push(file);
        failedReasons.set(file, reason || '下载失败');
      }
      done++;
      if (done % 25 === 0 || done === all.length) {
        const sec = (Date.now() - t0) / 1000;
        const speed = done / Math.max(sec, 1);
        console.log(
          `  ${done}/${all.length}  新增 ${ok}  跳过 ${skip}  失败 ${failed.length}  ` +
            `校验不匹配 ${invalid}  ${(bytes / 1048576).toFixed(1)} MB  ${speed.toFixed(1)} 个/秒`
        );
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(4, Number(process.env.SCRATCH_FETCH_CONCURRENCY) || 8) }, worker));

  if (failed.length) {
    fs.writeFileSync(path.join(mirror.ASSET_DIR, '_failed.txt'), failed.join('\n'));
    console.log(`\n[镜像] 失败 ${failed.length} 个，已写入 _failed.txt，可稍后重跑本脚本补齐`);
    failed.slice(0, 10).forEach((f) => console.log(`  · ${f}：${failedReasons.get(f)}`));
    if (failed.length > 10) console.log(`  · … 另有 ${failed.length - 10} 个（详见 _failed.txt）`);
  }
  const st = mirror.stat();
  const succeed = ok + skip;
  console.log(
    `\n[镜像] 完成：成功 ${succeed}（新增 ${ok}，跳过 ${skip}），失败 ${failed.length}，` +
      `其中 md5 校验不匹配 ${invalid} 次；` +
      `共 ${st.files} 个 / ${(st.bytes / 1048576).toFixed(1)} MB，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`
  );
  if (failed.length) process.exitCode = 1;
})().catch((e) => {
  console.error('[镜像] 出错：', e);
  process.exit(1);
});
