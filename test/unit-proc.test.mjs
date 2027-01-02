// @ts-check
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import {
  DEFAULT_TIMEOUT_MS,
  createFramePairReader,
  createFrameReader,
  resolveTimeoutMs,
  tryRun,
  tryRunAsync,
} from '../src/lib/proc.mjs';

const runNode = (script, opts) => tryRunAsync([process.execPath, '-e', script], opts);

export async function run() {
  const { signal } = new AbortController();
  const bytes = await runNode('process.stdout.write(Buffer.from([255,0,128]))', { signal });
  assert.equal(bytes.status, 0);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.deepEqual(bytes.stdoutBuf, Buffer.from([255, 0, 128]));
  assert.equal(bytes.stdout, bytes.stdoutBuf.toString('utf8'));

  // FFmpeg can split a frame across many writes or deliver several at once.
  const frames = [];
  const read = createFrameReader(3, frame => frames.push(frame));
  for (const part of [[0], [1], [2, 3, 4, 5, 6, 7, 8, 9], [10, 11, 12]]) read(Buffer.from(part));
  assert.deepEqual(frames.map(f => [...f]), [[0, 1, 2], [3, 4, 5], [6, 7, 8], [9, 10, 11]]);
  assert.equal(read.pendingBytes(), 1);
  read(Buffer.alloc(0));
  read(Buffer.from([13, 14]));
  assert.equal(read.pendingBytes(), 0);
  assert.deepEqual([...frames[4]], [12, 13, 14]);
  const consumed = [];
  const rejecting = createFrameReader(3, frame => {
    consumed.push([...frame]);
    if (consumed.length === 1) throw new Error('bad frame');
  });
  rejecting(Buffer.of(1));
  assert.throws(() => rejecting(Buffer.of(2, 3)), /bad frame/);
  assert.equal(rejecting.pendingBytes(), 0);
  rejecting(Buffer.of(4, 5, 6));
  assert.deepEqual(consumed, [[1, 2, 3], [4, 5, 6]]);

  const pairs = [];
  const reader = createFramePairReader(3, (prev, cur, i) => pairs.push([i, prev[2], cur[0]]));
  reader.write(Buffer.from([0, 1, 2, 3]));
  reader.write(Buffer.from([4, 5, 6, 7, 8, 9]));
  assert.equal(reader.frames, 3);
  assert.deepEqual(pairs, [[1, 2, 3], [2, 5, 6]]);
  assert.equal(reader.write.pendingBytes(), 1);
  reader.write(Buffer.from([10, 11]));
  assert.equal(reader.write.pendingBytes(), 0);
  assert.deepEqual(pairs[2], [3, 8, 9]);

  // A rejected pair still consumed the current frame from the stream.
  const attempted = [];
  const recovering = createFramePairReader(2, (prev, cur, index) => {
    attempted.push([index, ...prev, ...cur]);
    if (index === 1) throw new Error('bad pair');
  });
  recovering.write(Buffer.of(1, 2, 3));
  assert.throws(() => recovering.write(Buffer.of(4)), /bad pair/);
  assert.equal(recovering.frames, 2);
  recovering.write(Buffer.of(5, 6));
  assert.deepEqual(attempted, [[1, 1, 2, 3, 4], [2, 3, 4, 5, 6]]);

  // The child can exit while a consumer is still working on the last chunks.
  const expected = Buffer.alloc(1024 * 1024 + 19, 'stream!');
  let received = 0;
  let processing = false;
  const streaming = await runNode('process.stdout.write(Buffer.alloc(1024 * 1024 + 19, "stream!"))', {
    maxBuffer: 1024,
    onStdout: async chunk => {
      assert.equal(processing, false, 'only one chunk should be in flight');
      processing = true;
      await new Promise(resolve => setTimeout(resolve, 2));
      assert.ok(chunk.equals(expected.subarray(received, received + chunk.length)), 'out-of-order bytes');
      received += chunk.length;
      processing = false;
    },
  });
  assert.equal(streaming.status, 0, streaming.spawnError);
  assert.equal(received, expected.length);
  assert.equal(streaming.stdoutBuf.length, 0);
  const rejected = await runNode('process.stdout.write("last")', {
    onStdout: async () => {
      await new Promise(resolve => setTimeout(resolve, 30));
      throw new Error('last chunk rejected');
    },
  });
  assert.equal(rejected.status, null);
  assert.equal(rejected.spawnError, 'last chunk rejected');

  const skipped = await runNode('process.stdout.write("unexpected")', { signal: AbortSignal.abort() });
  assert.equal(skipped.status, null);
  assert.equal(skipped.spawnError, 'ABORT_ERR');
  assert.equal(skipped.stdoutBuf.length, 0);

  for (const reason of ['ABORT_ERR', 'frame rejected', 'async rejection']) {
    const controller = new AbortController();
    let pid;
    let calls = 0;
    const failed = await runNode('process.stdout.write(String(process.pid)); setTimeout(() => {}, 5000)', {
      timeout: 3000, signal: controller.signal,
      onStdout: chunk => {
        calls++;
        pid = Number(chunk);
        if (reason === 'frame rejected') throw new Error(reason);
        if (reason === 'async rejection') return Promise.reject(new Error(reason));
        controller.abort();
        return new Promise(() => {}); // Cancellation cannot wait for the consumer.
      },
    });
    assert.equal(failed.status, null);
    assert.equal(failed.spawnError, reason);
    assert.equal(calls, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'direct child should have exited');
  }

  for (const stream of ['stdout', 'stderr']) {
    const result = await runNode(
      'process.' + stream + '.write(Buffer.alloc(8192)); setTimeout(() => {}, 5000)',
      { maxBuffer: 1024, timeout: 3000 },
    );
    assert.equal(result.status, null);
    assert.match(result.spawnError, /maxBuffer exceeded/);
    assert.ok(result.stdoutBuf.length <= 1024);
    assert.ok(Buffer.byteLength(result.stderr) <= 1024);
  }

  const start = performance.now();
  const timed = await runNode(
    "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'inherit' }); process.stdout.write('ready'); setTimeout(() => {}, 5000)",
    { timeout: 350, signal, onStdout: () => new Promise(() => {}) },
  );
  assert.equal(timed.status, null);
  assert.equal(timed.spawnError, 'ETIMEDOUT');
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.ok(performance.now() - start < 4000, 'timeout must also release inherited pipes');

  const closed = await runNode('process.exit(0)', { input: Buffer.alloc(8 * 1024 * 1024), timeout: 3000 });
  assert.equal(closed.status, 0);
  const missing = await tryRunAsync(['video-qa-nonexistent-process-41871'], { signal, timeout: 3000 });
  assert.match(missing.spawnError, /ENOENT/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);

  // Sync tryRun must enforce the same control-character guard as spawnCommand.
  assert.throws(() => tryRun([process.execPath, '-e', 'process.exit(0)\n']), /Invalid control character/);
  assert.throws(() => tryRun([process.execPath, '-e', 'process.exit(0)\r']), /Invalid control character/);
  assert.throws(() => tryRun([process.execPath, '-e', 'process.exit(0)\0']), /Invalid control character/);
  assert.throws(() => tryRun(['node\nbad', '-v']), /Invalid control character/);

  // Configurable default timeout via VIDEO_QA_TIMEOUT_MS, with 0 / Infinity opt-out.
  assert.ok(Number.isSafeInteger(DEFAULT_TIMEOUT_MS) && DEFAULT_TIMEOUT_MS > 0);
  const prevTimeoutEnv = process.env.VIDEO_QA_TIMEOUT_MS;
  try {
    delete process.env.VIDEO_QA_TIMEOUT_MS;
    assert.equal(resolveTimeoutMs(), 600_000);
    assert.equal(resolveTimeoutMs(0), null);
    assert.equal(resolveTimeoutMs(Infinity), null);

    for (const bad of ['0', '-50', 'abc', '12.5', '99999999999']) {
      process.env.VIDEO_QA_TIMEOUT_MS = bad;
      assert.equal(resolveTimeoutMs(), 600_000, `Invalid env ${bad} should fall back to default`);
    }

    process.env.VIDEO_QA_TIMEOUT_MS = '300';
    assert.equal(resolveTimeoutMs(), 300);
    const syncTimed = tryRun([process.execPath, '-e', 'setTimeout(() => {}, 5000)']);
    assert.equal(syncTimed.status, null);
    assert.match(syncTimed.spawnError ?? '', /ETIMEDOUT/);

    const asyncTimed = await runNode('setTimeout(() => {}, 5000)');
    assert.equal(asyncTimed.status, null);
    assert.equal(asyncTimed.spawnError, 'ETIMEDOUT');

    process.env.VIDEO_QA_TIMEOUT_MS = '50';
    for (const disable of [0, Infinity]) {
      const syncDisabled = tryRun([process.execPath, '-e', 'setTimeout(() => process.stdout.write("ok"), 150)'], { timeout: disable });
      assert.equal(syncDisabled.status, 0, syncDisabled.spawnError);
      assert.equal(syncDisabled.stdout, 'ok');

      const asyncDisabled = await runNode('setTimeout(() => process.stdout.write("ok"), 150)', { timeout: disable });
      assert.equal(asyncDisabled.status, 0, asyncDisabled.spawnError);
      assert.equal(asyncDisabled.stdout, 'ok');
    }
  } finally {
    if (prevTimeoutEnv === undefined) delete process.env.VIDEO_QA_TIMEOUT_MS;
    else process.env.VIDEO_QA_TIMEOUT_MS = prevTimeoutEnv;
  }
}
