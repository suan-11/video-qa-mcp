// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatchToolCall } from '../src/mcp-server.mjs';
import { extractVisualAccentsAsync } from '../src/lib/accent-probe.mjs';
import { runAttentionProbeAsync } from '../src/lib/attention-probe.mjs';
import { runHookProbeAsync } from '../src/lib/hook-probe.mjs';
import {
  analyzeMotionBuffer, analyzeSafeZones, FRAME_H, FRAME_W, PLATFORM_SAFE_ZONES,
  resolveSafeZoneProfile, runMotionProbes, runMotionProbesAsync,
} from '../src/lib/motion-probes.mjs';
import {
  estimateCircularPhase, extractBassOnsets, fitBeatGrid, parseScdetCuts,
  runRhythmProbe, runRhythmProbeAsync, scoreBeatAlignment,
} from '../src/lib/rhythm-probe.mjs';
import {
  assessExpectations, checkLoopSeam, checkLoopSeamAsync, classifyMediaFindings,
  parseDetectIntervals, parseFrameRate, parseLoudnormJson, probeMediaInfo, probeMediaInfoAsync,
  scanMediaFile, scanVideoFullAsync,
} from '../src/lib/media-scan.mjs';

async function checkRawVideoStreams() {
  const dir = mkdtempSync(path.join(tmpdir(), 'vqa stream '));
  const fake = path.join(dir, 'media.mjs');
  const cmd = `"${process.execPath}" "${fake}"`;
  const oldProbe = process.env.VIDEO_QA_FFPROBE;
  const oldDecoder = process.env.VIDEO_QA_FFMPEG;
  try {
    // Exit successfully even with a partial last frame. The first write always
    // splits a frame, and the loop check requests a different resolution.
    writeFileSync(fake, `
      const [mode, ...args] = process.argv.slice(2);
      if (args.includes('-show_streams')) {
        if (mode === 'slow') await new Promise(resolve => setTimeout(resolve, 1200));
        if (mode === 'attached-only') {
          console.log(JSON.stringify({ streams: [
            { codec_type: 'video', width: 500, height: 500, avg_frame_rate: '90000/1', disposition: { attached_pic: 1 } },
            { codec_type: 'audio', duration: 10 },
          ], format: { duration: '10.0' } }));
        } else if (mode === 'attached-plus-video') {
          console.log(JSON.stringify({ streams: [
            { codec_type: 'video', width: 500, height: 500, avg_frame_rate: '90000/1', disposition: { attached_pic: 1 } },
            { codec_type: 'video', width: 1920, height: 1080, duration: 8, avg_frame_rate: '30/1', disposition: { attached_pic: 0 } },
            { codec_type: 'audio', duration: 10 },
          ], format: { duration: '10.0' } }));
        } else {
          const video = { codec_type: 'video', width: 640, height: 360, duration: 2, avg_frame_rate: '8/1' };
          console.log(JSON.stringify({streams: mode === 'slow' ? [] : [video]}));
        }
      } else if (mode.startsWith('tail-')) {
        const filter = args[args.indexOf('-vf') + 1];
        if (filter.includes('scdet')) process.exit(1);
        const [, w, h] = /scale=([0-9]+):([0-9]+)/.exec(filter);
        const rgb = filter.includes('rgb24');
        const legibility = filter.includes('flags=area');
        if (legibility && mode === 'tail-empty') process.exit(0);
        if (legibility && mode === 'tail-failed') process.exit(1);
        const extra = mode === (rgb ? 'tail-rgb' : legibility ? 'tail-legibility' : 'tail-gray') ? 1 : 0;
        const data = Buffer.alloc(16 * w * h * (rgb ? 3 : 1) + extra);
        process.stdout.write(data.subarray(0, 17));
        process.stdout.write(data.subarray(17));
      } else {
        const size = args.includes('scale=160:90') ? 160 * 90 : ${FRAME_W * FRAME_H};
        const count = args.includes('-vframes') ? 1 : 16;
        const extra = mode === 'partial' && count > 1 ? 1 : 0;
        const data = Buffer.alloc(count * size + extra);
        for (let i = 0; i < count; i++) data.fill(i * 15, i * size, (i + 1) * size);
        process.stdout.write(data.subarray(0, 17));
        setTimeout(() => process.stdout.write(data.subarray(17)), 10);
      }
    `);
    process.env.VIDEO_QA_FFPROBE = cmd + ' probe';
    for (const mode of ['tail-none', 'tail-rgb', 'tail-gray']) {
      process.env.VIDEO_QA_FFMPEG = cmd + ' ' + mode;
      const [hook, attention, accents, rhythm] = await Promise.all([
        runHookProbeAsync(fake), runAttentionProbeAsync(fake),
        extractVisualAccentsAsync(fake), runRhythmProbeAsync(fake),
      ]);
      const corrupt = result => result.findings.some(f => f.code === 'decode.corrupt');
      const failedCuts = result => /decode video for cut detection/.test(result.reason);
      assert.equal(corrupt(hook), mode !== 'tail-none', 'hook ' + mode);
      assert.equal(corrupt(attention), mode === 'tail-rgb', 'attention ' + mode);
      assert.equal(Boolean(accents.error), mode === 'tail-gray', 'accents ' + mode);
      assert.equal(failedCuts(rhythm), mode === 'tail-gray', 'async cuts ' + mode);
      assert.equal(failedCuts(runRhythmProbe(fake)), mode === 'tail-gray', 'sync cuts ' + mode);
    }
    // Only the high-resolution text stream fails. Both motion streams are complete.
    for (const mode of ['tail-legibility', 'tail-empty', 'tail-failed']) {
      process.env.VIDEO_QA_FFMPEG = cmd + ' ' + mode;
      const hook = await runHookProbeAsync(fake);
      assert.equal(hook.status, 'ERROR', mode);
      assert.equal(hook.metrics, null);
      assert.ok(hook.findings.some(f => f.code === 'decode.corrupt' && /legibility/.test(f.message)));
    }
    for (const partial of [false, true]) {
      process.env.VIDEO_QA_FFMPEG = cmd + (partial ? ' partial' : ' complete');
      const size = FRAME_W * FRAME_H;
      const raw = Buffer.alloc(16 * size + Number(partial));
      for (let i = 0; i < 16; i++) raw.fill(i * 15, i * size, (i + 1) * size);
      const motion = analyzeMotionBuffer(raw);
      const zones = analyzeSafeZones(raw, { profile: 'landscape' });
      assert.equal(motion.ok, !partial);
      assert.equal(zones.checked, !partial);
      assert.deepEqual(runMotionProbes(fake), motion);
      assert.deepEqual(await runMotionProbesAsync(fake), motion);
      const full = await scanVideoFullAsync(fake, { safeZone: 'auto' });
      assert.equal(full.scan.decode.ok, !partial);
      assert.equal(full.motion.ok, !partial);
      if (partial) {
        assert.equal(motion.reason, 'FFMPEG_DECODE_FAILED');
        assert.equal(motion.metrics, null);
        assert.match(full.scan.decode.error, /incomplete.*frame/i);
        assert.ok(classifyMediaFindings(full.scan).some(f => f.code === 'decode.corrupt'));
        assert.equal(full.safeZone, null);
      } else {
        assert.equal(motion.frames, 16);
        assert.equal(motion.metrics.meanFrameDiff, 30);
        assert.deepEqual(full.motion, motion);
        assert.deepEqual(full.safeZone, zones);
      }
      const loop = checkLoopSeam(fake);
      assert.equal(loop.checked, !partial);
      assert.equal(loop.mad, partial ? null : 225);
      assert.deepEqual(await checkLoopSeamAsync(fake, 2, full.info), loop);
    }

    // Attached album art must be ignored when selecting the video stream.
    process.env.VIDEO_QA_FFPROBE = cmd + ' attached-only';
    const artOnly = probeMediaInfo(fake);
    assert.equal(artOnly.hasVideo, false);
    assert.equal(artOnly.width, null);
    assert.equal(artOnly.height, null);
    assert.equal(artOnly.fps, 0);
    assert.equal(artOnly.hasAudio, true);

    process.env.VIDEO_QA_FFPROBE = cmd + ' attached-plus-video';
    const withArt = await probeMediaInfoAsync(fake);
    assert.equal(withArt.hasVideo, true);
    assert.equal(withArt.width, 1920);
    assert.equal(withArt.height, 1080);
    assert.equal(withArt.fps, 30);
    assert.equal(withArt.videoDuration, 8);
    assert.equal(withArt.duration, 10);

    // Slow probe reports no streams, so no subsequent FFmpeg timeout can mask a missed deadline.
    process.env.VIDEO_QA_FFPROBE = cmd + ' slow';
    const opts = { timeoutMs: 100, decode: false };
    assert.throws(() => scanMediaFile(fake, opts), /ETIMEDOUT/);
    await assert.rejects(scanVideoFullAsync(fake, opts), /ETIMEDOUT/);
    await assert.rejects(scanVideoFullAsync(fake, { signal: AbortSignal.abort() }), /ABORT_ERR/);
    await assert.rejects(runMotionProbesAsync(fake, { signal: AbortSignal.abort() }), /ABORT_ERR/);
  } finally {
    if (oldProbe === undefined) delete process.env.VIDEO_QA_FFPROBE;
    else process.env.VIDEO_QA_FFPROBE = oldProbe;
    if (oldDecoder === undefined) delete process.env.VIDEO_QA_FFMPEG;
    else process.env.VIDEO_QA_FFMPEG = oldDecoder;
    rmSync(fake, { force: true });
    rmdirSync(dir);
  }
}

