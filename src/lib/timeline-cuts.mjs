// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Parse a time value in seconds (supports number, "3.5", "3.5s", "3500ms").
 * @param {any} raw
 * @returns {number}
 */
function parseSecondsValue(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return NaN;
  if (s.endsWith('ms')) {
    const v = Number(s.slice(0, -2).trim());
    return Number.isFinite(v) ? v / 1000 : NaN;
  }
  if (s.endsWith('s')) {
    const v = Number(s.slice(0, -1).trim());
    return Number.isFinite(v) ? v : NaN;
  }
  const v = Number(s);
  return Number.isFinite(v) ? v : NaN;
}

function finalizeCuts(rawCuts) {
  const sorted = rawCuts
    .map((x) => Number(Number(x).toFixed(3)))
    .filter((x) => Number.isFinite(x) && x > 0.02)
    .sort((a, b) => a - b);
  const deduped = [];
  for (const t of sorted) {
    if (!deduped.length || t - deduped[deduped.length - 1] >= 0.05) {
      deduped.push(t);
    }
  }
  return deduped;
}

/**
 * Extract cut timestamps (in seconds) from engine timeline artifacts:
 *   - `raea` `scenes.json` (`start` sec or `from / fps` frames)
 *   - `ai-anim` `*.timing.json` (`segments[]` / `scenes[]` with `start` sec)
 *   - HyperFrames `index.html` (`data-start` on non-caption/non-audio elements)
 *
 * @param {string} timelinePath
 * @param {{ fps?: number }} [opts]
 * @returns {{ kind: string, cuts: number[] }}
 */
export function extractTimelineCuts(timelinePath, opts = {}) {
  if (!timelinePath || !existsSync(timelinePath)) {
    throw new Error(`Timeline file not found: ${timelinePath}`);
  }
  const raw = readFileSync(timelinePath, 'utf8');
  const ext = path.extname(timelinePath).toLowerCase();

  if (ext === '.html' || ext === '.htm') {
    const cuts = [];
    const tagRe = /<([a-z][a-z0-9:-]*)\b([^>]*\bdata-start\s*=[^>]*)>/gi;
    const html = raw.replace(/<!--[\s\S]*?-->/g, ' ');
    for (const m of html.matchAll(tagRe)) {
      const tagName = m[1].toLowerCase();
      const attrs = m[2];
      if (tagName === 'audio') continue;
      if (/data-track-kind\s*=\s*(['"])captions\1/i.test(attrs)) continue;
      const startMatch = attrs.match(/\bdata-start\s*=\s*(['"])([^'"]+)\1/i);
      if (!startMatch) continue;
      const sec = parseSecondsValue(startMatch[2]);
      if (Number.isFinite(sec)) cuts.push(sec);
    }
    return { kind: 'hyperframes-html', cuts: finalizeCuts(cuts) };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse timeline JSON: ${err.message}`);
  }

  const defaultFps = Number(opts.fps) > 0 ? Number(opts.fps) : 30;
  const fps = Number(parsed?.fps) > 0 ? Number(parsed.fps) : defaultFps;

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const items = Array.isArray(parsed.segments)
      ? parsed.segments
      : (Array.isArray(parsed.scenes) ? parsed.scenes : null);
    if (items) {
      const isRaea = items.some((s) => s && typeof s === 'object' && ('from' in s || 'to' in s));
      const kind = Array.isArray(parsed.segments) ? 'ai-anim-timing' : (isRaea ? 'raea-scenes' : 'timeline-scenes');
      const cuts = items.map((s) => {
        if (s && typeof s === 'object') {
          if (s.start !== undefined) return Number(s.start);
          if (s.from !== undefined) return Number(s.from) / fps;
        }
        return NaN;
      });
      return { kind, cuts: finalizeCuts(cuts) };
    }
  }

  if (Array.isArray(parsed)) {
    const isRaea = parsed.some((s) => s && typeof s === 'object' && ('from' in s || 'to' in s));
    const cuts = parsed.map((s) => {
      if (s && typeof s === 'object') {
        if (s.start !== undefined) return Number(s.start);
        if (s.from !== undefined) return Number(s.from) / fps;
      }
      return NaN;
    });
    return { kind: isRaea ? 'raea-scenes' : 'timeline-array', cuts: finalizeCuts(cuts) };
  }

  throw new Error(`Unrecognized timeline format in ${timelinePath}`);
}
