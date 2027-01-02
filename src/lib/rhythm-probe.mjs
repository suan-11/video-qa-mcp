// @ts-check
import { createFramePairReader, ffmpegArgv, runAsync, runSync } from './proc.mjs';
import { probeMediaInfo, probeMediaInfoAsync } from './media-scan.mjs';
import { extractTimelineCuts } from './timeline-cuts.mjs';
import { buildBeatMap, decodeMonoPcm, gridFromBeatMap, loadBeatMap, pcmFromF32le } from './beat-map.mjs';
import { checkDropHit, computeDownbeatRatio, extractVisualAccentsAsync, nearestBeatInGrid, scoreAccentAlignment } from './accent-probe.mjs';

export { pcmFromF32le };

const SR = 8000;
const HOP = 80; // 10ms per envelope frame

function suppliedCuts(cuts, info) {
  if (!Array.isArray(cuts)) return null;
  // An audio tail can outlast the picture. Only count cuts inside the render.
  const end = info.hasVideo ? info.videoDuration : info.duration;
  const times = cuts.map(t => typeof t === 'string' && t.trim() ? Number(t) : t);
  return [...new Set(times.filter(t => Number.isFinite(t) && t >= 0 && (!(end > 0) || t < end)))];
}

/**
 * Detect hard-cut timestamps from a 4fps frame-diff series.
 * @param {number[]} diff
 * @param {number} fps
 * @param {{ absMin?: number, spikeRatio?: number, minGapSec?: number }} [opts]
 */
export function detectHardCuts(diff, fps = 4, opts = {}) {
  const absMin = opts.absMin ?? 20;
  const spikeRatio = opts.spikeRatio ?? 4;
  const minGapFrames = Math.max(1, Math.round((opts.minGapSec ?? 0.5) * fps));
  const sorted = diff.slice(1).filter((v) => v > 0).sort((a, b) => a - b);
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const thresh = Math.max(absMin, med * spikeRatio);

  const raw = [];
  for (let i = 1; i < diff.length - 1; i++) {
    if (diff[i] >= thresh && diff[i] >= diff[i - 1] && diff[i] >= diff[i + 1]) {
      raw.push({ frame: i, t: Number((i / fps).toFixed(3)), strength: Number(diff[i].toFixed(2)) });
    }
  }
  const cuts = [];
  for (const c of raw) {
    const prev = cuts[cuts.length - 1];
    if (prev && c.frame - prev.frame < minGapFrames) {
      if (c.strength > prev.strength) cuts[cuts.length - 1] = c;
    } else {
      cuts.push(c);
    }
  }
  return cuts;
}

/** Envelope frame rate (frames per second) used by audio envelopes and onsets. */
export const ENVELOPE_RATE = SR / HOP;

/**
 * Compute 10ms low-band (kick/bass) RMS, full-band RMS and positive low-band flux envelopes from 8kHz mono PCM.
 * @param {Float32Array} samples
 * @returns {{ low: number[], full: number[], flux: number[] }}
 */
export function computeAudioEnvelopes(samples) {
  const low = [];
  const full = [];
  let lp = 0;
  for (let i = 0; i + HOP <= samples.length; i += HOP) {
    let sl = 0;
    let sf = 0;
    for (let j = 0; j < HOP; j++) {
      const v = samples[i + j];
      lp += (v - lp) * 0.05;
      sl += lp * lp;
      sf += v * v;
    }
    low.push(Math.sqrt(sl / HOP));
    full.push(Math.sqrt(sf / HOP));
  }
  const flux = low.map((v, i) => (i > 0 ? Math.max(0, v - low[i - 1]) : 0));
  return { low, full, flux };
}

/**
 * Extract low-frequency onsets with their flux strength from 8kHz mono Float32 PCM.
 * @param {Float32Array} samples
 * @param {{ flux?: number[] }} [envelopes] Precomputed envelopes to avoid recomputation.
 * @returns {Array<{ t: number, strength: number }>}
 */
