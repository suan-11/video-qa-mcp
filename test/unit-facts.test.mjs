// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { extractJsxVisibleLines, verifyFactsAgainstFiles } from '../src/lib/facts-probe.mjs';
import { applyWaiversAndSummarize, isGatePassing } from '../src/lib/tiers.mjs';

export async function run() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'vqa-facts-'));
  try {
    const factsPath = path.join(tmp, 'FACTS.md');
    writeFileSync(
      factsPath,
      '# Facts\n- Base rate: 0.6%\n- Soft pity starts at 74 pulls\n- Sample size: 10,000 trials\n',
      'utf8',
    );

    const srtPath = path.join(tmp, 'captions.srt');
    writeFileSync(
      srtPath,
      [
        '1',
        '00:00:00,000 --> 00:00:03,500',
        'The base rate is only 0.6% and soft pity begins at 74 pulls.',
        '',
        '2',
        '00:00:03,500 --> 00:00:06,200',
        'Across 10,000 trials, the worst outlier hit 99%!',
        '',
      ].join('\n'),
      'utf8',
    );

    const tsxPath = path.join(tmp, 'Chart.tsx');
    writeFileSync(
      tsxPath,
      [
        'export const Chart = () => (',
        '  <div style={{ width: 1920, height: 1080 }} durationInFrames={150}>',
        '    <h1>0.6% base rate</h1>',
        '    <p>{"Across 10,000 trials"}</p>',
        '  </div>',
        ');',
        'export const meta = { caption: "99% faster!" };',
      ].join('\n'),
      'utf8',
    );
    const pyPath = path.join(tmp, 'scene.py');
    writeFileSync(pyPath, 'class Demo(Scene):\n    def construct(self):\n        t = Text("0.6% rate", font_size=48)\n', 'utf8');
    const rsPath = path.join(tmp, 'scene.rs');
    writeFileSync(rsPath, 'fn main() {}\n', 'utf8');

    const res = verifyFactsAgainstFiles(factsPath, [srtPath, tsxPath, pyPath, rsPath]);
    // SRT cue numbers (1, 2) and timestamps (00:00:03,500) + TSX/PY style/props (1920, 1080, 150, 48) must NOT trigger false positives!
    assert.equal(res.verified_count, 6, '0.6%, 74, 10,000 (srt) + 0.6%, 10,000 (tsx) + 0.6% (py) should all verify');
    assert.equal(res.unverified_count, 2, '99% in srt and 99% in Chart.tsx caption should be flagged');
    assert.equal(res.unverified[0].token, '99%');
    assert.equal(res.unverified[0].line, 7);
    assert.equal(res.scanned_code_files.length, 2);
    assert.deepEqual(res.scanned_code_files, [tsxPath, pyPath]);
    assert.equal(res.unchecked_files.length, 1);
    assert.equal(res.unchecked_files[0].path, rsPath);

    const jsx = [
      'const fps = 30; // <div>222%</div>',
      'const source = "<div>333%</div>";',
      'const regex = /[<]div>444%/;',
      'const copywriter = { subtitleText: "555%", "caption": "87%" };',
      'const config = { headline: /* draft 999% */',
      '  "86%" };',
      'function X() { return <div style={{ width: 1920, text: "666%" }}>99%</div> }',
      'function Y() { return <>',
      '  <style>{".box { width: 500px }"}</style>',
      '  <script>const fps = 777;</script>',
      '  { /* 888% */ ok && <strong>85%</strong> }',
      '  {"84%"} <span>{83}%</span>',
      '  <stylesheet>82%</stylesheet>',
      '  Check https://example.test for 81%',
      '</> }',
      'const card = { title: `80% ${{ mock: "79%" }.mock}',
      '  compared with 78%` };',
      'const escaped = { claim: "\\u0037\\u0037%" };',
    ].join('\r\n');
    assert.deepEqual(extractJsxVisibleLines(jsx), [
      { lineNo: 4, text: '87%' },
      { lineNo: 6, text: '86%' },
      { lineNo: 7, text: '99%' },
      { lineNo: 11, text: '85%' },
      { lineNo: 12, text: '84% 83 %' },
      { lineNo: 13, text: '82%' },
      { lineNo: 14, text: 'Check https://example.test for 81%' },
      { lineNo: 16, text: '80%' },
      { lineNo: 17, text: 'compared with 78%' },
      { lineNo: 18, text: '77%' },
    ]);

    assert.deepEqual(extractJsxVisibleLines([
      'const show = <T,>(x:T) => <Card<Map<T, number>> size={1920}>{3}.2x</Card>;',
      'const title = <div>97&#37; &amp; {4.5}x</div>;',
      'const compare = first < other ? <b>98%</b> : null;',
    ].join('\r')), [
      { lineNo: 1, text: '3.2x' },
      { lineNo: 2, text: '97% & 4.5x' },
      { lineNo: 3, text: '98%' },
    ]);

    assert.deepEqual(extractJsxVisibleLines('export default <div>93%</div>;'), [{ lineNo: 1, text: '93%' }]);
    assert.deepEqual(extractJsxVisibleLines([
      'export default <Card /* caption="999%" */ caption /* approved */ = "90%"',
      '  // headline="888%"',
      '  headline= /* final */ {"89%"} />;',
    ].join('\n')), [
      { lineNo: 1, text: '90%' },
      { lineNo: 3, text: '89%' },
    ]);
    assert.deepEqual(extractJsxVisibleLines([
      'const card = <Card caption="92&#37;" width={1920}',
      '  headline={/* draft 500% */ "91%"} style={{ text: "900%" }} />;',
      'const body = <div title="900%" data-text="300%">{10_000} trials</div>;',
    ].join('\n')), [
      { lineNo: 1, text: '92%' },
      { lineNo: 2, text: '91%' },
      { lineNo: 3, text: '10000 trials' },
    ]);
    assert.deepEqual(extractJsxVisibleLines([
      'export /* draft */ default <ui.Card caption = "90&#37;" data-caption="888%"',
      '  metric={-10_000.0_5} headline={value || "87%"} icon={<Card title="777%" />}',
      '  stat={/* placeholder */ "86%"} />;',
    ].join('\n')), [
      { lineNo: 1, text: '90%' },
      { lineNo: 2, text: '-10000.05' },
      { lineNo: 3, text: '86%' },
    ]);

    const missing = path.join(tmp, 'missing.srt');
    const missingRes = verifyFactsAgainstFiles(factsPath, [missing]);
    assert.deepEqual(missingRes.unchecked_files, [{ path: missing, reason: 'File not found' }]);
    const missingGate = applyWaiversAndSummarize(missingRes.findings, new Set(['facts.missing_target']));
    assert.equal(missingGate.findings[0]?.detail.file, missing);
    assert.equal(missingGate.findings[0]?.waived, false);
    assert.equal(isGatePassing(missingGate.tiers), false);

    // Boundary & unit-aware checks: dates, hyphen ranges, IDs, word-initial m/b, and unit mismatch
    const edgeFacts = path.join(tmp, 'EDGE_FACTS.md');
    writeFileSync(
      edgeFacts,
      '# Edge Facts\n- Latency: 50 ms\n- Model count: 100 models\n- Trials: 10,000 benchmarks\n- Window: 10-20%\n- Date: 2026-12-06\n',
      'utf8',
    );
    const edgeSrt = path.join(tmp, 'edge.srt');
    writeFileSync(
      edgeSrt,
      [
        '1',
        '00:00:00,000 --> 00:00:03,000',
        'On 2026-12-06, UTF-8 ran 100 models across 10,000 benchmarks in 10-20% time.',
        '',
        '2',
        '00:00:03,000 --> 00:00:06,000',
        'Latency dropped by 50% and saved 50亿 tokens!',
        '',
      ].join('\n'),
      'utf8',
    );
    const edgeRes = verifyFactsAgainstFiles(edgeFacts, [edgeSrt]);
    assert.deepEqual(
      edgeRes.unverified.map((u) => u.token),
      ['50%', '50亿'],
      `Expected only unit-mismatched 50% and 50亿 to fail, got: ${JSON.stringify(edgeRes.unverified)}`,
    );

    const signed = path.join(tmp, 'signed.html');
    writeFileSync(signed, '<p>&#8722;0.6%</p>\n<p>0.6％</p>\n<p>74％</p>');
    const signedRes = verifyFactsAgainstFiles(factsPath, [signed]);
    assert.equal(signedRes.verified_count, 1);
    assert.deepEqual(signedRes.unverified.map(u => [u.line, u.token]), [[1, '−0.6%'], [3, '74％']]);
    writeFileSync(signed, '<p>&minus;&thinsp;0.6％</p>\n<p>－ 0.6%</p>\n<p>- 0.6%</p>\n<p>Gain−0.6%</p>');
    const spaced = verifyFactsAgainstFiles(factsPath, [signed]);
    assert.deepEqual(spaced.unverified.map(u => [u.line, u.token]), [[1, '− 0.6％'], [2, '－ 0.6%'], [4, '−0.6%']]);
    assert.equal(spaced.verified_count, 1, 'A list marker is not a minus sign');
    writeFileSync(signed, '<p>Gain－0.6％</p>\n<p>UTF－8</p>\n<p>&minus;<!-- hidden\n999% -->0.6％</p>');
    const inline = verifyFactsAgainstFiles(factsPath, [signed]);
    assert.deepEqual(inline.unverified.map(u => [u.line, u.token]), [[1, '－0.6％'], [3, '−0.6％']]);
    assert.equal(inline.verified_count, 0);
    writeFileSync(tsxPath, [
      'export default <>',
      '  <span>&minus;{0.6}％</span>',
      '  <span>-<b>{0}.{6}</b>%</span>',
      '  <span>{0}.{6}%</span>',
      '  <span>{"- "}{0.6}%</span>',
      '  <Card caption="-" stat="0.6%" />',
      '  <span>-{" "}{0.6}%</span>',
      '</>;',
    ].join('\n'));
    const split = verifyFactsAgainstFiles(factsPath, [tsxPath]);
    assert.deepEqual(split.unverified.map(u => [u.line, u.token]), [[2, '−0.6 ％'], [3, '-0.6 %']]);
    assert.equal(split.verified_count, 4);
    assert.deepEqual(extractJsxVisibleLines('<Card caption="1" stat=".25%" />'),
      [{ lineNo: 1, text: '1 .25%' }]);
    writeFileSync(tsxPath, 'export default <><p>{-.6}%</p><p>{.6}％</p></>');
    const decimals = verifyFactsAgainstFiles(factsPath, [tsxPath]);
    assert.equal(decimals.verified_count, 1);
    assert.deepEqual(decimals.unverified.map(u => u.token), ['-.6 %']);
    writeFileSync(edgeFacts, '- Decline: −2.5％\n- Rate: -3.4%\n- Base: 0.6%');
    writeFileSync(signed, '<p>-2.50% －3.4％ 0.6％</p>\n<p>2.5% 3.4％ &minus;0.6&percnt; －0.6％</p>');
    const normalized = verifyFactsAgainstFiles(edgeFacts, [signed]);
    assert.equal(normalized.verified_count, 3);
    assert.deepEqual(normalized.unverified.map(u => u.token), ['2.5%', '3.4％', '−0.6%', '－0.6％']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
