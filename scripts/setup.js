#!/usr/bin/env node
/**
 * CodeCamp 安装 / 更新 / 卸载 管理脚本
 *
 *   node scripts/setup.js install [--port 3000] [--host 127.0.0.1] [--foreground] [--service]
 *   node scripts/setup.js update
 *   node scripts/setup.js uninstall [--purge] [--yes]
 *   node scripts/setup.js start | stop | restart | status | logs
 *   node scripts/setup.js passwd <用户名>            # 交互输入，不显示、不进 shell 历史
 *   node scripts/setup.js passwd <用户名> <新密码>   # 兼容旧用法，但密码会留在 shell 历史里
 *   node scripts/setup.js service [install|print|remove|status]
 *
 * 项目本身零依赖，安装就是「建目录 + 起进程」，不需要 npm install。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { spawn, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const RUNTIME = path.join(ROOT, '.runtime');
const PID_FILE = path.join(RUNTIME, 'app.pid');
const CONF_FILE = path.join(RUNTIME, 'config.json');
const LOG_DIR = path.join(ROOT, 'data', 'logs');
const LOG_FILE = path.join(LOG_DIR, 'app.log');
const DATA_DIR = path.join(ROOT, 'data');
const ENV_FILE = path.join(ROOT, '.env');
const ENV_EXAMPLE = path.join(ROOT, '.env.example');
const MIN_NODE = 22.5;
// 默认只监听本机：想给局域网 / 公网用必须显式 --host 0.0.0.0
const DEFAULT_HOST = '127.0.0.1';

const isWin = process.platform === 'win32';

// Node 22/23 上 require('node:sqlite') 会打一条 ExperimentalWarning，
// 在命令行工具里这行只会干扰输出（服务端日志里保留原样，方便排查）。
process.removeAllListeners('warning');
process.on('warning', (w) => {
  if (w && w.name !== 'ExperimentalWarning') process.stderr.write(`(警告) ${w.message}\n`);
});

/* ------------------------------- 小工具 ------------------------------- */

const say = (msg = '') => process.stdout.write(msg + '\n');
const ok = (msg) => say('  [ok] ' + msg);
const warn = (msg) => say('  [注意] ' + msg);

// 命令内部报错一律抛这个错误：菜单模式下可以「报错 → 回到菜单」，
// 而不是像 process.exit 那样把整个交互界面一起关掉。
class SetupError extends Error {}
const fail = (msg) => {
  throw new SetupError(msg);
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 同步睡眠：不依赖外部的 sleep 命令，Windows / Linux / macOS 都能用
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function checkNode() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) {
    fail(
      `需要 Node.js ${MIN_NODE} 或更高版本（内置 node:sqlite），当前是 v${process.versions.node}。\n` +
        '        请到 https://nodejs.org 安装 LTS 版本后重试。'
    );
  }
  ok(`Node.js v${process.versions.node}`);
}

function ensureDirs() {
  for (const dir of [RUNTIME, DATA_DIR, LOG_DIR, path.join(DATA_DIR, 'uploads'), path.join(DATA_DIR, 'sb3')]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadConf() {
  try {
    return JSON.parse(fs.readFileSync(CONF_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function saveConf(patch) {
  const conf = { ...loadConf(), ...patch };
  fs.mkdirSync(RUNTIME, { recursive: true });
  fs.writeFileSync(CONF_FILE, JSON.stringify(conf, null, 2));
  return conf;
}

function readPid() {
  try {
    const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function runningPid() {
  const pid = readPid();
  return alive(pid) ? pid : null;
}

// 0.0.0.0 / :: 这类「所有网卡」的监听地址不能直接用来连接，
// 健康检查与端口探测要换成回环地址；其它地址（局域网 IP、域名、::1）原样使用。
const WILDCARD_HOSTS = new Set(['0.0.0.0', '::', '[::]', '::0', '*', '']);

function listenHost(host) {
  const h = String(host || '').trim();
  return h || DEFAULT_HOST;
}

function connectHost(host) {
  const h = String(host || '').trim();
  return WILDCARD_HOSTS.has(h) ? '127.0.0.1' : h;
}

function portFree(port, host) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    try {
      srv.listen(port, listenHost(host));
    } catch {
      resolve(false);
    }
  });
}

function probe(port, host = DEFAULT_HOST, timeout = 1200) {
  return new Promise((resolve) => {
    const req = http.get({ host: connectHost(host), port, path: '/api/site', timeout }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

// 启动失败时把已经 detached 起来的进程收掉，别留下孤儿服务占着端口
async function discardFailedStart() {
  const pid = runningPid();
  if (pid) {
    killPid(pid);
    warn(`已停止启动失败的进程（PID ${pid}）`);
  }
  try {
    fs.rmSync(PID_FILE, { force: true });
  } catch {}
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    let answered = false;
    // 菜单里按 Ctrl+C 不应该抛一堆栈，直接干净退出
    rl.on('SIGINT', () => {
      rl.close();
      say('');
      process.exit(0);
    });
    rl.question(question, (a) => {
      answered = true;
      rl.close();
      resolve(a.trim());
    });
    // 输入被关闭（管道 / Ctrl+D）时给出空串，由调用方决定怎么处理
    rl.on('close', () => {
      if (!answered) resolve('');
    });
  });
}

// 隐藏输入的密码读取：TTY 下不回显，无 TTY（管道 / CI）时按普通一行读取
function askHidden(question) {
  if (!process.stdin.isTTY) {
    return ask(question).then((answer) => {
      say('');
      return answer;
    });
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  // readline 的私有钩子：输入字符全部丢弃，不回显到终端
  rl._writeToOutput = () => {};
  process.stdout.write(question);
  return new Promise((resolve) => {
    let answered = false;
    rl.on('SIGINT', () => {
      rl.close();
      process.stdout.write('\n');
      process.exit(0);
    });
    rl.question('', (a) => {
      answered = true;
      rl.close();
      process.stdout.write('\n');
      resolve(a.trim());
    });
    rl.on('close', () => {
      if (!answered) {
        process.stdout.write('\n');
        resolve('');
      }
    });
  });
}

/* ------------------------------- 环境配置 ------------------------------- */

// 这些值等于「公开密钥」，出现在 .env 里就必须换成随机值
const ENV_SECRET_PLACEHOLDERS = new Set([
  '',
  'change-me-to-a-long-random-string',
  'change-me',
  'changeme',
  'change_me',
  'codecamp-dev-secret-change-me',
  'secret',
  'your-secret',
]);

// 读取 .env 里某个键的值（忽略行首空格、export 前缀与行尾注释）
function envValueOf(text, key) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`);
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = re.exec(line);
    if (!m) continue;
    let val = m[1].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) return val.slice(1, -1);
    return val.replace(/\s+#.*$/, '').trim();
  }
  return null;
}

// 按行替换某个键，保留其它配置与注释（以及原有的换行风格）；没有就追加到末尾
function upsertEnvLine(text, key, value) {
  const src = String(text || '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
  const lines = src.split(/\r?\n/);
  let done = false;
  const out = lines.map((line) => {
    if (!done && re.test(line)) {
      done = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!done) {
    while (out.length && out[out.length - 1] === '') out.pop();
    out.push(`${key}=${value}`, '');
  }
  return out.join(eol);
}

/**
 * 保证项目根有 .env 且 APP_SECRET 是足够长的随机值。
 * - 没有 .env：从 .env.example 复制（或写最小模板），写入 PORT/HOST 和随机 APP_SECRET
 * - 已有 .env：绝不覆盖其它配置，只在 APP_SECRET 缺失 / 是占位值 / 太短时替换那一行
 */
function ensureEnv(port, host) {
  const secret = crypto.randomBytes(32).toString('hex');
  let text = '';
  let created = false;
  try {
    text = fs.readFileSync(ENV_FILE, 'utf8');
  } catch {
    created = true;
    try {
      text = fs.readFileSync(ENV_EXAMPLE, 'utf8');
    } catch {
      text = '';
    }
    if (!text.trim()) {
      text = ['# CodeCamp 环境配置（由安装脚本生成）', '', 'PORT=3000', 'HOST=127.0.0.1', 'APP_SECRET=', ''].join('\n');
    }
  }

  const current = envValueOf(text, 'APP_SECRET');
  const weak = current === null || current.length < 32 || ENV_SECRET_PLACEHOLDERS.has(current.toLowerCase());
  if (weak) text = upsertEnvLine(text, 'APP_SECRET', secret);
  if (created) {
    text = upsertEnvLine(text, 'PORT', String(port));
    text = upsertEnvLine(text, 'HOST', listenHost(host));
    if (!text.endsWith('\n')) text += '\n';
  }

  if (weak || created) {
    try {
      fs.writeFileSync(ENV_FILE, text, { mode: 0o600 });
      try {
        fs.chmodSync(ENV_FILE, 0o600);
      } catch {}
    } catch (e) {
      warn(`写入 ${ENV_FILE} 失败：${e.message}（服务会用 data/.app-secret 兜底）`);
      return ENV_FILE;
    }
  }

  if (created) ok(`已生成 ${path.relative(ROOT, ENV_FILE)}（含随机 APP_SECRET）`);
  else if (weak) ok('已在 .env 中补写随机 APP_SECRET');
  else say('  沿用已有 .env（不会覆盖）');

  // 已有 .env 的 PORT/HOST 不动，但和本次启动参数不一致时提示一句
  if (!created) {
    const envPort = envValueOf(text, 'PORT');
    const envHost = envValueOf(text, 'HOST');
    if (envPort && envPort !== String(port)) {
      warn(`.env 里 PORT=${envPort} 与本次 ${port} 不一致；手动启动以本次参数为准，systemd 服务以 .env 为准`);
    }
    if (envHost && envHost !== listenHost(host)) {
      warn(`.env 里 HOST=${envHost} 与本次 ${listenHost(host)} 不一致；手动启动以本次参数为准，systemd 服务以 .env 为准`);
    }
  }
  return ENV_FILE;
}

function parseArgs(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        opts[key] = next;
        i++;
      } else {
        opts[key] = true;
      }
    } else {
      opts._.push(a);
    }
  }
  return opts;
}

/* ------------------------------- 进程管理 ------------------------------- */

function startServer(port, host, foreground) {
  ensureDirs();
  const env = { ...process.env, PORT: String(port), HOST: host };

  if (foreground) {
    say(`  前台运行：http://${connectHost(host)}:${port}  (Ctrl+C 停止)`);
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, stdio: 'inherit', env });
    child.on('exit', (code) => process.exit(code || 0));
    return null;
  }

  const fd = fs.openSync(LOG_FILE, 'a');
  fs.writeSync(fd, `\n===== ${new Date().toLocaleString('zh-CN')} 启动 (PORT=${port}, HOST=${host}) =====\n`);
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', fd, fd],
    env,
  });
  child.unref();
  fs.writeFileSync(PID_FILE, String(child.pid));
  return child.pid;
}

async function waitReady(port, host = DEFAULT_HOST, timeoutMs = 40000, checkPid = true) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe(port, host)) return true;
    // 交给 systemd / 外部进程托管时本脚本没有 PID 文件，不能因为 runningPid() 为空就提前放弃
    if (checkPid && !runningPid()) return false;
    await sleep(600);
  }
  return false;
}

