// @ts-check
import { createFrameReader, ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';
import { pcmFromF32le } from './beat-map.mjs';

export const ATTN_W = 160;
export const ATTN_H = 90;
export const ATTN_FPS = 4;
const AUDIO_SR = 8000;
const AUDIO_HOP = 80; // 10ms

const r1 = (x) => Number(x.toFixed(1));
const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

/** @param {number[]} arr @param {number} q */
function percentile(arr, q) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * q)))];
}

/**
 * Compute per-second audio RMS (dB), speech-band activity (300-3400Hz), and 10ms transient spikes.
 * @param {Float32Array} samples
 * @param {number} secCount
 */
function analyzeAudioSignals(samples, secCount) {
  const rmsDb = new Array(secCount).fill(-90);
  const speechScore = new Array(secCount).fill(0);
  const transScore = new Array(secCount).fill(0);

  const envN = Math.floor(samples.length / AUDIO_HOP);
  const fullEnv = new Float64Array(envN);
  const speechEnv = new Float64Array(envN);
  let hp = 0;
  let lp = 0;
  let prev = 0;
  for (let f = 0; f < envN; f++) {
    let sf = 0;
    let ss = 0;
    for (let j = 0; j < AUDIO_HOP; j++) {
      const v = samples[f * AUDIO_HOP + j];
      // Simple 300-3400Hz speech-band approximation at 8kHz SR
      hp = 0.78 * (hp + v - prev);
      prev = v;
      lp += (hp - lp) * 0.75;
      sf += v * v;
      ss += lp * lp;
    }
    fullEnv[f] = Math.sqrt(sf / AUDIO_HOP);
    speechEnv[f] = Math.sqrt(ss / AUDIO_HOP);
  }

  // Smooth 30ms full-band envelope to suppress 10ms window-beating ripple on steady tones/pads
  const smoothEnv = new Float64Array(envN);
  for (let i = 0; i < envN; i++) {
    let sum = 0;
    let cnt = 0;
    for (let k = Math.max(0, i - 1); k <= Math.min(envN - 1, i + 1); k++) {
      sum += fullEnv[k];
      cnt++;
    }
    smoothEnv[i] = cnt ? sum / cnt : 0;
  }

  const flux = new Float64Array(envN);
  for (let i = 1; i < envN; i++) flux[i] = Math.max(0, smoothEnv[i] - smoothEnv[i - 1]);
  const fluxArr = Array.from(flux);
  const fluxMed = percentile(fluxArr, 0.5);
  const fluxP95 = Math.max(1e-5, percentile(fluxArr, 0.95));
  const fullP90 = Math.max(1e-4, percentile(Array.from(smoothEnv), 0.9));
  const transientThr = Math.max(fluxMed * 2.5, fluxP95 * 0.45, fullP90 * 0.12, 0.005);
  const fluxRef = Math.max(fluxP95 - fluxMed, fullP90 * 0.15, 0.01);

  /** @type {number[]} */
  const transientTimes = [];
  for (let i = 1; i < envN - 1; i++) {
    if (flux[i] >= transientThr && flux[i] >= flux[i - 1] && flux[i] >= flux[i + 1]) {
      const t = (i * AUDIO_HOP) / AUDIO_SR;
      if (!transientTimes.length || t - transientTimes[transientTimes.length - 1] >= 0.08) {
        transientTimes.push(t);
      }
    }
  }

  const hopsPerSec = AUDIO_SR / AUDIO_HOP; // 100
  const speechP90 = Math.max(1e-4, percentile(Array.from(speechEnv), 0.9));
  for (let s = 0; s < secCount; s++) {
    const a = s * hopsPerSec;
    const b = Math.min(envN, (s + 1) * hopsPerSec);
    const len = b - a;
    if (len <= 0) continue;
    let sq = 0;
    let sp = 0;
    let spSq = 0;
    let flMax = 0;
    for (let i = a; i < b; i++) {
      sq += fullEnv[i] * fullEnv[i];
      sp += speechEnv[i];
      spSq += speechEnv[i] * speechEnv[i];
      if (flux[i] > flMax) flMax = flux[i];
    }
    const rms = Math.sqrt(sq / len);
    rmsDb[s] = rms > 1e-6 ? r1(20 * Math.log10(rms)) : -90;
    const spMean = sp / len;
    const spRms = Math.sqrt(spSq / len);
    const spStd = Math.sqrt(Math.max(0, spSq / len - spMean * spMean));
    const spCv = spMean > 1e-6 ? spStd / spMean : 0;

    // Require syllabic 3-8Hz envelope modulation so steady tones/pads/noise do not register as speech.
    let modDepth = 0;
    if (spMean > 1e-6 && len >= 25) {
      let modPow = 0;
      for (let hz = 3; hz <= 8; hz++) {
        let re = 0;
        let im = 0;
        const w = (2 * Math.PI * hz) / hopsPerSec;
        for (let i = 0; i < len; i++) {
          const x = speechEnv[a + i] - spMean;
          re += x * Math.cos(w * i);
          im -= x * Math.sin(w * i);
        }
        modPow += (2 / len) * (re * re + im * im);
      }
      modDepth = Math.sqrt(modPow / len) / spMean;
    }
    const modFactor =
      Math.min(1, Math.max(0, (modDepth - 0.18) / 0.32)) *
      Math.min(1, Math.max(0, (spCv - 0.20) / 0.30));

    speechScore[s] = spMean > 0.008 && modFactor > 0
      ? Math.min(100, Math.round((spRms / speechP90) * 100 * modFactor))
      : 0;
    transScore[s] = Math.min(100, Math.round((Math.max(0, flMax - fluxMed) / fluxRef) * 85));
  }

  const audibleDbs = rmsDb.filter((d) => d > -55);
  const dynamicRangeDb = audibleDbs.length >= 2
    ? r1(percentile(audibleDbs, 0.9) - percentile(audibleDbs, 0.1))
    : 0;
  let peakSec = 0;
  for (let s = 1; s < secCount; s++) if (rmsDb[s] > rmsDb[peakSec]) peakSec = s;

  return { rmsDb, speechScore, transScore, transientTimes, dynamicRangeDb, peakSec };
}

