// @ts-check
import { readFileSync } from 'node:fs';
import { assertDistinctOutput, atomicWriteJson, ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

/**
 * Convert little-endian Float32 PCM bytes into a Float32Array.
 * @param {Buffer} buf
 */
export function pcmFromF32le(buf) {
  const count = Math.floor(buf.length / 4);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i++) samples[i] = buf.readFloatLE(i * 4);
  return samples;
}

export const BEATS_PROTOCOL = 'video-qa.beats/1';
const SR = 8000;
const HOP = 80; // 10ms
export const OSE_RATE = SR / HOP;
const MIN_BPM = 70;
const MAX_BPM = 180;
const DROP_MIN_JUMP = 1.5;
const TEMPO_DRIFT_RATIO = 0.03;
const SECTION_WIN_SEC = 8;
const SECTION_HOP_SEC = 2;
const SECTION_PHASE_TOL = 0.12; // fraction of a beat period
const MIN_SALIENCE = 1.8;
const MIN_PERIODICITY = 0.13;

/**
 * Decode the first audio stream of any media file into 8kHz mono Float32 PCM.
 * @param {string} mediaPath
 */
export async function decodeMonoPcm(mediaPath) {
  const info = await probeMediaInfoAsync(mediaPath);
  if (!info.hasAudio) throw new Error(`No audio stream in ${mediaPath}`);
  const r = await runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', mediaPath,
    '-map', '0:a:0', '-ac', '1', '-ar', String(SR), '-f', 'f32le', 'pipe:1',
  ], { maxBuffer: 1 << 30 });
  if (r.status !== 0) {
    throw new Error(`Failed to decode audio: ${(r.stderr || '').trim().split(/\r?\n/).slice(-2).join('; ')}`);
  }
  return { samples: pcmFromF32le(r.stdoutBuf), duration: info.duration };
}

/** @param {ArrayLike<number>} arr @param {number} q */
function quantile(arr, q) {
  const s = Array.from(arr).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * q))] : 0;
}

/**
 * Multi-band onset strength envelope at 100 frames/s.
 * Low band (kick/bass), high band (hats/claps/plucks) and full band log-energy flux,
 * each normalized by its 95th percentile, summed, then locally detrended.
 * @param {Float32Array} samples
 */
export function onsetStrengthEnvelope(samples) {
  const n = Math.floor(samples.length / HOP);
  const low = new Float64Array(n);
  const high = new Float64Array(n);
  const full = new Float64Array(n);
  let lp = 0;
  let prev = 0;
  for (let f = 0; f < n; f++) {
    let sl = 0;
    let sh = 0;
    let sf = 0;
    for (let j = 0; j < HOP; j++) {
      const v = samples[f * HOP + j];
      lp += (v - lp) * 0.05;
      const hp = v - prev;
      prev = v;
      sl += lp * lp;
      sh += hp * hp;
      sf += v * v;
    }
    low[f] = Math.sqrt(sl / HOP);
    high[f] = Math.sqrt(sh / HOP);
    full[f] = Math.sqrt(sf / HOP);
  }
  const logFlux = (band) => {
    let max = 0;
    for (const v of band) if (v > max) max = v;
    const floor = Math.max(1e-7, max * 1e-3);
    const out = new Float64Array(band.length);
    for (let i = 1; i < band.length; i++) {
      const rawDiff = Math.log(band[i] + floor) - Math.log(band[i - 1] + floor);
      out[i] = Math.max(0, rawDiff - 0.02);
    }
    const p95 = Math.max(quantile(out, 0.95), 0.05);
    for (let i = 0; i < out.length; i++) out[i] = Math.min(3, out[i] / p95);
    return out;
  };
  const lowFlux = logFlux(low);
  const highFlux = logFlux(high);
  const fullFlux = logFlux(full);
  const raw = new Float64Array(n);
  for (let i = 0; i < n; i++) raw[i] = lowFlux[i] + highFlux[i] + 0.5 * fullFlux[i];
  // Detrend with a +-0.2s moving average and half-wave rectify.
  const ose = new Float64Array(n);
  const W = 20;
  let acc = 0;
  for (let i = 0; i < Math.min(n, W); i++) acc += raw[i];
  for (let i = 0; i < n; i++) {
    const addIdx = i + W;
    const remIdx = i - W - 1;
    if (addIdx < n) acc += raw[addIdx];
    if (remIdx >= 0) acc -= raw[remIdx];
    const count = Math.min(n - 1, i + W) - Math.max(0, i - W) + 1;
    ose[i] = Math.max(0, raw[i] - acc / count);
  }
  return { ose, low, full, lowFlux };
}