export function extractBassOnsetsDetailed(samples, envelopes) {
  const flux = envelopes?.flux ?? computeAudioEnvelopes(samples).flux;
  if (flux.length < 20) return [];
  const sorted = [...flux].sort((a, b) => a - b);
  const p75 = sorted[Math.floor(sorted.length * 0.75)] || 0;
  const thr = Math.max(p75 * 1.4, 1e-4);

  /** @type {Array<{ t: number, strength: number }>} */
  const onsets = [];
  for (let i = 1; i < flux.length - 1; i++) {
    if (flux[i] > thr && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1]) {
      const t = (i * HOP) / SR;
      if (!onsets.length || t - onsets[onsets.length - 1].t >= 0.22) {
        onsets.push({ t, strength: flux[i] });
      }
    }
  }
  return onsets;
}

/**
 * Extract low-frequency (kick/bass) onset times in seconds from 8kHz mono Float32 PCM.
 * @param {Float32Array} samples
 */
export function extractBassOnsets(samples) {
  return extractBassOnsetsDetailed(samples).map((o) => o.t);
}

/**
 * Parse native-FPS hard-cut timestamps from FFmpeg `scdet` stderr output.
 * @param {string} stderr
 * @param {{ minScore?: number, minGapSec?: number }} [opts]
 */
export function parseScdetCuts(stderr, opts = {}) {
  const minScore = opts.minScore ?? 10;
  const minGapSec = opts.minGapSec ?? 0.25;
  const text = String(stderr ?? '');
  const re = /lavfi\.scd\.score:\s*(-?\d+(?:\.\d+)?)\s*,\s*lavfi\.scd\.time:\s*(-?\d+(?:\.\d+)?)/g;
  const cuts = [];
  for (const m of text.matchAll(re)) {
    const score = Number(m[1]);
    const time = Number(m[2]);
    if (!Number.isFinite(score) || !Number.isFinite(time) || time <= 0 || score < minScore) continue;
    const item = { t: Number(time.toFixed(3)), strength: Number(score.toFixed(2)) };
    const prev = cuts[cuts.length - 1];
    if (prev && item.t - prev.t < minGapSec) {
      if (item.strength > prev.strength) cuts[cuts.length - 1] = item;
    } else {
      cuts.push(item);
    }
  }
  return cuts;
}

/**
 * Estimate beat phase in [0, period) from onset timestamps using circular mean + inlier residual refinement.
 * @param {number[]} onsets
 * @param {number} period
 * @returns {number}
 */
export function estimateCircularPhase(onsets, period) {
  if (!Array.isArray(onsets) || onsets.length === 0 || !(period > 0)) return 0;
  let cx = 0;
  let cy = 0;
  for (const t of onsets) {
    const ang = (2 * Math.PI * (t % period)) / period;
    cx += Math.cos(ang);
    cy += Math.sin(ang);
  }
  let phase = ((Math.atan2(cy, cx) / (2 * Math.PI)) * period + period) % period;
  const tol = Math.min(0.08, period * 0.25);
  let sumErr = 0;
  let count = 0;
  for (const t of onsets) {
    const k = Math.round((t - phase) / period);
    const err = t - (phase + k * period);
    if (Math.abs(err) <= tol) {
      sumErr += err;
      count++;
    }
  }
  if (count > 0) {
    phase = (((phase + sumErr / count) % period) + period) % period;
  }
  return phase;
}

/**
 * Reconstruct beat period and phase from onset timestamps using median interval +
 * circular mean phase + least-squares slope/intercept refinement.
 * @param {number[]} onsets
 * @returns {{ bpm: number, period: number, phase: number, onsetsUsed: number, inlierRatio?: number } | null}
 */
