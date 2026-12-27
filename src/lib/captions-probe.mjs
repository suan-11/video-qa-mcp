// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';
import { parseCaptionsInput } from './captions-formats.mjs';

const SR = 8000;
const HOP = 800; // 100ms per envelope frame

/**
 * Parse `.srt`, `.vtt`, `.ass`/`.ssa`, or JSON subtitle cues preserving 1-based line numbers.
 * @param {string} text
 * @param {string} [ext]
 * @returns {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>}
 */
export function parseSubtitleCues(text, ext = '.srt') {
  return parseCaptionsInput(text, ext).cues;
}

/**
 * Compute 100ms speech-band (300Hz-3400Hz) RMS & dB envelope from 8kHz mono Float32 PCM.
 * @param {Float32Array} samples
 * @param {number} [sr]
 * @param {number} [hop]
 * @returns {Array<{ t: number, rms: number, db: number }>}
 */
export function computeSpeechEnvelope(samples, sr = SR, hop = HOP) {
  if (!(sr > 0) || !Number.isFinite(sr) || !Number.isInteger(hop) || hop < 1) throw new Error('Invalid sample rate or hop size');
  if (!samples || samples.length < hop) return [];
  // 1-pole HPF (~300Hz) & LPF (~3400Hz)
  const dt = 1 / sr;
  const rcHp = 1 / (2 * Math.PI * 300);
  const alphaHp = rcHp / (rcHp + dt);
  const rcLp = 1 / (2 * Math.PI * 3400);
  const alphaLp = dt / (rcLp + dt);

  let prevX = 0;
  let hp = 0;
  let lp = 0;

  /** @type {Array<{ t: number, rms: number, db: number }>} */
  const env = [];
  for (let i = 0; i + hop <= samples.length; i += hop) {
    let sumSq = 0;
    for (let j = 0; j < hop; j++) {
      const x = samples[i + j];
      hp = alphaHp * (hp + x - prevX);
      prevX = x;
      lp += alphaLp * (hp - lp);
      sumSq += lp * lp;
    }
    const rms = Math.sqrt(sumSq / hop);
    const db = rms > 1e-6 ? 20 * Math.log10(rms) : -120;
    env.push({
      t: Number(((i + hop / 2) / sr).toFixed(3)),
      rms: Number(rms.toFixed(6)),
      db: Number(db.toFixed(2)),
    });
  }
  return env;
}

function weightedCharCount(text) {
  let w = 0;
  for (const ch of String(text)) {
    if (/\s/.test(ch)) continue;
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) w += 2.0;
    else w += 1.0;
  }
  return w;
}

/**
 * Analyze subtitle cues against media duration and speech-band envelope.
 * @param {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>} cues
 * @param {Array<{ t: number, rms: number, db: number }> | null} envelope
 * @param {{ duration?: number, minUnsubtitledSec?: number, minSilentCueSec?: number, maxWeightedCps?: number, minCueSec?: number, rawItems?: Array<{ index: number, start: number, end: number, text: string, lineNo: number }> }} [opts]
 */
