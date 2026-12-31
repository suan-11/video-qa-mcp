// @ts-check
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { analyzeHookBuffers, computeCoarseMotionStats, HOOK_H, HOOK_W, runHookProbeAsync } from '../src/lib/hook-probe.mjs';

const FPS = 30;
const FRAME_BYTES = HOOK_W * HOOK_H * 3;

function fillRgb(buf, frameIdx, r, g, b) {
  const base = frameIdx * FRAME_BYTES;
  for (let p = 0; p < HOOK_W * HOOK_H; p++) {
    buf[base + p * 3] = r;
    buf[base + p * 3 + 1] = g;
    buf[base + p * 3 + 2] = b;
  }
}

function drawRect(buf, frameIdx, x0, y0, x1, y1, r, g, b) {
  const base = frameIdx * FRAME_BYTES;
  for (let y = Math.max(0, y0); y < Math.min(HOOK_H, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(HOOK_W, x1); x++) {
      const off = base + (y * HOOK_W + x) * 3;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
    }
  }
}

export async function run() {
  assert.deepEqual(computeCoarseMotionStats(Buffer.from([0, 0, 2, 4, 12, 14, 99]), 2, 1),
    { frames: 3, mean: 6.5, p50: 10, p75: 10, p90: 10 });
  assert.equal(computeCoarseMotionStats(Buffer.alloc(0)).frames, 0);
  assert.equal(computeCoarseMotionStats(Buffer.alloc(2), 2, 1).frames, 1);
  const totalFrames = 96; // 3.2s @ 30fps

  // 1. Dark centered text card for 2.0s + black flash at 2.1-2.5s -> triggers text_card, late_payoff, black_flash, dim_open
  const cardBuf = Buffer.alloc(totalFrames * FRAME_BYTES);
  for (let i = 0; i < totalFrames; i++) {
    if (i >= 63 && i < 75) {
      fillRgb(cardBuf, i, 2, 2, 2); // black flash 2.1-2.5s
    } else {
      fillRgb(cardBuf, i, 14, 15, 18); // dark neutral background
      // Small centered text strip (~4% area inside middle 20..80% band)
      drawRect(cardBuf, i, 45, 41, 115, 49, 235, 235, 235);
    }
  }
  const loudAudio = new Float32Array(8000);
  for (let i = 0; i < loudAudio.length; i++) loudAudio[i] = 0.25 * Math.sin(2 * Math.PI * 220 * (i / 8000));

  const cardRes = analyzeHookBuffers(cardBuf, {
    fps: FPS,
    coarseStats: { p75: 5.0 },
    hasAudio: true,
    audioSamples: loudAudio,
  });
  assert.equal(cardRes.ok, true);
  assert.ok(cardRes.findings.some((f) => f.code === 'hook.text_card'), 'Expected hook.text_card');
  assert.ok(cardRes.findings.some((f) => f.code === 'hook.late_payoff'), 'Expected hook.late_payoff');
  assert.ok(cardRes.findings.some((f) => f.code === 'hook.black_flash'), 'Expected hook.black_flash');
  assert.ok(cardRes.findings.some((f) => f.code === 'hook.dim_open'), 'Expected hook.dim_open');
  assert.ok(!cardRes.findings.some((f) => f.code === 'hook.silent_open'), 'Audible audio should not flag silent_open');
  assert.ok(cardRes.metrics.hookScore < 60, `Bad hook score should be < 60, got ${cardRes.metrics.hookScore}`);

  // 2. Immediate vibrant motion from frame 0 + audible audio -> clean hook, 0 reflex findings
  const punchyBuf = Buffer.alloc(totalFrames * FRAME_BYTES);
  for (let i = 0; i < totalFrames; i++) {
    fillRgb(punchyBuf, i, 40, 80, 140);
    // Moving large colorful hero object sweeping across the frame immediately
    const x0 = (i * 4) % 100;
    drawRect(punchyBuf, i, x0, 10, x0 + 55, 78, 255, 140, 30);
  }
  const punchyRes = analyzeHookBuffers(punchyBuf, {
    fps: FPS,
    coarseStats: { p75: 6.0 },
    hasAudio: true,
    audioSamples: loudAudio,
  });
  assert.equal(punchyRes.ok, true);
  assert.equal(punchyRes.findings.length, 0, `Expected 0 findings on punchy opening, got ${JSON.stringify(punchyRes.findings)}`);
  assert.ok(punchyRes.metrics.firstPayoffSec !== null && punchyRes.metrics.firstPayoffSec <= 0.4);
  assert.equal(punchyRes.metrics.hookScore, 100);

  // 3. Silent 0..0.5s audio with sound starting at 0.5s -> triggers hook.silent_open & reports firstSoundSec
  const delayedAudio = new Float32Array(8000);
  for (let i = 4000; i < 8000; i++) delayedAudio[i] = 0.25 * Math.sin(2 * Math.PI * 330 * (i / 8000));
  const silentRes = analyzeHookBuffers(punchyBuf, {
    fps: FPS,
    coarseStats: { p75: 5.0 },
    hasAudio: true,
    audioSamples: delayedAudio,
  });
  assert.ok(silentRes.findings.some((f) => f.code === 'hook.silent_open'), 'Expected hook.silent_open');
  assert.ok(silentRes.metrics.firstSoundSec !== null && silentRes.metrics.firstSoundSec >= 0.45);

  // 4. Short 0..0.3s opening fade-in black must NOT trigger hook.black_flash
  const fadeRes = analyzeHookBuffers(punchyBuf, {
    fps: FPS,
    coarseStats: { p75: 5.0 },
    hasAudio: true,
    audioSamples: loudAudio,
    blackIntervals: [{ start: 0, end: 0.3, duration: 0.3 }],
    freezeIntervals: [],
  });
  assert.ok(!fadeRes.findings.some((f) => f.code === 'hook.black_flash'), 'Short 0-0.3s fade-in should not trigger hook.black_flash');

  // 5. Opening legibility findings (small text + text overload) deduct hookScore and emit reflex codes
  const crowdedRes = analyzeHookBuffers(punchyBuf, {
    fps: FPS,
    coarseStats: { p75: 5.0 },
    hasAudio: true,
    audioSamples: loudAudio,
    legibility: {
      sampledFrames: 9,
      raster: '960x540',
      minTextPct: 2.5,
      maxTextLines: 14,
      maxTextLinesAt: 1.0,
      smallTextLines: 11,
      smallTextAt: 0.667,
      minLineHeightPct: 1.3,
      smallLineBoxes: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.013, heightPct: 1.3 }],
      perFrame: [],
    },
  });
  assert.ok(crowdedRes.findings.some((f) => f.code === 'hook.small_text'), 'Expected hook.small_text');
  assert.ok(crowdedRes.findings.some((f) => f.code === 'hook.text_overload'), 'Expected hook.text_overload');
  assert.ok(crowdedRes.metrics.hookScore <= 80, `Expected legibility deductions, got ${crowdedRes.metrics.hookScore}`);

  // 6. Real human-feedback regression fixture (v0.5.0 promo 0-3s): must catch tiny/overloaded opening text
  const promoFixture = fileURLToPath(new URL('./fixtures/promo-v050-opening.mp4', import.meta.url));
  const fixtureRes = await runHookProbeAsync(promoFixture);
  assert.equal(fixtureRes.status, 'OK');
  assert.ok(fixtureRes.findings.some((f) => f.code === 'hook.small_text'), 'v0.5.0 promo opening must trigger hook.small_text');
  assert.ok(fixtureRes.findings.some((f) => f.code === 'hook.text_overload'), 'v0.5.0 promo opening must trigger hook.text_overload');
  assert.ok(fixtureRes.metrics.legibility && fixtureRes.metrics.legibility.smallTextLines >= 4);
}