export function fitBeatGrid(onsets) {
  if (!Array.isArray(onsets) || onsets.length < 4) return null;
  const iv = [];
  for (let i = 1; i < onsets.length; i++) {
    const d = onsets[i] - onsets[i - 1];
    if (d >= 0.25 && d <= 2.0) iv.push(d);
  }
  if (iv.length < 3) return null;
  iv.sort((a, b) => a - b);
  let period = iv[Math.floor(iv.length / 2)];
  while (period < 0.35) period *= 2;
  while (period > 0.95) period /= 2;

  let phase = estimateCircularPhase(onsets, period);

  const collectInliers = (p, ph) => {
    const tol = Math.min(0.06, p * 0.15);
    /** @type {Array<[number, number]>} */
    const pairs = [];
    for (const t of onsets) {
      const k = Math.round((t - ph) / p);
      const err = t - (ph + k * p);
      if (Math.abs(err) <= tol) pairs.push([k, t]);
    }
    return { pairs, tol };
  };

  // Least-squares refinement to eliminate long-duration drift
  const initial = collectInliers(period, phase);
  if (initial.pairs.length >= 4) {
    const n = initial.pairs.length;
    let sk = 0;
    let st = 0;
    let skk = 0;
    let skt = 0;
    for (const [k, t] of initial.pairs) {
      sk += k;
      st += t;
      skk += k * k;
      skt += k * t;
    }
    const denom = n * skk - sk * sk;
    if (denom > 0) {
      const pRefined = (n * skt - sk * st) / denom;
      const phRefined = (st - pRefined * sk) / n;
      if (pRefined >= 0.30 && pRefined <= 1.2) {
        period = pRefined;
        phase = ((phRefined % period) + period) % period;
      }
    }
  }

  // Reject non-periodic onset streams (e.g. white noise / speech) whose inlier
  // fraction and circular phase concentration do not clearly exceed random chance.
  const final = collectInliers(period, phase);
  const inlierRatio = final.pairs.length / onsets.length;
  const chance = Math.min(1, (2 * final.tol) / period);
  const se = Math.sqrt((chance * (1 - chance)) / onsets.length);
  const zScore = se > 0 ? (inlierRatio - chance) / se : 0;
  let cx = 0;
  let cy = 0;
  for (const t of onsets) {
    const ang = (2 * Math.PI * ((((t - phase) % period) + period) % period)) / period;
    cx += Math.cos(ang);
    cy += Math.sin(ang);
  }
  const phaseConcentration = Math.hypot(cx, cy) / onsets.length;
  if (
    final.pairs.length < 4 ||
    inlierRatio < Math.max(0.55, chance + 0.25) ||
    zScore < 2.5 ||
    phaseConcentration < 0.4
  ) {
    return null;
  }

  return {
    bpm: Number((60 / period).toFixed(2)),
    period,
    phase,
    onsetsUsed: onsets.length,
    inlierRatio: Number(inlierRatio.toFixed(3)),
  };
}

/**
 * Evaluate how closely cuts align to a beat grid.
 * @param {number[]} cuts
 * @param {{ bpm: number, period: number, phase: number, sections?: Array<{ from: number, to: number, phase: number }> | null }} grid
 * @param {number} [toleranceMs]
 * @param {number | null} [fps]
 */
export function scoreBeatAlignment(cuts, grid, toleranceMs = 35, fps = null) {
  const details = cuts.map((t) => {
    const hit = nearestBeatInGrid(t, grid);
    return {
      cutSec: Number(t.toFixed(3)),
      nearestBeatSec: Number(hit.nearest.toFixed(3)),
      offsetMs: Number(hit.offsetMs.toFixed(1)),
      absOffsetMs: hit.absOffsetMs,
      ...(fps && fps > 0 ? { shiftFrames: Math.round((-hit.offsetMs / 1000) * fps) } : {}),
      onBeat: hit.absOffsetMs <= toleranceMs,
    };
  });

  const sortedAbs = details.map((d) => d.absOffsetMs).sort((a, b) => a - b);
  const medianOffsetMs = sortedAbs.length ? sortedAbs[Math.floor(sortedAbs.length / 2)] : 0;
  const p90OffsetMs = sortedAbs.length ? sortedAbs[Math.min(sortedAbs.length - 1, Math.floor(sortedAbs.length * 0.9))] : 0;
  const onBeatCount = details.filter((d) => d.onBeat).length;
  const onBeatRatio = details.length ? onBeatCount / details.length : 0;
  const worstCuts = details.slice().sort((a, b) => b.absOffsetMs - a.absOffsetMs).slice(0, 5);

  return {
    medianOffsetMs: Number(medianOffsetMs.toFixed(1)),
    p90OffsetMs: Number(p90OffsetMs.toFixed(1)),
    onBeatRatio: Number(onBeatRatio.toFixed(3)),
    onBeatCount,
    totalCuts: details.length,
    worstCuts,
  };
}

