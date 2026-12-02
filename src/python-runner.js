'use strict';
/**
 * Python 代码执行与依赖安装。
 *
 * 重要：这里是**教学场景的真实执行**，不是容器级隔离。本文件负责的是
 * 「别把服务端自己的秘密顺手送出去 + 别让一次运行拖垮整个进程」：
 *
 *  - 子进程只拿到白名单环境变量（APP_SECRET / WX_SECRET 等一律不透传）；
 *  - POSIX 下用 sh 设 ulimit（CPU 时间 / 虚拟内存 / 单文件大小 / 不产生 core）；
 *  - 独立进程组，超时 / 退出时整组 SIGKILL，避免孙进程把管道占住导致请求永久挂起；
 *  - 全局并发上限 + 排队上限，排队超时直接 429；
 *  - 运行目录与临时文件用完即删，进程退出时兜底清理。
 *
 * 公网部署仍应把整个进程放进容器 / 低权限用户，见 README「安全边界」。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { HttpError } = require('./http-util');

const ROOT = path.join(__dirname, '..');
const DATA = process.env.CODECAMP_DATA_DIR ? path.resolve(process.env.CODECAMP_DATA_DIR) : path.join(ROOT, 'data');
const VENV = path.join(DATA, 'pyenv');
const RUNS = path.join(DATA, 'runs');
const SHIM = path.join(ROOT, 'runners', 'pyshim');
fs.mkdirSync(RUNS, { recursive: true });

/* ------------------------------ 并发控制 ------------------------------ */

const MAX_RUNS = (() => {
  const fromEnv = Number(process.env.PY_RUN_CONCURRENCY);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.floor(fromEnv);
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(4, Math.floor(cpus / 2) || 1));
})();
const MAX_QUEUE = Number(process.env.PY_RUN_QUEUE) > 0 ? Number(process.env.PY_RUN_QUEUE) : 60;
const QUEUE_TIMEOUT_MS = 20000;

let running = 0;
const waiters = [];

function acquire() {
  if (running < MAX_RUNS) {
    running += 1;
    return Promise.resolve();
  }
  if (waiters.length >= MAX_QUEUE) {
    return Promise.reject(new HttpError(429, '同时运行代码的人太多了，请稍后再试'));
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const i = waiters.indexOf(waiter);
      if (i >= 0) waiters.splice(i, 1);
      reject(new HttpError(429, '排队等太久了，请稍后再试'));
    }, QUEUE_TIMEOUT_MS);
    waiter.timer.unref?.();
    waiters.push(waiter);
  });
}

function release() {
  const next = waiters.shift();
  if (next) {
    clearTimeout(next.timer);
    // 名额直接转交给排队者，running 保持不变
    next.resolve();
    return;
  }
  running = Math.max(0, running - 1);
}

/* ------------------------------ 解释器探测 ------------------------------ */

function candidates() {
  const list = [];
  if (process.env.PYTHON_BIN) list.push(process.env.PYTHON_BIN);
  list.push('python', 'python3', 'py');
  if (process.platform === 'win32') {
    list.push('C:\\Python313\\python.exe', 'C:\\Python312\\python.exe');
  }
  return list;
}

function detectPython() {
  for (const bin of candidates()) {
    const r = spawnSync(bin, ['-c', 'import sys;print(sys.version_info[0])'], { encoding: 'utf8', timeout: 15000 });
    if (r.status === 0 && String(r.stdout).trim() === '3') return bin;
  }
  return null;
}

let pyBin = detectPython();
const venvPy = () =>
  process.platform === 'win32'
    ? path.join(VENV, 'Scripts', 'python.exe')
    : path.join(VENV, 'bin', 'python');
const venvPip = () =>
  process.platform === 'win32' ? path.join(VENV, 'Scripts', 'pip.exe') : path.join(VENV, 'bin', 'pip');

let envReady = null;
function ensureEnv() {
  if (envReady) return envReady;
  envReady = new Promise((resolve) => {
    if (fs.existsSync(venvPy())) return resolve(venvPy());
    pyBin = pyBin || detectPython();
    if (!pyBin) return resolve(null);
    const r = spawnSync(pyBin, ['-m', 'venv', VENV], { encoding: 'utf8', timeout: 120000 });
    if (r.status === 0 && fs.existsSync(venvPy())) return resolve(venvPy());
    // 无 venv 模块时退回系统解释器
    resolve(pyBin);
  });
  return envReady;
}

/* ------------------------------ 环境变量白名单 ------------------------------ */

