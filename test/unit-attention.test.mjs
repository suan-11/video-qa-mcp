// @ts-check
import assert from 'node:assert/strict';
import { analyzeAttentionBuffers, createAttentionAnalyzer, ATTN_FPS, ATTN_H, ATTN_W } from '../src/lib/attention-probe.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compareVideosAsync, computeReadinessScore } from '../src/lib/compare.mjs';
import { runCalibrationAsync } from '../src/lib/calibrate.mjs';
import { ffmpegArgv, runAsync } from '../src/lib/proc.mjs';

const FRAME_BYTES = ATTN_W * ATTN_H * 3;

function fillFrame(buf, i, r, g, b) {
  const base = i * FRAME_BYTES;
  for (let p = 0; p < ATTN_W * ATTN_H; p++) {
    buf[base + p * 3] = r;
    buf[base + p * 3 + 1] = g;
    buf[base + p * 3 + 2] = b;
  }
}

export async function run() {
  // Pipe boundaries can fall inside a pixel or anywhere between scene changes.
  const rgb = Buffer.alloc(FRAME_BYTES * 11 + 2);
  for (let i = 0; i < 11; i++) fillFrame(rgb, i, i * 20, 240 - i * 15, i % 2 ? 0 : 250);
  const streamed = createAttentionAnalyzer({ hasAudio: true });
  for (let i = 0; i < rgb.length; i += 65537) streamed.write(rgb.subarray(i, i + 65537));
  const audioSamples = new Float32Array(20000).fill(0.05);
  const result = streamed.finish(audioSamples);
  assert.equal(result.duration, 2.75);
  assert.equal(result.curve.length, 3);
  const partial = analyzeAttentionBuffers(Buffer.alloc(FRAME_BYTES * 11));
  assert.equal(partial.valleys[0].endSec, 2.75);
  assert.equal(partial.valleys[0].durationSec, 2.75);
  assert.deepEqual(result, analyzeAttentionBuffers(rgb, { hasAudio: true, audioSamples }));

  // 1. Static dark 6s video -> triggers attention.valley, ending.dead_tail, visual.dark_video
  const n = 6 * ATTN_FPS;
  const staticDark = Buffer.alloc(n * FRAME_BYTES);
  for (let i = 0; i < n; i++) fillFrame(staticDark, i, 15, 18, 22);
  const resBad = analyzeAttentionBuffers(staticDark, { fps: ATTN_FPS, hasAudio: false });
  assert.equal(resBad.ok, true);
  assert.ok(resBad.findings.some((f) => f.code === 'attention.valley'), 'Expected attention.valley on static video');
  assert.ok(resBad.findings.some((f) => f.code === 'ending.dead_tail'), 'Expected ending.dead_tail on static ending');
  assert.ok(resBad.findings.some((f) => f.code === 'visual.dark_video'), 'Expected visual.dark_video on dark frames');
  assert.ok(resBad.dropOffRisks.length >= 1);

  // 2. Energetic alternating bright scenes every 0.5s with matching SFX transients -> clean
  const lively = Buffer.alloc(n * FRAME_BYTES);
  const palette = [
    [230, 80, 40],
    [40, 180, 240],
    [240, 210, 50],
    [120, 220, 90],
    [220, 70, 200],
    [250, 250, 250],
  ];
  for (let i = 0; i < n; i++) {
    const c = palette[Math.floor(i / 2) % palette.length];
    fillFrame(lively, i, c[0], c[1], c[2]);
  }
  const sr = 8000;
  const pcm = new Float32Array(6 * sr);
  for (let hit = 0; hit < 12; hit++) {
    const start = Math.floor(hit * 0.5 * sr);
    for (let k = 0; k < 400 && start + k < pcm.length; k++) {
      const amp = hit % 2 === 0 ? 0.6 : 0.25;
      pcm[start + k] = Math.sin(2 * Math.PI * 500 * (k / sr)) * Math.exp(-k / 120) * amp;
    }
  }
  const resGood = analyzeAttentionBuffers(lively, { fps: ATTN_FPS, hasAudio: true, audioSamples: pcm });
  assert.equal(resGood.ok, true);
  assert.ok(!resGood.findings.some((f) => f.code === 'attention.valley'), `Lively video should have no valley: ${JSON.stringify(resGood.findings)}`);
  assert.ok(!resGood.findings.some((f) => f.code === 'ending.dead_tail'), `Lively ending should have no dead_tail: deadTail=${resGood.deadTailSec}`);
  assert.ok(!resGood.findings.some((f) => f.code === 'visual.dark_video'));
  assert.ok(resGood.attentionScore >= 60, `Expected high attentionScore, got ${resGood.attentionScore}`);
  assert.ok(resGood.sfxCoverage && resGood.sfxCoverage.coverageRatio >= 0.5, `Expected SFX coverage >= 50%, got ${JSON.stringify(resGood.sfxCoverage)}`);

  // 2b. Steady BGM / flat tone (10s static gray + continuous 440Hz sine or steady chord pad)
  // must NOT mark hasSpeech=true or blind attention.valley detection
  const n10 = 10 * ATTN_FPS;
  const staticGray = Buffer.alloc(n10 * FRAME_BYTES, 128);
  const steadySine = new Float32Array(10 * sr);
  for (let i = 0; i < steadySine.length; i++) steadySine[i] = 0.3 * Math.sin(2 * Math.PI * 440 * (i / sr));
  const resSteadySine = analyzeAttentionBuffers(staticGray, { fps: ATTN_FPS, hasAudio: true, audioSamples: steadySine });
  assert.equal(resSteadySine.ok, true);
  assert.equal(resSteadySine.audioDynamics?.hasSpeech, false, 'Steady 440Hz sine must not register as speech');
  assert.ok(resSteadySine.valleys.length >= 1, 'Static gray + steady 440Hz sine must detect an attention valley');
  assert.ok(resSteadySine.findings.some((f) => f.code === 'attention.valley'), 'Expected attention.valley finding on steady 440Hz sine');

  const steadyPad = new Float32Array(10 * sr);
  for (let i = 0; i < steadyPad.length; i++) {
    const t = i / sr;
    steadyPad[i] = 0.12 * (
      Math.sin(2 * Math.PI * 220 * t) +
      Math.sin(2 * Math.PI * 330 * t) +
      Math.sin(2 * Math.PI * 440 * t) +
      Math.sin(2 * Math.PI * 660 * t)
    );
  }
  const resSteadyPad = analyzeAttentionBuffers(staticGray, { fps: ATTN_FPS, hasAudio: true, audioSamples: steadyPad });
  assert.equal(resSteadyPad.ok, true);
  assert.equal(resSteadyPad.audioDynamics?.hasSpeech, false, 'Steady synth pad must not register as speech');
  assert.ok(resSteadyPad.valleys.length >= 1, 'Static gray + steady synth pad must detect an attention valley');
  assert.ok(resSteadyPad.findings.some((f) => f.code === 'attention.valley'));

  // 2c. Amplitude-modulated 4Hz syllabic speech-like bursts must still register hasSpeech=true
  const syllabicSpeech = new Float32Array(10 * sr);
  for (let i = 0; i < syllabicSpeech.length; i++) {
    const t = i / sr;
    const syllEnv = Math.max(0, Math.sin(2 * Math.PI * 4 * t));
    syllabicSpeech[i] = 0.3 * syllEnv * (0.6 * Math.sin(2 * Math.PI * 500 * t) + 0.4 * Math.sin(2 * Math.PI * 1100 * t));
  }
  const resSyllabic = analyzeAttentionBuffers(staticGray, { fps: ATTN_FPS, hasAudio: true, audioSamples: syllabicSpeech });
  assert.equal(resSyllabic.ok, true);
  assert.equal(resSyllabic.audioDynamics?.hasSpeech, true, '4Hz syllabic speech-like bursts must register hasSpeech=true');
  assert.ok(resSyllabic.curve.filter((c) => c.speech >= 35).length >= 5, 'Expected speech activity across modulated seconds');

  // 3. Readiness score sanity
  const highReady = computeReadinessScore({
    video: { tiers: { floor: { active: 0 }, reflex: { active: 0 }, finish: { active: 0 } } },
    hook: { metrics: { hookScore: 95 }, tiers: { floor: { active: 0 }, reflex: { active: 0 }, finish: { active: 0 } } },
    attention: { attentionScore: 90, tiers: { floor: { active: 0 }, reflex: { active: 0 }, finish: { active: 0 } } },
  });
  const lowReady = computeReadinessScore({
    video: { tiers: { floor: { active: 1 }, reflex: { active: 5 }, finish: { active: 2 } } },
    hook: { metrics: { hookScore: 30 }, tiers: { floor: { active: 0 }, reflex: { active: 4 }, finish: { active: 1 } } },
  });
  assert.ok(highReady >= 90, `Expected readiness >= 90, got ${highReady}`);
  assert.ok(lowReady <= 25, `Floor failure must cap readiness <= 25, got ${lowReady}`);

  // A partial last second has real samples. A single frame cannot prove a fix.
  const dir = mkdtempSync(path.join(tmpdir(), 'vqa-attention-'));
  try {
    const long = path.join(dir, 'partial.mp4');
    const single = path.join(dir, 'single.mp4');
    for (const [file, rate, count] of [[long, '20', '81'], [single, '120', '1']]) {
      const gen = await runAsync([...ffmpegArgv(), '-v', 'error', '-f', 'lavfi', '-i',
        'color=gray:s=160x90:r=' + rate, '-frames:v', count, file]);
      assert.equal(gen.status, 0, gen.stderr);
    }
    const csv = path.join(dir, 'retention.csv');
    writeFileSync(csv, '0,100\n4,92\n4.05,40');
    const calibration = await runCalibrationAsync(long, csv, { save: false });
    assert.equal(calibration.retentionEnd, 40);
    assert.equal(calibration.topRealDrops[0].sec, 4);
    const cmp = await compareVideosAsync(long, single);
    assert.deepEqual(cmp.perSecondAttentionDelta.at(-1), { sec: 4, v1: 0, v2: null, delta: null });
    assert.deepEqual(cmp.v2.incompleteProbes, ['motion', 'hook', 'attention']);
    assert.equal(cmp.v2.tiers.floor, 0);
    assert.ok(cmp.v1.codes.some(c => c.endsWith(':attention.valley')));
    assert.ok(!cmp.fixedFindings.some(c => c.endsWith(':attention.valley')));
    assert.equal(cmp.verdict, 'MIXED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
