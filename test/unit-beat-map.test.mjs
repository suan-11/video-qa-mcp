// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BEATS_PROTOCOL, buildBeatMap, gridFromBeatMap, loadBeatMap } from '../src/lib/beat-map.mjs';
import { extractBassOnsets, fitBeatGrid, runRhythmProbe, runRhythmProbeAsync } from '../src/lib/rhythm-probe.mjs';
import { ffmpegArgv, runAsync } from '../src/lib/proc.mjs';
import { applyWaiversAndSummarize, probePassed } from '../src/lib/tiers.mjs';

const SR = 8000;

/**
 * Synthesize 8kHz mono PCM with 60Hz kick pulses at explicit beat timestamps and amplitudes.
 * @param {number} durationSec
 * @param {Array<{ t: number, amp: number }>} hits
 */
function synthTrack(durationSec, hits) {
  const n = Math.floor(durationSec * SR);
  const samples = new Float32Array(n);
  for (const { t, amp } of hits) {
    const start = Math.floor(t * SR);
    const len = Math.floor(0.11 * SR);
    for (let i = 0; i < len && start + i < n; i++) {
      const dt = i / SR;
      const env = Math.exp(-dt * 24);
      const kick = Math.sin(2 * Math.PI * (70 * Math.exp(-dt * 12) + 45) * dt);
      const click = Math.sin(2 * Math.PI * 1400 * dt) * Math.exp(-dt * 90) * 0.25;
      samples[start + i] += (kick + click) * env * amp;
    }
  }
  return samples;
}

