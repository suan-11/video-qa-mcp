// @ts-check
import { createFrameReader, ffmpegArgv, runAsync, runSync } from './proc.mjs';

export const MOTION_FPS = 8;
export const DENSITY_FPS = 4;
export const FRAME_W = 480;
export const FRAME_H = 270;
export const STATIC_DIFF = 0.30;

/**
 * Compute changed grid cells between two grayscale frames.
 * @param {Uint8Array} prev
 * @param {Uint8Array} cur
 * @param {number} [w]
 * @param {number} [h]
 * @param {number} [cell]
 * @param {number} [thr]
 */
export function cellMask(prev, cur, w = FRAME_W, h = FRAME_H, cell = 8, thr = 12) {
  const cols = Math.floor(w / cell);
  const rows = Math.floor(h / cell);
  const mask = new Uint8Array(cols * rows);
  let changed = 0;
  for (let ry = 0; ry < rows; ry++) {
    for (let rx = 0; rx < cols; rx++) {
      let sum = 0;
      let count = 0;
      for (let y = ry * cell; y < (ry + 1) * cell; y++) {
        const base = y * w + rx * cell;
        for (let x = 0; x < cell; x++) {
          sum += Math.abs(cur[base + x] - prev[base + x]);
          count++;
        }
      }
      if (sum / Math.max(1, count) > thr) {
        mask[ry * cols + rx] = 1;
        changed++;
      }
    }
  }
  return { cols, rows, mask, share: changed / Math.max(1, cols * rows) };
}

/**
 * Count 8-connected components in a binary cell mask.
 * @param {Uint8Array} mask
 * @param {number} cols
 * @param {number} rows
 */
export function countConnectedBlocks(mask, cols, rows) {
  const seen = new Uint8Array(cols * rows);
  const q = new Int32Array(cols * rows);
  let blocks = 0;
  for (let i = 0; i < cols * rows; i++) {
    if (!mask[i] || seen[i]) continue;
    blocks++;
    let head = 0;
    let tail = 0;
    q[tail++] = i;
    seen[i] = 1;
    while (head < tail) {
      const idx = q[head++];
      const x = idx % cols;
      const y = (idx / cols) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const ni = ny * cols + nx;
          if (mask[ni] && !seen[ni]) {
            seen[ni] = 1;
            q[tail++] = ni;
          }
        }
      }
    }
  }
  return blocks;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Analyze an in-memory buffer of 8fps grayscale frames (480x270 by default) in one pass:
 *   - 8fps concurrency (1/3 changed area share + connected moving clusters)
 *   - 4fps even-frame sampling for event density (static span + sparse 2s windows) & C7 drift CV
 *
 * @param {Uint8Array} rawGray
 * @param {{ w?: number, h?: number, fps?: number, cell?: number, thr?: number,
 *           maxStaticSec?: number, maxSparseRatio?: number, maxAreaShare?: number,
 *           maxBlocks?: number, minMotionCv?: number }} [opts]
 */
export function analyzeMotionBuffer(rawGray, opts = {}) {
  const motion = createMotionAnalyzer(opts);
  if (rawGray.length % motion.frameSize) return decodeFailure();
  createFrameReader(motion.frameSize, motion.push)(rawGray);
  return motion.finish();
}

/** @param {Parameters<typeof analyzeMotionBuffer>[1]} [opts] */
export function createMotionAnalyzer(opts = {}) {
  const w = opts.w ?? FRAME_W;
  const h = opts.h ?? FRAME_H;
  const fps = opts.fps ?? MOTION_FPS;
  const cell = opts.cell ?? 8;
  const thr = opts.thr ?? 12;
  const frameSize = w * h;
  const stride = Math.max(1, Math.round(fps / DENSITY_FPS));
  const shares = [];
  const blockCounts = [];
  const subDiff = [];
  let n = 0;
  let prev;
  let prevSub;

  // Retain just the previous frame at each sampling rate, even across pipe writes.
  function push(cur) {
    if (prev) {
      const { cols, rows, mask, share } = cellMask(prev, cur, w, h, cell, thr);
      shares.push(share);
      blockCounts.push(countConnectedBlocks(mask, cols, rows));
    }
    if (n % stride === 0) {
      if (prevSub) {
        let sum = 0;
        for (let k = 0; k < frameSize; k += 5) sum += Math.abs(cur[k] - prevSub[k]);
        subDiff.push(sum / Math.ceil(frameSize / 5));
      }
      prevSub = cur;
    }
    prev = cur;
    n++;
  }
  return { frameSize, push, finish: () => summarizeMotion(n, shares, blockCounts, subDiff, fps / stride, opts) };
}

