// @ts-check
import path from 'node:path';
import { applyWaiversAndSummarize } from './tiers.mjs';
import { classifyMediaFindings, incompleteVideoProbes, scanVideoFullAsync } from './media-scan.mjs';
import { runHookProbeAsync } from './hook-probe.mjs';
import { runAttentionProbeAsync } from './attention-probe.mjs';
import { runRhythmProbeAsync } from './rhythm-probe.mjs';

export function incompleteProbes(gates) {
  return Object.entries(gates ?? {}).flatMap(([name, probe]) =>
    probe?.incompleteProbes?.length ? probe.incompleteProbes : probe?.status === 'INSUFFICIENT_DATA' ? [name] : []);
}

/**
 * Compute a deterministic 0-100 release readiness score across any set of gate outputs.
 * @param {Record<string, any>} gates
 */
export function computeReadinessScore(gates) {
  let floorActive = 0;
  let reflexActive = 0;
  let finishActive = 0;
  /** @type {number[]} */
  const subScores = [];

  for (const g of Object.values(gates || {})) {
    if (!g || typeof g !== 'object') continue;
    floorActive += g.tiers?.floor?.active ?? 0;
    reflexActive += g.tiers?.reflex?.active ?? 0;
    finishActive += g.tiers?.finish?.active ?? 0;
    if (Number.isFinite(g.metrics?.hookScore)) subScores.push(g.metrics.hookScore);
    if (Number.isFinite(g.attentionScore)) subScores.push(g.attentionScore);
    if (Number.isFinite(g.metrics?.coverScore)) subScores.push(g.metrics.coverScore);
  }

  // Missing measurements carry the same score penalty as a warning. Disabled probes are absent.
  const warnings = reflexActive + incompleteProbes(gates).length;
  const gateScore = Math.max(0, 100 - floorActive * 35 - Math.min(55, warnings * 7) - Math.min(10, finishActive * 2));
  const subAvg = subScores.length ? subScores.reduce((a, b) => a + b, 0) / subScores.length : gateScore;
  let score = Math.round(0.65 * gateScore + 0.35 * subAvg);
  if (floorActive > 0) score = Math.min(score, 25);
  return Math.max(0, Math.min(100, score));
}

async function auditSingleVersion(videoPath, opts = {}) {
  const abs = path.resolve(videoPath);
  const [vidScan, hookRes, attnRes, rhythmRes] = await Promise.all([
    scanVideoFullAsync(abs, {
      safeZone: opts.safeZone ?? 'none',
      platform: opts.platform ?? 'none',
    }),
    runHookProbeAsync(abs),
    runAttentionProbeAsync(abs),
    opts.includeRhythm ? runRhythmProbeAsync(abs, { events: 'both' }) : Promise.resolve(null),
  ]);

  const mediaFindings = classifyMediaFindings(vidScan.scan, { platform: opts.platform });
  const vidTiered = applyWaiversAndSummarize([
    ...mediaFindings,
    ...(vidScan.motion.findings ?? []),
    ...(vidScan.safeZone?.findings ?? []),
  ]);
  const hookTiered = applyWaiversAndSummarize(hookRes.findings ?? []);
  const attnTiered = applyWaiversAndSummarize(attnRes.findings ?? []);
  const rhythmTiered = rhythmRes ? applyWaiversAndSummarize(rhythmRes.findings ?? []) : null;

  const gates = {
    video: { ...vidScan, tiers: vidTiered.tiers, findings: vidTiered.findings,
      incompleteProbes: incompleteVideoProbes(vidScan.motion, vidScan.safeZone) },
    hook: { ...hookRes, tiers: hookTiered.tiers, findings: hookTiered.findings },
    attention: { ...attnRes, tiers: attnTiered.tiers, findings: attnTiered.findings },
    ...(rhythmRes && rhythmTiered ? { rhythm: { ...rhythmRes, tiers: rhythmTiered.tiers, findings: rhythmTiered.findings } } : {}),
  };

  // Keep the originating probe local to the comparison. A missing measurement
  // on the other version is not evidence that a finding appeared or went away.
  const sources = new Map();
  for (const [name, findings] of Object.entries({
    motion: vidScan.motion.findings, safeZone: vidScan.safeZone?.findings,
    hook: hookTiered.findings, attention: attnTiered.findings, rhythm: rhythmTiered?.findings,
  })) {
    for (const f of findings ?? []) sources.set(f.code, name);
  }
  const allFindings = Object.values(gates).flatMap(g => g.findings);
  const codeSources = new Map(allFindings.map(f => [f.tier + ':' + f.code, sources.get(f.code)]));
  const floor = vidTiered.tiers.floor.active + hookTiered.tiers.floor.active + attnTiered.tiers.floor.active + (rhythmTiered?.tiers.floor.active ?? 0);
  const reflex = vidTiered.tiers.reflex.active + hookTiered.tiers.reflex.active + attnTiered.tiers.reflex.active + (rhythmTiered?.tiers.reflex.active ?? 0);
  const finish = vidTiered.tiers.finish.active + hookTiered.tiers.finish.active + attnTiered.tiers.finish.active + (rhythmTiered?.tiers.finish.active ?? 0);
  const readinessScore = computeReadinessScore(gates);

  const attnAny = /** @type {any} */ (attnRes);
  return {
    file: abs,
    duration: Number((vidScan.scan.duration || 0).toFixed(3)),
    readinessScore,
    incompleteProbes: incompleteProbes(gates),
    hookScore: hookRes.metrics?.hookScore ?? null,
    attentionScore: attnAny.attentionScore ?? null,
    deadTailSec: attnAny.deadTailSec ?? null,
    meanLuma: attnAny.color?.meanLuma ?? null,
    loudnessLufs: vidScan.scan.loudness?.i ?? null,
    rhythmOnBeatRatio: rhythmRes?.status === 'OK' ? rhythmRes.onBeatRatio : null,
    tiers: { floor, reflex, finish },
    codes: [...codeSources.keys()],
    codeSources,
    curve: attnAny.curve ?? [],
  };
}

