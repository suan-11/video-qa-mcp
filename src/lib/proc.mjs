// @ts-check
import { spawn, spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdir, rename, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

const FALLBACK_TIMEOUT_MS = 600_000;

/**
 * Parse a positive 32-bit integer timeout from an environment variable string.
 * @param {string | undefined} raw
 * @returns {number | null}
 */
function parsePositiveTimeoutEnv(raw) {
  if (raw == null || !/^\s*\d+\s*$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 0x7fffffff ? parsed : null;
}

/** Default subprocess timeout in ms (VIDEO_QA_TIMEOUT_MS if valid positive int, else 600_000 = 10 min). */
export const DEFAULT_TIMEOUT_MS = parsePositiveTimeoutEnv(process.env.VIDEO_QA_TIMEOUT_MS) ?? FALLBACK_TIMEOUT_MS;

/**
 * Resolve effective subprocess timeout in ms.
 * Pass 0 or Infinity to explicitly disable timeouts; otherwise defaults to VIDEO_QA_TIMEOUT_MS or 600_000.
 * @param {number} [timeout]
 * @returns {number | null}
 */
export function resolveTimeoutMs(timeout) {
  if (timeout === 0 || timeout === Infinity) return null;
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) return timeout;
  return parsePositiveTimeoutEnv(process.env.VIDEO_QA_TIMEOUT_MS) ?? FALLBACK_TIMEOUT_MS;
}

function isFileSync(filePath) {
  try { return statSync(filePath).isFile(); }
  catch { return false; }
}

/**
 * Split a command-line string into argv tokens while preserving quoted paths.
 * @param {string} s
 * @returns {string[]}
 */
export function parseCmdline(s) {
  return String(s).match(/"[^"]+"|'[^']+'|\S+/g)?.map((x) => x.replace(/^["']|["']$/g, '')) ?? [];
}

/** @returns {string[]} */
export function ffmpegArgv() {
  return parseCmdline(process.env.VIDEO_QA_FFMPEG || process.env.ANIM_FFMPEG || 'ffmpeg');
}

/** @returns {string[]} */
export function ffprobeArgv() {
  return parseCmdline(process.env.VIDEO_QA_FFPROBE || process.env.ANIM_FFPROBE || 'ffprobe');
}

/**
 * Resolve a CLI executable path on Windows using PATHEXT/PATH without shell expansion.
 * @param {string} cmd
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveCommand(cmd, env = process.env) {
  if (typeof cmd !== 'string' || !cmd.length) throw Error('Command must be a non-empty string');
  if (/[\r\n\0]/.test(cmd)) throw Error('Invalid control character in command');
  if (process.platform !== 'win32') return cmd;

  const pathext = env.PATHEXT || process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD';
  const exts = pathext.split(';').map((e) => e.trim().toLowerCase()).filter(Boolean);
  const hasSep = /[\\/:]/.test(cmd);
  const hasExt = Boolean(path.extname(cmd));

  if (hasSep) {
    if (isFileSync(cmd)) return cmd;
    if (!hasExt) {
      for (const ext of exts) {
        if (isFileSync(cmd + ext)) return cmd + ext;
      }
    }
    return cmd;
  }

  const rawPath = env.PATH || env.Path || process.env.PATH || process.env.Path || '';
  for (const rawDir of rawPath.split(';')) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) continue;
    if (hasExt) {
      const candidate = path.join(dir, cmd);
      if (isFileSync(candidate)) return candidate;
    } else {
      for (const ext of exts) {
        const candidate = path.join(dir, cmd + ext);
        if (isFileSync(candidate)) return candidate;
      }
      const exact = path.join(dir, cmd);
      if (isFileSync(exact)) return exact;
    }
  }
  return cmd;
}

/**
 * Spawn an executable safely across platforms, handling Windows .cmd/.bat shims without shell: true.
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {import('node:child_process').SpawnOptions} [options]
 */
export function spawnCommand(cmd, args = [], options = {}) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string' || /[\r\n\0]/.test(a))) {
    throw Error('Invalid control character in command argument');
  }
  const resolved = resolveCommand(cmd, options.env);
  if (process.platform !== 'win32') return spawn(resolved, args, options);

  if (/\.(cmd|bat)$/i.test(resolved)) {
    const tokens = [resolved, ...args];
    for (const token of tokens) {
      if (token.includes('"')) throw Error('Unsupported double-quote in Windows .cmd/.bat argument');
    }
    const line = '"' + tokens.map((token) => `"${token}"`).join(' ') + '"';
    const comspec = options.env?.ComSpec || process.env.ComSpec || 'cmd.exe';
    return spawn(comspec, ['/d', '/s', '/c', line], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(resolved, args, { ...options, shell: false });
}

/**
 * Terminate a child process tree across platforms.
 * @param {import('node:child_process').ChildProcess} child
 */
export function terminate(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], {
      windowsHide: true, stdio: 'ignore',
    });
    killer.on('error', () => { try { child.kill(); } catch {} });
    killer.on('exit', (code) => { if (code !== 0) { try { child.kill(); } catch {} } });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch { try { child.kill('SIGKILL'); } catch {} }
  }
}

