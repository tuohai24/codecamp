import test from 'node:test';
import assert from 'node:assert/strict';
import { SaveQueue } from '../public/js/save-queue.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

test('并发保存只发起一次写入，并共同等待完成', async () => {
  const gate = deferred();
  let writes = 0;
  const q = new SaveQueue(async () => { writes++; await gate.promise; });
  q.touch();
  const a = q.save(() => 'a');
  const b = q.save(() => 'a');
  await Promise.resolve();
  assert.equal(writes, 1);
  gate.resolve();
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  assert.equal(q.dirty, false);
});

test('保存期间的新编辑会触发尾随保存，旧响应不会清掉 dirty', async () => {
  const gates = [deferred(), deferred()];
  const snapshots = [];
  let writes = 0;
  const q = new SaveQueue(async (snapshot) => {
    const index = writes++;
    snapshots.push(snapshot());
    await gates[index].promise;
  });
  q.touch();
  const version = { value: 'v1' };
  const first = q.save(() => version.value);
  await Promise.resolve();
  version.value = 'v2';
  q.touch();
  gates[0].resolve();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(q.dirty, true);
  assert.equal(writes, 2);
  gates[1].resolve();
  assert.equal(await first, true);
  assert.deepEqual(snapshots, ['v1', 'v2']);
  assert.equal(q.dirty, false);
  assert.equal(writes, 2);
});

test('写入失败保留 dirty，下一次保存可以重试', async () => {
  let fail = true;
  const q = new SaveQueue(async () => {
    if (fail) throw new Error('network');
    return 'ok';
  });
  q.touch();
  await assert.rejects(() => q.save(() => 'v1'), /network/);
  assert.equal(q.dirty, true);
  fail = false;
  assert.equal(await q.save(() => 'v1'), true);
  assert.equal(q.dirty, false);
});

test('没有改动时 save 立即返回且不写盘', async () => {
  let writes = 0;
  const q = new SaveQueue(async () => { writes++; });
  assert.equal(await q.save(() => 'x'), true);
  assert.equal(writes, 0);
  assert.equal(q.dirty, false);
});