/**
 * Compare two video drafts (v1 vs v2) deterministically across video, hook, attention, and optional rhythm.
 * @param {string} videoA
 * @param {string} videoB
 * @param {{ platform?: string, safeZone?: string, includeRhythm?: boolean }} [opts]
 */
export async function compareVideosAsync(videoA, videoB, opts = {}) {
  const [{ codeSources: sources1, ...v1 }, { codeSources: sources2, ...v2 }] = await Promise.all([
    auditSingleVersion(videoA, opts),
    auditSingleVersion(videoB, opts),
  ]);

  const set1 = new Set(v1.codes);
  const set2 = new Set(v2.codes);
  const fixedFindings = v1.codes.filter(c => !set2.has(c) && !v2.incompleteProbes.includes(sources1.get(c)));
  const newFindings = v2.codes.filter(c => !set1.has(c) && !v1.incompleteProbes.includes(sources2.get(c)));
  const persistingFindings = v1.codes.filter((c) => set2.has(c));

  const readinessDelta = v2.readinessScore - v1.readinessScore;
  const hookScoreDelta = (v1.hookScore !== null && v2.hookScore !== null) ? v2.hookScore - v1.hookScore : null;
  const attentionScoreDelta = (v1.attentionScore !== null && v2.attentionScore !== null) ? v2.attentionScore - v1.attentionScore : null;
  const reflexDelta = v2.tiers.reflex - v1.tiers.reflex;
  const floorDelta = v2.tiers.floor - v1.tiers.floor;

  const totalSecs = Math.max(v1.curve.length, v2.curve.length);
  const perSecondAttentionDelta = [];
  for (let s = 0; s < totalSecs; s++) {
    const a = v1.curve[s]?.attention ?? null;
    const b = v2.curve[s]?.attention ?? null;
    perSecondAttentionDelta.push({
      sec: s,
      v1: a,
      v2: b,
      delta: a === null || b === null ? null : b - a,
    });
  }

  let verdict = 'UNCHANGED';
  const coverageChanged = v1.incompleteProbes.some(p => !v2.incompleteProbes.includes(p)) ||
    v2.incompleteProbes.some(p => !v1.incompleteProbes.includes(p));
  if (coverageChanged && floorDelta === 0) {
    verdict = 'MIXED';
  } else if (floorDelta > 0 || (readinessDelta <= -3 && reflexDelta >= 0)) {
    verdict = 'REGRESSED';
  } else if (floorDelta < 0 || (readinessDelta >= 3 && reflexDelta <= 0) || (reflexDelta < 0 && newFindings.length === 0)) {
    verdict = 'IMPROVED';
  } else if (fixedFindings.length > 0 || newFindings.length > 0 || readinessDelta !== 0) {
    verdict = 'MIXED';
  }

  return {
    ok: true,
    verdict,
    v1: { ...v1, curve: undefined },
    v2: { ...v2, curve: undefined },
    deltas: {
      readinessDelta,
      hookScoreDelta,
      attentionScoreDelta,
      floorDelta,
      reflexDelta,
      deadTailDelta: (v1.deadTailSec !== null && v2.deadTailSec !== null) ? Number((v2.deadTailSec - v1.deadTailSec).toFixed(2)) : null,
    },
    fixedFindings,
    newFindings,
    persistingFindings,
    perSecondAttentionDelta,
  };
}
