// @ts-check
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { measureAttention } from './attention-pixels.mjs';
import { attentionStrictExitCode, evaluateAttentionRhythm } from './attention-rhythm.mjs';
import { evaluateFocusQuality } from './focus-quality.mjs';
import { probeMediaInfoAsync } from './media-scan.mjs';
import { ffmpegArgv, spawnCommand } from './proc.mjs';
import { evaluateComplexityRepetition } from './rhythm-complexity.mjs';

const SAMPLE_FPS = 20;
const SAMPLE_STRIDE = 5;
const LOOKBACK_FRAMES = 3;
const EVENT_ROLES = ['pressure', 'hold', 'release', 'residue'];

async function readJson(file) {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

function isFraction(value) {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function validateFocus(focus, location) {
  // Event rectangles can extend past the frame. The pixel sampler clips them.
  if (focus != null && (!['x', 'y', 'w', 'h'].every(key => Number.isFinite(focus[key]))
    || focus.w <= 0 || focus.h <= 0)) {
    throw new Error(`Invalid focus rectangle at attention ${location}`);
  }
}

function validateSample(row, i) {
  if (!row || !Number.isFinite(row.t) || !Number.isFinite(row.strength) || row.strength < 0) {
    throw new Error(`Expected a finite timestamp and non-negative strength at attention sample ${i}`);
  }
  for (const key of ['concentration', 'focusShare']) {
    if (row[key] != null && !isFraction(row[key])) {
      throw new Error(`Invalid ${key} at attention sample ${i}: expected a number in [0, 1] or null`);
    }
  }
  if (row.hotspot != null && (!isFraction(row.hotspot.x) || !isFraction(row.hotspot.y))) {
    throw new Error(`Invalid hotspot at attention sample ${i}: expected normalized x and y`);
  }
  validateFocus(row.focus, `sample ${i}`);
}

function normalizeEvents(doc) {
  const rows = Array.isArray(doc) ? doc : doc?.events ?? doc?.blocks;
  if (!Array.isArray(rows)) throw new Error('Expected a rhythm block array, or an object with events or blocks');
  return rows.map((row, i) => {
    const start = row?.start ?? row?.t_start;
    const end = row?.end ?? row?.t_end;
    const role = row?.role ?? row?.beat_role;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || !EVENT_ROLES.includes(role)) {
      throw new Error(`Invalid attention event at index ${i}`);
    }
    for (const key of ['intensity', 'info_density']) {
      if (row[key] != null && (!Number.isInteger(row[key]) || row[key] < 1 || row[key] > 5)) {
        throw new Error(`Attention event ${i} has an invalid ${key}`);
      }
    }
    const focus = row.focus ?? null;
    validateFocus(focus, `event ${i}`);
    return { start, end, role, intensity: row.intensity, info_density: row.info_density, focus };
  });
}

function displaySize(stream) {
  const [num, den] = String(stream.sample_aspect_ratio ?? '').split(':').map(Number);
  const sar = num > 0 && den > 0 ? num / den : 1;
  const rotation = Number(stream.side_data_list?.find((row) => row.rotation != null)?.rotation ?? stream.tags?.rotate ?? 0);
  const quarterTurn = Math.abs(Math.round(rotation / 90)) % 2 === 1;
  const [w, h] = quarterTurn ? [stream.height, stream.width * sar] : [stream.width * sar, stream.height];
  const scale = Math.min(1, 192 / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

async function measureVideo(file, events, profile) {
  const info = await probeMediaInfoAsync(file);
  const stream = info.streams.find((row) => row.codec_type === 'video');
  if (!stream?.width || !stream?.height || !(info.videoDuration > 0)) throw new Error('Scoring requires a video stream with a known duration');
  const end = events.at(-1)?.end;
  // A rendered duration can be rounded to the nearest physical frame.
  const duration = end > 0 && info.fps > 0 && Math.abs(end - info.videoDuration) <= 1 / info.fps
    ? end : info.videoDuration;
  const { width, height } = displaySize(stream);
  const bytesPerFrame = width * height * 4;
  const [command, ...ffmpegArgs] = ffmpegArgv();
  const child = spawnCommand(command, [
    ...ffmpegArgs, '-v', 'error', '-nostdin', '-i', file, '-map', '0:v:0',
    '-vf', `fps=${SAMPLE_FPS}:start_time=0:round=up,scale=${width}:${height}:flags=area`,
    '-an', '-c:v', 'rawvideo', '-pix_fmt', 'rgba', '-threads', '1', '-f', 'rawvideo', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, error: error.message }));
    child.once('close', (code) => resolve({ code, error: stderr.trim() }));
  });

  // Keep only the current frame and the frames needed for the 0.15 s motion comparison.
  const ring = Array.from({ length: LOOKBACK_FRAMES + 1 }, () => Buffer.allocUnsafe(bytesPerFrame));
  const boundaryFrames = new Set(events.map((e) => Math.ceil(e.start * SAMPLE_FPS - 1e-8)));
  const samples = [];
  let frameIndex = 0, filled = 0, eventIndex = 0;
  const readFrame = (i) => ({ width, height, rgba: ring[i % ring.length] });
  try {
    for await (const chunk of child.stdout) {
      let offset = 0;
      while (offset < chunk.length) {
        const count = Math.min(bytesPerFrame - filled, chunk.length - offset);
        chunk.copy(ring[frameIndex % ring.length], filled, offset, offset + count);
        offset += count;
        filled += count;
        if (filled !== bytesPerFrame) continue;

        const t = frameIndex / SAMPLE_FPS;
        if (t < duration && (frameIndex % SAMPLE_STRIDE === 0 || boundaryFrames.has(frameIndex))) {
          while (eventIndex < events.length && t >= events[eventIndex].end) eventIndex++;
          const event = events[eventIndex];
          const focus = event && t >= event.start ? event.focus : null;
          const previous = frameIndex >= LOOKBACK_FRAMES ? readFrame(frameIndex - LOOKBACK_FRAMES) : null;
          const m = measureAttention(readFrame(frameIndex), { previous, focus });
          samples.push({ t, strength: m.strength, concentration: m.concentration,
            hotspot: m.hotspot, focus: m.focus, focusShare: m.focusShare });
        }
        frameIndex++;
        filled = 0;
      }
    }
  } catch (error) {
    child.kill();
    await done;
    throw error;
  }
  const result = await done;
  if (result.code !== 0 || filled !== 0 || !samples.length) {
    throw new Error(`Could not decode attention frames: ${result.error || 'incomplete or empty video stream'}`);
  }
  return { profile, duration, events, samples };
}

