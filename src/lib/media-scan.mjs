// @ts-check
import { existsSync } from 'node:fs';
import { createFrameReader, ffmpegArgv, ffprobeArgv, runAsync, runSync, tryRun } from './proc.mjs';
import { analyzeMotionBuffer, createMotionAnalyzer, createSafeZoneAnalyzer, FRAME_H, FRAME_W, MOTION_FPS, resolveSafeZoneProfile } from './motion-probes.mjs';

export const LOUDNESS_TARGET = { i: -14, tp: -1.0, lra: 11 };
export const MEDIA_SCAN_FILTER = 'blackdetect=d=0.25:pix_th=0.10,freezedetect=n=-50dB:d=1';
export const MEDIA_SCAN_THRESHOLDS = { blackDur: 0.25, freezeDur: 1 };

function num(x) {
  const s = String(x ?? '').trim();
  if (/^-?inf(inity)?$/i.test(s)) return s.startsWith('-') ? -Infinity : Infinity;
  if (/^(nan|-?1\.#ind)$/i.test(s)) return NaN;
  const n = Number(s);
  return s === '' ? NaN : n;
}

/** @param {string} s */
export function parseSizeSpec(s) {
  const m = String(s).trim().match(/^(\d+)\s*[x×*]\s*(\d+)$/i);
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

/**
 * Parse a fractional frame rate string (e.g. "60000/1001" or "24/1"), returning 0 for "0/0" or invalid ratios.
 * @param {string|null|undefined} rateStr
 * @returns {number}
 */
export function parseFrameRate(rateStr) {
  const [n, d] = String(rateStr || '0/1').split('/').map(Number);
  return Number.isFinite(n) && Number.isFinite(d) && n > 0 && d > 0 ? n / d : 0;
}

function parseProbePayload(file, r) {
  if (r.status !== 0) {
    throw new Error(`ffprobe failed on ${file}: ${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' ')}`);
  }
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch (e) {
    throw new Error(`ffprobe output is not valid JSON: ${String(e.message)}`);
  }
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === 'audio');
  const fps = parseFrameRate(v?.avg_frame_rate) || parseFrameRate(v?.r_frame_rate) || 0;
  const durations = [j.format?.duration, ...streams.map((s) => s.duration)].map(Number).filter(Number.isFinite);
  const duration = durations.length ? Math.max(0, ...durations) : 0;
  const rawVideoDur = Number(v?.duration);
  const videoDuration = Number.isFinite(rawVideoDur) && rawVideoDur > 0 ? rawVideoDur : duration;
  return {
    file,
    duration,
    videoDuration,
    fps,
    width: v?.width ?? null,
    height: v?.height ?? null,
    hasVideo: Boolean(v),
    hasAudio: Boolean(a),
    streams,
    format: j.format ?? {},
  };
}

/**
 * Probe media streams and container metadata with ffprobe.
 * @param {string} file
 * @param {{ timeoutMs?: number }} [opts]
 */
export function probeMediaInfo(file, opts = {}) {
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const r = runSync([...ffprobeArgv(), '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { maxBuffer: 1 << 26, timeout: opts.timeoutMs });
  return parseProbePayload(file, r);
}

/**
 * Asynchronously probe media streams and container metadata with ffprobe.
 * @param {string} file
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [opts]
 */
export async function probeMediaInfoAsync(file, opts = {}) {
  if (!existsSync(file)) throw new Error(`File not found: ${file}`);
  const r = await runAsync([...ffprobeArgv(), '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { maxBuffer: 1 << 26, timeout: opts.timeoutMs, signal: opts.signal });
  return parseProbePayload(file, r);
}

/**
 * Parse blackdetect / freezedetect intervals from ffmpeg stderr.
 * Unclosed intervals at EOF keep end=null so callers can close them using container duration.
 * @param {string} stderr
 * @param {'black'|'freeze'} kind
 */
export function parseDetectIntervals(stderr, kind) {
  const text = String(stderr ?? '');
  const numRe = '-?\\d+(?:\\.\\d+)?(?:e[-+]?\\d+)?';
  const starts = [...text.matchAll(new RegExp(`${kind}_start:\\s*(${numRe})`, 'gi'))].map((m) => Number(m[1]));
  const ends = [...text.matchAll(new RegExp(`${kind}_end:\\s*(${numRe})`, 'gi'))].map((m) => Number(m[1]));
  const out = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    const end = i < ends.length ? ends[i] : null;
    if (!Number.isFinite(start)) continue;
    if (end !== null && (!Number.isFinite(end) || end < start)) continue;
    out.push({ start, end, duration: end === null ? null : end - start });
  }
  return out;
}

/**
 * Extract the last complete loudnorm JSON block from ffmpeg stderr.
 * @param {string} stderr
 */
export function parseLoudnormJson(stderr) {
  const text = String(stderr ?? '');
  const matches = [...text.matchAll(/\{[\s\S]*?"input_i"\s*:[\s\S]*?\}/g)];
  if (!matches.length) return null;
  for (let i = matches.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(matches[i][0]);
      if (parsed && typeof parsed === 'object' && 'input_i' in parsed) return parsed;
    } catch { /* try previous */ }
  }
  return null;
}

/**
 * Measure EBU R128 loudness via loudnorm first pass (-t placed before -i on input side).
 * @param {string} file
 * @param {{ stderr?: string, target?: { i?: number, tp?: number, lra?: number }, seconds?: number, timeoutMs?: number }} [opts]
 */
export function measureLoudness(file, opts = {}) {
  const target = { ...LOUDNESS_TARGET, ...(opts.target ?? {}) };
  if (typeof opts.stderr === 'string') {
    const raw = parseLoudnormJson(opts.stderr);
    if (!raw) throw new Error('No loudnorm JSON found in stderr');
    return { i: num(raw.input_i), tp: num(raw.input_tp), lra: num(raw.input_lra), target, seconds: null };
  }
  if (!file || !existsSync(file)) throw new Error(`File not found: ${file}`);
  const win = Number(opts.seconds) > 0 ? Number(opts.seconds) : null;
  const argv = [
    ...ffmpegArgv(), '-hide_banner', '-nostdin', '-v', 'info',
    ...(win ? ['-t', String(win)] : []),
    '-i', file,
    '-af', `loudnorm=I=${target.i}:TP=${target.tp}:LRA=${target.lra}:print_format=json`,
    '-f', 'null', '-',
  ];
  const r = tryRun(argv, { timeout: opts.timeoutMs });
  if (r.spawnError || r.status !== 0) {
    throw new Error(`ffmpeg loudnorm failed: ${r.spawnError || (r.stderr || '').trim().split(/\r?\n/).slice(-4).join(' ')}`);
  }
  const raw = parseLoudnormJson(r.stderr);
  if (!raw) throw new Error('ffmpeg finished without emitting loudnorm JSON');
  return { i: num(raw.input_i), tp: num(raw.input_tp), lra: num(raw.input_lra), target, seconds: win };
}

/**
 * Assess explicit expectations with strict NOT_CHECKED polarity when omitted.
 * @param {{ width?: number|null, height?: number|null, fps?: number, duration?: number, hasAudio?: boolean }} scan
 * @param {{ size?: string, fps?: number|string, duration?: number|string, audio?: string, durTol?: number, fpsTol?: number }} [expects]
 */
export function assessExpectations(scan, expects = {}) {
  const durTol = expects.durTol ?? 0.5;
  const fpsTol = expects.fpsTol ?? 0.5;
  const sizeStr = `${scan.width ?? '?'}x${scan.height ?? '?'}`;
  const fpsStr = scan.fps ? scan.fps.toFixed(2) : '?';
  const durStr = Number.isFinite(scan.duration) ? `${scan.duration.toFixed(3)}s` : '?';
  const audStr = scan.hasAudio ? 'present' : 'none';
  const given = (v) => v != null && v !== '';

  const specs = [];
  const findings = [];
  const pushSpec = (spec, status, expected, actual, message) => specs.push({ spec, status, expected, actual, message });

  if (given(expects.size)) {
    const want = parseSizeSpec(expects.size);
    if (!want) {
      pushSpec('size', 'fail', String(expects.size), sizeStr, `Invalid expect_size format: ${expects.size}`);
      findings.push({ code: 'spec.invalid_expectation', message: `Invalid expect_size "${expects.size}" (expected WxH)` });
    } else {
      const ok = scan.width === want.w && scan.height === want.h;
      const msg = ok ? `Size ${want.w}x${want.h} OK` : `Expected ${want.w}x${want.h}, got ${sizeStr}`;
      pushSpec('size', ok ? 'pass' : 'fail', `${want.w}x${want.h}`, sizeStr, msg);
      if (!ok) findings.push({ code: 'spec.size_mismatch', message: msg });
    }
  } else {
    pushSpec('size', 'NOT_CHECKED', null, sizeStr, `Size NOT_CHECKED (actual ${sizeStr})`);
  }

  if (given(expects.fps)) {
    const want = Number(expects.fps);
    if (!Number.isFinite(want) || want <= 0) {
      pushSpec('fps', 'fail', String(expects.fps), fpsStr, `Invalid expect_fps: ${expects.fps}`);
      findings.push({ code: 'spec.invalid_expectation', message: `Invalid expect_fps "${expects.fps}"` });
    } else {
      const ok = Number.isFinite(scan.fps) && Math.abs(scan.fps - want) <= fpsTol;
      const msg = ok ? `FPS ${want} OK` : `Expected ${want} fps (+/-${fpsTol}), got ${fpsStr}`;
      pushSpec('fps', ok ? 'pass' : 'fail', String(want), fpsStr, msg);
      if (!ok) findings.push({ code: 'spec.fps_mismatch', message: msg });
    }
  } else {
    pushSpec('fps', 'NOT_CHECKED', null, fpsStr, `FPS NOT_CHECKED (actual ${fpsStr})`);
  }

  if (given(expects.duration)) {
    const want = Number(expects.duration);
    if (!Number.isFinite(want) || want <= 0) {
      pushSpec('duration', 'fail', String(expects.duration), durStr, `Invalid expect_duration: ${expects.duration}`);
      findings.push({ code: 'spec.invalid_expectation', message: `Invalid expect_duration "${expects.duration}"` });
    } else {
      const ok = Number.isFinite(scan.duration) && Math.abs(scan.duration - want) <= durTol;
      const msg = ok ? `Duration ${want}s OK` : `Expected ${want}s (+/-${durTol}s), got ${durStr}`;
      pushSpec('duration', ok ? 'pass' : 'fail', `${want}s`, durStr, msg);
      if (!ok) findings.push({ code: 'spec.duration_mismatch', message: msg });
    }
  } else {
    pushSpec('duration', 'NOT_CHECKED', null, durStr, `Duration NOT_CHECKED (actual ${durStr})`);
  }

  if (expects.audio === 'required' || expects.audio === 'none') {
    const want = expects.audio === 'required';
    const ok = Boolean(scan.hasAudio) === want;
    const msg = ok ? `Audio ${expects.audio} OK` : (want ? 'Expected audio stream, but none found' : 'Expected no audio stream, but audio is present');
    pushSpec('audio', ok ? 'pass' : 'fail', expects.audio, audStr, msg);
    if (!ok) findings.push({ code: 'spec.audio_mismatch', message: msg });
  } else if (given(expects.audio)) {
    pushSpec('audio', 'fail', String(expects.audio), audStr, `Invalid expect_audio "${expects.audio}" (use required|none)`);
    findings.push({ code: 'spec.invalid_expectation', message: `Invalid expect_audio "${expects.audio}"` });
  } else {
    pushSpec('audio', 'NOT_CHECKED', null, audStr, `Audio NOT_CHECKED (actual ${audStr})`);
  }

  return { specs, findings };
}

/**
 * Scan an encoded media file: decode integrity, blackdetect, freezedetect, volumedetect, optional loudnorm.
 * @param {string} file
 * @param {{ decode?: boolean, loudness?: boolean, timeoutMs?: number }} [opts]
 */
export function scanMediaFile(file, opts = {}) {
  const timeout = opts.timeoutMs ?? 15 * 60 * 1000;
  const info = probeMediaInfo(file, { timeoutMs: timeout });
  const base = [...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'error', '-i', file];

  let decode = { ok: true, error: null };
  if (opts.decode !== false) {
    const r = runSync([...base, '-xerror', '-map', '0:v?', '-map', '0:a?', '-f', 'null', '-'], { timeout, maxBuffer: 1 << 26 });
    if (r.status !== 0) {
      const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).filter(Boolean).slice(-3).join('; ');
      decode = { ok: false, error: tail || `ffmpeg exit ${r.status}` };
    }
  }

  let black = [];
  let freeze = [];
  if (info.hasVideo) {
    const r = runSync([
      ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info', '-i', file,
      '-map', '0:v:0', '-vf', MEDIA_SCAN_FILTER, '-f', 'null', '-',
    ], { timeout, maxBuffer: 1 << 28 });
    if (r.status !== 0) {
      throw new Error(`black/freeze scan failed: ${(r.stderr || '').trim().split(/\r?\n/).slice(-3).join(' ')}`);
    }
    const boundaryDur = info.videoDuration || info.duration;
    const close = (list) => list.map((x) => (x.end === null && boundaryDur
      ? { start: x.start, end: boundaryDur, duration: Math.max(0, boundaryDur - x.start) }
      : x));
    black = close(parseDetectIntervals(r.stderr, 'black'));
    freeze = close(parseDetectIntervals(r.stderr, 'freeze'));
  }

  let audio = null;
  let loudness = null;
  if (info.hasAudio) {
    const r = runSync([
      ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info', '-i', file,
      '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-',
    ], { timeout, maxBuffer: 1 << 24 });
    if (r.status === 0) {
      audio = parseVolumedetect(r.stderr);
    }
    if (opts.loudness !== false) {
      try {
        loudness = measureLoudness(file, { timeoutMs: timeout });
      } catch {
        loudness = null;
      }
    }
  }

  return {
    file,
    duration: info.duration,
    videoDuration: info.videoDuration,
    fps: info.fps,
    width: info.width,
    height: info.height,
    hasVideo: info.hasVideo,
    hasAudio: info.hasAudio,
    decode,
    black,
    freeze,
    audio,
    loudness,
  };
}

function parseVolumedetect(stderr) {
  const grab = (key) => {
    const m = String(stderr).match(new RegExp(`${key}:\\s*(-?inf|-?[\\d.]+)\\s*dB`, 'i'));
    return m ? (m[1].toLowerCase() === '-inf' ? -Infinity : Number(m[1])) : null;
  };
  const meanDb = grab('mean_volume');
  const peakDb = grab('max_volume');
  if (meanDb === null && peakDb === null) return null;
  return { meanDb, peakDb };
}

/**
 * Single-pass async FFmpeg decode for qa_video: decode integrity, black/freeze,
 * 8fps 480x270 motion/density buffer, optional safe-zone check, volumedetect, and EBU R128 loudnorm.
 * @param {string} file
 * @param {{ decode?: boolean, loudness?: boolean, timeoutMs?: number, signal?: AbortSignal, safeZone?: 'none'|'auto'|'portrait'|'landscape'|string, platform?: string, motionOpts?: Parameters<typeof analyzeMotionBuffer>[1] }} [opts]
 */
export async function scanVideoFullAsync(file, opts = {}) {
  const timeout = opts.timeoutMs ?? 15 * 60 * 1000;
  const info = await probeMediaInfoAsync(file, { timeoutMs: timeout, signal: opts.signal });
  const boundaryDur = info.videoDuration || info.duration;

  let decode = { ok: true, error: null };
  let black = [];
  let freeze = [];
  let audio = null;
  let loudness = null;
  let motion = { ok: false, metrics: null, findings: [] };
  let safeZone = null;

  if (info.hasVideo || info.hasAudio) {
    const filterParts = [];
    const mapArgs = [];
    if (info.hasVideo) {
      filterParts.push(`[0:v:0]${MEDIA_SCAN_FILTER},fps=${MOTION_FPS},scale=${FRAME_W}:${FRAME_H},format=gray[vout]`);
      mapArgs.push('-map', '[vout]', '-f', 'rawvideo', 'pipe:1');
    }
    if (info.hasAudio) {
      const ln = opts.loudness !== false
        ? `,loudnorm=I=${LOUDNESS_TARGET.i}:TP=${LOUDNESS_TARGET.tp}:LRA=${LOUDNESS_TARGET.lra}:print_format=json`
        : '';
      filterParts.push(`[0:a:0]volumedetect${ln}[aout]`);
      mapArgs.push('-map', '[aout]', '-f', 'null', '-');
    }

    const argv = [
      ...ffmpegArgv(), '-hide_banner', '-nostats', '-v', 'info',
      ...(opts.decode !== false ? ['-xerror'] : []),
      '-i', file,
      '-filter_complex', filterParts.join(';'),
      ...mapArgs,
    ];

    const profile = resolveSafeZoneProfile(opts.safeZone, info.width, info.height, opts.platform);
    const movement = createMotionAnalyzer(opts.motionOpts);
    const zones = profile ? createSafeZoneAnalyzer({ profile }) : null;
    const read = createFrameReader(FRAME_W * FRAME_H, frame => {
      movement.push(frame);
      zones?.push(frame);
    });
    const r = await runAsync(argv, { timeout, signal: opts.signal, onStdout: read });
    if (r.status !== 0) {
      const tail = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join('; ');
      decode = { ok: false, error: tail || `ffmpeg exit ${r.status}` };
    } else if (info.hasVideo && read.pendingBytes()) {
      decode = { ok: false, error: `Incomplete raw video frame at EOF (${read.pendingBytes()}/${FRAME_W * FRAME_H} bytes)` };
    }

    if (info.hasVideo) {
      const close = (list) => list.map((x) => (x.end === null && boundaryDur
        ? { start: x.start, end: boundaryDur, duration: Math.max(0, boundaryDur - x.start) }
        : x));
      black = close(parseDetectIntervals(r.stderr, 'black'));
      freeze = close(parseDetectIntervals(r.stderr, 'freeze'));
      if (decode.ok) {
        motion = movement.finish();
        safeZone = zones?.finish() ?? null;
      }
    }

    if (info.hasAudio) {
      audio = parseVolumedetect(r.stderr);
      if (opts.loudness !== false) {
        const rawLn = parseLoudnormJson(r.stderr);
        if (rawLn) {
          loudness = {
            i: num(rawLn.input_i),
            tp: num(rawLn.input_tp),
            lra: num(rawLn.input_lra),
            target: { ...LOUDNESS_TARGET },
            seconds: null,
          };
        }
      }
    }
  }

  return {
    scan: {
      file,
      duration: info.duration,
      videoDuration: info.videoDuration,
      fps: info.fps,
      width: info.width,
      height: info.height,
      hasVideo: info.hasVideo,
      hasAudio: info.hasAudio,
      decode,
      black,
      freeze,
      audio,
      loudness,
    },
    info,
    motion,
    safeZone,
  };
}

/** Report missing measurements separately from findings and inapplicable checks. */
export function incompleteVideoProbes(motion, safeZone, reframe = null) {
  return Object.entries({ motion, safeZone, reframe })
    .filter(([, probe]) => probe?.reason === 'INSUFFICIENT_FRAMES')
    .map(([name]) => name);
}

function closeIntervals(list, duration) {
  return (list ?? []).map((x) => {
    const start = Math.max(0, Number(x.start));
    const end = x.end === null || x.end === undefined ? (duration || start) : Number(x.end);
    return { start, end, duration: Math.max(0, end - start) };
  });
}

/**
 * Convert raw scan telemetry into structured finding codes.
 * @param {Partial<ReturnType<typeof scanMediaFile>> & { videoDuration?: number }} scan
 * @param {{ head?: number, tail?: number, maxFadeIn?: number, maxFadeOut?: number, maxFreeze?: number }} [opts]
 */
const UGC_LOUDNESS_PLATFORMS = new Set(['tiktok', 'reels', 'shorts', 'bilibili', 'douyin', 'xiaohongshu', 'channels']);

export function classifyMediaFindings(scan, opts = {}) {
  const head = opts.head ?? 0.5;
  const maxFadeIn = opts.maxFadeIn ?? 1.5;
  const maxFadeOut = opts.maxFadeOut ?? 1.5;
  const tail = opts.tail ?? maxFadeOut;
  const maxFreeze = opts.maxFreeze ?? 3.0;
  const duration = Number(scan?.duration) || 0;
  const vidDur = Number(scan?.videoDuration || scan?.duration) || 0;
  const findings = [];

  if (!scan?.hasVideo) {
    findings.push({ code: 'media.no_video', at: null, message: 'No video stream found in file' });
  }
  if (scan?.decode && scan.decode.ok === false) {
    findings.push({ code: 'decode.corrupt', at: null, message: `Decode failed: ${scan.decode.error || 'unknown error'}` });
  }

  const blackRanges = closeIntervals(scan?.black, vidDur || duration);
  for (const b of blackRanges) {
    if (vidDur > 0 && b.start <= head && b.end >= vidDur - 0.1) {
      findings.push({
        code: 'black.mid_film',
        at: b.start,
        message: `Full or near-full black video ${b.start.toFixed(2)}-${b.end.toFixed(2)}s (${b.duration.toFixed(2)}s)`,
      });
    } else if (b.start < head && b.end <= maxFadeIn) {
      findings.push({
        code: 'black.fade_in',
        at: b.start,
        message: `Opening fade-in black ${b.start.toFixed(2)}-${b.end.toFixed(2)}s (< head ${head}s)`,
      });
    } else if (b.start < head && b.end > maxFadeIn) {
      findings.push({
        code: 'black.mid_film',
        at: b.start,
        message: `Extended opening black ${b.start.toFixed(2)}-${b.end.toFixed(2)}s (> maxFadeIn ${maxFadeIn}s)`,
      });
    } else if (vidDur > tail && b.start >= vidDur - tail && b.end >= vidDur - 0.15 && b.duration <= maxFadeOut) {
      findings.push({
        code: 'black.fade_out',
        at: b.start,
        message: `Closing fade-out black ${b.start.toFixed(2)}-${b.end.toFixed(2)}s`,
      });
    } else {
      findings.push({
        code: 'black.mid_film',
        at: b.start,
        message: `Mid-video black segment ${b.start.toFixed(2)}-${b.end.toFixed(2)}s (${b.duration.toFixed(2)}s)`,
      });
    }
  }

  // Deduplicate freeze intervals that are >=80% covered by a black interval.
  const mostlyBlack = (f) => blackRanges.some((b) => {
    const overlap = Math.min(f.end, b.end) - Math.max(f.start, b.start);
    return overlap > 0 && overlap >= f.duration * 0.8;
  });

  for (const f of closeIntervals(scan?.freeze, vidDur || duration)) {
    if (mostlyBlack(f)) continue;
    if (f.duration >= maxFreeze) {
      findings.push({
        code: 'freeze.long_hold',
        at: f.start,
        message: `Frozen frame ${f.start.toFixed(2)}-${f.end.toFixed(2)}s (${f.duration.toFixed(2)}s >= ${maxFreeze}s)`,
      });
    }
  }

  const audioPresent = scan?.hasAudio !== false;
  if (scan?.audio) {
    const { peakDb } = scan.audio;
    if ((peakDb === -Infinity && audioPresent) || (Number.isFinite(peakDb) && peakDb <= -60)) {
      findings.push({
        code: 'audio.silent',
        at: null,
        message: `Audio track is effectively silent (peak ${peakDb === -Infinity ? '-inf' : peakDb.toFixed(1)} dB)`,
      });
    } else if (Number.isFinite(peakDb) && peakDb >= -0.1) {
      findings.push({
        code: 'audio.hot_peak',
        at: null,
        message: `Audio peak ${peakDb.toFixed(2)} dB is near 0 dBFS clipping`,
      });
    }
  }

  if (scan?.loudness) {
    const { i, tp, lra, target } = scan.loudness;
    const isUgcPlatform = Boolean(opts.platform && UGC_LOUDNESS_PLATFORMS.has(String(opts.platform)));
    const hasLoudnessI = Number.isFinite(i) || (i === -Infinity && audioPresent);
    if (hasLoudnessI && isUgcPlatform && i < target.i - 2.5) {
      findings.push({
        code: 'audio.loudness_too_quiet',
        at: null,
        message: i === -Infinity
          ? `Loudness -inf LUFS (digital silence) is quieter than ${opts.platform} target (${target.i} LUFS)`
          : `Loudness ${i.toFixed(1)} LUFS is ${(target.i - i).toFixed(1)} LU quieter than ${opts.platform} target (${target.i} LUFS)`,
      });
    } else if (hasLoudnessI && Math.abs(i - target.i) > 1.0) {
      findings.push({
        code: 'audio.loudness_offset',
        at: null,
        message: i === -Infinity
          ? `Loudness -inf LUFS (digital silence) deviates from ${target.i} LUFS target`
          : `Loudness ${i.toFixed(1)} LUFS deviates from ${target.i} LUFS target`,
      });
    }
    if (Number.isFinite(tp) && tp > target.tp) {
      findings.push({
        code: 'audio.true_peak_high',
        at: null,
        message: `True peak ${tp.toFixed(2)} dBTP exceeds ${target.tp} dBTP ceiling`,
      });
    }
    if (Number.isFinite(lra) && lra > target.lra) {
      findings.push({
        code: 'audio.lra_wide',
        at: null,
        message: `Loudness range ${lra.toFixed(1)} LU exceeds ${target.lra} LU`,
      });
    }
  }

  return findings;
}

function loopFrame({ status, stdoutBuf }, size, last = false) {
  if (status !== 0 || !stdoutBuf.length || stdoutBuf.length % size) return null;
  return last ? stdoutBuf.subarray(-size) : stdoutBuf.subarray(0, size);
}

function computeLoopMad(first, last, maxMad, size) {
  let sum = 0;
  for (let i = 0; i < size; i++) sum += Math.abs(first[i] - last[i]);
  const mad = sum / size;
  const seamless = mad <= maxMad;
  return {
    checked: true,
    seamless,
    mad: Number(mad.toFixed(3)),
    message: seamless
      ? `Loop seam MAD ${mad.toFixed(2)} <= ${maxMad} (seamless)`
      : `Loop seam MAD ${mad.toFixed(2)} > ${maxMad} (visible jump at loop point)`,
  };
}

/**
 * Compare first and last video frames to verify loop seam continuity.
 * @param {string} file
 * @param {number} [maxMad]
 */
export function checkLoopSeam(file, maxMad = 2.0) {
  const info = probeMediaInfo(file);
  const vidDur = info.videoDuration || info.duration;
  if (!info.hasVideo || vidDur <= 0) {
    return { checked: false, seamless: false, mad: null, message: 'No video stream for loop check' };
  }
  const W = 160;
  const H = 90;
  const frameSize = W * H;

  const firstRun = runSync([
    ...ffmpegArgv(), '-v', 'error', '-i', file,
    '-vframes', '1', '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ]);
  const first = loopFrame(firstRun, frameSize);

  const lastRun = runSync([
    ...ffmpegArgv(), '-v', 'error', '-sseof', '-0.15', '-i', file,
    '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
  ]);
  let last = loopFrame(lastRun, frameSize, true);
  if (lastRun.status !== 0 || !lastRun.stdoutBuf.length) {
    const seekSec = Math.max(0, vidDur - Math.max(2 / (info.fps || 30), 0.1));
    const fbRun = runSync([
      ...ffmpegArgv(), '-v', 'error', ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3)] : []),
      '-i', file, '-vframes', '1', '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ]);
    last = loopFrame(fbRun, frameSize);
  }

  if (!first || !last) {
    return { checked: false, seamless: false, mad: null, message: 'Failed to decode loop seam frames' };
  }
  return computeLoopMad(first, last, maxMad, frameSize);
}

/**
 * Asynchronously compare first and last video frames to verify loop seam continuity.
 * @param {string} file
 * @param {number} [maxMad]
 * @param {ReturnType<typeof probeMediaInfo>} [infoOverride]
 */
export async function checkLoopSeamAsync(file, maxMad = 2.0, infoOverride) {
  const info = infoOverride || await probeMediaInfoAsync(file);
  const vidDur = info.videoDuration || info.duration;
  if (!info.hasVideo || vidDur <= 0) {
    return { checked: false, seamless: false, mad: null, message: 'No video stream for loop check' };
  }
  const W = 160;
  const H = 90;
  const frameSize = W * H;

  const [firstRun, sseofRun] = await Promise.all([
    runAsync([
      ...ffmpegArgv(), '-v', 'error', '-i', file,
      '-vframes', '1', '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ]),
    runAsync([
      ...ffmpegArgv(), '-v', 'error', '-sseof', '-0.15', '-i', file,
      '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ]),
  ]);

  const first = loopFrame(firstRun, frameSize);
  let last = loopFrame(sseofRun, frameSize, true);
  if (sseofRun.status !== 0 || !sseofRun.stdoutBuf.length) {
    const seekSec = Math.max(0, vidDur - Math.max(2 / (info.fps || 30), 0.1));
    const fbRun = await runAsync([
      ...ffmpegArgv(), '-v', 'error', ...(seekSec > 0 ? ['-ss', seekSec.toFixed(3)] : []),
      '-i', file, '-vframes', '1', '-vf', `scale=${W}:${H}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
    ]);
    last = loopFrame(fbRun, frameSize);
  }

  if (!first || !last) {
    return { checked: false, seamless: false, mad: null, message: 'Failed to decode loop seam frames' };
  }
  return computeLoopMad(first, last, maxMad, frameSize);
}
