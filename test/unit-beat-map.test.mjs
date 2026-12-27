// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BEATS_PROTOCOL, buildBeatMap, gridFromBeatMap, loadBeatMap } from '../src/lib/beat-map.mjs';
import { runRhythmProbe, runRhythmProbeAsync } from '../src/lib/rhythm-probe.mjs';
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