export function analyzeCaptionsAlignment(cues, envelope, opts = {}) {
  const duration = Number(opts.duration) || 0;
  const minUnsubtitledSec = opts.minUnsubtitledSec ?? 2.0;
  const minSilentCueSec = opts.minSilentCueSec ?? 0.6;
  const maxWeightedCps = opts.maxWeightedCps ?? 25;
  const minCueSec = opts.minCueSec ?? 0.4;
  const rawItems = Array.isArray(opts.rawItems) ? opts.rawItems : cues;

  const findings = [];
  let maxWeightedCpsFound = 0;
  const silentCues = [];
  const unsubtitledSpans = [];

  // Stage 1: raw item timing & EOF checks
  if (!rawItems.some(c => c.text?.trim())) {
    findings.push({ code: 'captions.empty', at: null, message: 'No subtitle text found in the supplied captions' });
  }
  for (let i = 0; i < rawItems.length; i++) {
    const c = rawItems[i];
    if (!Number.isFinite(c.start) || !Number.isFinite(c.end) || c.start < 0 || c.end <= c.start) {
      findings.push({
        code: 'captions.invalid_timing',
        at: Number.isFinite(c.start) ? c.start : null,
        message: `Cue #${c.index} (line ${c.lineNo}) has invalid timing ${c.start}->${c.end}`,
      });
      continue;
    }
    if (i > 0 && Number.isFinite(rawItems[i - 1].start) && c.start < rawItems[i - 1].start) {
      findings.push({
        code: 'captions.invalid_timing',
        at: c.start,
        message: `Cue #${c.index} starts at ${c.start.toFixed(2)}s before previous cue (${rawItems[i - 1].start.toFixed(2)}s)`,
      });
    }
    if (duration > 0 && c.end > duration + 0.25) {
      findings.push({
        code: 'captions.past_eof',
        at: c.end,
        message: `Cue #${c.index} ends at ${c.end.toFixed(2)}s past media duration ${duration.toFixed(2)}s`,
      });
    }
  }

  // Stage 2: grouped cue overlap & reading speed checks
  for (let i = 0; i < cues.length; i++) {
    const c = cues[i];
    if (!Number.isFinite(c.start) || !Number.isFinite(c.end) || c.start < 0 || c.end <= c.start) {
      continue;
    }
    if (i > 0 && Number.isFinite(cues[i - 1].end) && c.start >= cues[i - 1].start && c.start < cues[i - 1].end - 0.02) {
      findings.push({
        code: 'captions.overlap',
        at: c.start,
        message: `Cue #${c.index} (${c.start.toFixed(2)}s) overlaps previous cue ending at ${cues[i - 1].end.toFixed(2)}s`,
      });
    }

    const cueDur = c.end - c.start;
    const cps = weightedCharCount(c.text) / Math.max(0.1, cueDur);
    if (cps > maxWeightedCpsFound) maxWeightedCpsFound = cps;
    if (cueDur < minCueSec || cps > maxWeightedCps) {
      findings.push({
        code: 'captions.cps_too_high',
        at: c.start,
        message: cueDur < minCueSec
          ? `Cue #${c.index} duration ${cueDur.toFixed(2)}s < ${minCueSec}s flash threshold`
          : `Cue #${c.index} reading speed ${cps.toFixed(1)} weighted cps > ${maxWeightedCps}`,
      });
    }
  }

  if (Array.isArray(envelope) && envelope.length > 0) {
    const activeDbs = envelope.map((e) => e.db).filter((db) => db > -70).sort((a, b) => a - b);
    const p85Db = activeDbs.length ? activeDbs[Math.floor(activeDbs.length * 0.85)] : -60;
    const speechThreshDb = Math.max(-42, Math.min(-24, p85Db - 14));

    // Only non-empty, valid cues cover speech. Walk the sorted timeline once.
    const timed = cues.filter(c => c.text?.trim() && Number.isFinite(c.start) && Number.isFinite(c.end) &&
      c.start >= 0 && c.end > c.start).sort((a, b) => a.start - b.start);
    let frame = 0;
    for (const c of timed) {
      if (c.end - c.start < minSilentCueSec) continue;
      while (frame < envelope.length && envelope[frame].t < c.start) frame++;
      let peakDb = -Infinity;
      for (let j = frame; j < envelope.length && envelope[j].t <= c.end; j++) peakDb = Math.max(peakDb, envelope[j].db);
      if (!Number.isFinite(peakDb)) continue;
      if (peakDb < speechThreshDb) {
        silentCues.push({ index: c.index, start: c.start, end: c.end, peakDb: Number(peakDb.toFixed(1)) });
        findings.push({
          code: 'captions.silent_cue',
          at: c.start,
          message: `Cue #${c.index} (${c.start.toFixed(2)}-${c.end.toFixed(2)}s) has silent speech-band audio (peak ${peakDb.toFixed(1)} dB < ${speechThreshDb.toFixed(1)} dB)`,
        });
      }
    }

    // Check unsubtitled sustained speech (0.3s cue boundary grace padding)
    let cueIndex = 0;
    const covered = (t) => {
      while (cueIndex < timed.length && timed[cueIndex].end + 0.3 < t) cueIndex++;
      return cueIndex < timed.length && t >= timed[cueIndex].start - 0.3;
    };
    const frameStep = envelope.length >= 2 ? Math.max(0.05, envelope[1].t - envelope[0].t) : 0.1;
    let spanStart = null;
    let spanEnd = null;
    for (const f of envelope) {
      const hasSpeech = f.db >= speechThreshDb;
      if (hasSpeech && !covered(f.t)) {
        if (spanStart === null) spanStart = f.t;
        spanEnd = f.t + frameStep;
      } else if (spanStart !== null) {
        const spanDur = (spanEnd ?? spanStart) - spanStart;
        if (spanDur >= minUnsubtitledSec) {
          unsubtitledSpans.push({ start: Number(spanStart.toFixed(2)), end: Number((spanEnd ?? spanStart).toFixed(2)), duration: Number(spanDur.toFixed(2)) });
          findings.push({
            code: 'captions.unsubtitled_speech',
            at: Number(spanStart.toFixed(2)),
            message: `Unsubtitled speech ${spanStart.toFixed(2)}-${(spanEnd ?? spanStart).toFixed(2)}s (${spanDur.toFixed(2)}s >= ${minUnsubtitledSec}s)`,
          });
        }
        spanStart = null;
        spanEnd = null;
      }
    }
    if (spanStart !== null) {
      const spanDur = (spanEnd ?? spanStart) - spanStart;
      if (spanDur >= minUnsubtitledSec) {
        unsubtitledSpans.push({ start: Number(spanStart.toFixed(2)), end: Number((spanEnd ?? spanStart).toFixed(2)), duration: Number(spanDur.toFixed(2)) });
        findings.push({
          code: 'captions.unsubtitled_speech',
          at: Number(spanStart.toFixed(2)),
          message: `Unsubtitled speech ${spanStart.toFixed(2)}-${(spanEnd ?? spanStart).toFixed(2)}s (${spanDur.toFixed(2)}s >= ${minUnsubtitledSec}s)`,
        });
      }
    }
  }

  return {
    status: 'OK',
    cue_count: cues.length,
    max_weighted_cps: Number(maxWeightedCpsFound.toFixed(1)),
    silent_cues: silentCues,
    unsubtitled_spans: unsubtitledSpans,
    findings,
  };
}

