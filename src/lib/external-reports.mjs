// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import { TIER_ORDER } from './tiers.mjs';

const HYPERFRAMES_DOMAINS = ['lint', 'runtime', 'layout', 'motion', 'contrast', 'craft'];

/**
 * Map severity/level string to canonical external finding code.
 * @param {string} level
 * @returns {'external.error'|'external.warn'|'external.note'}
 */
function mapSeverityToCode(level) {
  const norm = String(level ?? '').trim().toLowerCase();
  if (norm === 'error' || norm === 'fail' || norm === 'failed' || norm === 'critical') return 'external.error';
  if (norm === 'warn' || norm === 'warning') return 'external.warn';
  return 'external.note';
}

function invalidReport(reportPath, reason) {
  return {
    ok: false,
    engine: 'unknown',
    path: reportPath,
    summary: { error: 0, warn: 0, note: 0, passed: 0 },
    findings: [
      {
        code: 'external.invalid_report',
        at: null,
        message: reason,
        detail: { path: reportPath },
      },
    ],
  };
}

function issueMessage(item) {
  return typeof item === 'string' ? item : item?.message ?? item?.says ?? item?.description ?? item?.error;
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function numeric(value) {
  return Number.isFinite(value) || (nonBlank(value) && Number.isFinite(Number(value)));
}

function validIssue(item) {
  if (typeof item === 'string') return nonBlank(item);
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const message = issueMessage(item);
  const rule = item.rule ?? item.code ?? item.check;
  const level = item.level ?? item.severity;
  const at = item.at ?? item.time;
  return (nonBlank(message) || nonBlank(rule)) &&
    (message == null || typeof message === 'string') &&
    (rule == null || nonBlank(rule) || Number.isFinite(rule)) &&
    (level == null || nonBlank(level)) &&
    (at == null || typeof at === 'string' || Number.isFinite(at));
}

// Keep a producer's explicit failure separate from individually waivable rules.
function recordSourceFailure(engine, summary, findings, domain = null, errors = []) {
  summary.error = Math.max(1, summary.error, errors.length);
  const message = issueMessage(errors[0]);
  findings.push({
    code: 'external.report_failed', at: null,
    message: `[${engine}] ${domain || 'Source'} check reported failure` + (typeof message === 'string' ? ': ' + message : ''),
    detail: { engine, domain, ...(errors.length ? { errors } : {}) },
  });
}

function loadAiAnimCheck(reportPath, report) {
  if (report.schema !== 'ai-anim.check/v1' || report.status !== 'complete') {
    return invalidReport(reportPath, 'ai-anim check report is incomplete or uses an unsupported schema');
  }
  const { ok, task, renderer, scope, skipped, findings: rules, errors } = report;
  if (typeof task !== 'string' || !task.trim() || !['legacy', 'remotion'].includes(renderer)
    || typeof scope?.strict !== 'boolean' || typeof scope?.quick !== 'boolean'
    || [scope.only, scope.variant, scope.style].some((v) => v != null && typeof v !== 'string')
    || !Array.isArray(skipped) || skipped.some((s) => typeof s?.what !== 'string' || typeof s?.why !== 'string')
    || !Array.isArray(errors) || errors.some((s) => typeof s !== 'string')
    || ok !== (errors.length === 0 && !(scope.strict && skipped.length))
    || !Array.isArray(rules)
    || rules.some((r) => typeof r?.code !== 'string' || !/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/.test(r.code)
      || !TIER_ORDER.includes(r.tier) || !Number.isSafeInteger(r.count) || r.count < 1
      || typeof r.detail !== 'string' || typeof r.waived !== 'boolean' || (r.waived && r.tier !== 'reflex'))
    || new Set(rules.map((r) => r.code)).size !== rules.length) {
    return invalidReport(reportPath, 'Malformed ai-anim check report');
  }

  /** @type {import('./tiers.mjs').Finding[]} */
  const findings = rules.map((r) => ({
    code: `ai-anim.${r.code}`,
    tier: r.tier,
    sourceWaived: r.waived,
    at: null,
    message: r.detail ? `[ai-anim:${r.code}] ${r.detail}` : `[ai-anim:${r.code}]`,
    detail: { engine: 'ai-anim', rule: r.code, count: r.count },
  }));
  if (!ok && !findings.some((f) => f.tier === 'floor')) {
    // A failed source run remains blocking even when the consuming gate is not strict.
    findings.push({
      code: 'ai-anim.report.failed', tier: 'floor', at: null,
      message: `[ai-anim] Source check failed: ${errors[0] ?? `${skipped.length} checks skipped under --strict`}`,
      detail: { engine: 'ai-anim', errors },
    });
  }
  if (skipped.length || scope.quick || scope.only) {
    findings.push({
      code: 'ai-anim.report.partial_coverage', tier: 'reflex', at: null,
      message: `[ai-anim] Partial coverage: ${skipped.length} skipped entries${scope.quick ? ', quick sampling' : ''}${scope.only ? ', selected segments' : ''}`,
      detail: { engine: 'ai-anim', scope, skipped },
    });
  }
  return {
    ok,
    engine: 'ai-anim',
    path: reportPath,
    source: { task, renderer, scope, skipped, errors },
    summary: {
      error: findings.filter((f) => f.tier === 'floor').length,
      warn: findings.filter((f) => f.tier === 'reflex' && !f.sourceWaived).length,
      note: findings.filter((f) => f.tier === 'finish').length,
      passed: 0,
    },
    findings,
  };
}

/**
 * Load and normalize an ai-anim, raea, or HyperFrames check report.
 *
 * Missing, unreadable, corrupt, or unrecognized reports emit `external.invalid_report` (`floor`).
 *
 * @param {string} reportPath
 */
export function loadExternalReport(reportPath) {
  if (!reportPath || !existsSync(reportPath)) {
    return invalidReport(reportPath, `External QA report not found: ${reportPath}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(reportPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return invalidReport(reportPath, `Failed to parse external QA report JSON: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object') {
    return invalidReport(reportPath, 'External QA report must be a JSON object');
  }
  if (typeof parsed.schema === 'string' && parsed.schema.startsWith('ai-anim.check/')) {
    return loadAiAnimCheck(reportPath, parsed);
  }

  const errors = 'errors' in parsed ? parsed.errors : [];
  if (!Array.isArray(errors) || !errors.every(validIssue)) {
    return invalidReport(reportPath, 'Malformed external QA report errors');
  }
  // HyperFrames can also emit aggregate passed/findings arrays and fps.
  const hasHfDomain = HYPERFRAMES_DOMAINS.some((d) => d in parsed);

  // 1. raea check -o check.json
  if (!hasHfDomain && Array.isArray(parsed.findings) && (typeof parsed.fps === 'number' || Array.isArray(parsed.passed))) {
    if (('ok' in parsed && typeof parsed.ok !== 'boolean') ||
        (parsed.fps != null && !numeric(parsed.fps)) ||
        parsed.findings.some((f) => !nonBlank(f?.check) || !nonBlank(f.level) ||
          (f.says != null && typeof f.says !== 'string') ||
          (f.frames != null && (!Array.isArray(f.frames) || !f.frames.every(numeric))))) {
      return invalidReport(reportPath, 'Malformed raea check report');
    }
    const fps = Number(parsed.fps);
    const summary = { error: 0, warn: 0, note: 0, passed: Array.isArray(parsed.passed) ? parsed.passed.length : 0 };
    const findings = parsed.findings.map((f) => {
      const code = mapSeverityToCode(f?.level);
      if (code === 'external.error') summary.error++;
      else if (code === 'external.warn') summary.warn++;
      else summary.note++;

      const at = f.frames?.length && fps > 0
        ? Number((Number(f.frames[0]) / fps).toFixed(3))
        : null;
      const rule = String(f?.check || 'unknown');
      const says = String(f?.says || rule);
      return {
        code,
        at,
        message: `[raea:${rule}] ${says}`,
        detail: {
          engine: 'raea',
          rule,
          frames: Array.isArray(f?.frames) ? f.frames : null,
          about: Array.isArray(f?.about) ? f.about : [],
          measure: f?.measure ?? null,
          fix: f?.fix ?? null,
          by: f?.by ?? null,
        },
      };
    });

    if (parsed.ok === false || errors.length) recordSourceFailure('raea', summary, findings, null, errors);
    return {
      ok: summary.error === 0,
      engine: 'raea',
      path: reportPath,
      summary,
      findings,
    };
  }

  // 2. hyperframes check --json
  if (typeof parsed.ok === 'boolean' && hasHfDomain) {
    const summary = { error: 0, warn: 0, note: 0, passed: 0 };
    /** @type {Array<{ code: string, at: number|null, message: string, detail: any }>} */
    const findings = [];

    let failedDomain = null;
    for (const domain of [...HYPERFRAMES_DOMAINS, 'root']) {
      const root = domain === 'root';
      if (!root && !(domain in parsed)) continue;
      const sec = root ? parsed : parsed[domain];
      // Top-level errors and ok describe the run itself, not another rule.
      const fields = root ? ['findings', 'issues', 'warnings'] : ['findings', 'issues', 'errors', 'warnings'];
      if (!sec || typeof sec !== 'object' || Array.isArray(sec) ||
          (sec.ok === false && sec.message != null && typeof sec.message !== 'string') ||
          ('ok' in sec ? typeof sec.ok !== 'boolean' : !fields.some((k) => k in sec)) ||
          fields.some((k) => k in sec && (!Array.isArray(sec[k]) || !sec[k].every(validIssue)))) {
        return invalidReport(reportPath, `Malformed HyperFrames ${domain} check`);
      }
      if (!root && sec.ok === false) failedDomain ??= domain;

      const items = [];
      for (const field of fields) {
        for (const raw of sec[field] ?? []) {
          const item = typeof raw === 'string' ? { message: raw } : raw;
          if (field === 'errors') item.level = 'error';
          if (field === 'warnings') item.level ??= item.severity ?? 'warn';
          items.push(item);
        }
      }

      if (root && items.length === 0) continue;
      if (items.length === 0 && sec.ok === false) {
        items.push({ level: 'error', rule: `${domain}.failed`, message: sec.message || `${domain} check failed` });
      } else if (items.length === 0 && sec.ok === true) {
        summary.passed++;
      }

      for (const item of items) {
        const code = mapSeverityToCode(item.level ?? item.severity ?? (sec.ok === false ? 'error' : 'warn'));
        if (code === 'external.error') summary.error++;
        else if (code === 'external.warn') summary.warn++;
        else summary.note++;

        const rule = String(item.rule ?? item.code ?? item.check ?? `${domain}.issue`);
        const msg = String(issueMessage(item) ?? rule);
        const at = Number.isFinite(Number(item.at ?? item.time)) ? Number(item.at ?? item.time) : null;
        findings.push({
          code,
          at,
          message: `[hyperframes:${domain}/${rule}] ${msg}`,
          detail: {
            engine: 'hyperframes',
            domain,
            rule,
            target: item.target ?? item.selector ?? item.file ?? null,
            fix: item.fix ?? null,
          },
        });
      }
    }

    if (parsed.ok === false || failedDomain || errors.length) {
      recordSourceFailure('hyperframes', summary, findings, failedDomain, errors);
    }
    return {
      ok: summary.error === 0,
      engine: 'hyperframes',
      path: reportPath,
      summary,
      findings,
    };
  }

  return invalidReport(reportPath, `Unrecognized external QA report schema: ${reportPath}`);
}

/**
 * Inspect a raea render.json file for text elements smaller than minHeightRatio (default 4% of video height)
 * which become illegible on mobile screens.
 * @param {string} renderJsonPath
 * @param {{ minHeightRatio?: number }} [opts]
 */
export function checkRenderJsonTextLegibility(renderJsonPath, opts = {}) {
  const minRatio = opts.minHeightRatio ?? 0.04;
  if (!existsSync(renderJsonPath)) {
    throw new Error(`Render JSON not found: ${renderJsonPath}`);
  }
  const doc = JSON.parse(readFileSync(renderJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  const height = Number(doc?.height);
  const fps = Number(doc?.fps) || 30;
  const frames = Array.isArray(doc?.frames) ? doc.frames : [];
  if (!Number.isFinite(height) || height <= 0 || !frames.length ||
      frames.some((frame) => !frame || typeof frame !== 'object' || Array.isArray(frame) ||
        ('text' in frame && !Array.isArray(frame.text)))) {
    const { findings } = invalidReport(renderJsonPath, 'Render JSON requires positive height and valid frames');
    return { checked: false, reason: 'missing_height_or_frames', smallTexts: [], findings };
  }
  const minPx = height * minRatio;
  /** @type {Map<string, { text: string, sizePx: number, ratio: number, firstSec: number }>} */
  const seen = new Map();
  for (const fr of frames) {
    const texts = Array.isArray(fr?.text) ? fr.text : [];
    const sec = Number(((Number(fr?.frame) || 0) / fps).toFixed(2));
    for (const t of texts) {
      if (t?.opacity !== undefined && Number(t.opacity) <= 0.1) continue;
      const str = String(t?.text ?? '').trim();
      if (!str) continue;
      const sizePx = Number(t?.size) || Number(t?.box?.h ?? t?.box?.height ?? 0);
      if (!(sizePx > 0)) continue;
      if (sizePx < minPx) {
        const key = `${str}@${Math.round(sizePx)}`;
        if (!seen.has(key)) {
          seen.set(key, { text: str.slice(0, 48), sizePx: Number(sizePx.toFixed(1)), ratio: Number((sizePx / height).toFixed(4)), firstSec: sec });
        }
      }
    }
  }
  const smallTexts = [...seen.values()].sort((a, b) => a.sizePx - b.sizePx);
  const findings = smallTexts.length
    ? [{
        code: 'layout.text_too_small',
        at: smallTexts[0].firstSec,
        message: `${smallTexts.length} text element(s) below ${Math.round(minRatio * 100)}% frame height (${Math.round(minPx)}px): smallest "${smallTexts[0].text}" at ${smallTexts[0].sizePx}px (${(smallTexts[0].ratio * 100).toFixed(1)}%)`,
      }]
    : [];
  return { checked: true, height, minPx: Number(minPx.toFixed(1)), smallTexts, findings };
}
