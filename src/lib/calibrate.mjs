// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './proc.mjs';
import { runAttentionProbeAsync } from './attention-probe.mjs';

export const CALIBRATION_PROTOCOL = 'video-qa.calibration/1';
const r3 = (x) => Number(x.toFixed(3));
const r2 = (x) => Number(x.toFixed(2));

/**
 * Parse a retention curve from B站 / YouTube Studio CSV or JSON.
 * Supports:
 *   - CSV with headers like `second,retention`, `time,retention`, `时间,留存率`, `percent,retention`
 *   - JSON array `[{ sec|time|second|percent, retention|value }]` or `{ curve|points: [...] }`
 * Returns per-second normalized retention in [0, 100] covering 0..secCount-1.
 * @param {string} rawText
 * @param {number} durationSec
 * @returns {Array<{ sec: number, retention: number }>}
 */
export function parseRetentionCurve(rawText, durationSec) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('Retention file is empty');
  const secCount = Math.max(2, Math.floor(durationSec));
  /** @type {Array<{ t: number, r: number }>} */
  const raw = [];
  let isPercentAxis = false;

  if (text.startsWith('{') || text.startsWith('[')) {
    const doc = JSON.parse(text);
    const list = Array.isArray(doc) ? doc : (doc.curve ?? doc.points ?? doc.data ?? []);
    if (!Array.isArray(list) || !list.length) throw new Error('Retention JSON has no points array');
    for (const item of list) {
      if (item && typeof item === 'object') {
        if ('percent' in item && !('sec' in item) && !('second' in item) && !('time' in item)) isPercentAxis = true;
        const tVal = Number(item.sec ?? item.second ?? item.time ?? item.t ?? item.percent);
        const rStr = String(item.retention ?? item.value ?? item.rate ?? item.r ?? '').replace('%', '');
        const rVal = Number(rStr);
        if (Number.isFinite(tVal) && Number.isFinite(rVal)) raw.push({ t: tVal, r: rVal });
      }
    }
  } else {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let startIdx = 0;
    if (lines.length && /[a-zA-Z\u4e00-\u9fff]/.test(lines[0])) {
      if (/percent|进度|%/i.test(lines[0].split(',')[0])) isPercentAxis = true;
      startIdx = 1;
    }
    for (let i = startIdx; i < lines.length; i++) {
      const cols = lines[i].split(/[,\t;]/).map((s) => s.trim());
      if (cols.length < 2) continue;
      let tVal;
      if (/^\d+:\d{2}/.test(cols[0])) {
        const parts = cols[0].split(':').map(Number);
        tVal = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
      } else {
        if (cols[0].endsWith('%')) isPercentAxis = true;
        tVal = Number(cols[0].replace('%', ''));
      }
      const rVal = Number(cols[1].replace('%', ''));
      if (Number.isFinite(tVal) && Number.isFinite(rVal)) raw.push({ t: tVal, r: rVal });
    }
  }

  if (raw.length < 2) throw new Error(`Need >= 2 valid retention points (parsed ${raw.length})`);

  // Normalize retention scale: if max <= 1.5, treat as 0..1 fraction and scale to 0..100
  const maxR = Math.max(...raw.map((p) => p.r));
  const scaleR = maxR <= 1.5 ? 100 : 1;
  const points = raw
    .map((p) => ({
      t: isPercentAxis ? (p.t / 100) * durationSec : p.t,
      r: Math.max(0, Math.min(100, p.r * scaleR)),
    }))
    .sort((a, b) => a.t - b.t);

  // Linearly interpolate onto integer seconds 0..secCount-1
  /** @type {Array<{ sec: number, retention: number }>} */
  const perSec = [];
  let idx = 0;
  for (let s = 0; s < secCount; s++) {
    while (idx + 1 < points.length && points[idx + 1].t < s) idx++;
    if (s <= points[0].t) {
      perSec.push({ sec: s, retention: r2(points[0].r) });
    } else if (idx + 1 >= points.length) {
      perSec.push({ sec: s, retention: r2(points[points.length - 1].r) });
    } else {
      const p0 = points[idx];
      const p1 = points[idx + 1];
      const span = Math.max(1e-6, p1.t - p0.t);
      const u = Math.max(0, Math.min(1, (s - p0.t) / span));
      perSec.push({ sec: s, retention: r2(p0.r + (p1.r - p0.r) * u) });
    }
  }
  return perSec;
}

/**
 * Pearson correlation coefficient in [-1, 1], or 0 when variance is zero.
 * @param {number[]} xs
 * @param {number[]} ys
 */
export function pearsonCorrelation(xs, ys) {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  const denom = Math.sqrt(dx * dy);
  return denom > 1e-9 ? r3(num / denom) : 0;
}

/**
 * Align real viewer retention drops against per-second predicted attention signals,
 * compute per-signal correlations, find top real drop-offs, and recommend calibrated thresholds.
 * @param {Array<{ sec: number, retention: number }>} retentionBySec
 * @param {Array<{ sec: number, attention: number, motion: number, novelty: number, audio: number, speech: number, luma: number }>} attentionCurve
 */