const CUT_FRAME_BYTES = 240 * 135;

function createHardCutAnalyzer(fps) {
  const diff = [0];
  const reader = createFramePairReader(CUT_FRAME_BYTES, (prev, cur) => {
    let sum = 0;
    for (let k = 0; k < CUT_FRAME_BYTES; k += 4) sum += Math.abs(cur[k] - prev[k]);
    diff.push(sum / (CUT_FRAME_BYTES / 4));
  });
  return { write: reader.write, finish: () => detectHardCuts(diff, fps).map(c => c.t) };
}

function detectHardCutsFromGrayBuf(stdoutBuf, fps) {
  const analyzer = createHardCutAnalyzer(fps);
  analyzer.write(stdoutBuf);
  return analyzer.finish();
}

function finalizeRhythmResult(cuts, cutsSource, audioBuf, opts) {
  const tolMs = opts.toleranceMs ?? 35;
  if (cuts.length < 2) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Need >= 2 cuts to evaluate beat alignment (got ${cuts.length})`,
      cuts_source: cutsSource,
      cuts,
      findings: [],
    };
  }
  if (!audioBuf || audioBuf.length < SR * 2 * 4) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: 'Audio stream too short or failed to decode',
      cuts_source: cutsSource,
      findings: [],
    };
  }
  const samples = pcmFromF32le(audioBuf);

  const onsets = extractBassOnsets(samples);
  let grid = fitBeatGrid(onsets);
  let beatSource = 'audio_onsets_least_squares';
  if (opts.grid && opts.grid.period > 0 && Number.isFinite(opts.grid.phase)) {
    grid = { bpm: opts.grid.bpm, period: opts.grid.period, phase: opts.grid.phase, onsetsUsed: onsets.length };
    beatSource = opts.grid.source || 'beat_map';
  } else if (opts.bpm && Number(opts.bpm) > 0) {
    const period = 60 / Number(opts.bpm);
    grid = {
      bpm: Number(opts.bpm),
      period,
      phase: onsets.length ? estimateCircularPhase(onsets, period) : 0,
      onsetsUsed: onsets.length,
    };
    beatSource = 'user_bpm';
  }

  if (!grid) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Could not reconstruct beat grid (only ${onsets.length} bass onsets detected)`,
      cuts_source: cutsSource,
      findings: [],
    };
  }

  const score = scoreBeatAlignment(cuts, grid, tolMs);
  const findings = [];
  if (score.medianOffsetMs > tolMs || score.onBeatRatio < 0.7) {
    findings.push({
      code: 'rhythm.off_beat',
      at: score.worstCuts[0]?.cutSec ?? null,
      message: `Median cut-to-beat offset ${score.medianOffsetMs}ms (tol ${tolMs}ms), on-beat ratio ${Math.round(score.onBeatRatio * 100)}%`,
    });
  }

  return {
    status: 'OK',
    bpm: grid.bpm,
    beat_period_sec: Number(grid.period.toFixed(5)),
    beat_phase_sec: Number(grid.phase.toFixed(4)),
    beat_source: beatSource,
    cuts_source: cutsSource,
    tolerance_ms: tolMs,
    ...score,
    findings,
  };
}