/**
 * Run caption timing & speech-band alignment probe asynchronously.
 * @param {string} mediaPath
 * @param {string} captionsPath
 * @param {{ minUnsubtitledSec?: number, granularity?: 'auto'|'cue'|'word', fps?: number }} [opts]
 */
export async function runCaptionsProbeAsync(mediaPath, captionsPath, opts = {}) {
  if (!mediaPath || !existsSync(mediaPath)) throw new Error(`Media file not found: ${mediaPath}`);
  if (!captionsPath || !existsSync(captionsPath)) throw new Error(`Captions file not found: ${captionsPath}`);

  const info = await probeMediaInfoAsync(mediaPath);
  const ext = path.extname(captionsPath).toLowerCase();
  const parsed = parseCaptionsInput(readFileSync(captionsPath, 'utf8'), ext, {
    granularity: opts.granularity ?? 'auto',
    fps: opts.fps ?? (info.fps || 30),
  });

  let envelope = null;
  let decodeError = '';
  if (info.hasAudio) {
    const r = await runAsync([
      ...ffmpegArgv(), '-v', 'error', '-xerror', '-i', mediaPath,
      '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-',
    ], { maxBuffer: 1 << 28 });
    if (r.status === 0 && r.stdoutBuf.length >= 4 && r.stdoutBuf.length % 4 === 0) {
      const count = Math.floor(r.stdoutBuf.length / 4);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) samples[i] = r.stdoutBuf.readFloatLE(i * 4);
      envelope = computeSpeechEnvelope(samples, SR, Math.min(HOP, count));
    } else {
      decodeError = r.stderr.trim().slice(-1000) || 'No complete audio samples were decoded';
    }
  }

  const result = analyzeCaptionsAlignment(parsed.cues, envelope, {
    duration: info.duration, minUnsubtitledSec: opts.minUnsubtitledSec, rawItems: parsed.rawItems,
  });
  if (decodeError) {
    result.status = 'DECODE_FAILED';
    result.findings.push({ code: 'decode.corrupt', at: null, message: `Caption audio decoding failed: ${decodeError}` });
  }
  return {
    media_path: mediaPath,
    captions_path: captionsPath,
    has_audio: info.hasAudio,
    detected_format: parsed.format,
    granularity_applied: parsed.granularityApplied,
    raw_item_count: parsed.rawItems.length,
    speech_alignment: envelope ? 'measured' : info.hasAudio ? 'decode_failed' : 'no_audio',
    ...result,
  };
}