function summarizeMotion(n, shares, blockCounts, subDiff, effFps, opts) {
  if (n < 16) {
    return { ok: false, reason: 'INSUFFICIENT_FRAMES', frames: n, metrics: null, findings: [] };
  }
  const maxStaticSec = opts.maxStaticSec ?? 3.5;
  const maxSparseRatio = opts.maxSparseRatio ?? 0.25;
  const maxAreaShare = opts.maxAreaShare ?? 0.33;
  const maxBlocks = opts.maxBlocks ?? 6;
  const minMotionCv = opts.minMotionCv ?? 0.30;
  const medianAreaShare = median(shares);
  const medianBlocks = median(blockCounts);
  const meanDiff = subDiff.reduce((a, b) => a + b, 0) / Math.max(1, subDiff.length);
  const sdDiff = Math.sqrt(subDiff.reduce((a, b) => a + (b - meanDiff) ** 2, 0) / Math.max(1, subDiff.length));
  const motionCv = meanDiff > 0 ? sdDiff / meanDiff : 0;

  let run = 0;
  let worstRun = 0;
  let worstAt = 0;
  for (let i = 0; i < subDiff.length; i++) {
    if (subDiff[i] < STATIC_DIFF) {
      run++;
      if (run > worstRun) {
        worstRun = run;
        worstAt = (i - run + 1) / effFps;
      }
    } else {
      run = 0;
    }
  }
  const staticSpanSec = worstRun / effFps;

  const winFrames = Math.max(1, Math.round(2 * effFps));
  const windows = [];
  for (let i = 0; i + winFrames <= subDiff.length; i += winFrames) {
    let s = 0;
    for (let k = 0; k < winFrames; k++) s += subDiff[i + k];
    windows.push(s / winFrames);
  }
  const sparseWindows = windows.filter((v) => v < meanDiff * 0.5).length;
  const sparseRatio = windows.length ? sparseWindows / windows.length : 0;

  const findings = [];
  if (staticSpanSec > maxStaticSec) {
    findings.push({
      code: 'density.static_span',
      at: Number(worstAt.toFixed(2)),
      message: `Static span ${staticSpanSec.toFixed(2)}s at ${worstAt.toFixed(2)}s exceeds ${maxStaticSec}s`,
    });
  }
  if (windows.length >= 2 && sparseRatio > maxSparseRatio) {
    findings.push({
      code: 'density.sparse_windows',
      at: null,
      message: `${Math.round(sparseRatio * 100)}% of 2s windows have low motion (> ${Math.round(maxSparseRatio * 100)}%)`,
    });
  }
  if (medianAreaShare > maxAreaShare) {
    findings.push({
      code: 'motion.crowded_area',
      at: null,
      message: `Median changed screen area ${Math.round(medianAreaShare * 100)}% exceeds ${Math.round(maxAreaShare * 100)}%`,
    });
  }
  if (medianBlocks > maxBlocks) {
    findings.push({
      code: 'motion.crowded_blocks',
      at: null,
      message: `Median simultaneous moving clusters ${medianBlocks} exceeds ${maxBlocks}`,
    });
  }
  // Only flag uniform drift when video actually has continuous movement (meanDiff >= STATIC_DIFF)
  if (meanDiff >= STATIC_DIFF && motionCv < minMotionCv) {
    findings.push({
      code: 'motion.uniform_drift',
      at: null,
      message: `Frame-diff CV ${motionCv.toFixed(2)} < ${minMotionCv} (uniform drift without punctuation)`,
    });
  }

  return {
    ok: true,
    frames: n,
    metrics: {
      staticSpanSec: Number(staticSpanSec.toFixed(2)),
      worstStaticAtSec: Number(worstAt.toFixed(2)),
      sparseWindowRatio: Number(sparseRatio.toFixed(3)),
      medianAreaShare: Number(medianAreaShare.toFixed(3)),
      medianMovingBlocks: medianBlocks,
      meanFrameDiff: Number(meanDiff.toFixed(3)),
      motionCv: Number(motionCv.toFixed(3)),
    },
    findings,
  };
}

