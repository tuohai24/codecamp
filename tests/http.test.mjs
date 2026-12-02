import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 3217;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
let dataDir;
let adminToken;
let studentToken;
let teacherToken;
let teacher2Token;
let projectId;

async function waitForServer() {
  for (let i = 0; i < 80; i++) {
    try {
      const res = await fetch(BASE + '/api/site');
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('测试服务器启动超时');
}

async function api(pathname, { method = 'GET', token, body, raw } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !raw) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + pathname, {
    method,
    headers,
    body: body ? (raw ? body : JSON.stringify(body)) : undefined,
  });
  const type = res.headers.get('content-type') || '';
  const payload = type.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { res, payload };
}

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'codecamp-test-'));
  child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CODECAMP_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('exit', (code) => {
    if (code && code !== 0) console.error('server stderr:', stderr);
  });
  await waitForServer();
  const a = await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: '123456' } });
  const s = await api('/api/auth/login', { method: 'POST', body: { username: 'student', password: '123456' } });
  const t = await api('/api/auth/login', { method: 'POST', body: { username: 'teacher', password: '123456' } });
  const t2 = await api('/api/auth/login', { method: 'POST', body: { username: 'teacher2', password: '123456' } });
  assert.equal(a.res.status, 200);
  assert.equal(s.res.status, 200);
  assert.equal(t.res.status, 200);
  assert.equal(t2.res.status, 200);
  adminToken = a.payload.token;
  studentToken = s.payload.token;
  teacherToken = t.payload.token;
  teacher2Token = t2.payload.token;
});

after(async () => {
  child?.kill('SIGTERM');
  await new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', resolve);
    setTimeout(resolve, 2000);
  });
  await rm(dataDir, { recursive: true, force: true });
});