// 只透传运行 Python 真正需要的变量；APP_SECRET / WX_SECRET 等绝不能出现在这里
const ENV_ALLOW = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'PYTHON_BIN',
];

function baseEnv() {
  const out = {};
  for (const k of ENV_ALLOW) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  out.PYTHONIOENCODING = 'utf-8';
  out.PYTHONDONTWRITEBYTECODE = '1';
  out.PYTHONWARNINGS = 'ignore';
  return out;
}

/* ------------------------------ 子进程执行 ------------------------------ */

const OUTPUT_LIMIT = 200 * 1024;

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    } catch {}
    return;
  }
  // detached: true 时子进程自成进程组，负 pid 可以整组干掉孙进程
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {}
  }
}

const POSIX_LIMITS =
  'ulimit -c 0 2>/dev/null; ulimit -t 60 2>/dev/null; ulimit -v 2097152 2>/dev/null; ulimit -f 65536 2>/dev/null; exec "$@"';

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const posixWrap = opts.limits !== false && process.platform !== 'win32';
    const finalCmd = posixWrap ? '/bin/sh' : cmd;
    const finalArgs = posixWrap ? ['-c', POSIX_LIMITS, 'codecamp-py', cmd, ...args] : args;
    let child;
    try {
      child = spawn(finalCmd, finalArgs, {
        cwd: opts.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: opts.env || baseEnv(),
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message, killed: false, ms: 0 });
      return;
    }

    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let killed = false;
    let settled = false;
    let forceTimer = null;

    const finish = (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      // 管道可能还被孙进程持有，主动关掉，避免句柄泄漏
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {}
      resolve({ code, stdout, stderr, killed, ms: Date.now() - started });
    };

    const timer = opts.timeout
      ? setTimeout(() => {
          killed = true;
          killTree(child);
          // 整组 kill 之后 close 仍可能因为孤儿子进程占着管道而不触发，兜底收尾
          forceTimer = setTimeout(() => finish(null), 3000);
          forceTimer.unref?.();
        }, opts.timeout)
      : null;
    timer?.unref?.();

    child.stdout.on('data', (d) => {
      if (outBytes >= OUTPUT_LIMIT) return;
      outBytes += d.length;
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (errBytes >= OUTPUT_LIMIT) return;
      errBytes += d.length;
      stderr += d.toString('utf8');
    });
    child.on('error', (e) => {
      stderr += '\n' + e.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code));
  });
}

/* ------------------------------ 代码检查 ------------------------------ */