/**
 * Triangular-kernel weighted max of an envelope around t (seconds),
 * so phase locks to the exact onset peak rather than drifting to the edge of the tolerance window.
 * @param {Float64Array} env
 * @param {number} t
 * @param {number} [tolSec]
 */
function envPeakAt(env, t, tolSec = 0.025) {
  const a = Math.max(0, Math.floor((t - tolSec) * OSE_RATE));
  const b = Math.min(env.length - 1, Math.ceil((t + tolSec) * OSE_RATE));
  let m = 0;
  for (let i = a; i <= b; i++) {
    const dt = Math.abs(i / OSE_RATE - t);
    const w = 1 - dt / (tolSec + 1e-9);
    if (w <= 0) continue;
    const v = env[i] * w;
    if (v > m) m = v;
  }
  return m;
}

/**
 * Estimate tempo by comb-weighted autocorrelation of the onset envelope with a mild 120 BPM log prior.
 * @param {Float64Array} ose
 * @param {{ minBpm?: number, maxBpm?: number, centerBpm?: number, octaveWidth?: number }} [opts]
 * @returns {{ bpm: number, period: number, score: number } | null}
 */
export function estimateTempo(ose, opts = {}) {
  const minBpm = opts.minBpm ?? MIN_BPM;
  const maxBpm = opts.maxBpm ?? MAX_BPM;
  const center = opts.centerBpm ?? 120;
  const width = opts.octaveWidth ?? 1.0;
  const n = ose.length;
  const maxLag = Math.min(n - 2, Math.ceil(((OSE_RATE * 60) / minBpm) * 4) + 2);
  if (maxLag < Math.ceil((OSE_RATE * 60) / minBpm) + 2) return null;
  const ac = new Float64Array(maxLag + 2);
  for (let L = 1; L <= maxLag + 1 && L < n; L++) {
    let s = 0;
    for (let i = 0; i + L < n; i++) s += ose[i] * ose[i + L];
    ac[L] = s / (n - L);
  }
  const acAt = (x) => {
    if (x < 1 || x >= maxLag + 1) return 0;
    const i = Math.floor(x);
    const f = x - i;
    return ac[i] * (1 - f) + ac[i + 1] * f;
  };
  let best = null;
  for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += 0.05) {
    const P = (OSE_RATE * 60) / bpm;
    const comb = acAt(P) + 0.5 * acAt(2 * P) + 0.25 * acAt(4 * P) + 0.5 * acAt(P / 2);
    const prior = Math.exp(-0.5 * (Math.log2(bpm / center) / width) ** 2);
    const score = comb * prior;
    if (!best || score > best.score) best = { bpm, score };
  }
  if (!best || !(best.score > 0)) return null;
  const bpm = Math.round(best.bpm * 100) / 100;
  return { bpm, period: 60 / bpm, score: best.score };
}

/**
 * Best beat phase in [0, period) maximizing onset energy on the grid inside [from, to).
 * @param {Float64Array} ose
 * @param {number} period
 * @param {number} from
 * @param {number} to
 */
export function bestPhase(ose, period, from, to) {
  let best = { phase: 0, score: -1 };
  for (let phi = 0; phi < period; phi += 0.005) {
    let s = 0;
    let c = 0;
    const k0 = Math.ceil((from - phi) / period);
    for (let t = phi + k0 * period; t < to; t += period) {
      s += envPeakAt(ose, t);
      c++;
    }
    const score = c ? s / c : 0;
    if (score > best.score) best = { phase: phi, score };
  }
  return best;
}

/** @param {number} a @param {number} b @param {number} period */
function phaseDistance(a, b, period) {
  const d = (((a - b) % period) + period) % period;
  return Math.min(d, period - d);
}

