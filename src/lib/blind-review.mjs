// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, link, mkdir, readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson, ffmpegArgv, runAsync, spawnCommand } from './proc.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';

const CHECK_KEYS = ['question', 'causality', 'mapping', 'conclusion'];
const WORKER_PATH = fileURLToPath(new URL('./blind-worker.mjs', import.meta.url));
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertValidRequestId(requestId) {
  if (typeof requestId !== 'string' || !REQUEST_ID_RE.test(requestId)) {
    throw new Error(`Invalid requestId "${requestId}": must match ${REQUEST_ID_RE}`);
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

async function readJsonSafe(filePath) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); }
  catch { return null; }
}

export function reviewRootDir(workDir = process.cwd()) {
  return path.join(path.resolve(workDir), '.video-qa', 'reviews');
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

async function generateFrameStripAsync(videoPath, outPath, { duration, cols, rows, windowSec }) {
  const count = cols * rows;
  const span = Math.max(0.2, windowSec ? Math.min(duration, windowSec) : duration);
  const fpsExpr = (count / span).toFixed(4);
  const vf = `fps=${fpsExpr},scale=320:-1,tile=${cols}x${rows}`;
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error',
    ...(windowSec ? ['-t', span.toFixed(3)] : []),
    '-i', videoPath, '-frames:v', '1', '-vf', vf, outPath,
  ];
  const r = await runAsync(args, { maxBuffer: 1 << 26 });
  if (r.status !== 0 || !existsSync(outPath)) {
    throw new Error(`Failed to generate ${path.basename(outPath)}: ${(r.stderr || '').trim()}`);
  }
  const timestamps = Array.from({ length: count }, (_, i) => Number((((i + 0.5) / count) * span).toFixed(2)));
  return timestamps;
}

async function generateAudioProfileAsync(videoPath, outPath) {
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error', '-i', videoPath,
    '-filter_complex', '[0:a:0]aformat=channel_layouts=mono,showwavespic=s=960x180:colors=#38bdf8:split_channels=0[w]',
    '-map', '[w]', '-frames:v', '1', outPath,
  ];
  const r = await runAsync(args, { maxBuffer: 1 << 25 });
  return r.status === 0 && existsSync(outPath);
}

