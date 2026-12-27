// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { assertDistinctOutput, atomicWriteJson } from './proc.mjs';
import { runAttentionProbeAsync } from './attention-probe.mjs';

export const CALIBRATION_PROTOCOL = 'video-qa.calibration/1';
const r3 = (x) => Number(x.toFixed(3));
const r2 = (x) => Number(x.toFixed(2));

/**
 * Parse a retention curve from B站 / YouTube Studio CSV or JSON.
 * Supports:
 *   - CSV with headers like `second,retention`, `time,retention`, `时间,留存率`, `percent,retention`
 *   - JSON array `[{ sec|time|second|percent, retention|value }]` or `{ curve|points: [...] }`
 * Returns normalized retention at integer seconds and the last measured endpoint, if later.
 * @param {string} rawText
 * @param {number} durationSec
 * @returns {Array<{ sec: number, retention: number }>}
 */
export function parseRetentionCurve(rawText, durationSec) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new Error('Retention file is empty');
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error('Invalid duration for retention curve');
  const secCount = Math.ceil(durationSec);
  /** @type {Array<{ t: number, r: number, marked: boolean }>} */
  const raw = [];
  let isPercentAxis;
  let explicitRetentionPercent = false;
  function addPoint(time, retention, percentAxis = undefined) {
    if (!['number', 'string'].includes(typeof time) || !['number', 'string'].includes(typeof retention)) {
      throw new Error('Expected valid retention points with a time and a value');
    }
    const x = String(time).trim();
    const y = String(retention).trim();
    const t = x.replace(/%$/, '').trim();
    const r = y.replace(/%$/, '').trim();
    if (!t || !r || !Number.isFinite(Number(t)) || !Number.isFinite(Number(r)) || Number(t) < 0 || Number(r) < 0) {
      throw new Error('Expected valid retention points with non-negative time and retention');
    }
    // An unlabelled zero is the same origin on either axis.
    const percent = x.endsWith('%') ? true : percentAxis ?? (Number(t) === 0 ? undefined : false);
    if (isPercentAxis !== undefined && percent !== undefined && percent !== isPercentAxis) {
      throw new Error('Mixed seconds and percentages in retention timestamps');
    }
    isPercentAxis ??= percent;
    raw.push({ t: Number(t), r: Number(r), marked: y.endsWith('%') });
  }

  if (text.startsWith('{') || text.startsWith('[')) {
    const doc = JSON.parse(text);
    const list = Array.isArray(doc) ? doc : (doc.curve ?? doc.points ?? doc.data ?? []);
    if (!Array.isArray(list) || !list.length) throw new Error('Retention JSON has no points array');
    for (const item of list) {
      const seconds = item?.sec ?? item?.second ?? item?.time ?? item?.t;
      addPoint(seconds ?? item?.percent, item?.retention ?? item?.value ?? item?.rate ?? item?.r, seconds == null);
    }
  } else {
    const lines = text.split(/\r\n?|\n/).map((l) => l.trim()).filter(Boolean);
    let startIdx = 0;
    let percentColumn;
    const [axis, value] = lines[0].split(/[,\t;]/);
    // A numeric first row may include an exponent or an invalid value such as NaN.
    if (/^[a-zA-Z\u4e00-\u9fff]/.test(axis) && !/^(nan|infinity)\s*$/i.test(axis)) {
      if (/percent|进度|%/i.test(axis)) percentColumn = true;
      explicitRetentionPercent = /%/.test(value);
      startIdx = 1;
    }
    for (let i = startIdx; i < lines.length; i++) {
      const cols = lines[i].split(/[,\t;]/).map((s) => s.trim());
      /** @type {string | number} */
      let tVal = cols[0];
      if (/^\d+:\d{2}/.test(cols[0])) {
        const parts = cols[0].split(':').map(Number);
        tVal = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
      }
      addPoint(tVal, cols[1], percentColumn);
    }
  }

  const usable = raw.filter(p => p.t <= (isPercentAxis ? 100 : durationSec));
  if (usable.length < 2) throw new Error(`Need >= 2 valid retention points within the video (parsed ${usable.length})`);

  // Infer a fractional scale only for unmarked values. A literal 1% is one percent.
  const scaleR = !explicitRetentionPercent && usable.every(p => !p.marked && p.r <= 1.5) ? 100 : 1;
  const points = usable
    .map((p) => ({
      t: isPercentAxis ? (p.t / 100) * durationSec : p.t,
      r: Math.max(0, Math.min(100, p.r * scaleR)),
    }))
    .sort((a, b) => a.t - b.t);
  if (points.some((p, i) => i > 0 && p.t === points[i - 1].t)) {
    throw new Error('Duplicate retention timestamps');
  }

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
  // A four-second clip has four attention intervals but can have five retention boundaries.
  const last = points.at(-1);
  if (last.t > secCount - 1) perSec.push({ sec: last.t, retention: r2(last.r) });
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
  const intervals = Math.min(retentionBySec.length - 1, attentionCurve.length);
  for (let s = 0; s < intervals; s++) {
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

// Keep the same lower bounds as the corresponding hook and attention options.
function validThresholds(values) {
  const bounds = { maxPayoffSec: 0.1, maxValleySec: 0.5, maxDeadTailSec: 0.2, valleyAttentionThr: 0 };
  const keys = Object.keys(bounds).filter(key => values?.[key] !== undefined);
  return keys.length > 0 && keys.every(key => Number.isFinite(values[key]) && values[key] >= bounds[key]) &&
    !(values.valleyAttentionThr > 100);
}

/** A missing automatic calibration is normal. An unreadable one must not be overwritten. */
export function loadCalibration(filePath, required = false) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    if (!required && err.code === 'ENOENT') return null;
    throw new Error(`Cannot read calibration file ${filePath}: ${err.message}`);
  }
  if (doc?.protocol !== CALIBRATION_PROTOCOL || !validThresholds(doc.thresholds)) {
    throw new Error(`Invalid calibration protocol or thresholds: ${filePath}`);
  }
  if (doc.samples !== undefined && (!Array.isArray(doc.samples) || doc.samples.some(s => {
    const video = s?.videoPath ?? s?.video;
    return typeof video !== 'string' || !video.trim() || !validThresholds(s.recommendedThresholds);
  }))) {
    throw new Error(`Invalid calibration samples: ${filePath}`);
  }
  return doc;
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
  const outPath = opts.outputPath
    ? path.resolve(opts.outputPath)
    : path.join(path.dirname(videoPath), '.video-qa', 'calibration.json');
  if (opts.save !== false) assertDistinctOutput(outPath, [videoPath, retentionPath]);
  const attn = /** @type {any} */ (await runAttentionProbeAsync(videoPath));
  if (attn.status !== 'OK' || !Array.isArray(attn.curve) || !attn.curve.length) {
    throw new Error(`Could not measure attention curve for ${videoPath}`);
  }
  const rawText = readFileSync(retentionPath, 'utf8');
  const retentionBySec = parseRetentionCurve(rawText, attn.duration);
  const analysis = correlateRetentionWithAttention(retentionBySec, attn.curve);

  const prev = loadCalibration(outPath);
  const prevSamples = Array.isArray(prev?.samples) ? prev.samples : [];
  const calibrationDir = path.dirname(outPath);
  const relativeVideo = path.relative(calibrationDir, videoPath).split(path.sep).join('/');
  const sampleEntry = {
    video: path.basename(videoPath),
    videoPath: relativeVideo,
    recordedAt: new Date().toISOString(),
    opening3sDropPct: analysis.opening3sDropPct,
    retentionAt3s: analysis.retentionAt3s,
    retentionEnd: analysis.retentionEnd,
    recommendedThresholds: analysis.recommendedThresholds,
  };
  // Legacy entries only stored basenames. Resolve them against the default
  // project root so a same-named file in a different directory cannot evict one.
  const legacyRoot = path.basename(calibrationDir) === '.video-qa' ? path.dirname(calibrationDir) : calibrationDir;
  const samples = prevSamples.filter((s) => {
    const previous = s.videoPath ? path.resolve(calibrationDir, s.videoPath) : path.resolve(legacyRoot, s.video);
    return path.relative(previous, videoPath) !== '';
  });
  samples.push(sampleEntry);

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