/**
 * Pure buffer analyzer for per-second attention/retention prediction, valley detection,
 * dead-tail ending check, audio dynamics + SFX coverage, and whole-video color telemetry.
 * @param {Buffer|Uint8Array} rgbBuf
 * @param {{
 *   w?: number,
 *   h?: number,
 *   fps?: number,
 *   audioSamples?: Float32Array | null,
 *   hasAudio?: boolean,
 *   maxValleySec?: number,
 *   valleyAttentionThr?: number,
 *   maxDeadTailSec?: number,
 *   darkFrameRatioMax?: number,
 * }} [opts]
 */
export function analyzeAttentionBuffers(rgbBuf, opts = {}) {
  const analyzer = createAttentionAnalyzer(opts);
  analyzer.write(rgbBuf);
  return analyzer.finish();
}

/** @param {Parameters<typeof analyzeAttentionBuffers>[1] & { videoDuration?: number }} [opts] */
export function createAttentionAnalyzer(opts = {}) {
  const w = opts.w ?? ATTN_W;
  const h = opts.h ?? ATTN_H;
  const pxCount = w * h;
  // Reuse one grayscale frame. Only compact statistics are needed for scoring.
  const gray = new Uint8Array(pxCount);
  /** @type {Float32Array[]} */
  const hists = [];
  const frameDiff = [];
  const frameLuma = [];
  const frameSat = [];
  const frameColor = [];
  let darkFrames = 0;

  const write = createFrameReader(pxCount * 3, rgb => {
    const i = hists.length;
    let dsum = 0;
    const hist = new Float32Array(24); // 8 bins each for R, G, B
    let lSum = 0;
    let sSum = 0;
    let rgSum = 0;
    let ybSum = 0;
    let rgSq = 0;
    let ybSq = 0;

    for (let p = 0; p < pxCount; p++) {
      const r = rgb[p * 3];
      const g = rgb[p * 3 + 1];
      const b = rgb[p * 3 + 2];
      const y = (77 * r + 150 * g + 29 * b) >> 8;
      dsum += Math.abs(y - gray[p]);
      gray[p] = y;
      lSum += y;
      const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
      const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
      sSum += (mx - mn) / 255;

      const rg = r - g;
      const yb = 0.5 * (r + g) - b;
      rgSum += rg;
      ybSum += yb;
      rgSq += rg * rg;
      ybSq += yb * yb;

      hist[r >> 5]++;
      hist[8 + (g >> 5)]++;
      hist[16 + (b >> 5)]++;
    }
    for (let k = 0; k < 24; k++) hist[k] /= pxCount;
    frameDiff[i] = i ? dsum / pxCount : 0;
    hists[i] = hist;
    const yAvg = lSum / pxCount;
    frameLuma[i] = yAvg;
    frameSat[i] = sSum / pxCount;
    if (yAvg < 45) darkFrames++;

    const rgM = rgSum / pxCount;
    const ybM = ybSum / pxCount;
    const rgS = Math.sqrt(Math.max(0, rgSq / pxCount - rgM * rgM));
    const ybS = Math.sqrt(Math.max(0, ybSq / pxCount - ybM * ybM));
    frameColor[i] = Math.sqrt(rgS * rgS + ybS * ybS) + 0.3 * Math.sqrt(rgM * rgM + ybM * ybM);
  });
  return {
    write,
    get frameCount() { return hists.length; },
    finish: (audioSamples = opts.audioSamples) => summarizeAttention(
      { hists, frameDiff, frameLuma, frameSat, frameColor, darkFrames }, { ...opts, audioSamples },
    ),
  };
}