/** Run the original scorers on sampled attention evidence without the animation engine. */
export function scoreAttention(report) {
  const rhythmScore = evaluateAttentionRhythm(report);
  const samples = report.samples;
  const measured = samples.some((row) => row.concentration != null && Number.isFinite(row.strength));
  const { complexity, repetition } = measured ? evaluateComplexityRepetition(report) : { complexity: null, repetition: null };
  const focus = evaluateFocusQuality(report);
  if (focus.meanFq === null) focus.status = 'unmeasured';
  return { rhythmScore, complexity, repetition, focus };
}

/** Score a rendered video or an existing ai-anim attention.json report. */
export async function runAttentionScore(args) {
  const file = path.resolve(args.input_path);
  const eventsFile = args.events_path === undefined ? undefined : await readJson(path.resolve(args.events_path));
  const isReport = path.extname(file).toLowerCase() === '.json';
  const input = isReport ? await readJson(file) : null;
  if (isReport && (!input || typeof input !== 'object' || Array.isArray(input))) {
    throw new Error('Expected an attention JSON report object');
  }
  const profile = args.profile ?? input?.profile ?? eventsFile?.profile ?? 'bit';
  if (profile !== 'bit' && profile !== 'aigen') throw new Error('Attention profile must be bit or aigen');
  // An explicit JSON null is malformed and must not revive the embedded timeline.
  const events = normalizeEvents(eventsFile === undefined ? input?.events ?? [] : eventsFile);
  const report = isReport ? { ...input, events, profile } : await measureVideo(file, events, profile);
  if (!Array.isArray(report.samples)) throw new Error('Expected an array of attention samples');
  report.samples.forEach(validateSample);
  const scores = scoreAttention(report);
  const strict = Boolean(args.strict);
  return { schema: 'video-qa.score/v1', file, profile, duration: report.duration,
    strict, ok: !strict || attentionStrictExitCode(scores.rhythmScore) === 0,
    sample_count: report.samples.length, ...scores };
}