/** @type {Record<string, { orientation: 'portrait'|'landscape', zones: Record<string, [number, number, number, number]> }>} */
export const PLATFORM_SAFE_ZONES = {
  tiktok: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.12],
      bottom: [0, 0.78, 1, 1],
      right: [0.83, 0.42, 1, 0.80],
    },
  },
  reels: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.14],
      bottom: [0, 0.78, 1, 1],
      right: [0.84, 0.48, 1, 0.80],
    },
  },
  shorts: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.12],
      bottom: [0, 0.76, 1, 1],
      right: [0.84, 0.45, 1, 0.80],
    },
  },
  youtube: {
    orientation: 'landscape',
    zones: {
      top: [0, 0, 1, 0.06],
      bottom: [0, 0.88, 1, 1],
      bottom_right: [0.82, 0.82, 1, 1],
    },
  },
  bilibili: {
    orientation: 'landscape',
    zones: {
      top_danmaku: [0, 0, 1, 0.12],
      bottom_bar: [0, 0.90, 1, 1],
    },
  },
  douyin: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.13],
      bottom: [0, 0.77, 1, 1],
      right: [0.84, 0.42, 1, 0.80],
    },
  },
  xiaohongshu: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.11],
      bottom: [0, 0.80, 1, 1],
      right: [0.86, 0.55, 1, 0.82],
    },
  },
  channels: {
    orientation: 'portrait',
    zones: {
      top: [0, 0, 1, 0.12],
      bottom: [0, 0.76, 1, 1],
      right: [0.84, 0.45, 1, 0.80],
    },
  },
};

/**
 * Resolve effective safe-zone profile from mode, video dimensions, and optional platform preset.
 * @param {'none'|'auto'|'portrait'|'landscape'|string|undefined} mode
 * @param {number|null|undefined} width
 * @param {number|null|undefined} height
 * @param {'none'|'tiktok'|'reels'|'shorts'|'youtube'|'bilibili'|'douyin'|'xiaohongshu'|'channels'|string|undefined} [platform]
 * @returns {'portrait'|'landscape'|'tiktok'|'reels'|'shorts'|'youtube'|'bilibili'|'douyin'|'xiaohongshu'|'channels'|null}
 */
export function resolveSafeZoneProfile(mode, width, height, platform) {
  if (platform && platform !== 'none' && Object.prototype.hasOwnProperty.call(PLATFORM_SAFE_ZONES, platform)) {
    return /** @type {'tiktok'|'reels'|'shorts'|'youtube'|'bilibili'|'douyin'|'xiaohongshu'|'channels'} */ (platform);
  }
  if (!mode || mode === 'none') return null;
  if (mode === 'portrait' || mode === 'landscape') return mode;
  if (mode === 'auto') {
    return Number(height) > Number(width) ? 'portrait' : 'landscape';
  }
  return null;
}

/**
 * Detect text-like high-contrast glyph clusters inside platform UI safe-zone margins
 * using the already-decoded grayscale frame buffer (zero extra FFmpeg passes).
 * Filters out single straight window borders and horizontal taskbar lines to avoid
 * false positives on desktop screen recordings.
 * @param {Uint8Array} rawGray
 * @param {{ w?: number, h?: number, fps?: number, profile?: string, edgeThresh?: number, maxEdgeShare?: number }} [opts]
 */
