// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { atomicWriteJson, ffmpegArgv, runAsync, spawnCommand } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

const CHECK_KEYS = ['question', 'causality', 'mapping', 'conclusion'];
const FEED_WINDOW_SEC = 3;
const WORKER_PATH = fileURLToPath(new URL('./blind-worker.mjs', import.meta.url));
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export function assertValidRequestId(requestId) {
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId) || requestId.endsWith('.') || RESERVED_ID_RE.test(requestId)) {
    throw new Error(`Invalid requestId "${requestId}": must match ${REQUEST_ID_RE} and be a portable directory name`);
  }
  return requestId;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

function stripBom(text) {
  return text.replace(/^\uFEFF/, '');
}

async function readJsonSafe(filePath) {
  try { return JSON.parse(stripBom(await readFile(filePath, 'utf8'))); }
  catch { return null; }
}

async function readOptionalJson(filePath) {
  let raw;
  try { raw = await readFile(filePath, 'utf8'); }
  catch (err) { if (err.code === 'ENOENT') return undefined; throw err; }
  return JSON.parse(stripBom(raw));
}

async function writeJsonExclusive(filePath, data, alreadyExistsMessage) {
  await mkdir(path.dirname(filePath), { recursive: true });
  try {
    await writeFile(filePath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if (err?.code === 'EEXIST') throw new Error(alreadyExistsMessage);
    throw err;
  }
}

export function reviewRootDir(workDir = process.cwd()) {
  return path.join(path.resolve(workDir), '.video-qa', 'reviews');
}

async function reserveJobDir(workDir, requestId) {
  const root = reviewRootDir(workDir);
  await mkdir(root, { recursive: true });
  const dir = path.join(root, requestId);
  try {
    await mkdir(dir);
  } catch (err) {
    if (err.code === 'EEXIST') throw new Error('Review requestId already exists: ' + requestId);
    throw err;
  }
  return dir;
}

export function harnessRegistryDir() {
  return process.env.VIDEO_QA_HARNESS_DIR || path.join(homedir(), '.video-qa', 'harnesses');
}

/**
 * Load external reviewer harnesses if registered in ~/.video-qa/harnesses.
 */
export async function listExternalHarnesses() {
  const dir = harnessRegistryDir();
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  const list = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    const data = await readJsonSafe(path.join(dir, ent.name));
    if (data && typeof data.id === 'string' && typeof data.command === 'string') {
      list.push(data);
    }
  }
  return list.sort((a, b) => a.id.localeCompare(b.id));
}

async function generateFrameStripAsync(videoPath, outPath, { duration, cols, rows, windowSec, tileWidth = 320 }) {
  const count = cols * rows;
  // The caller has checked that duration is positive. Extending tiny clips
  // would pad the strip and give reviewers timestamps past the candidate EOF.
  const span = windowSec ? Math.min(duration, windowSec) : duration;
  const fpsExpr = (count / span).toFixed(4);
  const vf = `fps=${fpsExpr},scale=${tileWidth}:-1,tile=${cols}x${rows}`;
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error',
    ...(windowSec ? ['-t', span.toFixed(3)] : []),
    '-i', videoPath, '-map_metadata', '-1', '-frames:v', '1', '-vf', vf, outPath,
  ];
  const r = await runAsync(args, { maxBuffer: 1 << 26 });
  if (r.status !== 0 || !existsSync(outPath)) {
    throw new Error(`Failed to generate ${path.basename(outPath)}: ${(r.stderr || '').trim()}`);
  }
  const digits = span / count < 0.01 ? 4 : 2;
  const timestamps = Array.from({ length: count }, (_, i) =>
    Math.min(span, Number((((i + 0.5) / count) * span).toFixed(digits))));
  return timestamps;
}

async function generateAudioProfileAsync(videoPath, outPath) {
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error', '-i', videoPath,
    '-filter_complex', '[0:a:0]aformat=channel_layouts=mono,showwavespic=s=960x180:colors=#38bdf8:split_channels=0[w]',
    '-map', '[w]', '-map_metadata', '-1', '-frames:v', '1', outPath,
  ];
  const r = await runAsync(args, { maxBuffer: 1 << 25 });
  return r.status === 0 && existsSync(outPath);
}

async function generateProxyVideoAsync(videoPath, outPath, hasAudio) {
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error', '-i', videoPath,
    '-map_metadata', '-1', '-map_chapters', '-1',
    '-vf', 'fps=15,scale=480:-2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
    ...(hasAudio ? ['-c:a', 'aac', '-b:a', '64k'] : ['-an']),
    outPath,
  ];
  const r = await runAsync(args, { maxBuffer: 1 << 26 });
  return r.status === 0 && existsSync(outPath);
}

function validateScorecard(sc) {
  if (!sc || typeof sc !== 'object') return null;
  const hookScore = Number(sc.hook_score);
  if (!Number.isFinite(hookScore) || hookScore < 0 || hookScore > 10) {
    throw new Error('scorecard.hook_score must be a number in [0, 10]');
  }
  const dropOffSec = sc.drop_off_sec === null || sc.drop_off_sec === undefined ? null : Number(sc.drop_off_sec);
  if (dropOffSec !== null && (!Number.isFinite(dropOffSec) || dropOffSec < 0)) {
    throw new Error('scorecard.drop_off_sec must be null or a non-negative number');
  }
  return {
    hook_score: Number(hookScore.toFixed(1)),
    drop_off_sec: dropOffSec === null ? null : Number(dropOffSec.toFixed(2)),
    takeaway: typeof sc.takeaway === 'string' ? sc.takeaway.trim() : '',
    share_target: typeof sc.share_target === 'string' ? sc.share_target.trim() : '',
    comment_trigger: typeof sc.comment_trigger === 'string' ? sc.comment_trigger.trim() : '',
  };
}

function feedEnd(job) {
  // Older jobs only recorded the duration of the whole file.
  return Math.min(FEED_WINDOW_SEC, job.videoDuration ?? job.duration);
}