test('静态资源支持 gzip、q=0、ETag 304 与 HEAD', async () => {
  const gz = await fetch(BASE + '/css/app.css', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(gz.status, 200);
  assert.equal(gz.headers.get('content-encoding'), 'gzip');
  assert.match(gz.headers.get('vary') || '', /Accept-Encoding/i);
  const text = await gz.text();
  assert.match(text, /--font-round/);

  const plain = await fetch(BASE + '/css/app.css', { headers: { 'Accept-Encoding': 'gzip;q=0, *' } });
  assert.equal(plain.headers.get('content-encoding'), null);

  const wildcard = await fetch(BASE + '/css/app.css', { headers: { 'Accept-Encoding': 'br, *;q=0.5' } });
  assert.equal(wildcard.headers.get('content-encoding'), 'gzip');

  const etag = gz.headers.get('etag');
  assert.ok(etag);
  const cached = await fetch(BASE + '/css/app.css', { headers: { 'If-None-Match': etag } });
  assert.equal(cached.status, 304);
  assert.equal((await cached.arrayBuffer()).byteLength, 0);

  const head = await fetch(BASE + '/css/app.css', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.ok(Number(head.headers.get('content-length')) > 0);
});

test('静态文件不能穿越 public 目录', async () => {
  const res = await fetch(BASE + '/css/..%2f..%2fpackage.json');
  assert.ok([400, 403, 404].includes(res.status), `unexpected ${res.status}`);
  const body = await res.text();
  assert.doesNotMatch(body, /"scripts"/);
});

test('分页参数限制为安全整数且有上限', async () => {
  const { res, payload } = await api('/api/projects?limit=-1&offset=-5');
  assert.equal(res.status, 200);
  assert.ok(Array.isArray(payload.items));
  assert.ok(payload.items.length <= 60);
});

test('SB3 上传、读取、拒绝非法包与越权', async () => {
  const created = await api('/api/projects', {
    method: 'POST', token: adminToken, body: { type: 'scratch' },
  });
  assert.equal(created.res.status, 200);
  projectId = created.payload.id;
  assert.ok(projectId);

  const valid = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(256, 7)]);
  const put = await api(`/api/projects/${projectId}/sb3`, {
    method: 'PUT', token: adminToken, body: valid, raw: true,
  });
  assert.equal(put.res.status, 200);
  assert.equal(put.payload.size, valid.length);

  const get = await api(`/api/projects/${projectId}/sb3`, { token: adminToken });
  assert.equal(get.res.status, 200);
  assert.deepEqual(Buffer.from(get.payload), valid);

  const head = await fetch(BASE + `/api/projects/${projectId}/sb3`, {
    method: 'HEAD', headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);

  const bad = await api(`/api/projects/${projectId}/sb3`, {
    method: 'PUT', token: adminToken, body: Buffer.alloc(256, 1), raw: true,
  });
  assert.equal(bad.res.status, 400);
  const sb3Files = await readdir(path.join(dataDir, 'sb3'));
  assert.equal(sb3Files.some((name) => name.endsWith('.tmp')), false);

  const forbidden = await api(`/api/projects/${projectId}/sb3`, {
    method: 'PUT', token: studentToken, body: valid, raw: true,
  });
  assert.equal(forbidden.res.status, 403);

  const hidden = await api(`/api/projects/${projectId}/sb3`, { token: studentToken });
  assert.equal(hidden.res.status, 403);

  await api(`/api/projects/${projectId}`, { method: 'DELETE', token: adminToken });
  const gone = await api(`/api/projects/${projectId}/sb3`, { token: adminToken });
  assert.equal(gone.res.status, 404);
});

test('未登录访问私有作品接口被拒绝，发布列表保持契约', async () => {
  const feed = await api('/api/projects?limit=4&sort=new');
  assert.equal(feed.res.status, 200);
  assert.ok(Array.isArray(feed.payload.items));
  assert.equal(typeof feed.payload.total, 'number');

  const created = await api('/api/projects', { method: 'POST', token: adminToken, body: { type: 'python' } });
  const id = created.payload.id;
  const raw = await fetch(BASE + `/api/projects/${id}`);
  assert.equal(raw.status, 403);
  const hiddenComments = await fetch(BASE + `/api/projects/${id}/comments`);
  assert.equal(hiddenComments.status, 403);
  const foreignLike = await api(`/api/projects/${id}/like`, { method: 'POST', token: studentToken });
  assert.equal(foreignLike.res.status, 403);
  const foreignComment = await api(`/api/projects/${id}/comments`, { method: 'POST', token: studentToken, body: { content: '越权评论' } });
  assert.equal(foreignComment.res.status, 403);
  const ownerComments = await api(`/api/projects/${id}/comments`, { token: adminToken });
  assert.equal(ownerComments.res.status, 200);
  await api(`/api/projects/${id}`, { method: 'DELETE', token: adminToken });
});

test('教师只能访问自己班级的作业、学生名单与提交记录', async () => {
  // 作业 2 是 Python 作业：提交 Python 作品（类型不匹配会被 400 拒绝，这是有意的）
  const created = await api('/api/projects', { method: 'POST', token: studentToken, body: { type: 'python' } });
  const workId = created.payload.id;
  const submitted = await api('/api/assignments/2/submit', {
    method: 'POST', token: studentToken, body: { projectId: workId },
  });
  assert.equal(submitted.res.status, 200);

  const ownList = await api('/api/submissions', { token: teacherToken });
  assert.equal(ownList.res.status, 200);
  const mine = ownList.payload.find((row) => row.project_id === workId);
  assert.ok(mine, '班主任应能看到本班提交');

  const otherList = await api('/api/submissions', { token: teacher2Token });
  assert.equal(otherList.res.status, 200);
  assert.deepEqual(otherList.payload, []);

  const otherAssignment = await api('/api/assignments/2', { token: teacher2Token });
  assert.equal(otherAssignment.res.status, 403);
  const ownAssignment = await api('/api/assignments/2', { token: teacherToken });
  assert.equal(ownAssignment.res.status, 200);

  const otherStudents = await api('/api/classes/1/students', { token: teacher2Token });
  assert.equal(otherStudents.res.status, 403);
  const ownStudents = await api('/api/classes/1/students', { token: teacherToken });
  assert.equal(ownStudents.res.status, 200);

  const forbiddenGrade = await api(`/api/submissions/${mine.id}`, {
    method: 'PATCH', token: teacher2Token, body: { score: 100, feedback: '越权' },
  });
  assert.equal(forbiddenGrade.res.status, 403);

  const graded = await api(`/api/submissions/${mine.id}`, {
    method: 'PATCH', token: teacherToken, body: { score: 95, feedback: '做得很好' },
  });
  assert.equal(graded.res.status, 200);
  assert.equal(graded.payload.score, 95);
});
