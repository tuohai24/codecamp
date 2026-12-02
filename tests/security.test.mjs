import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 3219;
const BASE = `http://127.0.0.1:${PORT}`;
const APP_SECRET = 'test-secret-0123456789abcdef0123456789abcdef';
let child;
let dataDir;
let db;
const tokens = {};

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const res = await fetch(BASE + '/api/site');
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('测试服务器启动超时');
}

async function api(pathname, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }
  return { res, payload };
}

async function login(username, password = '123456') {
  const { res, payload } = await api('/api/auth/login', { method: 'POST', body: { username, password } });
  assert.equal(res.status, 200, `login ${username} failed: ${JSON.stringify(payload)}`);
  return payload.token;
}

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'codecamp-sec-'));
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CODECAMP_DATA_DIR: dataDir, APP_SECRET },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', () => {});
  await waitForServer();
  tokens.admin = await login('admin');
  tokens.teacher = await login('teacher');
  tokens.teacher2 = await login('teacher2');
  tokens.student = await login('student');
  tokens.student2 = await login('xiaohong');
  db = new DatabaseSync(path.join(dataDir, 'codecamp.db'));
});

after(async () => {
  try {
    db?.close();
  } catch {}
  child?.kill('SIGTERM');
  await new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    setTimeout(resolve, 2000);
  });
  await rm(dataDir, { recursive: true, force: true });
});

test('P0: 用旧的默认密钥伪造 admin 令牌必须被拒绝', async () => {
  const b64 = (buf) => Buffer.from(buf).toString('base64url');
  const payload = { uid: 1, role: 'admin', v: 0, exp: Date.now() + 86400000 };
  const data = b64(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', 'codecamp-dev-secret-change-me').update(data).digest('base64url');
  const { res } = await api('/api/admin/stats', { token: `${data}.${sig}` });
  assert.equal(res.status, 401);

  const ok = await api('/api/admin/stats', { token: tokens.admin });
  assert.equal(ok.res.status, 200);
});

test('P1: 请求体超限返回 413（而不是把连接重置）', async () => {
  const big = 'a'.repeat(31 * 1024 * 1024);
  const res = await fetch(BASE + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'x', password: big }),
  });
  assert.equal(res.status, 413);
  const body = await res.json();
  assert.match(body.error, /过大/);
});

test('P1: 退出登录 / 改密码都会让旧令牌立即失效', async () => {
  const t = await login('xiaohong');
  assert.equal((await api('/api/auth/me', { token: t })).res.status, 200);
  assert.equal((await api('/api/auth/logout', { method: 'POST', token: t })).res.status, 200);
  assert.equal((await api('/api/auth/me', { token: t })).res.status, 401);

  // 管理员建一个新号，验证改密后新旧令牌的行为
  const created = await api('/api/admin/users', {
    method: 'POST',
    token: tokens.admin,
    body: { username: 'pwduser', password: '123456', nickname: '改密测试' },
  });
  assert.equal(created.res.status, 200);
  const oldToken = await login('pwduser');
  const changed = await api('/api/auth/me', {
    method: 'PATCH',
    token: oldToken,
    body: { oldPassword: '123456', password: 'newpass123' },
  });
  assert.equal(changed.res.status, 200);
  assert.ok(changed.payload.token, '改密后应返回当前会话的新令牌');
  assert.equal((await api('/api/auth/me', { token: oldToken })).res.status, 401);
  assert.equal((await api('/api/auth/me', { token: changed.payload.token })).res.status, 200);
  assert.equal((await api('/api/auth/me', { token: await login('pwduser', 'newpass123') })).res.status, 200);
});

test('P1: 删除用户会级联清理作品/评论/点赞，不留孤儿数据', async () => {
  const created = await api('/api/admin/users', {
    method: 'POST',
    token: tokens.admin,
    body: { username: 'cascadeuser', password: '123456', nickname: '待删' },
  });
  const uid = created.payload.id;
  const tok = await login('cascadeuser');
  const project = await api('/api/projects', { method: 'POST', token: tok, body: { type: 'python', title: '孤儿作品' } });
  const pid = project.payload.id;
  await api(`/api/projects/${pid}/comments`, { method: 'POST', token: tok, body: { content: '自评' } });
  await api(`/api/projects/${pid}/like`, { method: 'POST', token: tok });

  assert.equal((await api(`/api/admin/users/${uid}`, { method: 'DELETE', token: tokens.admin })).res.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM projects WHERE user_id = ?').get(uid).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM comments WHERE user_id = ?').get(uid).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM likes WHERE user_id = ?').get(uid).c, 0);
  assert.equal((await api(`/api/projects/${pid}`)).res.status, 404);
});

test('P1: 教师只能看到本班学生，不能跨班布置作业', async () => {
  const list = await api('/api/admin/users', { token: tokens.teacher });
  assert.equal(list.res.status, 200);
  const names = list.payload.map((u) => u.username);
  assert.ok(names.includes('student'));
  assert.ok(!names.includes('admin'));
  assert.ok(!names.includes('teacher2'));

  const other = await api('/api/admin/users', { token: tokens.teacher2 });
  assert.deepEqual(other.payload, []);

  const cross = await api('/api/assignments', { method: 'POST', token: tokens.teacher2, body: { classId: 1, title: '越权作业' } });
  assert.equal(cross.res.status, 403);
  const ghost = await api('/api/assignments', { method: 'POST', token: tokens.teacher, body: { classId: 9999, title: '不存在班级' } });
  assert.equal(ghost.res.status, 404);
  const own = await api('/api/assignments', { method: 'POST', token: tokens.teacher, body: { classId: 1, title: '正常作业' } });
  assert.equal(own.res.status, 200);
});