// systemd 服务以 .env 里的 PORT/HOST 为准，等待就绪时要用同一组值
function envHostPort(fallbackPort, fallbackHost) {
  let text = '';
  try {
    text = fs.readFileSync(ENV_FILE, 'utf8');
  } catch {
    return { port: fallbackPort, host: fallbackHost };
  }
  const port = Number(envValueOf(text, 'PORT'));
  const host = envValueOf(text, 'HOST');
  return {
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : fallbackPort,
    host: host || fallbackHost,
  };
}

function killPid(pid) {
  if (!alive(pid)) return;
  if (isWin) {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* 进程可能已退出 */
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    sleepSync(200);
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* ignore */
  }
}

async function stopServer(quiet = false) {
  const pid = runningPid();
  if (!pid) {
    if (!quiet) say('  服务当前没有在运行。');
    try {
      fs.rmSync(PID_FILE, { force: true });
    } catch {}
    return false;
  }
  killPid(pid);
  try {
    fs.rmSync(PID_FILE, { force: true });
  } catch {}
  if (!quiet) ok(`已停止（PID ${pid}）`);
  return true;
}

function serviceUrl(conf) {
  return `http://${connectHost(conf.host)}:${conf.port || 3000}`;
}

/* ------------------------------- 命令实现 ------------------------------- */

async function cmdInstall(opts) {
  say(`CodeCamp v${pkgVersion()} 安装程序`);
  say('----------------------------------------');
  checkNode();
  ensureDirs();

  const conf = loadConf();
  const port = Number(opts.port || conf.port || 3000);
  const host = String(opts.host || conf.host || DEFAULT_HOST);

  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口不合法：${opts.port}`);

  // 安装第一步就把 .env / APP_SECRET 准备好：已有 .env 绝不覆盖，只补缺失的密钥
  ensureEnv(port, host);

  if (await probe(port, host)) {
    const pid = runningPid();
    warn(`端口 ${port} 上已经有服务在响应${pid ? `（PID ${pid}）` : ''}，视为已安装。`);
    saveConf({ port, host });
    if (opts.service) await serviceInstall();
    printSummary(port, host);
    return;
  }
  if (runningPid()) {
    warn('检测到本目录的服务进程在运行但端口没有响应，先重启一次。');
    await stopServer(true);
  }
  if (!(await portFree(port, host))) {
    fail(
      `无法在 ${listenHost(host)}:${port} 上启动（端口被占用或该地址不属于本机）。\n` +
        '        换端口：node scripts/setup.js install --port 3001\n' +
        '        换监听地址：node scripts/setup.js install --host 127.0.0.1'
    );
  }

  ok(`数据目录 ${DATA_DIR}`);
  ok(`日志文件 ${LOG_FILE}`);

  saveConf({ port, host, installedAt: new Date().toISOString(), version: pkgVersion() });

  if (opts.service && !opts.foreground) {
    say('  正在安装系统服务（Linux systemd / Windows 服务模板）…');
    if (await serviceInstall()) {
      // systemd 从 .env 读 PORT/HOST，等待就绪要用同一组值（也不存在本脚本的 PID 文件）
      const effective = envHostPort(port, host);
      say(`  正在等待服务就绪（${listenHost(effective.host)}:${effective.port}）…`);
      if (!(await waitReady(effective.port, effective.host, 60000, false))) {
        warn('服务没有在预期时间内就绪，最近日志：');
        say(tailLog(20));
        fail('系统服务启动失败。排查：sudo systemctl status codecamp，或 node scripts/setup.js logs');
      }
      printSummary(effective.port, effective.host);
      return;
    }
    warn('未能自动安装系统服务，改为普通后台启动（不影响使用）。');
  }

  const pid = startServer(port, host, !!opts.foreground);
  if (opts.foreground) return;

  say('  正在启动服务（首次启动会初始化数据库与演示数据）…');
  if (!(await waitReady(port, host))) {
    warn('服务没有在预期时间内就绪，最近日志：');
    say(tailLog(20));
    await discardFailedStart();
    fail('启动失败。可运行 `node scripts/setup.js logs` 查看完整日志。');
  }
  ok(`服务已启动（PID ${pid}）`);
  printSummary(port, host);
}

function printSummary(port, host) {
  const url = `http://${connectHost(host)}:${port}`;
  say('');
  say('安装完成 🎉');
  say(`  访问地址   ${url}`);
  if (WILDCARD_HOSTS.has(String(host || '').trim())) {
    say(`  局域网访问 http://<本机 IP>:${port}（请放行防火墙端口）`);
  }
  say('  初始账号   admin / teacher / student（初始密码见 README「快速开始」）');
  say('  安全提示   首次登录后请立即在「账号设置」修改密码');
  say('  改密码     node scripts/setup.js passwd admin（交互输入，不会留在 shell 历史）');
  say('  开机自启   sudo node scripts/setup.js service install');
  say('  常用命令   node scripts/setup.js status|logs|restart|update|uninstall');
  say(`  数据位置   ${DATA_DIR}（升级、卸载都不会自动删除）`);
}