export async function run() {
  for (const [name, args, pattern] of /** @type {Array<[string, object, RegExp]>} */ ([
    ['qa_rhythm', { media_path: 'unused', events: 'cut' }, /events.*cuts.*accents.*both/],
    ['qa_rhythm', { media_path: 'unused', events: '' }, /events/],
    ['qa_rhythm', { media_path: 'unused', cuts: [1, NaN] }, /cuts/],
    ['qa_rhythm', { media_path: 'unused', tolerance_ms: -3 }, /tolerance_ms/],
    ['beat_map', { media_path: 'unused', bpm: Infinity }, /bpm/],
    ['qa_facts', { facts_path: 'unused', target_paths: [] }, /target_paths/],
    ['qa_attention', { video_path: 'unused', strict: 'false' }, /strict/],
    ['qa_video', { video_path: 'unused', platform: 'typo' }, /platform/],
  ])) {
    await assert.rejects(dispatchToolCall(name, args), pattern);
  }
  // 1. Motion probes: static 5s video at 8fps -> 40 frames
  const fs = FRAME_W * FRAME_H;
  assert.equal(analyzeMotionBuffer(new Uint8Array(15 * fs)).reason, 'INSUFFICIENT_FRAMES');
  assert.equal(analyzeSafeZones(new Uint8Array(fs)).checked, true);
  assert.equal(analyzeSafeZones(new Uint8Array(0)).reason, 'INSUFFICIENT_FRAMES');
  await checkRawVideoStreams();
  const staticBuf = new Uint8Array(40 * fs);
  staticBuf.fill(100);
  const staticOut = analyzeMotionBuffer(staticBuf);
  assert.equal(staticOut.ok, true);
  assert.ok(staticOut.metrics.staticSpanSec >= 4.0);
  assert.ok(staticOut.findings.some((f) => f.code === 'density.static_span'));

  // 2. Motion probes: noisy full-screen flicker -> crowded_area
  const noisyBuf = new Uint8Array(24 * fs);
  for (let f = 0; f < 24; f++) {
    noisyBuf.fill(f % 2 === 0 ? 20 : 220, f * fs, (f + 1) * fs);
  }
  const noisyOut = analyzeMotionBuffer(noisyBuf);
  assert.equal(noisyOut.ok, true);
  assert.ok(noisyOut.metrics.medianAreaShare > 0.33);
  assert.ok(noisyOut.findings.some((f) => f.code === 'motion.crowded_area'));

  // 3. Rhythm probe: synthetic 120 BPM (0.5s period) kick pulses over 10s at 8kHz
  const sr = 8000;
  const pcm = new Float32Array(sr * 10);
  for (let beat = 0; beat < 20; beat++) {
    const start = Math.round((0.1 + beat * 0.5) * sr);
    for (let k = 0; k < 400 && start + k < pcm.length; k++) {
      pcm[start + k] = Math.sin((2 * Math.PI * 60 * k) / sr) * Math.exp(-k / 120);
    }
  }
  const onsets = extractBassOnsets(pcm);
  const grid = fitBeatGrid(onsets);
  assert.ok(grid, 'Beat grid should fit synthetic 120 BPM pulses');
  assert.ok(Math.abs(grid.bpm - 120) < 2.0, `Expected ~120 BPM, got ${grid.bpm}`);

  const aligned = scoreBeatAlignment([1.1, 2.1, 3.6, 5.1], grid, 35);
  assert.ok(aligned.medianOffsetMs <= 35, `Expected median <= 35ms, got ${aligned.medianOffsetMs}`);

  // 3b. fitBeatGrid must return null on non-periodic uniform white noise
  let wnSeed = 123456;
  const wnPcm = new Float32Array(sr * 10);
  for (let i = 0; i < wnPcm.length; i++) {
    wnSeed = (Math.imul(wnSeed, 1664525) + 1013904223) >>> 0;
    wnPcm[i] = (wnSeed / 2147483648) - 1;
  }
  assert.equal(fitBeatGrid(extractBassOnsets(wnPcm)), null, 'White noise must not fit a beat grid');

  // 4. Media scan helpers: unclosed blackdetect interval & NOT_CHECKED polarity
  const intervals = parseDetectIntervals('[blackdetect] black_start:4.5\n', 'black');
  assert.equal(intervals.length, 1);
  assert.equal(intervals[0].end, null);

  const exp = assessExpectations({ width: 1920, height: 1080, fps: 60, duration: 10, hasAudio: true }, {});
  assert.equal(exp.specs.length, 4);
  assert.ok(exp.specs.every((s) => s.status === 'NOT_CHECKED'));

  const ln = parseLoudnormJson('noise\n{\n"input_i": "-14.20",\n"input_tp": "-1.50",\n"input_lra": "4.20"\n}\n');
  assert.equal(ln.input_i, '-14.20');

  // 5. Black interval classification: fade-in vs extended opening vs full black vs short-video mid-black
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 8, black: [{ start: 0, end: 0.4, duration: 0.4 }] })[0].code,
    'black.fade_in',
  );
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 8, black: [{ start: 0, end: 2.5, duration: 2.5 }] })[0].code,
    'black.mid_film',
  );
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 10, black: [{ start: 0, end: 10, duration: 10 }] })[0].code,
    'black.mid_film',
  );
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 1.5, black: [{ start: 0.6, end: 0.9, duration: 0.3 }] })[0].code,
    'black.mid_film',
  );
  // 1.4s closing fade-out (within default maxFadeOut=1.5s) must classify as black.fade_out, not black.mid_film
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 10, black: [{ start: 8.6, end: 10, duration: 1.4 }] })[0].code,
    'black.fade_out',
  );
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 10, black: [{ start: 8.2, end: 10, duration: 1.8 }] })[0].code,
    'black.mid_film',
  );
  // Unclosed freeze intervals must close at videoDuration (not a longer container audio tail)
  assert.deepEqual(
    classifyMediaFindings({ hasVideo: true, duration: 15, videoDuration: 10, freeze: [{ start: 8.0, end: null, duration: null }] }),
    [],
  );
  assert.equal(
    classifyMediaFindings({ hasVideo: true, duration: 15, videoDuration: 10, freeze: [{ start: 6.5, end: null, duration: null }] })[0].code,
    'freeze.long_hold',
  );
  // Digital silence (-Infinity peakDb and -Infinity loudnorm input_i) must emit audio.silent and loudness findings
  const silentDefault = classifyMediaFindings({
    hasVideo: true,
    hasAudio: true,
    duration: 10,
    audio: { meanDb: -Infinity, peakDb: -Infinity },
    loudness: { i: -Infinity, tp: -Infinity, lra: 0, target: { i: -14, tp: -1, lra: 11 } },
  });
  assert.ok(silentDefault.some((f) => f.code === 'audio.silent'), `Expected audio.silent for -Infinity peakDb: ${JSON.stringify(silentDefault)}`);
  assert.ok(silentDefault.some((f) => f.code === 'audio.loudness_offset'), `Expected audio.loudness_offset for -Infinity LUFS: ${JSON.stringify(silentDefault)}`);
  const silentTiktok = classifyMediaFindings({
    hasVideo: true,
    hasAudio: true,
    duration: 10,
    audio: { meanDb: -Infinity, peakDb: -Infinity },
    loudness: { i: -Infinity, tp: -Infinity, lra: 0, target: { i: -14, tp: -1, lra: 11 } },
  }, { platform: 'tiktok' });
  assert.ok(silentTiktok.some((f) => f.code === 'audio.silent'));
  assert.ok(silentTiktok.some((f) => f.code === 'audio.loudness_too_quiet'));
  assert.deepEqual(
    classifyMediaFindings({
      hasVideo: true,
      hasAudio: false,
      duration: 10,
      audio: { meanDb: -Infinity, peakDb: -Infinity },
      loudness: { i: -Infinity, tp: -Infinity, lra: 0, target: { i: -14, tp: -1, lra: 11 } },
    }),
    [],
  );

  // 6. Frame rate 0/0 fallback & scdet / circular phase
  assert.equal(parseFrameRate('0/0'), 0);
  assert.equal(parseFrameRate('60000/1001').toFixed(2), '59.94');

  const scuts = parseScdetCuts(
    '[scdet] lavfi.scd.score: 48.4, lavfi.scd.time: 0.483\n[scdet] lavfi.scd.score: 32.1, lavfi.scd.time: 0.967\n',
  );
  assert.deepEqual(scuts.map((c) => c.t), [0.483, 0.967]);

  const phase = estimateCircularPhase([0.02, 0.5, 1.0, 1.5, 2.0, 2.5], 0.5);
  assert.ok(phase < 0.03 || phase > 0.47, `Expected circular phase near 0, got ${phase}`);

  // 7. Safe-zone probe: portrait 9:16 clean vs bottom 20% intrusion
  const cleanPortrait = analyzeSafeZones(staticBuf, { profile: 'portrait' });
  assert.equal(cleanPortrait.findings.length, 0);

  const intrudedBuf = new Uint8Array(24 * fs);
  intrudedBuf.fill(20);
  // Draw high-contrast striped bar in bottom 15% of frame (y >= 0.85 * FRAME_H)
  for (let f = 0; f < 24; f++) {
    const base = f * fs;
    for (let y = Math.round(0.85 * FRAME_H); y < FRAME_H; y++) {
      for (let x = 0; x < FRAME_W; x++) {
        intrudedBuf[base + y * FRAME_W + x] = x % 2 === 0 ? 240 : 20;
      }
    }
  }
  const intrudedOut = analyzeSafeZones(intrudedBuf, { profile: 'portrait' });
  assert.ok(intrudedOut.findings.some((f) => f.code === 'layout.safe_zone_intrusion'));
  assert.equal(intrudedOut.zones.bottom.intruded, true);

  // 7. Platform safe-zone presets override mode='none' and check platform-specific regions
  assert.ok(PLATFORM_SAFE_ZONES.tiktok && PLATFORM_SAFE_ZONES.youtube && PLATFORM_SAFE_ZONES.bilibili);
  assert.equal(resolveSafeZoneProfile('none', 1080, 1920, 'tiktok'), 'tiktok');
  const ytOut = analyzeSafeZones(intrudedBuf, { profile: 'youtube' });
  assert.equal(ytOut.profile, 'youtube');
  assert.equal(ytOut.zones.bottom.intruded, true);
  assert.equal(ytOut.zones.bottom_right.intruded, true);
}
