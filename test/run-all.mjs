// @ts-check
import { run as runTiers } from './unit-tiers-waivers.test.mjs';
import { run as runProbes } from './unit-probes.test.mjs';
import { run as runFacts } from './unit-facts.test.mjs';
import { run as runFactsExtractors } from './unit-facts-extractors.test.mjs';
import { run as runCaptions } from './unit-captions.test.mjs';
import { run as runCaptionsFormats } from './unit-captions-formats.test.mjs';
import { run as runExternalReports } from './unit-external-reports.test.mjs';
import { run as runTimelineCuts } from './unit-timeline-cuts.test.mjs';
import { run as runScore } from './unit-score.test.mjs';
import { run as runE2e } from './e2e-mcp-cli.test.mjs';

/** @type {Array<[string, () => Promise<void>]>} */
const suites = [
  ['unit-tiers-waivers', runTiers],
  ['unit-probes', runProbes],
  ['unit-facts', runFacts],
  ['unit-facts-extractors', runFactsExtractors],
  ['unit-captions', runCaptions],
  ['unit-captions-formats', runCaptionsFormats],
  ['unit-external-reports', runExternalReports],
  ['unit-timeline-cuts', runTimelineCuts],
  ['unit-score', runScore],
  ['e2e-mcp-cli', runE2e],
];

let failed = 0;
for (const [name, fn] of suites) {
  const t0 = Date.now();
  try {
    await fn();
    console.log(`PASS ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${name}: ${err.stack || err.message}`);
  }
}

if (failed > 0) process.exit(1);
console.log(`All ${suites.length}/${suites.length} test suites passed.`);
