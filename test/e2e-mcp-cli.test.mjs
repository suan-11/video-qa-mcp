// @ts-check
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpegArgv, runSync } from '../src/lib/proc.mjs';
import { TOOLS } from '../src/mcp-server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'video-qa-mcp.mjs');

function makeSyntheticVideos(dir) {
  const ff = ffmpegArgv();
  const badVideo = path.join(dir, 'bad-slop.mp4');
  // 6s video: 2s color + 2s mid-film black + 2s static color, silent audio -> triggers black.mid_film, density.static_span, audio.silent
  const r1 = runSync([
    ...ff, '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=1.5',
    '-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=24:d=1.0',
    '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=24:d=4.5',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=7.0',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
    '-map', '[v]', '-map', '3:a',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', badVideo,
  ]);
  assert.equal(r1.status, 0, `Failed to synthesize badVideo: ${r1.stderr}`);

    const goodVideo = path.join(dir, 'good-beat.mp4');
  // 4s video with punctuated 0.5s scene cuts (high CV, no static span >=3.5s, 120 BPM audio pulse)
  const r2 = runSync([
    ...ff, '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=orange:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=cyan:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=magenta:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'color=c=purple:s=320x180:r=24:d=0.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=4.0',
    '-filter_complex', '[0:v][1:v][2:v][3:v][4:v][5:v][6:v][7:v]concat=n=8:v=1:a=0[v];[8:a]volume=\'if(lt(mod(t,0.5),0.08),0.8,0.05)\':eval=frame[a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', goodVideo,
  ]);
  assert.equal(r2.status, 0, `Failed to synthesize goodVideo: ${r2.stderr}`);

  const beat125Video = path.join(dir, 'beat-125bpm.mp4');
  // 125 BPM (beat period 0.48s): 25fps cuts every 0.48s = 12 frames exact (non-multiple of 4fps 0.25s grid)
  const r3 = runSync([
    ...ff, '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=orange:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=yellow:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=cyan:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=magenta:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'color=c=purple:s=320x180:r=25:d=0.48',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=3.84',
    '-filter_complex', '[0:v][1:v][2:v][3:v][4:v][5:v][6:v][7:v]concat=n=8:v=1:a=0[v];[8:a]volume=\'if(lt(mod(t,0.48),0.08),0.8,0.05)\':eval=frame[a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', beat125Video,
  ]);
  assert.equal(r3.status, 0, `Failed to synthesize beat125Video: ${r3.stderr}`);

  return { badVideo, goodVideo, beat125Video };
}

async function runStdioMcpSession(requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      resolve({ code, lines, stderr });
    });
    for (const req of requests) {
      child.stdin.write(JSON.stringify(req) + '\n');
    }
    child.stdin.end();
  });
}