async function generateProxyVideoAsync(videoPath, outPath, hasAudio) {
  const args = [
    ...ffmpegArgv(), '-y', '-v', 'error', '-i', videoPath,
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

  const requestId = assertValidRequestId(opts.requestId || randomUUID());
  const workDir = opts.work_dir || path.dirname(videoPath);
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  await mkdir(jobDir, { recursive: true });

  const ext = path.extname(videoPath) || '.mp4';
  const candidatePath = path.join(jobDir, `candidate${ext}`);
  await link(videoPath, candidatePath).catch(() => copyFile(videoPath, candidatePath));
  const sha256 = await sha256File(candidatePath);

  const harnesses = await listExternalHarnesses();
  let mode = opts.mode || 'auto';
  if (mode === 'auto') {
    mode = harnesses.length > 0 && opts.reviewer ? 'external' : 'pack';
  }

  const personas = Array.isArray(opts.personas) && opts.personas.length
    ? opts.personas.map((p) => String(p).trim()).filter(Boolean)
    : null;

  /** @type {Record<string, any>} */
  const job = {
    protocol: 'video-qa.blind/2',
    requestId,
    mode,
    audience: opts.audience || 'First-time viewer unfamiliar with the topic',
    ...(personas ? { personas } : {}),
    sourceVideo: videoPath,
    candidatePath,
    sha256,
    duration: Number(info.duration.toFixed(3)),
    hasAudio: info.hasAudio,
    createdAt: new Date().toISOString(),
  };

  if (mode === 'external') {
    const capable = harnesses.filter((h) => (!info.hasAudio || h.audio) && (!opts.reviewer || h.id === opts.reviewer));
    if (!capable.length) {
      throw new Error('No eligible external reviewer harness registered in ' + harnessRegistryDir());
    }
    job.peer = capable[0];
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
  const contactPath = path.join(jobDir, 'contact_sheet.jpg');
  const audioProfilePath = path.join(jobDir, 'audio_profile.jpg');
  const proxyVideoPath = path.join(jobDir, 'proxy_lowres.mp4');
  const [openingTimestamps, contactTimestamps, hasAudioProfile, hasProxyVideo] = await Promise.all([
    generateFrameStripAsync(candidatePath, openingPath, {
      duration: info.duration,
      cols: 6,
      rows: 1,
      windowSec: 3.0,
    }),
    generateFrameStripAsync(candidatePath, contactPath, {
      duration: info.duration,
      cols: 4,
      rows: 3,
      windowSec: null,
    }),
    info.hasAudio ? generateAudioProfileAsync(candidatePath, audioProfilePath) : Promise.resolve(false),
    opts.include_proxy ? generateProxyVideoAsync(candidatePath, proxyVideoPath, info.hasAudio) : Promise.resolve(false),
  ]);

  job.artifacts = {
    opening_0_3s: { path: openingPath, timestamps_sec: openingTimestamps },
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
    `Inspect ONLY the anonymous artifacts below without reading project scripts, briefs, or source code:`,
    `1. Opening 0-3s strip: ${openingPath} (timestamps: ${openingTimestamps.join(', ')}s)`,
    `2. Full contact sheet (4x3): ${contactPath} (timestamps: ${contactTimestamps.join(', ')}s)`,
    ...(hasAudioProfile ? [`3. Audio waveform/dynamics profile: ${audioProfilePath}`] : []),
    ...(hasProxyVideo ? [`4. Low-res proxy video (with audio & motion): ${proxyVideoPath}`] : []),
    `Return blind_report JSON: { impression: string, hook_clarity: string, observations: [{ second: number, observation: string }], scorecard?: { hook_score: 0..10, drop_off_sec: number|null, takeaway: string, share_target: string, comment_trigger: string } }`,
    `Then call review_blind(action="verify", requestId="${requestId}", work_dir="${workDir}", blind_report=..., checks=...) with script/brief/facts.`,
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
 * Stage 2: Verify SHA-256 integrity, seal blind.json, validate 4 narrative checks, seal result.json.
 */
export async function verifyBlindReview(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const job = await readJsonSafe(path.join(jobDir, 'job.json'));
  if (!job) throw new Error(`Blind review job not found: ${requestId}`);

  // Verify candidate integrity
  if (!existsSync(job.candidatePath)) {
    throw new Error('Candidate video missing from review directory');
  }
  const currentHash = await sha256File(job.candidatePath);
  if (currentHash !== job.sha256) {
    throw new Error(`Candidate SHA-256 mismatch (expected ${job.sha256}, got ${currentHash})`);
  }

  const blind = opts.blind_report;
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

  const sealedBlind = {
    protocol: job.protocol,
    requestId,
    sha256: job.sha256,
    sealedAt: new Date().toISOString(),
    ...blind,
    ...(normalizedScorecard ? { scorecard: normalizedScorecard } : {}),
    ...(Array.isArray(opts.panel_reports) ? { panel_reports: opts.panel_reports } : {}),
  };
  await atomicWriteJson(path.join(jobDir, 'blind.json'), sealedBlind);

  const checks = opts.checks;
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

  const result = {
    protocol: job.protocol,
    requestId,
    status: overall,
    sha256: job.sha256,
    script_or_brief_path: opts.script_or_brief_path ?? null,
    facts_path: opts.facts_path ?? null,
    ...(normalizedScorecard ? { scorecard: normalizedScorecard } : {}),
    ...(panelSummary ? { panelSummary } : {}),
    checks: normalizedChecks,
    verifiedAt: new Date().toISOString(),
  };
  await atomicWriteJson(path.join(jobDir, 'result.json'), result);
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
  if (!infoA.hasVideo || !infoB.hasVideo) throw new Error('Both video_a and video_b must have valid video streams');

  const requestId = assertValidRequestId(opts.requestId || `cmp-${randomUUID()}`);
  const workDir = opts.work_dir || path.dirname(videoA);
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  await mkdir(jobDir, { recursive: true });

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
    await link(entry.source, cand).catch(() => copyFile(entry.source, cand));
    const sha256 = await sha256File(cand);

    const openPath = path.join(slotDir, 'opening_0_3s.jpg');
    const sheetPath = path.join(slotDir, 'contact_sheet.jpg');
    const wavePath = path.join(slotDir, 'audio_profile.jpg');
    const proxyPath = path.join(slotDir, 'proxy_lowres.mp4');
    const [openTs, sheetTs, hasWave, hasProxy] = await Promise.all([
      generateFrameStripAsync(cand, openPath, { duration: entry.info.duration, cols: 6, rows: 1, windowSec: 3.0 }),
      generateFrameStripAsync(cand, sheetPath, { duration: entry.info.duration, cols: 4, rows: 3, windowSec: null }),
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

/**
 * Unblind and seal an A/B pairwise blind comparison after verifying candidate SHA-256 hashes.
 */
export async function verifyCompareBlindReview(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const job = await readJsonSafe(path.join(jobDir, 'compare_job.json'));
  if (!job) throw new Error(`Blind comparison job not found: ${requestId}`);

  for (const slot of ['X', 'Y']) {
    const entry = job.sealed[slot];
    if (!existsSync(entry.candidatePath)) throw new Error(`Candidate ${slot} missing`);
    const hash = await sha256File(entry.candidatePath);
    if (hash !== entry.sha256) throw new Error(`Candidate ${slot} SHA-256 mismatch`);
  }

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
  await atomicWriteJson(path.join(jobDir, 'compare_result.json'), result);
  return result;
}

/**
 * Query blind review status.
 */
export async function getBlindReviewStatus(opts) {
  const requestId = assertValidRequestId(opts.requestId);
  const workDir = opts.work_dir || process.cwd();
  const jobDir = path.join(reviewRootDir(workDir), requestId);
  const job = await readJsonSafe(path.join(jobDir, 'job.json'));
  if (!job) return { requestId, status: 'not_found' };

  const result = await readJsonSafe(path.join(jobDir, 'result.json'));
  if (result) {
    const currentHash = await sha256File(job.candidatePath).catch(() => null);
    if (currentHash !== job.sha256) {
      return { requestId, status: 'invalidated', reason: 'Candidate file changed or missing after review' };
    }
    return result;
  }

  const blind = await readJsonSafe(path.join(jobDir, 'blind.json'));
  if (job.mode === 'external') {
    const worker = await readJsonSafe(path.join(jobDir, 'worker.json'));
    if (worker?.pid && !isProcessAlive(worker.pid)) {
      if (blind) {
        return { requestId, mode: 'external', status: 'blind_sealed_awaiting_verify', hasBlind: true };
      }
      return { requestId, status: 'pending', reason: 'External worker exited without sealing blind.json' };
    }
    return { requestId, mode: 'external', status: 'running', hasBlind: Boolean(blind) };
  }

  return {
    requestId,
    mode: 'pack',
    status: blind ? 'blind_sealed_awaiting_verify' : 'awaiting_blind_review',
    artifacts: job.artifacts,
  };
}

/**
 * Read anonymous blind review JPEG artifacts as MCP image content blocks.
 * @param {{ opening_0_3s?: { path?: string }, contact_sheet?: { path?: string } } | null | undefined} artifacts
 * @returns {Promise<Array<{ type: 'image', mimeType: 'image/jpeg', data: string }>>}
 */
export async function readBlindArtifactImages(artifacts) {
  const paths = [artifacts?.opening_0_3s?.path, artifacts?.contact_sheet?.path].filter(
    (p) => typeof p === 'string' && existsSync(p),
  );
  /** @type {Array<{ type: 'image', mimeType: 'image/jpeg', data: string }>} */
  const blocks = [];
  for (const imgPath of paths) {
    const buf = await readFile(imgPath);
    blocks.push({ type: 'image', mimeType: 'image/jpeg', data: buf.toString('base64') });
  }
  return blocks;
}