export async function run() {
  // At 100 envelope samples per second this exceeds V8's call argument limit.
  const long = buildBeatMap(new Float32Array(SR * 1800), { bpm: 120 });
  assert.equal(long.status, 'OK');
  assert.equal(long.beats.length, 3600);
  assert.ok(long.bars.every((bar) => Number.isFinite(bar.energy)));

  // 1. 120 BPM with accented beat 1 per bar and energy doubling at bar 8 -> BPM, downbeat, drop, frames
  const period = 0.5;
  const duration = 32.0; // 16 bars of 4 beats
  const hits = [];
  for (let b = 0; b < 64; b++) {
    const t = 0.1 + b * period;
    const bar = Math.floor(b / 4);
    const isDownbeat = b % 4 === 0;
    const baseAmp = bar >= 8 ? 0.9 : 0.3;
    hits.push({ t, amp: isDownbeat ? baseAmp * 1.45 : baseAmp * 0.65 });
  }
  const pcm = synthTrack(duration, hits);
  const map = buildBeatMap(pcm, { fps: 60, beatsPerBar: 4, phraseBars: 8, duration });

  assert.equal(map.status, 'OK');
  assert.equal(map.protocol, BEATS_PROTOCOL);
  assert.ok(Math.abs(map.bpm - 120) <= 1.0, `Expected ~120 BPM, got ${map.bpm}`);
  assert.ok(map.beats.length >= 60, `Expected >= 60 beats, got ${map.beats.length}`);
  assert.ok(map.bars.length >= 14, `Expected >= 14 bars, got ${map.bars.length}`);
  assert.ok(map.phrases.length >= 2, `Expected >= 2 phrases, got ${map.phrases.length}`);

  // Frame numbers must match round(t * fps)
  for (const b of map.beats.slice(0, 10)) {
    assert.equal(b.frame, Math.round(b.t * 60), `Beat frame mismatch at ${b.t}s`);
  }

  // Downbeat should land on the accented beat 1 timestamps (0.1 + 2.0 * bar)
  const firstBar = map.bars[0];
  const barPhaseErr = Math.min(
    Math.abs((firstBar.t - 0.1) % 2.0),
    2.0 - Math.abs((firstBar.t - 0.1) % 2.0),
  );
  assert.ok(barPhaseErr <= 0.08, `Downbeat misaligned from accented beat 1: firstBar=${firstBar.t}s (err=${barPhaseErr}s)`);

  // Drop should be detected around bar 8 (t ~ 16.1s) with energyJump >= 1.5
  assert.ok(map.drop, 'Expected drop to be detected when energy doubles at bar 8');
  assert.ok(Math.abs(map.drop.t - 16.1) <= 2.1, `Drop time ${map.drop.t}s too far from 16.1s`);
  assert.ok(map.drop.energyJump >= 1.5, `Expected energyJump >= 1.5, got ${map.drop.energyJump}`);
  assert.ok(!map.warnings.includes('tempo_drift'), `Steady 120 BPM should not warn tempo_drift: ${map.warnings}`);

  // 2. Tempo drift (>5% tempo shift between halves) must emit warnings: ["tempo_drift"]
  const driftHits = [];
  let t = 0.05;
  while (t < 18.0) {
    driftHits.push({ t, amp: 0.7 });
    t += 60 / 120; // 120 BPM
  }
  while (t < 36.0) {
    driftHits.push({ t, amp: 0.7 });
    t += 60 / 130; // ~8.3% faster
  }
  const driftMap = buildBeatMap(synthTrack(36.0, driftHits), { fps: 30, duration: 36.0 });
  assert.equal(driftMap.status, 'OK');
  assert.ok(driftMap.warnings.includes('tempo_drift'), `Expected tempo_drift warning, got ${JSON.stringify(driftMap.warnings)}`);

  // 2b. Non-rhythmic 10s uniform white noise must flag weak_grid and never fabricate a fitBeatGrid BPM
  for (const seed of [1234567, 7654321, 9876543]) {
    let s = seed;
    const wn = new Float32Array(SR * 10);
    for (let i = 0; i < wn.length; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      wn[i] = (s / 2147483648) - 1;
    }
    const wnMap = buildBeatMap(wn, { fps: 30, duration: 10 });
    assert.equal(wnMap.status, 'OK');
    assert.ok(wnMap.warnings.includes('weak_grid'), `White noise seed ${seed} must emit weak_grid: ${JSON.stringify(wnMap.warnings)}`);
    assert.ok(wnMap.beatSalience < 1.8, `White noise beatSalience must be < 1.8, got ${wnMap.beatSalience}`);
    assert.ok((wnMap.beatPeriodicity ?? 0) < 0.13, `White noise beatPeriodicity must be < 0.13, got ${wnMap.beatPeriodicity}`);
    assert.equal(fitBeatGrid(extractBassOnsets(wn)), null, `fitBeatGrid must return null on white noise seed ${seed}`);
  }

  // Steady pure 440Hz sine tone must not hallucinate a tempo from window-boundary ripple
  const steadySine = new Float32Array(SR * 10);
  for (let i = 0; i < steadySine.length; i++) steadySine[i] = 0.3 * Math.sin(2 * Math.PI * 440 * (i / SR));
  const sineMap = buildBeatMap(steadySine, { fps: 30, duration: 10 });
  assert.equal(sineMap.status, 'INSUFFICIENT_DATA', 'Steady 440Hz sine should not estimate a beat tempo');

  // 2c. Drop detection energy floor: near-silent intro fade-in (bar 0 -> bar 1) must NOT beat the real drop at bar 8
  const fadeHits = [];
  for (let b = 0; b < 64; b++) {
    const bar = Math.floor(b / 4);
    const baseAmp = bar === 0 ? 0.0005 : (bar < 8 ? 0.12 : 0.9);
    fadeHits.push({ t: 0.1 + b * period, amp: b % 4 === 0 ? baseAmp * 1.3 : baseAmp * 0.7 });
  }
  const fadeMap = buildBeatMap(synthTrack(32.0, fadeHits), { fps: 30, duration: 32.0 });
  assert.equal(fadeMap.status, 'OK');
  assert.ok(fadeMap.drop, 'Expected real musical drop at bar 8 to be detected');
  assert.ok(Math.abs(fadeMap.drop.t - 16.1) <= 2.1, `Intro fade-in should not beat real drop at 16.1s: got ${JSON.stringify(fadeMap.drop)}`);
  assert.ok(fadeMap.drop.energyJump >= 1.5, `Expected drop energyJump >= 1.5, got ${fadeMap.drop.energyJump}`);

  // 3. loadBeatMap & gridFromBeatMap roundtrip and error handling
  const dir = mkdtempSync(path.join(tmpdir(), 'vqa-beats-'));
  try {
    const file = path.join(dir, 'beats.json');
    writeFileSync(file, JSON.stringify(map), 'utf8');
    const loaded = loadBeatMap(file);
    assert.equal(loaded.bpm, map.bpm);
    const grid = gridFromBeatMap(loaded, 'beats_file');
    assert.equal(grid.period, loaded.period);
    assert.equal(grid.source, 'beats_file');

    // A legacy grid without status, sections or bars still scores distinct cuts.
    const legacy = { protocol: BEATS_PROTOCOL, bpm: 120, period: 0.5, phase: 0, beats: [{ t: 0 }, { t: 0.5 }, { t: 1 }] };
    writeFileSync(file, JSON.stringify(legacy));
    assert.deepEqual(loadBeatMap(file), legacy);
    const video = path.join(dir, 'tiny.y4m');
    writeFileSync(video, 'YUV4MPEG2 W2 H2 F1:1 Ip A1:1 C420\n' + 'FRAME\n123456'.repeat(2));
    const probe = (cuts) => runRhythmProbeAsync(video, { beatsPath: file, events: 'cuts', cuts });
    const distinct = await probe([0.5, 1]);
    assert.equal(distinct.status, 'OK');
    assert.ok('onBeatCount' in distinct && distinct.onBeatCount === 2);
    for (const cuts of [[], [0.5, 0.5], [null, '', false, 0.5], [1, 2], [3, 4]]) {
      const result = await probe(cuts);
      assert.equal(result.status, 'INSUFFICIENT_DATA', JSON.stringify(cuts));
      assert.equal(probePassed(result.status, applyWaiversAndSummarize(result.findings).tiers, true), false);
    }

    // A cut at EOF has no following frame. Do not count it or later scene starts.
    const timelinePath = path.join(dir, 'scenes.json');
    writeFileSync(timelinePath, JSON.stringify([{ start: 0.5 }, { start: 2 }, { start: 4 }]));
    const timeline = await runRhythmProbeAsync(video, { beatsPath: file, events: 'cuts', timelinePath });
    assert.equal(timeline.status, 'INSUFFICIENT_DATA');
    assert.deepEqual(timeline.cuts, [0.5]);
    const sync = runRhythmProbe(video, { timelinePath });
    assert.ok('cuts' in sync);
    assert.deepEqual(sync.cuts, [0.5]);

    const badFile = path.join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify({ protocol: 'wrong/0' }), 'utf8');
    assert.throws(() => loadBeatMap(badFile), /Not a video-qa\.beats\/1/);
    for (const override of [
      { status: 'INSUFFICIENT_DATA' }, { bpm: -120 }, { period: '0.5' }, { period: loaded.period * 2 },
      { beats: [] }, { beats: [{}] }, { beats: [{ t: 1 }, { t: 0 }] },
      { bars: {} }, { bars: [null] }, { bars: [{ t: null }] }, { bars: [{ t: '2' }] },
      { bars: [{ t: -1 }] }, { bars: [{ t: 2 }, { t: 0 }] }, { bars: [{ t: 2 }, { t: 2 }] },
      { sections: [{ from: 0, to: 4, phase: 'bad' }] },
      { sections: [{ from: 2, to: 1, phase: 0 }] }, { drop: { t: null } },
    ]) {
      writeFileSync(badFile, JSON.stringify({ ...loaded, ...override }));
      assert.throws(() => loadBeatMap(badFile), /beats file/i, JSON.stringify(override));
    }

    // 4. Non-rhythmic embedded audio returns non-failing NO_RHYTHM when not explicitly forced,
    // while explicit --music on non-rhythmic audio still returns INSUFFICIENT_DATA.
    const noiseVideo = path.join(dir, 'white-noise.mp4');
    const noiseWav = path.join(dir, 'white-noise.wav');
    const genNoise = await runAsync([
      ...ffmpegArgv(), '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=24:d=3',
      '-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=24:d=3',
      '-f', 'lavfi', '-i', 'color=c=green:s=160x90:r=24:d=4',
      '-f', 'lavfi', '-i', 'anoisesrc=color=white:r=16000:a=0.25:d=10:seed=42',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map', '[v]', '-map', '3:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', noiseVideo,
    ]);
    assert.equal(genNoise.status, 0, genNoise.stderr);
    const genWav = await runAsync([
      ...ffmpegArgv(), '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'anoisesrc=color=white:r=16000:a=0.25:d=10:seed=42',
      noiseWav,
    ]);
    assert.equal(genWav.status, 0, genWav.stderr);

    const autoRhythm = await runRhythmProbeAsync(noiseVideo, { events: 'cuts' });
    assert.equal(autoRhythm.status, 'NO_RHYTHM', `Expected NO_RHYTHM on white-noise video, got ${JSON.stringify(autoRhythm)}`);
    assert.deepEqual(autoRhythm.findings, []);
    assert.equal(probePassed(autoRhythm.status, applyWaiversAndSummarize(autoRhythm.findings).tiers, true), true);

    const forcedMusic = await runRhythmProbeAsync(noiseVideo, { musicPath: noiseWav, events: 'cuts' });
    assert.equal(forcedMusic.status, 'INSUFFICIENT_DATA', `Explicit musicPath with no beat must stay INSUFFICIENT_DATA, got ${JSON.stringify(forcedMusic)}`);
    assert.equal(probePassed(forcedMusic.status, applyWaiversAndSummarize(forcedMusic.findings).tiers, true), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
