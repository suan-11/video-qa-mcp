// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractTimelineCuts } from '../src/lib/timeline-cuts.mjs';

export async function run() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'vqa-tl-'));
  try {
    // 1. raea scenes.json (frames)
    const raeaFrames = path.join(tmp, 'scenes-frames.json');
    writeFileSync(raeaFrames, JSON.stringify({
      fps: 30,
      scenes: [
        { id: 'intro', from: 0, to: 60 },
        { id: 'body', from: 60, to: 150 },
        { id: 'outro', from: 150, to: 240 },
      ],
    }), 'utf8');
    const r1 = extractTimelineCuts(raeaFrames);
    assert.equal(r1.kind, 'raea-scenes');
    assert.deepEqual(r1.cuts, [2, 5]);

    // 2. HyperFrames index.html (skips data-track-kind="captions" and <audio>)
    const hfHtml = path.join(tmp, 'index.html');
    writeFileSync(hfHtml, `<!doctype html>
<html><body>
  <div data-composition-id="main">
    <!-- <section data-start="1"></section>
         <section data-start="2"></section> -->
    <section data-start="0" data-duration="2.5"></section>
    <section data-start="2.5s" data-duration="3.0"></section>
    <section data-start="5500ms" data-duration="2.0"></section>
    <div data-track-kind="captions" data-start="1.25">Caption</div>
    <audio data-start="0.5" src="bgm.mp3"></audio>
  </div>
</body></html>`, 'utf8');
    const r2 = extractTimelineCuts(hfHtml);
    assert.equal(r2.kind, 'hyperframes-html');
    assert.deepEqual(r2.cuts, [2.5, 5.5]);

    // 3. ai-anim *.timing.json
    const aiTiming = path.join(tmp, 'demo.timing.json');
    writeFileSync(aiTiming, JSON.stringify({
      segments: [
        { id: 's1', start: 0, dur: 1.5 },
        { id: 's2', start: 1.5, dur: 2.0 },
        { id: 's3', start: 3.5, dur: 2.0 },
      ],
    }), 'utf8');
    const r3 = extractTimelineCuts(aiTiming);
    assert.equal(r3.kind, 'ai-anim-timing');
    assert.deepEqual(r3.cuts, [1.5, 3.5]);

    // 4. Missing file throws
    assert.throws(() => extractTimelineCuts(path.join(tmp, 'missing.json')), /Timeline file not found/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