/**
 * Segment the timeline into sections with constant tempo but independent beat phase
 * (music edits / act changes often reset the phase).
 * @param {Float64Array} ose
 * @param {number} period
 * @param {number} duration
 */
export function detectPhaseSections(ose, period, duration) {
  if (duration < SECTION_WIN_SEC * 1.5) {
    const g = bestPhase(ose, period, 0, duration);
    return [{ from: 0, to: duration, phase: g.phase }];
  }
  /** @type {Array<{ c: number, phase: number }>} */
  const wins = [];
  for (let c = SECTION_WIN_SEC / 2; c <= duration - SECTION_WIN_SEC / 2 + 1e-9; c += SECTION_HOP_SEC) {
    wins.push({ c, phase: bestPhase(ose, period, c - SECTION_WIN_SEC / 2, c + SECTION_WIN_SEC / 2).phase });
  }
  const tol = SECTION_PHASE_TOL * period;
  /** @type {Array<{ phase: number, first: number, last: number }>} */
  const groups = [{ phase: wins[0].phase, first: 0, last: 0 }];
  for (let i = 1; i < wins.length; i++) {
    const cur = groups[groups.length - 1];
    if (phaseDistance(wins[i].phase, cur.phase, period) <= tol) {
      cur.last = i;
      continue;
    }
    // A new phase must persist for at least two consecutive windows.
    const next = wins[i + 1];
    if (next && phaseDistance(next.phase, wins[i].phase, period) <= tol) {
      groups.push({ phase: wins[i].phase, first: i, last: i });
    }
  }
  // Merge groups that returned to an earlier phase (separated only by noise).
  const merged = [];
  for (const g of groups) {
    const prev = merged[merged.length - 1];
    if (prev && phaseDistance(prev.phase, g.phase, period) <= tol) prev.last = g.last;
    else merged.push({ ...g });
  }

  const beatScore = (phase, a, b) => {
    let s = 0;
    const k0 = Math.ceil((a - phase) / period);
    for (let t = phase + k0 * period; t < b; t += period) s += envPeakAt(ose, t);
    return s;
  };
  /** @type {Array<{ from: number, to: number, phase: number }>} */
  const sections = [];
  let from = 0;
  for (let gi = 0; gi < merged.length; gi++) {
    const g = merged[gi];
    let to = duration;
    const nxt = merged[gi + 1];
    if (nxt) {
      const cA = wins[g.last].c;
      const cB = wins[nxt.first].c;
      let bestB = (cA + cB) / 2;
      let bestS = -Infinity;
      for (let b = cA; b <= cB; b += 0.01) {
        const s = beatScore(g.phase, cA, b) + beatScore(nxt.phase, b, cB);
        if (s > bestS) { bestS = s; bestB = b; }
      }
      to = bestB;
    }
    sections.push({ from, to, phase: g.phase });
    from = to;
  }
  // Refine each section phase on its own span.
  for (const s of sections) s.phase = bestPhase(ose, period, s.from, s.to).phase;
  return sections;
}

/**
 * Zero-mean harmonic Pearson autocorrelation of the onset envelope at 1x, 2x, 4x beat period.
 * Distinguishes true periodic rhythm from random noise and irregular voiceover.
 * @param {Float64Array} ose
 * @param {number} period
 */
function tempoPeriodicity(ose, period) {
  const n = ose.length;
  if (n < 20 || !(period > 0)) return 0;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += ose[i];
  mean /= n;
  let v0 = 0;
  for (let i = 0; i < n; i++) v0 += (ose[i] - mean) ** 2;
  v0 /= n;
  if (v0 <= 1e-12) return 0;
  const P = period * OSE_RATE;
  let num = 0;
  let den = 0;
  for (const [mult, weight] of [[1, 1.0], [2, 0.5], [4, 0.25]]) {
    const L = Math.round(P * mult);
    if (L < 1 || n - L < Math.max(20, Math.floor(n * 0.2))) continue;
    let s = 0;
    for (let i = 0; i + L < n; i++) s += (ose[i] - mean) * (ose[i + L] - mean);
    num += weight * ((s / (n - L)) / v0);
    den += weight;
  }
  return den > 0 ? Math.max(0, num / den) : 0;
}

const r3 = (x) => Number(x.toFixed(3));

