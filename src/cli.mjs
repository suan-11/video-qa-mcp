// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { addWaiverEntry, loadAndAuditWaivers } from './lib/waivers.mjs';
import { dispatchToolCall, SERVER_INFO } from './mcp-server.mjs';

/** @type {import('node:util').ParseArgsOptionsConfig} */
const CLI_OPTIONS = {
  strict: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  loop: { type: 'boolean', default: false },
  add: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  version: { type: 'boolean', short: 'v', default: false },
  'expect-size': { type: 'string' },
  'expect-fps': { type: 'string' },
  'expect-duration': { type: 'string' },
  'expect-audio': { type: 'string' },
  'safe-zone': { type: 'string' },
  platform: { type: 'string' },
  'external-report': { type: 'string' },
  events: { type: 'string' },
  profile: { type: 'string' },
  waivers: { type: 'string' },
  cuts: { type: 'string' },
  timeline: { type: 'string' },
  bpm: { type: 'string' },
  tol: { type: 'string' },
  granularity: { type: 'string' },
  fps: { type: 'string' },
  rule: { type: 'string' },
  rhythm: { type: 'boolean', default: false },
  captions: { type: 'string' },
  targets: { type: 'string' },
  audience: { type: 'string' },
  'work-dir': { type: 'string' },
  judge: { type: 'string' },
  guard: { type: 'string' },
  reason: { type: 'string' },
  target: { type: 'string' },
  'blind-report': { type: 'string' },
  checks: { type: 'string' },
  script: { type: 'string' },
  facts: { type: 'string' },
};

function readJsonOption(raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('Missing JSON value');
  if (s.startsWith('@')) {
    return JSON.parse(readFileSync(path.resolve(s.slice(1)), 'utf8'));
  }
  if (!s.startsWith('{') && !s.startsWith('[') && existsSync(s)) {
    return JSON.parse(readFileSync(path.resolve(s), 'utf8'));
  }
  return JSON.parse(s);
}

