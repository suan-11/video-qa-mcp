// @ts-check
import { createFramePairReader, ffmpegArgv, runAsync } from './proc.mjs';
import { parseDetectIntervals, probeMediaInfoAsync } from './media-scan.mjs';
import { pcmFromF32le } from './beat-map.mjs';
import { analyzeOpeningLegibility, LEGIBILITY_FPS, legibilityRaster } from './opening-legibility.mjs';

export const HOOK_W = 160;
export const HOOK_H = 90;
export const HOOK_OPENING_FPS = 30;
export const HOOK_COARSE_FPS = 4;
const HOOK_WINDOW_SEC = 3.0;
const OPENING_SCAN_SEC = 4.0;
const AUDIO_SR = 8000;

const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

/**
 * Compute percentile of a numeric array (0..1).
 * @param {number[]} arr
 * @param {number} q
 */
function percentile(arr, q) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.floor(s.length * q)))];
}

/**
 * Compute whole-video 0.25s-step frame-diff distribution from coarse grayscale buffer.
 * @param {Buffer|Uint8Array} coarseGray
 * @param {number} [w]
 * @param {number} [h]
 */
export function computeCoarseMotionStats(coarseGray, w = HOOK_W, h = HOOK_H) {
  const analyzer = createCoarseMotionAnalyzer(w * h);
  analyzer.write(coarseGray);
  return analyzer.finish();
}

function createCoarseMotionAnalyzer(frameSize) {
  /** @type {number[]} */
  const diffs = [];
  const reader = createFramePairReader(frameSize, (prev, cur) => {
    let sum = 0;
    for (let p = 0; p < frameSize; p++) sum += Math.abs(cur[p] - prev[p]);
    diffs.push(sum / frameSize);
  });
  return { write: reader.write, finish: () => summarizeCoarseMotion(reader.frames, diffs) };
}

function summarizeCoarseMotion(n, diffs) {
  if (n < 2) return { frames: n, p50: 0, p75: 0, p90: 0, mean: 0 };
  const mean = diffs.reduce((acc, v) => acc + v, 0) / diffs.length;
  return {
    frames: n,
    p50: r2(percentile(diffs, 0.5)),
    p75: r2(percentile(diffs, 0.75)),
    p90: r2(percentile(diffs, 0.9)),
    mean: r2(mean),
  };
}

/**
 * Analyze opening RGB24 frames (0..4s @ openingFps), optional coarse whole-film stats,
 * and optional 0..1s mono PCM audio to diagnose opening 0-3s hook quality.
 * @param {Buffer|Uint8Array} rgbBuf
 * @param {{
 *   w?: number,
 *   h?: number,
 *   fps?: number,
 *   coarseStats?: { p75: number, p50?: number, p90?: number, mean?: number } | null,
 *   audioSamples?: Float32Array | null,
 *   hasAudio?: boolean,
 *   blackIntervals?: Array<{ start: number, end: number|null, duration?: number }> | null,
 *   freezeIntervals?: Array<{ start: number, end: number|null, duration?: number }> | null,
 *   maxPayoffSec?: number,
 *   textCardMinSec?: number,
 *   freezeMinSec?: number,
 *   silentOpenSec?: number,
 *   silentDb?: number,
 *   hookWindowSec?: number,
 *   legibility?: ReturnType<typeof analyzeOpeningLegibility> | null,
 *   minTextPct?: number,
 *   smallTextMinLines?: number,
 *   maxTextLines?: number,
 * }} [opts]
 */
