/**
 * 运行结果图片的本地临时文件缓存
 *
 * 后端 Python 运行结果里的图片是 base64（单张最大 2.5MB），直接塞进 setData
 * 会超过 1MB 的上限被静默丢弃，页面看起来就是「出图但没显示」。
 * 所以这里先写到 wx.env.USER_DATA_PATH 下的临时文件，WXML 只绑定文件路径。
 *
 * 用户目录只有 10MB：
 *   - 每次运行前 / 页面卸载时整批删除本页面产生的文件；
 *   - 写文件失败（多半是空间满）时删掉最旧的一个文件再重试一次。
 */

const ROOT = (wx.env && wx.env.USER_DATA_PATH) || '';
const DIR = ROOT + '/cc-img';
/** 后端 python-runner 最多返回 6 张，这里保持一致 */
const MAX_IMAGES = 6;

/** mime → 扩展名（.svg 也能被 <image> 直接渲染） */
const EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/svg+xml': 'svg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function fs() {
  return wx.getFileSystemManager();
}

function ensureDir() {
  try {
    fs().accessSync(DIR);
    return;
  } catch (e) {
    // 目录不存在，下面创建
  }
  try {
    fs().mkdirSync(DIR, true);
  } catch (e) {
    // 并发创建时可能已存在；真正写不进去会在 writeFile 里报错
  }
}

function listFiles() {
  try {
    return fs().readdirSync(DIR) || [];
  } catch (e) {
    return [];
  }
}

function removeFile(filePath) {
  try {
    fs().unlinkSync(filePath);
  } catch (e) {
    // 文件已经不在，忽略
  }
}

/** 删除某个页面作用域产生的所有临时图片 */
function clearPrefix(prefix) {
  const p = String(prefix || '');
  if (!p) return;
  listFiles().forEach((name) => {
    if (name.indexOf(p) === 0) removeFile(DIR + '/' + name);
  });
}

/** 删掉目录里最旧的一个文件，返回是否删掉了 */
function removeOldest() {
  const names = listFiles();
  if (!names.length) return false;
  let target = names[0];
  let oldest = Infinity;
  names.forEach((name) => {
    try {
      const st = fs().statSync(DIR + '/' + name);
      const t = Number(st.lastModifiedTime || st.ctime || 0);
      if (t < oldest) {
        oldest = t;
        target = name;
      }
    } catch (e) {
      // 读不到 stat 就按目录顺序处理
    }
  });
  removeFile(DIR + '/' + target);
  return true;
}

function writeFile(filePath, base64) {
  return new Promise((resolve, reject) => {
    fs().writeFile({
      filePath,
      data: base64,
      encoding: 'base64',
      success: () => resolve(filePath),
      fail: (err) => reject(new Error((err && err.errMsg) || '图片写入失败')),
    });
  });
}

/** 写一张图；失败时删掉最旧文件重试一次（用户目录满的场景） */
async function writeOne(filePath, base64) {
  try {
    return await writeFile(filePath, base64);
  } catch (e) {
    if (!removeOldest()) throw e;
    return writeFile(filePath, base64);
  }
}

/**
 * 把后端返回的 [{ mime, data }] 写成临时文件，返回图片路径数组
 * 单张失败只跳过该张，不影响其它图片和文字输出
 */
async function saveImages(images, prefix) {
  const list = (images || []).slice(0, MAX_IMAGES);
  if (!list.length) return [];
  ensureDir();
  const paths = [];
  for (let i = 0; i < list.length; i++) {
    const img = list[i] || {};
    const base64 = String(img.data || '').replace(/^data:[^,]*,/, '');
    if (!base64) continue;
    const ext = EXT[String(img.mime || '').toLowerCase()] || 'png';
    const filePath = DIR + '/' + prefix + '_' + i + '.' + ext;
    try {
      paths.push(await writeOne(filePath, base64));
    } catch (e) {
      // 单张写不进去（目录满/权限问题）时跳过，页面还有文字输出
    }
  }
  return paths;
}

/** 每次 createScope 递增，保证同一毫秒内建的两个作用域不会互相删文件 */
let scopeSeq = 0;

/**
 * 给一个页面实例建图片作用域：save() 写文件，clear() 整批删除
 * 页面卸载后（disposed）不再写入，避免删掉之后又冒出残留文件
 */
function createScope(name) {
  scopeSeq += 1;
  const prefix = 'cc' + String(name || 'img') + '_' + Date.now().toString(36) + '_' + scopeSeq;
  let disposed = false;
  return {
    prefix,
    async save(images) {
      if (disposed) return [];
      const paths = await saveImages(images, prefix);
      if (disposed) {
        clearPrefix(prefix);
        return [];
      }
      return paths;
    },
    /** 重新运行前清掉上一轮图片，作用域仍然可用 */
    reset() {
      if (disposed) return;
      clearPrefix(prefix);
    },
    /** 页面卸载：删文件并作废作用域，之后再 save 不会留下残留文件 */
    clear() {
      disposed = true;
      clearPrefix(prefix);
    },
  };
}

/** 清理全部临时图片（App 冷启动时兜底清理上次异常退出残留的文件） */
function clearAll() {
  clearPrefix('cc');
}

module.exports = { createScope, saveImages, clearPrefix, clearAll, MAX_IMAGES };
