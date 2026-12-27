// @ts-check
import { parseAssCues, parseCaptionsInput } from './captions-formats.mjs';
import { decodeEntities } from './text-entities.mjs';

const TECHNICAL_JSON_KEYS = new Set([
  'width', 'height', 'fps', 'duration', 'durationinframes', 'frame', 'frames',
  'seed', 'opacity', 'scale', 'volume', 'bpm', 'color', 'background',
  'backgroundcolor', 'bg', 'src', 'url', 'href', 'path', 'file', 'id', 'key',
  'layoutmode', 'fontsize', 'fontfamily', 'x', 'y', 'z', 'padding', 'margin',
  'borderradius', 'delay', 'start', 'end', 'from', 'to', 'index', 'type',
  'kind', 'format', 'codec', 'version', 'schema',
]);

const MANIM_TEXT_CALL_RE = /\b(?:Text|Title|MarkupText|Paragraph|Tex|MathTex|Code|BulletedList)\s*$/;
const COPY_DICT_KEY_RE = /['"]?(?:text|caption|subtitle|title|headline|narration|voiceover|copy|body|stat|metric|claim)['"]?\s*:\s*$/i;
const PYTHON_COPY_ARG_RE = /\b(?:text|caption|subtitle|title|headline|narration|voiceover|copy|body|stat|metric|claim|code_string)\s*=\s*$/i;

/**
 * Normalize a rendered text string for run folding by stripping ASCII digits.
 * @param {string} text
 * @returns {string}
 */
function normalizeRenderKey(text) {
  return String(text).replace(/[+−－-]?\d+(?:,\d{3})*(?:\.\d+)?/g, '#')
    .replace(/％/g, '%').replace(/\s+/g, ' ').trim().toLowerCase();
}

function renderFrameNumber(value, index) {
  if (value === undefined) return index;
  const frame = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(frame) && frame >= 0 ? frame : null;
}

function isRenderReport(parsed) {
  return Number.isFinite(parsed?.fps) && parsed.fps > 0 && Array.isArray(parsed.frames) &&
    parsed.frames.some(frame => Array.isArray(frame?.text) && frame.text.some(e => e && typeof e === 'object' && 'text' in e));
}

/**
 * Extract settled rendered text from `raea` `*.render.json`, folding consecutive-frame
 * counters (`0% -> 42% -> 98.5%`) and typewriter prefix growth (`"Re" -> "Ren" -> "Render 98.5%"`)
 * so intermediate animation frames do not trigger false positives.
 *
 * @param {any} parsed
 * @returns {Array<{ lineNo: number, location: string, text: string }>}
 */
export function extractRaeaRenderText(parsed) {
  if (!isRenderReport(parsed)) return [];

  /** @typedef {{fromFrame:number, toFrame:number, text:string, key:string, position:string}} Run */
  /** @type {Run[]} */
  let active = [];
  let previousFrame = null;
  const out = [];
  const flush = (run) => out.push({
    lineNo: run.fromFrame, location: `frame ${run.fromFrame}-${run.toFrame}`, text: run.text,
  });
  for (const [index, frame] of parsed.frames.entries()) {
    const frameNo = renderFrameNumber(frame?.frame, index);
    // Invalid labels still have a display index but cannot establish continuity.
    if (previousFrame === null || previousFrame + 1 !== frameNo) {
      for (const run of active) flush(run);
      active = [];
    }
    previousFrame = frameNo;
    const n = frameNo ?? index;
    /** @type {Run[]} */
    const next = [];
    for (const entry of Array.isArray(frame?.text) ? frame.text : []) {
      if (entry?.opacity !== undefined && !(Number(entry.opacity) > 0.05)) continue;
      const text = String(entry?.text ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const box = entry.box;
      const x = box?.x ?? box?.left ?? box?.[0];
      const y = box?.y ?? box?.top ?? box?.[1];
      const id = [entry.id, entry.key].find(v => typeof v === 'string' ? v.trim() : Number.isFinite(v));
      const position = id !== undefined ? `id:${id}` : (Number.isFinite(x) && Number.isFinite(y) ? `xy:${x},${y}` : '');
      next.push({ fromFrame: n, toFrame: n, text, key: normalizeRenderKey(text), position });
    }

    // Reserve stable labels first. Two counters with the same template can coexist.
    const unused = new Set(active);
    const pending = new Set(next);
    for (const matches of [
      (prev, cur) => prev.text === cur.text,
      (prev, cur) => prev.key === cur.key,
      (prev, cur) => cur.text.startsWith(prev.text),
    ]) {
      for (const cur of pending) {
        for (const prev of unused) {
          if (prev.position !== cur.position || !matches(prev, cur)) continue;
          cur.fromFrame = prev.fromFrame;
          unused.delete(prev);
          pending.delete(cur);
          break;
        }
      }
    }
    for (const run of unused) flush(run);
    active = next;
  }
  for (const run of active) flush(run);

  return out.sort((a, b) => a.lineNo - b.lineNo);
}

/**
 * Extract visible text nodes and `data-composition-variables` string defaults from `.html`/`.htm`.
 * @param {string} source
 * @returns {Array<{ lineNo: number, text: string }>}
 */
export function extractHtmlVisibleLines(source) {
  const src = String(source ?? '').replace(/\r\n?/g, '\n');
  const tagStart = /<(\/?)([a-z][\w.:-]*|!doctype)(?=[\s/>])/iy;
  const attribute = /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/y;
  const inline = /^(?:a|abbr|b|bdi|bdo|cite|code|data|del|dfn|em|font|i|ins|kbd|label|mark|q|s|samp|small|span|strong|sub|sup|time|tspan|u|var|wbr)$/;
  const lines = [];
  let lineNo = 1;
  let i = 0;
  let buf = '';
  let bufLine = 1;
  let boundary = '';

  const pushText = (text, startLine = lineNo) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const last = lines.at(-1);
    if (last?.lineNo === startLine) last.text += ' ' + clean;
    else lines.push({ lineNo: startLine, text: clean });
  };
  const flush = () => {
    if (buf) pushText(buf, bufLine);
    buf = '';
    boundary = '';
  };
  // Even invisible markup and raw text can span multiple source lines.
  const skipTo = (end, inComment = false) => {
    while (i < end) {
      if (src[i++] === '\n') {
        // Count comment lines without splitting a visible number at an invisible newline.
        if (!inComment) flush();
        lineNo++;
      }
    }
  };

  while (i < src.length) {
    if (src.startsWith('<!--', i)) {
      const end = src.indexOf('-->', i + 4);
      skipTo(end < 0 ? src.length : end + 3, true);
      continue;
    }
    tagStart.lastIndex = i;
    const tag = src[i] === '<' && tagStart.exec(src);
    if (!tag) {
      if (src[i] === '\n') {
        skipTo(i + 1);
        continue;
      }
      const start = i++;
      while (i < src.length && src[i] !== '<' && src[i] !== '\n') i++;
      const text = decodeEntities(src.slice(start, i));
      // Across a multiline comment, keep the first line only for a continued number.
      if (buf && bufLine !== lineNo) {
        const continuesNumber = /[\d.,−－-]$/.test(buf) && /^(?:[\d.,]|\s*[%％×倍亿万千百xkmb])/i.test(text);
        if (!continuesNumber) flush();
      }
      // Separate labels from values and sibling counters from each other.
      // Comments and formatting inside one number leave its digits together.
      if (/^[\d−－-]/.test(text) && (/[A-Za-z_]$/.test(buf) || (boundary === 'siblings' && /\d$/.test(buf)))) flush();
      if (!buf) bufLine = lineNo;
      buf += text;
      boundary = '';
      continue;
    }

    const closing = Boolean(tag[1]);
    const name = tag[2].toLowerCase();
    const raw = name === 'script' || name === 'style';
    // Inline formatting can split a single claim such as <b>3</b>.2<span>x</span>.
    if (!inline.test(name)) flush();
    else if (closing) boundary = 'closed';
    else if (boundary === 'closed') boundary = 'siblings';
    i = tagStart.lastIndex;
    let seenVariables = false;
    while (i < src.length && src[i] !== '>') {
      attribute.lastIndex = i;
      const attr = attribute.exec(src);
      if (!attr) {
        skipTo(i + 1);
        continue;
      }
      if (!closing && !raw && !seenVariables && attr[1].toLowerCase() === 'data-composition-variables') {
        seenVariables = true;
        try {
          const vars = JSON.parse(decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? ''));
          if (Array.isArray(vars)) {
            for (const v of vars) {
              if (v?.type === 'string' && typeof v.default === 'string') {
                flush();
                pushText(v.default);
              }
            }
          }
        } catch { /* A malformed variable list must not hide later visible text. */ }
      }
      skipTo(attribute.lastIndex);
    }
    if (i < src.length) i++;
    if (raw && !closing) {
      const close = name === 'script' ? /<\/script\s*\/?>/gi : /<\/style\s*\/?>/gi;
      close.lastIndex = i;
      skipTo(close.test(src) ? close.lastIndex : src.length);
    }
  }
  flush();
  return lines;
}

