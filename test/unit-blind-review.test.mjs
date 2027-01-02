// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  getBlindReviewStatus,
  listExternalHarnesses,
  prepareBlindReview,
  prepareCompareBlindReview,
  readBlindArtifactImages,
  sealBlindReview,
  verifyBlindReview,
  verifyCompareBlindReview,
} from '../src/lib/blind-review.mjs';
import { ffmpegArgv, runAsync } from '../src/lib/proc.mjs';

const report = { impression: 'A blue frame.', observations: [{ second: 0.1, observation: 'Blue remains visible.' }] };
const checks = Object.fromEntries(['question', 'causality', 'mapping', 'conclusion'].map((key) => [key, { status: 'pass', evidence: 'Reviewed.' }]));
const pendingChecks = { ...checks, question: { status: 'pending', evidence: 'More context needed.' } };
const cli = fileURLToPath(new URL('../bin/video-qa-mcp.mjs', import.meta.url));
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJson = (file, value) => writeFile(file, JSON.stringify(value));

async function waitForFile(file) {
  const end = Date.now() + 10_000;
  do {
    try { return await readFile(file, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    await delay(50);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for ' + file);
}

export async function run() {
  const sandbox = await mkdtemp(path.join(tmpdir(), 'video-qa-blind-'));
  const work = path.join(sandbox, 'work');
  const tmp = path.join(sandbox, 'work-alias');
  const oldHarness = process.env.VIDEO_QA_HARNESS_DIR;
  try {
    await mkdir(work);
    // Prepare through an alias, then use the same directory as the CLI's cwd.
    await symlink(work, tmp, process.platform === 'win32' ? 'junction' : 'dir');
    const video = path.join(tmp, 'video.mp4');
    const gen = await runAsync([...ffmpegArgv(), '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=24:d=1', '-pix_fmt', 'yuv420p', video]);
    assert.equal(gen.status, 0, gen.stderr);
    const original = await readFile(video);
    const input = { video_path: video, work_dir: tmp, requestId: 'concurrent' };
    const compare = { ...input, video_a: video, video_b: video, seed: 1 };
    const query = (requestId) => getBlindReviewStatus({ work_dir: tmp, requestId });
    const checkStatus = async (requestId, expected, exitCode, strict = true) => {
      const args = [process.execPath, cli, 'blind', 'status', requestId, '--json'];
      if (strict) args.push('--strict');
      const res = await runAsync(args, { cwd: work });
      const status = JSON.parse(res.stdout);
      assert.equal(status.status, expected, status.reason || res.stderr);
      assert.equal(res.status, exitCode, 'blind status for ' + expected);
    };
    await checkStatus('missing', 'not_found', 0, false);
    await checkStatus('missing', 'not_found', 1);
    const attempts = await Promise.allSettled([prepareBlindReview(input), prepareBlindReview(input)]);
    const success = attempts.find((r) => r.status === 'fulfilled');
    assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(String(attempts.find((r) => r.status === 'rejected')?.reason), /already exists/);
    assert.ok(success);
    const dir = success.value.jobDir;
    assert.ok(success.value.artifacts?.feed_0_3s?.path, 'pack mode must generate feed_0_3s.jpg');
    assert.equal(success.value.artifacts.feed_0_3s.width_px, 360);
    assert.match(success.value.blind_instructions, /video-feed-scroller/);
    await checkStatus(input.requestId, 'awaiting_blind_review', 1);
    await assert.rejects(prepareCompareBlindReview(compare), /already exists/);
    const verification = { ...input, blind_report: report, checks };
    assert.equal((await verifyBlindReview({ ...verification, work_dir: work })).status, 'pass');
    await checkStatus(input.requestId, 'pass', 0);
    const resultPath = path.join(dir, 'result.json');
    const saved = await json(resultPath);
    // Write-once sealing: re-verifying an already-sealed review must reject without mutating result.json.
    await assert.rejects(
      verifyBlindReview({ ...verification, checks: pendingChecks }),
      /already sealed and cannot be overwritten/,
    );
    assert.deepEqual(await json(resultPath), saved);
    await assert.rejects(verifyBlindReview({ ...verification, checks: {} }), /checks.question/);
    assert.deepEqual(await json(resultPath), saved);
    const jobPath = path.join(dir, 'job.json');
    const job = await json(jobPath);
    await writeJson(jobPath, { ...job, candidatePath: video });
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await assert.rejects(verifyBlindReview(verification), /Candidate path/);
    await writeJson(jobPath, job);
    const movedCandidate = path.join(dir, 'moved-video.mp4');
    await rename(job.candidatePath, movedCandidate);
    await assert.rejects(verifyBlindReview(verification), /Candidate video missing/);
    if (process.platform !== 'win32') {
      // The source has the same hash, so validation must reject the link itself.
      await symlink(video, job.candidatePath);
      await assert.rejects(verifyBlindReview(verification), /Candidate path must remain inside/);
      await rm(job.candidatePath);
    }
    await rename(movedCandidate, job.candidatePath);
    await writeJson(resultPath, { ...saved, sealId: undefined, blind: { ...saved.blind, sealId: undefined } });
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await writeFile(resultPath, '{oops');
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await writeJson(resultPath, saved);
    const { sealId: _outerSeal, blind, ...legacyResult } = saved;
    const { sealId: _innerSeal, ...legacyBlind } = blind;
    await writeJson(jobPath, { ...job, resultFormat: undefined });
    await writeJson(resultPath, legacyResult);
    await writeJson(path.join(dir, 'blind.json'), legacyBlind);
    assert.equal((await query(input.requestId)).status, 'pass');
    await writeJson(path.join(dir, 'blind.json'), saved.blind);
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await writeJson(path.join(dir, 'blind.json'), legacyBlind);
    await writeJson(path.join(dir, 'blind.json'), { ...legacyBlind, requestId: 'foreign-job' });
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await writeJson(jobPath, { ...job, resultFormat: undefined, mode: 'external', peer: { id: 'legacy' } });
    await writeJson(resultPath, { ...legacyResult, reviewer: 'legacy', blind: report });
    assert.equal((await query(input.requestId)).status, 'pass');
    await writeJson(resultPath, { ...legacyResult, reviewer: 'unknown', blind: report });
    assert.equal((await query(input.requestId)).status, 'invalidated');
    const failure = { status: 'pending', reason: 'Worker failed.', failedAt: new Date().toISOString() };
    await writeJson(resultPath, failure);
    assert.equal((await query(input.requestId)).status, 'pending');
    await writeJson(resultPath, { ...failure, requestId: 'foreign-job' });
    assert.equal((await query(input.requestId)).status, 'invalidated');
    await writeJson(jobPath, job);
    await writeJson(resultPath, saved);
    await writeFile(job.candidatePath, 'wrong candidate');
    await checkStatus(input.requestId, 'invalidated', 1);
    assert.deepEqual(await readFile(video), original, 'candidate writes must leave the source untouched');
    await assert.rejects(verifyBlindReview(verification), /SHA-256 mismatch/);
    assert.equal((await query(input.requestId)).status, 'invalidated');

    const pair = { ...compare, requestId: 'comparison' };
    const cmp = await prepareCompareBlindReview(pair);
    await checkStatus(pair.requestId, 'awaiting_blind_comparison', 1);
    await assert.rejects(prepareBlindReview(pair), /already exists/);
    const cmpJobPath = path.join(cmp.jobDir, 'compare_job.json');
    const cmpJob = await json(cmpJobPath);
    await writeJson(cmpJobPath, {
      ...cmpJob,
      sealed: { ...cmpJob.sealed, Y: { ...cmpJob.sealed.Y, candidatePath: cmpJob.sealed.X.candidatePath } },
    });
    assert.equal((await query(pair.requestId)).status, 'invalidated');
    await assert.rejects(verifyCompareBlindReview({ ...pair, comparison_report: { winner: 'X', rationale: 'More readable.' } }), /Candidate Y path/);
    await writeJson(cmpJobPath, cmpJob);
    const cmpVerify = { ...pair, comparison_report: { winner: 'X', rationale: 'More readable.' } };
    assert.equal((await verifyCompareBlindReview({ ...cmpVerify, work_dir: work })).winner, 'B');
    assert.equal((await query(pair.requestId)).status, 'completed');
    await checkStatus(pair.requestId, 'completed', 0);
    // Write-once sealing for comparisons.
    await assert.rejects(
      verifyCompareBlindReview({ ...cmpVerify, comparison_report: { winner: 'Y', rationale: 'Changed mind.' } }),
      /already sealed and cannot be overwritten/,
    );
    await writeJson(cmpJobPath, { ...cmpJob, protocol: 'invalid' });
    await assert.rejects(verifyCompareBlindReview(cmpVerify), /Invalid blind comparison job/);
    assert.equal((await query(pair.requestId)).status, 'invalidated');
    await writeJson(cmpJobPath, cmpJob);
    await writeFile(path.join(cmp.jobDir, 'compare_result.json'), '{oops');
    assert.equal((await query(pair.requestId)).status, 'invalidated');

    const registry = path.join(tmp, 'harnesses');
    await mkdir(registry);
    process.env.VIDEO_QA_HARNESS_DIR = registry;
    const harness = path.join(tmp, 'harness.mjs');
    await writeFile(harness, [
      'import { access, writeFile } from "node:fs/promises";',
      'import { setTimeout as delay } from "node:timers/promises";',
      'for await (const _chunk of process.stdin) {}',
      'if (process.argv[2] === "wait") {',
      '  await writeFile("ready", "ready");',
      '  for (let i = 0; ; i++) {',
      '    try { await access("release"); break; } catch (e) { if (i >= 200) throw e; }',
      '    await delay(50);',
      '  }',
      '}',
      'console.log(JSON.stringify(process.argv[2] === "wait" ? ' + JSON.stringify({ ...report, checks }) + ' : ' + JSON.stringify(report) + '));',
    ].join('\n'));
    for (const id of ['wait', 'report-only']) {
      await writeJson(path.join(registry, id + '.json'), { id, command: process.execPath, args: [harness, id] });
    }
    const ext = { ...input, requestId: 'report-only', mode: 'external', reviewer: 'report-only' };
    const external = await prepareBlindReview(ext);
    await waitForFile(path.join(external.jobDir, 'blind.json'));
    assert.equal((await query(ext.requestId)).status, 'blind_sealed_awaiting_verify');
    const externalJobPath = path.join(external.jobDir, 'job.json');
    const externalJob = await json(externalJobPath);
    await writeJson(externalJobPath, { ...externalJob, resultFormat: undefined });
    await writeJson(path.join(external.jobDir, 'result.json'), {
      protocol: externalJob.protocol,
      requestId: ext.requestId,
      status: 'pass',
      reviewer: 'report-only',
      sha256: externalJob.sha256,
      checks,
      blind: report,
      verifiedAt: new Date().toISOString(),
    });
    assert.equal((await query(ext.requestId)).status, 'blind_sealed_awaiting_verify');
    const late = { ...ext, requestId: 'late', reviewer: 'wait' };
    const lateJob = await prepareBlindReview(late);
    await waitForFile(path.join(lateJob.jobDir, 'ready'));
    assert.equal((await verifyBlindReview({ ...late, blind_report: report, checks: pendingChecks })).status, 'pending');
    await writeFile(path.join(lateJob.jobDir, 'release'), 'release');
    assert.equal(JSON.parse(await waitForFile(path.join(lateJob.jobDir, 'worker_result.json'))).status, 'pass');
    assert.equal((await query(late.requestId)).status, 'pending');
    await rm(path.join(lateJob.jobDir, 'result.json'));
    assert.equal((await query(late.requestId)).status, 'pass');
    const workerResultPath = path.join(lateJob.jobDir, 'worker_result.json');
    await writeJson(workerResultPath, { ...await json(workerResultPath), reviewer: 'unknown' });
    assert.equal((await query(late.requestId)).status, 'invalidated');

    const prepared = await runAsync([process.execPath, cli, 'blind', 'prepare', video, '--json'], { cwd: tmp });
    assert.equal(prepared.status, 0, prepared.stderr);
    const { requestId } = JSON.parse(prepared.stdout);
    // Strict mode must reject verification when feed_0_3s exists and feed_verdict is omitted.
    await assert.rejects(
      verifyBlindReview({ requestId, work_dir: tmp, blind_report: report, checks: pendingChecks, strict: true }),
      /feed_verdict is required in strict mode/,
    );
    const strictMissingFeed = await runAsync([process.execPath, cli, 'blind', 'verify', requestId, '--blind-report', JSON.stringify(report), '--checks', JSON.stringify(pendingChecks), '--strict', '--json'], { cwd: tmp });
    assert.equal(strictMissingFeed.status, 2, strictMissingFeed.stderr);
    assert.match(strictMissingFeed.stderr, /feed_verdict is required in strict mode/);
    assert.equal((await query(requestId)).status, 'awaiting_blind_review');
    const stayForStrict = { decision: 'stay', swipe_at_sec: null, reason: 'Clear hook.', readable_text: [] };
    const strict = await runAsync([process.execPath, cli, 'blind', 'verify', requestId, '--blind-report', JSON.stringify(report), '--feed-verdict', JSON.stringify(stayForStrict), '--checks', JSON.stringify(pendingChecks), '--strict', '--json'], { cwd: tmp });
    assert.equal(strict.status, 1, strict.stderr);
    assert.equal((await query(requestId)).status, 'pending');
    await checkStatus(requestId, 'pending', 1);

    // feed_verdict: "swipe" forces overall status to "revise" even when all 4 narrative checks pass
    const swipePrep = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'feed-swipe' });
    assert.ok(swipePrep.artifacts?.feed_0_3s?.path);
    await assert.rejects(
      verifyBlindReview({
        requestId: 'feed-swipe',
        work_dir: tmp,
        blind_report: report,
        feed_verdict: { decision: 'swipe', swipe_at_sec: null, reason: 'Missing timestamp' },
        checks,
      }),
      /swipe_at_sec is required/,
    );
    const swipe = { decision: 'swipe', swipe_at_sec: 0.5, reason: 'Opening is crowded.', readable_text: ['Big Headline'] };
    const feedInput = { requestId: 'feed-swipe', work_dir: tmp, blind_report: report, checks };
    for (const invalid of [
      { swipe_at_sec: 1.01 }, { swipe_at_sec: false }, { swipe_at_sec: '0.5' },
      { decision: 'stay' }, { readable_text: [42] },
    ]) {
      await assert.rejects(verifyBlindReview({ ...feedInput, feed_verdict: { ...swipe, ...invalid } }), /feed_verdict/);
    }
    assert.equal((await query('feed-swipe')).status, 'awaiting_blind_review');
    const swiped = await verifyBlindReview({
      requestId: 'feed-swipe',
      work_dir: tmp,
      blind_report: report,
      feed_verdict: { decision: 'swipe', swipe_at_sec: 0.5, reason: 'Looks like a dense slide at 360px.', readable_text: ['Big Headline'] },
      checks,
    });
    assert.equal(swiped.status, 'revise');
    assert.ok('feed_verdict' in swiped && swiped.feed_verdict?.decision === 'swipe');
    assert.equal((await query('feed-swipe')).status, 'revise');
    await checkStatus('feed-swipe', 'revise', 1);
    const stay = { decision: 'stay', swipe_at_sec: null, reason: 'Clear hook.', readable_text: [] };
    await assert.rejects(verifyBlindReview({
      ...feedInput, blind_report: { ...report, feed_verdict: swipe }, feed_verdict: stay,
    }), /feed_verdict/);
    const swipePath = path.join(swipePrep.jobDir, 'result.json');
    const sealedSwipe = await json(swipePath);
    await writeJson(swipePath, { ...sealedSwipe, feed_verdict: null });
    const fromReport = await query('feed-swipe');
    assert.equal(fromReport.status, 'revise');
    assert.deepEqual(fromReport.feed_verdict, sealedSwipe.blind.feed_verdict);
    await writeJson(swipePath, { ...sealedSwipe, feed_verdict: stay, status: 'pass' });
    assert.equal((await query('feed-swipe')).status, 'invalidated');
    await writeJson(swipePath, { ...sealedSwipe, checks: {} });
    assert.equal((await query('feed-swipe')).status, 'invalidated');
    await writeJson(swipePath, sealedSwipe);
    // Write-once: feed-swipe is already sealed and cannot be overwritten.
    await assert.rejects(
      verifyBlindReview({ ...feedInput, blind_report: { ...report, feed_verdict: swipe } }),
      /already sealed and cannot be overwritten/,
    );
    // Nested feed_verdict inside blind_report works on a fresh job, including under strict: true.
    await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'feed-nested' });
    const nested = await verifyBlindReview({
      ...feedInput,
      requestId: 'feed-nested',
      blind_report: { ...report, feed_verdict: swipe },
      strict: true,
    });
    assert.equal(nested.status, 'revise');
    assert.equal((await query('feed-nested')).status, 'revise');

    // feed_verdict: "stay" preserves pass status
    await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'feed-stay' });
    const stayed = await verifyBlindReview({
      requestId: 'feed-stay',
      work_dir: tmp,
      blind_report: report,
      feed_verdict: { decision: 'stay', swipe_at_sec: null, reason: 'Immediate clear focal hook.', readable_text: ['Main Hook'] },
      checks,
    });
    assert.equal(stayed.status, 'pass');
    assert.equal((await query('feed-stay')).status, 'pass');

    const long = path.join(tmp, 'long.mp4');
    const longGen = await runAsync([...ffmpegArgv(), '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=8:d=5', long]);
    assert.equal(longGen.status, 0, longGen.stderr);
    await prepareBlindReview({ video_path: long, work_dir: tmp, requestId: 'long-feed' });
    const longInput = { ...feedInput, requestId: 'long-feed' };
    await assert.rejects(verifyBlindReview({
      ...longInput, feed_verdict: { ...swipe, swipe_at_sec: 3.01 },
    }), /swipe_at_sec/);
    const cliSwipe = await runAsync([process.execPath, cli, 'blind', 'verify', 'long-feed',
      '--blind-report', JSON.stringify(report), '--checks', JSON.stringify(checks),
      '--feed-verdict', JSON.stringify({ ...swipe, swipe_at_sec: 3 }), '--strict', '--json'], { cwd: tmp });
    assert.equal(cliSwipe.status, 1, cliSwipe.stderr);
    assert.equal(JSON.parse(cliSwipe.stdout).status, 'revise');
    assert.equal((await query('long-feed')).status, 'revise');

    // Every timestamp shown to a reviewer must be valid when submitted back.
    const short = path.join(tmp, 'short.mp4');
    const shortGen = await runAsync([...ffmpegArgv(), '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=30:d=0.1', short]);
    assert.equal(shortGen.status, 0, shortGen.stderr);
    const tiny = await prepareBlindReview({ video_path: short, work_dir: tmp, requestId: 'short-feed' });
    assert.ok(tiny.artifacts);
    for (const strip of [tiny.artifacts.opening_0_3s, tiny.artifacts.feed_0_3s, tiny.artifacts.contact_sheet]) {
      assert.ok(strip.timestamps_sec.every(t => t >= 0 && t <= tiny.duration), JSON.stringify(strip.timestamps_sec));
    }
    const lastSwipe = tiny.artifacts.feed_0_3s.timestamps_sec.at(-1);
    const result = await verifyBlindReview({
      ...feedInput, requestId: 'short-feed', feed_verdict: { ...swipe, swipe_at_sec: lastSwipe },
    });
    assert.equal(result.status, 'revise');

    // An audio tail must not create blank panels or extend the phone review.
    const tail = path.join(tmp, 'audio-tail.mp4');
    const tailGen = await runAsync([...ffmpegArgv(), '-v', 'error',
      '-f', 'lavfi', '-i', 'color=white:s=160x90:r=24:d=0.5',
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=4', tail]);
    assert.equal(tailGen.status, 0, tailGen.stderr);
    const withTail = await prepareBlindReview({ video_path: tail, work_dir: tmp, requestId: 'audio-tail' });
    assert.ok(withTail.artifacts && withTail.duration >= 4);
    const feedPrompt = withTail.blind_instructions.split('\n').find(line => line.includes('video-feed-scroller'));
    assert.ok(feedPrompt?.includes('0.5s') && feedPrompt.includes(withTail.artifacts.feed_0_3s.timestamps_sec.join(', ')), feedPrompt);
    assert.ok(!feedPrompt.includes('contact_sheet.jpg'));
    assert.equal(withTail.blind_instructions.split('feed_0_3s.jpg').length, 2, 'feed strip only goes to its own reviewer');
    const pairWithTail = await prepareCompareBlindReview({ ...compare, requestId: 'paired-tail', video_b: tail });
    const { opening_0_3s, feed_0_3s, contact_sheet } = withTail.artifacts;
    for (const strip of [opening_0_3s, feed_0_3s, contact_sheet,
      pairWithTail.artifacts.X.opening_0_3s, pairWithTail.artifacts.X.contact_sheet]) {
      assert.ok(strip.timestamps_sec.every(t => t >= 0 && t <= 0.5), JSON.stringify(strip.timestamps_sec));
    }
    const tiles = await runAsync([...ffmpegArgv(), '-v', 'error', '-i', feed_0_3s.path,
      '-vf', 'scale=2:3:flags=area,format=gray', '-f', 'rawvideo', 'pipe:1']);
    assert.equal(tiles.status, 0, tiles.stderr);
    assert.equal(tiles.stdoutBuf.length, 6);
    assert.ok(tiles.stdoutBuf.every(luma => luma > 200), 'all six panels should show the white video');
    const tailInput = { ...feedInput, requestId: 'audio-tail' };
    await assert.rejects(verifyBlindReview({
      ...tailInput, feed_verdict: { ...swipe, swipe_at_sec: 0.51 },
    }), /swipe_at_sec/);
    assert.equal((await verifyBlindReview({ ...tailInput, feed_verdict: swipe })).status, 'revise');
    assert.equal((await query('audio-tail')).status, 'revise');

    // Concurrent verifyBlindReview calls on the same job: write-once guarantees exactly one wins.
    await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'race-verify' });
    const verifyRace = await Promise.allSettled([
      verifyBlindReview({ requestId: 'race-verify', work_dir: tmp, blind_report: report, checks }),
      verifyBlindReview({ requestId: 'race-verify', work_dir: tmp, blind_report: report, checks: pendingChecks }),
    ]);
    assert.equal(verifyRace.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(String(verifyRace.find((r) => r.status === 'rejected')?.reason), /already sealed and cannot be overwritten/);

    // External mode anti-override: worker_result.json cannot be overwritten or masked by a later manual result.json.
    const reviseChecks = { ...checks, question: { status: 'revise', evidence: 'Opening unclear.' } };
    const extHarness = path.join(tmp, 'harness-ext-anti.mjs');
    const extReportWithExtras = {
      ...report,
      scorecard: { hook_score: 4.5, drop_off_sec: 0.4, takeaway: 'Blue screen', share_target: '', comment_trigger: '' },
      feed_verdict: { decision: 'swipe', swipe_at_sec: 0.5, reason: 'Static blue frame.', readable_text: [] },
    };
    await writeFile(extHarness, [
      'for await (const _chunk of process.stdin) {}',
      'if (process.argv[2] === "full-revise") {',
      '  console.log(JSON.stringify(' + JSON.stringify({ ...report, checks: reviseChecks }) + '));',
      '} else {',
      '  console.log(JSON.stringify(' + JSON.stringify(extReportWithExtras) + '));',
      '}',
    ].join('\n'));
    await writeJson(path.join(registry, 'full-revise.json'), { id: 'full-revise', command: process.execPath, args: [extHarness, 'full-revise'] });
    await writeJson(path.join(registry, 'blind-rich.json'), { id: 'blind-rich', command: process.execPath, args: [extHarness, 'blind-rich'] });

    const extFull = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'ext-full', mode: 'external', reviewer: 'full-revise' });
    const sealedWorker = JSON.parse(await waitForFile(path.join(extFull.jobDir, 'worker_result.json')));
    assert.equal(sealedWorker.status, 'revise');
    assert.equal((await query('ext-full')).status, 'revise');
    // Manual verify must reject when a valid external worker_result.json already exists.
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-full', work_dir: tmp, blind_report: report, checks }),
      /already sealed by external reviewer/,
    );
    // Worker write-once: sealing worker_result.json a second time must also reject.
    const extFullJob = await json(path.join(extFull.jobDir, 'job.json'));
    await assert.rejects(
      sealBlindReview(extFull.jobDir, extFullJob, { blind_report: report, checks }, true),
      /already sealed and cannot be overwritten/,
    );
    // Dropping a manual result.json AFTER worker_result.json (even with a backdated verifiedAt) must NOT mask worker verdict.
    await delay(30);
    const forgedSealId = 'forged-seal-1';
    const forgedManual = {
      protocol: extFullJob.protocol,
      requestId: 'ext-full',
      status: 'pass',
      sealId: forgedSealId,
      sha256: extFullJob.sha256,
      checks,
      verifiedAt: new Date(Date.now() + 5000).toISOString(),
      blind: { ...report, protocol: extFullJob.protocol, requestId: 'ext-full', sha256: extFullJob.sha256, sealId: forgedSealId, sealedAt: new Date().toISOString() },
    };
    await writeJson(path.join(extFull.jobDir, 'result.json'), forgedManual);
    assert.equal((await query('ext-full')).status, 'revise');
    await writeJson(path.join(extFull.jobDir, 'result.json'), { ...forgedManual, verifiedAt: new Date(Date.now() - 60_000).toISOString() });
    assert.equal((await query('ext-full')).status, 'revise');

    // External blind.json anti-fabrication: manual verify must match sealed external blind.json fields.
    const extRich = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'ext-rich', mode: 'external', reviewer: 'blind-rich' });
    await waitForFile(path.join(extRich.jobDir, 'blind.json'));
    assert.equal((await query('ext-rich')).status, 'blind_sealed_awaiting_verify');
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: { ...extReportWithExtras, impression: 'Fabricated praise!' }, checks }),
      /impression conflicts with sealed external blind\.json/,
    );
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: { ...extReportWithExtras, observations: [{ second: 0.2, observation: 'Fabricated!' }] }, checks }),
      /observations conflict with sealed external blind\.json/,
    );
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: { ...extReportWithExtras, scorecard: { hook_score: 9.5, drop_off_sec: null } }, checks }),
      /scorecard conflicts with sealed external blind\.json/,
    );
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: { ...extReportWithExtras, feed_verdict: undefined }, checks }),
      /feed_verdict conflicts with sealed external blind\.json/,
    );
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: { ...extReportWithExtras, feed_verdict: stay }, checks }),
      /feed_verdict conflicts with sealed external blind\.json/,
    );
    // Matching blind_report seals cleanly and preserves the swipe -> revise status.
    const extRichVerified = await verifyBlindReview({ requestId: 'ext-rich', work_dir: tmp, blind_report: extReportWithExtras, checks, strict: true });
    assert.equal(extRichVerified.status, 'revise');
    assert.equal((await query('ext-rich')).status, 'revise');
    // Tampering result.json's embedded blind report against blind.json must invalidate status.
    const extRichResultPath = path.join(extRich.jobDir, 'result.json');
    const extRichSaved = await json(extRichResultPath);
    await writeJson(extRichResultPath, { ...extRichSaved, blind: { ...extRichSaved.blind, impression: 'Tampered on disk' } });
    assert.equal((await query('ext-rich')).status, 'invalidated');

    // External report-only without feed_verdict or scorecard: host cannot fabricate scorecard or blind_report.feed_verdict,
    // but strict:true succeeds since no feed_0_3s, and outer host feed_verdict preserves valid status on query.
    const extPlain = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'ext-plain', mode: 'external', reviewer: 'report-only' });
    await waitForFile(path.join(extPlain.jobDir, 'blind.json'));
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-plain', work_dir: tmp, blind_report: { ...report, scorecard: { hook_score: 9.0, drop_off_sec: null } }, checks }),
      /scorecard conflicts with sealed external blind\.json/,
    );
    await assert.rejects(
      verifyBlindReview({ requestId: 'ext-plain', work_dir: tmp, blind_report: { ...report, feed_verdict: stay }, checks }),
      /blind_report\.feed_verdict conflicts with sealed external blind\.json/,
    );
    const extPlainVerified = await verifyBlindReview({ requestId: 'ext-plain', work_dir: tmp, blind_report: report, checks, strict: true });
    assert.equal(extPlainVerified.status, 'pass');
    assert.equal((await query('ext-plain')).status, 'pass');

    // External blind.json without feed_verdict + outer host-supplied feed_verdict (stay & swipe) must stay valid on status query.
    const extOuterStay = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'ext-outer-stay', mode: 'external', reviewer: 'report-only' });
    await waitForFile(path.join(extOuterStay.jobDir, 'blind.json'));
    const outerStayRes = await verifyBlindReview({ requestId: 'ext-outer-stay', work_dir: tmp, blind_report: report, feed_verdict: stay, checks });
    assert.equal(outerStayRes.status, 'pass');
    const outerStayStatus = await query('ext-outer-stay');
    assert.equal(outerStayStatus.status, 'pass');
    assert.deepEqual(outerStayStatus.feed_verdict, stay);

    const extOuterSwipe = await prepareBlindReview({ video_path: video, work_dir: tmp, requestId: 'ext-outer-swipe', mode: 'external', reviewer: 'report-only' });
    await waitForFile(path.join(extOuterSwipe.jobDir, 'blind.json'));
    const outerSwipeRes = await verifyBlindReview({ requestId: 'ext-outer-swipe', work_dir: tmp, blind_report: report, feed_verdict: swipe, checks });
    assert.equal(outerSwipeRes.status, 'revise');
    const outerSwipeStatus = await query('ext-outer-swipe');
    assert.equal(outerSwipeStatus.status, 'revise');
    assert.deepEqual(outerSwipeStatus.feed_verdict, swipe);

    // Metadata stripping on proxy_lowres.mp4 and JPEG artifacts + UTF-8 BOM safety + readBlindArtifactImages hardening.
    const metaVideo = path.join(tmp, 'meta-secret.mp4');
    const metaGen = await runAsync([
      ...ffmpegArgv(), '-v', 'error',
      '-f', 'lavfi', '-i', 'color=green:s=320x180:r=24:d=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=1.5',
      '-metadata', 'title=SECRET_V2_FINAL_DRAFT',
      '-metadata', 'comment=INTERNAL_CODENAME_XYZ',
      '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', metaVideo,
    ]);
    assert.equal(metaGen.status, 0, metaGen.stderr);
    const metaPrep = await prepareBlindReview({ video_path: metaVideo, work_dir: tmp, requestId: 'meta-strip', include_proxy: true });
    assert.ok(metaPrep.artifacts?.proxy_video?.path && metaPrep.artifacts?.audio_profile?.path);
    for (const artifactPath of [
      metaPrep.artifacts.opening_0_3s.path,
      metaPrep.artifacts.feed_0_3s.path,
      metaPrep.artifacts.contact_sheet.path,
      metaPrep.artifacts.audio_profile.path,
      metaPrep.artifacts.proxy_video.path,
    ]) {
      const rawBytes = await readFile(artifactPath);
      assert.ok(!rawBytes.includes(Buffer.from('SECRET_V2_FINAL_DRAFT')), `Metadata title leaked into ${path.basename(artifactPath)}`);
      assert.ok(!rawBytes.includes(Buffer.from('INTERNAL_CODENAME_XYZ')), `Metadata comment leaked into ${path.basename(artifactPath)}`);
    }

    // UTF-8 BOM safety in readOptionalJson (job.json) and readJsonSafe (harness registry).
    const metaJobPath = path.join(metaPrep.jobDir, 'job.json');
    const metaJobRaw = await readFile(metaJobPath, 'utf8');
    await writeFile(metaJobPath, '\uFEFF' + metaJobRaw, 'utf8');
    assert.equal((await query('meta-strip')).status, 'awaiting_blind_review');
    await writeFile(path.join(registry, 'bom-harness.json'), '\uFEFF' + JSON.stringify({ id: 'bom-harness', command: process.execPath, args: [] }), 'utf8');
    const harnessesAfterBom = await listExternalHarnesses();
    assert.ok(harnessesAfterBom.some((h) => h.id === 'bom-harness'));

    // readBlindArtifactImages: filtering, compare mode, and realpath containment.
    await assert.rejects(readBlindArtifactImages(metaPrep.artifacts, /** @type {any} */ ({})), /jobDir is required/);
    const defaultImgs = await readBlindArtifactImages(metaPrep.artifacts, { jobDir: metaPrep.jobDir });
    assert.equal(defaultImgs.length, 3);
    const feedOnlyImgs = await readBlindArtifactImages(metaPrep.artifacts, { jobDir: metaPrep.jobDir, artifacts: ['feed_0_3s'] });
    assert.equal(feedOnlyImgs.length, 1);
    assert.equal(feedOnlyImgs[0].data, (await readFile(metaPrep.artifacts.feed_0_3s.path)).toString('base64'));
    const audioOnlyImgs = await readBlindArtifactImages(metaPrep.artifacts, { jobDir: metaPrep.jobDir, artifacts: ['audio_profile'] });
    assert.equal(audioOnlyImgs.length, 1);
    assert.equal(audioOnlyImgs[0].data, (await readFile(metaPrep.artifacts.audio_profile.path)).toString('base64'));
    await assert.rejects(
      readBlindArtifactImages(metaPrep.artifacts, { jobDir: metaPrep.jobDir, artifacts: ['candidate'] }),
      /Invalid artifact name/,
    );
    // Reject non-JPEG inside jobDir.
    await assert.rejects(
      readBlindArtifactImages({ opening_0_3s: { path: metaJobPath } }, { jobDir: metaPrep.jobDir }),
      /JPEG image/,
    );
    // Reject .. traversal escaping jobDir (both existing and missing targets).
    const outsideDir = path.join(sandbox, 'outside-secret');
    await mkdir(outsideDir);
    const outsideJpg = path.join(outsideDir, 'secret.jpg');
    await writeFile(outsideJpg, await readFile(metaPrep.artifacts.opening_0_3s.path));
    await assert.rejects(
      readBlindArtifactImages({ opening_0_3s: { path: path.join(metaPrep.jobDir, '..', '..', '..', '..', 'outside-secret', 'secret.jpg') } }, { jobDir: metaPrep.jobDir }),
      /must remain inside the review directory/,
    );
    await assert.rejects(
      readBlindArtifactImages({ opening_0_3s: { path: path.join(metaPrep.jobDir, '..', 'nonexistent-dir', 'missing.jpg') } }, { jobDir: metaPrep.jobDir }),
      /must remain inside the review directory/,
    );
    // Reject symlink/junction escaping jobDir.
    const escapeLink = path.join(metaPrep.jobDir, 'escape-link');
    await symlink(outsideDir, escapeLink, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      readBlindArtifactImages({ opening_0_3s: { path: path.join(escapeLink, 'secret.jpg') } }, { jobDir: metaPrep.jobDir }),
      /must remain inside the review directory/,
    );
    // Compare-mode image reading and cross-slot containment.
    const cmpImgs = await readBlindArtifactImages(pairWithTail.artifacts, { jobDir: pairWithTail.jobDir });
    assert.equal(cmpImgs.length, 4);
    const cmpFiltered = await readBlindArtifactImages(pairWithTail.artifacts, {
      jobDir: pairWithTail.jobDir,
      artifacts: ['opening_0_3s', 'audio_profile'],
    });
    assert.equal(cmpFiltered.length, 3, 'tail video has audio_profile while silent video does not');
    await assert.rejects(
      readBlindArtifactImages({
        X: { opening_0_3s: { path: pairWithTail.artifacts.Y.opening_0_3s.path } },
        Y: pairWithTail.artifacts.Y,
      }, { jobDir: pairWithTail.jobDir }),
      /must remain inside the review directory/,
    );
  } finally {
    if (oldHarness === undefined) delete process.env.VIDEO_QA_HARNESS_DIR;
    else process.env.VIDEO_QA_HARNESS_DIR = oldHarness;
    await rm(sandbox, { recursive: true, force: true });
  }
}