/**
 * Run rhythm probe on a media file (MP4/MP3/WAV) synchronously.
 * @param {string} mediaPath
 * @param {{ cuts?: number[], timelinePath?: string, bpm?: number, toleranceMs?: number }} [opts]
 */
export function runRhythmProbe(mediaPath, opts = {}) {
  const info = probeMediaInfo(mediaPath);
  let cuts = suppliedCuts(opts.cuts, info);
  let cutsSource = 'user_supplied';
  if (!cuts && opts.timelinePath) {
    const tl = extractTimelineCuts(opts.timelinePath, { fps: info.fps || 30 });
    cuts = suppliedCuts(tl.cuts, info);
    cutsSource = `timeline:${tl.kind}`;
  }
  let audioBuf = null;

  if (!cuts) {
    if (!info.hasVideo) {
      return { status: 'INSUFFICIENT_DATA', reason: 'No cuts provided and input has no video stream for cut detection', findings: [] };
    }
    if (!info.hasAudio) {
      const r = runSync([
        ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info', '-i', mediaPath,
        '-vf', 'scale=160:90,scdet=t=10', '-f', 'null', '-',
      ]);
      if (r.status === 0 && !/No such filter/i.test(r.stderr)) {
        cuts = parseScdetCuts(r.stderr).map((c) => c.t);
        cutsSource = 'auto_detected_scdet';
      } else {
        const fbFps = Math.min(30, Math.max(12, Math.round(info.fps || 24)));
        const fb = runSync([
          ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
          '-vf', `fps=${fbFps},scale=240:135`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
        ]);
        if (fb.status !== 0 || fb.stdoutBuf.length % CUT_FRAME_BYTES) {
          return { status: 'INSUFFICIENT_DATA', reason: 'Failed to decode video for cut detection', findings: [] };
        }
        cuts = detectHardCutsFromGrayBuf(fb.stdoutBuf, fbFps);
        cutsSource = 'auto_detected_hard_cuts';
      }
      return {
        status: 'INSUFFICIENT_DATA',
        reason: 'Input media has no audio stream to reconstruct beat grid',
        cuts_source: cutsSource,
        cuts,
        findings: [],
      };
    }

    const r = runSync([
      ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info', '-i', mediaPath,
      '-filter_complex', '[0:v:0]scale=160:90,scdet=t=10[vout]',
      '-map', '[vout]', '-f', 'null', '-',
      '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1',
    ], { maxBuffer: 1 << 28 });

    if (r.status === 0 && !/No such filter/i.test(r.stderr)) {
      cuts = parseScdetCuts(r.stderr).map((c) => c.t);
      cutsSource = 'auto_detected_scdet';
      audioBuf = r.stdoutBuf;
    } else {
      const fbFps = Math.min(30, Math.max(12, Math.round(info.fps || 24)));
      const fb = runSync([
        ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
        '-vf', `fps=${fbFps},scale=240:135`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
      ]);
      if (fb.status !== 0 || fb.stdoutBuf.length % CUT_FRAME_BYTES) {
        return { status: 'INSUFFICIENT_DATA', reason: 'Failed to decode video for cut detection', findings: [] };
      }
      cuts = detectHardCutsFromGrayBuf(fb.stdoutBuf, fbFps);
      cutsSource = 'auto_detected_hard_cuts';
    }
  } else if (!info.hasAudio) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: 'Input media has no audio stream to reconstruct beat grid',
      cuts_source: cutsSource,
      cuts,
      findings: [],
    };
  }

  if (!audioBuf) {
    const audioRun = runSync([
      ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
      '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-',
    ]);
    audioBuf = audioRun.status === 0 ? audioRun.stdoutBuf : null;
  }

  return finalizeRhythmResult(cuts, cutsSource, audioBuf, opts);
}

/**
 * Build a beat grid (and optional full beatMap) from audio samples, falling back to bass-onset least-squares on short clips.
 * @param {Float32Array} samples
 * @param {{ bpm?: number, fps?: number, duration?: number, sourceLabel?: string }} [opts]
 */