/**
 * Run a synchronous command without throwing on ENOENT.
 * @param {string[]} argv
 * @param {{ cwd?: string, input?: Buffer|string, maxBuffer?: number, timeout?: number }} [opts]
 */
export function tryRun(argv, opts = {}) {
  const rawCmd = argv[0];
  const args = argv.slice(1);
  if (args.some((a) => typeof a !== 'string' || /[\r\n\0]/.test(a))) {
    throw Error('Invalid control character in command argument');
  }
  let cmd = resolveCommand(rawCmd);
  let spawnArgs = args;
  let verbatim = false;

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
    const tokens = [cmd, ...args];
    for (const token of tokens) {
      if (token.includes('"')) throw Error('Unsupported double-quote in Windows .cmd/.bat argument');
    }
    const line = '"' + tokens.map((token) => `"${token}"`).join(' ') + '"';
    cmd = process.env.ComSpec || 'cmd.exe';
    spawnArgs = ['/d', '/s', '/c', line];
    verbatim = true;
  }

  const timeoutMs = resolveTimeoutMs(opts.timeout);
  const r = spawnSync(cmd, spawnArgs, {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'buffer',
    windowsHide: true,
    shell: false,
    ...(verbatim ? { windowsVerbatimArguments: true } : {}),
    maxBuffer: opts.maxBuffer ?? (1 << 28),
    ...(timeoutMs != null ? { timeout: timeoutMs, killSignal: 'SIGKILL' } : {}),
  });
  const stdoutBuf = r.stdout ?? Buffer.alloc(0);
  return {
    status: r.status,
    get stdout() { return stdoutBuf.toString('utf8'); },
    stderr: (r.stderr ?? Buffer.alloc(0)).toString('utf8'),
    stdoutBuf,
    ...(r.error ? { spawnError: r.error.message } : {}),
  };
}

/**
 * Split raw video bytes into complete frames without buffering the entire stream.
 * The consumer can retain earlier frames. Only split frames need a copy.
 * Check pendingBytes() only at EOF. A short write can be continued by any later chunk.
 * @param {number} size
 * @param {(frame: Uint8Array) => void} consume
 */
export function createFrameReader(size, consume) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError('Invalid raw frame size');
  let partial;
  let filled = 0;
  function write(/** @type {Uint8Array} */ chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      if (!filled && chunk.length - offset >= size) {
        consume(chunk.subarray(offset, offset + size));
        offset += size;
        continue;
      }
      if (!filled) partial = Buffer.allocUnsafe(size);
      const count = Math.min(size - filled, chunk.length - offset);
      partial.set(chunk.subarray(offset, offset + count), filled);
      offset += count;
      filled += count;
      if (filled === size) {
        const frame = partial;
        partial = undefined;
        filled = 0;
        consume(frame);
      }
    }
  }
  write.pendingBytes = () => filled;
  return write;
}

/**
 * Deliver adjacent decoded frames and the zero-based index of the current frame.
 * @param {number} size
 * @param {(prev: Uint8Array, cur: Uint8Array, index: number) => void} consume
 */
export function createFramePairReader(size, consume) {
  let previous;
  let frames = 0;
  const write = createFrameReader(size, frame => {
    const prev = previous;
    const index = frames++;
    previous = frame;
    if (prev) consume(prev, frame, index);
  });
  return { write, get frames() { return frames; } };
}

/**
 * Run an asynchronous command without throwing on ENOENT. When onStdout is
 * provided, consume chunks in order and apply backpressure while awaiting it.
 * Only retained output is capped.
 * @param {string[]} argv
 * @param {{ cwd?: string, input?: Buffer|string, maxBuffer?: number, timeout?: number, signal?: AbortSignal, onStdout?: (chunk: Buffer) => void | Promise<void> }} [opts]
 * @returns {Promise<{ status: number|null, stdout: string, stderr: string, stdoutBuf: Buffer, spawnError?: string }>}
 */