function validateFeedVerdict(fv, job) {
  if (!fv || typeof fv !== 'object' || !['stay', 'swipe'].includes(fv.decision)) {
    throw new Error('feed_verdict.decision must be "stay" or "swipe"');
  }
  const swipeAt = fv.swipe_at_sec ?? null;
  const end = feedEnd(job);
  if (fv.decision === 'stay' && swipeAt !== null) {
    throw new Error('feed_verdict.swipe_at_sec must be null when decision is "stay"');
  }
  if (swipeAt !== null && (!Number.isFinite(swipeAt) || swipeAt < 0 || swipeAt > end)) {
    throw new Error(`feed_verdict.swipe_at_sec must be a number in [0, ${end}]`);
  }
  if (fv.decision === 'swipe' && swipeAt === null) {
    throw new Error('feed_verdict.swipe_at_sec is required when decision is "swipe"');
  }
  if (typeof fv.reason !== 'string' || !fv.reason.trim()) {
    throw new Error('feed_verdict.reason must be a non-empty string');
  }
  if (fv.readable_text !== undefined &&
      (!Array.isArray(fv.readable_text) || fv.readable_text.some(s => typeof s !== 'string'))) {
    throw new Error('feed_verdict.readable_text must be an array of strings');
  }
  const readableText = Array.isArray(fv.readable_text)
    ? fv.readable_text.map((s) => s.trim()).filter(Boolean)
    : [];
  return {
    decision: fv.decision,
    swipe_at_sec: swipeAt,
    reason: fv.reason.trim(),
    readable_text: readableText,
  };
}

// Either the host or the reviewer can supply the decision. A conflicting
// envelope must never override the decision inside the blind report.
function resolveFeedVerdict(outer, blind, job) {
  const host = outer.feed_verdict == null ? null : validateFeedVerdict(outer.feed_verdict, job);
  const reviewer = blind.feed_verdict == null ? null : validateFeedVerdict(blind.feed_verdict, job);
  if (host && reviewer && !isDeepStrictEqual(host, reviewer)) {
    throw new Error('Conflicting feed_verdict values in the result and blind report');
  }
  return host ?? reviewer;
}

/**
 * Stage 1: Prepare an anonymous blind review package (or dispatch external CLI worker).
 */