function resolveBeatGridFromSamples(samples, opts = {}) {
  const map = buildBeatMap(samples, {
    fps: opts.fps || 30,
    bpm: opts.bpm,
    duration: opts.duration,
  });
  if (map.status === 'OK' && map.bpm !== undefined && map.period !== undefined && map.phase !== undefined && !map.warnings.includes('weak_grid')) {
    const src = opts.sourceLabel
      ? `${opts.sourceLabel}:${map.beatSource}`
      : map.beatSource;
    return {
      grid: gridFromBeatMap({ bpm: map.bpm, period: map.period, phase: map.phase, sections: map.sections }, src),
      beatMap: map,
      beatSource: src,
    };
  }
  const onsets = extractBassOnsets(samples);
  let grid = fitBeatGrid(onsets);
  let beatSource = opts.sourceLabel ? `${opts.sourceLabel}:audio_onsets_least_squares` : 'audio_onsets_least_squares';
  if (opts.bpm && Number(opts.bpm) > 0) {
    const period = 60 / Number(opts.bpm);
    grid = {
      bpm: Number(opts.bpm),
      period,
      phase: onsets.length ? estimateCircularPhase(onsets, period) : 0,
      onsetsUsed: onsets.length,
    };
    beatSource = 'user_bpm';
  }
  return { grid, beatMap: null, beatSource, onsetsCount: onsets.length };
}

/**
 * Run rhythm probe on a media file (MP4/MP3/WAV) asynchronously.
 * Supports pre-rendered beats.json (`beatsPath`), separate BGM (`musicPath`), and visual accent detection (`events: 'cuts'|'accents'|'both'`).
 * @param {string} mediaPath
 * @param {{ cuts?: number[], timelinePath?: string, musicPath?: string, beatsPath?: string, events?: 'cuts'|'accents'|'both', bpm?: number, toleranceMs?: number }} [opts]
 */
