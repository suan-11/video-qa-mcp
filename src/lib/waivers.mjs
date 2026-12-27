// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './proc.mjs';
import { FINDING_CODES, tierOf } from './tiers.mjs';

export const WAIVER_MIN_REASON = 12;
export const HOUSE_STYLE_THRESHOLD = 3;
export const RULE_REQUIRED_JUDGES = new Set(['external.error', 'external.warn']);

export const WAIVABLE_JUDGES = Object.fromEntries(
  Object.entries(FINDING_CODES)
    .filter(([, meta]) => meta.tier === 'reflex')
    .map(([code, meta]) => [code, meta.summary]),
);

function waiverReason(w) {
  return typeof w?.reason === 'string' ? w.reason.trim() : '';
}

function waiverBaseDir(filePath) {
  const dir = path.dirname(path.resolve(filePath));
  const name = path.basename(dir);
  const isConfigDir = (process.platform === 'win32' ? name.toLowerCase() : name) === '.video-qa';
  return isConfigDir ? path.dirname(dir) : dir;
}

/**
 * Validate a single waiver entry.
 * @param {any} w
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateWaiver(w) {
  const errors = [];
  if (!w || typeof w !== 'object') {
    return { ok: false, errors: ['Waiver entry must be an object'] };
  }
  if (!w.judge || typeof w.judge !== 'string') {
    errors.push('Missing judge (finding code to waive)');
  } else if (!Object.hasOwn(FINDING_CODES, w.judge)) {
    errors.push(`Unknown judge "${w.judge}"`);
  } else if (tierOf(w.judge) !== 'reflex') {
    errors.push(`Judge "${w.judge}" is tier "${tierOf(w.judge)}" and cannot be waived`);
  }

  if (!w.guard || typeof w.guard !== 'string' || !w.guard.trim()) {
    errors.push('Missing guard (verifiable evidence/condition for waiver)');
  }

  if (w.judge && RULE_REQUIRED_JUDGES.has(w.judge)) {
    const r = typeof w.rule === 'string' ? w.rule.trim() : '';
    if (!r || r === '*') {
      errors.push(`Judge "${w.judge}" requires a non-empty specific "rule" (wildcard "*" is forbidden)`);
    }
  } else if (w.rule !== undefined) {
    const r = typeof w.rule === 'string' ? w.rule.trim() : '';
    if (!r || r === '*') {
      errors.push('Optional "rule" must be a non-empty string (wildcard "*" is forbidden)');
    }
  }

  if (w.target !== undefined && (typeof w.target !== 'string' || !w.target.trim())) {
    errors.push('Optional "target" must be a non-empty file path');
  }

  if (waiverReason(w).length < WAIVER_MIN_REASON) {
    errors.push(`Reason must be >= ${WAIVER_MIN_REASON} characters specific to this video`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Audit a list of waiver entries for structural validity, verbatim reuse, and house-style promotion.
 * @param {any[]} waivers
 * @param {string} [baseDir] Directory for resolving relative waiver targets.
 * @param {string|string[]|null} [targetPaths] Without targets only global waivers are active.
 */
export function auditWaivers(waivers, baseDir = process.cwd(), targetPaths = null) {
  const list = Array.isArray(waivers) ? waivers : [];
  const reasonCounts = new Map();
  for (const w of list) {
    const r = waiverReason(w);
    if (r) reasonCounts.set(r, (reasonCounts.get(r) || 0) + 1);
  }
  const dupReasons = new Set([...reasonCounts.entries()].filter(([, n]) => n >= 2).map(([r]) => r));

  const valid = [];
  const invalid = [];
  const reused = [];
  const judgeCounts = new Map();

  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    const check = validateWaiver(w);
    const reason = waiverReason(w);
    const isReused = Boolean(reason && dupReasons.has(reason));
    if (isReused) reused.push(reason);

    if (!check.ok || isReused) {
      invalid.push({
        index: i,
        judge: typeof w?.judge === 'string' ? w.judge : '(missing)',
        structuralInvalid: !check.ok,
        reused: isReused,
        errors: isReused ? [...check.errors, 'Reason reused verbatim across multiple waivers'] : check.errors,
      });
      continue;
    }

    valid.push({ index: i, waiver: w });
    const rule = typeof w.rule === 'string' && w.rule.trim() ? w.rule.trim() : '';
    const countKey = rule ? `${w.judge}:${rule}` : w.judge;
    judgeCounts.set(countKey, (judgeCounts.get(countKey) || 0) + 1);
  }

  const houseStyle = [...judgeCounts.entries()]
    .filter(([, count]) => count >= HOUSE_STYLE_THRESHOLD)
    .map(([judge, count]) => ({ judge, count }));

  // Keep the root with the audit so per-finding lookups use the same scope as initial loading.
  const audit = { valid, invalid, reused: [...new Set(reused)], houseStyle, baseDir };
  return { ...audit, ...activeWaiversForTarget(audit, targetPaths) };
}

