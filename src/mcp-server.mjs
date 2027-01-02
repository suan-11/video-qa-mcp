// @ts-check
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { applyWaiversAndSummarize, isGatePassing, probePassed } from './lib/tiers.mjs';
import { activeWaiversForTarget, loadAndAuditWaivers } from './lib/waivers.mjs';
import { assessExpectations, checkLoopSeamAsync, classifyMediaFindings, incompleteVideoProbes, scanVideoFullAsync } from './lib/media-scan.mjs';
import { runRhythmProbeAsync } from './lib/rhythm-probe.mjs';
import { runBeatMapAsync } from './lib/beat-map.mjs';
import { runHookProbeAsync } from './lib/hook-probe.mjs';
import { runAttentionProbeAsync } from './lib/attention-probe.mjs';
import { runCoverProbeAsync } from './lib/cover-probe.mjs';
import { runReframeProbeAsync } from './lib/reframe-probe.mjs';
import { compareVideosAsync } from './lib/compare.mjs';
import { loadCalibration, runCalibrationAsync } from './lib/calibrate.mjs';
import { verifyFactsAgainstFiles } from './lib/facts-probe.mjs';
import { runCaptionsProbeAsync } from './lib/captions-probe.mjs';
import { checkRenderJsonTextLegibility, loadExternalReport } from './lib/external-reports.mjs';
import { runAttentionScore } from './lib/score.mjs';
import {
  assertValidRequestId,
  getBlindReviewStatus,
  prepareBlindReview,
  prepareCompareBlindReview,
  readBlindArtifactImages,
  reviewRootDir,
  verifyBlindReview,
  verifyCompareBlindReview,
} from './lib/blind-review.mjs';
import { getPromptResult, PROMPTS } from './lib/prompts.mjs';

const PKG_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = { name: 'video-qa-mcp', version: PKG_VERSION };