/**
 * Extract string literals from Python Manim calls, voiceover scripts, and copy dicts.
 * @param {string} source
 * @returns {Array<{ lineNo: number, text: string }>}
 */
export function extractPythonManimLines(source) {
  const src = String(source ?? '').replace(/\r\n?/g, '\n');
  const calls = [];
  /** @type {Map<number, string[]>} */
  const byLine = new Map();

  let lineNo = 1;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') { lineNo++; i++; continue; }

    // Comment outside strings
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if ('([{'.includes(ch)) {
      calls.push(ch === '(' && MANIM_TEXT_CALL_RE.test(src.slice(Math.max(0, i - 64), i)));
    } else if (')]}'.includes(ch)) calls.pop();

    // String prefix (r, f, u, b, rf, fr) + quote
    let prefix = '';
    let qStart = i;
    if ((ch === 'r' || ch === 'R' || ch === 'f' || ch === 'F' || ch === 'u' || ch === 'U' || ch === 'b' || ch === 'B')) {
      const c2 = src[i + 1];
      if (c2 === '\'' || c2 === '"') {
        prefix = ch.toLowerCase();
        qStart = i + 1;
      } else if ((c2 === 'r' || c2 === 'R' || c2 === 'f' || c2 === 'F') && (src[i + 2] === '\'' || src[i + 2] === '"')) {
        prefix = (ch + c2).toLowerCase();
        qStart = i + 2;
      }
    }

    const qChar = src[qStart];
    if (qChar === '\'' || qChar === '"') {
      const isTriple = src[qStart + 1] === qChar && src[qStart + 2] === qChar;
      const delim = isTriple ? qChar.repeat(3) : qChar;
      const startLine = lineNo;
      const prefixBefore = src.slice(Math.max(0, i - 128), i);
      const visible = PYTHON_COPY_ARG_RE.test(prefixBefore) || COPY_DICT_KEY_RE.test(prefixBefore) ||
        (calls.at(-1) && !/\b\w+\s*=\s*$/.test(prefixBefore));

      let j = qStart + delim.length;
      let content = '';
      while (j < src.length) {
        if (src[j] === '\n') lineNo++;
        if (src[j] === '\\' && j + 1 < src.length) {
          if (src[j + 1] === '\n') lineNo++;
          content += src[j] + src[j + 1];
          j += 2;
          continue;
        }
        if (src.startsWith(delim, j)) {
          j += delim.length;
          break;
        }
        content += src[j];
        j++;
      }

      if (visible) {
        const parts = (prefix.includes('f') ? content.replace(/\{[^}\n]*\}/g, ' ') : content).split('\n');
        for (const [offset, part] of parts.entries()) {
          const cleaned = part.replace(/\\%/g, '%').replace(/\s+/g, ' ').trim();
          if (!cleaned) continue;
          const line = startLine + offset;
          if (!byLine.has(line)) byLine.set(line, []);
          byLine.get(line).push(cleaned);
        }
      }
      i = j;
      continue;
    }

    i++;
  }

  return [...byLine.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([ln, parts]) => ({ lineNo: ln, text: parts.join(' ') }));
}

