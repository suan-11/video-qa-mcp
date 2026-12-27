// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeCoverBuffer } from '../src/lib/cover-probe.mjs';
import { analyzeVerticalReframe, REFRAME_H, REFRAME_W } from '../src/lib/reframe-probe.mjs';
import { CALIBRATION_PROTOCOL, correlateRetentionWithAttention, loadCalibration, parseRetentionCurve } from '../src/lib/calibrate.mjs';
import { checkRenderJsonTextLegibility } from '../src/lib/external-reports.mjs';
import { analyzeSafeZones, FRAME_H, FRAME_W, PLATFORM_SAFE_ZONES } from '../src/lib/motion-probes.mjs';

function makeRgb(w, h, r, g, b) {
  const buf = Buffer.alloc(w * h * 3);
  for (let p = 0; p < w * h; p++) {
    buf[p * 3] = r;
    buf[p * 3 + 1] = g;
    buf[p * 3 + 2] = b;
  }
  return buf;
}

function drawBoxRgb(buf, w, h, x0, y0, x1, y1, r, g, b) {
  for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
      const p = (y * w + x) * 3;
      buf[p] = r; buf[p + 1] = g; buf[p + 2] = b;
    }
  }
}

export async function run() {
  // 1. Cover probe: flat dark cover -> low_contrast, small_subject, dim_feed
  const w = 240;
  const h = 135;
  const flatDark = makeRgb(w, h, 20, 22, 24);
  const badCover = analyzeCoverBuffer(flatDark, w, h, { origWidth: 1920, origHeight: 1080, title: '短标题' });
  assert.equal(badCover.ok, true);
  assert.ok(badCover.findings.some((f) => f.code === 'cover.low_contrast'));
  assert.ok(badCover.findings.some((f) => f.code === 'cover.small_subject'));
  assert.ok(badCover.findings.some((f) => f.code === 'cover.dim_feed'));
  assert.ok(badCover.findings.some((f) => f.code === 'cover.title_issue'));

  // 2. Cover probe: hero on far-left 10% edge -> crop_cutoff; mismatched opening frame -> hook_mismatch
  const edgeCover = makeRgb(w, h, 30, 35, 50);
  drawBoxRgb(edgeCover, w, h, 0, 15, 28, 120, 255, 200, 30);
  const brightWhiteOpening = makeRgb(160, 90, 240, 240, 240);
  const edgeRes = analyzeCoverBuffer(edgeCover, w, h, {
    origWidth: 1920,
    origHeight: 1080,
    openingFrames: [{ rgb: brightWhiteOpening, w: 160, h: 90, t: 0 }],
  });
  assert.ok(edgeRes.findings.some((f) => f.code === 'cover.crop_cutoff'), 'Expected cover.crop_cutoff when hero is on far-left edge');
  assert.ok(edgeRes.findings.some((f) => f.code === 'cover.hook_mismatch'), 'Expected cover.hook_mismatch vs unrelated opening');

  // Centered punchy cover matching its opening -> clean
  const goodCover = makeRgb(w, h, 35, 70, 130);
  drawBoxRgb(goodCover, w, h, 60, 20, 180, 115, 255, 160, 30);
  const goodOpening = makeRgb(160, 90, 35, 70, 130);
  drawBoxRgb(goodOpening, 160, 90, 40, 14, 120, 76, 255, 160, 30);
  const goodRes = analyzeCoverBuffer(goodCover, w, h, {
    origWidth: 1920,
    origHeight: 1080,
    title: '361KB纯Rust复刻童年神器：把Windows窗口切碎解压！',
    openingFrames: [{ rgb: goodOpening, w: 160, h: 90, t: 0 }],
  });
  assert.equal(goodRes.findings.length, 0, `Clean cover should pass: ${JSON.stringify(goodRes.findings)}`);

  // 3. Vertical 16:9 -> 9:16 reframe check
  const fs = REFRAME_W * REFRAME_H;
  const offCenterGray = Buffer.alloc(10 * fs, 25);
  for (let i = 0; i < 10; i++) {
    const base = i * fs;
    const xStart = 122 + (i % 2) * 8;
    for (let y = 15; y < 75; y++) {
      for (let x = xStart; x < xStart + 24; x++) offCenterGray[base + y * REFRAME_W + x] = 230;
    }
  }
  const refBad = analyzeVerticalReframe(offCenterGray, { w: REFRAME_W, h: REFRAME_H, fps: 2 });
  assert.equal(refBad.checked, true);
  assert.ok(refBad.findings.some((f) => f.code === 'reframe.subject_cropped'), 'Off-center motion should trigger reframe.subject_cropped');
  assert.ok(refBad.avgDynamicPanRetainedShare > refBad.medianCenterRetainedShare);

  const centeredGray = Buffer.alloc(10 * fs, 25);
  for (let i = 0; i < 10; i++) {
    const base = i * fs;
    const xStart = 64 + (i % 2) * 6;
    for (let y = 15; y < 75; y++) {
      for (let x = xStart; x < xStart + 24; x++) centeredGray[base + y * REFRAME_W + x] = 230;
    }
  }
  const refGood = analyzeVerticalReframe(centeredGray, { w: REFRAME_W, h: REFRAME_H, fps: 2 });
  assert.equal(refGood.findings.length, 0, `Centered motion should pass reframe: ${JSON.stringify(refGood.findings)}`);

  // 4. Retention calibration CSV/JSON parser & correlation
  const csv = '时间,留存率\n0,100%\n1,92%\n2,70%\n3,65%\n4,64%\n5,50%\n6,48%\n';
  const parsed = parseRetentionCurve(csv, 7);
  assert.equal(parsed.length, 7);
  assert.equal(parsed[0].retention, 100);
  assert.equal(parsed[2].retention, 70);
  for (const input of [
    '0,\n2,55%',
    ',95%\n2,55%',
    JSON.stringify([{ sec: 0 }, { sec: 2, retention: 55 }]),
    JSON.stringify([{ sec: 0, retention: null }, { sec: 2, retention: 55 }]),
  ]) assert.throws(() => parseRetentionCurve(input, 3), /valid retention points/);
  assert.deepEqual(parseRetentionCurve('0,1%\n2,0.4%', 3).map(p => p.retention), [1, 0.7, 0.4]);
  assert.deepEqual(parseRetentionCurve('0,1\n2,0.4', 3).map(p => p.retention), [100, 70, 40]);
  assert.deepEqual(parseRetentionCurve('0,1\n2,0.4\n9,80%', 3).map(p => p.retention), [100, 70, 40]);
  assert.deepEqual(parseRetentionCurve('0,1e0\n2,0.4', 3).map(p => p.retention), [100, 70, 40]);
  assert.deepEqual(parseRetentionCurve(JSON.stringify([
    { percent: '0%', retention: '1%' }, { percent: '100%', retention: '0%' },
  ]), 4).map(p => p.retention), [1, 0.75, 0.5, 0.25, 0]);
  for (const bad of ['0,100\n0,40', '9,70\n10,20', '0,100\n4,-10', '0,100\n1,\n4,40',
    '0,-1e-2\n2,92\n4,40', '0,NaN\n2,92\n4,40', 'second,retention\n0,100\n3,92\n100%,40',
    JSON.stringify([{ sec: 0, retention: 100 }, { sec: 3, retention: 92 }, { percent: 100, retention: 40 }]),
    JSON.stringify([{ sec: 0, retention: 100 }, { sec: 1, retention: -0.3 }])]) {
    assert.throws(() => parseRetentionCurve(bad, 4), /retention/i, bad);
  }

  const mockAttn = [
    { sec: 0, attention: 80, motion: 80, novelty: 70, audio: 75, speech: 0, luma: 100 },
    { sec: 1, attention: 20, motion: 10, novelty: 10, audio: 25, speech: 0, luma: 30 }, // huge drop follows!
    { sec: 2, attention: 75, motion: 70, novelty: 65, audio: 70, speech: 0, luma: 95 },
    { sec: 3, attention: 85, motion: 85, novelty: 80, audio: 80, speech: 0, luma: 110 },
    { sec: 4, attention: 18, motion: 8, novelty: 5, audio: 20, speech: 0, luma: 28 },  // second drop follows!
    { sec: 5, attention: 78, motion: 75, novelty: 70, audio: 75, speech: 0, luma: 95 },
    { sec: 6, attention: 70, motion: 65, novelty: 60, audio: 70, speech: 0, luma: 90 },
  ];
  const corr = correlateRetentionWithAttention(parsed, mockAttn);
  assert.ok(corr.dropCorrelations.attention < -0.5, `Expected strong negative correlation between attention and drop, got ${corr.dropCorrelations.attention}`);
  assert.equal(corr.topRealDrops[0].sec, 1);
  assert.ok(corr.recommendedThresholds.maxPayoffSec <= 1.0);
  const last = correlateRetentionWithAttention(parseRetentionCurve('0,100\n3,92\n4,40', 4), mockAttn.slice(0, 4));
  assert.equal(last.retentionAt3s, 92);
  assert.equal(last.retentionEnd, 40);
  assert.equal(last.topRealDrops[0].sec, 3);
  assert.equal(last.topRealDrops[0].dropPct, 52);
  assert.equal(last.secondsAligned, 4);

  // 5. Safe-zone text-cluster upgrade: single straight taskbar line must NOT trigger intrusion, CN presets exist
  assert.ok(PLATFORM_SAFE_ZONES.douyin && PLATFORM_SAFE_ZONES.xiaohongshu && PLATFORM_SAFE_ZONES.channels);
  const taskbarOnly = new Uint8Array(16 * FRAME_W * FRAME_H);
  taskbarOnly.fill(20);
  for (let f = 0; f < 16; f++) {
    const base = f * FRAME_W * FRAME_H;
    // Draw solid horizontal white taskbar border at bottom (y = FRAME_H - 12), no glyph strokes!
    for (let y = FRAME_H - 12; y < FRAME_H; y++) {
      for (let x = 0; x < FRAME_W; x++) taskbarOnly[base + y * FRAME_W + x] = 200;
    }
  }
  const tbRes = analyzeSafeZones(taskbarOnly, { profile: 'bilibili' });
  assert.equal(tbRes.findings.length, 0, `Flat desktop taskbar should NOT trigger safe-zone false positive: ${JSON.stringify(tbRes.findings)}`);

  // 6. Mobile text legibility on raea render.json
  const dir = mkdtempSync(path.join(tmpdir(), 'vqa-leg-'));
  try {
    const rj = path.join(dir, 'sample.render.json');
    writeFileSync(rj, JSON.stringify({
      fps: 30,
      width: 1920,
      height: 1080,
      frames: [
        { frame: 10, text: [{ text: 'Tiny footnote', opacity: 1, size: 22 }, { text: 'Headline', opacity: 1, size: 72 }] },
      ],
    }), 'utf8');
    const leg = checkRenderJsonTextLegibility(rj);
    assert.equal(leg.checked, true);
    assert.equal(leg.smallTexts.length, 1);
    assert.ok(leg.findings.some((f) => f.code === 'layout.text_too_small'));

    const file = path.join(dir, 'calibration.json');
    assert.equal(loadCalibration(file), null);
    for (const doc of [
      'not JSON', '{}', '{"protocol":"something-else","thresholds":{"maxPayoffSec":1}}',
      ...[{}, [], { maxPayoffSec: 'bogus' }, { maxValleySec: null }, { maxDeadTailSec: -1 },
        { valleyAttentionThr: 101 }].map(thresholds => JSON.stringify({ protocol: CALIBRATION_PROTOCOL, thresholds })),
    ]) {
      writeFileSync(file, doc);
      assert.throws(() => loadCalibration(file), /calibration/i);
    }
    writeFileSync(file, JSON.stringify({ protocol: CALIBRATION_PROTOCOL, thresholds: { maxPayoffSec: 1.1 } }));
    assert.equal(loadCalibration(file).thresholds.maxPayoffSec, 1.1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
