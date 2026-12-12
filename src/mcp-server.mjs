// @ts-check
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { applyWaiversAndSummarize, isGatePassing } from './lib/tiers.mjs';
import { loadAndAuditWaivers } from './lib/waivers.mjs';
import { assessExpectations, checkLoopSeamAsync, classifyMediaFindings, scanVideoFullAsync } from './lib/media-scan.mjs';
import { runRhythmProbeAsync } from './lib/rhythm-probe.mjs';
import { verifyFactsAgainstFiles } from './lib/facts-probe.mjs';
import { runCaptionsProbeAsync } from './lib/captions-probe.mjs';
import { loadExternalReport } from './lib/external-reports.mjs';
import { runAttentionScore } from './lib/score.mjs';
import { getBlindReviewStatus, prepareBlindReview, readBlindArtifactImages, verifyBlindReview } from './lib/blind-review.mjs';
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
        platform: { type: 'string', enum: ['none', 'tiktok', 'reels', 'shorts', 'youtube', 'bilibili'], default: 'none' },
        external_report_path: { type: 'string', description: 'JSON report from ai-anim, raea, or HyperFrames.' },
        waivers_path: { type: 'string' },
        strict: { type: 'boolean', default: false },
      },
    },
  },
  {
    name: 'qa_rhythm',
    description: 'Check cut-to-beat alignment using bass-onset beat grid reconstruction. Reads cuts, timeline_path, or auto-detects hard cuts.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['media_path'],
      properties: {
        media_path: { type: 'string' },
        cuts: { type: 'array', items: { type: 'number', minimum: 0 } },
        timeline_path: { type: 'string' },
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
    description: 'Two-stage blind review: prepare (extracts anonymous opening strip + contact sheet + SHA-256), verify (checks hash, seals blind.json & 4 narrative checks), or status.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['prepare', 'verify', 'status'] },
        video_path: { type: 'string' },
        audience: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'pack', 'external'], default: 'auto' },
        reviewer: { type: 'string' },
        work_dir: { type: 'string' },
        requestId: { type: 'string' },
        blind_report: { type: 'object' },
        script_or_brief_path: { type: 'string' },
        facts_path: { type: 'string' },
        checks: { type: 'object' },
        include_images: { type: 'boolean', default: false },
      },
    },
  },
];

function collectWaiverContext(waiversPath, fallbackDir, targetPaths) {
  const waiverPath = waiversPath ? path.resolve(waiversPath) : path.join(fallbackDir, '.video-qa', 'waivers.json');
  const waiverState = loadAndAuditWaivers(waiverPath, targetPaths);
  const waiverFindings = [];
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
  const mediaFindings = classifyMediaFindings(scan, { maxFreeze: args.max_static_sec ?? 3.5 });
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
    }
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
    ...(externalReport?.findings ?? []),
    ...waiverFindings,
  ];
  const { findings, tiers } = applyWaiversAndSummarize(
    allFindings,
    waiverState.audit.activeJudges,
    waiverState.audit.activeRuleWaivers,
  );
  const strict = Boolean(args.strict);
  const ok = isGatePassing(tiers, strict);

  return {
    ok,
    strict,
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
    ...(externalReport ? { externalReport: {
      engine: externalReport.engine, path: externalReport.path, ok: externalReport.ok, summary: externalReport.summary,
      ...('source' in externalReport ? { source: externalReport.source } : {}),
    } } : {}),
    tiers,
    findings,
  };
}

export async function dispatchToolCall(name, args = {}) {
  switch (name) {
    case 'qa_score':
      return await runAttentionScore(args);
    case 'qa_video':
      return await runQaVideo(args);
    case 'qa_rhythm': {
      const mediaPath = path.resolve(args.media_path);
      const res = await runRhythmProbeAsync(mediaPath, {
        cuts: args.cuts,
        ...(args.timeline_path ? { timelinePath: path.resolve(args.timeline_path) } : {}),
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
      if (res.status !== 'OK') {
        return { ok: !strict && tiers.floor.active === 0, strict, ...res, tiers, findings };
      }
      return { ok: isGatePassing(tiers, strict), strict, ...res, tiers, findings };
    }
    case 'qa_facts': {
      const factsPath = path.resolve(args.facts_path);
      const targetPaths = (args.target_paths || []).map((p) => path.resolve(p));
      const res = verifyFactsAgainstFiles(factsPath, targetPaths);
      const { waiverState, waiverFindings } = collectWaiverContext(args.waivers_path, path.dirname(factsPath), targetPaths);
      const { findings, tiers } = applyWaiversAndSummarize(
        [...(res.findings ?? []), ...waiverFindings],
        waiverState.audit.activeJudges,
        waiverState.audit.activeRuleWaivers,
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

    if (req.id === undefined || req.id === null) {
      return; // JSON-RPC notification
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
        const data = await dispatchToolCall(name, args ?? {});
        /** @type {Array<{ type: 'text', text: string } | { type: 'image', mimeType: 'image/jpeg', data: string }>} */
        const content = [{ type: 'text', text: JSON.stringify(data) }];
        if (
          name === 'review_blind' &&
          args?.include_images === true &&
          (args?.action === 'prepare' || args?.action === 'status') &&
          data &&
          typeof data === 'object' &&
          'artifacts' in data &&
          data.artifacts
        ) {
          content.push(...(await readBlindArtifactImages(data.artifacts)));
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