/**
 * Extract visible dialogue text lines from `.ass` / `.ssa` subtitles.
 * @param {string} source
 * @returns {Array<{ lineNo: number, text: string }>}
 */
export function extractAssTextLines(source) {
  return parseAssCues(source)
    .filter((c) => c.text.trim().length > 0)
    .map((c) => ({ lineNo: c.lineNo, text: c.text }));
}

function isTechnicalStringValue(val) {
  const s = val.trim();
  if (!s) return true;
  if (/^#[0-9a-f]{3,8}$/i.test(s)) return true;
  if (/^(?:https?:\/\/|file:\/\/|\/|\.\/|\.\.\/)/i.test(s)) return true;
  if (/^[a-z0-9_-]+\.(?:png|jpe?g|webp|svg|mp4|mov|webm|mp3|wav|woff2?|ttf|css|json|mjs|js|tsx?)$/i.test(s)) return true;
  return false;
}

/**
 * Extract human-readable text lines from structured JSON (`render.json`, captions/words JSON, or config JSON).
 * @param {string} rawText
 * @returns {Array<{ lineNo: number, location?: string, text: string }>}
 */
export function extractStructuredJsonLines(rawText) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch {
    return String(rawText ?? '')
      .split(/\r?\n/)
      .map((l, idx) => ({ lineNo: idx + 1, text: l }))
      .filter((item) => item.text.trim().length > 0);
  }

  // 1. raea render.json
  if (isRenderReport(parsed)) return extractRaeaRenderText(parsed);

  // 2. Captions / word-timestamp JSON (grouped into sentences so "98" + "%" stay joined)
  try {
    const cap = parseCaptionsInput(rawText, '.json', { granularity: 'auto' });
    if (cap.cues.some(c => c.text.trim())) {
      return cap.cues
        .filter((c) => c.text.trim().length > 0)
        .map((c) => ({ lineNo: c.lineNo, text: c.text }));
    }
    if (cap && cap.format === 'json-empty') return [];
  } catch { /* fall through to config JSON traversal */ }

  // 3. Config JSON (Remotion inputProps.json / HyperFrames variables.json)
  /** @type {Array<{ lineNo: number, text: string }>} */
  const out = [];
  let seq = 0;
  const walk = (node, keyName = '') => {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      if (TECHNICAL_JSON_KEYS.has(keyName.toLowerCase())) return;
      if (isTechnicalStringValue(node)) return;
      seq++;
      out.push({ lineNo: seq, text: node.trim() });
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, keyName);
      return;
    }
    if (typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (TECHNICAL_JSON_KEYS.has(k.toLowerCase())) continue;
        walk(v, k);
      }
    }
  };
  walk(parsed);
  return out;
}
