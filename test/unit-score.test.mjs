// @ts-check
import assert from 'node:assert/strict';
import { measureAttention, reduceAttentionFrame } from '../src/lib/attention-pixels.mjs';
import { evaluateAttentionRhythm } from '../src/lib/attention-rhythm.mjs';
import { scoreAttention } from '../src/lib/score.mjs';

export async function run() {
  const duration = 16;
  const events = ['pressure', 'hold', 'release', 'residue'].map((role, i) => ({
    start: i * 4, end: (i + 1) * 4, role, intensity: i + 1, info_density: i + 1,
  }));
  const base = { duration, events, samples: Array.from({ length: 64 }, (_, i) => ({
    t: i / 4, strength: 8, concentration: 0,
  })) };
  for (const profile of ['bit', 'aigen']) {
    const layout = evaluateAttentionRhythm({ ...base, profile });
    const samples = layout.series.map(({ t, target }, i) => {
      const focus = { x: 0.25, y: 0.25, w: 0.5, h: 0.5 };
      const concentration = 0.2;
      const energy = (target - 0.25 * concentration) / 0.75;
      return { t, concentration, strength: 8 * energy / (1 - energy), focusShare: 0.65,
        focus, hotspot: { x: i % 2 ? 0.56 : 0.5, y: 0.5 } };
    });
    const scored = scoreAttention({ ...base, profile, samples });
    assert.equal(scored.rhythmScore.score, 100);
    assert.equal(scored.rhythmScore.status, 'observed');
    assert.equal(scored.rhythmScore.hook.status, 'observed');
    assert.equal(scored.rhythmScore.waves.length, 1);
    assert.equal(scored.focus.status, 'observed');
    assert.ok(Math.abs(scored.focus.meanFq - 0.825) < 1e-9);
    assert.ok(scored.complexity.score > 0 && scored.repetition.score > 0);
  }
  const missing = scoreAttention({ duration: 8, events: [], samples: [] });
  assert.equal(missing.rhythmScore.status, 'unmeasured');
  assert.equal(missing.complexity, null);
  assert.equal(missing.focus.status, 'unmeasured');

  const pixels = Buffer.alloc(32 * 18 * 4, 255);
  const frame = reduceAttentionFrame(pixels, 32, 18);
  assert.equal(measureAttention(frame).concentration, null);
}
