// @ts-check
import { existsSync } from 'node:fs';
import { ffmpegArgv, runAsync } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

export const COVER_FEED_W = 240;
const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

/**
 * Compute normalized 24-bin RGB histogram + 4-quadrant mean luma for structural/palette similarity.
 * @param {Buffer|Uint8Array} rgb
 * @param {number} w
 * @param {number} h
 */
export function computeVisualSignature(rgb, w, h) {
  const px = w * h;
  const hist = new Float64Array(24);
  const quad = new Float64Array(4);
  const qCnt = new Float64Array(4);
  const hx = w >> 1;
  const hy = h >> 1;
  for (let y = 0; y < h; y++) {
    const qy = y < hy ? 0 : 2;
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r = rgb[p * 3];
      const g = rgb[p * 3 + 1];
      const b = rgb[p * 3 + 2];
      hist[r >> 5]++;
      hist[8 + (g >> 5)]++;
      hist[16 + (b >> 5)]++;
      const qi = qy + (x < hx ? 0 : 1);
      quad[qi] += (77 * r + 150 * g + 29 * b) >> 8;
      qCnt[qi]++;
    }
  }
  for (let k = 0; k < 24; k++) hist[k] /= Math.max(1, px);
  for (let q = 0; q < 4; q++) quad[q] = qCnt[q] ? quad[q] / qCnt[q] / 255 : 0;
  return { hist, quad };
}

/**
 * Similarity in [0, 1] between two visual signatures (histogram intersection + quadrant luma match).
 * @param {{ hist: Float64Array, quad: Float64Array }} a
 * @param {{ hist: Float64Array, quad: Float64Array }} b
 */
export function signatureSimilarity(a, b) {
  let inter = 0;
  for (let k = 0; k < 24; k++) inter += Math.min(a.hist[k], b.hist[k]);
  const histSim = inter / 3; // 3 channels each sum to 1
  let qDiff = 0;
  for (let q = 0; q < 4; q++) qDiff += Math.abs(a.quad[q] - b.quad[q]);
  const quadSim = Math.max(0, 1 - qDiff / 2);
  return 0.72 * histSim + 0.28 * quadSim;
}

/**
 * Analyze a feed-size RGB24 cover buffer for readability, contrast, subject fill,
 * 16:9->4:3 crop safety, optional title CTR formatting, and optional cover-vs-opening-3s match.
 * @param {Buffer|Uint8Array} rgbBuf
 * @param {number} w
 * @param {number} h
 * @param {{
 *   origWidth?: number,
 *   origHeight?: number,
 *   checkCrop4x3?: boolean,
 *   openingFrames?: Array<{ rgb: Buffer|Uint8Array, w: number, h: number, t: number }> | null,
 *   title?: string,
 *   minHookSimilarity?: number,
 * }} [opts]
 */