/**
 * Build a pre-render beat map (beats, downbeats, bars, phrases, drop) from 8kHz mono PCM.
 * @param {Float32Array} samples
 * @param {{ fps?: number, beatsPerBar?: number, phraseBars?: number, bpm?: number, source?: string, duration?: number }} [opts]
 */
export function buildBeatMap(samples, opts = {}) {
  const fps = opts.fps && opts.fps > 0 ? Number(opts.fps) : 30;
  const beatsPerBar = Math.max(1, Math.round(opts.beatsPerBar ?? 4));
  const phraseBars = Math.max(1, Math.round(opts.phraseBars ?? 8));
  const duration = opts.duration && opts.duration > 0 ? Math.min(opts.duration, samples.length / SR) : samples.length / SR;
  const { ose, low, full, lowFlux } = onsetStrengthEnvelope(samples);
  /** @type {string[]} */
  const warnings = [];

  let tempo;
  let beatSource = 'onset_autocorrelation';
  if (opts.bpm && Number(opts.bpm) > 0) {
    tempo = { bpm: Number(opts.bpm), period: 60 / Number(opts.bpm), score: 0 };
    beatSource = 'user_bpm';
  } else {
    tempo = estimateTempo(ose);
  }
  if (!tempo || duration < 4) {
    return { status: 'INSUFFICIENT_DATA', reason: 'Could not estimate tempo (audio too short or without rhythmic onsets)' };
  }
  const { period } = tempo;

  // Phase envelope favors low-band kicks over off-beat hi-hats to avoid half-beat flips.
  const phaseEnv = new Float64Array(ose.length);
  for (let i = 0; i < ose.length; i++) phaseEnv[i] = ose[i] + 1.2 * lowFlux[i];
  const sections = detectPhaseSections(phaseEnv, period, duration);

  // Tempo drift: re-estimate tempo per third near the global tempo (octave-folded).
  if (beatSource !== 'user_bpm' && duration >= 30) {
    for (let s = 0; s < 3; s++) {
      const a = Math.floor(((duration * s) / 3) * OSE_RATE);
      const b = Math.floor(((duration * (s + 1)) / 3) * OSE_RATE);
      const local = estimateTempo(ose.subarray(a, b), { centerBpm: tempo.bpm, octaveWidth: 0.3 });
      if (!local) continue;
      let ratio = local.bpm / tempo.bpm;
      while (ratio > 1.4) ratio /= 2;
      while (ratio < 0.7) ratio *= 2;
      if (Math.abs(ratio - 1) > TEMPO_DRIFT_RATIO) { warnings.push('tempo_drift'); break; }
    }
  }

  // Beats per section, downbeat per section, global bar numbering.
  let lowFluxMax = 1e-9;
  let lowMax = 1e-9;
  let fullMax = 1e-9;
  /** @type {Array<{ i: number, t: number, frame: number, bar: number, beatInBar: number, strength: number, section: number }>} */
  const beats = [];
  let barCounter = 0;
  let peakSum = 0;
  // Avoid passing one argument per 10 ms sample to Math.max on long tracks.
  // Compute a matched-window null baseline using the same +-25ms envPeakAt kernel as beats.
  for (let i = 0; i < ose.length; i++) {
    peakSum += envPeakAt(ose, i / OSE_RATE);
    lowFluxMax = Math.max(lowFluxMax, lowFlux[i]);
    lowMax = Math.max(lowMax, low[i]);
    fullMax = Math.max(fullMax, full[i]);
  }
  const peakMean = peakSum / Math.max(1, ose.length);
  let beatOse = 0;
  let downbeatOffset = 0;
  sections.forEach((sec, si) => {
    const k0 = Math.ceil((sec.from - sec.phase) / period - 1e-9);
    const local = [];
    for (let t = sec.phase + k0 * period; t < sec.to - 1e-9; t += period) {
      if (t < 0) continue;
      local.push({ t, low: envPeakAt(lowFlux, t), on: envPeakAt(ose, t) });
    }
    if (!local.length) return;
    const acc = new Array(beatsPerBar).fill(0);
    const cnt = new Array(beatsPerBar).fill(0);
    local.forEach((b, li) => { acc[li % beatsPerBar] += b.low; cnt[li % beatsPerBar]++; });
    let off = 0;
    for (let r = 1; r < beatsPerBar; r++) if (acc[r] / Math.max(1, cnt[r]) > acc[off] / Math.max(1, cnt[off])) off = r;
    if (si === 0) downbeatOffset = off;
    let lastBar = barCounter - 1;
    local.forEach((b, li) => {
      const rel = li - off;
      const bar = rel < 0 ? barCounter - 1 : barCounter + Math.floor(rel / beatsPerBar);
      const beatInBar = ((rel % beatsPerBar) + beatsPerBar) % beatsPerBar;
      lastBar = Math.max(lastBar, bar);
      beatOse += b.on;
      beats.push({ i: beats.length, t: b.t, frame: Math.round(b.t * fps), bar, beatInBar, strength: b.low / lowFluxMax, section: si });
    });
    barCounter = lastBar + 1;
  });
  if (beats.length < beatsPerBar * 2) {
    return { status: 'INSUFFICIENT_DATA', reason: `Audio too short for bar analysis (${beats.length} beats)` };
  }
  const beatSalience = peakMean > 0 ? beatOse / beats.length / peakMean : 0;
  const beatPeriodicity = tempoPeriodicity(ose, period);
  if (beatSalience < MIN_SALIENCE || beatPeriodicity < MIN_PERIODICITY) warnings.push('weak_grid');

  // Bars and energy (mix of low-band and full-band RMS).
  const energyAt = (a, b) => {
    const i0 = Math.max(0, Math.floor(a * OSE_RATE));
    const i1 = Math.min(full.length, Math.ceil(b * OSE_RATE));
    if (i1 <= i0) return 0;
    let s = 0;
    for (let i = i0; i < i1; i++) s += 0.5 * (low[i] / lowMax) + 0.5 * (full[i] / fullMax);
    return s / (i1 - i0);
  };
  const downbeats = beats.filter((b) => b.beatInBar === 0 && b.bar >= 0);
  const bars = downbeats.map((d, idx) => {
    const end = Math.min(duration, downbeats[idx + 1]?.t ?? d.t + period * beatsPerBar);
    return { bar: d.bar, t: d.t, frame: d.frame, section: d.section, energy: energyAt(d.t, end) };
  });

  /** @type {Array<{ index: number, startBar: number, t: number, frame: number, energy: number }>} */
  const phrases = [];
  for (let p = 0; p * phraseBars < bars.length; p++) {
    const slice = bars.slice(p * phraseBars, (p + 1) * phraseBars);
    phrases.push({ index: p, startBar: slice[0].bar, t: slice[0].t, frame: slice[0].frame, energy: slice.reduce((s, b) => s + b.energy, 0) / slice.length });
  }

  // Drop: bar boundary with the largest after/before energy jump (up to 4 bars each side).
  // Floor `before` and require `after` to reach a meaningful share of track energy so
  // quiet intro fade-ins (e.g. 1e-5 -> 0.05) never beat the real musical drop.
  let drop = null;
  let best = null;
  const barEnergies = bars.map((x) => x.energy);
  let maxBarEnergy = 0;
  for (const e of barEnergies) if (e > maxBarEnergy) maxBarEnergy = e;
  const trackRef = Math.max(quantile(barEnergies, 0.75), maxBarEnergy * 0.5);
  const trackFloor = Math.max(1e-6, trackRef * 0.2);
  const minAfter = trackRef * 0.6;
  if (trackRef > 1e-6) {
    for (let b = 1; b < bars.length; b++) {
      const span = Math.min(4, b, bars.length - b);
      const before = bars.slice(b - span, b).reduce((s, x) => s + x.energy, 0) / span;
      const after = bars.slice(b, b + span).reduce((s, x) => s + x.energy, 0) / span;
      if (after < minAfter) continue;
      const jump = after / Math.max(trackFloor, before);
      if (!best || jump > best.jump) best = { b, jump };
    }
  }
  if (best && best.jump >= DROP_MIN_JUMP) {
    const bar = bars[best.b];
    drop = { t: r3(bar.t), frame: bar.frame, bar: bar.bar, energyJump: Number(best.jump.toFixed(2)) };
  } else {
    warnings.push('no_drop');
  }

  return {
    status: 'OK',
    protocol: BEATS_PROTOCOL,
    source: opts.source ?? null,
    duration: r3(duration),
    bpm: tempo.bpm,
    period: Number(period.toFixed(5)),
    phase: Number(sections[0].phase.toFixed(4)),
    fps,
    beatsPerBar,
    phraseBars,
    downbeatOffset,
    beatSource,
    beatSalience: Number(beatSalience.toFixed(2)),
    beatPeriodicity: Number(beatPeriodicity.toFixed(3)),
    sections: sections.map((s) => ({ from: r3(s.from), to: r3(s.to), phase: Number(s.phase.toFixed(4)) })),
    beats: beats.map((b) => ({ ...b, t: r3(b.t), strength: Number(b.strength.toFixed(3)) })),
    bars: bars.map((b) => ({ ...b, t: r3(b.t), energy: Number(b.energy.toFixed(3)) })),
    phrases: phrases.map((p) => ({ ...p, t: r3(p.t), energy: Number(p.energy.toFixed(3)) })),
    drop,
    warnings,
  };
}

