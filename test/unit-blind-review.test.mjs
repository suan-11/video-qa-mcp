// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getBlindReviewStatus, prepareBlindReview, prepareCompareBlindReview, verifyBlindReview, verifyCompareBlindReview } from '../src/lib/blind-review.mjs';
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
    const strict = await runAsync([process.execPath, cli, 'blind', 'verify', requestId, '--blind-report', JSON.stringify(report), '--checks', JSON.stringify(pendingChecks), '--strict', '--json'], { cwd: tmp });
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
  } finally {
    if (oldHarness === undefined) delete process.env.VIDEO_QA_HARNESS_DIR;
    else process.env.VIDEO_QA_HARNESS_DIR = oldHarness;
    await rm(sandbox, { recursive: true, force: true });
  }
}