/** @typedef {{ valid: Array<{ waiver: { judge: string, target?: string, rule?: string } }>, baseDir?: string }} WaiverScope */

/**
 * Filter valid blanket judges and rule-scoped waivers by optional target path(s).
 * Waivers without `target` apply globally within the directory.
 * @param {WaiverScope} audit
 * @param {string | string[] | null | undefined} targetPaths
 * @returns {{ activeJudges: Set<string>, activeRuleWaivers: Map<string, Set<string>> }}
 */
export function activeWaiversForTarget(audit, targetPaths) {
  const list = Array.isArray(targetPaths)
    ? targetPaths
    : (targetPaths ? [targetPaths] : []);
  const resolved = list.filter((p) => typeof p === 'string' && p.trim()).map((p) => path.resolve(p));
  const activeJudges = new Set();
  /** @type {Map<string, Set<string>>} */
  const activeRuleWaivers = new Map();
  for (const item of audit.valid) {
    if (item.waiver.target !== undefined) {
      const target = path.resolve(audit.baseDir ?? process.cwd(), item.waiver.target.trim().replace(/\\/g, '/'));
      if (!resolved.some((abs) => path.relative(target, abs) === '')) continue;
    }
    const rule = typeof item.waiver?.rule === 'string' ? item.waiver.rule.trim() : '';
    if (rule) {
      if (!activeRuleWaivers.has(item.waiver.judge)) activeRuleWaivers.set(item.waiver.judge, new Set());
      activeRuleWaivers.get(item.waiver.judge).add(rule);
    } else {
      activeJudges.add(item.waiver.judge);
    }
  }
  return { activeJudges, activeRuleWaivers };
}

/**
 * Filter valid waiver judges by optional target path(s).
 * @param {WaiverScope} audit
 * @param {string | string[] | null | undefined} targetPaths
 * @returns {Set<string>}
 */
export function activeJudgesForTarget(audit, targetPaths) {
  return activeWaiversForTarget(audit, targetPaths).activeJudges;
}

/**
 * Load and audit a waivers JSON file if it exists, optionally scoped to target path(s).
 * @param {string|null|undefined} filePath
 * @param {string|string[]|null|undefined} [targetPaths]
 */
export function loadAndAuditWaivers(filePath, targetPaths) {
  if (!filePath || !existsSync(filePath)) {
    return { exists: false, path: filePath ?? null, waivers: [], audit: auditWaivers([]) };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return {
      exists: true,
      path: filePath,
      parseError: `Failed to parse waivers file: ${err.message}`,
      waivers: [],
      audit: auditWaivers([]),
    };
  }
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.waivers) ? raw.waivers : null);
  if (!list) {
    return {
      exists: true,
      path: filePath,
      parseError: 'Waivers JSON must be an array or { waivers: [...] }',
      waivers: [],
      audit: auditWaivers([]),
    };
  }
  const audit = auditWaivers(list, waiverBaseDir(filePath), targetPaths);
  return { exists: true, path: filePath, waivers: list, audit };
}

/**
 * Add a validated waiver entry to a waivers JSON file atomically.
 * @param {string} filePath
 * @param {{ judge: string, guard: string, reason: string, target?: string, rule?: string }} entry
 */
export async function addWaiverEntry(filePath, entry) {
  const check = validateWaiver(entry);
  if (!check.ok) {
    throw new Error(`Invalid waiver: ${check.errors.join('; ')}`);
  }
  const loaded = loadAndAuditWaivers(filePath);
  if (loaded.parseError) throw new Error(loaded.parseError);

  const nextEntry = {
    judge: entry.judge,
    guard: entry.guard.trim(),
    reason: entry.reason.trim(),
    ...(entry.rule ? { rule: String(entry.rule).trim() } : {}),
    ...(entry.target ? { target: String(entry.target).trim() } : {}),
    createdAt: new Date().toISOString(),
  };

  const nextList = [...loaded.waivers, nextEntry];
  const audit = auditWaivers(nextList, waiverBaseDir(filePath));
  const reusedMatch = audit.invalid.find((inv) => inv.index === nextList.length - 1 && inv.reused);
  if (reusedMatch) {
    throw new Error('Waiver reason is identical to an existing waiver; write a specific reason for this case');
  }

  await atomicWriteJson(filePath, { schema: 'video-qa.waivers/1', waivers: nextList });
  return { entry: nextEntry, audit };
}