function summarizeAttention({ hists, frameDiff, frameLuma, frameSat, frameColor, darkFrames }, opts) {
  const n = hists.length;
  if (n < 2) {
    return { ok: false, reason: 'INSUFFICIENT_FRAMES', frames: n, curve: [], findings: [] };
  }
  const fps = opts.fps ?? ATTN_FPS;
  const maxValleySec = opts.maxValleySec ?? 2.0;
  const valleyAttentionThr = opts.valleyAttentionThr ?? 24;
  const maxDeadTailSec = opts.maxDeadTailSec ?? 1.5;
  const darkFrameRatioMax = opts.darkFrameRatioMax ?? 0.60;
  // The final sample can cover less than one frame period. Never extend the
  // curve beyond decoded samples when metadata includes a longer audio tail.
  const duration = opts.videoDuration > (n - 1) / fps ? Math.min(opts.videoDuration, n / fps) : n / fps;
  const secCount = Math.ceil(duration);

  // Coarse visual accent peaks (for SFX coverage check)
  const diffMed = percentile(frameDiff.slice(1), 0.5);
  const accentThr = Math.max(7.5, diffMed * 2.5);
  /** @type {number[]} */
  const visualAccentTimes = [];
  for (let i = 1; i < n; i++) {
    const leftOk = i === 1 || frameDiff[i] >= frameDiff[i - 1];
    const rightOk = i === n - 1 || frameDiff[i] >= frameDiff[i + 1];
    if (frameDiff[i] >= accentThr && leftOk && rightOk) {
      const t = i / fps;
      if (!visualAccentTimes.length || t - visualAccentTimes[visualAccentTimes.length - 1] >= 0.4) {
        visualAccentTimes.push(t);
      }
    }
  }

  // Audio signals
  const hasAudio = Boolean(opts.hasAudio && opts.audioSamples && opts.audioSamples.length > 0);
  const audioSig = hasAudio && opts.audioSamples
    ? analyzeAudioSignals(opts.audioSamples, secCount)
    : null;
  const hasSpeech = Boolean(audioSig && audioSig.speechScore.filter((v) => v >= 35).length >= Math.max(2, secCount * 0.15));

  // Build per-second curve
  /** @type {Array<{ sec: number, attention: number, motion: number, novelty: number, audio: number, speech: number, luma: number, saturation: number, stimulus: boolean }>} */
  const curve = [];
  const audioMinDb = audioSig ? Math.min(-45, percentile(audioSig.rmsDb, 0.1)) : -60;
  const audioMaxDb = audioSig ? Math.max(audioMinDb + 10, percentile(audioSig.rmsDb, 0.95)) : -10;

  for (let s = 0; s < secCount; s++) {
    const f0 = Math.min(n - 1, Math.floor(s * fps));
    const f1 = Math.min(n, Math.max(f0 + 1, Math.floor((s + 1) * fps)));
    let maxD = 0;
    let sumD = 0;
    let sumL = 0;
    let sumS = 0;
    for (let i = f0; i < f1; i++) {
      if (frameDiff[i] > maxD) maxD = frameDiff[i];
      sumD += frameDiff[i];
      sumL += frameLuma[i];
      sumS += frameSat[i];
    }
    const cnt = f1 - f0;
    const meanD = sumD / cnt;
    const motion = Math.min(100, Math.round((0.6 * maxD + 0.4 * meanD) / 14 * 100));

    // Novelty: histogram L1 change vs 1 second earlier
    const refIdx = Math.max(0, f0 - Math.round(fps));
    const curIdx = f1 - 1;
    let hDiff = 0;
    for (let k = 0; k < 24; k++) hDiff += Math.abs(hists[curIdx][k] - hists[refIdx][k]);
    const novelty = Math.min(100, Math.round((hDiff / 1.8) * 100));

    let audioVal = 0;
    let speechVal = 0;
    let audioSpike = false;
    if (audioSig) {
      const dbNorm = Math.max(0, Math.min(1, (audioSig.rmsDb[s] - audioMinDb) / (audioMaxDb - audioMinDb)));
      audioVal = Math.min(100, Math.round(0.55 * dbNorm * 100 + 0.45 * audioSig.transScore[s]));
      speechVal = audioSig.speechScore[s];
      audioSpike = audioSig.transScore[s] >= 55;
    }

    let attention;
    if (!audioSig) {
      attention = Math.round(0.60 * motion + 0.40 * novelty);
    } else if (hasSpeech) {
      attention = Math.round(0.38 * motion + 0.24 * novelty + 0.22 * audioVal + 0.16 * speechVal);
    } else {
      attention = Math.round(0.45 * motion + 0.28 * novelty + 0.27 * audioVal);
    }
    attention = Math.max(0, Math.min(100, attention));
    const stimulus = motion >= 18 || novelty >= 22 || audioSpike || speechVal >= 45;

    curve.push({
      sec: s,
      attention,
      motion,
      novelty,
      audio: audioVal,
      speech: speechVal,
      luma: r1(sumL / cnt),
      saturation: r3(sumS / cnt),
      stimulus,
    });
  }

  // Valley detection: contiguous seconds > maxValleySec without stimulus and below valleyAttentionThr
  /** @type {Array<{ startSec: number, endSec: number, durationSec: number, minAttention: number }>} */
  const valleys = [];
  let vStart = -1;
  let vMin = 100;
  for (let s = 0; s < curve.length; s++) {
    const low = !curve[s].stimulus && curve[s].attention < valleyAttentionThr;
    if (low) {
      if (vStart < 0) { vStart = s; vMin = curve[s].attention; }
      else if (curve[s].attention < vMin) vMin = curve[s].attention;
    } else if (vStart >= 0) {
      const dur = s - vStart;
      if (dur > maxValleySec) valleys.push({ startSec: vStart, endSec: s, durationSec: dur, minAttention: vMin });
      vStart = -1;
    }
  }
  if (vStart >= 0) {
    const dur = r3(duration - vStart);
    if (dur > maxValleySec) valleys.push({ startSec: vStart, endSec: r3(duration), durationSec: dur, minAttention: vMin });
  }

  // Dead tail: trailing static frames from end of video
  let staticTailFrames = 0;
  for (let i = n - 1; i >= 1; i--) {
    if (frameDiff[i] < 1.2) staticTailFrames++;
    else break;
  }
  const deadTailSec = r2(Math.max(0, duration - (n - staticTailFrames) / fps));

  // Top 3 swipe-away risk timestamps (spaced >= 3s apart)
  const riskCandidates = curve.map((c, idx) => {
    const prev = idx > 0 ? curve[idx - 1].attention : c.attention;
    const drop = Math.max(0, prev - c.attention);
    const risk = Math.min(100, Math.round((100 - c.attention) * 0.75 + drop * 0.35 + (c.stimulus ? 0 : 12)));
    const reason = c.motion < 10 && c.novelty < 10
      ? 'Static visuals with low novelty'
      : (c.audio < 15 && audioSig ? 'Audio & visual energy dip' : 'Low combined attention stimulus');
    return { sec: c.sec, attention: c.attention, risk, reason };
  }).sort((a, b) => b.risk - a.risk);
  /** @type {typeof riskCandidates} */
  const dropOffRisks = [];
  for (const cand of riskCandidates) {
    if (dropOffRisks.every((picked) => Math.abs(picked.sec - cand.sec) >= 3)) {
      dropOffRisks.push(cand);
      if (dropOffRisks.length >= 3) break;
    }
  }

  // SFX coverage on visual accents
  let sfxCoverage = null;
  if (audioSig && visualAccentTimes.length > 0) {
    let matched = 0;
    for (const vt of visualAccentTimes) {
      if (audioSig.transientTimes.some((at) => Math.abs(at - vt) <= 0.25)) matched++;
    }
    sfxCoverage = {
      visualAccents: visualAccentTimes.length,
      matchedWithSfx: matched,
      coverageRatio: r3(matched / visualAccentTimes.length),
    };
  }

  // Whole-video color stats
  let totalL = 0;
  let totalS = 0;
  let totalC = 0;
  for (let i = 0; i < n; i++) {
    totalL += frameLuma[i];
    totalS += frameSat[i];
    totalC += frameColor[i];
  }
  const color = {
    meanLuma: r1(totalL / n),
    meanSaturation: r3(totalS / n),
    meanColorfulness: r1(totalC / n),
    darkFrameRatio: r3(darkFrames / n),
  };

  // Findings
  /** @type {Array<{ code: string, at: number|null, message: string }>} */
  const findings = [];
  for (const v of valleys) {
    findings.push({
      code: 'attention.valley',
      at: v.startSec,
      message: `Attention valley ${v.startSec}-${v.endSec}s (${v.durationSec}s > ${maxValleySec}s without visual/audio stimulus, min attention ${v.minAttention}/100)`,
    });
  }
  if (deadTailSec > maxDeadTailSec) {
    findings.push({
      code: 'ending.dead_tail',
      at: r2(Math.max(0, duration - deadTailSec)),
      message: `Static ending tail ${deadTailSec}s exceeds ${maxDeadTailSec}s (animate CTA or loop seam into frame 0)`,
    });
  }
  if (audioSig && duration >= 10 && audioSig.dynamicRangeDb < 3.0) {
    findings.push({
      code: 'audio.flat_dynamics',
      at: null,
      message: `Flat audio dynamics (${audioSig.dynamicRangeDb} dB range < 3.0 dB; lacks buildup-to-climax contrast)`,
    });
  }
  if (sfxCoverage && sfxCoverage.visualAccents >= 3 && sfxCoverage.coverageRatio < 0.4) {
    findings.push({
      code: 'audio.low_sfx_coverage',
      at: null,
      message: `Only ${Math.round(sfxCoverage.coverageRatio * 100)}% of visual accents (${sfxCoverage.matchedWithSfx}/${sfxCoverage.visualAccents}) have a matching SFX transient`,
    });
  }
  if (color.darkFrameRatio > darkFrameRatioMax) {
    findings.push({
      code: 'visual.dark_video',
      at: null,
      message: `${Math.round(color.darkFrameRatio * 100)}% of frames are dark (mean luma ${color.meanLuma}/255); low brightness may underperform in bright feeds`,
    });
  }

  const meanAttention = curve.length
    ? Math.round(curve.reduce((s, c) => s + c.attention * Math.min(1, duration - c.sec), 0) / duration)
    : 0;
  let attentionScore = Math.min(100, Math.round(meanAttention * 1.15 + 15));
  attentionScore -= Math.min(35, valleys.length * 12);
  if (deadTailSec > maxDeadTailSec) attentionScore -= 15;
  attentionScore = Math.max(0, Math.min(100, attentionScore));

  return {
    ok: true,
    duration: r3(duration),
    meanAttention,
    attentionScore,
    deadTailSec,
    valleys,
    dropOffRisks,
    audioDynamics: audioSig ? { dynamicRangeDb: audioSig.dynamicRangeDb, peakSec: audioSig.peakSec, hasSpeech } : null,
    sfxCoverage,
    color,
    curve,
    findings,
  };
}