export async function prepareBlindReview(opts) {
  const videoPath = path.resolve(opts.video_path);
  if (!existsSync(videoPath)) throw new Error(`Video not found: ${videoPath}`);

  const info = await probeMediaInfoAsync(videoPath);
  if (!info.hasVideo || !(info.duration > 0)) {
    throw new Error('Input file has no valid video stream or duration');
  }

  const requestId = assertValidRequestId(opts.requestId ?? randomUUID());
  const workDir = path.resolve(opts.work_dir || process.cwd());
  const harnesses = await listExternalHarnesses();
  const mode = !opts.mode || opts.mode === 'auto' ? (harnesses.length && opts.reviewer ? 'external' : 'pack') : opts.mode;
  if (!['external', 'pack'].includes(mode)) throw new Error('Invalid review mode: ' + mode);
  const peer = harnesses.find((h) => (!info.hasAudio || h.audio) && (!opts.reviewer || h.id === opts.reviewer));
  if (mode === 'external' && !peer) {
    throw new Error('No eligible external reviewer harness registered in ' + harnessRegistryDir());
  }
  const jobDir = await reserveJobDir(workDir, requestId);

  const ext = path.extname(videoPath) || '.mp4';
  const candidatePath = path.join(jobDir, `candidate${ext}`);
  await copyFile(videoPath, candidatePath, constants.COPYFILE_EXCL);
  const sha256 = await sha256File(candidatePath);

  const personas = Array.isArray(opts.personas) && opts.personas.length
    ? opts.personas.map((p) => String(p).trim()).filter(Boolean)
    : null;

  /** @type {Record<string, any>} */
  const job = {
    protocol: 'video-qa.blind/2',
    resultFormat: 'sealed',
    requestId,
    mode,
    audience: opts.audience || 'First-time viewer unfamiliar with the topic',
    ...(personas ? { personas } : {}),
    sourceVideo: videoPath,
    candidatePath,
    sha256,
    duration: info.duration,
    // Keep the full timeline for audio observations, but sample and judge
    // the phone strip only while video frames exist.
    videoDuration: info.videoDuration,
    hasAudio: info.hasAudio,
    createdAt: new Date().toISOString(),
  };

  if (mode === 'external') {
    job.peer = peer;
    await atomicWriteJson(path.join(jobDir, 'job.json'), job);

    const child = spawnCommand(process.execPath, [WORKER_PATH, jobDir], {
      cwd: jobDir,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
    await atomicWriteJson(path.join(jobDir, 'worker.json'), {
      pid: child.pid,
      startedAt: new Date().toISOString(),
    });
    return {
      requestId,
      mode: 'external',
      status: 'running',
      jobDir,
      sha256,
      reviewer: job.peer.id,
    };
  }

  // Zero-config "pack" mode for host subagent blind review
  const openingPath = path.join(jobDir, 'opening_0_3s.jpg');
  const feedPath = path.join(jobDir, 'feed_0_3s.jpg');
  const contactPath = path.join(jobDir, 'contact_sheet.jpg');
  const audioProfilePath = path.join(jobDir, 'audio_profile.jpg');
  const proxyVideoPath = path.join(jobDir, 'proxy_lowres.mp4');
  const [openingTimestamps, feedTimestamps, contactTimestamps, hasAudioProfile, hasProxyVideo] = await Promise.all([
    generateFrameStripAsync(candidatePath, openingPath, {
      duration: info.videoDuration,
      cols: 6,
      rows: 1,
      windowSec: FEED_WINDOW_SEC,
    }),
    generateFrameStripAsync(candidatePath, feedPath, {
      duration: info.videoDuration,
      cols: 2,
      rows: 3,
      windowSec: FEED_WINDOW_SEC,
      tileWidth: 360,
    }),
    generateFrameStripAsync(candidatePath, contactPath, {
      duration: info.videoDuration,
      cols: 4,
      rows: 3,
      windowSec: null,
    }),
    info.hasAudio ? generateAudioProfileAsync(candidatePath, audioProfilePath) : Promise.resolve(false),
    opts.include_proxy ? generateProxyVideoAsync(candidatePath, proxyVideoPath, info.hasAudio) : Promise.resolve(false),
  ]);

  job.artifacts = {
    opening_0_3s: { path: openingPath, timestamps_sec: openingTimestamps },
    feed_0_3s: { path: feedPath, timestamps_sec: feedTimestamps, width_px: 360 },
    contact_sheet: { path: contactPath, timestamps_sec: contactTimestamps },
    ...(hasAudioProfile ? { audio_profile: { path: audioProfilePath, kind: 'waveform_960x180' } } : {}),
    ...(hasProxyVideo ? { proxy_video: { path: proxyVideoPath, kind: '480p_15fps_proxy' } } : {}),
  };
  await atomicWriteJson(path.join(jobDir, 'job.json'), job);

  const personaBlock = personas
    ? `Multi-persona panel: spawn ${personas.length} isolated reviewers independently—one per persona: ${personas.join(' | ')}. Return panel_reports: [{ persona, impression, hook_clarity, observations, scorecard }].`
    : `Target audience: ${job.audience}.`;

  const blindInstructions = [
    `You are an independent BLIND reviewer for an anonymous video (${job.duration}s, audio=${job.hasAudio ? 'yes' : 'no'}).`,
    personaBlock,
    `Spawn an isolated video-feed-scroller with ONLY the 360px strip ${feedPath} (row-major timestamps: ${feedTimestamps.join(', ')}s). Return feed_verdict: { decision: "stay"|"swipe", swipe_at_sec: number|null, reason: string, readable_text: string[] }. Use null for stay or a time from 0 to ${feedEnd(job)}s for swipe. A swipe forces "revise".`,
    `Full blind reviewer inspects ONLY the anonymous artifacts below without reading project scripts, briefs, or source code:`,
    `Opening strip: ${openingPath} (timestamps: ${openingTimestamps.join(', ')}s)`,
    `Full contact sheet (4x3): ${contactPath} (timestamps: ${contactTimestamps.join(', ')}s)`,
    ...(hasAudioProfile ? [`Audio waveform/dynamics profile: ${audioProfilePath}`] : []),
    ...(hasProxyVideo ? [`Low-res proxy video: ${proxyVideoPath}`] : []),
    `Return blind_report JSON: { impression: string, hook_clarity: string, observations: [{ second: number, observation: string }], scorecard?: { hook_score: 0..10, drop_off_sec: number|null, takeaway: string, share_target: string, comment_trigger: string } }`,
    `Then call review_blind(action="verify", requestId="${requestId}", work_dir="${workDir}", blind_report=..., feed_verdict=..., checks=...) with script/brief/facts.`,
  ].join('\n');

  return {
    requestId,
    mode: 'pack',
    status: 'awaiting_blind_review',
    jobDir,
    sha256,
    duration: job.duration,
    hasAudio: job.hasAudio,
    artifacts: job.artifacts,
    blind_instructions: blindInstructions,
  };
}

/**
 * Stage 2: Verify SHA-256 and seal the report and narrative checks together.
 */
export async function verifyBlindReview(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const job = await readOptionalJson(path.join(jobDir, 'job.json'));
  if (job === undefined) throw new Error(`Blind review job not found: ${requestId}`);

  return sealBlindReview(jobDir, job, opts);
}

async function resolveCandidatePath(jobDir, candidatePath, label = 'Candidate', missingMessage = `${label} missing`) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    throw new Error(`${label} path is required`);
  }
  const candidate = path.resolve(candidatePath);
  const outside = `${label} path must remain inside the review directory`;
  const reviewDir = await realpath(jobDir);
  // The API and CLI may reach the review directory through different aliases.
  if (await realpath(path.dirname(candidate)).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') throw new Error(outside);
    throw err;
  }) !== reviewDir) throw new Error(outside);
  if (!/^candidate(?:\..+)?$/i.test(path.basename(candidate))) {
    throw new Error(`${label} path must point to the sealed candidate file`);
  }
  const resolved = await realpath(candidate).catch((err) => {
    if (err.code === 'ENOENT') throw new Error(missingMessage);
    throw err;
  });
  if (path.dirname(resolved) !== reviewDir) throw new Error(outside);
  return resolved;
}

async function validateCandidate(jobDir, job, requestId) {
  if (job?.requestId !== requestId) throw new Error('Blind review requestId mismatch');
  if (job.protocol !== 'video-qa.blind/2' || !['pack', 'external'].includes(job.mode)) throw new Error('Invalid blind review job');
  if (job.resultFormat !== undefined && job.resultFormat !== 'sealed') throw new Error('Invalid blind review result format');
  if (job.mode === 'external' && (typeof job.peer?.id !== 'string' || !job.peer.id.trim())) throw new Error('Invalid external reviewer');
  if (!(Number.isFinite(job.duration) && job.duration > 0)) throw new Error('Invalid review duration');
  if (job.videoDuration !== undefined &&
      !(Number.isFinite(job.videoDuration) && job.videoDuration > 0 && job.videoDuration <= job.duration)) {
    throw new Error('Invalid video duration');
  }
  // Verify candidate integrity
  const candidatePath = await resolveCandidatePath(jobDir, job.candidatePath, 'Candidate', 'Candidate video missing from review directory');
  if (typeof job.sourceVideo === 'string' && await realpath(job.sourceVideo).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }) === candidatePath) throw new Error('Candidate path cannot point to the source video');
  const currentHash = await sha256File(candidatePath);
  if (currentHash !== job.sha256) {
    throw new Error(`Candidate SHA-256 mismatch (expected ${job.sha256}, got ${currentHash})`);
  }

}

