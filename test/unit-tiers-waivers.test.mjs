// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyWaiversAndSummarize, isGatePassing, probePassed } from '../src/lib/tiers.mjs';
import { activeWaiversForTarget, addWaiverEntry, auditWaivers, loadAndAuditWaivers, validateWaiver } from '../src/lib/waivers.mjs';

export async function run() {
  // 1. Floor cannot be waived
  const floorRes = applyWaiversAndSummarize(
    [
      { code: 'decode.corrupt', message: 'broken stream' },
      { code: 'density.static_span', message: 'hold 4s' },
    ],
    new Set(['decode.corrupt', 'density.static_span']),
  );
  assert.equal(floorRes.tiers.floor.active, 1, 'Floor finding must remain active even if listed in waivers');
  assert.equal(floorRes.tiers.reflex.active, 0, 'Reflex finding should be waived');
  assert.equal(floorRes.tiers.reflex.waived, 1);
  assert.equal(isGatePassing(floorRes.tiers, false), false, 'Floor failure must fail even non-strict');

  // 2. Reflex fails only under --strict when unwaived
  const reflexRes = applyWaiversAndSummarize([{ code: 'density.static_span', message: 'hold 4s' }]);
  assert.equal(isGatePassing(reflexRes.tiers, false), true);
  assert.equal(isGatePassing(reflexRes.tiers, true), false);

  // 2b. probePassed treats NO_RHYTHM as passing even in strict/release mode (unless floor active),
  // while keeping INSUFFICIENT_DATA failing in strict mode.
  const cleanTiers = applyWaiversAndSummarize([]).tiers;
  assert.equal(probePassed('NO_RHYTHM', cleanTiers, false), true);
  assert.equal(probePassed('NO_RHYTHM', cleanTiers, true), true);
  assert.equal(probePassed('NO_RHYTHM', floorRes.tiers, true), false);
  assert.equal(probePassed('INSUFFICIENT_DATA', cleanTiers, false), true);
  assert.equal(probePassed('INSUFFICIENT_DATA', cleanTiers, true), false);

  // 3. Waiver validation & duplicate reason rejection
  assert.equal(validateWaiver({ judge: 'decode.corrupt', guard: 'x', reason: 'long enough reason text' }).ok, false);
  assert.equal(validateWaiver({ judge: 'density.static_span', guard: 'x', reason: 'short' }).ok, false);
  assert.equal(
    validateWaiver({
      judge: 'density.static_span',
      guard: 'shot_2 intentionally holds equation for narration',
      reason: 'Narration explains Bayes theorem over 4.2s static equation',
    }).ok,
    true,
  );

  const dupAudit = auditWaivers([
    { judge: 'density.static_span', guard: 's1', reason: 'Identical boilerplate reason string' },
    { judge: 'motion.uniform_drift', guard: 's2', reason: 'Identical boilerplate reason string' },
  ]);
  assert.equal(dupAudit.invalid.length, 2);
  assert.equal(dupAudit.reused.length, 1);

  // 4. >=3 waivers for same judge triggers house_style
  const tmp = mkdtempSync(path.join(tmpdir(), 'vqa-waiver-'));
  try {
    const wFile = path.join(tmp, 'waivers.json');
    await addWaiverEntry(wFile, { judge: 'density.static_span', guard: 'seg1', reason: 'Segment 1 holds title card for 4 seconds.' });
    await addWaiverEntry(wFile, { judge: 'density.static_span', guard: 'seg2', reason: 'Segment 2 holds formula derivation for 4.5s.' });
    const third = await addWaiverEntry(wFile, { judge: 'density.static_span', guard: 'seg3', reason: 'Segment 3 holds final summary diagram.' });
    assert.equal(third.audit.houseStyle.length, 1);
    assert.equal(third.audit.houseStyle[0].judge, 'density.static_span');
    assert.equal(third.audit.houseStyle[0].count, 3);

    // 5. Structural invalid floor waiver + reused reason must stay structuralInvalid (not downgraded)
    const floorDupAudit = auditWaivers([
      { judge: 'decode.corrupt', guard: 'g1', reason: 'Identical long reason for floor attempt' },
      { judge: 'media.no_video', guard: 'g2', reason: 'Identical long reason for floor attempt' },
    ]);
    assert.equal(floorDupAudit.invalid.length, 2);
    assert.ok(floorDupAudit.invalid.every((inv) => inv.structuralInvalid === true));

    // 6. Target-scoped waiver applies only to matching target file
    const scopedFile = path.join(tmp, 'scoped-waivers.json');
    await addWaiverEntry(scopedFile, {
      judge: 'density.static_span',
      guard: 'intro holds equation',
      reason: 'Intro intentionally pauses on equation for narration.',
      target: 'intro.mp4',
    });
    const introLoaded = loadAndAuditWaivers(scopedFile, [path.join(tmp, 'intro.mp4')]);
    const outroLoaded = loadAndAuditWaivers(scopedFile, [path.join(tmp, 'outro.mp4')]);
    assert.equal(introLoaded.audit.activeJudges.has('density.static_span'), true);
    assert.equal(outroLoaded.audit.activeJudges.has('density.static_span'), false);
    assert.equal(loadAndAuditWaivers(scopedFile, path.join(tmp, 'archive', 'intro.mp4')).audit.activeJudges.size, 0);

    // Match relative targets from the project containing .video-qa, even when
    // qa_facts resolves each finding separately after loading a shared audit.
    const projectFile = path.join(tmp, '.video-qa', 'waivers.json');
    await addWaiverEntry(projectFile, {
      judge: 'facts.unverified_number', target: 'subs/cut.srt',
      guard: 'approved teaser', reason: 'Only this cut uses an illustrative statistic.',
    });
    await addWaiverEntry(projectFile, {
      judge: 'external.warn', rule: 'brand', target: 'cut.mp4',
      guard: 'approved logo', reason: 'Only the original cut uses the approved logo.',
    });
    const { audit } = loadAndAuditWaivers(projectFile);
    const files = ['subs/cut.srt', 'archive/subs/cut.srt'].map((p) => path.join(tmp, p));
    const scopedFacts = applyWaiversAndSummarize(
      files.map((file) => ({ code: 'facts.unverified_number', message: '99%', detail: { file } })),
      undefined, null, (f) => activeWaiversForTarget(audit, f.detail.file),
    );
    assert.deepEqual(scopedFacts.findings.map((f) => f.waived), [true, false]);
    assert.equal(isGatePassing(scopedFacts.tiers, true), false);
    assert.equal(audit.activeJudges.size, 0);
    assert.equal(audit.activeRuleWaivers.size, 0);
    assert.ok(loadAndAuditWaivers(projectFile, path.join(tmp, 'cut.mp4')).audit.activeRuleWaivers.get('external.warn').has('brand'));
    assert.equal(loadAndAuditWaivers(projectFile, path.join(tmp, 'archive', 'cut.mp4')).audit.activeRuleWaivers.size, 0);
    if (process.platform === 'win32') {
      const upper = path.join(tmp, '.VIDEO-QA', 'waivers.json');
      assert.ok(loadAndAuditWaivers(upper, files[0].toUpperCase()).audit.activeJudges.has('facts.unverified_number'));
      assert.equal(loadAndAuditWaivers(upper, files[1]).audit.activeJudges.size, 0);
    }

    const legacyFile = path.join(tmp, 'legacy.json');
    writeFileSync(legacyFile, '\uFEFF' + JSON.stringify([
      { ...audit.valid[0].waiver, target: 'subs\\draft\\..\\cut.srt' },
      { ...audit.valid[1].waiver, target: files[1] },
      { ...audit.valid[0].waiver, reason: { toString: 0 } },
    ]));
    const legacy = loadAndAuditWaivers(legacyFile, files[0]).audit;
    assert.equal(legacy.invalid.length, 1);
    assert.ok(legacy.activeJudges.has('facts.unverified_number'));
    assert.equal(legacy.activeRuleWaivers.size, 0);
    const other = activeWaiversForTarget(legacy, files[1]);
    assert.equal(other.activeJudges.size, 0);
    assert.ok(other.activeRuleWaivers.get('external.warn').has('brand'));

    // An explicitly broken scope must never turn into a blanket waiver.
    const [scoped] = introLoaded.waivers;
    for (const target of ['', '   ', null, false, 0, [], {}]) {
      const audit = auditWaivers([{ ...scoped, target }]);
      assert.equal(audit.invalid.length, 1, 'Invalid target ' + JSON.stringify(target));
      assert.equal(activeWaiversForTarget(audit, 'outro.mp4').activeJudges.size, 0);
    }
    assert.equal(validateWaiver({ ...scoped, reason: {} }).ok, false);
    assert.equal(validateWaiver({ ...scoped, judge: 'constructor' }).ok, false);
    await assert.rejects(addWaiverEntry(scopedFile, { ...scoped, target: ' ', reason: 'A different explanation for the outro' }), /target/);
    assert.equal(loadAndAuditWaivers(scopedFile).waivers.length, 1);

    const mixedAudit = auditWaivers([
      ...introLoaded.waivers,
      { judge: 'motion.uniform_drift', guard: 'shared visual style', reason: 'Shared camera moves were verified across both renders.' },
      { judge: 'external.error', rule: 'text.contrast', target: 'intro.mp4', guard: 'intro contrast', reason: 'Intro contrast was verified against the final background.' },
      { judge: 'external.error', rule: 'motion.bounds', guard: 'shared camera bounds', reason: 'Camera bounds were verified across both final renders.' },
    ]);
    assert.deepEqual([...mixedAudit.activeJudges], ['motion.uniform_drift']);
    assert.deepEqual([...mixedAudit.activeRuleWaivers.get('external.error')], ['motion.bounds']);
    for (const target of [null, [], undefined]) {
      const { activeJudges, activeRuleWaivers } = activeWaiversForTarget(mixedAudit, target);
      assert.deepEqual([...activeJudges], ['motion.uniform_drift']);
      assert.deepEqual([...activeRuleWaivers.get('external.error')], ['motion.bounds']);
    }

    // 7. Rule-scoped waivers: external.error/external.warn require non-empty rule (wildcard '*' forbidden)
    assert.equal(
      validateWaiver({ judge: 'external.error', guard: 'raea --despite', reason: 'Verified manually on screen' }).ok,
      false,
      'external.error without rule must fail validation',
    );
    assert.equal(
      validateWaiver({ judge: 'external.warn', rule: '*', guard: 'all', reason: 'Trying to wildcard all rules' }).ok,
      false,
      'wildcard rule "*" must fail validation',
    );
    assert.equal(
      validateWaiver({ judge: 'external.error', rule: 'text.contrast', guard: 'dark pill', reason: 'Stylized neon glow meets AA on inner stroke' }).ok,
      true,
    );

    const ruleFile = path.join(tmp, 'rule-waivers.json');
    await addWaiverEntry(ruleFile, {
      judge: 'external.error',
      rule: 'text.contrast',
      guard: 'neon pill',
      reason: 'Neon glow contrast verified on hero inner stroke.',
    });
    const loadedRule = loadAndAuditWaivers(ruleFile);
    assert.equal(loadedRule.audit.activeJudges.has('external.error'), false, 'rule-scoped waiver must not enter blanket activeJudges');
    const ruleSummary = applyWaiversAndSummarize(
      [
        { code: 'external.error', message: 'contrast', detail: { rule: 'text.contrast' } },
        { code: 'external.error', message: 'overflow', detail: { rule: 'text.overflow' } },
      ],
      loadedRule.audit.activeJudges,
      loadedRule.audit.activeRuleWaivers,
    );
    assert.equal(ruleSummary.tiers.reflex.waived, 1, 'only matching rule should be waived');
    assert.equal(ruleSummary.tiers.reflex.active, 1, 'sibling rule must remain active');

    // houseStyle counts rule-scoped waivers per judge:rule
    const hsAudit = auditWaivers([
      { judge: 'external.warn', rule: 'motion.jerk', guard: 'g1', reason: 'Specific reason one for motion jerk.' },
      { judge: 'external.warn', rule: 'motion.jerk', guard: 'g2', reason: 'Specific reason two for motion jerk.' },
      { judge: 'external.warn', rule: 'motion.jerk', guard: 'g3', reason: 'Specific reason three for motion jerk.' },
    ]);
    assert.equal(hsAudit.houseStyle.length, 1);
    assert.equal(hsAudit.houseStyle[0].judge, 'external.warn:motion.jerk');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