// 只拦截「明显会破坏教学环境」的调用，明确不是安全边界（README 里也这么写）
const GUARD = [
  [/(^|\W)(shutil\.rmtree|os\.removedirs)\s*\(/m, '禁止批量删除目录（教学环境限制）'],
  [/subprocess\.(run|Popen|call)\s*\(\s*['"]rm\s+-rf/m, '禁止执行破坏性命令'],
];

function guard(code) {
  if (code.length > 120000) throw new HttpError(400, '代码过长（上限 120KB）');
  for (const [re, msg] of GUARD) {
    if (re.test(code)) throw new HttpError(400, msg);
  }
}

/* ------------------------------ 运行产物 ------------------------------ */

const MIME = { '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif' };
const IMAGE_MAX_BYTES = 12 * 1024 * 1024;
const IMAGE_MAX_FILES = 6;

function collectImages(dir) {
  const out = [];
  let total = 0;
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      if (out.length >= IMAGE_MAX_FILES || total >= IMAGE_MAX_BYTES) return;
      const full = path.join(d, name);
      let st;
      try {
        st = fs.statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else {
        const ext = path.extname(name).toLowerCase();
        if (MIME[ext] && st.size < 2.5 * 1024 * 1024) {
          const buf = fs.readFileSync(full);
          total += buf.length;
          if (total > IMAGE_MAX_BYTES) return;
          out.push({ name, mime: MIME[ext], data: buf.toString('base64') });
        }
      }
    }
  };
  try {
    walk(dir);
  } catch {}
  return out;
}

const liveDirs = new Set();

function cleanupDir(dir) {
  liveDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

/** 进程退出前兜底：把还留着的运行目录全删掉 */
function cleanupAll() {
  for (const dir of Array.from(liveDirs)) cleanupDir(dir);
  liveDirs.clear();
}

/* ------------------------------ 对外接口 ------------------------------ */

async function runCode(code, { timeout = 15000 } = {}) {
  const src = String(code || '');
  guard(src);
  const py = await ensureEnv();
  if (!py) {
    return {
      ok: false,
      stdout: '',
      stderr: '未检测到 Python 3 解释器，请安装 Python 3.9+ 或设置 PYTHON_BIN 环境变量',
      images: [],
      ms: 0,
    };
  }

  await acquire();
  const dir = path.join(RUNS, crypto.randomUUID().slice(0, 8));
  try {
    fs.mkdirSync(dir, { recursive: true });
    liveDirs.add(dir);
    fs.writeFileSync(path.join(dir, 'main.py'), src, 'utf8');
    const res = await run(py, ['-u', 'main.py'], {
      cwd: dir,
      timeout,
      env: {
        ...baseEnv(),
        PYTHONPATH: SHIM,
        MPLBACKEND: 'Agg',
        MPLCONFIGDIR: path.join(dir, '.mpl'),
        HOME: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        XDG_CACHE_HOME: path.join(dir, '.cache'),
      },
    });
    const images = collectImages(dir);
    let stderr = res.stderr;
    if (res.killed) stderr += `\n[运行超时，已终止（上限 ${timeout / 1000}s）]`;
    if (res.code === null && !res.killed) stderr += '\n[运行进程异常结束]';
    return {
      ok: res.code === 0 && !res.killed,
      stdout: res.stdout,
      stderr,
      images,
      ms: res.ms,
      exitCode: res.code,
    };
  } finally {
    // 图片已经在内存里，运行目录可以直接删（不再保留 2 分钟）
    cleanupDir(dir);
    release();
  }
}

/* ------------------------------ pip ------------------------------ */

let pipChain = Promise.resolve();

/** 同一时刻只允许一个 pip 进程，避免并发改写共用 venv */
function withPipLock(fn) {
  const runNext = pipChain.then(fn, fn);
  pipChain = runNext.then(
    () => undefined,
    () => undefined
  );
  return runNext;
}

function installPackages(packages, indexUrl) {
  return withPipLock(async () => {
    const py = await ensureEnv();
    if (!py) throw new HttpError(503, '未检测到 Python 3 解释器');
    const safe = [];
    for (const raw of packages) {
      const name = String(raw).trim();
      if (!name) continue;
      if (!/^[A-Za-z0-9_.\-[\]=<>,!~*]+$/.test(name)) throw new HttpError(400, `非法的包名：${name}`);
      if (name.includes('://') || name.startsWith('-') || name.includes('/') || name.includes('\\')) {
        throw new HttpError(400, `非法的包名：${name}`);
      }
      safe.push(name);
    }
    if (!safe.length) throw new HttpError(400, '请填写要安装的包名');
    if (safe.length > 5) throw new HttpError(400, '一次最多安装 5 个包');
    const pip = fs.existsSync(venvPip()) ? venvPip() : py;
    const base = fs.existsSync(venvPip()) ? ['install', ...safe] : ['-m', 'pip', 'install', ...safe];
    const build = (idx) => [...base, ...(idx ? ['-i', idx] : []), '--disable-pip-version-check', '--no-input'];
    let res = await run(pip, build(indexUrl), { timeout: 180000, limits: false });
    // 镜像源不可用时回退到官方源
    if (res.code !== 0 && indexUrl && !/pypi\.org/.test(indexUrl)) {
      const retry = await run(pip, build('https://pypi.org/simple'), { timeout: 180000, limits: false });
      if (retry.code === 0) res = retry;
      else res.stderr = res.stdout + res.stderr + '\n----- 回退官方源 -----\n' + retry.stdout + retry.stderr;
    }
    return {
      ok: res.code === 0,
      log: (res.stdout + '\n' + res.stderr).trim().slice(-8000),
      ms: res.ms,
    };
  });
}

async function listPackages() {
  const py = await ensureEnv();
  if (!py) return [];
  const pip = fs.existsSync(venvPip()) ? venvPip() : py;
  const args = fs.existsSync(venvPip()) ? ['list', '--format=json'] : ['-m', 'pip', 'list', '--format=json'];
  const res = await run(pip, args, { timeout: 60000, limits: false });
  try {
    const json = JSON.parse(res.stdout.slice(res.stdout.indexOf('[')));
    return json.filter((p) => !['pip', 'setuptools', 'wheel'].includes(p.name));
  } catch {
    return [];
  }
}

module.exports = {
  runCode,
  installPackages,
  listPackages,
  ensureEnv,
  cleanupAll,
  detectPython: () => pyBin,
  limits: { maxRuns: MAX_RUNS, maxQueue: MAX_QUEUE },
};