function validateBlindReport(blind, job) {
  if (!blind || typeof blind !== 'object') {
    throw new Error('blind_report object is required for verify');
  }
  if (typeof blind.impression !== 'string' || !blind.impression.trim()) {
    throw new Error('blind_report.impression must be a non-empty string');
  }
  if (!Array.isArray(blind.observations) || blind.observations.length === 0) {
    throw new Error('blind_report.observations must contain at least one timestamped observation');
  }
  for (const obs of blind.observations) {
    if (!Number.isFinite(obs?.second) || obs.second < 0 || obs.second > job.duration) {
      throw new Error(`Observation second ${obs?.second} out of range [0, ${job.duration}]`);
    }
    if (typeof obs?.observation !== 'string' || !obs.observation.trim()) {
      throw new Error('Each observation must include a non-empty observation string');
    }
  }

  const normalizedScorecard = blind.scorecard ? validateScorecard(blind.scorecard) : null;
  return normalizedScorecard;
}

function validateChecks(checks) {
  if (!checks || typeof checks !== 'object') {
    throw new Error('checks object (question, causality, mapping, conclusion) is required');
  }
  const normalizedChecks = {};
  for (const key of CHECK_KEYS) {
    const c = checks[key];
    if (!c || !['pass', 'revise', 'pending'].includes(c.status)) {
      throw new Error(`checks.${key}.status must be pass | revise | pending`);
    }
    if (typeof c.evidence !== 'string' || !c.evidence.trim()) {
      throw new Error(`checks.${key}.evidence must be a non-empty string`);
    }
    normalizedChecks[key] = {
      status: c.status,
      evidence: c.evidence.trim(),
      ...(Number.isFinite(c.second) ? { second: c.second } : {}),
    };
  }

  const statuses = CHECK_KEYS.map((k) => normalizedChecks[k].status);
  const overall = statuses.includes('revise') ? 'revise' : (statuses.includes('pending') ? 'pending' : 'pass');

  return { normalizedChecks, overall };
}

function hasSeal(record) {
  return typeof record?.sealId === 'string' && record.sealId.trim().length > 0;
}

function matchesJobRecord(record, job, requestId) {
  return record?.protocol === job.protocol && record?.requestId === requestId && record?.sha256 === job.sha256;
}

function isValidSealedWorkerResult(workerReport, job, requestId) {
  if (job.mode !== 'external' || !workerReport || typeof workerReport !== 'object') return false;
  if (!matchesJobRecord(workerReport, job, requestId)) return false;
  if (workerReport.reviewer !== job.peer?.id) return false;
  const blind = workerReport.blind;
  if (!matchesJobRecord(blind, job, requestId) || !hasSeal(workerReport) || workerReport.sealId !== blind.sealId) {
    return false;
  }
  try {
    validateBlindReport(blind, job);
    const checkedFeed = resolveFeedVerdict(workerReport, blind, job);
    const { overall } = validateChecks(workerReport.checks);
    const expectedStatus = checkedFeed?.decision === 'swipe' ? 'revise' : overall;
    return expectedStatus === workerReport.status;
  } catch {
    return false;
  }
}

function normalizeObservations(observations) {
  return observations.map((obs) => ({
    second: obs.second,
    observation: obs.observation.trim(),
  }));
}

function assertMatchesSealedBlind(blind, normalizedScorecard, normalizedFeedVerdict, existingBlind, job) {
  validateBlindReport(existingBlind, job);
  if (blind.impression.trim() !== existingBlind.impression.trim()) {
    throw new Error('Supplied blind_report.impression conflicts with sealed external blind.json');
  }
  if (!isDeepStrictEqual(normalizeObservations(blind.observations), normalizeObservations(existingBlind.observations))) {
    throw new Error('Supplied blind_report.observations conflict with sealed external blind.json');
  }
  const sealedScorecard = existingBlind.scorecard ? validateScorecard(existingBlind.scorecard) : null;
  if (!isDeepStrictEqual(normalizedScorecard, sealedScorecard)) {
    throw new Error('Supplied blind_report.scorecard conflicts with sealed external blind.json');
  }
  const sealedFeed = existingBlind.feed_verdict == null ? null : validateFeedVerdict(existingBlind.feed_verdict, job);
  if (sealedFeed !== null) {
    if (!isDeepStrictEqual(normalizedFeedVerdict, sealedFeed)) {
      throw new Error('Supplied feed_verdict conflicts with sealed external blind.json');
    }
  } else if (blind.feed_verdict != null) {
    throw new Error('Supplied blind_report.feed_verdict conflicts with sealed external blind.json');
  }
}