export function analyzeSafeZones(rawGray, opts = {}) {
  const zones = createSafeZoneAnalyzer(opts);
  if (rawGray.length % zones.frameSize) {
    return { profile: opts.profile ?? 'portrait', checked: false, reason: 'FFMPEG_DECODE_FAILED', zones: {}, findings: [] };
  }
  createFrameReader(zones.frameSize, zones.push)(rawGray);
  return zones.finish();
}

/** @param {Parameters<typeof analyzeSafeZones>[1]} [opts] */
export function createSafeZoneAnalyzer(opts = {}) {
  const w = opts.w ?? FRAME_W;
  const h = opts.h ?? FRAME_H;
  const fps = opts.fps ?? MOTION_FPS;
  const profile = opts.profile ?? 'portrait';
  const edgeThresh = opts.edgeThresh ?? 45;
  const maxEdgeShare = opts.maxEdgeShare ?? 0.035;

  const frameSize = w * h;

  /** @type {Record<string, { x0: number, y0: number, x1: number, y1: number }>} */
  const zoneDefs = {};
  const platformPreset = PLATFORM_SAFE_ZONES[profile];
  if (platformPreset) {
    for (const [name, [nx0, ny0, nx1, ny1]] of Object.entries(platformPreset.zones)) {
      zoneDefs[name] = {
        x0: Math.round(nx0 * w),
        y0: Math.round(ny0 * h),
        x1: Math.round(nx1 * w),
        y1: Math.round(ny1 * h),
      };
    }
  } else if (profile === 'portrait') {
    zoneDefs.top = { x0: 0, y0: 0, x1: w, y1: Math.round(0.10 * h) };
    zoneDefs.bottom = { x0: 0, y0: Math.round(0.80 * h), x1: w, y1: h };
    zoneDefs.right = { x0: Math.round(0.85 * w), y0: Math.round(0.45 * h), x1: w, y1: Math.round(0.85 * h) };
  } else {
    zoneDefs.top = { x0: 0, y0: 0, x1: w, y1: Math.round(0.05 * h) };
    zoneDefs.bottom = { x0: 0, y0: Math.round(0.90 * h), x1: w, y1: h };
    zoneDefs.left = { x0: 0, y0: Math.round(0.05 * h), x1: Math.round(0.05 * w), y1: Math.round(0.90 * h) };
    zoneDefs.right = { x0: Math.round(0.95 * w), y0: Math.round(0.05 * h), x1: w, y1: Math.round(0.90 * h) };
  }

  const stride = Math.max(1, Math.round(fps));
  /** @type {Record<string, { intrudedFrames: number, peakShare: number, worstAtSec: number|null }>} */
  const stats = {};
  for (const name of Object.keys(zoneDefs)) {
    stats[name] = { intrudedFrames: 0, peakShare: 0, worstAtSec: null };
  }

  let sampled = 0;
  let frames = 0;
  function push(rawGray) {
    const i = frames++;
    if (i % stride !== 0) return;
    sampled++;
    const tSec = Number((i / fps).toFixed(2));
    for (const [name, z] of Object.entries(zoneDefs)) {
      const xStart = Math.max(1, z.x0);
      const yStart = Math.max(1, z.y0);
      const xEnd = Math.min(w, z.x1);
      const yEnd = Math.min(h, z.y1);
      let textEdges = 0;
      let total = 0;
      const winHalf = 8; // 16px horizontal glyph-stroke window
      const rowSpan = Math.max(0, xEnd - xStart);
      const hEdge = new Uint8Array(rowSpan);
      for (let y = yStart; y < yEnd; y++) {
        const row = y * w;
        for (let i = 0; i < rowSpan; i++) {
          const x = xStart + i;
          hEdge[i] = Math.abs(rawGray[row + x] - rawGray[row + x - 1]) >= edgeThresh ? 1 : 0;
        }
        // Prefix sum of horizontal stroke crossings per row to distinguish text glyphs (>=3 strokes in 16px) from single straight borders
        let winCount = 0;
        for (let i = 0; i < Math.min(rowSpan, winHalf); i++) winCount += hEdge[i];
        for (let i = 0; i < rowSpan; i++) {
          if (i + winHalf < rowSpan) winCount += hEdge[i + winHalf];
          if (i - winHalf - 1 >= 0) winCount -= hEdge[i - winHalf - 1];
          if (hEdge[i] && winCount >= 3) textEdges++;
          total++;
        }
      }
      const share = total > 0 ? textEdges / total : 0;
      const st = stats[name];
      if (share > st.peakShare) {
        st.peakShare = Number(share.toFixed(4));
        st.worstAtSec = tSec;
      }
      if (share >= maxEdgeShare) {
        st.intrudedFrames++;
      }
    }
  }

  return { frameSize, push, finish: () => summarizeSafeZones(profile, stats, sampled, maxEdgeShare) };
}

