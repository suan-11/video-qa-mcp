// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { BEATS_PROTOCOL, buildBeatMap, gridFromBeatMap, loadBeatMap } from '../src/lib/beat-map.mjs';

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

    const badFile = path.join(dir, 'bad.json');
    writeFileSync(badFile, JSON.stringify({ protocol: 'wrong/0' }), 'utf8');
    assert.throws(() => loadBeatMap(badFile), /Not a video-qa\.beats\/1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