/**
 * Run per-second attention/retention curve prediction, dead-tail, audio dynamics, SFX coverage, and color analysis.
 * @param {string} videoPath
 * @param {{ maxValleySec?: number, valleyAttentionThr?: number, maxDeadTailSec?: number, darkFrameRatioMax?: number }} [opts]
 */
export async function runAttentionProbeAsync(videoPath, opts = {}) {
  const info = await probeMediaInfoAsync(videoPath);
  if (!info.hasVideo || !(info.duration > 0)) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: 'Input file has no valid video stream',
      file: videoPath,
      findings: [{ code: 'media.no_video', at: null, message: 'No video stream found in file' }],
    };
  }

  const analyzer = createAttentionAnalyzer({ ...opts, hasAudio: info.hasAudio, videoDuration: info.videoDuration });
  const videoPromise = runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', videoPath,
    '-map', '0:v:0', '-vf', `fps=${ATTN_FPS}:eof_action=pass,scale=${ATTN_W}:${ATTN_H},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1',
  ], { onStdout: analyzer.write });

  const audioPromise = info.hasAudio
    ? runAsync([
        ...ffmpegArgv(), '-v', 'error', '-i', videoPath,
        '-map', '0:a:0', '-ac', '1', '-ar', String(AUDIO_SR), '-f', 'f32le', 'pipe:1',
      ], { maxBuffer: 1 << 29 })
    : Promise.resolve(null);

  const [vRes, aRes] = await Promise.all([videoPromise, audioPromise]);
  if (vRes.status !== 0 || !analyzer.frameCount || analyzer.write.pendingBytes()) {
    return {
      status: 'ERROR',
      file: videoPath,
      findings: [{ code: 'decode.corrupt', at: null, message: 'Failed to decode video for attention probe' }],
    };
  }

  const audioSamples = aRes && aRes.status === 0 && aRes.stdoutBuf.length
    ? pcmFromF32le(aRes.stdoutBuf)
    : null;
  const res = analyzer.finish(audioSamples);

  if (!res.ok) {
    return { status: 'INSUFFICIENT_DATA', reason: res.reason, file: videoPath, findings: [] };
  }
  return { status: 'OK', file: videoPath, ...res };
}