export function analyzeCoverBuffer(rgbBuf, w, h, opts = {}) {
  const px = w * h;
  if (rgbBuf.length < px * 3 || w < 16 || h < 16) {
    return { ok: false, reason: 'INVALID_COVER_BUFFER', metrics: null, findings: [] };
  }

  const gray = new Uint8Array(px);
  let lSum = 0;
  let sSum = 0;
  let rgSum = 0;
  let ybSum = 0;
  let rgSq = 0;
  let ybSq = 0;

  // Border RGB median approximation (mean of outer 2px border) as background reference
  let br = 0;
  let bg = 0;
  let bb = 0;
  let bCnt = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x;
      const r = rgbBuf[p * 3];
      const g = rgbBuf[p * 3 + 1];
      const b = rgbBuf[p * 3 + 2];
      const l = (77 * r + 150 * g + 29 * b) >> 8;
      gray[p] = l;
      lSum += l;
      const mx = r >= g ? (r >= b ? r : b) : (g >= b ? g : b);
      const mn = r <= g ? (r <= b ? r : b) : (g <= b ? g : b);
      sSum += (mx - mn) / 255;

      const rg = r - g;
      const yb = 0.5 * (r + g) - b;
      rgSum += rg;
      ybSum += yb;
      rgSq += rg * rg;
      ybSq += yb * yb;

      if (x < 2 || x >= w - 2 || y < 2 || y >= h - 2) {
        br += r; bg += g; bb += b; bCnt++;
      }
    }
  }

  const meanLuma = lSum / px;
  const meanSat = sSum / px;
  const rgM = rgSum / px;
  const ybM = ybSum / px;
  const rgS = Math.sqrt(Math.max(0, rgSq / px - rgM * rgM));
  const ybS = Math.sqrt(Math.max(0, ybSq / px - ybM * ybM));
  const colorfulness = Math.sqrt(rgS * rgS + ybS * ybS) + 0.3 * Math.sqrt(rgM * rgM + ybM * ybM);
  const bgR = br / Math.max(1, bCnt);
  const bgG = bg / Math.max(1, bCnt);
  const bgB = bb / Math.max(1, bCnt);

  // Cell contrast (12x8 grid)
  const cols = 12;
  const rows = 8;
  const cw = Math.max(1, Math.floor(w / cols));
  const ch = Math.max(1, Math.floor(h / rows));
  /** @type {number[]} */
  const cellRanges = [];
  for (let gy = 0; gy < rows; gy++) {
    for (let gx = 0; gx < cols; gx++) {
      let cMin = 255;
      let cMax = 0;
      for (let y = gy * ch; y < Math.min(h, (gy + 1) * ch); y++) {
        for (let x = gx * cw; x < Math.min(w, (gx + 1) * cw); x++) {
          const v = gray[y * w + x];
          if (v < cMin) cMin = v;
          if (v > cMax) cMax = v;
        }
      }
      cellRanges.push(cMax - cMin);
    }
  }
  cellRanges.sort((a, b) => a - b);
  const contrastP90 = cellRanges[Math.min(cellRanges.length - 1, Math.floor(cellRanges.length * 0.9))] ?? 0;

  // Text-like stroke density + saliency map
  const saliency = new Float32Array(px);
  let textStrokes = 0;
  let totalSal = 0;
  let outside4x3Sal = 0;
  const crop4x3Left = Math.round(w * 0.125);
  const crop4x3Right = Math.round(w * 0.875);

  for (let y = 1; y < h; y++) {
    const row = y * w;
    const hEdge = new Uint8Array(w);
    for (let x = 1; x < w; x++) {
      const dx = Math.abs(gray[row + x] - gray[row + x - 1]);
      const dy = Math.abs(gray[row + x] - gray[row - w + x]);
      if (dx >= 38) hEdge[x] = 1;
      const p = row + x;
      const colDist = (Math.abs(rgbBuf[p * 3] - bgR) + Math.abs(rgbBuf[p * 3 + 1] - bgG) + Math.abs(rgbBuf[p * 3 + 2] - bgB)) / 3;
      const sal = 0.55 * Math.min(255, dx + dy) + 0.45 * colDist;
      saliency[p] = sal;
      if (sal >= 40) {
        totalSal += sal;
        if (x < crop4x3Left || x >= crop4x3Right) outside4x3Sal += sal;
      }
    }
    let wc = 0;
    for (let x = 0; x < Math.min(w, 6); x++) wc += hEdge[x];
    for (let x = 0; x < w; x++) {
      if (x + 6 < w) wc += hEdge[x + 6];
      if (x - 7 >= 0) wc -= hEdge[x - 7];
      if (hEdge[x] && wc >= 2) textStrokes++;
    }
  }

  let salientPixels = 0;
  let minX = w;
  let maxX = 0;
  let minY = h;
  let maxY = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (saliency[y * w + x] >= 42) {
        salientPixels++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const subjectFillRatio = salientPixels / px;
  const textEdgeShare = textStrokes / px;
  const aspect = (opts.origWidth && opts.origHeight) ? opts.origWidth / opts.origHeight : w / h;
  const checkCrop4x3 = (opts.checkCrop4x3 ?? true) && aspect > 1.5;
  const crop4x3LossRatio = totalSal > 0 ? outside4x3Sal / totalSal : 0;

  // Cover vs opening 0-3s similarity
  let hookMatch = null;
  if (Array.isArray(opts.openingFrames) && opts.openingFrames.length > 0) {
    const coverSig = computeVisualSignature(rgbBuf, w, h);
    let bestSim = -1;
    let bestSec = 0;
    for (const fr of opts.openingFrames) {
      const fSig = computeVisualSignature(fr.rgb, fr.w, fr.h);
      const sim = signatureSimilarity(coverSig, fSig);
      if (sim > bestSim) { bestSim = sim; bestSec = fr.t; }
    }
    hookMatch = { maxSimilarity: r3(bestSim), bestMatchSec: r2(bestSec) };
  }

  // Title check
  let titleMetrics = null;
  if (typeof opts.title === 'string' && opts.title.trim()) {
    const t = opts.title.trim();
    // Weighted length: CJK = 1, ASCII = 0.5
    let weightedLen = 0;
    for (const ch of t) weightedLen += /[\u3000-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.5;
    titleMetrics = { rawLength: t.length, cjkEquivalentLength: r1(weightedLen) };
  }

  /** @type {Array<{ code: string, at: number|null, message: string }>} */
  const findings = [];
  if (contrastP90 < 65) {
    findings.push({
      code: 'cover.low_contrast',
      at: null,
      message: `Cover contrast at 240px feed size is low (p90 cell range ${contrastP90}/255 < 65); boost headline/subject separation`,
    });
  }
  if (subjectFillRatio < 0.08) {
    findings.push({
      code: 'cover.small_subject',
      at: null,
      message: `Salient subject occupies only ${Math.round(subjectFillRatio * 100)}% of 240px feed cover (< 8%)`,
    });
  }
  if (checkCrop4x3 && crop4x3LossRatio > 0.25) {
    findings.push({
      code: 'cover.crop_cutoff',
      at: null,
      message: `16:9 to 4:3 center crop cuts off ${Math.round(crop4x3LossRatio * 100)}% of salient subject/text (> 25%)`,
    });
  }
  const minHookSim = opts.minHookSimilarity ?? 0.38;
  if (hookMatch && hookMatch.maxSimilarity < minHookSim) {
    findings.push({
      code: 'cover.hook_mismatch',
      at: 0,
      message: `Cover diverges from opening 0-3s frames (max similarity ${hookMatch.maxSimilarity} < ${minHookSim}); align cover promise with first 3s`,
    });
  }
  if (meanLuma < 42 && meanSat < 0.14) {
    findings.push({
      code: 'cover.dim_feed',
      at: null,
      message: `Cover is dim and desaturated at feed size (luma ${r1(meanLuma)}/255 < 42, sat ${r3(meanSat)} < 0.14)`,
    });
  }
  if (textEdgeShare > 0.35) {
    findings.push({
      code: 'cover.cluttered',
      at: null,
      message: `Cover is visually cluttered at 240px feed size (high-contrast stroke share ${Math.round(textEdgeShare * 100)}% > 35%)`,
    });
  }
  if (titleMetrics && (titleMetrics.cjkEquivalentLength < 6 || titleMetrics.cjkEquivalentLength > 34)) {
    findings.push({
      code: 'cover.title_issue',
      at: null,
      message: titleMetrics.cjkEquivalentLength < 6
        ? `Title too short (${titleMetrics.cjkEquivalentLength} CJK-equiv chars < 6); add concrete hook/value`
        : `Title too long (${titleMetrics.cjkEquivalentLength} CJK-equiv chars > 34); likely truncated on mobile feeds`,
    });
  }

  let coverScore = 100;
  if (contrastP90 < 65) coverScore -= 25;
  if (subjectFillRatio < 0.08) coverScore -= 25;
  if (checkCrop4x3 && crop4x3LossRatio > 0.25) coverScore -= 20;
  if (hookMatch && hookMatch.maxSimilarity < minHookSim) coverScore -= 15;
  if (meanLuma < 42 && meanSat < 0.14) coverScore -= 10;
  if (textEdgeShare > 0.35) coverScore -= 10;
  if (titleMetrics && (titleMetrics.cjkEquivalentLength < 6 || titleMetrics.cjkEquivalentLength > 34)) coverScore -= 5;
  coverScore = Math.max(0, Math.min(100, coverScore));

  return {
    ok: true,
    metrics: {
      feedSize: `${w}x${h}`,
      aspectRatio: r2(aspect),
      meanLuma: r1(meanLuma),
      meanSaturation: r3(meanSat),
      colorfulness: r1(colorfulness),
      contrastP90,
      textEdgeShare: r3(textEdgeShare),
      subjectFillRatio: r3(subjectFillRatio),
      subjectBox: salientPixels > 0
        ? { x: r3(minX / w), y: r3(minY / h), w: r3((maxX - minX + 1) / w), h: r3((maxY - minY + 1) / h) }
        : null,
      crop4x3Checked: checkCrop4x3,
      crop4x3LossRatio: checkCrop4x3 ? r3(crop4x3LossRatio) : null,
      hookMatch,
      title: titleMetrics,
      coverScore,
    },
    findings,
  };
}

function r1(x) { return Number(x.toFixed(1)); }

/**
 * Decode a cover image at feed size (240px wide) and optionally compare against a video's opening 0-3s frames.
 * @param {string} coverPath
 * @param {{ videoPath?: string, title?: string, checkCrop4x3?: boolean, minHookSimilarity?: number }} [opts]
 */
export async function runCoverProbeAsync(coverPath, opts = {}) {
  if (!existsSync(coverPath)) throw new Error(`Cover image not found: ${coverPath}`);
  const cInfo = await probeMediaInfoAsync(coverPath);
  if (!cInfo.hasVideo || !cInfo.width || !cInfo.height) {
    return {
      status: 'ERROR',
      file: coverPath,
      metrics: null,
      findings: [{ code: 'decode.corrupt', at: null, message: `Invalid cover image: ${coverPath}` }],
    };
  }

  const fw = COVER_FEED_W;
  const fh = Math.max(16, Math.round((fw * cInfo.height) / cInfo.width));

  const coverPromise = runAsync([
    ...ffmpegArgv(), '-v', 'error', '-i', coverPath,
    '-frames:v', '1', '-vf', `scale=${fw}:${fh},format=rgb24`,
    '-f', 'rawvideo', 'pipe:1',
  ], { maxBuffer: 1 << 24 });

  const openW = 160;
  const openH = 90;
  const openPromise = opts.videoPath
    ? runAsync([
        ...ffmpegArgv(), '-v', 'error', '-t', '3.0', '-i', opts.videoPath,
        '-map', '0:v:0', '-vf', `fps=2:eof_action=pass,scale=${openW}:${openH},format=rgb24`,
        '-f', 'rawvideo', 'pipe:1',
      ], { maxBuffer: 1 << 25 })
    : Promise.resolve(null);

  const [cRes, oRes] = await Promise.all([coverPromise, openPromise]);
  if (cRes.status !== 0 || cRes.stdoutBuf.length < fw * fh * 3) {
    return {
      status: 'ERROR',
      file: coverPath,
      metrics: null,
      findings: [{ code: 'decode.corrupt', at: null, message: `Failed to decode cover image: ${coverPath}` }],
    };
  }

  let openingFrames = null;
  if (oRes) {
    const fBytes = openW * openH * 3;
    if (oRes.status !== 0 || oRes.stdoutBuf.length < fBytes || oRes.stdoutBuf.length % fBytes !== 0) {
      return {
        status: 'ERROR', file: coverPath, metrics: null,
        findings: [{ code: 'decode.corrupt', at: null, message: `Failed to decode video opening for cover match: ${opts.videoPath}` }],
      };
    }
    const count = Math.floor(oRes.stdoutBuf.length / fBytes);
    openingFrames = [];
    for (let i = 0; i < count; i++) {
      openingFrames.push({
        rgb: oRes.stdoutBuf.subarray(i * fBytes, (i + 1) * fBytes),
        w: openW,
        h: openH,
        t: i * 0.5,
      });
    }
  }

  const analysis = analyzeCoverBuffer(cRes.stdoutBuf, fw, fh, {
    origWidth: cInfo.width,
    origHeight: cInfo.height,
    checkCrop4x3: opts.checkCrop4x3,
    openingFrames,
    title: opts.title,
    minHookSimilarity: opts.minHookSimilarity,
  });

  return {
    status: analysis.ok ? 'OK' : 'ERROR',
    file: coverPath,
    origSize: `${cInfo.width}x${cInfo.height}`,
    metrics: analysis.metrics,
    findings: analysis.findings,
  };
}