/**
 * Decode a media file and build its beat map; optionally write beats.json.
 * @param {string} mediaPath
 * @param {{ fps?: number, beatsPerBar?: number, phraseBars?: number, bpm?: number, outputPath?: string }} [opts]
 */
export async function runBeatMapAsync(mediaPath, opts = {}) {
  if (opts.outputPath) assertDistinctOutput(opts.outputPath, [mediaPath]);
  const { samples, duration } = await decodeMonoPcm(mediaPath);
  const map = buildBeatMap(samples, { ...opts, duration, source: mediaPath });
  if (map.status === 'OK' && opts.outputPath) {
    await atomicWriteJson(opts.outputPath, map);
    return { ...map, output_path: opts.outputPath };
  }
  return map;
}

/**
 * Load and validate a beats.json file produced by `beat_map`.
 * @param {string} filePath
 */
export function loadBeatMap(filePath) {
  const doc = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  if (!doc || doc.protocol !== BEATS_PROTOCOL) {
    throw new Error(`Not a ${BEATS_PROTOCOL} beats file: ${filePath}`);
  }
  const invalid = (field) => { throw new Error(`Invalid beats file (${field}): ${filePath}`); };
  const validTime = (t) => Number.isFinite(t) && t >= 0;
  if (doc.status !== undefined && doc.status !== 'OK') invalid('status');
  // The exporter rounds the period to five decimal places.
  if (!Number.isFinite(doc.bpm) || doc.bpm <= 0 || !Number.isFinite(doc.period) || doc.period <= 0 ||
      Math.abs(doc.period - 60 / doc.bpm) > 0.000005 + Number.EPSILON || !validTime(doc.phase)) {
    invalid('bpm/period/phase');
  }
  if (!Array.isArray(doc.beats) || !doc.beats.length || doc.beats.some((beat, i) =>
    !validTime(beat?.t) || (i > 0 && beat.t < doc.beats[i - 1].t))) invalid('beats');
  // Older maps may omit bars. Never coerce a malformed downbeat to a time.
  if (doc.bars !== undefined && (!Array.isArray(doc.bars) || doc.bars.some((bar, i) =>
    !validTime(bar?.t) || (i > 0 && bar.t <= doc.bars[i - 1].t)))) invalid('bars');
  if (doc.sections != null && (!Array.isArray(doc.sections) || doc.sections.some((section, i) =>
    !validTime(section?.from) || !validTime(section.to) || section.to <= section.from ||
    !validTime(section.phase) || (i > 0 && section.from < doc.sections[i - 1].to)))) invalid('sections');
  if (doc.drop != null && !validTime(doc.drop.t)) invalid('drop');
  return doc;
}

/**
 * Extract the beat grid shape used by rhythm scoring (supports per-section phases).
 * @param {{ bpm: number, period: number, phase: number, sections?: Array<{ from: number, to: number, phase: number }> }} map
 * @param {string} source
 */
export function gridFromBeatMap(map, source) {
  return { bpm: map.bpm, period: map.period, phase: map.phase, sections: map.sections ?? null, source };
}
