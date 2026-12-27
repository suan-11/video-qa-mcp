// @ts-check
import { createFramePairReader, ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

export const REFRAME_W = 160;
export const REFRAME_H = 90;
export const REFRAME_FPS = 2;

const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

/**
 * Analyze whether center-cropping a landscape (e.g. 16:9) video to 9:16 portrait
 * slices off active motion or high-saliency foreground, and compute per-second optimal crop X.
 * @param {Buffer|Uint8Array} grayBuf
 * @param {{ w?: number, h?: number, fps?: number, minRetainedShare?: number }} [opts]
 */
export function analyzeVerticalReframe(grayBuf, opts = {}) {
  if ((opts.h ?? REFRAME_H) >= (opts.w ?? REFRAME_W)) {
    return { checked: false, reason: 'already_portrait', findings: [] };
  }
  const analyzer = createReframeAnalyzer(opts);
  analyzer.write(grayBuf);
  return analyzer.finish();
}

/** @param {Parameters<typeof analyzeVerticalReframe>[1]} opts */
function createReframeAnalyzer(opts) {
  const w = opts.w ?? REFRAME_W;
  const h = opts.h ?? REFRAME_H;
  const fps = opts.fps ?? REFRAME_FPS;
  const minRetainedShare = opts.minRetainedShare ?? 0.45;
  const frameSize = w * h;

  const cropW = Math.max(8, Math.min(w, Math.round(h * (9 / 16))));
  const centerX0 = Math.floor((w - cropW) / 2);
  const centerX1 = centerX0 + cropW;

  /** @type {Array<{ sec: number, centerRetainedShare: number, bestCenterX: number, bestRetainedShare: number }>} */
  const cropTrack = [];
  /** @type {number[]} */
  const shares = [];
  let worstSec = 0;
  let worstShare = 1;

  const reader = createFramePairReader(frameSize, (prev, frame, i) => {
    const colEnergy = new Float64Array(w);
    let totalEnergy = 0;

    for (let y = 1; y < h; y++) {
      const rOff = y * w;
      for (let x = 1; x < w; x++) {
        const p = rOff + x;
        const cur = frame[p];
        const mDiff = Math.abs(cur - prev[p]);
        const edge = Math.abs(cur - frame[p - 1]) + Math.abs(cur - frame[p - w]);
        // Weight active motion higher than static background edges
        const e = (mDiff >= 10 ? mDiff * 2.5 : 0) + (edge >= 45 ? edge * 0.35 : 0);
        if (e > 0) {
          colEnergy[x] += e;
          totalEnergy += e;
        }
      }
    }

    if (totalEnergy <= 1e-6) return;
    let centerSum = 0;
    for (let x = centerX0; x < centerX1; x++) centerSum += colEnergy[x];
    const centerShare = centerSum / totalEnergy;

    // Sliding window of width cropW to find optimal pan X
    let winSum = 0;
    for (let x = 0; x < cropW; x++) winSum += colEnergy[x];
    let bestSum = winSum;
    let bestStart = 0;
    for (let x = 1; x + cropW <= w; x++) {
      winSum += colEnergy[x + cropW - 1] - colEnergy[x - 1];
      if (winSum > bestSum) { bestSum = winSum; bestStart = x; }
    }

    const sec = r2(i / fps);
    shares.push(centerShare);
    if (centerShare < worstShare) { worstShare = centerShare; worstSec = sec; }
    cropTrack.push({
      sec,
      centerRetainedShare: r3(centerShare),
      bestCenterX: r3((bestStart + cropW / 2) / w),
      bestRetainedShare: r3(bestSum / totalEnergy),
    });
  });
  return {
    write: reader.write,
    get frames() { return reader.frames; },
    finish: () => summarizeReframe(reader.frames, cropTrack, shares, worstSec, cropW / w, minRetainedShare),
  };
}

function summarizeReframe(n, cropTrack, shares, worstSec, cropWidthRatio, minRetainedShare) {
  if (n < 2) {
    return { checked: false, reason: 'INSUFFICIENT_FRAMES', findings: [] };
  }
  if (!shares.length) {
    return { checked: false, reason: 'no_salient_motion', findings: [] };
  }
  const sorted = shares.slice().sort((a, b) => a - b);
  const medianCenterShare = sorted[Math.floor(sorted.length / 2)];
  const avgBestShare = cropTrack.reduce((s, x) => s + x.bestRetainedShare, 0) / cropTrack.length;
  const croppedFrames = shares.filter((s) => s < minRetainedShare).length;
  const croppedRatio = croppedFrames / shares.length;

  const findings = [];
  if (medianCenterShare < minRetainedShare) {
    findings.push({
      code: 'reframe.subject_cropped',
      at: worstSec,
      message: `Center 9:16 crop retains only ${Math.round(medianCenterShare * 100)}% of active subject/motion (< ${Math.round(minRetainedShare * 100)}%); dynamic pan recovers ~${Math.round(avgBestShare * 100)}%`,
    });
  }

  return {
    checked: true,
    cropWidthRatio: r3(cropWidthRatio),
    medianCenterRetainedShare: r3(medianCenterShare),
    avgDynamicPanRetainedShare: r3(avgBestShare),
    croppedFrameRatio: r3(croppedRatio),
    worstAtSec: worstSec,
    cropTrack,
    findings,
  };
}

/**
 * Decode a landscape video and evaluate 16:9 -> 9:16 vertical center-crop subject retention.
 * @param {string} videoPath
 * @param {{ minRetainedShare?: number }} [opts]
 */
export async function runReframeProbeAsync(videoPath, opts = {}) {
  const info = await probeMediaInfoAsync(videoPath);
  if (!info.hasVideo || !info.width || !info.height) {
    return { status: 'ERROR', file: videoPath, checked: false, findings: [{ code: 'media.no_video', at: null, message: 'No video stream found' }] };
  }
  if (info.height >= info.width) {
    return { status: 'OK', file: videoPath, checked: false, reason: 'already_portrait', findings: [] };
  }
  const analyzer = createReframeAnalyzer(opts);
  const r = await runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', videoPath,
    '-map', '0:v:0', '-vf', `fps=${REFRAME_FPS}:eof_action=pass,scale=${REFRAME_W}:${REFRAME_H},format=gray`,
    '-f', 'rawvideo', 'pipe:1',
  ], { onStdout: analyzer.write });
  if (r.status !== 0 || !analyzer.frames || analyzer.write.pendingBytes()) {
    return { status: 'ERROR', file: videoPath, checked: false, findings: [{ code: 'decode.corrupt', at: null, message: 'Failed to decode video for reframe probe' }] };
  }
  const res = analyzer.finish();
  const status = res.reason === 'INSUFFICIENT_FRAMES' ? 'INSUFFICIENT_DATA' : 'OK';
  return { status, file: videoPath, ...res };
}