export const TOOLS = [
  {
    name: 'qa_score',
    description: 'Compute ai-anim attention rhythm, focus, complexity, and repetition scores from a rendered video or an attention.json report.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['input_path'],
      properties: {
        input_path: { type: 'string', description: 'Rendered video or sampled attention JSON.' },
        events_path: { type: 'string', description: 'Optional rhythm.json to supply the role timeline.' },
        profile: { type: 'string', enum: ['bit', 'aigen'] },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_video',
    description: 'Run deterministic FFmpeg video QA: decode, black/freeze, event density, 1/3 motion concurrency, uniform drift, loudness, and expectation checks (omitted specs report NOT_CHECKED).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['video_path'],
      properties: {
        video_path: { type: 'string' },
        expect_size: { type: 'string', description: 'WxH e.g. 1920x1080' },
        expect_fps: { type: 'number', minimum: 1 },
        expect_duration: { type: 'number', minimum: 0.1 },
        expect_audio: { type: 'string', enum: ['required', 'none'] },
        check_loop: { type: 'boolean', default: false },
        max_static_sec: { type: 'number', minimum: 0.5, default: 3.5 },
        max_area_share: { type: 'number', minimum: 0.05, maximum: 1, default: 0.33 },
        min_motion_cv: { type: 'number', minimum: 0, default: 0.3 },
        safe_zone: { type: 'string', enum: ['none', 'auto', 'portrait', 'landscape'], default: 'none' },
        platform: { type: 'string', enum: ['none', 'tiktok', 'reels', 'shorts', 'youtube', 'bilibili', 'douyin', 'xiaohongshu', 'channels'], default: 'none' },
        external_report_path: { type: 'string', description: 'JSON report from ai-anim, raea, or HyperFrames.' },
        render_json_path: { type: 'string', description: 'Optional raea render.json for mobile text legibility check.' },
        check_reframe: { type: 'boolean', default: false },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'beat_map',
    description: 'Export pre-render beat map (BPM, downbeats, bars, 8-bar phrases, drop, frame numbers) to beats.json.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['media_path'],
      properties: {
        media_path: { type: 'string' },
        output_path: { type: 'string' },
        fps: { type: 'number', minimum: 1, default: 30 },
        beats_per_bar: { type: 'number', minimum: 1, default: 4 },
        phrase_bars: { type: 'number', minimum: 1, default: 8 },
        bpm: { type: 'number', minimum: 20, maximum: 300 },
      },
    },
  },
  {
    name: 'qa_hook',
    description: 'Check opening 0-3s hook: late payoff, dark text/title card, small/overloaded opening text, black flash, freeze, dim/silent open, hookScore.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['video_path'],
      properties: {
        video_path: { type: 'string' },
        max_payoff_sec: { type: 'number', minimum: 0.1, default: 1.0 },
        text_card_min_sec: { type: 'number', minimum: 0.1, default: 0.6 },
        freeze_min_sec: { type: 'number', minimum: 0.2, default: 0.8 },
        min_text_pct: { type: 'number', minimum: 0.5, maximum: 20, default: 2.5 },
        max_text_lines: { type: 'number', minimum: 1, default: 10 },
        calibration_path: { type: 'string' },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_attention',
    description: 'Predict per-second attention curve, top drop-off risks, >2s stimulus valleys, >1.5s dead tail, audio dynamics/SFX coverage, and RGB color.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['video_path'],
      properties: {
        video_path: { type: 'string' },
        max_valley_sec: { type: 'number', minimum: 0.5, default: 2.0 },
        max_dead_tail_sec: { type: 'number', minimum: 0.2, default: 1.5 },
        calibration_path: { type: 'string' },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_cover',
    description: 'Audit thumbnail at 240px feed size: contrast, subject fill, 16:9->4:3 crop safety, title length, and optional 0-3s video hook match.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['cover_path'],
      properties: {
        cover_path: { type: 'string' },
        video_path: { type: 'string' },
        title: { type: 'string' },
        check_crop_4x3: { type: 'boolean', default: true },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_compare',
    description: 'Compare two video versions (v1 vs v2) across readiness, hook, attention, findings diff, and per-second deltas.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['video_a', 'video_b'],
      properties: {
        video_a: { type: 'string' },
        video_b: { type: 'string' },
        platform: { type: 'string', enum: ['none', 'tiktok', 'reels', 'shorts', 'youtube', 'bilibili', 'douyin', 'xiaohongshu', 'channels'], default: 'none' },
        include_rhythm: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_calibrate',
    description: 'Import real platform retention CSV/JSON, correlate with per-second signals, and calibrate account QA thresholds.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['video_path', 'retention_path'],
      properties: {
        video_path: { type: 'string' },
        retention_path: { type: 'string' },
        output_path: { type: 'string' },
        save: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'qa_rhythm',
    description: 'Check cut & visual-accent beat alignment and drop hit. Accepts cuts, timeline_path, beats_path, or music_path.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['media_path'],
      properties: {
        media_path: { type: 'string' },
        cuts: { type: 'array', items: { type: 'number', minimum: 0 } },
        timeline_path: { type: 'string' },
        music_path: { type: 'string' },
        beats_path: { type: 'string' },
        events: { type: 'string', enum: ['cuts', 'accents', 'both'], default: 'both' },
        bpm: { type: 'number', minimum: 20, maximum: 300 },
        tolerance_ms: { type: 'number', minimum: 1, default: 35 },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_facts',
    description: 'Verify numeric claims in subtitles, transcripts, markdown, JSX/TSX, HTML, Manim .py, ASS, or render.json/inputProps against FACTS.md.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['facts_path', 'target_paths'],
      properties: {
        facts_path: { type: 'string' },
        target_paths: { type: 'array', minItems: 1, items: { type: 'string' } },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'qa_captions',
    description: 'Verify subtitle/word timing (SRT, VTT, ASS, Remotion/raea/HyperFrames/Whisper/Deepgram JSON), CPS, and speech-band voiceover alignment.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['media_path', 'captions_path'],
      properties: {
        media_path: { type: 'string' },
        captions_path: { type: 'string' },
        min_unsubtitled_sec: { type: 'number', minimum: 0.5, default: 2.0 },
        granularity: { type: 'string', enum: ['auto', 'cue', 'word'], default: 'auto' },
        fps: { type: 'number', minimum: 1 },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'review_blind',
    description: 'Isolated blind review (single or A/B compare) with opening strip, contact sheet, audio waveform, optional proxy, scorecard, and persona panel.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['prepare', 'verify', 'status', 'compare_prepare', 'compare_verify'] },
        video_path: { type: 'string' },
        video_a: { type: 'string' },
        video_b: { type: 'string' },
        audience: { type: 'string' },
        personas: { type: 'array', items: { type: 'string' } },
        include_proxy: { type: 'boolean', default: false },
        mode: { type: 'string', enum: ['auto', 'pack', 'external'], default: 'auto' },
        reviewer: { type: 'string' },
        work_dir: { type: 'string' },
        requestId: { type: 'string' },
        blind_report: { type: 'object' },
        feed_verdict: {
          type: 'object',
          description: 'Independent decision from the phone-feed strip. A swipe forces revise.',
          required: ['decision', 'reason'],
          properties: {
            decision: { type: 'string', enum: ['stay', 'swipe'] },
            swipe_at_sec: {
              type: ['number', 'null'], minimum: 0, maximum: 3,
              description: 'Use null for stay. For swipe, supply a timestamp within the first 3 seconds of the video track, excluding any audio tail.',
            },
            reason: { type: 'string', minLength: 1 },
            readable_text: { type: 'array', items: { type: 'string' } },
          },
        },
        panel_reports: { type: 'array', items: { type: 'object' } },
        comparison_report: { type: 'object' },
        script_or_brief_path: { type: 'string' },
        facts_path: { type: 'string' },
        checks: { type: 'object' },
        artifacts: {
          type: 'array',
          items: { type: 'string', enum: ['opening_0_3s', 'contact_sheet', 'feed_0_3s', 'audio_profile'] },
        },
        include_images: { type: 'boolean', default: false },
        strict: { type: 'boolean', default: false },
      },
    },
  },
];

// CLI and stdio clients both dispatch here. A client may skip schema validation.
function validateValue(key, value, spec) {
  if (spec.enum && !spec.enum.includes(value)) {
    throw new Error(`${key} must be one of: ${spec.enum.join(', ')}`);
  }
  const type = Array.isArray(value) ? 'array' : typeof value;
  if (value === null || type !== spec.type) throw new Error(`${key} must be a ${spec.type}`);
  if (type === 'array') {
    if (value.length < (spec.minItems ?? 0)) throw new Error(`${key} requires at least ${spec.minItems} item(s)`);
    value.forEach((item, i) => validateValue(`${key}[${i}]`, item, spec.items));
  }
  if (type === 'number' && (!Number.isFinite(value) || value < spec.minimum || value > spec.maximum)) {
    throw new Error(`Invalid ${key}: expected a finite number` +
      (spec.minimum != null ? ` >= ${spec.minimum}` : '') + (spec.maximum != null ? ` and <= ${spec.maximum}` : ''));
  }
  if (type === 'string' && /(_path|_paths\[\d+\]|^video_[ab]$|^work_dir$)/.test(key) && !value.trim()) {
    throw new Error(`${key} must be a non-empty path`);
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateToolArguments(name, args) {
  if (!isRecord(args)) throw new Error('Tool arguments must be an object');
  const schema = TOOLS.find((tool) => tool.name === name)?.inputSchema;
  if (!schema) throw new Error(`Unknown tool: ${name}`);
  for (const key of schema.required) {
    if (args[key] === undefined) throw new Error(`Missing required argument: ${key}`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument for ${name}: ${key}`);
    validateValue(key, value, schema.properties[key]);
  }
}

// Preserve source precedence and make it visible even when the probe returns early.
function ignoredRhythmInputs(args) {
  const ignored = [];
  if (args.beats_path) {
    if (args.music_path) ignored.push('music_path');
    if (args.bpm !== undefined) ignored.push('bpm');
  }
  if (args.events === 'accents' && args.cuts !== undefined) ignored.push('cuts');
  if (args.timeline_path && (args.events === 'accents' || args.cuts !== undefined)) ignored.push('timeline_path');
  return ignored;
}

function collectWaiverContext(waiversPath, fallbackDir, targetPaths) {
  const waiverPath = waiversPath ? path.resolve(waiversPath) : path.join(fallbackDir, '.video-qa', 'waivers.json');
  const waiverState = loadAndAuditWaivers(waiverPath, targetPaths);
  const waiverFindings = [];
  if (waiversPath !== undefined && !waiverState.exists) {
    waiverFindings.push({ code: 'waiver.invalid', at: null, message: `Waivers file not found: ${waiverPath}` });
  }
  if (waiverState.parseError) {
    waiverFindings.push({ code: 'waiver.invalid', at: null, message: waiverState.parseError });
  }
  for (const inv of waiverState.audit.invalid) {
    waiverFindings.push({
      code: inv.structuralInvalid ? 'waiver.invalid' : 'waiver.reused_reason',
      at: null,
      message: `Waiver[${inv.index}] (${inv.judge}): ${inv.errors.join('; ')}`,
    });
  }
  for (const hs of waiverState.audit.houseStyle) {
    waiverFindings.push({
      code: 'waiver.house_style',
      at: null,
      message: `Judge "${hs.judge}" waived ${hs.count} times; document as house style`,
    });
  }
  return { waiverState, waiverFindings };
}

export async function runQaVideo(args) {
  const videoPath = path.resolve(args.video_path);
  const { scan, info, motion, safeZone } = await scanVideoFullAsync(videoPath, {
    safeZone: args.safe_zone ?? 'none',
    platform: args.platform ?? 'none',
    motionOpts: {
      maxStaticSec: args.max_static_sec ?? 3.5,
      maxAreaShare: args.max_area_share ?? 0.33,
      minMotionCv: args.min_motion_cv ?? 0.30,
    },
  });
  const mediaFindings = classifyMediaFindings(scan, { maxFreeze: args.max_static_sec ?? 3.5, platform: args.platform });
  const exp = assessExpectations(scan, {
    size: args.expect_size,
    fps: args.expect_fps,
    duration: args.expect_duration,
    audio: args.expect_audio,
  });

  let loop = null;
  const loopFindings = [];
  if (args.check_loop) {
    loop = await checkLoopSeamAsync(videoPath, 2.0, info);
    if (loop.checked && !loop.seamless) {
      loopFindings.push({ code: 'loop.seam_gap', at: 0, message: loop.message });
    } else if (!loop.checked && info.hasVideo) {
      loopFindings.push({ code: 'decode.corrupt', at: null, message: loop.message });
    }
  }

  let reframe = null;
  if (args.check_reframe) {
    reframe = await runReframeProbeAsync(videoPath);
  }

  let textLegibility = null;
  if (args.render_json_path) {
    textLegibility = checkRenderJsonTextLegibility(path.resolve(args.render_json_path));
  }

  let externalReport = null;
  if (args.external_report_path) {
    externalReport = loadExternalReport(path.resolve(args.external_report_path));
  }

  const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(videoPath), [videoPath]);

  const allFindings = [
    ...mediaFindings,
    ...exp.findings,
    ...(motion.findings ?? []),
    ...(safeZone?.findings ?? []),
    ...loopFindings,
    ...(reframe?.findings ?? []),
    ...(textLegibility?.findings ?? []),
    ...(externalReport?.findings ?? []),
    ...waiverFindings,
  ];
  const { findings, tiers } = applyWaiversAndSummarize(
    allFindings,
    waiverState.audit.activeJudges,
    waiverState.audit.activeRuleWaivers,
  );
  const strict = Boolean(args.strict);
  const incompleteProbes = incompleteVideoProbes(motion, safeZone, reframe);
  const status = incompleteProbes.length ? 'INSUFFICIENT_DATA' : 'OK';
  const ok = probePassed(status, tiers, strict);

  return {
    ok,
    strict,
    ...(incompleteProbes.length ? { status, incompleteProbes, reason: `INSUFFICIENT_FRAMES (${incompleteProbes.join(', ')})` } : {}),
    file: videoPath,
    info: {
      width: scan.width,
      height: scan.height,
      fps: scan.fps ? Number(scan.fps.toFixed(2)) : 0,
      duration: Number(scan.duration.toFixed(3)),
      hasAudio: scan.hasAudio,
      audioDb: scan.audio,
      loudness: scan.loudness ? { i: scan.loudness.i, tp: scan.loudness.tp, lra: scan.loudness.lra } : null,
    },
    specs: exp.specs,
    motion: motion.metrics,
    safeZone,
    loop,
    ...(reframe ? { reframe } : {}),
    ...(textLegibility ? { textLegibility } : {}),
    ...(externalReport ? { externalReport: {
      engine: externalReport.engine, path: externalReport.path, ok: externalReport.ok, summary: externalReport.summary,
      ...('source' in externalReport ? { source: externalReport.source } : {}),
    } } : {}),
    tiers,
    findings,
  };
}

export async function dispatchToolCall(name, args = {}) {
  validateToolArguments(name, args);
  switch (name) {
    case 'qa_score':
      return await runAttentionScore(args);
    case 'qa_video':
      return await runQaVideo(args);
    case 'beat_map': {
      const mediaPath = path.resolve(args.media_path);
      const res = await runBeatMapAsync(mediaPath, {
        ...(args.fps !== undefined ? { fps: Number(args.fps) } : {}),
        ...(args.beats_per_bar !== undefined ? { beatsPerBar: Number(args.beats_per_bar) } : {}),
        ...(args.phrase_bars !== undefined ? { phraseBars: Number(args.phrase_bars) } : {}),
        ...(args.bpm !== undefined ? { bpm: Number(args.bpm) } : {}),
        ...(args.output_path ? { outputPath: path.resolve(args.output_path) } : {}),
      });
      return { ok: res.status === 'OK', ...res };
    }
    case 'qa_hook': {
      const videoPath = path.resolve(args.video_path);
      const calPath = args.calibration_path
        ? path.resolve(args.calibration_path)
        : path.join(path.dirname(videoPath), '.video-qa', 'calibration.json');
      const cal = loadCalibration(calPath, args.calibration_path !== undefined);
      const res = await runHookProbeAsync(videoPath, {
        ...(args.max_payoff_sec !== undefined
          ? { maxPayoffSec: Number(args.max_payoff_sec) }
          : (cal?.thresholds?.maxPayoffSec !== undefined ? { maxPayoffSec: Number(cal.thresholds.maxPayoffSec) } : {})),
        ...(args.text_card_min_sec !== undefined ? { textCardMinSec: Number(args.text_card_min_sec) } : {}),
        ...(args.freeze_min_sec !== undefined ? { freezeMinSec: Number(args.freeze_min_sec) } : {}),
        ...(args.min_text_pct !== undefined ? { minTextPct: Number(args.min_text_pct) } : {}),
        ...(args.max_text_lines !== undefined ? { maxTextLines: Number(args.max_text_lines) } : {}),
      });
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(videoPath), [videoPath]);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
      );
      const strict = Boolean(args.strict);
      return { ...res, ok: probePassed(res.status, tiers, strict), strict, ...(cal ? { calibrated: true } : {}), tiers, findings };
    }
    case 'qa_attention': {
      const videoPath = path.resolve(args.video_path);
      const calPath = args.calibration_path
        ? path.resolve(args.calibration_path)
        : path.join(path.dirname(videoPath), '.video-qa', 'calibration.json');
      const cal = loadCalibration(calPath, args.calibration_path !== undefined);
      const res = await runAttentionProbeAsync(videoPath, {
        ...(args.max_valley_sec !== undefined
          ? { maxValleySec: Number(args.max_valley_sec) }
          : (cal?.thresholds?.maxValleySec !== undefined ? { maxValleySec: Number(cal.thresholds.maxValleySec) } : {})),
        ...(cal?.thresholds?.valleyAttentionThr !== undefined ? { valleyAttentionThr: Number(cal.thresholds.valleyAttentionThr) } : {}),
        ...(args.max_dead_tail_sec !== undefined
          ? { maxDeadTailSec: Number(args.max_dead_tail_sec) }
          : (cal?.thresholds?.maxDeadTailSec !== undefined ? { maxDeadTailSec: Number(cal.thresholds.maxDeadTailSec) } : {})),
      });
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(videoPath), [videoPath]);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
      );
      const strict = Boolean(args.strict);
      return { ...res, ok: probePassed(res.status, tiers, strict), strict, ...(cal ? { calibrated: true } : {}), tiers, findings };
    }
    case 'qa_cover': {
      const coverPath = path.resolve(args.cover_path);
      const res = await runCoverProbeAsync(coverPath, {
        ...(args.video_path ? { videoPath: path.resolve(args.video_path) } : {}),
        ...(args.title !== undefined ? { title: String(args.title) } : {}),
        ...(args.check_crop_4x3 !== undefined ? { checkCrop4x3: Boolean(args.check_crop_4x3) } : {}),
      });
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(coverPath), [coverPath]);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
      );
      const strict = Boolean(args.strict);
      return { ...res, ok: probePassed(res.status, tiers, strict), strict, tiers, findings };
    }
    case 'qa_compare': {
      return await compareVideosAsync(path.resolve(args.video_a), path.resolve(args.video_b), {
        platform: args.platform ?? 'none',
        includeRhythm: Boolean(args.include_rhythm),
      });
    }
    case 'qa_calibrate': {
      return await runCalibrationAsync(path.resolve(args.video_path), path.resolve(args.retention_path), {
        ...(args.output_path ? { outputPath: path.resolve(args.output_path) } : {}),
        save: args.save !== false,
      });
    }
    case 'qa_rhythm': {
      const mediaPath = path.resolve(args.media_path);
      const res = await runRhythmProbeAsync(mediaPath, {
        cuts: args.cuts,
        ...(args.timeline_path ? { timelinePath: path.resolve(args.timeline_path) } : {}),
        ...(args.music_path ? { musicPath: path.resolve(args.music_path) } : {}),
        ...(args.beats_path ? { beatsPath: path.resolve(args.beats_path) } : {}),
        ...(args.events ? { events: args.events } : {}),
        bpm: args.bpm,
        toleranceMs: args.tolerance_ms ?? 35,
      });
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(mediaPath), [mediaPath]);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
      );
      const strict = Boolean(args.strict);
      const ignoredInputs = ignoredRhythmInputs(args);
      return {
        ...res, ok: probePassed(res.status, tiers, strict), strict, tiers, findings,
        ...(ignoredInputs.length ? { ignoredInputs } : {}),
      };
    }
    case 'qa_facts': {
      const factsPath = path.resolve(args.facts_path);
      const targetPaths = (args.target_paths || []).map((p) => path.resolve(p));
      const res = verifyFactsAgainstFiles(factsPath, targetPaths);
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(factsPath));
      const globalWaivers = activeWaiversForTarget(waiverState.audit, null);
      const byFile = new Map(targetPaths.map((file) => [file, activeWaiversForTarget(waiverState.audit, file)]));
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        undefined,
        null,
        (finding) => byFile.get(finding.detail?.file) ?? globalWaivers,
      );
      const strict = args.strict ?? true;
      return { ok: isGatePassing(tiers, Boolean(strict)), strict: Boolean(strict), ...res, tiers, findings };
    }
    case 'qa_captions': {
      const mediaPath = path.resolve(args.media_path);
      const captionsPath = path.resolve(args.captions_path);
      const res = await runCaptionsProbeAsync(mediaPath, captionsPath, {
        minUnsubtitledSec: args.min_unsubtitled_sec ?? 2.0,
        granularity: args.granularity ?? 'auto',
        ...(args.fps !== undefined ? { fps: Number(args.fps) } : {}),
      });
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(captionsPath), [captionsPath, mediaPath]);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
      );
      const strict = Boolean(args.strict);
      return { ok: isGatePassing(tiers, strict), strict, ...res, tiers, findings };
    }
    case 'review_blind': {
      if (args.action === 'prepare') return prepareBlindReview(args);
      if (args.action === 'verify') return verifyBlindReview(args);
      if (args.action === 'status') return getBlindReviewStatus(args);
      if (args.action === 'compare_prepare') return prepareCompareBlindReview(args);
      if (args.action === 'compare_verify') return verifyCompareBlindReview(args);
      throw new Error(`Unknown review_blind action: ${args.action}`);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function startMcpServer() {
  const send = (obj) => {
    process.stdout.write(JSON.stringify(obj) + '\n');
  };

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }

    const validId = typeof req?.id === 'string' || Number.isInteger(req?.id);
    if (!isRecord(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string' ||
        (req.id !== undefined && !validId)) {
      send({ jsonrpc: '2.0', id: validId ? req.id : null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    if (req.id === undefined) return; // notification
    if (req.params !== undefined && !isRecord(req.params)) {
      send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Expected an object for params' } });
      return;
    }

    try {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: { tools: {}, prompts: {} },
            serverInfo: SERVER_INFO,
          },
        });
      } else if (req.method === 'ping') {
        send({ jsonrpc: '2.0', id: req.id, result: {} });
      } else if (req.method === 'tools/list') {
        send({ jsonrpc: '2.0', id: req.id, result: { tools: TOOLS } });
      } else if (req.method === 'prompts/list') {
        send({ jsonrpc: '2.0', id: req.id, result: { prompts: PROMPTS } });
      } else if (req.method === 'prompts/get') {
        const { name, arguments: pArgs } = req.params ?? {};
        try {
          const result = getPromptResult(name, pArgs ?? {});
          send({ jsonrpc: '2.0', id: req.id, result });
        } catch (pErr) {
          send({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: pErr instanceof Error ? pErr.message : String(pErr) } });
        }
      } else if (req.method === 'tools/call') {
        const { name, arguments: args } = req.params ?? {};
        const data = await dispatchToolCall(name, args);
        /** @type {Array<{ type: 'text', text: string } | { type: 'image', mimeType: 'image/jpeg', data: string }>} */
        const content = [{ type: 'text', text: JSON.stringify(data) }];
        if (
          name === 'review_blind' &&
          args?.include_images === true &&
          (args?.action === 'prepare' || args?.action === 'status' || args?.action === 'compare_prepare') &&
          data &&
          typeof data === 'object' &&
          'artifacts' in data &&
          data.artifacts
        ) {
          const jobDir = 'jobDir' in data && typeof data.jobDir === 'string'
            ? data.jobDir
            : path.join(reviewRootDir(args.work_dir || process.cwd()), assertValidRequestId(args.requestId));
          content.push(...(await readBlindArtifactImages(data.artifacts, {
            jobDir,
            ...(Array.isArray(args.artifacts) ? { artifacts: args.artifacts } : {}),
          })));
        }
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { content },
        });
      } else {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
      }
    } catch (err) {
      if (req.method === 'tools/call') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err.message }) }],
          },
        });
      } else {
        send({ jsonrpc: '2.0', id: req.id, error: { code: -32603, message: err.message } });
      }
    }
  };

  rl.on('line', (line) => {
    queue = queue.then(() => handleLine(line));
  });
}