export async function runRhythmProbeAsync(mediaPath, opts = {}) {
  const info = await probeMediaInfoAsync(mediaPath);
  const tolMs = opts.toleranceMs ?? 35;
  const eventsMode = opts.events ?? (info.hasVideo ? 'both' : 'cuts');
  const wantCuts = eventsMode === 'cuts' || eventsMode === 'both';
  const wantAccents = (eventsMode === 'accents' || eventsMode === 'both') && info.hasVideo;

  let cuts = suppliedCuts(opts.cuts, info);
  let cutsSource = 'user_supplied';
  if (wantCuts && !cuts && opts.timelinePath) {
    const tl = extractTimelineCuts(opts.timelinePath, { fps: info.fps || 30 });
    cuts = suppliedCuts(tl.cuts, info);
    cutsSource = `timeline:${tl.kind}`;
  }

  let audioBuf = null;
  const needMediaAudio = !opts.beatsPath && !opts.musicPath;

  if (wantCuts && !cuts) {
    if (!info.hasVideo) {
      return { status: 'INSUFFICIENT_DATA', reason: 'No cuts provided and input has no video stream for cut detection', findings: [] };
    }
    const withAudio = needMediaAudio && info.hasAudio;
    const r = await runAsync([
      ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info', '-i', mediaPath,
      ...(withAudio ? [
        '-filter_complex', '[0:v:0]scale=160:90,scdet=t=10[vout]',
        '-map', '[vout]', '-f', 'null', '-',
        '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1',
      ] : ['-vf', 'scale=160:90,scdet=t=10', '-f', 'null', '-']),
    ]);
    if (r.status === 0 && !/No such filter/i.test(r.stderr)) {
      cuts = parseScdetCuts(r.stderr).map((c) => c.t);
      cutsSource = 'auto_detected_scdet';
      if (withAudio) audioBuf = r.stdoutBuf;
    } else {
      const fbFps = Math.min(30, Math.max(12, Math.round(info.fps || 24)));
      const analyzer = createHardCutAnalyzer(fbFps);
      const fb = await runAsync([
        ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
        '-vf', `fps=${fbFps},scale=240:135`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
      ], { onStdout: analyzer.write });
      if (fb.status !== 0 || analyzer.write.pendingBytes()) {
        return { status: 'INSUFFICIENT_DATA', reason: 'Failed to decode video for cut detection', findings: [] };
      }
      cuts = analyzer.finish();
      cutsSource = 'auto_detected_hard_cuts';
    }
  }

  // Resolve beat grid from beatsPath, musicPath, or mediaPath audio
  let grid = null;
  let beatMap = null;
  let beatSource = 'unknown';
  let onsetsCount = 0;

  if (opts.beatsPath) {
    beatMap = loadBeatMap(opts.beatsPath);
    beatSource = 'beats_file';
    grid = gridFromBeatMap(beatMap, beatSource);
  } else if (opts.musicPath) {
    const decoded = await decodeMonoPcm(opts.musicPath);
    const resolved = resolveBeatGridFromSamples(decoded.samples, {
      bpm: opts.bpm,
      fps: info.fps || 30,
      duration: decoded.duration,
      sourceLabel: 'music_path',
    });
    grid = resolved.grid;
    beatMap = resolved.beatMap;
    beatSource = resolved.beatSource;
    onsetsCount = resolved.onsetsCount ?? 0;
  } else {
    if (!info.hasAudio) {
      return {
        status: 'INSUFFICIENT_DATA',
        reason: 'Input media has no audio stream to reconstruct beat grid',
        cuts_source: cutsSource,
        cuts: cuts ?? [],
        findings: [],
      };
    }
    if (!audioBuf) {
      const audioRun = await runAsync([
        ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
        '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-',
      ]);
      audioBuf = audioRun.status === 0 ? audioRun.stdoutBuf : null;
    }
    if (!audioBuf || audioBuf.length < SR * 2 * 4) {
      return {
        status: 'INSUFFICIENT_DATA',
        reason: 'Audio stream too short or failed to decode',
        cuts_source: cutsSource,
        findings: [],
      };
    }
    const samples = pcmFromF32le(audioBuf);
    const resolved = resolveBeatGridFromSamples(samples, {
      bpm: opts.bpm,
      fps: info.fps || 30,
      duration: info.duration,
    });
    grid = resolved.grid;
    beatMap = resolved.beatMap;
    beatSource = resolved.beatSource;
    onsetsCount = resolved.onsetsCount ?? 0;
  }

  if (!grid) {
    const forcedBeatSource = Boolean(opts.beatsPath || opts.musicPath || (opts.bpm && Number(opts.bpm) > 0));
    if (!forcedBeatSource) {
      return {
        status: 'NO_RHYTHM',
        reason: 'No periodic musical beat detected in audio',
        cuts_source: wantCuts ? cutsSource : null,
        findings: [],
      };
    }
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Could not reconstruct beat grid (only ${onsetsCount} bass onsets detected)`,
      cuts_source: cutsSource,
      findings: [],
    };
  }

  // Extract visual accents if requested and video exists
  let accentScan = null;
  if (wantAccents) {
    accentScan = await extractVisualAccentsAsync(mediaPath, { info });
    if (accentScan.error) {
      return { status: 'INSUFFICIENT_DATA', reason: accentScan.error, findings: [] };
    }
  }

  const cutList = wantCuts && Array.isArray(cuts) ? cuts : [];
  const accentList = wantAccents && accentScan ? accentScan.accents : [];

  const hasEnoughCuts = wantCuts && cutList.length >= 2;
  const hasEnoughAccents = wantAccents && accentList.length >= 2;

  if (eventsMode === 'cuts' && !hasEnoughCuts) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Need >= 2 cuts to evaluate beat alignment (got ${cutList.length})`,
      cuts_source: cutsSource,
      cuts: cutList,
      findings: [],
    };
  }
  if (eventsMode === 'accents' && !hasEnoughAccents) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Need >= 2 visual accents to evaluate beat alignment (got ${accentList.length})`,
      events_mode: eventsMode,
      findings: [],
    };
  }
  if (!hasEnoughCuts && !hasEnoughAccents) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: `Need >= 2 cuts or visual accents to evaluate beat alignment (cuts=${cutList.length}, accents=${accentList.length})`,
      cuts_source: cutsSource,
      cuts: cutList,
      findings: [],
    };
  }

  const findings = [];
  const cutScore = hasEnoughCuts ? scoreBeatAlignment(cutList, grid, tolMs, info.fps || null) : null;
  if (cutScore && (cutScore.medianOffsetMs > tolMs || cutScore.onBeatRatio < 0.7)) {
    findings.push({
      code: 'rhythm.off_beat',
      at: cutScore.worstCuts[0]?.cutSec ?? null,
      message: `Median cut-to-beat offset ${cutScore.medianOffsetMs}ms (tol ${tolMs}ms), on-beat ratio ${Math.round(cutScore.onBeatRatio * 100)}%`,
    });
  }

  const downbeat = hasEnoughCuts && beatMap?.bars?.length
    ? computeDownbeatRatio(cutList, beatMap.bars, tolMs)
    : null;
  if (downbeat && downbeat.onDownbeatRatio < 0.5) {
    findings.push({
      code: 'rhythm.downbeat_ratio',
      at: null,
      message: `Only ${Math.round(downbeat.onDownbeatRatio * 100)}% of cuts (${downbeat.onDownbeatCount}/${downbeat.totalCuts}) land on bar downbeats`,
    });
  }

  const accentScore = hasEnoughAccents
    ? scoreAccentAlignment(accentList, grid, { toleranceMs: tolMs, fps: accentScan?.fps || info.fps || 30 })
    : null;
  if (accentScore && (accentScore.medianOffsetMs > tolMs || accentScore.onBeatRatio < 0.6)) {
    findings.push({
      code: 'rhythm.accent_off_beat',
      at: accentScore.worstAccents[0]?.accentSec ?? null,
      message: `Median visual-accent offset ${accentScore.medianOffsetMs}ms (tol ${tolMs}ms), on-beat ratio ${Math.round(accentScore.onBeatRatio * 100)}% (${accentScore.onBeatCount}/${accentScore.totalAccents})`,
    });
  }

  const dropHit = wantAccents && beatMap?.drop
    ? checkDropHit(accentList, beatMap.drop, grid.period)
    : null;
  if (dropHit && dropHit.checked && !dropHit.hit) {
    findings.push({
      code: 'rhythm.drop_miss',
      at: dropHit.dropSec,
      message: `Musical drop at ${dropHit.dropSec}s missed: no top-10% visual accent within +-1 beat (${Math.round((dropHit.windowSec ?? grid.period) * 1000)}ms)`,
    });
  }

  return {
    status: 'OK',
    bpm: grid.bpm,
    beat_period_sec: Number(grid.period.toFixed(5)),
    beat_phase_sec: Number(grid.phase.toFixed(4)),
    beat_source: beatSource,
    events_mode: eventsMode,
    cuts_source: wantCuts ? cutsSource : null,
    tolerance_ms: tolMs,
    ...(cutScore ?? {
      medianOffsetMs: accentScore?.medianOffsetMs ?? 0,
      p90OffsetMs: accentScore?.p90OffsetMs ?? 0,
      onBeatRatio: accentScore?.onBeatRatio ?? 0,
      onBeatCount: accentScore?.onBeatCount ?? 0,
      totalCuts: cutList.length,
      worstCuts: [],
    }),
    ...(accentScore ? { accents: accentScore } : {}),
    ...(dropHit ? { dropHit } : {}),
    ...(downbeat ? { downbeat } : {}),
    findings,
  };
}
