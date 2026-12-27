// @ts-check
import { createFrameReader, ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

export const ACCENT_W = 160;
export const ACCENT_H = 90;

/**
 * Find nearest beat time in a beat grid (supporting optional per-section phases).
 * @param {number} t
 * @param {{ period: number, phase: number, sections?: Array<{ from: number, to: number, phase: number }> | null }} grid
 */
export function nearestBeatInGrid(t, grid) {
  let phase = grid.phase;
  if (Array.isArray(grid.sections) && grid.sections.length > 0) {
    let sec = grid.sections[grid.sections.length - 1];
    if (t < grid.sections[0].from) {
      sec = grid.sections[0];
    } else {
      for (const s of grid.sections) {
        if (t >= s.from && t < s.to) { sec = s; break; }
      }
    }
    if (Number.isFinite(sec?.phase)) phase = sec.phase;
  }
  const k = Math.round((t - phase) / grid.period);
  const nearest = phase + k * grid.period;
  const offsetMs = (t - nearest) * 1000;
  return { nearest, offsetMs, absOffsetMs: Math.abs(offsetMs), phase };
}

/**
 * Compute median of a numeric slice.
 * @param {number[]} arr
 */
function medianOf(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/**
 * Detect visual accents (motion bursts, text pop-ins, brightness flashes, cuts)
 * from a raw grayscale buffer (w x h per frame).
 * Reports onset timestamps (start of rise) rather than peak frames for accurate beat scoring.
 * @param {Buffer|Uint8Array} grayBuf
 * @param {number} fps
 * @param {{ w?: number, h?: number, absMin?: number, spikeRatio?: number, minGapSec?: number, windowSec?: number }} [opts]
 */
export function detectVisualAccents(grayBuf, fps, opts = {}) {
  const analyzer = createAccentAnalyzer(fps, opts);
  analyzer.write(grayBuf);
  return analyzer.finish();
}

/** @param {number} fps @param {Parameters<typeof detectVisualAccents>[2]} [opts] */
export function createAccentAnalyzer(fps, opts = {}) {
  const w = opts.w ?? ACCENT_W;
  const h = opts.h ?? ACCENT_H;
  const frameSize = w * h;
  const frameDiff = [];
  const lumaJump = [];
  const signal = [];
  let previous;
  let previousMean = 0;
  const write = createFrameReader(frameSize, frame => {
    let sum = 0;
    let dsum = 0;
    for (let p = 0; p < frameSize; p++) sum += frame[p];
    if (previous) {
      for (let p = 0; p < frameSize; p++) dsum += Math.abs(frame[p] - previous[p]);
    }
    const mean = sum / frameSize;
    const jump = previous ? Math.abs(mean - previousMean) : 0;
    frameDiff.push(dsum / frameSize);
    lumaJump.push(jump);
    signal.push(dsum / frameSize + 1.5 * jump);
    previous = frame;
    previousMean = mean;
  });
  return { write, finish: () => summarizeAccents(signal, frameDiff, lumaJump, fps, opts) };
}

function summarizeAccents(signal, frameDiff, lumaJump, fps, opts) {
  const n = signal.length;
  if (n < 3) return { accents: [], frameCount: n, fps };
  const absMin = opts.absMin ?? 4.0;
  const spikeRatio = opts.spikeRatio ?? 3.0;
  const minGapFrames = Math.max(1, Math.round((opts.minGapSec ?? 0.15) * fps));
  const halfWin = Math.max(2, Math.round((opts.windowSec ?? 0.5) * fps));
  const backtrackMax = Math.max(1, Math.round(0.12 * fps));

  // Sliding local median baseline (+-0.5s)
  const localMed = new Float64Array(n);
  /** @type {number[]} */
  const scratch = [];
  for (let i = 1; i < n; i++) {
    const a = Math.max(1, i - halfWin);
    const b = Math.min(n - 1, i + halfWin);
    scratch.length = 0;
    for (let k = a; k <= b; k++) scratch.push(signal[k]);
    localMed[i] = medianOf(scratch);
  }

  /** @type {Array<{ onset: number, peak: number, t: number, frame: number, strength: number, frameDiff: number, lumaJump: number }>} */
  const raw = [];
  for (let i = 1; i < n; i++) {
    const thr = Math.max(absMin, localMed[i] * spikeRatio);
    const leftOk = i === 1 || signal[i] >= signal[i - 1];
    const rightOk = i === n - 1 || signal[i] >= signal[i + 1];
    if (signal[i] >= thr && leftOk && rightOk) {
      // Backtrack to the start of the monotonic rise for precise onset timing
      let onset = i;
      const floorRise = Math.max(absMin * 0.5, localMed[i] * 1.8, signal[i] * 0.3);
      for (let step = 1; step <= backtrackMax && onset > 1; step++) {
        const prevIdx = onset - 1;
        if (signal[prevIdx] >= floorRise && signal[prevIdx] <= signal[onset]) {
          onset = prevIdx;
        } else {
          break;
        }
      }
      raw.push({
        onset,
        peak: i,
        t: Number((onset / fps).toFixed(3)),
        frame: onset,
        strength: Number(signal[i].toFixed(2)),
        frameDiff: Number(frameDiff[i].toFixed(2)),
        lumaJump: Number(lumaJump[i].toFixed(2)),
      });
    }
  }

  // Merge accents within minGapFrames keeping the stronger hit
  /** @type {Array<{ t: number, frame: number, strength: number, frameDiff: number, lumaJump: number }>} */
  const merged = [];
  for (const c of raw) {
    const prev = merged[merged.length - 1];
    if (prev && c.frame - prev.frame < minGapFrames) {
      if (c.strength > prev.strength) {
        merged[merged.length - 1] = {
          t: c.t,
          frame: c.frame,
          strength: c.strength,
          frameDiff: c.frameDiff,
          lumaJump: c.lumaJump,
        };
      }
    } else {
      merged.push({
        t: c.t,
        frame: c.frame,
        strength: c.strength,
        frameDiff: c.frameDiff,
        lumaJump: c.lumaJump,
      });
    }
  }

  return { accents: merged, frameCount: n, fps };
}

/**
 * Score how closely detected visual accents align with a beat grid.
 * @param {Array<{ t: number, frame?: number, strength: number }>} accents
 * @param {{ bpm: number, period: number, phase: number, sections?: Array<{ from: number, to: number, phase: number }> | null }} grid
 * @param {{ toleranceMs?: number, fps?: number }} [opts]
 */
export function scoreAccentAlignment(accents, grid, opts = {}) {
  const toleranceMs = opts.toleranceMs ?? 35;
  const fps = opts.fps && opts.fps > 0 ? opts.fps : 30;
  const details = accents.map((a) => {
    const hit = nearestBeatInGrid(a.t, grid);
    const shiftFrames = Math.round((-hit.offsetMs / 1000) * fps);
    return {
      accentSec: Number(a.t.toFixed(3)),
      frame: a.frame ?? Math.round(a.t * fps),
      nearestBeatSec: Number(hit.nearest.toFixed(3)),
      offsetMs: Number(hit.offsetMs.toFixed(1)),
      absOffsetMs: Number(hit.absOffsetMs.toFixed(1)),
      shiftFrames,
      strength: a.strength,
      onBeat: hit.absOffsetMs <= toleranceMs,
    };
  });

  const sortedAbs = details.map((d) => d.absOffsetMs).sort((a, b) => a - b);
  const medianOffsetMs = sortedAbs.length ? sortedAbs[Math.floor(sortedAbs.length / 2)] : 0;
  const p90OffsetMs = sortedAbs.length ? sortedAbs[Math.min(sortedAbs.length - 1, Math.floor(sortedAbs.length * 0.9))] : 0;
  const onBeatCount = details.filter((d) => d.onBeat).length;
  const onBeatRatio = details.length ? onBeatCount / details.length : 0;
  const worstAccents = details.slice().sort((a, b) => b.absOffsetMs - a.absOffsetMs).slice(0, 5);

  return {
    totalAccents: details.length,
    onBeatCount,
    onBeatRatio: Number(onBeatRatio.toFixed(3)),
    medianOffsetMs: Number(medianOffsetMs.toFixed(1)),
    p90OffsetMs: Number(p90OffsetMs.toFixed(1)),
    worstAccents,
  };
}

/**
 * Check whether the musical drop aligns with a top-10% visual accent within +-1 beat.
 * @param {Array<{ t: number, frame?: number, strength: number }>} accents
 * @param {{ t: number, frame?: number | null, bar?: number, energyJump?: number } | null | undefined} drop
 * @param {number} period
 * @param {{ windowSec?: number }} [opts]
 */
export function checkDropHit(accents, drop, period, opts = {}) {
  if (!drop || !Number.isFinite(drop.t)) {
    return { checked: false, hit: null, reason: 'no_drop' };
  }
  const windowSec = opts.windowSec ?? period;
  if (!accents.length) {
    return {
      checked: true,
      hit: false,
      dropSec: Number(drop.t.toFixed(3)),
      dropFrame: drop.frame ?? null,
      windowSec: Number(windowSec.toFixed(3)),
      topThreshold: 0,
      nearestStrongAccentSec: null,
      offsetMs: null,
    };
  }
  const desc = accents.map((a) => a.strength).sort((a, b) => b - a);
  const topIdx = Math.max(0, Math.ceil(desc.length * 0.1) - 1);
  const topThreshold = desc[topIdx];
  const strong = accents.filter((a) => a.strength >= topThreshold);

  let best = null;
  for (const a of strong) {
    const diff = a.t - drop.t;
    if (!best || Math.abs(diff) < Math.abs(best.diff)) {
      best = { accent: a, diff };
    }
  }
  const hit = Boolean(best && Math.abs(best.diff) <= windowSec);
  return {
    checked: true,
    hit,
    dropSec: Number(drop.t.toFixed(3)),
    dropFrame: drop.frame ?? null,
    windowSec: Number(windowSec.toFixed(3)),
    topThreshold: Number(topThreshold.toFixed(2)),
    nearestStrongAccentSec: best ? Number(best.accent.t.toFixed(3)) : null,
    offsetMs: best ? Number((best.diff * 1000).toFixed(1)) : null,
  };
}

/**
 * Compute fraction of cuts landing on a bar downbeat (beat 1 of a bar).
 * @param {number[]} cuts
 * @param {Array<{ t: number }>} bars
 * @param {number} [toleranceMs]
 */
export function computeDownbeatRatio(cuts, bars, toleranceMs = 35) {
  if (!Array.isArray(cuts) || !cuts.length || !Array.isArray(bars) || !bars.length) return null;
  let hits = 0;
  for (const t of cuts) {
    let best = Infinity;
    for (const b of bars) {
      const d = Math.abs(t - b.t) * 1000;
      if (d < best) best = d;
    }
    if (best <= toleranceMs) hits++;
  }
  return {
    totalCuts: cuts.length,
    onDownbeatCount: hits,
    onDownbeatRatio: Number((hits / cuts.length).toFixed(3)),
  };
}

/**
 * Decode a video file into 160x90 grayscale at native fps (capped at 60) and detect visual accents.
 * @param {string} videoPath
 * @param {{ info?: { hasVideo: boolean, fps: number }, absMin?: number, spikeRatio?: number, minGapSec?: number }} [opts]
 */
export async function extractVisualAccentsAsync(videoPath, opts = {}) {
  const info = opts.info ?? await probeMediaInfoAsync(videoPath);
  if (!info.hasVideo) return { accents: [], frameCount: 0, fps: 0, skipped: 'no_video' };
  const fps = Math.min(60, Math.max(12, Math.round(info.fps || 30)));
  const analyzer = createAccentAnalyzer(fps, opts);
  const r = await runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', videoPath,
    '-map', '0:v:0', '-vf', `fps=${fps},scale=${ACCENT_W}:${ACCENT_H},format=gray`,
    '-f', 'rawvideo', 'pipe:1',
  ], { onStdout: analyzer.write });
  if (r.status !== 0 || analyzer.write.pendingBytes()) {
    const error = r.status === 0 ? 'Incomplete video frame in accent probe'
      : (r.stderr || '').trim().split(/\r?\n/).slice(-2).join('; ') || 'Failed to decode visual accents';
    return { accents: [], frameCount: 0, fps, error };
  }
  return analyzer.finish();
}
