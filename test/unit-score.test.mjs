// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureAttention, reduceAttentionFrame } from '../src/lib/attention-pixels.mjs';
import { evaluateAttentionRhythm } from '../src/lib/attention-rhythm.mjs';
import { sequenceRepetition } from '../src/lib/rhythm-complexity.mjs';
import { runAttentionScore, scoreAttention } from '../src/lib/score.mjs';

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
    await checkEventsOverride({ ...base, profile, samples });
  }
  const missing = scoreAttention({ duration: 8, events: [], samples: [] });
  assert.equal(missing.rhythmScore.status, 'unmeasured');
  assert.equal(missing.complexity, null);
  assert.equal(missing.focus.status, 'unmeasured');

  const pixels = Buffer.alloc(32 * 18 * 4, 255);
  const frame = reduceAttentionFrame(pixels, 32, 18);
  assert.equal(measureAttention(frame).concentration, null);

  // Constant block sequences (length >= 2) are 100% repetitive, whereas strictly linear ramps are not cyclic.
  const constBlock = { intensity: 2, info_density: 2 };
  assert.equal(sequenceRepetition([constBlock, constBlock, constBlock, constBlock]), 1);
  assert.equal(sequenceRepetition([constBlock, constBlock]), 1);
  assert.equal(sequenceRepetition([constBlock]), 0);
  assert.equal(sequenceRepetition(events), 0);
  const cyclic = [1, 3, 1, 3, 1, 3].map((v) => ({ intensity: v, info_density: 1 }));
  assert.ok(sequenceRepetition(cyclic) > 0.7, `Expected cyclic sequenceRepetition > 0.7, got ${sequenceRepetition(cyclic)}`);
}

async function checkEventsOverride(report) {
  const dir = await mkdtemp(join(tmpdir(), 'vqa-score-'));
  try {
    const input_path = join(dir, 'attention.json');
    const events_path = join(dir, 'rhythm.json');
    await writeFile(input_path, JSON.stringify(report));
    const args = { input_path, strict: true };
    assert.equal((await runAttentionScore(args)).ok, true);
    await writeFile(events_path, 'null');
    await assert.rejects(runAttentionScore({ ...args, events_path }), /Expected a rhythm block array/);
    await writeFile(events_path, '[]');
    assert.equal((await runAttentionScore({ ...args, events_path })).ok, false);
    await writeFile(events_path, JSON.stringify({ blocks: report.events }));
    assert.equal((await runAttentionScore({ ...args, events_path })).ok, true);

    const invalidBox = { x: 0.5, y: 0, w: -1, h: 0.5 };
    for (const change of [
      { focusShare: 3 }, { focusShare: '0.7' }, { hotspot: {} }, { hotspot: { x: 0, y: -1 } },
      { focus: invalidBox }, { focus: false }, { concentration: -1 },
    ]) {
      const samples = [...report.samples];
      samples[1] = { ...samples[1], ...change };
      await writeFile(input_path, JSON.stringify({ ...report, samples }));
      await assert.rejects(runAttentionScore(args), new RegExp(Object.keys(change)[0] + '.*sample 1'));
    }
    const missingFocus = report.samples.map(s => ({ ...s, focus: null, focusShare: null, hotspot: null }));
    await writeFile(input_path, JSON.stringify({ ...report, samples: missingFocus }));
    const partial = await runAttentionScore(args);
    assert.equal(partial.focus.status, 'unmeasured');
    assert.equal(partial.ok, true);
    await writeFile(events_path, JSON.stringify([{ ...report.events[0], focus: false }]));
    await assert.rejects(runAttentionScore({ ...args, events_path }), /focus rectangle.*event 0/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