function printHelp() {
  console.log(`video-qa-mcp v${SERVER_INFO.version} — Engine-agnostic video QA & blind review

Usage:
  video-qa-mcp                          Start stdio MCP server (default)
  video-qa-mcp check <video.mp4>        Run technical + motion + density QA
    [--expect-size 1920x1080] [--expect-fps 60] [--expect-duration 15]
    [--expect-audio required|none] [--safe-zone none|auto|portrait|landscape]
    [--platform none|tiktok|reels|shorts|youtube|bilibili]
    [--external-report <check.json>] [--loop] [--waivers <path>] [--strict] [--json]
  video-qa-mcp rhythm <media>           Check cut-to-beat alignment
    [--cuts 1.0,2.5,4.0] [--timeline <path>] [--bpm 120] [--tol 35] [--waivers <path>] [--strict] [--json]
  video-qa-mcp score <video|attention.json>
    [--events <rhythm.json>] [--profile bit|aigen] [--strict] [--json]
  video-qa-mcp facts <FACTS.md> <files...>
                                        Verify numeric claims against facts file [--waivers <path>] [--strict] [--json]
  video-qa-mcp captions <media> <captions>
                                        Check subtitle/word timing & speech alignment
    [--granularity auto|cue|word] [--fps 30] [--waivers <path>] [--strict] [--json]
  video-qa-mcp gate <video.mp4>         Run unified multi-probe QA gate (video + optional rhythm/captions/facts)
    [--rhythm] [--timeline <path>] [--captions <path>] [--facts <FACTS.md>] [--targets <a,b>]
    [--platform <preset>] [--external-report <check.json>] [--waivers <path>] [--strict] [--json]
  video-qa-mcp blind prepare <video>    Prepare anonymous blind review pack [--audience "..."] [--work-dir <dir>] [--json]
  video-qa-mcp blind verify <requestId> Verify blind review & narrative checks --blind-report <json|@file> --checks <json|@file>
  video-qa-mcp blind status <requestId> Check blind review status [--work-dir <dir>] [--json]
  video-qa-mcp waivers <waivers.json>   Audit waivers or add with --add --judge <code> --guard <text> --reason <text> [--rule <name>] [--target <file>]
  video-qa-mcp skill                    Print bundled SKILL.md for agent integration
`);
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return 0;
  }
  if (cmd === '--version' || cmd === '-v') {
    console.log(SERVER_INFO.version);
    return 0;
  }
  if (cmd === 'skill') {
    const skillPath = new URL('../skills/video-qa/SKILL.md', import.meta.url);
    process.stdout.write(readFileSync(skillPath, 'utf8'));
    return 0;
  }

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: CLI_OPTIONS, allowPositionals: true, strict: true });
  } catch (err) {
    console.error(`Argument error: ${err.message}`);
    return 2;
  }

  const { positionals, values } = parsed;
  if (values.help) {
    printHelp();
    return 0;
  }
  const asJson = Boolean(values.json);
  const strict = Boolean(values.strict);

  try {
    if (cmd === 'check') {
      const video = positionals[0];
      if (!video) { console.error('Missing <video.mp4>'); return 2; }
      const res = await dispatchToolCall('qa_video', {
        video_path: video,
        ...(values['expect-size'] !== undefined ? { expect_size: values['expect-size'] } : {}),
        ...(values['expect-fps'] !== undefined ? { expect_fps: Number(values['expect-fps']) } : {}),
        ...(values['expect-duration'] !== undefined ? { expect_duration: Number(values['expect-duration']) } : {}),
        ...(values['expect-audio'] !== undefined ? { expect_audio: values['expect-audio'] } : {}),
        ...(values['safe-zone'] !== undefined ? { safe_zone: values['safe-zone'] } : {}),
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values['external-report'] !== undefined ? { external_report_path: path.resolve(String(values['external-report'])) } : {}),
        check_loop: Boolean(values.loop),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${res.ok ? 'PASS' : 'FAIL'} ${path.basename(res.file)} (${res.info.width}x${res.info.height} @${res.info.fps}fps, ${res.info.duration}s)`);
        console.log(`Tiers: floor=${res.tiers.floor.active} active, reflex=${res.tiers.reflex.active} active (${res.tiers.reflex.waived} waived), finish=${res.tiers.finish.active}`);
        for (const s of res.specs) console.log(`  [spec:${s.spec}] ${s.status}: ${s.message}`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'rhythm') {
      const media = positionals[0];
      if (!media) { console.error('Missing <media>'); return 2; }
      const cuts = typeof values.cuts === 'string'
        ? values.cuts.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
        : undefined;
      const res = await dispatchToolCall('qa_rhythm', {
        media_path: media,
        ...(cuts ? { cuts } : {}),
        ...(values.timeline !== undefined ? { timeline_path: path.resolve(String(values.timeline)) } : {}),
        ...(values.bpm !== undefined ? { bpm: Number(values.bpm) } : {}),
        ...(values.tol !== undefined ? { tolerance_ms: Number(values.tol) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const label = res.ok ? (res.status !== 'OK' ? 'SKIP' : 'PASS') : 'FAIL';
        console.log(`${label} rhythm (${res.status}) bpm=${res.bpm ?? '?'} median=${res.medianOffsetMs ?? '?'}ms`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'facts') {
      const [factsPath, ...targets] = positionals;
      if (!factsPath || !targets.length) { console.error('Usage: video-qa-mcp facts <FACTS.md> <files...>'); return 2; }
      const res = await dispatchToolCall('qa_facts', {
        facts_path: factsPath,
        target_paths: targets,
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`${res.ok ? 'PASS' : 'FAIL'} facts: verified=${res.verified_count}, unverified=${res.unverified_count} (${res.tiers.reflex.waived} waived), unchecked_files=${res.unchecked_files.length}`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'captions') {
      const [mediaPath, captionsPath] = positionals;
      if (!mediaPath || !captionsPath) {
        console.error('Usage: video-qa-mcp captions <media> <captions.srt|vtt>');
        return 2;
      }
      const res = await dispatchToolCall('qa_captions', {
        media_path: mediaPath,
        captions_path: captionsPath,
        ...(values.granularity !== undefined ? { granularity: values.granularity } : {}),
        ...(values.fps !== undefined ? { fps: Number(values.fps) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`${res.ok ? 'PASS' : 'FAIL'} captions (${res.detected_format}, ${res.granularity_applied}): cues=${res.cue_count}, max_cps=${res.max_weighted_cps}, silent=${res.silent_cues.length}, unsubtitled=${res.unsubtitled_spans.length}`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'score') {
      const input = positionals[0];
      if (!input) { console.error('Missing <video|attention.json>'); return 2; }
      const result = await dispatchToolCall('qa_score', {
        input_path: input, events_path: values.events, profile: values.profile, strict,
      });
      if (asJson) console.log(JSON.stringify(result, null, 2));
      else {
        const { rhythmScore, complexity, repetition, focus } = result;
        const rhythm = 'score' in rhythmScore ? `${rhythmScore.score}/100` : (rhythmScore.reason ?? '—');
        console.log(`Attention ${rhythmScore.status}: ${rhythm} · complexity ${complexity?.score ?? '—'} · repetition ${repetition?.score ?? '—'} · focus ${focus.meanFq?.toFixed(2) ?? '—'}`);
      }
      return result.ok ? 0 : 1;
    }

    if (cmd === 'gate') {
      const video = positionals[0];
      if (!video) { console.error('Missing <video.mp4>'); return 2; }
      const waiversOpt = values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {};

      const videoRes = await dispatchToolCall('qa_video', {
        video_path: video,
        ...(values['expect-size'] !== undefined ? { expect_size: values['expect-size'] } : {}),
        ...(values['expect-fps'] !== undefined ? { expect_fps: Number(values['expect-fps']) } : {}),
        ...(values['expect-duration'] !== undefined ? { expect_duration: Number(values['expect-duration']) } : {}),
        ...(values['expect-audio'] !== undefined ? { expect_audio: values['expect-audio'] } : {}),
        ...(values['safe-zone'] !== undefined ? { safe_zone: values['safe-zone'] } : {}),
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values['external-report'] !== undefined ? { external_report_path: path.resolve(String(values['external-report'])) } : {}),
        check_loop: Boolean(values.loop),
        ...waiversOpt,
        strict,
      });

      const gates = { video: videoRes };
      const runRhythm = Boolean(values.rhythm || values.timeline || values.cuts || values.bpm);
      if (runRhythm) {
        const cuts = typeof values.cuts === 'string'
          ? values.cuts.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
          : undefined;
        gates.rhythm = await dispatchToolCall('qa_rhythm', {
          media_path: video,
          ...(cuts ? { cuts } : {}),
          ...(values.timeline !== undefined ? { timeline_path: path.resolve(String(values.timeline)) } : {}),
          ...(values.bpm !== undefined ? { bpm: Number(values.bpm) } : {}),
          ...(values.tol !== undefined ? { tolerance_ms: Number(values.tol) } : {}),
          ...waiversOpt,
          strict,
        });
      }

      if (values.captions) {
        gates.captions = await dispatchToolCall('qa_captions', {
          media_path: video,
          captions_path: String(values.captions),
          ...(values.granularity !== undefined ? { granularity: values.granularity } : {}),
          ...(values.fps !== undefined ? { fps: Number(values.fps) } : {}),
          ...waiversOpt,
          strict,
        });
      }

      if (values.facts) {
        const targetList = typeof values.targets === 'string'
          ? values.targets.split(',').map((s) => s.trim()).filter(Boolean)
          : (values.captions ? [String(values.captions)] : []);
        if (!targetList.length) {
          console.error('Usage with --facts requires --targets <a,b> or --captions <path>');
          return 2;
        }
        gates.facts = await dispatchToolCall('qa_facts', {
          facts_path: String(values.facts),
          target_paths: targetList,
          ...waiversOpt,
          strict,
        });
      }

      const gateEntries = Object.entries(gates);
      const ok = gateEntries.every(([, g]) => Boolean(g?.ok));
      const mergedTiers = {
        floor: { active: 0, waived: 0 },
        reflex: { active: 0, waived: 0 },
        finish: { active: 0, waived: 0 },
      };
      for (const [, g] of gateEntries) {
        for (const t of ['floor', 'reflex', 'finish']) {
          mergedTiers[t].active += g?.tiers?.[t]?.active ?? 0;
          mergedTiers[t].waived += g?.tiers?.[t]?.waived ?? 0;
        }
      }

      const payload = { ok, strict, file: videoRes.file, tiers: mergedTiers, gates };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`${ok ? 'PASS' : 'FAIL'} gate ${path.basename(videoRes.file)} (floor=${mergedTiers.floor.active}, reflex=${mergedTiers.reflex.active}, waived=${mergedTiers.reflex.waived}, finish=${mergedTiers.finish.active})`);
        for (const [name, g] of gateEntries) {
          console.log(`  [${name}] ${g.ok ? 'PASS' : 'FAIL'} (floor=${g.tiers?.floor?.active ?? 0}, reflex=${g.tiers?.reflex?.active ?? 0})`);
        }
        for (const f of videoRes.findings) {
          if (f.detail?.engine === 'ai-anim' || f.code === 'external.invalid_report') {
            console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
          }
        }
      }
      return ok ? 0 : 1;
    }

    if (cmd === 'blind') {
      const [sub, target] = positionals;
      if (sub === 'prepare' && target) {
        const res = await dispatchToolCall('review_blind', {
          action: 'prepare',
          video_path: target,
          ...(values.audience !== undefined ? { audience: values.audience } : {}),
          ...(values['work-dir'] !== undefined ? { work_dir: values['work-dir'] } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      if (sub === 'verify' && target) {
        if (!values['blind-report'] || !values.checks) {
          console.error('Usage: video-qa-mcp blind verify <requestId> --blind-report <json|@file> --checks <json|@file>');
          return 2;
        }
        const res = await dispatchToolCall('review_blind', {
          action: 'verify',
          requestId: target,
          blind_report: readJsonOption(values['blind-report']),
          checks: readJsonOption(values.checks),
          ...(values['work-dir'] !== undefined ? { work_dir: values['work-dir'] } : {}),
          ...(values.script !== undefined ? { script_or_brief_path: values.script } : {}),
          ...(values.facts !== undefined ? { facts_path: values.facts } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return strict && res.status === 'revise' ? 1 : 0;
      }
      if (sub === 'status' && target) {
        const res = await dispatchToolCall('review_blind', {
          action: 'status',
          requestId: target,
          ...(values['work-dir'] !== undefined ? { work_dir: values['work-dir'] } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      console.error('Usage: video-qa-mcp blind prepare <video> | verify <requestId> ... | status <requestId>');
      return 2;
    }

    if (cmd === 'waivers') {
      const filePath = path.resolve(positionals[0] || '.video-qa/waivers.json');
      if (values.add) {
        const res = await addWaiverEntry(filePath, {
          judge: String(values.judge ?? ''),
          guard: String(values.guard ?? ''),
          reason: String(values.reason ?? ''),
          ...(values.rule !== undefined ? { rule: String(values.rule) } : {}),
          ...(values.target !== undefined ? { target: String(values.target) } : {}),
        });
        console.log(JSON.stringify({ ok: true, filePath, ...res }, null, 2));
        return 0;
      }
      const res = loadAndAuditWaivers(filePath);
      console.log(JSON.stringify(res, null, 2));
      return res.audit.invalid.length ? 1 : 0;
    }

    console.error(`Unknown subcommand: ${cmd}`);
    printHelp();
    return 2;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 2;
  }
}