export function analyzeHookBuffers(rgbBuf, opts = {}) {
  const w = opts.w ?? HOOK_W;
  const h = opts.h ?? HOOK_H;
  const fps = opts.fps ?? HOOK_OPENING_FPS;
  const hookWindowSec = opts.hookWindowSec ?? HOOK_WINDOW_SEC;
  const maxPayoffSec = opts.maxPayoffSec ?? 1.0;
  const textCardMinSec = opts.textCardMinSec ?? 0.6;
  const freezeMinSec = opts.freezeMinSec ?? 0.8;
  const silentOpenSec = opts.silentOpenSec ?? 0.3;
  const silentDb = opts.silentDb ?? -45;
  const minTextPct = opts.minTextPct ?? 2.5;
  const smallTextMinLines = opts.smallTextMinLines ?? 4;
  const maxTextLines = opts.maxTextLines ?? 10;
  const legibility = opts.legibility ?? null;

  const pxCount = w * h;
  const bytesPerFrame = pxCount * 3;
  const n = Math.floor(rgbBuf.length / bytesPerFrame);
  if (n < 2) {
    return { ok: false, reason: 'INSUFFICIENT_FRAMES', frames: n, metrics: null, findings: [] };
  }

  const hookFrames = Math.min(n, Math.ceil(hookWindowSec * fps));
  const lookback = Math.max(1, Math.round(fps / HOOK_COARSE_FPS)); // ~0.25s to match 4fps coarse scan
  const bandY0 = Math.floor(h * 0.2);
  const bandY1 = Math.ceil(h * 0.8);

  /** @type {Uint8Array[]} */
  const lumaFrames = new Array(n);
  const meanLuma = new Float64Array(n);
  const meanSat = new Float64Array(n);
  const colorfulnessArr = new Float64Array(n);
  const brightShareArr = new Float64Array(n);
  const centerBrightRatioArr = new Float64Array(n);
  const blackFrame = new Uint8Array(n);
  const instantDiff = new Float64Array(n);
  const windowDiff = new Float64Array(n);
  const windowAreaShare = new Float64Array(n);

  for (let i = 0; i < n; i++) {
    const base = i * bytesPerFrame;
    const gray = new Uint8Array(pxCount);
    let lumaSum = 0;
    let satSum = 0;
    let rgSum = 0;
    let ybSum = 0;
    let rgSq = 0;
    let ybSq = 0;
    let darkCheckBright = 0;

    for (let p = 0; p < pxCount; p++) {
      const r = rgbBuf[base + p * 3];
      const g = rgbBuf[base + p * 3 + 1];
      const b = rgbBuf[base + p * 3 + 2];
      const y = (77 * r + 150 * g + 29 * b) >> 8;
      gray[p] = y;
      lumaSum += y;
      if (y > 28) darkCheckBright++;

      const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
      const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
      satSum += (mx - mn) / 255;

      const rg = r - g;
      const yb = 0.5 * (r + g) - b;
      rgSum += rg;
      ybSum += yb;
      rgSq += rg * rg;
      ybSq += yb * yb;
    }

    const yAvg = lumaSum / pxCount;
    meanLuma[i] = yAvg;
    meanSat[i] = satSum / pxCount;
    const rgMean = rgSum / pxCount;
    const ybMean = ybSum / pxCount;
    const rgStd = Math.sqrt(Math.max(0, rgSq / pxCount - rgMean * rgMean));
    const ybStd = Math.sqrt(Math.max(0, ybSq / pxCount - ybMean * ybMean));
    colorfulnessArr[i] = Math.sqrt(rgStd * rgStd + ybStd * ybStd) + 0.3 * Math.sqrt(rgMean * rgMean + ybMean * ybMean);

    // Black frame detection fallback (used when FFmpeg blackdetect intervals aren't passed)
    if (yAvg < 14 && darkCheckBright / pxCount < 0.02) blackFrame[i] = 1;

    // Bright foreground pixels for dark centered text/title card detection
    const brightThr = Math.max(65, yAvg + 45);
    let brightAll = 0;
    let brightCenter = 0;
    for (let row = 0; row < h; row++) {
      const inBand = row >= bandY0 && row < bandY1;
      const rowOff = row * w;
      for (let col = 0; col < w; col++) {
        if (gray[rowOff + col] >= brightThr) {
          brightAll++;
          if (inBand) brightCenter++;
        }
      }
    }
    brightShareArr[i] = brightAll / pxCount;
    centerBrightRatioArr[i] = brightAll > 0 ? brightCenter / brightAll : 0;
    lumaFrames[i] = gray;

    if (i > 0) {
      const prev = lumaFrames[i - 1];
      let dsum = 0;
      for (let p = 0; p < pxCount; p++) dsum += Math.abs(gray[p] - prev[p]);
      instantDiff[i] = dsum / pxCount;

      const refIdx = Math.max(0, i - lookback);
      const ref = lumaFrames[refIdx];
      let wsum = 0;
      let changed = 0;
      for (let p = 0; p < pxCount; p++) {
        const d = Math.abs(gray[p] - ref[p]);
        wsum += d;
        if (d >= 12) changed++;
      }
      windowDiff[i] = wsum / pxCount;
      windowAreaShare[i] = changed / pxCount;
    }
  }

  // Reference motion threshold from whole video (or opening fallback)
  const openingWindowDiffs = Array.from(windowDiff.subarray(1, hookFrames));
  const wholeP75 = opts.coarseStats && Number.isFinite(opts.coarseStats.p75)
    ? opts.coarseStats.p75
    : percentile(openingWindowDiffs, 0.75);
  // Cap relative threshold at 4.5 so high-action videos with huge late explosions do not penalize a clear opening action
  const payoffDiffThreshold = Math.max(2.5, Math.min(wholeP75, 4.5));

  let firstMotionSec = null;
  let firstPayoffSec = null;
  for (let i = 1; i < hookFrames; i++) {
    const t = i / fps;
    if (firstMotionSec === null && windowDiff[i] >= 1.5 && windowAreaShare[i] >= 0.02) {
      firstMotionSec = r3(t);
    }
    if (firstPayoffSec === null && windowDiff[i] >= payoffDiffThreshold && windowAreaShare[i] >= 0.05) {
      firstPayoffSec = r3(t);
    }
  }

  // Dark centered text/title card detection in 0..hookWindowSec
  /** @type {Array<{ start: number, end: number, duration: number }>} */
  const textCardSpans = [];
  let tcStart = -1;
  let textCardFrames = 0;
  for (let i = 0; i < hookFrames; i++) {
    const isCard =
      !blackFrame[i] &&
      meanLuma[i] < 45 &&
      (i === 0 || instantDiff[i] < 3.0) &&
      brightShareArr[i] > 0.002 &&
      brightShareArr[i] < 0.10 &&
      centerBrightRatioArr[i] >= 0.75;
    if (isCard) {
      textCardFrames++;
      if (tcStart < 0) tcStart = i;
    } else if (tcStart >= 0) {
      const dur = (i - tcStart) / fps;
      if (dur >= 0.15) textCardSpans.push({ start: r3(tcStart / fps), end: r3(i / fps), duration: r3(dur) });
      tcStart = -1;
    }
  }
  if (tcStart >= 0) {
    const dur = (hookFrames - tcStart) / fps;
    if (dur >= 0.15) textCardSpans.push({ start: r3(tcStart / fps), end: r3(hookFrames / fps), duration: r3(dur) });
  }
  const textCardTotalSec = r3(textCardFrames / fps);
  const textCardLongestSec = textCardSpans.length
    ? r3(Math.max(...textCardSpans.map((s) => s.duration)))
    : 0;

  // Black intervals intersecting [0, hookWindowSec]
  /** @type {Array<{ start: number, end: number, duration: number }>} */
  let hookBlacks = [];
  if (Array.isArray(opts.blackIntervals)) {
    for (const b of opts.blackIntervals) {
      const start = Number(b.start) || 0;
      const end = b.end === null || b.end === undefined ? n / fps : Number(b.end);
      if (start < hookWindowSec && end > 0) {
        hookBlacks.push({ start: r3(start), end: r3(end), duration: r3(Math.max(0, end - start)) });
      }
    }
  } else {
    let bStart = -1;
    for (let i = 0; i < n; i++) {
      if (blackFrame[i]) {
        if (bStart < 0) bStart = i;
      } else if (bStart >= 0) {
        const dur = (i - bStart) / fps;
        if (dur >= 0.08 && bStart / fps < hookWindowSec) {
          hookBlacks.push({ start: r3(bStart / fps), end: r3(i / fps), duration: r3(dur) });
        }
        bStart = -1;
      }
    }
    if (bStart >= 0) {
      const dur = (n - bStart) / fps;
      if (dur >= 0.08 && bStart / fps < hookWindowSec) {
        hookBlacks.push({ start: r3(bStart / fps), end: r3(n / fps), duration: r3(dur) });
      }
    }
  }
  // Ignore short opening fade-in black (starts <= 0.05s, ends <= 0.5s)
  const badBlacks = hookBlacks.filter((b) => !(b.start <= 0.05 && b.end <= 0.5));

  // Freeze spans intersecting [0, hookWindowSec] with duration >= freezeMinSec
  /** @type {Array<{ start: number, end: number, duration: number }>} */
  let hookFreezes = [];
  if (Array.isArray(opts.freezeIntervals)) {
    for (const f of opts.freezeIntervals) {
      const start = Number(f.start) || 0;
      const end = f.end === null || f.end === undefined ? n / fps : Number(f.end);
      const overlap = Math.min(hookWindowSec, end) - Math.max(0, start);
      if (overlap >= freezeMinSec) {
        hookFreezes.push({ start: r3(start), end: r3(end), duration: r3(Math.max(0, end - start)) });
      }
    }
  } else {
    let fStart = -1;
    for (let i = 1; i < hookFrames; i++) {
      const isStatic = !blackFrame[i] && instantDiff[i] < 0.8;
      if (isStatic) {
        if (fStart < 0) fStart = i - 1;
      } else if (fStart >= 0) {
        const dur = (i - fStart) / fps;
        if (dur >= freezeMinSec) hookFreezes.push({ start: r3(fStart / fps), end: r3(i / fps), duration: r3(dur) });
        fStart = -1;
      }
    }
    if (fStart >= 0) {
      const dur = (hookFrames - fStart) / fps;
      if (dur >= freezeMinSec) hookFreezes.push({ start: r3(fStart / fps), end: r3(hookFrames / fps), duration: r3(dur) });
    }
  }
  // Deduplicate freezes that are mostly covered by a black flash
  const badFreezes = hookFreezes.filter((f) => {
    const fDur = Math.max(0.01, f.end - f.start);
    const covered = badBlacks.reduce((s, b) => s + Math.max(0, Math.min(f.end, b.end) - Math.max(f.start, b.start)), 0);
    return covered / fDur < 0.8;
  });

  // First-second visual punch (luma, saturation, colorfulness)
  const firstSecCount = Math.min(n, Math.max(1, Math.round(fps)));
  let lSum = 0;
  let sSum = 0;
  let cSum = 0;
  for (let i = 0; i < firstSecCount; i++) {
    lSum += meanLuma[i];
    sSum += meanSat[i];
    cSum += colorfulnessArr[i];
  }
  const firstSecLuma = r2(lSum / firstSecCount);
  const firstSecSaturation = r3(sSum / firstSecCount);
  const firstSecColorfulness = r2(cSum / firstSecCount);

  // Opening audio check (0..silentOpenSec RMS and firstSoundSec in 0..1s)
  let openingAudioRmsDb = null;
  let firstSoundSec = null;
  if (opts.hasAudio && opts.audioSamples && opts.audioSamples.length > 0) {
    const samples = opts.audioSamples;
    const openN = Math.min(samples.length, Math.max(1, Math.round(silentOpenSec * AUDIO_SR)));
    let sq = 0;
    for (let i = 0; i < openN; i++) sq += samples[i] * samples[i];
    const rms = Math.sqrt(sq / openN);
    openingAudioRmsDb = rms > 1e-9 ? r2(20 * Math.log10(rms)) : -120;

    const hop = Math.round(0.01 * AUDIO_SR); // 10ms
    const soundLinearThr = Math.pow(10, silentDb / 20);
    for (let off = 0; off + hop <= samples.length; off += hop) {
      let wsq = 0;
      for (let j = 0; j < hop; j++) wsq += samples[off + j] * samples[off + j];
      if (Math.sqrt(wsq / hop) >= soundLinearThr) {
        firstSoundSec = r3(off / AUDIO_SR);
        break;
      }
    }
  }

  // Assemble findings
  /** @type {Array<{ code: string, at: number|null, message: string }>} */
  const findings = [];
  if (firstPayoffSec === null || firstPayoffSec > maxPayoffSec) {
    findings.push({
      code: 'hook.late_payoff',
      at: firstPayoffSec ?? 0,
      message: firstPayoffSec === null
        ? `No high-energy visual payoff in opening 0-${hookWindowSec}s (threshold diff >= ${r2(payoffDiffThreshold)}, area >= 5%)`
        : `First high-energy visual payoff arrives at ${firstPayoffSec}s (> ${maxPayoffSec}s limit)`,
    });
  }
  if (textCardTotalSec >= textCardMinSec) {
    findings.push({
      code: 'hook.text_card',
      at: textCardSpans[0]?.start ?? 0,
      message: `Dark centered text/title card occupies ${textCardTotalSec}s of opening 0-${hookWindowSec}s (>= ${textCardMinSec}s)`,
    });
  }
  for (const b of badBlacks) {
    findings.push({
      code: 'hook.black_flash',
      at: b.start,
      message: `Black interval inside opening hook ${b.start}-${b.end}s (${b.duration}s)`,
    });
  }
  for (const f of badFreezes) {
    findings.push({
      code: 'hook.freeze',
      at: f.start,
      message: `Frozen frame hold inside opening hook ${f.start}-${f.end}s (${f.duration}s >= ${freezeMinSec}s)`,
    });
  }
  if (firstSecLuma < 50 && firstSecSaturation < 0.15) {
    findings.push({
      code: 'hook.dim_open',
      at: 0,
      message: `Dim, low-saturation opening first second (luma ${firstSecLuma}/255 < 50, saturation ${firstSecSaturation} < 0.15)`,
    });
  }
  if (opts.hasAudio && openingAudioRmsDb !== null && openingAudioRmsDb < silentDb) {
    findings.push({
      code: 'hook.silent_open',
      at: 0,
      message: `Opening 0-${silentOpenSec}s audio is silent (${openingAudioRmsDb} dBFS < ${silentDb} dBFS; first sound at ${firstSoundSec === null ? 'none in 0-1s' : firstSoundSec + 's'})`,
    });
  }
  if (legibility) {
    if (legibility.smallTextLines >= smallTextMinLines) {
      findings.push({
        code: 'hook.small_text',
        at: legibility.smallTextAt,
        message: `Opening 0-${hookWindowSec}s has ${legibility.smallTextLines} tiny text lines (< ${minTextPct}% frame height, smallest ${legibility.minLineHeightPct}%; hard to read on mobile feeds)`,
      });
    }
    if (legibility.maxTextLines >= maxTextLines) {
      findings.push({
        code: 'hook.text_overload',
        at: legibility.maxTextLinesAt,
        message: `Opening 0-${hookWindowSec}s stacks ${legibility.maxTextLines} text lines on screen (>= ${maxTextLines} limit; dense slide/UI layout)`,
      });
    }
  }

  // Informational 0-100 hookScore (never gates pass/fail)
  let hookScore = 100;
  if (firstPayoffSec === null) hookScore -= 30;
  else if (firstPayoffSec > maxPayoffSec) hookScore -= Math.min(25, Math.round((firstPayoffSec - maxPayoffSec) * 15) + 10);
  if (textCardTotalSec >= textCardMinSec) hookScore -= Math.min(25, Math.round(textCardTotalSec * 12));
  if (badBlacks.length) hookScore -= Math.min(20, badBlacks.length * 15);
  if (badFreezes.length) hookScore -= Math.min(15, badFreezes.length * 10);
  if (firstSecLuma < 50 && firstSecSaturation < 0.15) hookScore -= 10;
  if (opts.hasAudio && openingAudioRmsDb !== null && openingAudioRmsDb < silentDb) hookScore -= 15;
  if (legibility) {
    if (legibility.smallTextLines >= smallTextMinLines) hookScore -= Math.min(15, 6 + legibility.smallTextLines);
    if (legibility.maxTextLines >= maxTextLines) hookScore -= Math.min(10, 4 + (legibility.maxTextLines - maxTextLines));
  }
  hookScore = Math.max(0, Math.min(100, hookScore));

  return {
    ok: true,
    frames: n,
    metrics: {
      hookWindowSec,
      firstMotionSec,
      firstPayoffSec,
      payoffDiffThreshold: r2(payoffDiffThreshold),
      wholeFilmMotionP75: r2(wholeP75),
      textCardTotalSec,
      textCardLongestSec,
      textCardSpans,
      blackIntervals: badBlacks,
      freezeIntervals: badFreezes,
      firstSecLuma,
      firstSecSaturation,
      firstSecColorfulness,
      openingAudioRmsDb,
      firstSoundSec,
      ...(legibility ? { legibility } : {}),
      hookScore,
    },
    findings,
  };
}