export function correlateRetentionWithAttention(retentionBySec, attentionCurve) {
  const n = Math.min(retentionBySec.length, attentionCurve.length);
  if (n < 3) throw new Error('Need >= 3 overlapping seconds to correlate retention and attention');

  /** @type {number[]} */
  const drops = [];
  const aligned = [];
  for (let s = 0; s < n - 1; s++) {
    const dropPct = Math.max(0, retentionBySec[s].retention - retentionBySec[s + 1].retention);
    drops.push(dropPct);
    aligned.push({ sec: s, retention: retentionBySec[s].retention, dropPct: r2(dropPct), ...attentionCurve[s] });
  }

  // Negative correlation with dropPct means higher signal -> fewer viewers leaving!
  const keys = /** @type {const} */ (['attention', 'motion', 'novelty', 'audio', 'speech', 'luma']);
  /** @type {Record<string, number>} */
  const dropCorrelations = {};
  for (const k of keys) {
    dropCorrelations[k] = pearsonCorrelation(aligned.map((a) => a[k]), drops);
  }

  const topRealDrops = aligned
    .slice()
    .sort((a, b) => b.dropPct - a.dropPct)
    .slice(0, 3)
    .map((d) => ({
      sec: d.sec,
      dropPct: d.dropPct,
      retentionAfter: r2(Math.max(0, d.retention - d.dropPct)),
      attention: d.attention,
      motion: d.motion,
      audio: d.audio,
      luma: d.luma,
    }));

  const retentionAt3s = retentionBySec[Math.min(3, retentionBySec.length - 1)].retention;
  const retentionEnd = retentionBySec[retentionBySec.length - 1].retention;
  const openingDrop = r2(Math.max(0, retentionBySec[0].retention - retentionAt3s));

  // Derive recommended thresholds from real viewer drop-off behavior
  const worstAttns = topRealDrops.map((d) => d.attention);
  const meanDropAttn = worstAttns.reduce((a, b) => a + b, 0) / Math.max(1, worstAttns.length);
  const valleyAttentionThr = Math.max(18, Math.min(45, Math.round(meanDropAttn + 6)));
  const maxPayoffSec = openingDrop >= 25 ? 0.8 : (openingDrop >= 15 ? 1.0 : 1.2);
  const tailDrop = retentionBySec.length >= 4
    ? r2(Math.max(0, retentionBySec[retentionBySec.length - 4].retention - retentionEnd))
    : 0;
  const maxDeadTailSec = tailDrop >= 8 ? 1.0 : 1.5;

  return {
    secondsAligned: n,
    retentionAt3s: r2(retentionAt3s),
    retentionEnd: r2(retentionEnd),
    opening3sDropPct: openingDrop,
    dropCorrelations,
    topRealDrops,
    recommendedThresholds: {
      maxPayoffSec,
      valleyAttentionThr,
      maxValleySec: 2.0,
      maxDeadTailSec,
    },
  };
}

/**
 * Safely load an existing .video-qa/calibration.json file.
 * @param {string} filePath
 */
export function loadCalibration(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const doc = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (doc?.protocol === CALIBRATION_PROTOCOL && doc?.thresholds) return doc;
  } catch { /* ignore invalid calibration file */ }
  return null;
}

/**
 * Import a real retention CSV/JSON, correlate with per-second attention signals,
 * and persist/update account calibration thresholds.
 * @param {string} videoPath
 * @param {string} retentionPath
 * @param {{ outputPath?: string, save?: boolean }} [opts]
 */
export async function runCalibrationAsync(videoPath, retentionPath, opts = {}) {
  if (!existsSync(retentionPath)) throw new Error(`Retention file not found: ${retentionPath}`);
  const attn = /** @type {any} */ (await runAttentionProbeAsync(videoPath));
  if (attn.status !== 'OK' || !Array.isArray(attn.curve) || !attn.curve.length) {
    throw new Error(`Could not measure attention curve for ${videoPath}`);
  }
  const rawText = readFileSync(retentionPath, 'utf8');
  const retentionBySec = parseRetentionCurve(rawText, attn.duration);
  const analysis = correlateRetentionWithAttention(retentionBySec, attn.curve);

  const outPath = opts.outputPath
    ? path.resolve(opts.outputPath)
    : path.join(path.dirname(videoPath), '.video-qa', 'calibration.json');

  const prev = loadCalibration(outPath);
  const prevSamples = Array.isArray(prev?.samples) ? prev.samples : [];
  const sampleEntry = {
    video: path.basename(videoPath),
    recordedAt: new Date().toISOString(),
    opening3sDropPct: analysis.opening3sDropPct,
    retentionAt3s: analysis.retentionAt3s,
    retentionEnd: analysis.retentionEnd,
    recommendedThresholds: analysis.recommendedThresholds,
  };
  const samples = [...prevSamples.filter((s) => s.video !== sampleEntry.video), sampleEntry];

  const avg = (key) => {
    const vals = samples.map((s) => Number(s.recommendedThresholds?.[key])).filter(Number.isFinite);
    return vals.length ? r2(vals.reduce((a, b) => a + b, 0) / vals.length) : analysis.recommendedThresholds[key];
  };
  const thresholds = {
    maxPayoffSec: avg('maxPayoffSec'),
    valleyAttentionThr: Math.round(avg('valleyAttentionThr')),
    maxValleySec: avg('maxValleySec'),
    maxDeadTailSec: avg('maxDeadTailSec'),
  };

  const doc = {
    protocol: CALIBRATION_PROTOCOL,
    updatedAt: new Date().toISOString(),
    sampleCount: samples.length,
    thresholds,
    samples,
  };

  if (opts.save !== false) {
    await atomicWriteJson(outPath, doc);
  }

  return {
    ok: true,
    status: 'OK',
    video: videoPath,
    retentionPath,
    ...(opts.save !== false ? { calibrationPath: outPath } : {}),
    ...analysis,
    accountThresholds: thresholds,
    sampleCount: samples.length,
  };
}
