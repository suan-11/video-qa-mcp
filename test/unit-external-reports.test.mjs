// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkRenderJsonTextLegibility, loadExternalReport } from '../src/lib/external-reports.mjs';
import { applyWaiversAndSummarize, isGatePassing } from '../src/lib/tiers.mjs';

export async function run() {
  const tmp = mkdtempSync(path.join(tmpdir(), 'vqa-ext-'));
  try {
    // 1. Missing report -> external.invalid_report (floor)
    const missing = loadExternalReport(path.join(tmp, 'does-not-exist.json'));
    assert.equal(missing.ok, false);
    assert.equal(missing.findings[0].code, 'external.invalid_report');

    // 2. Corrupt JSON -> external.invalid_report
    const badJson = path.join(tmp, 'bad.json');
    writeFileSync(badJson, '{not valid', 'utf8');
    assert.equal(loadExternalReport(badJson).findings[0].code, 'external.invalid_report');

    // 3. Unrecognized JSON -> external.invalid_report
    const unknown = path.join(tmp, 'unknown.json');
    writeFileSync(unknown, JSON.stringify({ hello: 'world' }), 'utf8');
    assert.equal(loadExternalReport(unknown).findings[0].code, 'external.invalid_report');

    // 4. raea check -o check.json
    const raeaPath = path.join(tmp, 'raea-check.json');
    writeFileSync(raeaPath, JSON.stringify({
      file: 'main.raea',
      fps: 30,
      passed: ['text.truncation', 'motion.bounds'],
      findings: [
        {
          check: 'text.contrast',
          level: 'error',
          about: [{ name: 'HeroTitle', key: 'hero' }],
          frames: [60, 120],
          says: 'Contrast ratio 2.4:1 < 4.5:1',
          measure: '2.4:1',
          fix: 'Darken background',
          by: 'wcag-aa',
        },
        {
          check: 'motion.jerk',
          level: 'warn',
          frames: [150, 180],
          says: 'High jerk at transition',
          by: 'motion-probe',
        },
        {
          check: 'craft.hint',
          level: 'note',
          frames: null,
          says: 'Consider subtle vignette',
          by: 'craft',
        },
      ],
    }), 'utf8');

    const raeaRes = loadExternalReport(raeaPath);
    assert.equal(raeaRes.engine, 'raea');
    assert.equal(raeaRes.ok, false);
    assert.deepEqual(raeaRes.summary, { error: 1, warn: 1, note: 1, passed: 2 });
    assert.equal(raeaRes.findings[0].code, 'external.error');
    assert.equal(raeaRes.findings[0].at, 2);
    assert.equal(raeaRes.findings[0].detail.rule, 'text.contrast');
    assert.equal(raeaRes.findings[1].code, 'external.warn');
    assert.equal(raeaRes.findings[2].code, 'external.note');

    // 5. hyperframes check --json
    const hfPath = path.join(tmp, 'hf-check.json');
    writeFileSync(hfPath, JSON.stringify({
      ok: false,
      browserSkipped: false,
      lint: { ok: true },
      layout: {
        ok: false,
        findings: [
          { rule: 'text-overflow', level: 'error', message: 'Text clips outside card', target: '.card > h1', at: 1.5 },
        ],
      },
      contrast: {
        ok: true,
        warnings: [{ rule: 'low-contrast', message: 'Muted label contrast 3.8:1' }],
      },
    }), 'utf8');

    const hfRes = loadExternalReport(hfPath);
    assert.equal(hfRes.engine, 'hyperframes');
    assert.equal(hfRes.ok, false);
    assert.equal(hfRes.summary.error, 1);
    assert.equal(hfRes.summary.warn, 1);
    assert.equal(hfRes.summary.passed, 1);
    assert.equal(hfRes.findings[0].code, 'external.error');
    assert.equal(hfRes.findings[0].detail.rule, 'text-overflow');
    assert.equal(hfRes.findings[0].detail.domain, 'layout');
    assert.equal(hfRes.findings[1].code, 'external.warn');

    const readReport = (doc) => {
      writeFileSync(hfPath, JSON.stringify(doc));
      return loadExternalReport(hfPath);
    };
    // An explicit failure belongs to the run even when there is no unwaived rule.
    for (const doc of [
      { ok: false, lint: { ok: true } },
      { ok: false, fps: 30, findings: [] },
      { ok: false, lint: { errors: ['failed'] } },
      { ok: true, layout: { ok: false, warnings: ['incomplete'] } },
    ]) {
      const failed = readReport(doc);
      assert.equal(failed.ok, false);
      assert.ok(failed.summary.error > 0);
      assert.equal(isGatePassing(applyWaiversAndSummarize(failed.findings).tiers), false);
    }
    assert.equal(readReport({ ok: true, lint: { ok: true } }).ok, true);
    assert.equal(readReport({ ok: true, lint: { warnings: ['review'] } }).ok, true);

    // Run errors cannot be hidden by an empty result or a rule waiver.
    for (const { engine, base } of [
      { engine: 'raea', base: { fps: 30, findings: [] } },
      { engine: 'hyperframes', base: { ok: true, lint: { ok: true } } },
    ]) {
      for (const errors of [['Renderer exited'], [{ message: 'Renderer exited', level: 'warn' }]]) {
        const failed = readReport({ ...base, errors });
        assert.equal(failed.engine, engine);
        assert.equal(failed.ok, false);
        assert.ok(failed.summary.error > 0);
        const judged = applyWaiversAndSummarize(failed.findings);
        assert.equal(isGatePassing(judged.tiers), false);
        assert.match(judged.findings.find(f => f.code === 'external.report_failed').message, /Renderer exited/);
      }
      assert.equal(readReport({ ...base, errors: [] }).ok, true);
      for (const errors of ['failed', null, [null], [false], [' '], [{}]]) {
        assert.equal(readReport({ ...base, errors }).findings[0].code, 'external.invalid_report');
      }
    }
    for (const extra of [{ passed: [] }, { fps: 30 }, { passed: ['lint'], fps: 30 }]) {
      const mixed = readReport({
        ...extra, findings: [], ok: true, layout: { ok: false, errors: [{ rule: 'clip', message: 'clipped' }] },
      });
      assert.equal(mixed.engine, 'hyperframes');
      assert.equal(mixed.ok, false);
      const judged = applyWaiversAndSummarize(mixed.findings, undefined, new Map([['external.error', new Set(['clip'])]]));
      assert.equal(judged.tiers.reflex.waived, 1);
      assert.equal(isGatePassing(judged.tiers), false);
    }
    assert.equal(readReport({ passed: [], findings: [], layout: { ok: false } }).findings[0].code, 'external.invalid_report');
    assert.equal(readReport({ passed: ['layout'], findings: [] }).engine, 'raea');
    const rootIssues = readReport({
      ok: true, lint: { ok: true }, findings: [{ rule: 'clip', level: 'error' }], warnings: ['review'],
    });
    assert.equal(rootIssues.ok, false);
    assert.deepEqual(rootIssues.summary, { error: 1, warn: 1, note: 0, passed: 1 });
    // Bad field types must not throw during coercion or turn an error into an informational note.
    const badField = { toString: 0 };
    for (const field of [
      { level: ' ', severity: 'error' }, { severity: [] }, { level: badField },
      { rule: badField }, { message: badField }, { at: badField },
    ]) {
      const result = readReport({ ok: true, layout: { findings: [{ rule: 'clip', message: 'clipped', ...field }] } });
      assert.equal(result.findings[0].code, 'external.invalid_report');
      assert.equal(isGatePassing(applyWaiversAndSummarize(result.findings).tiers), false);
    }
    for (const doc of [
      { ok: true, lint: {} }, { ok: true, lint: null }, { ok: true, lint: { ok: true, errors: 'failure' } },
      { ok: true, layout: { ok: false, message: badField } },
      { fps: 30, findings: [null] }, { fps: 30, findings: [{}] },
      { passed: [], fps: badField, findings: [] },
      { fps: 30, findings: [{ check: 'clip', level: 'error', says: badField }] },
      { fps: 30, findings: [{ check: 'clip', level: 'error', frames: [badField] }] },
      { fps: 30, findings: [{ check: 'clip', level: 'error', frames: [null] }] },
    ]) {
      assert.equal(readReport(doc).findings[0].code, 'external.invalid_report');
    }
    const timed = readReport({
      passed: [], fps: '30', findings: [{ check: 'clip', level: 'warn', frames: ['60', 90] }],
    });
    assert.equal(timed.engine, 'raea');
    assert.equal(timed.findings[0].at, 2);
    for (const doc of [{}, { height: 1080, frames: [] }, { height: 1080, frames: [null] }]) {
      writeFileSync(hfPath, JSON.stringify(doc));
      const legibility = checkRenderJsonTextLegibility(hfPath);
      assert.equal(legibility.checked, false);
      assert.equal(legibility.findings[0].code, 'external.invalid_report');
    }

    const aiPath = path.join(tmp, 'ai-anim-check.json');
    const report = {
      schema: 'ai-anim.check/v1', status: 'complete', task: 'demo', renderer: 'legacy',
      scope: { quick: false, strict: false, only: null, variant: null, style: null },
      ok: true, errors: [], skipped: [],
      findings: [
        { code: 'waiver.unrecorded.layout', tier: 'reflex', count: 2, detail: 'Documented overlap', waived: true },
        { code: 'scene.determinism', tier: 'finish', count: 1, detail: 'One source finding', waived: false },
      ],
    };
    const readAi = (patch = {}) => {
      writeFileSync(aiPath, JSON.stringify({ ...report, ...patch }), 'utf8');
      return loadExternalReport(aiPath);
    };
    const waived = readAi();
    assert.equal(waived.engine, 'ai-anim');
    const judged = applyWaiversAndSummarize(waived.findings);
    assert.equal(judged.findings[0].code, 'ai-anim.waiver.unrecorded.layout');
    assert.equal(judged.findings[0].detail.count, 2);
    assert.equal(judged.tiers.reflex.waived, 1);
    assert.equal(judged.tiers.finish.active, 1);
    assert.equal(isGatePassing(judged.tiers, true), true);

    const black = { code: 'scene.black', tier: 'floor', count: 1, detail: 'Black frame', waived: false };
    const hardFail = readAi({ ok: false, errors: ['Black frame'], findings: [black] });
    assert.equal(hardFail.findings[0].code, 'ai-anim.scene.black');
    assert.equal(isGatePassing(applyWaiversAndSummarize(hardFail.findings).tiers), false);
    const uncoded = readAi({ ok: false, errors: ['Render exited before a verdict'] });
    assert.ok(uncoded.findings.some((f) => f.code === 'ai-anim.report.failed' && f.tier === 'floor'));

    const skipped = [{ what: 'layout', why: 'No focus was declared' }];
    const scoped = readAi({ scope: { ...report.scope, quick: true, only: 'hook' }, skipped });
    assert.ok('source' in scoped);
    assert.deepEqual(scoped.source.skipped, skipped);
    const scopedTiers = applyWaiversAndSummarize(scoped.findings).tiers;
    assert.equal(isGatePassing(scopedTiers), true);
    assert.equal(isGatePassing(scopedTiers, true), false);
    const strictSource = readAi({ ok: false, scope: { ...report.scope, strict: true }, skipped });
    assert.equal(isGatePassing(applyWaiversAndSummarize(strictSource.findings).tiers), false);

    for (const bad of [
      { status: 'incomplete' }, { schema: 'ai-anim.check/v9' }, { findings: null },
      { findings: [{ ...black, waived: true }] }, { findings: [{ ...black, tier: 'unknown' }] },
      { ok: true, errors: ['Contradictory verdict'] },
    ]) {
      assert.equal(readAi(bad).findings[0].code, 'external.invalid_report');
    }
    assert.equal(hfRes.findings[1].detail.rule, 'low-contrast');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
