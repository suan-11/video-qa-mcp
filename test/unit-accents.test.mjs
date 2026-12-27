// @ts-check
import assert from 'node:assert/strict';
import {
  ACCENT_H,
  ACCENT_W,
  checkDropHit,
  computeDownbeatRatio,
  createAccentAnalyzer,
  detectVisualAccents,
  scoreAccentAlignment,
} from '../src/lib/accent-probe.mjs';

/**
 * Build a synthetic grayscale video buffer with white flashes at specified frame indices.
 * @param {number} totalFrames
 * @param {Array<{ frame: number, level?: number }>} flashes
 */
function makeFlashGrayBuf(totalFrames, flashes) {
  const frameSize = ACCENT_W * ACCENT_H;
  const buf = Buffer.alloc(totalFrames * frameSize, 20);
  const flashMap = new Map(flashes.map((f) => [f.frame, f.level ?? 220]));
  for (let i = 0; i < totalFrames; i++) {
    const lvl = flashMap.get(i);
    if (lvl !== undefined) {
      buf.fill(lvl, i * frameSize, (i + 1) * frameSize);
    }
  }
  return buf;
}

export async function run() {
  const flashes = makeFlashGrayBuf(72, [{ frame: 13 }, { frame: 58 }]);
  const streamed = createAccentAnalyzer(24);
  for (let i = 0; i < flashes.length; i += 16381) streamed.write(flashes.subarray(i, i + 16381));
  const result = streamed.finish();
  assert.deepEqual(result.accents.map(a => a.frame), [13, 58]);
  assert.deepEqual(result, detectVisualAccents(flashes, 24));

  const fps = 30;
  const grid = { bpm: 120, period: 0.5, phase: 0.0 }; // beats at 0.0, 0.5, 1.0, 1.5, 2.0, 2.5, 3.0s

  // 1. On-beat flashes (frames 15, 30, 45, 60, 75 = 0.5, 1.0, 1.5, 2.0, 2.5s) -> passes alignment
  const onBeatBuf = makeFlashGrayBuf(95, [
    { frame: 15, level: 220 },
    { frame: 30, level: 220 },
    { frame: 45, level: 220 },
    { frame: 60, level: 220 },
    { frame: 75, level: 250 },
  ]);
  const onDet = detectVisualAccents(onBeatBuf, fps);
  assert.equal(onDet.accents.length, 5, `Expected 5 on-beat accents, got ${onDet.accents.length}`);
  const onScore = scoreAccentAlignment(onDet.accents, grid, { toleranceMs: 35, fps });
  assert.equal(onScore.onBeatRatio, 1, `Expected 100% on-beat accents, got ${onScore.onBeatRatio}`);
  assert.ok(onScore.medianOffsetMs <= 5, `Expected median <= 5ms, got ${onScore.medianOffsetMs}`);

  // 2. Off-beat flashes shifted by +150ms (+4.5 -> +5 frames = 167ms) -> fails alignment
  const offBeatBuf = makeFlashGrayBuf(95, [
    { frame: 20, level: 220 },
    { frame: 35, level: 220 },
    { frame: 50, level: 220 },
    { frame: 65, level: 220 },
    { frame: 80, level: 220 },
  ]);
  const offDet = detectVisualAccents(offBeatBuf, fps);
  assert.equal(offDet.accents.length, 5);
  const offScore = scoreAccentAlignment(offDet.accents, grid, { toleranceMs: 35, fps });
  assert.equal(offScore.onBeatRatio, 0);
  assert.ok(offScore.medianOffsetMs >= 140, `Expected median >= 140ms, got ${offScore.medianOffsetMs}`);
  assert.equal(offScore.worstAccents[0].shiftFrames, -5, 'shiftFrames should guide shifting back by 5 frames');

  // 3. Drop hit detection: strongest flash at drop (2.5s) hits; drop at 4.0s misses
  const hitDrop = checkDropHit(onDet.accents, { t: 2.5, frame: 75, bar: 1, energyJump: 2.0 }, 0.5);
  assert.equal(hitDrop.checked, true);
  assert.equal(hitDrop.hit, true);

  const missDrop = checkDropHit(onDet.accents, { t: 4.5, frame: 135, bar: 2, energyJump: 2.0 }, 0.5);
  assert.equal(missDrop.checked, true);
  assert.equal(missDrop.hit, false);

  // 4. Downbeat ratio
  const bars = [{ t: 0.0 }, { t: 2.0 }, { t: 4.0 }, { t: 6.0 }];
  const dbGood = computeDownbeatRatio([2.0, 4.01, 6.0], bars, 35);
  assert.equal(dbGood?.onDownbeatRatio, 1);
  const dbBad = computeDownbeatRatio([0.5, 1.5, 2.5, 3.5], bars, 35);
  assert.equal(dbBad?.onDownbeatRatio, 0);
}
