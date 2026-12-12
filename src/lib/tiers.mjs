// @ts-check
/**
 * Three-tier verdict model:
 *   - floor:  non-negotiable correctness/honesty gate (cannot be waived)
 *   - reflex: default quality gate (warns by default, fails under --strict, waivable with evidence)
 *   - finish: craft/polish telemetry (never fails, even under --strict)
 */

export const TIERS = {
  floor: 'Must pass (correctness/honesty, never waivable)',
  reflex: 'Default quality gate (waivable with evidence; fails under --strict)',
  finish: 'Polish telemetry (informational only)',
};

export const TIER_ORDER = ['floor', 'reflex', 'finish'];

/** @typedef {{ code: string, tier?: 'floor'|'reflex'|'finish', message: string, at?: number|null, detail?: any, sourceWaived?: boolean }} Finding */

/**
 * Canonical finding code registry.
 * @type {Record<string, { tier: 'floor'|'reflex'|'finish', summary: string }>}
 */
export const FINDING_CODES = {
  // Floor
  'decode.corrupt': { tier: 'floor', summary: 'Corrupt stream or ffmpeg decode failure' },
  'media.no_video': { tier: 'floor', summary: 'Input file contains no video stream' },
  'spec.size_mismatch': { tier: 'floor', summary: 'Actual video dimensions differ from expected size' },
  'spec.fps_mismatch': { tier: 'floor', summary: 'Actual frame rate differs from expected fps' },
  'spec.duration_mismatch': { tier: 'floor', summary: 'Actual duration differs from expected duration' },
  'spec.audio_mismatch': { tier: 'floor', summary: 'Audio stream presence differs from expected audio spec' },
  'spec.invalid_expectation': { tier: 'floor', summary: 'Invalid expectation parameter format' },
  'waiver.invalid': { tier: 'floor', summary: 'Waiver entry is malformed or cites an unknown judge' },
  'captions.invalid_timing': { tier: 'floor', summary: 'Subtitle cue has invalid time range or out-of-order timestamps' },
  'external.invalid_report': { tier: 'floor', summary: 'External QA report is missing, malformed, or unrecognized' },

  // Reflex
  'black.mid_film': { tier: 'reflex', summary: 'Mid-video black flash or blank segment detected' },
  'freeze.long_hold': { tier: 'reflex', summary: 'Frozen frame span exceeds max threshold' },
  'audio.silent': { tier: 'reflex', summary: 'Audio track peak is effectively silent (<= -60 dB)' },
  'density.static_span': { tier: 'reflex', summary: 'Continuous near-static span exceeds threshold (PPT hold)' },
  'density.sparse_windows': { tier: 'reflex', summary: 'Too many low-motion 2s windows relative to video mean' },
  'motion.crowded_area': { tier: 'reflex', summary: 'Median changed screen area exceeds 1/3 rule' },
  'motion.uniform_drift': { tier: 'reflex', summary: 'Frame-diff CV too low (uniform drift without punctuation)' },
  'layout.safe_zone_intrusion': { tier: 'reflex', summary: 'High-contrast foreground content intrudes into platform UI safe-zone margin' },
  'rhythm.off_beat': { tier: 'reflex', summary: 'Cuts drift outside beat tolerance' },
  'facts.unverified_number': { tier: 'reflex', summary: 'Numeric claim not found in facts file' },
  'captions.past_eof': { tier: 'reflex', summary: 'Subtitle cue extends beyond media duration' },
  'captions.overlap': { tier: 'reflex', summary: 'Adjacent subtitle cues overlap in time' },
  'captions.silent_cue': { tier: 'reflex', summary: 'Subtitle cue spans silent speech-band audio' },
  'captions.unsubtitled_speech': { tier: 'reflex', summary: 'Sustained speech-band audio occurs without covering subtitle cue' },
  'waiver.reused_reason': { tier: 'reflex', summary: 'Boilerplate waiver reason reused verbatim' },
  'external.error': { tier: 'reflex', summary: 'External engine QA error finding (requires rule-scoped waiver)' },
  'external.warn': { tier: 'reflex', summary: 'External engine QA warning finding (requires rule-scoped waiver)' },

  // Finish
  'black.fade_in': { tier: 'finish', summary: 'Opening fade-in black interval' },
  'black.fade_out': { tier: 'finish', summary: 'Closing fade-out black interval' },
  'audio.loudness_offset': { tier: 'finish', summary: 'Integrated loudness deviates from -14 LUFS target' },
  'audio.true_peak_high': { tier: 'finish', summary: 'True peak exceeds -1.0 dBTP ceiling' },
  'audio.lra_wide': { tier: 'finish', summary: 'Loudness range (LRA) exceeds target' },
  'audio.hot_peak': { tier: 'finish', summary: 'Audio peak near 0 dBFS clipping ceiling' },
  'motion.crowded_blocks': { tier: 'finish', summary: 'Median simultaneous moving clusters exceeds threshold' },
  'loop.seam_gap': { tier: 'finish', summary: 'Loop seam first/last frame difference exceeds threshold' },
  'captions.cps_too_high': { tier: 'finish', summary: 'Subtitle reading speed exceeds comfortable chars/sec or cue flashes too briefly' },
  'waiver.house_style': { tier: 'finish', summary: 'Same judge waived >= 3 times (promote to house style)' },
  'external.note': { tier: 'finish', summary: 'External engine QA informational note' },
};

/**
 * Look up tier for a finding code (unknown defaults to reflex to prevent silent Floor inflation).
 * @param {string} code
 * @returns {'floor'|'reflex'|'finish'}
 */
export function tierOf(code) {
  return FINDING_CODES[code]?.tier ?? 'reflex';
}

/**
 * Apply active waivers to findings (Floor findings can never be waived).
 * @param {Finding[]} findings
 * @param {Set<string>} [activeWaivedJudges]
 * @param {Map<string, Set<string>> | null} [activeRuleWaivers]
 */
export function applyWaiversAndSummarize(findings, activeWaivedJudges = new Set(), activeRuleWaivers = null) {
  const normalized = findings.map((f) => {
    const tier = f.tier || tierOf(f.code);
    const rule = f.detail?.rule ? String(f.detail.rule) : '';
    const waived = tier === 'reflex' && (
      f.sourceWaived === true ||
      activeWaivedJudges.has(f.code) ||
      Boolean(rule && activeRuleWaivers?.get(f.code)?.has(rule))
    );
    return { ...f, tier, waived };
  });

  const tiers = {
    floor: { active: 0, waived: 0, codes: [] },
    reflex: { active: 0, waived: 0, codes: [] },
    finish: { active: 0, waived: 0, codes: [] },
  };

  for (const item of normalized) {
    const bucket = tiers[item.tier];
    if (item.waived) {
      bucket.waived++;
    } else {
      bucket.active++;
      if (!bucket.codes.includes(item.code)) bucket.codes.push(item.code);
    }
  }

  return { findings: normalized, tiers };
}

/**
 * Compute final pass/fail status from tiered counts and strictness.
 * @param {{ floor: { active: number }, reflex: { active: number } }} tiers
 * @param {boolean} strict
 * @returns {boolean}
 */
export function isGatePassing(tiers, strict = false) {
  if (tiers.floor.active > 0) return false;
  if (strict && tiers.reflex.active > 0) return false;
  return true;
}