// The worker may seal a report without narrative checks for later manual verification.
export async function sealBlindReview(jobDir, job, opts, external = false) {
  const requestId = path.basename(jobDir);
  await validateCandidate(jobDir, job, requestId);
  const blind = opts.blind_report;
  const normalizedScorecard = validateBlindReport(blind, job);
  const normalizedFeedVerdict = resolveFeedVerdict(opts, blind, job);
  if (opts.strict === true && job.artifacts?.feed_0_3s && !normalizedFeedVerdict) {
    throw new Error('feed_verdict is required in strict mode when feed_0_3s artifact exists');
  }
  const verification = external && opts.checks === undefined ? null : validateChecks(opts.checks);
  let panelSummary = null;
  if (Array.isArray(opts.panel_reports) && opts.panel_reports.length > 0) {
    const scores = [];
    const dropOffs = [];
    for (const pr of opts.panel_reports) {
      if (typeof pr?.persona !== 'string' || !pr.persona.trim()) {
        throw new Error('Each panel_reports entry must have a non-empty persona');
      }
      if (pr.scorecard) {
        const sc = validateScorecard(pr.scorecard);
        if (sc) {
          scores.push(sc.hook_score);
          if (sc.drop_off_sec !== null) dropOffs.push(sc.drop_off_sec);
        }
      }
    }
    dropOffs.sort((a, b) => a - b);
    panelSummary = {
      personaCount: opts.panel_reports.length,
      avgHookScore: scores.length ? Number((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : null,
      medianDropOffSec: dropOffs.length ? dropOffs[Math.floor(dropOffs.length / 2)] : null,
    };
  }

  let existingBlind;
  if (!external) {
    const existingWorker = await readOptionalJson(path.join(jobDir, 'worker_result.json')).catch(() => undefined);
    if (existingWorker !== undefined && isValidSealedWorkerResult(existingWorker, job, requestId)) {
      throw new Error(`Blind review ${requestId} is already sealed by external reviewer and cannot be overwritten`);
    }
    existingBlind = await readOptionalJson(path.join(jobDir, 'blind.json'));
    if (existingBlind !== undefined) {
      const oldJob = job.resultFormat === undefined;
      const legacyExternalBlind = oldJob && job.mode === 'external' &&
        ['requestId', 'protocol', 'sha256', 'sealId'].every((key) => existingBlind[key] === undefined);
      if (!legacyExternalBlind && !(matchesJobRecord(existingBlind, job, requestId) && (oldJob || hasSeal(existingBlind)))) {
        throw new Error('Sealed blind report does not match its job');
      }
      assertMatchesSealedBlind(blind, normalizedScorecard, normalizedFeedVerdict, existingBlind, job);
    }
  }

  const sealId = randomUUID();
  const includeFeedInBlind = Boolean(normalizedFeedVerdict) && (!existingBlind || existingBlind.feed_verdict != null);
  const sealedBlind = {
    ...blind,
    protocol: job.protocol,
    requestId,
    sha256: job.sha256,
    sealId,
    sealedAt: new Date().toISOString(),
    ...(normalizedScorecard ? { scorecard: normalizedScorecard } : {}),
    ...(includeFeedInBlind ? { feed_verdict: normalizedFeedVerdict } : {}),
    ...(Array.isArray(opts.panel_reports) ? { panel_reports: opts.panel_reports } : {}),
  };
  if (!verification) {
    await writeJsonExclusive(
      path.join(jobDir, 'blind.json'),
      sealedBlind,
      `Blind review ${requestId} blind report is already sealed and cannot be overwritten`,
    );
    return { requestId, status: 'blind_sealed_awaiting_verify' };
  }
  const { overall, normalizedChecks } = verification;
  const finalStatus = normalizedFeedVerdict?.decision === 'swipe' ? 'revise' : overall;
  const result = {
    protocol: job.protocol,
    requestId,
    status: finalStatus,
    sealId,
    ...(external ? { reviewer: job.peer.id, blind: sealedBlind } : {}),
    sha256: job.sha256,
    script_or_brief_path: opts.script_or_brief_path ?? null,
    facts_path: opts.facts_path ?? null,
    ...(normalizedScorecard ? { scorecard: normalizedScorecard } : {}),
    ...(normalizedFeedVerdict ? { feed_verdict: normalizedFeedVerdict } : {}),
    ...(panelSummary ? { panelSummary } : {}),
    checks: normalizedChecks,
    verifiedAt: new Date().toISOString(),
  };
  // A completed report and its checks must appear together. Worker output has
  // its own destination so a late worker cannot replace a manual decision.
  // Write-once sealing prevents overwriting a previously sealed verdict.
  await writeJsonExclusive(
    path.join(jobDir, external ? 'worker_result.json' : 'result.json'),
    { ...result, blind: sealedBlind },
    `Blind review ${requestId} is already sealed and cannot be overwritten`,
  );
  return result;
}

/**
 * Prepare an anonymized A/B pairwise blind comparison pack.
 * Maps video_a and video_b onto randomized labels X and Y with SHA-256 sealing.
 */
export async function prepareCompareBlindReview(opts) {
  const videoA = path.resolve(opts.video_a);
  const videoB = path.resolve(opts.video_b);
  if (!existsSync(videoA)) throw new Error(`Video A not found: ${videoA}`);
  if (!existsSync(videoB)) throw new Error(`Video B not found: ${videoB}`);

  const [infoA, infoB] = await Promise.all([probeMediaInfoAsync(videoA), probeMediaInfoAsync(videoB)]);
  if (!infoA.hasVideo || !infoB.hasVideo || !(infoA.duration > 0) || !(infoB.duration > 0)) {
    throw new Error('Both video_a and video_b must have valid video streams and positive durations');
  }

  const requestId = assertValidRequestId(opts.requestId ?? `cmp-${randomUUID()}`);
  const workDir = path.resolve(opts.work_dir || process.cwd());
  const jobDir = await reserveJobDir(workDir, requestId);

  const swapped = typeof opts.seed === 'number' ? (Math.abs(Math.floor(opts.seed)) % 2 === 1) : (Math.random() < 0.5);
  const mapping = swapped
    ? { X: { label: 'B', source: videoB, info: infoB }, Y: { label: 'A', source: videoA, info: infoA } }
    : { X: { label: 'A', source: videoA, info: infoA }, Y: { label: 'B', source: videoB, info: infoB } };

  /** @type {Record<'X'|'Y', any>} */
  const artifacts = { X: null, Y: null };
  /** @type {Record<'X'|'Y', { label: string, source: string, candidatePath: string, sha256: string, duration: number }>} */
  const sealed = /** @type {any} */ ({});

  for (const slot of /** @type {const} */ (['X', 'Y'])) {
    const entry = mapping[slot];
    const slotDir = path.join(jobDir, slot);
    await mkdir(slotDir, { recursive: true });
    const ext = path.extname(entry.source) || '.mp4';
    const cand = path.join(slotDir, `candidate${ext}`);
    await copyFile(entry.source, cand, constants.COPYFILE_EXCL);
    const sha256 = await sha256File(cand);

    const openPath = path.join(slotDir, 'opening_0_3s.jpg');
    const sheetPath = path.join(slotDir, 'contact_sheet.jpg');
    const wavePath = path.join(slotDir, 'audio_profile.jpg');
    const proxyPath = path.join(slotDir, 'proxy_lowres.mp4');
    const [openTs, sheetTs, hasWave, hasProxy] = await Promise.all([
      generateFrameStripAsync(cand, openPath, { duration: entry.info.videoDuration, cols: 6, rows: 1, windowSec: FEED_WINDOW_SEC }),
      generateFrameStripAsync(cand, sheetPath, { duration: entry.info.videoDuration, cols: 4, rows: 3, windowSec: null }),
      entry.info.hasAudio ? generateAudioProfileAsync(cand, wavePath) : Promise.resolve(false),
      opts.include_proxy ? generateProxyVideoAsync(cand, proxyPath, entry.info.hasAudio) : Promise.resolve(false),
    ]);
    artifacts[slot] = {
      duration: Number(entry.info.duration.toFixed(3)),
      opening_0_3s: { path: openPath, timestamps_sec: openTs },
      contact_sheet: { path: sheetPath, timestamps_sec: sheetTs },
      ...(hasWave ? { audio_profile: { path: wavePath } } : {}),
      ...(hasProxy ? { proxy_video: { path: proxyPath } } : {}),
    };
    sealed[slot] = { label: entry.label, source: entry.source, candidatePath: cand, sha256, duration: Number(entry.info.duration.toFixed(3)) };
  }

  await atomicWriteJson(path.join(jobDir, 'compare_job.json'), {
    protocol: 'video-qa.blind-compare/1',
    requestId,
    audience: opts.audience || 'First-time viewer unfamiliar with the topic',
    sealed,
    artifacts,
    createdAt: new Date().toISOString(),
  });

  const blindInstructions = [
    `You are an independent BLIND A/B reviewer comparing two anonymous edits (Candidate X vs Candidate Y).`,
    `Target audience: ${opts.audience || 'First-time viewer unfamiliar with the topic'}.`,
    `Candidate X: opening=${artifacts.X.opening_0_3s.path}, sheet=${artifacts.X.contact_sheet.path}${artifacts.X.audio_profile ? `, audio=${artifacts.X.audio_profile.path}` : ''}`,
    `Candidate Y: opening=${artifacts.Y.opening_0_3s.path}, sheet=${artifacts.Y.contact_sheet.path}${artifacts.Y.audio_profile ? `, audio=${artifacts.Y.audio_profile.path}` : ''}`,
    `Pick the stronger cut without knowing which is newer. Return comparison_report JSON: { winner: "X"|"Y"|"tie", rationale: string, dimensions?: { hook: "X"|"Y"|"tie", pacing: "X"|"Y"|"tie", payoff: "X"|"Y"|"tie", audio_visual: "X"|"Y"|"tie" } }`,
    `Then call review_blind(action="compare_verify", requestId="${requestId}", work_dir="${workDir}", comparison_report=...).`,
  ].join('\n');

  return {
    requestId,
    mode: 'compare_pack',
    status: 'awaiting_blind_comparison',
    jobDir,
    artifacts,
    blind_instructions: blindInstructions,
  };
}

async function validateComparison(job, requestId, jobDir) {
  if (job?.requestId !== requestId) throw new Error('Blind comparison requestId mismatch');
  if (job.protocol !== 'video-qa.blind-compare/1' || !job.sealed?.X || !job.sealed?.Y) {
    throw new Error('Invalid blind comparison job');
  }
  const { X, Y } = job.sealed;
  if (!['A', 'B'].includes(X.label) || !['A', 'B'].includes(Y.label) || X.label === Y.label) {
    throw new Error('Invalid comparison labels');
  }
  if (typeof X.source !== 'string' || !X.source || typeof Y.source !== 'string' || !Y.source) {
    throw new Error('Invalid comparison sources');
  }
  const candidatePaths = new Set();
  for (const slot of ['X', 'Y']) {
    const entry = job.sealed[slot];
    if (!(Number.isFinite(entry.duration) && entry.duration > 0)) throw new Error(`Invalid candidate ${slot} duration`);
    const candidatePath = await resolveCandidatePath(path.join(jobDir, slot), entry.candidatePath, `Candidate ${slot}`);
    if (candidatePaths.has(candidatePath)) throw new Error('Comparison candidates must use distinct files');
    candidatePaths.add(candidatePath);
    if (typeof entry.source !== 'string' || !existsSync(entry.source)) throw new Error(`Source ${slot} missing`);
    const sourceHash = await sha256File(entry.source);
    if (sourceHash !== entry.sha256) throw new Error(`Source ${slot} SHA-256 mismatch`);
    const hash = await sha256File(candidatePath);
    if (hash !== entry.sha256) throw new Error(`Candidate ${slot} SHA-256 mismatch`);
  }
}

/**
 * Unblind and seal an A/B pairwise blind comparison after verifying candidate SHA-256 hashes.
 */
export async function verifyCompareBlindReview(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const job = await readOptionalJson(path.join(jobDir, 'compare_job.json'));
  if (job === undefined) throw new Error(`Blind comparison job not found: ${requestId}`);

  await validateComparison(job, requestId, jobDir);
  const rep = opts.comparison_report;
  if (!rep || typeof rep !== 'object' || !['X', 'Y', 'tie'].includes(rep.winner)) {
    throw new Error('comparison_report.winner must be "X", "Y", or "tie"');
  }
  if (typeof rep.rationale !== 'string' || !rep.rationale.trim()) {
    throw new Error('comparison_report.rationale must be a non-empty string');
  }

  const unblindSlot = (s) => (s === 'X' || s === 'Y' ? job.sealed[s].label : 'tie');
  const unblindDims = {};
  if (rep.dimensions && typeof rep.dimensions === 'object') {
    for (const [k, v] of Object.entries(rep.dimensions)) {
      if (['X', 'Y', 'tie'].includes(String(v))) unblindDims[k] = unblindSlot(String(v));
    }
  }

  const winnerLabel = unblindSlot(rep.winner);
  const result = {
    protocol: job.protocol,
    requestId,
    status: 'completed',
    blindWinner: rep.winner,
    winner: winnerLabel,
    winnerPath: rep.winner === 'tie' ? null : job.sealed[rep.winner].source,
    rationale: rep.rationale.trim(),
    dimensions: unblindDims,
    mapping: {
      X: { label: job.sealed.X.label, source: job.sealed.X.source, sha256: job.sealed.X.sha256 },
      Y: { label: job.sealed.Y.label, source: job.sealed.Y.source, sha256: job.sealed.Y.sha256 },
    },
    verifiedAt: new Date().toISOString(),
  };
  await writeJsonExclusive(
    path.join(jobDir, 'compare_result.json'),
    result,
    `Blind comparison ${requestId} is already sealed and cannot be overwritten`,
  );
  return result;
}

/**
 * Query blind review status.
 */
export async function getBlindReviewStatus(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const invalidated = (reason) => ({ requestId, status: 'invalidated', reason });
  let job;
  try { job = await readOptionalJson(path.join(jobDir, 'job.json')); }
  catch (err) { return invalidated(err.message); }
  if (job === undefined) {
    let compareJob;
    try { compareJob = await readOptionalJson(path.join(jobDir, 'compare_job.json')); }
    catch (err) { return invalidated(err.message); }
    if (compareJob === undefined) return { requestId, status: 'not_found' };
    try { await validateComparison(compareJob, requestId, jobDir); }
    catch (err) { return invalidated(err.message); }
    let result;
    try { result = await readOptionalJson(path.join(jobDir, 'compare_result.json')); }
    catch (err) { return invalidated(err.message); }
    if (result === undefined) return { requestId, mode: 'compare_pack', status: 'awaiting_blind_comparison', artifacts: compareJob.artifacts };
    const winner = result?.blindWinner;
    if (!result || result.requestId !== requestId || result.protocol !== compareJob.protocol ||
        result.status !== 'completed' || !['X', 'Y', 'tie'].includes(winner) ||
        result.winner !== (winner === 'tie' ? 'tie' : compareJob.sealed[winner].label) ||
        result.winnerPath !== (winner === 'tie' ? null : compareJob.sealed[winner].source) ||
        !['X', 'Y'].every((slot) => ['label', 'source', 'sha256'].every((key) => result.mapping?.[slot]?.[key] === compareJob.sealed[slot][key]))) {
      return invalidated('Comparison result does not match its job');
    }
    return result;
  }

  try { await validateCandidate(jobDir, job, requestId); }
  catch (err) { return invalidated(err.message); }
  let result;
  let workerResult = false;
  let retryBlind;
  try {
    const resultPath = path.join(jobDir, 'result.json');
    const workerPath = path.join(jobDir, 'worker_result.json');
    result = await readOptionalJson(resultPath);
    if (job.mode === 'external') {
      const workerReport = await readOptionalJson(workerPath);
      retryBlind = await readOptionalJson(path.join(jobDir, 'blind.json'));
      if (result === undefined && workerReport !== undefined) {
        result = workerReport;
        workerResult = true;
      } else if (result?.reviewer && (workerReport !== undefined || hasSeal(retryBlind))) {
        // A legacy worker result must not hide a newer retry report. Manual
        // decisions have no reviewer field and remain authoritative.
        result = workerReport;
        workerResult = workerReport !== undefined;
      } else if (result !== undefined && workerReport !== undefined && isValidSealedWorkerResult(workerReport, job, requestId)) {
        // A manual result written after a valid external worker verdict must not mask it.
        const manualTime = Date.parse(result?.verifiedAt);
        const workerTime = Date.parse(workerReport?.verifiedAt);
        const [manualStat, workerStat] = await Promise.all([stat(resultPath), stat(workerPath)]);
        const manualAfterWorker = !Number.isFinite(manualTime)
          || (Number.isFinite(workerTime) && manualTime > workerTime)
          || manualStat.mtimeMs > workerStat.mtimeMs;
        if (manualAfterWorker) {
          result = workerReport;
          workerResult = true;
        }
      }
    }
  } catch (err) { return invalidated(err.message); }
  const matchesJob = (record) => matchesJobRecord(record, job, requestId);
  const hasNoBinding = (record) => Boolean(record) && ['requestId', 'protocol', 'sha256', 'sealId'].every((key) => record[key] === undefined);
  const oldJob = job.resultFormat === undefined;
  if (oldJob && !workerResult && job.mode === 'external' && result?.status === 'pending' &&
      typeof result.failedAt === 'string' && typeof result.reason === 'string' && !result.checks &&
      (hasNoBinding(result) || matchesJob(result))) {
    // Legacy failures had no binding fields and can only report pending.
    return { requestId, status: 'pending', reason: result.reason };
  }
  if (result !== undefined) {
    let blind;
    try {
      // Older manual results stored their blind report separately.
      blind = result?.blind;
      if (blind === undefined && !workerResult) blind = await readOptionalJson(path.join(jobDir, 'blind.json'));
    } catch (err) { return invalidated(err.message); }
    // Older workers saved the reviewer's raw report inside the matched outer record.
    const registeredReviewer = job.mode === 'external' && result?.reviewer === job.peer.id;
    const legacyWorker = oldJob && !workerResult && registeredReviewer && result.sealId === undefined &&
      blind === result.blind && hasNoBinding(blind);
    const legacyManual = oldJob && !workerResult && result && !Object.hasOwn(result, 'blind') &&
      result.reviewer === undefined && result.sealId === undefined && blind?.sealId === undefined && matchesJob(blind);
    const sealed = matchesJob(blind) && hasSeal(result) && result.sealId === blind.sealId &&
      (workerResult ? registeredReviewer : result.reviewer === undefined);
    if (!matchesJob(result) || (!sealed && !legacyManual && !legacyWorker)) {
      return invalidated('Review result does not match its job and blind report');
    }
    try {
      validateBlindReport(blind, job);
      const checkedFeed = resolveFeedVerdict(result, blind, job);
      const { overall } = validateChecks(result.checks);
      const expectedStatus = checkedFeed?.decision === 'swipe' ? 'revise' : overall;
      if (expectedStatus !== result.status) return invalidated('Review status does not match its checks');
      if (job.mode === 'external' && !workerResult && !oldJob && retryBlind !== undefined &&
          matchesJob(retryBlind) && hasSeal(retryBlind)) {
        const resultScorecard = blind.scorecard ? validateScorecard(blind.scorecard) : null;
        assertMatchesSealedBlind(blind, resultScorecard, checkedFeed, retryBlind, job);
      }
      // The public summary omits the full report. Preserve its verdict even
      // for records where the reviewer supplied the only copy.
      if (checkedFeed) result.feed_verdict = checkedFeed;
    } catch (err) { return invalidated(err.message); }
    if (result.reviewer || !Object.hasOwn(result, 'blind')) return result;
    const { blind: _blind, ...summary } = result;
    return summary;
  }

  let blind = retryBlind;
  if (blind === undefined) {
    try { blind = await readOptionalJson(path.join(jobDir, 'blind.json')); }
    catch (err) { return invalidated(err.message); }
  }
  if (blind !== undefined) {
    const legacyWorker = oldJob && job.mode === 'external' && hasNoBinding(blind);
    if (!(matchesJob(blind) && (oldJob || hasSeal(blind))) && !legacyWorker) return invalidated('Blind report does not match its job');
    try {
      validateBlindReport(blind, job);
      if (blind.feed_verdict != null) validateFeedVerdict(blind.feed_verdict, job);
    }
    catch (err) { return invalidated(err.message); }
    return {
      requestId, mode: job.mode, status: 'blind_sealed_awaiting_verify',
      ...(job.mode === 'external' ? { hasBlind: true } : { artifacts: job.artifacts }),
    };
  }
  if (job.mode === 'external') {
    const failure = await readJsonSafe(path.join(jobDir, 'worker_error.json'));
    if (failure) return { requestId, mode: 'external', status: 'pending', reason: failure.reason };
    const worker = await readJsonSafe(path.join(jobDir, 'worker.json'));
    if (worker?.pid && !isProcessAlive(worker.pid)) {
      return { requestId, mode: 'external', status: 'pending', reason: 'External worker exited without sealing a report' };
    }
    return { requestId, mode: 'external', status: 'running', hasBlind: false };
  }

  return {
    requestId,
    mode: 'pack',
    status: 'awaiting_blind_review',
    artifacts: job.artifacts,
  };
}

const DEFAULT_ARTIFACT_KEYS = /** @type {const} */ (['opening_0_3s', 'contact_sheet', 'feed_0_3s']);
const ALLOWED_ARTIFACT_KEYS = new Set(['opening_0_3s', 'contact_sheet', 'feed_0_3s', 'audio_profile']);

function isContainedInDir(rootDir, targetPath) {
  const rel = path.relative(rootDir, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function nearestExistingRealpath(targetPath) {
  let cur = path.dirname(targetPath);
  while (true) {
    try {
      return await realpath(cur);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

async function resolveContainedArtifactImage(imgPath, containerDir) {
  if (typeof imgPath !== 'string' || !imgPath.trim()) return null;
  const abs = path.resolve(imgPath);
  let resolved;
  try {
    resolved = await realpath(abs);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      const nearest = await nearestExistingRealpath(abs);
      if (nearest !== null && nearest !== containerDir && !isContainedInDir(containerDir, nearest)) {
        throw new Error('Artifact path must remain inside the review directory');
      }
      return null;
    }
    throw err;
  }
  if (!isContainedInDir(containerDir, resolved)) {
    throw new Error('Artifact path must remain inside the review directory');
  }
  if (!/\.jpe?g$/i.test(resolved)) {
    throw new Error('Artifact path must point to a JPEG image');
  }
  const info = await stat(resolved);
  if (!info.isFile()) {
    throw new Error('Artifact path must point to a regular file');
  }
  return resolved;
}

/**
 * Read anonymous blind review JPEG artifacts as MCP image content blocks.
 * Enforces realpath containment inside opts.jobDir and supports filtering by artifact keys
 * as well as compare-mode { X, Y } artifact maps.
 * @param {Record<string, any> | null | undefined} artifacts
 * @param {{ jobDir: string, artifacts?: string[] }} opts
 * @returns {Promise<Array<{ type: 'image', mimeType: 'image/jpeg', data: string }>>}
 */
export async function readBlindArtifactImages(artifacts, opts) {
  if (!artifacts || typeof artifacts !== 'object') return [];
  if (typeof opts?.jobDir !== 'string' || !opts.jobDir.trim()) {
    throw new Error('jobDir is required to read blind artifact images safely');
  }
  const reviewDir = await realpath(path.resolve(opts.jobDir));
  let keys;
  if (opts.artifacts !== undefined) {
    if (!Array.isArray(opts.artifacts)) {
      throw new Error('artifacts filter must be an array of artifact names');
    }
    keys = [];
    const seen = new Set();
    for (const k of opts.artifacts) {
      if (typeof k !== 'string' || !ALLOWED_ARTIFACT_KEYS.has(k)) {
        throw new Error(`Invalid artifact name "${k}": must be one of ${[...ALLOWED_ARTIFACT_KEYS].join(', ')}`);
      }
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  } else {
    keys = [...DEFAULT_ARTIFACT_KEYS];
  }

  /** @type {Array<{ map: Record<string, any>, containerDir: string }>} */
  const groups = [];
  const isCompare = Boolean(artifacts.X && typeof artifacts.X === 'object') ||
    Boolean(artifacts.Y && typeof artifacts.Y === 'object');
  if (isCompare) {
    for (const slot of ['X', 'Y']) {
      if (artifacts[slot] && typeof artifacts[slot] === 'object') {
        const slotDir = await realpath(path.join(reviewDir, slot)).catch(() => null);
        if (!slotDir || !isContainedInDir(reviewDir, slotDir)) {
          throw new Error(`Compare slot ${slot} directory must remain inside the review directory`);
        }
        groups.push({ map: artifacts[slot], containerDir: slotDir });
      }
    }
  } else {
    groups.push({ map: artifacts, containerDir: reviewDir });
  }

  /** @type {Array<{ type: 'image', mimeType: 'image/jpeg', data: string }>} */
  const blocks = [];
  for (const { map, containerDir } of groups) {
    for (const key of keys) {
      const imgPath = map?.[key]?.path;
      const resolved = await resolveContainedArtifactImage(imgPath, containerDir);
      if (!resolved) continue;
      const buf = await readFile(resolved);
      blocks.push({ type: 'image', mimeType: 'image/jpeg', data: buf.toString('base64') });
    }
  }
  return blocks;
}