async function cmdStart(opts) {
  const conf = loadConf();
  const port = Number(opts.port || conf.port || 3000);
  const host = String(opts.host || conf.host || DEFAULT_HOST);
  if (runningPid() && (await probe(port, host))) {
    ok(`服务已在运行：${serviceUrl(conf)}`);
    return;
  }
  const pid = startServer(port, host, !!opts.foreground);
  if (opts.foreground) return;
  if (!(await waitReady(port, host))) {
    await discardFailedStart();
    fail('启动失败，请查看日志：node scripts/setup.js logs');
  }
  ok(`服务已启动（PID ${pid}）：${serviceUrl(conf)}`);
}

async function cmdStop() {
  await stopServer();
}

async function cmdRestart() {
  const conf = loadConf();
  await stopServer(true);
  const port = Number(conf.port || 3000);
  const host = String(conf.host || DEFAULT_HOST);
  const pid = startServer(port, host, false);
  if (!(await waitReady(port, host))) {
    await discardFailedStart();
    fail('重启失败，请查看日志：node scripts/setup.js logs');
  }
  ok(`已重启（PID ${pid}）：${serviceUrl(conf)}`);
}

async function cmdStatus() {
  const conf = loadConf();
  const pid = runningPid();
  const port = Number(conf.port || 3000);
  const host = String(conf.host || DEFAULT_HOST);
  const up = await probe(port, host);
  say('CodeCamp 运行状态');
  say('----------------------------------------');
  say(`  版本       v${pkgVersion()}`);
  say(`  安装目录   ${ROOT}`);
  say(`  端口       ${port}（监听 ${listenHost(host)}）`);
  say(`  进程       ${pid ? `运行中，PID ${pid}` : '未运行'}`);
  say(`  健康检查   ${up ? '正常' : '无响应'}`);
  say(`  访问地址   ${serviceUrl(conf)}`);
  say(`  数据大小   ${sizeOf(DATA_DIR)}`);
  if (!pid && !up) say('\n  启动：node scripts/setup.js start');
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function sizeOf(dir) {
  let total = 0;
  const walk = (p) => {
    let entries;
    try {
      entries = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(p, e.name);
      if (e.isDirectory()) walk(full);
      else {
        try {
          total += fs.statSync(full).size;
        } catch {}
      }
    }
  };
  walk(dir);
  return `${(total / 1024 / 1024).toFixed(1)} MB`;
}

function tailLog(lines = 60) {
  try {
    const text = fs.readFileSync(LOG_FILE, 'utf8');
    return text.split('\n').slice(-lines).join('\n');
  } catch {
    return '（还没有日志文件，服务可能从未启动过）';
  }
}

function cmdLogs() {
  say(`日志文件：${LOG_FILE}`);
  say('----------------------------------------');
  say(tailLog(80));
}

function commandExists(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------- 更新用的辅助工具 ---------------------------- */

const REPO_URL = process.env.CODECAMP_REPO || 'https://github.com/tuohai24/codecamp';
const REPO_BRANCH = process.env.CODECAMP_BRANCH || 'main';

// 更新时绝不覆盖的顶层条目：数据、运行状态、依赖、git 元信息
const PROTECTED = new Set(['data', '.runtime', 'node_modules', '.git', '.env']);

function listFiles(dir, base = dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listFiles(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

// 计算文件摘要：小文件全量 sha256；大文件只取前 64KB（再加 size，避免前缀相同的文件误判），
// 这样 vendor 下几十 MB 的引擎不会每次升级都被完整哈希一遍。
const HASH_HEAD_BYTES = 64 * 1024;

function digestOf(file, full) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const len = full ? stat.size : Math.min(stat.size, HASH_HEAD_BYTES);
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = fs.readSync(fd, buf, off, len - off, off);
      if (!n) break;
      off += n;
    }
    const h = crypto.createHash('sha256');
    h.update(off === buf.length ? buf : buf.subarray(0, off));
    if (!full) h.update(`|size:${stat.size}`);
    return h.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

// 判断更新源与目标文件是否一致：
// 1) size 不同 → 必然不同；2) size 相同再比 mtime（秒级），不同 → 认为已更新过；
// 3) 都相同才做摘要（>512KB 只算前 64KB + size，小文件全量 sha256）。
// 这样「大小没变但内容变了」的文件不会被漏掉。
function sameFile(a, b) {
  let sa;
  let sb;
  try {
    sa = fs.statSync(a);
    sb = fs.statSync(b);
  } catch {
    return false;
  }
  if (!sa.isFile() || !sb.isFile()) return false;
  if (sa.size !== sb.size) return false;
  if (Math.floor(sa.mtimeMs / 1000) !== Math.floor(sb.mtimeMs / 1000)) return false;
  const full = sa.size <= 512 * 1024;
  try {
    return digestOf(a, full) === digestOf(b, full);
  } catch {
    return false;
  }
}

function syncTree(srcDir, destDir) {
  const changed = [];
  for (const rel of listFiles(srcDir)) {
    if (PROTECTED.has(rel.split(path.sep)[0])) continue;
    const from = path.join(srcDir, rel);
    const to = path.join(destDir, rel);
    if (sameFile(from, to)) continue;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    changed.push(rel);
  }
  return changed;
}

async function downloadTo(url, dest) {
  // 优先用系统工具（能自动走系统代理 / 镜像）；终端里把进度条放出来，
  // 源码包有几十 MB，静默下载看起来像卡死。
  const visible = process.stdout.isTTY;
  const stdio = visible ? ['ignore', 'inherit', 'inherit'] : 'ignore';
  if (commandExists('curl')) {
    execFileSync('curl', ['-fL', '--retry', '2', '--retry-delay', '1', '--connect-timeout', '15', '-o', dest, url], {
      stdio,
    });
    return;
  }
  if (commandExists('wget')) {
    execFileSync('wget', [visible ? '-c' : '-q', '-O', dest, url], { stdio });
    return;
  }
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
}

function extractTar(archive, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  // 关键：Windows 上 GNU tar 会把 "C:\..." 的盘符冒号当成「远程主机」，
  // 所以统一用相对路径 + cwd 调用，避免任何盘符出现在参数里。
  const base = path.dirname(archive);
  const rel = path.relative(base, destDir) || '.';
  const run = (extra) => execFileSync('tar', [...extra, '-xzf', path.basename(archive), '-C', rel], { cwd: base, stdio: 'ignore' });
  try {
    run([]);
  } catch {
    run(['--force-local']); // GNU tar 的兜底（bsdtar 不认这个参数，所以只重试一次）
  }
  const first = fs.readdirSync(destDir, { withFileTypes: true }).find((e) => e.isDirectory());
  return first ? path.join(destDir, first.name) : destDir;
}

function gitRev() {
  try {
    return execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=7', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function gitChangedFiles(from, to) {
  try {
    return execFileSync('git', ['-C', ROOT, 'diff', '--name-only', from, to], { encoding: 'utf8' })
      .trim()
      .split('\n')
      .filter(Boolean);
  } catch {
    return [];
  }
}

// 升级备份只留最近几次，避免 data/backups 越堆越大
function pruneBackups(keep = 5) {
  const dir = path.join(DATA_DIR, 'backups');
  try {
    const names = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    while (names.length > keep) {
      fs.rmSync(path.join(dir, names.shift()), { recursive: true, force: true });
    }
  } catch {}
}

// 下载最新源码包 → 逐文件比对 → 覆盖代码（data/、.runtime/ 等受保护目录不动）
async function fetchAndSyncCode() {
  const slug = REPO_URL.replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const url = process.env.CODECAMP_TARBALL || `https://codeload.github.com/${slug}/tar.gz/refs/heads/${REPO_BRANCH}`;
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'cc-update-'));
  try {
    const archive = path.join(tmp, 'src.tar.gz');
    await downloadTo(url, archive);
    const srcDir = extractTar(archive, path.join(tmp, 'x'));
    if (!fs.existsSync(path.join(srcDir, 'server.js'))) throw new Error('压缩包里没有 server.js');
    let remoteVersion = '';
    try {
      remoteVersion = JSON.parse(fs.readFileSync(path.join(srcDir, 'package.json'), 'utf8')).version || '';
    } catch {}
    return { url, remoteVersion, changed: syncTree(srcDir, ROOT) };
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
}

async function cmdUpdate(opts) {
  const oldVersion = pkgVersion();
  say(`更新 CodeCamp（当前 v${oldVersion}）`);
  say('----------------------------------------');
  checkNode();

  const conf = loadConf();
  const port = Number(conf.port || 3000);
  const host = String(conf.host || DEFAULT_HOST);
  // 升级同样要保证 .env / APP_SECRET：老安装可能从来没有生成过
  ensureEnv(port, host);
  const isGit = fs.existsSync(path.join(ROOT, '.git')) && commandExists('git');
  // --tarball：即使有 .git 也改用源码包覆盖（GitHub 的 git 端口被墙、但 codeload / 镜像还能下时用）
  const useTarball = !!opts.tarball || !isGit;
  const wasRunning = !!runningPid();

  // 1. 先探测有没有新版本：git 仓库可以只 fetch 不切代码，
  //    没有新提交就直接结束，完全不打断正在运行的服务。
  if (!useTarball && !opts.force) {
    const localRev = gitRev();
    let remoteRev = '';
    try {
      // 注意：这里不能用 --depth 1，浅克隆会让后续 pull 判定成「历史分叉」
      execFileSync('git', ['-C', ROOT, 'fetch', 'origin', REPO_BRANCH], {
        stdio: 'ignore',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
      remoteRev = execFileSync('git', ['-C', ROOT, 'rev-parse', '--short=7', 'FETCH_HEAD'], { encoding: 'utf8' }).trim();
    } catch {
      warn('访问远端仓库失败（网络不通或没有权限），只能按当前代码重启。');
    }
    if (remoteRev && localRev && remoteRev === localRev) {
      ok(`代码已是最新（v${oldVersion} · ${localRev}），服务未中断。`);
      say('        想强制重启：node scripts/setup.js restart');
      return;
    }
    if (remoteRev) {
      let remoteVersion = '';
      try {
        remoteVersion = JSON.parse(execFileSync('git', ['-C', ROOT, 'show', 'FETCH_HEAD:package.json'], { encoding: 'utf8' })).version || '';
      } catch {}
      const verText = remoteVersion && remoteVersion !== oldVersion ? `v${oldVersion} → v${remoteVersion}` : `v${oldVersion}（版本号未变，以代码为准）`;
      say(`  发现新版本：${verText}（${localRev || '?'} → ${remoteRev}）`);
    }
  }

  // 2. 停服务 + 备份数据库：新代码有问题时可以把备份放回去
  if (wasRunning) await stopServer(true);
  const backup = path.join(DATA_DIR, 'backups', new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19));
  let backupDone = false;
  try {
    fs.mkdirSync(backup, { recursive: true });
    let saved = 0;
    for (const name of ['codecamp.db', 'codecamp.db-wal', 'codecamp.db-shm']) {
      const from = path.join(DATA_DIR, name);
      if (fs.existsSync(from)) {
        fs.copyFileSync(from, path.join(backup, name));
        saved++;
      }
    }
    if (saved) {
      backupDone = true;
      ok(`已备份数据库到 ${path.relative(ROOT, backup)}`);
      pruneBackups(5);
    } else {
      warn('还没有数据库文件，跳过备份（首次启动会自动创建）');
      try {
        fs.rmdirSync(backup);
      } catch {}
    }
  } catch (e) {
    warn(`备份失败：${e.message}`);
  }

  // 3. 拉代码：git 仓库走 pull，压缩包安装的走「下载最新包 + 覆盖代码文件」
  const beforeRev = isGit ? gitRev() : '';

  if (!useTarball) {
    let pulled = false;
    try {
      execFileSync('git', ['-C', ROOT, 'pull', '--ff-only'], { stdio: 'inherit', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
      pulled = true;
    } catch {
      if (opts.force) {
        warn('--force 已启用：丢弃本地改动，强制对齐远端最新代码。');
        try {
          execFileSync('git', ['-C', ROOT, 'fetch', 'origin', REPO_BRANCH], { stdio: 'inherit' });
          execFileSync('git', ['-C', ROOT, 'reset', '--hard', 'FETCH_HEAD'], { stdio: 'inherit' });
          pulled = true;
        } catch {
          warn('强制更新失败，需要能访问 GitHub。');
        }
      } else {
        warn('git pull 没有成功：可能是本地改过文件或网络不通。');
        say('        保留本地改动并重试：先 git stash');
        say('        丢弃本地改动强制更新：./install.sh update --force');
        say('        走不通 git 但能下载源码包：./install.sh update --tarball');
      }
    }

    const afterRev = pulled ? gitRev() : beforeRev;
    if (pulled && beforeRev && afterRev && beforeRev !== afterRev) {
      const names = gitChangedFiles(beforeRev, afterRev);
      ok(`代码已更新：${beforeRev} → ${afterRev}（${names.length} 个文件有变化）`);
      if (names.length && names.length <= 12) names.forEach((n) => say(`        · ${n}`));
      else if (names.length > 12) {
        names.slice(0, 12).forEach((n) => say(`        · ${n}`));
        say(`        · … 另有 ${names.length - 12} 个文件`);
      }
    } else if (pulled) {
      ok(`代码已是最新（${afterRev || '已同步'}，没有新提交）`);
    }
  } else {
    // 压缩包 / 手动解压安装：下载最新源码包，逐个文件比对后覆盖
    const slug = REPO_URL.replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
    const url = process.env.CODECAMP_TARBALL || `https://codeload.github.com/${slug}/tar.gz/refs/heads/${REPO_BRANCH}`;
    try {
      say(`  ${useTarball && isGit ? '按 --tarball 要求改用源码包' : '当前目录不是 git 仓库，改为下载最新源码包'}：${url}`);
      const { changed, remoteVersion } = await fetchAndSyncCode();
      if (remoteVersion) say(`  远端版本：v${remoteVersion}`);
      if (changed.length) {
        const verText = remoteVersion && remoteVersion !== oldVersion ? `版本 v${oldVersion} → v${remoteVersion}，` : '';
        ok(`代码已更新：${verText}${changed.length} 个文件有变化（data/ 与 .runtime/ 未受影响）`);
        changed.slice(0, 12).forEach((n) => say(`        · ${n}`));
        if (changed.length > 12) say(`        · … 另有 ${changed.length - 12} 个文件`);
      } else {
        ok(`代码已是最新（v${oldVersion}${remoteVersion && remoteVersion !== oldVersion ? `，远端为 v${remoteVersion}` : ''}，文件与远端一致）`);
      }
    } catch (e) {
      warn(`下载更新失败：${e.message}`);
      say('        可以手动下载解压覆盖到本目录（保留 data/ 不动），或先安装 git 后重试。');
    }
  }

  // 3. 启动：原来在跑才重启，保持更新前的状态
  const newVersion = pkgVersion();
  saveConf({ version: newVersion, updatedAt: new Date().toISOString() });

  if (wasRunning && !opts['no-start']) {
    const pid = startServer(port, host, false);
    if (!(await waitReady(port, host, 60000))) {
      warn('新版本启动失败，日志末尾：');
      say(tailLog(25));
      await discardFailedStart();
      fail(`升级失败。数据库备份在 ${backup}，回滚该目录后重新 ./install.sh 即可。`);
    }
    ok(`已用新版本启动（PID ${pid}）：${serviceUrl({ port, host })}`);
  } else if (!wasRunning) {
    say('  服务更新前未在运行，未自动启动。需要时执行：node scripts/setup.js start');
  }

  say('');
  if (oldVersion !== newVersion) ok(`版本：v${oldVersion} → v${newVersion}`);
  if (backupDone) say(`  数据备份：${backup}`);
}

/* ------------------------------ 修复安装 ------------------------------ */

// 只读打开数据库做一次快速体检；服务在跑也能查（WAL 模式支持并发读）
function dbQuickCheck(file) {
  let db;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const row = db.prepare('PRAGMA quick_check').get();
    const verdict = row ? String(Object.values(row)[0] ?? '') : '';
    let users = null;
    try {
      users = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    } catch {}
    return { ok: verdict === '' || verdict.toLowerCase() === 'ok', verdict: verdict || 'ok', users };
  } catch (e) {
    return { ok: false, verdict: e.message };
  } finally {
    try {
      db && db.close();
    } catch {}
  }
}

async function cmdRepair(opts) {
  say(`修复 CodeCamp 安装（v${pkgVersion()}）`);
  say('----------------------------------------');
  checkNode();

  const fixed = [];
  const broken = [];

  // 1. 目录结构：缺什么补什么（数据不会被动到）
  for (const dir of [RUNTIME, DATA_DIR, LOG_DIR, path.join(DATA_DIR, 'uploads'), path.join(DATA_DIR, 'sb3')]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      fixed.push(`补建目录 ${path.relative(ROOT, dir) || dir}`);
    }
  }
  if (!fixed.length) ok('目录结构完整');

  // 2. 进程状态：PID 文件指向一个已经不存在的进程时清掉
  const stalePid = readPid();
  if (stalePid && !alive(stalePid)) {
    try {
      fs.rmSync(PID_FILE, { force: true });
    } catch {}
    fixed.push(`清理残留 PID 文件（进程 ${stalePid} 已不存在）`);
  }

  // 3. 配置：端口 / 监听地址不合法就重置
  let conf = loadConf();
  let port = Number(conf.port || 3000);
  const host = String(conf.host || DEFAULT_HOST);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    conf = saveConf({ port: 3000 });
    port = 3000;
    fixed.push('端口配置不合法，已重置为 3000');
  }
  if (!conf.version) saveConf({ version: pkgVersion() });
  ok(`配置正常（${listenHost(host)}:${port}）`);
  // 老安装可能没有 .env：修复时顺手补上（已有 .env 不会被覆盖）
  ensureEnv(port, host);

  // 4. 代码完整性
  const required = ['server.js', 'package.json', 'src/api.js', 'src/db.js', 'src/auth.js', 'public/index.html', 'scripts/setup.js'];
  const missing = required.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
  if (!missing.length) {
    ok('代码文件完整');
  } else {
    warn(`缺少关键文件：${missing.join('、')}`);
    broken.push('代码文件缺失');
    if (!opts.code) say('        加 --code 可以从官方仓库补齐：./install.sh repair --code');
  }

  // 5. 数据库
  const dbFile = path.join(DATA_DIR, 'codecamp.db');
  if (fs.existsSync(dbFile)) {
    let dbSize = '';
    try {
      dbSize = humanSize(fs.statSync(dbFile).size);
    } catch {}
    const res = dbQuickCheck(dbFile);
    if (res.ok) {
      const bits = [];
      if (dbSize) bits.push(dbSize);
      if (typeof res.users === 'number') bits.push(`${res.users} 个账号`);
      ok(`数据库可读${bits.length ? `（${bits.join('，')}）` : ''}`);
    } else {
      warn(`数据库体检未通过：${res.verdict}`);
      const backups = path.join(DATA_DIR, 'backups');
      let latest = '';
      try {
        latest = fs
          .readdirSync(backups, { withFileTypes: true })
          .filter((e) => e.isDirectory())
          .map((e) => e.name)
          .sort()
          .pop();
      } catch {}
      if (latest) say(`        可回滚到备份：${path.relative(ROOT, path.join(backups, latest))}/ 里的 db 复制回 data/`);
      else say('        还没有可用备份，建议先停服并复制 data/ 目录留档');
      broken.push('数据库异常');
    }
  } else {
    say('  还没有数据库文件（首次启动会自动初始化演示数据）');
  }

  // 6. 端口冲突：被别的程序占了，重启也起不来，先说清楚
  const occupied = !(await portFree(port, host)) && !(await probe(port, host));
  if (occupied) {
    warn(`端口 ${port} 在 ${listenHost(host)} 上不可用（被其它程序占用，或该地址不属于本机）`);
    broken.push('端口被占用');
  }

  // 7. 缺文件时可以选择从官方仓库重新同步代码（只覆盖代码，不动数据）
  if (missing.length && opts.code) {
    say('  正在从官方仓库重新同步代码文件…');
    try {
      const { changed, remoteVersion } = await fetchAndSyncCode();
      ok(`已同步 ${changed.length} 个文件${remoteVersion ? `（远端 v${remoteVersion}）` : ''}，data/ 与 .runtime/ 未受影响`);
      fixed.push('从远端补齐代码文件');
      const stillMissing = required.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
      if (!stillMissing.length) {
        const i = broken.indexOf('代码文件缺失');
        if (i >= 0) broken.splice(i, 1);
      }
    } catch (e) {
      warn(`同步代码失败：${e.message}`);
    }
  }

  // 8. 重启并自检：修复的最终目的就是让服务真的能用
  if (opts['no-start']) {
    say('  已按 --no-start 跳过启动。');
  } else if (broken.includes('端口被占用')) {
    warn('端口冲突未解决，暂不启动。换端口：./install.sh install --port 3001');
  } else {
    const wasRunning = !!runningPid();
    if (wasRunning) await stopServer(true);
    const pid = startServer(port, host, false);
    say('  正在启动并自检…');
    if (!(await waitReady(port, host))) {
      warn('启动后端口没有响应，日志末尾：');
      say(tailLog(25));
      say('');
      say('  常见原因：端口冲突 / 代码文件损坏 / 数据目录没有写权限。');
      await discardFailedStart();
      fail('修复未能让服务正常启动。');
    }
    ok(`服务已就绪（PID ${pid}）：${serviceUrl({ port, host })}`);
  }

  say('');
  if (fixed.length) {
    say('  本次修复：');
    fixed.forEach((f) => say(`    · ${f}`));
  } else {
    say('  没有发现需要修复的问题。');
  }
  if (broken.length) say(`  仍需注意：${broken.join('、')}`);
  say('  数据未做任何删除；版本 v' + pkgVersion());
}

async function cmdUninstall(opts) {
  say('卸载 CodeCamp');
  say('----------------------------------------');
  const purge = !!opts.purge;
  const auto = !!opts.yes || !!opts.y;

  say(`  安装目录：${ROOT}`);
  say(`  数据目录：${DATA_DIR}${purge ? '（将被删除）' : '（保留）'}`);
  say('');
  say('  将会：停止服务、删除 .runtime 运行状态与 data/logs 日志。');
  if (purge) say('  警告：--purge 会连同账号、作品、上传素材一起删除，无法恢复！');
  else say('  账号、作品、上传素材（data/）会保留，重新安装后依然可用。');
  say('');

  if (!auto) {
    const answer = await ask(purge ? '确认卸载并删除全部数据？输入 yes 继续：' : '确认卸载？输入 yes 继续：');
    if (answer.toLowerCase() !== 'yes' && answer.toLowerCase() !== 'y') {
      say('已取消。');
      return;
    }
  }

  await stopServer(true);
  ok('服务已停止');

  try {
    fs.rmSync(RUNTIME, { recursive: true, force: true });
    ok('已删除 .runtime');
  } catch (e) {
    warn(`删除 .runtime 失败：${e.message}`);
  }
  try {
    fs.rmSync(LOG_DIR, { recursive: true, force: true });
    ok('已删除运行日志');
  } catch {}

  if (purge) {
    try {
      fs.rmSync(DATA_DIR, { recursive: true, force: true });
      ok('已删除 data（账号、作品、素材）');
    } catch (e) {
      warn(`删除 data 失败：${e.message}，请手动删除 ${DATA_DIR}`);
    }
  }

  say('');
  say('卸载完成。');
  say(`  代码目录还在：${ROOT}`);
  say('  确认不再需要时可以整个删掉该目录（Windows 资源管理器 / rm -rf 均可）。');
  say('  如果装过开机自启服务，建议一并移除：sudo node scripts/setup.js service remove');
  if (!purge) say(`  想彻底清空数据：node scripts/setup.js uninstall --purge`);
}

async function cmdPasswd(opts) {
  const username = opts._[0];
  if (!username) {
    fail('用法：node scripts/setup.js passwd <用户名>（交互输入新密码）\n        兼容旧用法：passwd <用户名> <新密码>（密码会留在 shell 历史里）');
  }
  let password = opts._[1];
  if (password) {
    warn('命令行里明文传入密码会留在 shell 历史 / 进程列表里，建议只执行 `passwd <用户名>` 交互输入。');
  } else {
    // 无 TTY（管道 / CI）时按约定只读一行，不做二次确认，避免把管道里的后续行吃掉
    const interactive = !!process.stdin.isTTY;
    password = await askHidden(`  请输入 ${username} 的新密码（至少 6 位，输入不显示）：`);
    if (interactive && password) {
      const again = await askHidden('  请再输入一次确认：');
      if (again !== password) fail('两次输入的密码不一致，已取消。');
    }
  }
  if (!password) fail('没有输入新密码，已取消。');
  if (password.length < 6) fail('新密码至少 6 位');
  const { hashPassword } = require('../src/auth');
  const { db } = require('../src/db');
  const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (!user) fail(`用户不存在：${username}`);
  db.prepare('UPDATE users SET password = ? WHERE id = ?').run(hashPassword(password), user.id);
  ok(`已更新 ${username} 的密码`);
}

/* ------------------------------- 系统服务 ------------------------------- */

const UNIT_NAME = 'codecamp.service';
const UNIT_PATH = `/etc/systemd/system/${UNIT_NAME}`;

function systemdAvailable() {
  if (process.platform !== 'linux') return false;
  if (!commandExists('systemctl')) return false;
  // 容器里经常有 systemctl 却没有跑 systemd，用 /run/systemd/system 判断
  return fs.existsSync('/run/systemd/system');
}

function isRootUser() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

// systemd 的 ExecStart / WorkingDirectory 里带空格时要加引号
function unitQuote(value) {
  const s = String(value);
  if (!/[\s"'\\]/.test(s)) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function serviceUser() {
  // 用 sudo 运行时，服务应该仍以普通用户身份跑，而不是 root
  if (process.env.SUDO_USER) return process.env.SUDO_USER;
  try {
    return os.userInfo().username;
  } catch {
    return 'codecamp';
  }
}

function serviceUnitText(conf) {
  return [
    '[Unit]',
    'Description=CodeCamp 少儿编程教学平台',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `User=${serviceUser()}`,
    `WorkingDirectory=${unitQuote(ROOT)}`,
    `ExecStart=${unitQuote(process.execPath)} server.js`,
    'Restart=always',
    'RestartSec=3',
    `EnvironmentFile=${unitQuote(ENV_FILE)}`,
    'StandardOutput=journal',
    'StandardError=journal',
    'SyslogIdentifier=codecamp',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
}

function printUnit(text) {
  say('');
  say('---------------- ' + UNIT_NAME + ' ----------------');
  for (const line of String(text).split('\n')) say(line ? `  ${line}` : '');
  say('--------------------------------------------------');
  say(`  保存到 ${UNIT_PATH} 后执行：`);
  say('    sudo systemctl daemon-reload');
  say('    sudo systemctl enable --now codecamp');
  say('  查看状态：sudo systemctl status codecamp --no-pager');
  say('  查看日志：sudo journalctl -u codecamp -n 50 --no-pager');
  say('');
}

function runSystemctl(args) {
  try {
    const out = execFileSync('systemctl', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60000,
    });
    return { ok: true, out: String(out || '').trim() };
  } catch (e) {
    const parts = [];
    if (e && e.stderr) parts.push(String(e.stderr));
    if (e && e.stdout) parts.push(String(e.stdout));
    if (!parts.length && e && e.message) parts.push(String(e.message));
    return { ok: false, err: parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, 500) };
  }
}

function printWindowsServiceTemplate() {
  const node = process.execPath;
  const entry = path.join(ROOT, 'server.js');
  const svcLog = path.join(LOG_DIR, 'service.log');
  say('  Windows 下让 CodeCamp 开机自启，任选一种（管理员 PowerShell）：');
  say('');
  say('  方案 A：nssm（推荐，崩溃自动重启）');
  say(`    nssm install CodeCamp "${node}" "${entry}"`);
  say(`    nssm set CodeCamp AppDirectory "${ROOT}"`);
  say(`    nssm set CodeCamp AppStdout "${svcLog}"`);
  say(`    nssm set CodeCamp AppStderr "${svcLog}"`);
  say('    nssm set CodeCamp Start SERVICE_AUTO_START');
  say('    nssm start CodeCamp');
  say('');
  say('  方案 B：schtasks（系统自带，无第三方工具）');
  say(`    schtasks /Create /TN CodeCamp /SC ONSTART /RU SYSTEM /TR "\\"${node}\\" \\"${entry}\\"" /F`);
  say('    schtasks /Run /TN CodeCamp');
  say('');
  say('  卸载：nssm remove CodeCamp confirm  或  schtasks /Delete /TN CodeCamp /F');
}

/**
 * 安装系统服务。返回 true 表示已经交给 systemd 托管；
 * false 表示当前环境装不了（已打印可复制的模板），调用方可以退回普通后台启动。
 */
async function serviceInstall() {
  const conf = loadConf();
  const port = Number(conf.port || 3000);
  const host = String(conf.host || DEFAULT_HOST);
  ensureEnv(port, host);

  if (isWin) {
    printWindowsServiceTemplate();
    return false;
  }
  if (process.platform !== 'linux') {
    say('  当前系统不是 Linux，setup.js 不会自动安装系统服务。');
    say('  macOS 可以把下面命令加入「登录项」，或用 launchd 拉起：');
    say(`      ${process.execPath} ${path.join(ROOT, 'server.js')}`);
    say(`  前台验证可先运行：node scripts/setup.js start`);
    return false;
  }
  const unit = serviceUnitText(conf);
  if (!systemdAvailable()) {
    say('  没有检测到正在运行的 systemd（/run/systemd/system 不存在，或容器里没有 systemd）。');
    say('  可以手动保存下面的 unit 交给宿主机安装：');
    printUnit(unit);
    return false;
  }
  if (!isRootUser()) {
    say('  安装 systemd 服务需要 root 权限（要写 /etc/systemd/system）。请用：');
    say('      sudo node scripts/setup.js service install');
    say('  或者按下面内容手动安装：');
    printUnit(unit);
    return false;
  }

  try {
    fs.writeFileSync(UNIT_PATH, unit + '\n');
    ok(`已写入 ${UNIT_PATH}`);
  } catch (e) {
    warn(`写入 ${UNIT_PATH} 失败：${e.message}`);
    printUnit(unit);
    return false;
  }

  // 交给 systemd 之前先停掉 setup.js 自己 detached 拉起的那份，避免两个进程抢端口
  if (runningPid()) {
    await stopServer(true);
    ok('已停止安装脚本启动的临时进程，改由 systemd 托管');
  }

  const reload = runSystemctl(['daemon-reload']);
  if (!reload.ok) {
    warn(`systemctl daemon-reload 失败：${reload.err || '未知错误'}`);
    say('  可手动执行：sudo systemctl daemon-reload');
  }
  const enable = runSystemctl(['enable', '--now', UNIT_NAME]);
  if (!enable.ok) {
    warn(`systemctl enable --now 失败：${enable.err || '未知错误'}`);
    say('  可手动执行：sudo systemctl enable --now codecamp');
    say('  排查日志：sudo journalctl -u codecamp -n 50 --no-pager');
    return false;
  }
  ok(`systemd 服务已启用并启动：${UNIT_NAME}`);
  return true;
}

async function serviceRemove() {
  if (isWin) {
    say('  请用管理员 PowerShell 执行：');
    say('    nssm stop CodeCamp');
    say('    nssm remove CodeCamp confirm');
    say('  或：schtasks /Delete /TN CodeCamp /F');
    return;
  }
  if (process.platform !== 'linux') {
    say('  当前系统不是 Linux，没有可删除的 systemd 服务。');
    return;
  }
  if (!systemdAvailable()) {
    say('  没有检测到可用的 systemd，跳过 systemctl 操作。');
    if (fs.existsSync(UNIT_PATH)) say(`  如确认不需要，可手动删除：sudo rm -f ${UNIT_PATH}`);
    return;
  }
  if (!isRootUser()) {
    say('  停用 / 删除 systemd 服务需要 root 权限，请执行：');
    say('      sudo node scripts/setup.js service remove');
    return;
  }
  const disable = runSystemctl(['disable', '--now', UNIT_NAME]);
  if (disable.ok) ok(`已停用并停止 ${UNIT_NAME}`);
  else warn(`systemctl disable --now 失败：${disable.err || '未知错误'}（服务可能本来就没有安装 / 没有运行）`);

  if (fs.existsSync(UNIT_PATH)) {
    try {
      fs.rmSync(UNIT_PATH, { force: true });
      ok(`已删除 ${UNIT_PATH}`);
    } catch (e) {
      warn(`删除 ${UNIT_PATH} 失败：${e.message}，请手动 sudo rm -f ${UNIT_PATH}`);
    }
  } else {
    say(`  ${UNIT_PATH} 不存在，可能已经移除过了`);
  }
  const reload = runSystemctl(['daemon-reload']);
  if (!reload.ok) warn(`systemctl daemon-reload 失败：${reload.err || '未知错误'}，可手动执行 sudo systemctl daemon-reload`);
  ok('systemd 服务已移除（代码目录与 data/ 都保留）');
}

async function cmdService(opts) {
  const action = String(
    (opts._ && opts._[0]) || (opts.remove ? 'remove' : opts.print ? 'print' : 'install')
  ).toLowerCase();
  say(`CodeCamp 系统服务（${action}）`);
  say('----------------------------------------');
  if (action === 'install' || action === 'enable') {
    const installed = await serviceInstall();
    if (!installed) say('  未能自动安装系统服务；可以继续用 ./install.sh start 手动启动，或按上面的模板手动配置。');
    return;
  }
  if (action === 'remove' || action === 'uninstall' || action === 'disable') {
    await serviceRemove();
    return;
  }
  if (action === 'print' || action === 'unit') {
    const conf = loadConf();
    ensureEnv(Number(conf.port || 3000), String(conf.host || DEFAULT_HOST));
    printUnit(serviceUnitText(conf));
    return;
  }
  if (action === 'status') {
    if (!systemdAvailable()) {
      say('  没有可用的 systemd；用 node scripts/setup.js status 查看进程与健康检查。');
      return;
    }
    const res = runSystemctl(['status', UNIT_NAME, '--no-pager', '-l']);
    say(res.out || res.err || '（systemctl 没有输出）');
    return;
  }
  if (action === 'restart' || action === 'stop' || action === 'start') {
    if (!systemdAvailable()) {
      say('  没有可用的 systemd；用 node scripts/setup.js restart|stop 管理进程。');
      return;
    }
    if (!isRootUser()) {
      say(`  需要 root：sudo node scripts/setup.js service ${action}`);
      return;
    }
    const res = runSystemctl([action, UNIT_NAME]);
    if (res.ok) ok(`systemctl ${action} codecamp 完成`);
    else {
      warn(`systemctl ${action} 失败：${res.err || '未知错误'}`);
      say(`  可手动执行：sudo systemctl ${action} codecamp`);
    }
    return;
  }
  say('用法：node scripts/setup.js service [install|print|remove|status|start|stop|restart]');
}

/* ------------------------------- 交互菜单 ------------------------------- */

// 中文是双宽字符，按显示宽度补空格菜单才会对齐
const dispWidth = (s) => [...s].reduce((n, ch) => n + (/[\u1100-\uFFEF]/.test(ch) ? 2 : 1), 0);
const padW = (s, w) => s + ' '.repeat(Math.max(2, w - dispWidth(s)));

async function menuInstall() {
  const conf = loadConf();
  const fallback = Number(conf.port || 3000);
  const input = (await ask(`  端口（回车用 ${fallback}）：`)).trim();
  const port = input ? Number(input) : fallback;
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`端口不合法：${input}`);
  const hostInput = (
    await ask(`  监听地址（回车用 ${String(conf.host || DEFAULT_HOST)}，只本机可用 127.0.0.1）：`)
  ).trim();
  await cmdInstall({ _: [], port: String(port), host: hostInput || String(conf.host || DEFAULT_HOST) });
}

async function menuUpdate() {
  const ans = (await ask('  升级方式（回车默认 / f 丢弃本地改动 / t 用源码包）：')).toLowerCase();
  await cmdUpdate({ force: ans === 'f', tarball: ans === 't' });
}

async function menuRepair() {
  const ans = (await ask('  是否从官方仓库补齐代码文件？[y/N] ')).toLowerCase();
  await cmdRepair({ code: ans === 'y' || ans === 'yes' });
}

async function menuPasswd() {
  const username = (await ask('  用户名（如 admin）：')).trim();
  if (!username) {
    say('  已取消。');
    return;
  }
  // 直接复用 cmdPasswd：密码交互输入且不回显，不会出现在 shell 历史里
  await cmdPasswd({ _: [username] });
}

const MENU = [
  { key: '1', label: '安装 / 启动', hint: '首次安装，或服务停着时启动服务', run: menuInstall },
  { key: '2', label: '运行状态', hint: '版本、端口、进程、健康检查、数据体积', run: () => cmdStatus() },
  { key: '3', label: '升级到最新版', hint: '先备份数据库，再更新代码并重启', run: menuUpdate },
  { key: '4', label: '修复安装', hint: '体检目录 / 配置 / 进程 / 数据库并重启', run: menuRepair },
  { key: '5', label: '重启服务', hint: '改了配置或服务卡住时用', run: () => cmdRestart() },
  { key: '6', label: '停止服务', hint: '数据不会动', run: () => cmdStop() },
  { key: '7', label: '查看日志', hint: '最近 80 行运行日志', run: () => cmdLogs() },
  { key: '8', label: '重置账号密码', hint: '忘记密码时用（输入不回显）', run: menuPasswd },
  { key: '9', label: '卸载（保留数据）', hint: '停服务、清运行状态，账号作品都在', run: () => cmdUninstall({ purge: false }) },
  { key: '10', label: '卸载并删除数据', hint: '连账号、作品、素材一起删除，不可恢复', run: () => cmdUninstall({ purge: true }) },
  { key: '11', label: '安装开机自启', hint: 'Linux systemd / Windows 服务模板', run: () => cmdService({ _: ['install'] }) },
];

async function paintMenu() {
  const conf = loadConf();
  const port = Number(conf.port || 3000);
  const pid = runningPid();
  const up = await probe(port, conf.host);
  const state = pid
    ? up
      ? `运行中（PID ${pid}）`
      : `进程在（PID ${pid}）但端口无响应 · 建议先「修复安装」`
    : up
      ? '端口有响应（但不是本目录启动的）'
      : '未运行';

  say('');
  say('================================================');
  say(`  CodeCamp v${pkgVersion()}  管理菜单`);
  say('------------------------------------------------');
  say(`  状态   ${state}`);
  say(`  地址   ${serviceUrl(conf)}`);
  say(`  目录   ${ROOT}`);
  say('  数据   data/ 与 .runtime/（升级、卸载默认保留）');
  say('================================================');
  for (const m of MENU) say(`  ${m.key.padStart(2)}) ${padW(m.label, 20)}${m.hint}`);
  say('   0) 退出');
  say('');
}

async function cmdMenu() {
  if (!process.stdin.isTTY) {
    say('菜单需要在交互式终端里运行：在安装目录直接执行 ./install.sh 或 .\\install.ps1。');
    say('非交互环境请直接用子命令：install | update | repair | uninstall | status …');
    return;
  }

  for (;;) {
    await paintMenu();
    const ans = (await ask('  请输入编号（回车刷新，0 退出）：')).toLowerCase();
    if (!ans) continue;
    if (ans === '0' || ans === 'q' || ans === 'quit' || ans === 'exit') {
      say('  已退出。');
      return;
    }
    const item = MENU.find((m) => m.key === ans);
    if (!item) {
      say(`  没有「${ans}」这个选项，输入 0 退出。`);
      continue;
    }
    say('');
    try {
      await item.run();
    } catch (e) {
      // 菜单模式下单步失败不影响继续操作
      if (e instanceof SetupError) say('  [失败] ' + e.message);
      else say('  出错了：' + (e && e.message ? e.message : String(e)));
    }
    say('');
    await ask('  按回车返回菜单 ');
    if (!process.stdin.isTTY) return;
  }
}

function cmdHelp() {
  say(`CodeCamp v${pkgVersion()} 管理脚本

用法：node scripts/setup.js <命令> [选项]
      node scripts/setup.js            在交互式终端里打开管理菜单

命令：
  menu          管理菜单（安装 / 升级 / 修复 / 卸载都在这一个界面里）
  install       安装并后台启动（默认端口 3000，默认只监听 127.0.0.1）
    --port N      指定端口
    --host H      监听地址（默认 127.0.0.1；要给局域网用填 0.0.0.0 或本机 IP）
    --foreground  前台运行，Ctrl+C 停止
    --service     同时安装系统服务（Linux systemd，Windows 打印服务模板）
  update        备份数据库 → 拉取最新代码 → 重启（git 与压缩包安装都支持）
    --force       本地改过文件时丢弃改动，强制对齐远端
    --tarball     改用源码包覆盖（git 拉不动、但能下载源码包时）
    --no-start    只更新代码，不自动重启
  repair        体检查目录 / 配置 / PID / 数据库，补缺失目录并重启自检
    --code        从官方仓库重新同步代码文件（不动 data/）
    --no-start    只体检和修复，不启动服务
  service       系统服务托管
    install       安装并启用（Linux systemd；Windows 打印 nssm / schtasks 模板）
    print         只打印 unit 内容，不写入系统
    remove        停用并删除 unit
    status        查看 systemd 服务状态
  uninstall     停止服务并清理运行状态（默认保留数据）
    --purge       连同 data/（账号、作品、素材）一起删除
    --yes         跳过确认
  start | stop | restart | status | logs
  passwd <用户名>            重置密码（交互输入，不回显、不进 shell 历史）
  passwd <用户名> <新密码>   兼容旧用法，密码会留在 shell 历史里

说明：
  首次安装会自动生成 .env 与随机 APP_SECRET（已有 .env 不会覆盖，只补密钥）。
  升级 / 修复也不会覆盖 .env。

示例：
  node scripts/setup.js menu
  node scripts/setup.js install --port 8080 --host 0.0.0.0
  node scripts/setup.js install --service
  node scripts/setup.js passwd admin
  node scripts/setup.js update
  node scripts/setup.js repair --code
  node scripts/setup.js uninstall --purge`);
}

/* ------------------------------- 入口 ------------------------------- */

(async () => {
  const argv = process.argv.slice(2);
  const opts = parseArgs(argv);
  const cmd = opts._.shift() || 'help';
  switch (cmd) {
    case 'menu':
      return cmdMenu();
    case 'install':
      return cmdInstall(opts);
    case 'start':
      return cmdStart(opts);
    case 'stop':
      return cmdStop();
    case 'restart':
      return cmdRestart();
    case 'status':
      return cmdStatus();
    case 'logs':
      return cmdLogs();
    case 'update':
      return cmdUpdate(opts);
    case 'repair':
      return cmdRepair(opts);
    case 'uninstall':
      return cmdUninstall(opts);
    case 'passwd':
      return cmdPasswd(opts);
    case 'service':
      return cmdService(opts);
    case 'help':
    case '--help':
    case '-h':
      // 不带任何参数的交互式调用直接进菜单，比先看帮助再敲命令顺手
      if (!argv.length && process.stdin.isTTY) return cmdMenu();
      return cmdHelp();
    default:
      say(`未知命令：${cmd}`);
      say('');
      return cmdHelp();
  }
})().catch((e) => {
  say('');
  if (e instanceof SetupError) {
    say('  [失败] ' + e.message);
  } else {
    say('出错了：' + (e && e.message ? e.message : String(e)));
  }
  process.exit(1);
});