function summarizeSafeZones(profile, stats, sampled, maxEdgeShare) {
  const minFrames = sampled <= 3 ? 1 : 2;
  /** @type {Record<string, { intrudedFrames: number, sampledFrames: number, peakEdgeShare: number, worstAtSec: number|null, intruded: boolean }>} */
  const zones = {};
  const findings = [];
  if (!sampled) return { profile, checked: false, reason: 'INSUFFICIENT_FRAMES', zones, findings };
  for (const [name, st] of Object.entries(stats)) {
    const intruded = st.intrudedFrames >= minFrames && st.intrudedFrames / Math.max(1, sampled) >= 0.25;
    zones[name] = {
      intrudedFrames: st.intrudedFrames,
      sampledFrames: sampled,
      peakEdgeShare: st.peakShare,
      worstAtSec: st.worstAtSec,
      intruded,
    };
    if (intruded) {
      findings.push({
        code: 'layout.safe_zone_intrusion',
        at: st.worstAtSec,
        message: `${profile} safe-zone "${name}" margin edge density ${Math.round(st.peakShare * 1000) / 10}% >= ${Math.round(maxEdgeShare * 1000) / 10}% (${st.intrudedFrames}/${sampled} sampled frames)`,
      });
    }
  }

  return { profile, checked: true, sampledFrames: sampled, zones, findings };
}

function decodeFailure() {
  return { ok: false, reason: 'FFMPEG_DECODE_FAILED', frames: 0, metrics: null, findings: [] };
}

/**
 * Decode a video once at 8fps 480x270 gray and run all motion/density probes.
 * @param {string} file
 * @param {Parameters<typeof analyzeMotionBuffer>[1] & { timeoutMs?: number }} [opts]
 */
export function runMotionProbes(file, opts = {}) {
  const r = runSync([
    ...ffmpegArgv(), '-v', 'error', '-i', file,
    '-vf', `fps=${MOTION_FPS},scale=${FRAME_W}:${FRAME_H}`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { maxBuffer: 1 << 30, timeout: opts.timeoutMs });
  if (r.status !== 0) return decodeFailure();
  return analyzeMotionBuffer(r.stdoutBuf, opts);
}

/**
 * Asynchronously decode a video once at 8fps 480x270 gray and run all motion/density probes.
 * @param {string} file
 * @param {Parameters<typeof analyzeMotionBuffer>[1] & { timeoutMs?: number, signal?: AbortSignal }} [opts]
 */
export async function runMotionProbesAsync(file, opts = {}) {
  const motion = createMotionAnalyzer(opts);
  const read = createFrameReader(motion.frameSize, motion.push);
  const r = await runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', file,
    '-vf', `fps=${MOTION_FPS},scale=${FRAME_W}:${FRAME_H}`,
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ], { onStdout: read, timeout: opts.timeoutMs, signal: opts.signal });
  if (r.status !== 0 || read.pendingBytes()) return decodeFailure();
  return motion.finish();
}