export function tryRunAsync(argv, opts = {}) {
  return new Promise((resolve) => {
    const maxBuffer = opts.maxBuffer ?? (1 << 28);
    const signal = opts.signal;
    let child;
    try {
      if (signal?.aborted) throw new Error('ABORT_ERR');
      child = spawnCommand(argv[0], argv.slice(1), {
        cwd: opts.cwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        status: null,
        stdout: '',
        stderr: '',
        stdoutBuf: Buffer.alloc(0),
        spawnError: err.message,
      });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;
    let abortReason = null;
    let awaitingStdout = Boolean(opts.onStdout);
    /** @type {number|null|undefined} */
    let closeCode;

    const finish = () => {
      if (settled || closeCode === undefined || (awaitingStdout && !abortReason)) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const stdoutBuf = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks).toString('utf8');
      resolve({
        status: abortReason ? null : closeCode,
        get stdout() { return stdoutBuf.toString('utf8'); },
        stderr,
        stdoutBuf,
        ...(abortReason ? { spawnError: abortReason } : {}),
      });
    };

    const closePipes = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const abort = (reason) => {
      if (abortReason || settled) return;
      abortReason = reason;
      if (closeCode !== undefined) return finish();
      // Allow tree termination to run before closing pipes. Inherited handles
      // must not keep 'close' pending once the direct child has exited.
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) closePipes();
      else child.once('exit', closePipes);
      terminate(child);
    };
    const onAbort = () => abort('ABORT_ERR');
    signal?.addEventListener('abort', onAbort, { once: true });
    const timeoutMs = resolveTimeoutMs(opts.timeout);
    const timer = timeoutMs != null ? setTimeout(() => abort('ETIMEDOUT'), timeoutMs) : null;

    child.stdout.on('error', err => abort(err.message));
    child.stderr.on('error', err => abort(err.message));
    if (opts.onStdout) {
      // An iterator keeps even the last buffered writes ordered across child exit.
      const consume = async () => {
        for await (const chunk of child.stdout) {
          if (abortReason) continue;
          await opts.onStdout(chunk);
        }
      };
      consume().then(() => {
        awaitingStdout = false;
        finish();
      }, err => abort(err?.message || 'Failed to process stdout'));
    } else {
      child.stdout.on('data', (chunk) => {
        if (abortReason || settled) return;
        outLen += chunk.length;
        if (outLen > maxBuffer) abort('maxBuffer exceeded (stdout)');
        else outChunks.push(chunk);
      });
    }

    child.stderr.on('data', (chunk) => {
      if (abortReason || settled) return;
      errLen += chunk.length;
      if (errLen > maxBuffer) abort('maxBuffer exceeded (stderr)');
      else errChunks.push(chunk);
    });

    child.on('error', (err) => abort(err.message));
    child.on('close', (code) => {
      closeCode = code;
      finish();
    });

    child.stdin.on('error', (err) => {
      const { code } = /** @type {NodeJS.ErrnoException} */ (err);
      if (!['EPIPE', 'ECONNRESET', 'EOF'].includes(code)) abort(err.message);
    });
    try { child.stdin.end(opts.input); }
    catch (err) { abort(err.message); }
  });
}

/**
 * Run a synchronous command, throwing a descriptive error if spawning fails.
 * @param {string[]} argv
 * @param {{ cwd?: string, input?: Buffer|string, maxBuffer?: number, timeout?: number }} [opts]
 */
export function runSync(argv, opts = {}) {
  const r = tryRun(argv, opts);
  if (r.spawnError) {
    throw new Error(`Failed to run ${argv[0]}: ${r.spawnError}`);
  }
  return r;
}

/**
 * Run an asynchronous command, throwing a descriptive error if spawning fails.
 * @param {string[]} argv
 * @param {Parameters<typeof tryRunAsync>[1]} [opts]
 */
export async function runAsync(argv, opts = {}) {
  const r = await tryRunAsync(argv, opts);
  if (r.spawnError) {
    throw new Error(`Failed to run ${argv[0]}: ${r.spawnError}`);
  }
  return r;
}

/**
 * Compare file identities so alternate spellings and links cannot redirect
 * a JSON export onto one of the source files.
 * @param {string} output
 * @param {string[]} inputs
 */
export function assertDistinctOutput(output, inputs) {
  const dest = statSync(output, { bigint: true, throwIfNoEntry: false });
  if (!dest) return;
  for (const input of inputs) {
    const src = statSync(input, { bigint: true });
    if (dest.dev === src.dev && dest.ino === src.ino) {
      throw new Error(`Output must differ from input file: ${input}`);
    }
  }
}

/**
 * Atomically write JSON via temp file + rename.
 * @param {string} filePath
 * @param {unknown} data
 */
export async function atomicWriteJson(filePath, data) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  try {
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}