export async function run() {
  // 1. Schema token budget check (< 2500 tokens across 12 tools)
  const approxTokens = Math.ceil(JSON.stringify(TOOLS).length / 4);
  assert.ok(approxTokens < 2500, `Tool schema too large: ~${approxTokens} tokens`);

  const tmp = mkdtempSync(path.join(tmpdir(), 'vqa-e2e-'));
  try {
    const { badVideo, goodVideo, beat125Video } = makeSyntheticVideos(tmp);
    const factsPath = path.join(tmp, 'FACTS.md');
    const srtPath = path.join(tmp, 'sub.srt');
    writeFileSync(factsPath, 'Speedup is 3.2x across 60fps renders.\n', 'utf8');
    writeFileSync(srtPath, '1\n00:00:00,000 --> 00:00:02,000\nWe measured 3.2x speedup at 60fps.\n', 'utf8');

    // A recognized option must never be silently ignored by another command.
    for (const [option, ...args] of [
      ['--release', 'facts', factsPath, srtPath],
      ['--strict', 'compare', goodVideo, badVideo],
      ['--profile', 'check', goodVideo, '--profile=release'],
      ['--proxy', 'blind', 'status', 'unused', '--work-dir', tmp],
      ['--judge', 'waivers', '--judge=facts.unverified_number'],
      ['--fps', 'gate', goodVideo, '--fps=30'],
      ['--granularity', 'gate', goodVideo, '--granularity=word'],
      ['--title', 'gate', goodVideo, '--title=unseen'],
      ['--max-payoff', 'gate', goodVideo, '--no-hook', '--max-payoff=1'],
      ['--max-valley', 'gate', goodVideo, '--no-attention', '--max-valley=2'],
      ['--max-dead-tail', 'gate', goodVideo, '--no-attention', '--max-dead-tail=1'],
      ['--calibration', 'gate', goodVideo, '--no-attention', '--no-hook', '--calibration=ignored'],
      ['--release', 'gate', goodVideo, '--profile=default'],
      ['--strict', 'skill'],
      ['--waivers', 'facts', factsPath, srtPath, '--waivers=one.json', '--waivers=two.json'],
    ]) {
      if (!args.some(arg => arg.startsWith(option + '='))) args.push(option);
      const rejected = runSync([process.execPath, BIN, ...args]);
      assert.equal(rejected.status, 2, args.join(' '));
      assert.ok(rejected.stderr.includes(option), rejected.stderr);
    }
    const extra = runSync([process.execPath, BIN, 'check', goodVideo, badVideo]);
    assert.equal(extra.status, 2, 'check must not silently skip a second video');
    assert.ok(extra.stderr.includes(badVideo));
    const extraOutput = runSync([process.execPath, BIN, 'beats', goodVideo, '-o', 'first.json', '--output=second.json']);
    assert.equal(extraOutput.status, 2);
    assert.match(extraOutput.stderr, /--output/);

    // Explicit waiver paths are required even in preview mode. An implicit default is optional.
    const absent = path.join(tmp, 'missing-waivers.json');
    const audit = runSync([process.execPath, BIN, 'waivers', absent]);
    assert.equal(audit.status, 1);
    assert.equal(JSON.parse(audit.stdout).exists, false);
    const missing = runSync([process.execPath, BIN, 'facts', factsPath, srtPath, '--waivers', absent, '--json']);
    assert.equal(missing.status, 1);
    assert.deepEqual(JSON.parse(missing.stdout).tiers.floor.codes, ['waiver.invalid']);
    assert.ok(!existsSync(absent));

    // A malformed request must not prevent the next line from being processed.
    const session = await runStdioMcpSession([
      null, [], {}, { jsonrpc: '2.0', id: 1 }, { jsonrpc: '2.0', id: false, method: 'ping' },
      { id: 1, method: 'ping' }, { jsonrpc: '2.0', id: null, method: 'ping' },
      { jsonrpc: '2.0', id: 'bad-params', method: 'tools/call', params: [] },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 0, method: 'ping' },
      { jsonrpc: '2.0', id: 'audit', method: 'tools/call', params: {
        name: 'qa_facts', arguments: { facts_path: factsPath, target_paths: [srtPath], waivers_path: absent },
      } },
    ]);
    assert.equal(session.code, 0, session.stderr);
    assert.equal(session.lines.length, 10);
    for (const msg of session.lines.slice(0, 7)) assert.equal(msg.error.code, -32600);
    assert.equal(session.lines[7].error.code, -32602);
    assert.deepEqual(session.lines[8], { jsonrpc: '2.0', id: 0, result: {} });
    const missingMcp = JSON.parse(session.lines[9].result.content[0].text);
    assert.equal(missingMcp.ok, false);
    assert.deepEqual(missingMcp.tiers.floor.codes, ['waiver.invalid']);

    // 2. CLI check --strict on badVideo must exit 1
    const cliBad = runSync([process.execPath, BIN, 'check', badVideo, '--strict', '--json']);
    assert.equal(cliBad.status, 1, 'bad-slop.mp4 under --strict must exit 1');
    const badJson = JSON.parse(cliBad.stdout);
    assert.ok(badJson.findings.some((f) => f.code === 'black.mid_film'));
    assert.ok(badJson.findings.some((f) => f.code === 'density.static_span'));
    assert.ok(badJson.findings.some((f) => f.code === 'audio.silent'));

    // 3. CLI check on goodVideo with matching expectations must exit 0 (including boolean flag before positional & --flag=val)
    const cliGood = runSync([
      process.execPath, BIN, 'check', '--strict', '--json', goodVideo,
      '--expect-size=320x180', '--expect-fps', '24', '--expect-audio', 'required',
    ]);
    assert.equal(cliGood.status, 0, `goodVideo failed strict check: ${cliGood.stdout}`);

    // Empty shell variables must never silently turn off requested checks.
    for (const args of [
      ['--cover='], ['--captions='], ['--facts='], ['--beats='], ['--music=  '],
      ['--timeline='], ['--bpm='], ['--targets', srtPath],
      ['--facts', factsPath, '--targets', srtPath + ', '],
    ]) {
      const invalid = runSync([process.execPath, BIN, 'gate', goodVideo, '--strict', '--json', ...args]);
      assert.equal(invalid.status, 2, `gate should reject ${args.join(' ')}`);
      assert.match(invalid.stderr, /--(cover|captions|facts|beats|music|timeline|bpm|targets)/);
    }

    const aiAnimCheck = path.join(tmp, 'ai-anim-check.json');
    writeFileSync(aiAnimCheck, JSON.stringify({
      schema: 'ai-anim.check/v1', status: 'complete', task: 'good', renderer: 'legacy',
      scope: { quick: false, strict: false, only: null },
      ok: false, errors: ['Engine rejected frame 12'], skipped: [],
      findings: [{ code: 'scene.render-error', tier: 'floor', count: 1, detail: 'Engine rejected frame 12', waived: false }],
    }), 'utf8');
    const cliIntegrated = runSync([process.execPath, BIN, 'gate', goodVideo, '--external-report', aiAnimCheck, '--json']);
    assert.equal(cliIntegrated.status, 1, 'ai-anim floor must block the unified gate even without --strict');
    const integrated = JSON.parse(cliIntegrated.stdout);
    assert.equal(integrated.tiers.floor.active, 1);
    assert.equal(integrated.gates.video.externalReport.source.task, 'good');
    assert.ok(integrated.gates.video.findings.some((f) => f.code === 'ai-anim.scene.render-error' && f.tier === 'floor'));

    const failedReport = path.join(tmp, 'failed.json');
    writeFileSync(failedReport, JSON.stringify({ ok: false, lint: { ok: true } }));
    const failedSource = runSync([process.execPath, BIN, 'check', goodVideo, '--external-report', failedReport, '--json']);
    assert.equal(failedSource.status, 1);
    assert.equal(JSON.parse(failedSource.stdout).externalReport.ok, false);

    const shortVideo = path.join(tmp, 'three-frames.mp4');
    const short = runSync([...ffmpegArgv(), '-v', 'error', '-i', goodVideo, '-an', '-frames:v', '3', shortVideo]);
    assert.equal(short.status, 0, short.stderr);
    // Clips shorter than half a 3 fps interval still have a legibility sample.
    const shortHook = runSync([process.execPath, BIN, 'hook', shortVideo, '--json']);
    assert.equal(shortHook.status, 0, shortHook.stderr);
    assert.equal(JSON.parse(shortHook.stdout).metrics.legibility.sampledFrames, 1);
    const shortGate = runSync([process.execPath, BIN, 'gate', shortVideo, '--strict', '--no-hook', '--json']);
    assert.equal(shortGate.status, 1);
    const shortResult = JSON.parse(shortGate.stdout);
    assert.equal(shortResult.gates.attention.status, 'INSUFFICIENT_DATA');
    assert.equal(shortResult.gates.attention.ok, false);
    assert.ok(shortResult.readinessScore < 100);
    const singleFrame = path.join(tmp, 'single.mp4');
    assert.equal(runSync([...ffmpegArgv(), '-v', 'error', '-i', goodVideo, '-an', '-frames:v', '1', singleFrame]).status, 0);
    const oneCrop = runSync([process.execPath, BIN, 'reframe', singleFrame, '--strict', '--json']);
    assert.equal(oneCrop.status, 1);
    assert.equal(JSON.parse(oneCrop.stdout).status, 'INSUFFICIENT_DATA');
    assert.deepEqual(JSON.parse(oneCrop.stdout).findings, []);
    for (const [probe, video] of [['attention', shortVideo], ['hook', singleFrame]]) {
      const incomplete = runSync([process.execPath, BIN, probe, video, '--strict', '--json']);
      assert.equal(incomplete.status, 1, incomplete.stdout);
      assert.equal(JSON.parse(incomplete.stdout).ok, false);
      const preview = runSync([process.execPath, BIN, probe, video]);
      assert.equal(preview.status, 0);
      assert.match(preview.stdout, /^SKIP.*INSUFFICIENT/);
    }
    assert.deepEqual(shortResult.incompleteProbes, ['motion', 'attention']);
    const shortCheck = runSync([process.execPath, BIN, 'check', shortVideo, '--strict', '--json']);
    assert.equal(shortCheck.status, 1, shortCheck.stdout);
    assert.deepEqual(JSON.parse(shortCheck.stdout).incompleteProbes, ['motion']);

    // A single sampled crop frame cannot measure movement. Disabling unrelated
    // probes must not let an incomplete video analysis pass a strict gate.
    const halfSecond = path.join(tmp, 'half-second.mp4');
    const half = runSync([...ffmpegArgv(), '-v', 'error', '-i', goodVideo, '-an', '-frames:v', '12', halfSecond]);
    assert.equal(half.status, 0, half.stderr);
    const partial = runSync([process.execPath, BIN, 'gate', halfSecond, '--strict', '--no-hook', '--no-attention', '--reframe', '--json']);
    assert.equal(partial.status, 1, partial.stdout);
    assert.deepEqual(JSON.parse(partial.stdout).incompleteProbes, ['motion', 'reframe']);
    assert.ok(JSON.parse(partial.stdout).readinessScore < 100);
    for (const command of ['check', 'reframe']) {
      const preview = runSync([process.execPath, BIN, command, halfSecond, '--json']);
      assert.equal(preview.status, 0, preview.stdout);
      assert.equal(JSON.parse(preview.stdout).status, 'INSUFFICIENT_DATA');
      const strict = runSync([process.execPath, BIN, command, halfSecond, '--strict']);
      assert.equal(strict.status, 1, strict.stdout);
      assert.match(strict.stdout, /^FAIL.*INSUFFICIENT/);
    }

    const rhythmPath = path.join(tmp, 'rhythm.json');
    writeFileSync(rhythmPath, JSON.stringify([
      { t_start: 0, t_end: 3, beat_role: 'hold' },
      { t_start: 3, t_end: 3.5, beat_role: 'release' },
      { t_start: 3.5, t_end: 4, beat_role: 'residue' },
    ]), 'utf8');
    const cliScore = runSync([process.execPath, BIN, 'score', goodVideo, '--events', rhythmPath, '--strict', '--json']);
    assert.equal(cliScore.status, 1, `A visually flat opening must not pass strict scoring: ${cliScore.stdout}`);
    const scored = JSON.parse(cliScore.stdout);
    assert.equal(scored.schema, 'video-qa.score/v1');
    assert.equal(scored.sample_count, 16);
    assert.notEqual(scored.rhythmScore.status, 'observed');
    assert.equal(scored.focus.status, 'unmeasured');

    // 3b. Auto-detected 125 BPM cuts via scdet must pass rhythm --strict
    const cliRhythm125 = runSync([process.execPath, BIN, 'rhythm', '--strict', '--json', beat125Video]);
    for (const cmd of ['rhythm', 'gate']) {
      const typo = runSync([process.execPath, BIN, cmd, goodVideo, '--events', 'cut', '--strict', '--json']);
      assert.equal(typo.status, 2);
      assert.match(typo.stderr, /events.*cuts.*accents.*both/i);
    }
    assert.equal(cliRhythm125.status, 0, `125 BPM auto-cut rhythm failed: ${cliRhythm125.stdout}`);
    const tolGate = runSync([process.execPath, BIN, 'gate', beat125Video, '--no-hook', '--no-attention', '--tol=35', '--json']);
    assert.equal(tolGate.status, 0, tolGate.stderr);
    assert.equal(JSON.parse(tolGate.stdout).gates.rhythm.status, 'OK');
    const badTol = runSync([process.execPath, BIN, 'gate', goodVideo, '--tol=0']);
    assert.equal(badTol.status, 2);
    assert.match(badTol.stderr, /tolerance_ms/);

    // 3c. CLI facts with waiver + blind verify + invalid requestId rejection
    const badSrt = path.join(tmp, 'bad.srt');
    writeFileSync(badSrt, '1\n00:00:00,000 --> 00:00:02,000\nUp to 99% faster!\n', 'utf8');
    const factsWaiver = path.join(tmp, 'facts-waivers.json');
    const addW = runSync([
      process.execPath, BIN, 'waivers', factsWaiver, '--add',
      '--judge', 'facts.unverified_number',
      '--guard', 'bad.srt intentionally uses illustrative 99% teaser',
      '--reason', 'Teaser caption in bad.srt uses illustrative 99% rounded figure.',
      '--target', 'bad.srt',
    ]);
    assert.equal(addW.status, 0, `Failed to add facts waiver: ${addW.stderr}`);
    const cliFactsWaived = runSync([
      process.execPath, BIN, 'facts', factsPath, badSrt, '--waivers', factsWaiver, '--strict', '--json',
    ]);
    assert.equal(cliFactsWaived.status, 0, `Waived facts should pass strict: ${cliFactsWaived.stdout}`);

    const otherSrt = path.join(tmp, 'other.srt');
    writeFileSync(otherSrt, '1\n00:00:00,000 --> 00:00:02,000\nUp to 99% faster!\n', 'utf8');
    const globalFactsWaiver = path.join(tmp, 'facts-global-waivers.json');
    const addGlobal = runSync([
      process.execPath, BIN, 'waivers', globalFactsWaiver, '--add',
      '--judge', 'facts.unverified_number',
      '--guard', 'All teasers intentionally use illustrative numbers',
      '--reason', 'All teaser captions were reviewed for explicitly illustrative examples.',
    ]);
    assert.equal(addGlobal.status, 0, addGlobal.stderr);

    const cliBlindPrep = runSync([
      process.execPath, BIN, 'blind', 'prepare', goodVideo, '--work-dir', tmp,
    ]);
    assert.equal(cliBlindPrep.status, 0);
    const prepObj = JSON.parse(cliBlindPrep.stdout);
    const blindReportFile = path.join(tmp, 'blind-report.json');
    const checksFile = path.join(tmp, 'checks.json');
    writeFileSync(blindReportFile, JSON.stringify({
      impression: 'Rhythmic test cuts',
      observations: [{ second: 0.5, observation: 'Color cut visible' }],
    }), 'utf8');
    writeFileSync(checksFile, JSON.stringify({
      question: { status: 'pass', evidence: 'Clear opening', second: 0.5 },
      causality: { status: 'pass', evidence: 'Steady cuts', second: 1.5 },
      mapping: { status: 'pass', evidence: 'Audio matches cuts', second: 2.0 },
      conclusion: { status: 'pass', evidence: 'Clean end', second: 3.5 },
    }), 'utf8');
    const cliBlindVerify = runSync([
      process.execPath, BIN, 'blind', 'verify', prepObj.requestId,
      '--work-dir', tmp, '--blind-report', `@${blindReportFile}`, '--checks', `@${checksFile}`,
    ]);
    assert.equal(cliBlindVerify.status, 0, `blind verify CLI failed: ${cliBlindVerify.stderr}`);
    assert.equal(JSON.parse(cliBlindVerify.stdout).status, 'pass');

    const badReq = runSync([process.execPath, BIN, 'blind', 'status', '../evil', '--work-dir', tmp]);
    assert.equal(badReq.status, 2, 'Path traversal requestId must be rejected');

    const cliSkill = runSync([process.execPath, BIN, 'skill']);
    assert.equal(cliSkill.status, 0, `CLI skill failed: ${cliSkill.stderr}`);
    assert.ok(cliSkill.stdout.includes('name: video-qa'), 'CLI skill must output bundled SKILL.md');

    // 3d. CLI captions aligned vs silent cue
    const alignedSrt = path.join(tmp, 'aligned.srt');
    writeFileSync(alignedSrt, '1\n00:00:00,100 --> 00:00:03,800\nAligned beats.\n', 'utf8');
    const cliCapPass = runSync([process.execPath, BIN, 'captions', '--strict', '--json', goodVideo, alignedSrt]);
    assert.equal(cliCapPass.status, 0, `Aligned captions failed: ${cliCapPass.stdout}`);

    const silentCapSrt = path.join(tmp, 'silent-cap.srt');
    writeFileSync(silentCapSrt, '1\n00:00:01,500 --> 00:00:02,500\nMuted speech.\n', 'utf8');
    const cliCapFail = runSync([process.execPath, BIN, 'captions', '--strict', '--json', badVideo, silentCapSrt]);
    assert.equal(cliCapFail.status, 1, 'Silent cue under --strict must exit 1');

    // 3e. CLI check with --safe-zone portrait on clean goodVideo
    const cliSafeClean = runSync([process.execPath, BIN, 'check', '--safe-zone', 'portrait', '--strict', '--json', goodVideo]);
    assert.equal(cliSafeClean.status, 0, `Clean portrait safe-zone check failed: ${cliSafeClean.stdout}`);

    // 4. Full stdio MCP session (initialize -> tools/list -> prompts -> all 4 tools + include_images)
    const mcp = await runStdioMcpSession([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 8, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 9, method: 'prompts/get', params: { name: 'video-qa-gate', arguments: { video_path: goodVideo, expect_size: '320x180' } } },
      { jsonrpc: '2.0', id: 10, method: 'prompts/get', params: { name: 'blind-review-sop', arguments: { video_path: goodVideo } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'qa_video', arguments: { video_path: badVideo, strict: true } } },
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'qa_video', arguments: { video_path: goodVideo, external_report_path: aiAnimCheck } } },
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'qa_score', arguments: { input_path: goodVideo, events_path: rhythmPath, profile: 'aigen' } } },
      { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'beat_map', arguments: { media_path: goodVideo, fps: 24 } } },
      { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'qa_hook', arguments: { video_path: badVideo, strict: true } } },
      { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'qa_attention', arguments: { video_path: badVideo, strict: true } } },
      { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'qa_compare', arguments: { video_a: badVideo, video_b: goodVideo } } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'qa_rhythm', arguments: { media_path: goodVideo, cuts: [0.5, 1.0, 1.5, 2.0] } } },
      { jsonrpc: '2.0', id: 41, method: 'tools/call', params: { name: 'qa_rhythm', arguments: { media_path: goodVideo, events: 'cut' } } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'qa_facts', arguments: { facts_path: factsPath, target_paths: [srtPath] } } },
      { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'qa_facts', arguments: { facts_path: factsPath, target_paths: [badSrt, otherSrt], waivers_path: factsWaiver } } },
      { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'qa_facts', arguments: { facts_path: factsPath, target_paths: [badSrt, otherSrt], waivers_path: globalFactsWaiver } } },
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: { action: 'prepare', video_path: goodVideo, work_dir: tmp, requestId: 'req-e2e-1', mode: 'pack' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: { action: 'status', work_dir: tmp, requestId: 'req-e2e-1', include_images: true },
        },
      },
      {
        jsonrpc: '2.0',
        id: 111,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: { action: 'status', work_dir: tmp, requestId: 'req-e2e-1', include_images: true, artifacts: ['feed_0_3s'] },
        },
      },
      {
        jsonrpc: '2.0',
        id: 112,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: { action: 'status', work_dir: tmp, requestId: 'req-e2e-1', include_images: true, artifacts: ['audio_profile'] },
        },
      },
      {
        jsonrpc: '2.0',
        id: 113,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: {
            action: 'verify',
            work_dir: tmp,
            requestId: 'req-e2e-1',
            strict: true,
            blind_report: {
              impression: 'Clear test pattern with rhythmic pulse.',
              observations: [{ second: 0.5, observation: 'Visible test pattern frame' }],
            },
            checks: {
              question: { status: 'pass', evidence: 'Opening visual establishes test scope', second: 0.5 },
              causality: { status: 'pass', evidence: 'Motion progresses continuously', second: 1.5 },
              mapping: { status: 'pass', evidence: 'Audio pulse matches visual beat', second: 2.0 },
              conclusion: { status: 'pass', evidence: 'Ends cleanly at 4.0s', second: 3.8 },
            },
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: {
            action: 'verify',
            work_dir: tmp,
            requestId: 'req-e2e-1',
            strict: true,
            feed_verdict: { decision: 'stay', swipe_at_sec: null, reason: 'Clear rhythmic color cuts.', readable_text: [] },
            blind_report: {
              impression: 'Clear test pattern with rhythmic pulse.',
              observations: [{ second: 0.5, observation: 'Visible test pattern frame' }],
            },
            checks: {
              question: { status: 'pass', evidence: 'Opening visual establishes test scope', second: 0.5 },
              causality: { status: 'pass', evidence: 'Motion progresses continuously', second: 1.5 },
              mapping: { status: 'pass', evidence: 'Audio pulse matches visual beat', second: 2.0 },
              conclusion: { status: 'pass', evidence: 'Ends cleanly at 4.0s', second: 3.8 },
            },
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 114,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: {
            action: 'verify',
            work_dir: tmp,
            requestId: 'req-e2e-1',
            blind_report: {
              impression: 'Overwrite attempt.',
              observations: [{ second: 0.5, observation: 'Overwrite attempt.' }],
            },
            checks: {
              question: { status: 'pass', evidence: 'Overwrite', second: 0.5 },
              causality: { status: 'pass', evidence: 'Overwrite', second: 1.5 },
              mapping: { status: 'pass', evidence: 'Overwrite', second: 2.0 },
              conclusion: { status: 'pass', evidence: 'Overwrite', second: 3.8 },
            },
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 115,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: {
            action: 'compare_prepare',
            video_a: badVideo,
            video_b: goodVideo,
            work_dir: tmp,
            requestId: 'cmp-e2e-1',
            include_images: true,
          },
        },
      },
      {
        jsonrpc: '2.0',
        id: 116,
        method: 'tools/call',
        params: {
          name: 'review_blind',
          arguments: {
            action: 'status',
            work_dir: tmp,
            requestId: 'cmp-e2e-1',
            include_images: true,
            artifacts: ['opening_0_3s', 'audio_profile'],
          },
        },
      },
    ]);

    assert.equal(mcp.code, 0, `MCP process failed: ${mcp.stderr}`);
    assert.equal(mcp.lines.length, 26);
    const byId = (id) => mcp.lines.find((l) => l.id === id);
    assert.ok(byId(1).result.capabilities.prompts, 'initialize must advertise prompts capability');
    assert.equal(byId(2).result.tools.length, 12);
    assert.equal(byId(8).result.prompts.length, 2);
    assert.ok(byId(9).result.messages[0].content.text.includes('320x180'));
    const blindPrompt = byId(10).result.messages[0].content.text;
    assert.ok(blindPrompt.includes('include_images: true'));
    assert.match(blindPrompt, /feed_0_3s\.jpg.*timestamps_sec/);

    const statusContent = byId(11).result.content;
    assert.equal(statusContent.length, 4, 'status with include_images=true must return text + 3 JPEG image blocks');
    assert.equal(statusContent[1].type, 'image');
    assert.equal(statusContent[1].mimeType, 'image/jpeg');
    assert.ok(statusContent[1].data.startsWith('/9j/'), 'opening_0_3s image must be valid base64 JPEG');
    assert.equal(statusContent[2].type, 'image');
    assert.equal(statusContent[2].mimeType, 'image/jpeg');
    assert.ok(statusContent[2].data.startsWith('/9j/'), 'contact_sheet image must be valid base64 JPEG');
    assert.equal(statusContent[3].type, 'image');
    assert.equal(statusContent[3].mimeType, 'image/jpeg');
    assert.ok(statusContent[3].data.startsWith('/9j/'), 'feed_0_3s image must be valid base64 JPEG');

    const feedOnlyContent = byId(111).result.content;
    assert.equal(feedOnlyContent.length, 2, 'artifacts=["feed_0_3s"] must return text + 1 JPEG image block');
    assert.equal(feedOnlyContent[1].type, 'image');
    assert.equal(feedOnlyContent[1].data, statusContent[3].data);

    const audioOnlyContent = byId(112).result.content;
    assert.equal(audioOnlyContent.length, 2, 'artifacts=["audio_profile"] must return text + 1 JPEG image block');
    assert.equal(audioOnlyContent[1].type, 'image');
    assert.ok(audioOnlyContent[1].data.startsWith('/9j/'), 'audio_profile image must be valid base64 JPEG');

    assert.equal(byId(113).result.isError, true, 'strict verify without feed_verdict must fail');
    assert.match(byId(113).result.content[0].text, /feed_verdict is required in strict mode/);

    assert.equal(byId(114).result.isError, true, 're-verifying an already-sealed review must fail');
    assert.match(byId(114).result.content[0].text, /already sealed and cannot be overwritten/);

    const cmpPrepContent = byId(115).result.content;
    assert.equal(cmpPrepContent.length, 5, 'compare_prepare with include_images=true must return text + 4 JPEG image blocks');
    for (let i = 1; i <= 4; i++) {
      assert.equal(cmpPrepContent[i].type, 'image');
      assert.ok(cmpPrepContent[i].data.startsWith('/9j/'));
    }
    const cmpStatusContent = byId(116).result.content;
    assert.equal(cmpStatusContent.length, 5, 'compare status with opening_0_3s + audio_profile must return text + 4 JPEG image blocks');
    for (let i = 1; i <= 4; i++) {
      assert.equal(cmpStatusContent[i].type, 'image');
      assert.ok(cmpStatusContent[i].data.startsWith('/9j/'));
    }

    const qaRes = JSON.parse(byId(3).result.content[0].text);
    assert.equal(qaRes.ok, false);
    const importedQa = JSON.parse(byId(12).result.content[0].text);
    assert.equal(importedQa.ok, false);
    assert.equal(importedQa.externalReport.engine, 'ai-anim');
    assert.deepEqual(importedQa.tiers.floor.codes, ['ai-anim.scene.render-error']);
    const mcpScore = JSON.parse(byId(13).result.content[0].text);
    assert.equal(mcpScore.ok, true);
    assert.equal(mcpScore.profile, 'aigen');
    assert.equal(mcpScore.sample_count, scored.sample_count);

    const mcpBeatMap = JSON.parse(byId(14).result.content[0].text);
    assert.equal(mcpBeatMap.ok, true);
    assert.equal(mcpBeatMap.protocol, 'video-qa.beats/1');
    assert.ok(Math.abs(mcpBeatMap.bpm - 120) <= 1.5, `Expected ~120 BPM from beat_map, got ${mcpBeatMap.bpm}`);

    const mcpHookBad = JSON.parse(byId(15).result.content[0].text);
    assert.equal(mcpHookBad.ok, false, 'badVideo should fail strict qa_hook');
    assert.ok(mcpHookBad.findings.some((f) => f.code === 'hook.black_flash'));
    assert.ok(mcpHookBad.findings.some((f) => f.code === 'hook.silent_open'));

    const mcpAttnBad = JSON.parse(byId(16).result.content[0].text);
    assert.equal(mcpAttnBad.ok, false, 'badVideo should fail strict qa_attention');
    assert.ok(mcpAttnBad.findings.some((f) => f.code === 'ending.dead_tail'));

    const mcpCmp = JSON.parse(byId(17).result.content[0].text);
    assert.equal(mcpCmp.verdict, 'IMPROVED', `Expected IMPROVED for badVideo -> goodVideo, got ${JSON.stringify(mcpCmp)}`);
    assert.ok(mcpCmp.deltas.readinessDelta > 0);
    assert.ok(mcpCmp.fixedFindings.length > 0);

    const rhythmRes = JSON.parse(byId(4).result.content[0].text);
    assert.equal(byId(41).result.isError, true);
    assert.match(byId(41).result.content[0].text, /events.*cuts.*accents.*both/i);
    assert.equal(rhythmRes.status, 'OK');

    const factsRes = JSON.parse(byId(5).result.content[0].text);
    assert.equal(factsRes.ok, true);
    assert.equal(factsRes.verified_count, 2);
    const scopedFacts = JSON.parse(byId(18).result.content[0].text);
    assert.equal(scopedFacts.ok, false);
    assert.deepEqual(scopedFacts.findings.map((f) => [f.detail.file, f.waived]), [[badSrt, true], [otherSrt, false]]);
    const globalFacts = JSON.parse(byId(19).result.content[0].text);
    assert.equal(globalFacts.ok, true);
    assert.equal(globalFacts.tiers.reflex.waived, 2);

    const prepRes = JSON.parse(byId(6).result.content[0].text);
    assert.equal(prepRes.status, 'awaiting_blind_review');
    assert.ok(existsSync(prepRes.artifacts.opening_0_3s.path));
    assert.ok(existsSync(prepRes.artifacts.feed_0_3s.path));
    assert.ok(existsSync(prepRes.artifacts.contact_sheet.path));

    const verifyRes = JSON.parse(byId(7).result.content[0].text);
    assert.equal(verifyRes.status, 'pass');

    // 4. v0.3.0 CLI checks: word-level Remotion captions, --timeline rhythm, --platform, --external-report + rule waiver, and `gate`
    const remCap = path.join(tmp, 'remotion-words.json');
    writeFileSync(remCap, JSON.stringify([
      { text: 'Speedup', startMs: 0, endMs: 250 },
      { text: 'is', startMs: 250, endMs: 450 },
      { text: '3.2x', startMs: 450, endMs: 750 },
      { text: 'at', startMs: 750, endMs: 950 },
      { text: '60fps.', startMs: 950, endMs: 1350 },
    ]), 'utf8');
    const cliCap = runSync([process.execPath, BIN, 'captions', goodVideo, remCap, '--json']);
    assert.equal(cliCap.status, 0, `captions CLI failed: ${cliCap.stderr}`);
    const capJson = JSON.parse(cliCap.stdout);
    assert.equal(capJson.detected_format, 'remotion-captions-json');
    assert.equal(capJson.granularity_applied, 'cue');
    assert.equal(capJson.raw_item_count, 5);
    assert.equal(capJson.cue_count, 1);

    const tlFile = path.join(tmp, 'scenes.json');
    writeFileSync(tlFile, JSON.stringify({
      fps: 24,
      scenes: [
        { id: 's1', from: 0, to: 12 },
        { id: 's2', from: 12, to: 24 },
        { id: 's3', from: 24, to: 36 },
        { id: 's4', from: 36, to: 48 },
      ],
    }), 'utf8');
    const cliTl = runSync([process.execPath, BIN, 'rhythm', goodVideo, '--timeline', tlFile, '--strict', '--json']);
    assert.equal(cliTl.status, 0, `rhythm --timeline failed: ${cliTl.stdout}`);
    assert.equal(JSON.parse(cliTl.stdout).cuts_source, 'timeline:raea-scenes');

    const extReport = path.join(tmp, 'raea-check.json');
    writeFileSync(extReport, JSON.stringify({
      fps: 24,
      passed: ['motion.bounds'],
      findings: [{ check: 'text.contrast', level: 'error', frames: [12, 24], says: 'Low contrast' }],
    }), 'utf8');
    const cliGateFail = runSync([
      process.execPath, BIN, 'gate', goodVideo,
      '--platform', 'tiktok',
      '--external-report', extReport,
      '--strict', '--json',
    ]);
    assert.equal(cliGateFail.status, 1, 'gate --strict must fail on unwaived external.error');
    const gateFailJson = JSON.parse(cliGateFail.stdout);
    assert.equal(gateFailJson.gates.video.safeZone.profile, 'tiktok');
    assert.equal(gateFailJson.gates.video.externalReport.engine, 'raea');

    const ruleWaiver = path.join(tmp, 'rule-waivers.json');
    const addWaiver = runSync([
      process.execPath, BIN, 'waivers', ruleWaiver, '--add',
      '--judge', 'external.error', '--rule', 'text.contrast',
      '--guard', 'neon pill verified', '--reason', 'Neon glow contrast verified manually on frame 12.',
    ]);
    assert.equal(addWaiver.status, 0, `waivers --add --rule failed: ${addWaiver.stderr}`);

    const cliGatePass = runSync([
      process.execPath, BIN, 'gate', goodVideo,
      '--timeline', tlFile,
      '--captions', remCap,
      '--facts', factsPath,
      '--targets', remCap,
      '--external-report', extReport,
      '--waivers', ruleWaiver,
      '--strict', '--json',
    ]);
    assert.equal(cliGatePass.status, 0, `gate --strict with rule waiver should pass: ${cliGatePass.stdout}`);
    const gatePassJson = JSON.parse(cliGatePass.stdout);
    assert.equal(gatePassJson.ok, true);
    assert.equal(gatePassJson.tiers.reflex.waived, 1);
    assert.ok(gatePassJson.gates.hook, 'gate should include qa_hook by default');

    // 5. v0.4.0 CLI checks: beats export + rhythm --beats, hook CLI, gate --no-hook & PASS (N warnings) formatting
    const beatsFile = path.join(tmp, 'beats.json');
    const cliBeats = runSync([process.execPath, BIN, 'beats', goodVideo, '-o', beatsFile, '--fps', '24', '--json']);
    assert.equal(cliBeats.status, 0, `beats CLI failed: ${cliBeats.stderr}`);
    assert.ok(existsSync(beatsFile), 'beats -o must write beats.json');
    const brokenBeats = path.join(tmp, 'incomplete-beats.json');
    writeFileSync(brokenBeats, JSON.stringify({ ...JSON.parse(readFileSync(beatsFile, 'utf8')), status: 'INSUFFICIENT_DATA' }));
    const rejectedBeats = runSync([process.execPath, BIN, 'rhythm', goodVideo, '--beats', brokenBeats,
      '--events', 'cuts', '--cuts', '0.5,1,1.5', '--strict', '--json']);
    assert.equal(rejectedBeats.status, 2);
    assert.match(rejectedBeats.stderr, /beats file/i);
    const beatsJson = JSON.parse(cliBeats.stdout);
    assert.equal(beatsJson.protocol, 'video-qa.beats/1');

    // The grid repeats mathematically beyond the render. Such cuts are not evidence.
    const lateCuts = runSync([process.execPath, BIN, 'rhythm', goodVideo, '--beats', beatsFile,
      '--events', 'cuts', '--cuts', '120,121', '--strict', '--json']);
    assert.equal(lateCuts.status, 1, lateCuts.stderr);
    assert.equal(JSON.parse(lateCuts.stdout).status, 'INSUFFICIENT_DATA');
    const competingSources = ['--beats', beatsFile, '--music', 'unused.wav', '--bpm', '100',
      '--events', 'cuts', '--cuts', '120,121', '--timeline', 'unused.json'];
    const gateSources = runSync([process.execPath, BIN, 'gate', goodVideo, '--no-hook', '--no-attention',
      '--release', '--json', ...competingSources]);
    assert.equal(gateSources.status, 1, gateSources.stderr);
    const gateRhythm = JSON.parse(gateSources.stdout).gates.rhythm;
    assert.equal(gateRhythm.status, 'INSUFFICIENT_DATA');
    assert.deepEqual(gateRhythm.ignoredInputs, ['music_path', 'bpm', 'timeline_path']);
    const textSources = runSync([process.execPath, BIN, 'rhythm', goodVideo, ...competingSources]);
    assert.equal(textSources.status, 0, textSources.stderr);
    assert.match(textSources.stdout, /Ignored inputs: --music, --bpm, --timeline/);
    writeFileSync(brokenBeats, JSON.stringify({ ...beatsJson, bars: [{ t: null }] }));
    const rhythmRequest = (id, beats_path, cuts, events = 'cuts') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'qa_rhythm', arguments: { media_path: goodVideo, beats_path, events, cuts, strict: true },
    } });
    const rhythmSession = await runStdioMcpSession([
      rhythmRequest(1, brokenBeats, [0.5, 1]), rhythmRequest(2, beatsFile, [120, 121]),
      rhythmRequest(3, beatsFile, [1, 1]), rhythmRequest(4, beatsFile, [1, 2], 'accents'),
    ]);
    assert.equal(rhythmSession.code, 0, rhythmSession.stderr);
    assert.equal(rhythmSession.lines.length, 4);
    assert.equal(rhythmSession.lines[0].result.isError, true);
    assert.match(rhythmSession.lines[0].result.content[0].text, /Invalid beats file.*bars/);
    assert.deepEqual(JSON.parse(rhythmSession.lines[3].result.content[0].text).ignoredInputs, ['cuts']);
    for (const msg of rhythmSession.lines.slice(1, 3)) {
      const result = JSON.parse(msg.result.content[0].text);
      assert.equal(result.ignoredInputs, undefined);
      assert.equal(result.status, 'INSUFFICIENT_DATA');
      assert.equal(result.ok, false);
    }

    const cliRhythmBeats = runSync([process.execPath, BIN, 'rhythm', goodVideo, '--beats', beatsFile, '--events', 'both', '--strict', '--json']);
    assert.equal(cliRhythmBeats.status, 0, `rhythm --beats failed: ${cliRhythmBeats.stdout}`);
    const rbJson = JSON.parse(cliRhythmBeats.stdout);
    assert.equal(rbJson.beat_source, 'beats_file');
    assert.ok(rbJson.accents && rbJson.accents.totalAccents >= 2);

    const cliHookStrictFail = runSync([process.execPath, BIN, 'hook', badVideo, '--strict', '--json']);
    assert.equal(cliHookStrictFail.status, 1, 'badVideo must fail hook --strict');
    const hookBadJson = JSON.parse(cliHookStrictFail.stdout);
    assert.ok(hookBadJson.findings.some((f) => f.code === 'hook.black_flash'));

    const cliHookGood = runSync([process.execPath, BIN, 'hook', goodVideo, '--strict', '--json']);
    assert.equal(cliHookGood.status, 0, `goodVideo should pass hook --strict: ${cliHookGood.stdout}`);

    const cliGateNoHook = runSync([process.execPath, BIN, 'gate', goodVideo, '--no-hook', '--json']);
    assert.equal(cliGateNoHook.status, 0);
    assert.equal(JSON.parse(cliGateNoHook.stdout).gates.hook, undefined, '--no-hook must omit gates.hook');

    const cliGateWarnText = runSync([process.execPath, BIN, 'gate', badVideo]);
    assert.equal(cliGateWarnText.status, 0, 'non-strict gate with only reflex warnings exits 0');
    assert.match(cliGateWarnText.stdout, /PASS \(\d+ warnings?\)/, `Expected warning count in non-strict gate output: ${cliGateWarnText.stdout}`);
    assert.match(cliGateWarnText.stdout, /readiness=\d+\/100/);

    // 6. v0.5.0 CLI checks: attention, cover + hook match, reframe, compare, calibrate, release gate, blind A/B + audio waveform
    const coverPng = path.join(tmp, 'cover.png');
    const mkCover = runSync([
      ...ffmpegArgv(), '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=0.1',
      '-vf', 'drawbox=x=60:y=30:w=200:h=120:color=orange@1:t=fill',
      '-frames:v', '1', coverPng,
    ]);
    assert.equal(mkCover.status, 0, `Failed to synthesize cover.png: ${mkCover.stderr}`);
    const cliCover = runSync([process.execPath, BIN, 'cover', coverPng, '--video', goodVideo, '--title', '用纯Rust打造极速桌面特效工具！', '--json']);
    assert.equal(cliCover.status, 0, `cover CLI failed: ${cliCover.stderr}`);
    const coverJson = JSON.parse(cliCover.stdout);
    assert.equal(coverJson.status, 'OK');
    assert.ok(coverJson.metrics.hookMatch && Number.isFinite(coverJson.metrics.hookMatch.maxSimilarity));
    for (const video of [path.join(tmp, 'missing.mp4'), factsPath]) {
      const failed = runSync([process.execPath, BIN, 'cover', coverPng, '--video', video, '--strict', '--json']);
      assert.equal(failed.status, 1, failed.stdout);
      const report = JSON.parse(failed.stdout);
      assert.equal(report.status, 'ERROR');
      assert.ok(report.findings.some((f) => f.code === 'decode.corrupt' && f.message.includes(video)));
    }
    const standalone = runSync([process.execPath, BIN, 'cover', coverPng, '--json']);
    assert.equal(JSON.parse(standalone.stdout).status, 'OK');
    const oneMatch = runSync([process.execPath, BIN, 'cover', coverPng, '--video', singleFrame, '--json']);
    assert.equal(JSON.parse(oneMatch.stdout).status, 'OK');
    assert.ok(JSON.parse(oneMatch.stdout).metrics.hookMatch);

    const cliAttnGood = runSync([process.execPath, BIN, 'attention', goodVideo, '--strict', '--json']);
    assert.equal(cliAttnGood.status, 0, `goodVideo should pass strict attention: ${cliAttnGood.stdout}`);

    const cliReframe = runSync([process.execPath, BIN, 'reframe', goodVideo, '--json']);
    assert.equal(cliReframe.status, 0, `reframe CLI failed: ${cliReframe.stderr}`);

    const cliCompare = runSync([process.execPath, BIN, 'compare', badVideo, goodVideo, '--json']);
    assert.equal(cliCompare.status, 0, `compare CLI failed: ${cliCompare.stderr}`);
    const comparison = JSON.parse(cliCompare.stdout);
    assert.equal(comparison.verdict, 'IMPROVED');
    const seconds = comparison.perSecondAttentionDelta;
    assert.equal(seconds.length, 7);
    assert.equal(seconds[3].delta, seconds[3].v2 - seconds[3].v1);
    assert.ok(seconds.slice(4).every(s => Number.isFinite(s.v1) && s.v2 === null && s.delta === null));

    const retCsv = path.join(tmp, 'retention.csv');
    writeFileSync(retCsv, 'second,retention\n0,100%\n1,85%\n2,60%\n3,55%\n4,50%\n', 'utf8');
    const alias = path.join(tmp, 'alias.mp4');
    linkSync(goodVideo, alias);
    /** @type {Array<[string, string[], string]>} */
    const collisions = [
      ['beats', [goodVideo], goodVideo],
      ['beats', [goodVideo], alias],
      ['calibrate', [goodVideo, retCsv], goodVideo],
      ['calibrate', [goodVideo, retCsv], retCsv],
    ];
    for (const [cmd, inputs, output] of collisions) {
      const before = readFileSync(output);
      const rejected = runSync([process.execPath, BIN, cmd, ...inputs, '-o', output, '--json']);
      assert.equal(rejected.status, 2, 'Export must not replace an input file');
      assert.match(rejected.stderr, /output.*input/i);
      assert.deepEqual(readFileSync(output), before);
    }
    const wrongCal = path.join(tmp, 'wrong-calibration.json');
    const badDoc = JSON.stringify({ protocol: 'video-qa.calibration/1', thresholds: { maxPayoffSec: 'bad' } });
    writeFileSync(wrongCal, badDoc);
    for (const args of [
      ['hook', goodVideo, '--calibration', wrongCal, '--strict'],
      ['attention', goodVideo, '--calibration', wrongCal + '.missing', '--strict'],
      ['calibrate', goodVideo, retCsv, '-o', wrongCal],
    ]) {
      const rejected = runSync([process.execPath, BIN, ...args, '--json']);
      assert.equal(rejected.status, 2, 'Invalid calibration must fail: ' + args[0]);
      assert.match(rejected.stderr, /calibration/i);
      assert.equal(readFileSync(wrongCal, 'utf8'), badDoc);
    }
    const calOut = path.join(tmp, 'calibration.json');
    const cliCal = runSync([process.execPath, BIN, 'calibrate', goodVideo, retCsv, '-o', calOut, '--json']);
    assert.equal(cliCal.status, 0, `calibrate CLI failed: ${cliCal.stderr}`);
    assert.ok(existsSync(calOut), 'calibrate must write calibration.json');
    assert.equal(JSON.parse(cliCal.stdout).retentionEnd, 50);
    const saved = readFileSync(calOut);
    const invalidCsv = path.join(tmp, 'invalid.csv');
    for (const bad of ['0,100\n0,40', '9,70\n10,20', '0,100\n4,-10']) {
      writeFileSync(invalidCsv, bad);
      const rejected = runSync([process.execPath, BIN, 'calibrate', goodVideo, invalidCsv, '-o', calOut]);
      assert.equal(rejected.status, 2, bad);
      assert.match(rejected.stderr, /retention/i);
      assert.deepEqual(readFileSync(calOut), saved);
    }
    const calibrated = runSync([process.execPath, BIN, 'hook', goodVideo, '--calibration', calOut, '--json']);
    assert.equal(JSON.parse(calibrated.stdout).calibrated, true);
    const otherDir = path.join(tmp, 'another-draft');
    mkdirSync(otherDir);
    const otherVideo = path.join(otherDir, path.basename(goodVideo));
    copyFileSync(badVideo, otherVideo);
    for (const video of [otherVideo, goodVideo]) {
      const cal = runSync([process.execPath, BIN, 'calibrate', video, retCsv, '-o', calOut, '--json']);
      assert.equal(cal.status, 0, cal.stderr);
      assert.equal(JSON.parse(cal.stdout).sampleCount, 2, 'only recalibrating the same path replaces a sample');
    }
    const { samples } = JSON.parse(readFileSync(calOut, 'utf8'));
    assert.deepEqual(samples.map(s => s.videoPath).sort(), ['another-draft/good-beat.mp4', 'good-beat.mp4']);

    const cliRelease = runSync([process.execPath, BIN, 'gate', badVideo, '--release', '--json']);
    assert.equal(cliRelease.status, 1, 'gate --release must enforce strict mode and fail badVideo');
    assert.equal(JSON.parse(cliRelease.stdout).profile, 'release');

    const cmpPrep = runSync([process.execPath, BIN, 'blind', 'compare-prepare', badVideo, goodVideo, '--work-dir', tmp]);
    assert.equal(cmpPrep.status, 0, `blind compare-prepare failed: ${cmpPrep.stderr}`);
    const cmpPrepJson = JSON.parse(cmpPrep.stdout);
    assert.ok(existsSync(cmpPrepJson.artifacts.X.opening_0_3s.path));
    assert.ok(existsSync(cmpPrepJson.artifacts.Y.audio_profile.path));
    const cmpVer = runSync([
      process.execPath, BIN, 'blind', 'compare-verify', cmpPrepJson.requestId,
      '--work-dir', tmp,
      '--comparison-report', JSON.stringify({ winner: 'X', rationale: 'Stronger opening punch and pacing', dimensions: { hook: 'X', pacing: 'X' } }),
    ]);
    assert.equal(cmpVer.status, 0, `blind compare-verify failed: ${cmpVer.stderr}`);
    const cmpVerJson = JSON.parse(cmpVer.stdout);
    assert.ok(['A', 'B'].includes(cmpVerJson.winner));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
