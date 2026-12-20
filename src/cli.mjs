// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { addWaiverEntry, loadAndAuditWaivers } from './lib/waivers.mjs';
import { computeReadinessScore } from './lib/compare.mjs';
import { runReframeProbeAsync } from './lib/reframe-probe.mjs';
import { applyWaiversAndSummarize, isGatePassing } from './lib/tiers.mjs';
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
  output: { type: 'string', short: 'o' },
  'beats-per-bar': { type: 'string' },
  'phrase-bars': { type: 'string' },
  music: { type: 'string' },
  beats: { type: 'string' },
  'no-hook': { type: 'boolean', default: false },
  'no-attention': { type: 'boolean', default: false },
  release: { type: 'boolean', default: false },
  reframe: { type: 'boolean', default: false },
  proxy: { type: 'boolean', default: false },
  'max-payoff': { type: 'string' },
  'max-valley': { type: 'string' },
  'max-dead-tail': { type: 'string' },
  calibration: { type: 'string' },
  'render-json': { type: 'string' },
  cover: { type: 'string' },
  video: { type: 'string' },
  title: { type: 'string' },
  personas: { type: 'string' },
  'comparison-report': { type: 'string' },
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

function formatVerdict(ok, reflexActive = 0) {
  if (!ok) return 'FAIL';
  if (reflexActive > 0) return `PASS (${reflexActive} warning${reflexActive === 1 ? '' : 's'})`;
  return 'PASS';
}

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
    [--platform none|tiktok|reels|shorts|youtube|bilibili|douyin|xiaohongshu|channels]
    [--external-report <check.json>] [--render-json <render.json>] [--reframe] [--loop] [--waivers <path>] [--strict] [--json]
  video-qa-mcp beats <audio|video>      Export pre-render beat map (BPM, bars, phrases, drop, frames)
    [-o beats.json] [--fps 60] [--beats-per-bar 4] [--phrase-bars 8] [--bpm 120] [--json]
  video-qa-mcp hook <video.mp4>         Check opening 0-3s hook (payoff, text card, black/freeze, dim/silent open)
    [--max-payoff 1.0] [--calibration <path>] [--waivers <path>] [--strict] [--json]
  video-qa-mcp attention <video.mp4>    Predict per-second attention curve, valleys, dead tail, audio dynamics/SFX & color
    [--max-valley 2.0] [--max-dead-tail 1.5] [--calibration <path>] [--waivers <path>] [--strict] [--json]
  video-qa-mcp cover <cover.png|jpg>    Audit 240px feed cover readability, 4:3 crop safety, title & 0-3s video match
    [--video <out.mp4>] [--title "..."] [--waivers <path>] [--strict] [--json]
  video-qa-mcp reframe <video.mp4>      Check 16:9 -> 9:16 vertical center-crop subject retention & pan track [--strict] [--json]
  video-qa-mcp compare <v1.mp4> <v2.mp4>
                                        Compare two drafts across readiness, hook, attention, rhythm & findings delta
    [--platform <preset>] [--rhythm] [--json]
  video-qa-mcp calibrate <video.mp4> <retention.csv|json>
                                        Correlate real retention curve with attention signals & save calibration.json [-o <path>] [--json]
  video-qa-mcp rhythm <media>           Check cut & visual-accent beat alignment + drop hit
    [--cuts 1.0,2.5,4.0] [--timeline <path>] [--music <bgm>] [--beats <beats.json>]
    [--events cuts|accents|both] [--bpm 120] [--tol 35] [--waivers <path>] [--strict] [--json]
  video-qa-mcp score <video|attention.json>
    [--events <rhythm.json>] [--profile bit|aigen] [--strict] [--json]
  video-qa-mcp facts <FACTS.md> <files...>
                                        Verify numeric claims against facts file [--waivers <path>] [--strict] [--json]
  video-qa-mcp captions <media> <captions>
                                        Check subtitle/word timing & speech alignment
    [--granularity auto|cue|word] [--fps 30] [--waivers <path>] [--strict] [--json]
  video-qa-mcp gate <video.mp4>         Run unified QA gate (video + hook + attention + optional rhythm/cover/captions/facts)
    [--release] [--no-hook] [--no-attention] [--rhythm] [--timeline <path>] [--music <bgm>] [--beats <beats.json>]
    [--events cuts|accents|both] [--cover <img.png>] [--title "..."] [--captions <path>] [--facts <FACTS.md>] [--targets <a,b>]
    [--platform <preset>] [--external-report <check.json>] [--render-json <render.json>] [--reframe] [--waivers <path>] [--strict] [--json]
  video-qa-mcp blind prepare <video>    Prepare anonymous blind review pack [--audience "..."] [--personas "a,b"] [--proxy] [--work-dir <dir>] [--json]
  video-qa-mcp blind verify <requestId> Verify blind review & narrative checks --blind-report <json|@file> --checks <json|@file>
  video-qa-mcp blind compare-prepare <v1> <v2>
                                        Prepare anonymized A/B blind comparison pack [--audience "..."] [--proxy] [--work-dir <dir>]
  video-qa-mcp blind compare-verify <requestId> --comparison-report <json|@file>
                                        Unblind & seal A/B comparison result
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
        ...(values['render-json'] !== undefined ? { render_json_path: path.resolve(String(values['render-json'])) } : {}),
        check_reframe: Boolean(values.reframe),
        check_loop: Boolean(values.loop),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`${formatVerdict(res.ok, res.tiers.reflex.active)} ${path.basename(res.file)} (${res.info.width}x${res.info.height} @${res.info.fps}fps, ${res.info.duration}s)`);
        console.log(`Tiers: floor=${res.tiers.floor.active} active, reflex=${res.tiers.reflex.active} active (${res.tiers.reflex.waived} waived), finish=${res.tiers.finish.active}`);
        for (const s of res.specs) console.log(`  [spec:${s.spec}] ${s.status}: ${s.message}`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'beats') {
      const media = positionals[0];
      if (!media) { console.error('Missing <audio|video>'); return 2; }
      const res = await dispatchToolCall('beat_map', {
        media_path: media,
        ...(values.output !== undefined ? { output_path: String(values.output) } : {}),
        ...(values.fps !== undefined ? { fps: Number(values.fps) } : {}),
        ...(values['beats-per-bar'] !== undefined ? { beats_per_bar: Number(values['beats-per-bar']) } : {}),
        ...(values['phrase-bars'] !== undefined ? { phrase_bars: Number(values['phrase-bars']) } : {}),
        ...(values.bpm !== undefined ? { bpm: Number(values.bpm) } : {}),
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else if (res.ok) {
        const dropText = res.drop ? `${res.drop.t}s (frame ${res.drop.frame}, ${res.drop.energyJump}x)` : 'none';
        const outText = res.output_path ? ` -> ${res.output_path}` : '';
        console.log(`OK beats ${path.basename(media)}: bpm=${res.bpm}, bars=${res.bars.length}, phrases=${res.phrases.length}, drop=${dropText}${outText}`);
        if (res.warnings?.length) console.log(`  warnings: ${res.warnings.join(', ')}`);
      } else {
        console.log(`SKIP beats ${path.basename(media)}: ${res.reason}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'hook') {
      const video = positionals[0];
      if (!video) { console.error('Missing <video.mp4>'); return 2; }
      const res = await dispatchToolCall('qa_hook', {
        video_path: video,
        ...(values['max-payoff'] !== undefined ? { max_payoff_sec: Number(values['max-payoff']) } : {}),
        ...(values.calibration !== undefined ? { calibration_path: path.resolve(String(values.calibration)) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const m = res.metrics;
        const verdict = formatVerdict(res.ok, res.tiers.reflex.active);
        console.log(`${verdict} hook ${path.basename(video)} (score=${m?.hookScore ?? '?'}/100, payoff=${m?.firstPayoffSec ?? 'none'}s, textCard=${m?.textCardTotalSec ?? 0}s)`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'attention') {
      const video = positionals[0];
      if (!video) { console.error('Missing <video.mp4>'); return 2; }
      const res = await dispatchToolCall('qa_attention', {
        video_path: video,
        ...(values['max-valley'] !== undefined ? { max_valley_sec: Number(values['max-valley']) } : {}),
        ...(values['max-dead-tail'] !== undefined ? { max_dead_tail_sec: Number(values['max-dead-tail']) } : {}),
        ...(values.calibration !== undefined ? { calibration_path: path.resolve(String(values.calibration)) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const verdict = formatVerdict(res.ok, res.tiers.reflex.active);
        const sfx = res.sfxCoverage ? `, sfx=${Math.round(res.sfxCoverage.coverageRatio * 100)}%` : '';
        console.log(`${verdict} attention ${path.basename(video)} (score=${res.attentionScore ?? '?'}/100, mean=${res.meanAttention ?? '?'}, valleys=${res.valleys?.length ?? 0}, deadTail=${res.deadTailSec ?? 0}s, luma=${res.color?.meanLuma ?? '?'}${sfx})`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'cover') {
      const cover = positionals[0];
      if (!cover) { console.error('Missing <cover.png|jpg>'); return 2; }
      const res = await dispatchToolCall('qa_cover', {
        cover_path: cover,
        ...(values.video !== undefined ? { video_path: path.resolve(String(values.video)) } : {}),
        ...(values.title !== undefined ? { title: String(values.title) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const m = res.metrics;
        const verdict = formatVerdict(res.ok, res.tiers.reflex.active);
        const hm = m?.hookMatch ? `, hookSim=${m.hookMatch.maxSimilarity}` : '';
        console.log(`${verdict} cover ${path.basename(cover)} (score=${m?.coverScore ?? '?'}/100, feed=${m?.feedSize ?? '?'}, contrast=${m?.contrastP90 ?? '?'}, subject=${Math.round((m?.subjectFillRatio ?? 0) * 100)}%${hm})`);
        for (const f of res.findings) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === 'reframe') {
      const video = positionals[0];
      if (!video) { console.error('Missing <video.mp4>'); return 2; }
      const raw = /** @type {any} */ (await runReframeProbeAsync(path.resolve(video)));
      const { findings, tiers } = applyWaiversAndSummarize(raw.findings ?? []);
      const ok = isGatePassing(tiers, strict);
      const res = { ok, strict, ...raw, tiers, findings };
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const label = res.checked ? formatVerdict(ok, tiers.reflex.active) : 'SKIP';
        const infoTxt = res.checked
          ? `centerRetained=${Math.round((res.medianCenterRetainedShare ?? 0) * 100)}%, dynamicPan=${Math.round((res.avgDynamicPanRetainedShare ?? 0) * 100)}%`
          : (res.reason ?? 'not checked');
        console.log(`${label} reframe ${path.basename(video)} (${infoTxt})`);
        for (const f of findings) console.log(`  [${f.tier}:${f.code}] ${f.message}`);
      }
      return ok ? 0 : 1;
    }

    if (cmd === 'compare') {
      const [v1, v2] = positionals;
      if (!v1 || !v2) { console.error('Usage: video-qa-mcp compare <v1.mp4> <v2.mp4>'); return 2; }
      const res = await dispatchToolCall('qa_compare', {
        video_a: v1,
        video_b: v2,
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        include_rhythm: Boolean(values.rhythm),
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const d = res.deltas;
        const sign = (x) => (x > 0 ? `+${x}` : String(x));
        console.log(`${res.verdict} compare: readiness ${res.v1.readinessScore} -> ${res.v2.readinessScore} (${sign(d.readinessDelta)}), hook ${res.v1.hookScore} -> ${res.v2.hookScore}, attention ${res.v1.attentionScore} -> ${res.v2.attentionScore}, reflex ${res.v1.tiers.reflex} -> ${res.v2.tiers.reflex}`);
        if (res.fixedFindings.length) console.log(`  fixed (${res.fixedFindings.length}): ${res.fixedFindings.join(', ')}`);
        if (res.newFindings.length) console.log(`  new (${res.newFindings.length}): ${res.newFindings.join(', ')}`);
      }
      return 0;
    }

    if (cmd === 'calibrate') {
      const [video, retention] = positionals;
      if (!video || !retention) { console.error('Usage: video-qa-mcp calibrate <video.mp4> <retention.csv|json>'); return 2; }
      const res = await dispatchToolCall('qa_calibrate', {
        video_path: video,
        retention_path: retention,
        ...(values.output !== undefined ? { output_path: String(values.output) } : {}),
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        console.log(`OK calibrate ${path.basename(video)} (${res.secondsAligned}s aligned, 3sDrop=${res.opening3sDropPct}%, samples=${res.sampleCount}) -> ${res.calibrationPath}`);
        console.log(`  thresholds: ${JSON.stringify(res.accountThresholds)}`);
      }
      return 0;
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
        ...(values.music !== undefined ? { music_path: path.resolve(String(values.music)) } : {}),
        ...(values.beats !== undefined ? { beats_path: path.resolve(String(values.beats)) } : {}),
        ...(values.events !== undefined ? { events: String(values.events) } : {}),
        ...(values.bpm !== undefined ? { bpm: Number(values.bpm) } : {}),
        ...(values.tol !== undefined ? { tolerance_ms: Number(values.tol) } : {}),
        ...(values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {}),
        strict,
      });
      if (asJson) console.log(JSON.stringify(res, null, 2));
      else {
        const label = res.ok
          ? (res.status !== 'OK' ? 'SKIP' : formatVerdict(true, res.tiers?.reflex?.active ?? 0))
          : 'FAIL';
        const acc = res.accents ? ` accents=${res.accents.totalAccents} (${Math.round(res.accents.onBeatRatio * 100)}% on-beat, med=${res.accents.medianOffsetMs}ms)` : '';
        console.log(`${label} rhythm (${res.status}) bpm=${res.bpm ?? '?'} cuts=${res.totalCuts ?? 0} median=${res.medianOffsetMs ?? '?'}ms${acc}`);
        for (const f of res.findings ?? []) console.log(`  [${f.tier}:${f.code}${f.waived ? ':waived' : ''}] ${f.message}`);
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
      const isRelease = Boolean(values.release || values.profile === 'release');
      const gateStrict = strict || isRelease;
      const waiversOpt = values.waivers !== undefined ? { waivers_path: path.resolve(String(values.waivers)) } : {};
      const calOpt = values.calibration !== undefined ? { calibration_path: path.resolve(String(values.calibration)) } : {};

      const videoRes = await dispatchToolCall('qa_video', {
        video_path: video,
        ...(values['expect-size'] !== undefined ? { expect_size: values['expect-size'] } : {}),
        ...(values['expect-fps'] !== undefined ? { expect_fps: Number(values['expect-fps']) } : {}),
        ...(values['expect-duration'] !== undefined ? { expect_duration: Number(values['expect-duration']) } : {}),
        ...(values['expect-audio'] !== undefined ? { expect_audio: values['expect-audio'] } : {}),
        ...(values['safe-zone'] !== undefined ? { safe_zone: values['safe-zone'] } : {}),
        ...(values.platform !== undefined ? { platform: values.platform } : {}),
        ...(values['external-report'] !== undefined ? { external_report_path: path.resolve(String(values['external-report'])) } : {}),
        ...(values['render-json'] !== undefined ? { render_json_path: path.resolve(String(values['render-json'])) } : {}),
        check_reframe: Boolean(values.reframe),
        check_loop: Boolean(values.loop),
        ...waiversOpt,
        strict: gateStrict,
      });

      const gates = { video: videoRes };
      if (!values['no-hook']) {
        gates.hook = await dispatchToolCall('qa_hook', {
          video_path: video,
          ...(values['max-payoff'] !== undefined ? { max_payoff_sec: Number(values['max-payoff']) } : {}),
          ...calOpt,
          ...waiversOpt,
          strict: gateStrict,
        });
      }
      if (!values['no-attention']) {
        gates.attention = await dispatchToolCall('qa_attention', {
          video_path: video,
          ...(values['max-valley'] !== undefined ? { max_valley_sec: Number(values['max-valley']) } : {}),
          ...(values['max-dead-tail'] !== undefined ? { max_dead_tail_sec: Number(values['max-dead-tail']) } : {}),
          ...calOpt,
          ...waiversOpt,
          strict: gateStrict,
        });
      }
      if (values.cover) {
        gates.cover = await dispatchToolCall('qa_cover', {
          cover_path: path.resolve(String(values.cover)),
          video_path: video,
          ...(values.title !== undefined ? { title: String(values.title) } : {}),
          ...waiversOpt,
          strict: gateStrict,
        });
      }
      const runRhythm = Boolean(isRelease || values.rhythm || values.timeline || values.cuts || values.bpm || values.music || values.beats || values.events);
      if (runRhythm) {
        const cuts = typeof values.cuts === 'string'
          ? values.cuts.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
          : undefined;
        gates.rhythm = await dispatchToolCall('qa_rhythm', {
          media_path: video,
          ...(cuts ? { cuts } : {}),
          ...(values.timeline !== undefined ? { timeline_path: path.resolve(String(values.timeline)) } : {}),
          ...(values.music !== undefined ? { music_path: path.resolve(String(values.music)) } : {}),
          ...(values.beats !== undefined ? { beats_path: path.resolve(String(values.beats)) } : {}),
          ...(values.events !== undefined ? { events: String(values.events) } : {}),
          ...(values.bpm !== undefined ? { bpm: Number(values.bpm) } : {}),
          ...(values.tol !== undefined ? { tolerance_ms: Number(values.tol) } : {}),
          ...waiversOpt,
          strict: gateStrict,
        });
      }

      if (values.captions) {
        gates.captions = await dispatchToolCall('qa_captions', {
          media_path: video,
          captions_path: String(values.captions),
          ...(values.granularity !== undefined ? { granularity: values.granularity } : {}),
          ...(values.fps !== undefined ? { fps: Number(values.fps) } : {}),
          ...waiversOpt,
          strict: gateStrict,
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
          strict: gateStrict,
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
      const readinessScore = computeReadinessScore(gates);

      const payload = { ok, strict: gateStrict, profile: isRelease ? 'release' : 'default', readinessScore, file: videoRes.file, tiers: mergedTiers, gates };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`${formatVerdict(ok, mergedTiers.reflex.active)} gate ${path.basename(videoRes.file)} (readiness=${readinessScore}/100, floor=${mergedTiers.floor.active}, reflex=${mergedTiers.reflex.active}, waived=${mergedTiers.reflex.waived}, finish=${mergedTiers.finish.active})`);
        for (const [name, g] of gateEntries) {
          const gLabel = formatVerdict(Boolean(g.ok), g.tiers?.reflex?.active ?? 0);
          console.log(`  [${name}] ${gLabel} (floor=${g.tiers?.floor?.active ?? 0}, reflex=${g.tiers?.reflex?.active ?? 0})`);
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
      const [sub, target, target2] = positionals;
      if (sub === 'prepare' && target) {
        const personas = typeof values.personas === 'string'
          ? values.personas.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const res = await dispatchToolCall('review_blind', {
          action: 'prepare',
          video_path: target,
          ...(values.audience !== undefined ? { audience: values.audience } : {}),
          ...(personas?.length ? { personas } : {}),
          include_proxy: Boolean(values.proxy),
          ...(values['work-dir'] !== undefined ? { work_dir: values['work-dir'] } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      if (sub === 'compare-prepare' && target && target2) {
        const res = await dispatchToolCall('review_blind', {
          action: 'compare_prepare',
          video_a: target,
          video_b: target2,
          ...(values.audience !== undefined ? { audience: values.audience } : {}),
          include_proxy: Boolean(values.proxy),
          ...(values['work-dir'] !== undefined ? { work_dir: values['work-dir'] } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        return 0;
      }
      if (sub === 'compare-verify' && target) {
        if (!values['comparison-report']) {
          console.error('Usage: video-qa-mcp blind compare-verify <requestId> --comparison-report <json|@file>');
          return 2;
        }
        const res = await dispatchToolCall('review_blind', {
          action: 'compare_verify',
          requestId: target,
          comparison_report: readJsonOption(values['comparison-report']),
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