/**
 * Run opening 0-3s hook probe on a rendered video file using lightweight FFmpeg passes in parallel.
 * @param {string} videoPath
 * @param {{ maxPayoffSec?: number, textCardMinSec?: number, freezeMinSec?: number, silentOpenSec?: number, silentDb?: number, minTextPct?: number, smallTextMinLines?: number, maxTextLines?: number }} [opts]
 */
export async function runHookProbeAsync(videoPath, opts = {}) {
  const info = await probeMediaInfoAsync(videoPath);
  if (!info.hasVideo || !(info.duration > 0)) {
    return {
      status: 'INSUFFICIENT_DATA',
      reason: 'Input file has no valid video stream',
      file: videoPath,
      metrics: null,
      findings: [{ code: 'media.no_video', at: null, message: 'No video stream found in file' }],
    };
  }

  const openingFps = Math.min(HOOK_OPENING_FPS, Math.max(12, Math.round(info.fps || HOOK_OPENING_FPS)));
  const scanDur = Math.min(info.duration, OPENING_SCAN_SEC);
  const legDur = Math.min(info.duration, HOOK_WINDOW_SEC);
  const legRaster = legibilityRaster(info.width ?? 1920, info.height ?? 1080);

  const openingPromise = runAsync([
    ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info',
    '-t', String(scanDur), '-i', videoPath,
    '-map', '0:v:0',
    '-vf', `blackdetect=d=0.08:pix_th=0.10,freezedetect=n=-50dB:d=0.4,fps=${openingFps}:eof_action=pass,scale=${HOOK_W}:${HOOK_H},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: 1 << 28 });

  const coarse = createCoarseMotionAnalyzer(HOOK_W * HOOK_H);
  const coarsePromise = runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', videoPath,
    '-map', '0:v:0',
    '-vf', `fps=${HOOK_COARSE_FPS},scale=${HOOK_W}:${HOOK_H},format=gray`,
    '-f', 'rawvideo', 'pipe:1',
  ], { onStdout: coarse.write });

  const legPromise = runAsync([
    ...ffmpegArgv(), '-v', 'error', '-t', String(legDur), '-i', videoPath,
    '-map', '0:v:0',
    '-vf', `fps=${LEGIBILITY_FPS}:eof_action=pass,scale=${legRaster.w}:${legRaster.h}:flags=area,format=gray`,
    '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: 1 << 26 });

  const audioPromise = info.hasAudio
    ? runAsync([
        ...ffmpegArgv(), '-v', 'error', '-t', String(Math.min(info.duration, 1.0)), '-i', videoPath,
        '-map', '0:a:0', '-ac', '1', '-ar', String(AUDIO_SR), '-f', 'f32le', 'pipe:1',
      ], { maxBuffer: 1 << 24 })
    : Promise.resolve(null);

  const [openingRes, coarseRes, legRes, audioRes] = await Promise.all([openingPromise, coarsePromise, legPromise, audioPromise]);
  // The two opening rasters are required. Whole-video motion is an optional
  // baseline, but a successful process must still end on a frame boundary.
  const decodeError = message => ({
    status: 'ERROR', file: videoPath, metrics: null,
    findings: [{ code: 'decode.corrupt', at: null, message }],
  });
  for (const { name, res, size } of [
    { name: 'opening', res: openingRes, size: HOOK_W * HOOK_H * 3 },
    { name: 'legibility', res: legRes, size: legRaster.w * legRaster.h },
  ]) {
    if (res.status !== 0 || !res.stdoutBuf.length) {
      const tail = (res.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-2).join('; ');
      return decodeError(`Failed to decode ${name} frames: ${tail || 'empty stream'}`);
    }
    if (res.stdoutBuf.length % size) return decodeError(`Incomplete ${name} frame at EOF in hook probe`);
  }
  if (coarseRes.status === 0 && coarse.write.pendingBytes()) return decodeError('Incomplete coarse motion frame at EOF in hook probe');

  const coarseStats = coarseRes.status === 0 ? coarse.finish() : null;
  const legibility = analyzeOpeningLegibility(legRes.stdoutBuf, {
    w: legRaster.w,
    h: legRaster.h,
    fps: LEGIBILITY_FPS,
    minTextPct: opts.minTextPct,
  });
  const audioSamples = audioRes && audioRes.status === 0 && audioRes.stdoutBuf.length
    ? pcmFromF32le(audioRes.stdoutBuf)
    : null;

  const closeAt = (list) => list.map((x) => (x.end === null
    ? { start: x.start, end: scanDur, duration: Math.max(0, scanDur - x.start) }
    : x));
  const blackIntervals = closeAt(parseDetectIntervals(openingRes.stderr, 'black'));
  const freezeIntervals = closeAt(parseDetectIntervals(openingRes.stderr, 'freeze'));

  const analysis = analyzeHookBuffers(openingRes.stdoutBuf, {
    w: HOOK_W,
    h: HOOK_H,
    fps: openingFps,
    coarseStats,
    audioSamples,
    hasAudio: info.hasAudio,
    blackIntervals,
    freezeIntervals,
    legibility,
    ...opts,
  });

  if (!analysis.ok) {
    return { status: 'INSUFFICIENT_DATA', reason: analysis.reason, file: videoPath, metrics: null, findings: [] };
  }

  return {
    status: 'OK',
    file: videoPath,
    duration: r3(info.duration),
    hasAudio: info.hasAudio,
    metrics: analysis.metrics,
    findings: analysis.findings,
  };
}