test('P2: 并发点「去完成」不会 500（复用同一份草稿）', async () => {
  const results = await Promise.all(
    Array.from({ length: 4 }, () => api('/api/assignments/1/start', { method: 'POST', token: tokens.student }))
  );
  const codes = results.map((r) => r.res.status);
  assert.deepEqual(codes, [200, 200, 200, 200]);
  const ids = new Set(results.map((r) => r.payload.projectId));
  assert.equal(ids.size, 1, '并发请求应复用同一份草稿');
});

test('P2: 重新提交会清空旧评分，不会出现「新作品 + 旧分数」', async () => {
  const mine = await api('/api/projects?mine=1', { token: tokens.student });
  const projects = mine.payload.items;
  const p1 = projects.find((p) => p.published);
  await api('/api/projects/' + p1.id, { method: 'PATCH', token: tokens.student, body: { published: 1 } });
  assert.equal((await api('/api/assignments/1/submit', { method: 'POST', token: tokens.student, body: { projectId: p1.id } })).res.status, 200);

  const detail = await api('/api/assignments/1', { token: tokens.teacher });
  const sub = detail.payload.submissions.find((s) => s.student_id === 3);
  assert.ok(sub);
  const graded = await api('/api/submissions/' + sub.id, { method: 'PATCH', token: tokens.teacher, body: { score: 96, feedback: '很棒' } });
  assert.equal(graded.payload.score, 96);

  await api('/api/assignments/1/submit', { method: 'POST', token: tokens.student, body: { projectId: p1.id } });
  const after = await api('/api/assignments/1', { token: tokens.student });
  assert.equal(after.payload.mySubmission.score, null);
  assert.equal(after.payload.mySubmission.status, 'submitted');
});

test('P2: 删除班级会连带清理作业与提交记录', async () => {
  const cls = await api('/api/classes', { method: 'POST', token: tokens.admin, body: { name: '临时班' } });
  const cid = cls.payload.id;
  const a = await api('/api/assignments', { method: 'POST', token: tokens.admin, body: { classId: cid, title: '临时作业' } });
  const aid = a.payload.id;
  db.prepare("INSERT INTO submissions (assignment_id,student_id,project_id,score,feedback,status,created_at,updated_at) VALUES (?,?,?,NULL,'','submitted','x','x')").run(aid, 3, 1);

  assert.equal((await api('/api/classes/' + cid, { method: 'DELETE', token: tokens.admin })).res.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM assignments WHERE id = ?').get(aid).c, 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM submissions WHERE assignment_id = ?').get(aid).c, 0);
});

test('P2: 分享链接可停用，token 长度足够，浏览量同 IP 去重', async () => {
  const mine = await api('/api/projects?mine=1', { token: tokens.student });
  const p = mine.payload.items.find((x) => x.published);
  const share = await api(`/api/projects/${p.id}/share`, { method: 'POST', token: tokens.student, body: { title: '分享标题' } });
  assert.equal(share.res.status, 200);
  assert.equal(share.payload.share.token.length, 16);

  const first = await api('/api/share/' + share.payload.share.token);
  assert.equal(first.res.status, 200);
  assert.equal(first.payload.share.title, '分享标题');

  const v1 = (await api('/api/projects/' + p.id)).payload.views;
  const v2 = (await api('/api/projects/' + p.id)).payload.views;
  assert.equal(v1, v2, '同一访问者短时间重复刷新不应重复计数');

  const off = await api('/api/shares/' + share.payload.share.id, { method: 'PATCH', token: tokens.student, body: { active: 0 } });
  assert.equal(off.payload.share.active, false);
  assert.equal((await api('/api/share/' + share.payload.share.token)).res.status, 404);
});

test('P1: 学生默认不能 pip install；python 子进程拿不到服务端密钥', async (t) => {
  const pip = await api('/api/python/packages', { method: 'POST', token: tokens.student, body: { packages: ['requests'] } });
  assert.equal(pip.res.status, 403);

  const probe = await api('/api/python/run', { method: 'POST', token: tokens.student, body: { code: 'import os\nprint(os.environ.get("APP_SECRET"))' } });
  if (probe.res.status !== 200 || probe.payload.stdout === undefined) {
    t.skip('本机未安装 Python，跳过执行相关断言');
    return;
  }
  assert.equal(probe.payload.stdout.trim(), 'None', 'APP_SECRET 不应透传给用户代码');

  const blocked = await api('/api/python/run', { method: 'POST', token: tokens.student, body: { code: 'import shutil\nshutil.rmtree("/tmp/x")' } });
  assert.equal(blocked.res.status, 400);
  assert.match(blocked.payload.error, /禁止/);
});

test('P1: 登录接口有频率限制', async () => {
  const codes = [];
  for (let i = 0; i < 14; i++) {
    const { res } = await api('/api/auth/login', { method: 'POST', body: { username: 'brute_force_target', password: 'nope' } });
    codes.push(res.status);
  }
  assert.ok(codes.slice(0, 5).every((c) => c === 401), `前几次应是密码错误：${codes}`);
  assert.ok(codes.includes(429), `连续失败后应出现 429：${codes}`);
});

test('P2: 静态响应带安全头，且宿主页不允许被外站 iframe', async () => {
  const page = await fetch(BASE + '/');
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'self'/);
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

  const host = await fetch(BASE + '/vendor/scratch-gui/host.html');
  assert.equal(host.headers.get('x-frame-options'), 'SAMEORIGIN');
});
