// @ts-check
import { decodeEntities } from './text-entities.mjs';

const NO_LEADING_SPACE_RE = /^[,.;:!?%)\]}，。！？；：、）】》」』]/;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
const SENTENCE_END_RE = /[.!?。！？]$/;

/**
 * Parse SRT or VTT timestamp string to seconds.
 * @param {string} ts
 * @param {boolean} isVtt
 * @returns {number}
 */
function parseTimestampSec(ts, isVtt) {
  const m = ts.match(isVtt
    ? /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/
    : /^(\d{2,}):([0-5]\d):([0-5]\d)[,.](\d{3})$/);
  return m ? Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000 : NaN;
}

/**
 * Parse ASS/SSA timestamp (H:MM:SS.cc) to seconds.
 * @param {string} ts
 * @returns {number}
 */
function parseAssTimestampSec(ts) {
  const m = String(ts).trim().match(/^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?$/);
  if (!m) return NaN;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const fracStr = m[4] ?? '0';
  const frac = Number(fracStr) / (fracStr.length === 3 ? 1000 : fracStr.length === 2 ? 100 : 10);
  return h * 3600 + min * 60 + sec + frac;
}

/**
 * Read SRT/VTT cue blocks once for both the timing and fact checks.
 * @param {string} text
 * @param {string} ext
 */
function readSubtitleBlocks(text, ext) {
  const lines = String(text ?? '').split(/\r\n?|\n/);
  const isVtt = ext.toLowerCase() === '.vtt';
  const blocks = [];

  for (let i = 0; i < lines.length;) {
    const first = lines[i].trim();
    if (!first) { i++; continue; }
    const blockStart = i++;
    while (i < lines.length && lines[i].trim()) i++;
    // A timing line after a block keyword makes that keyword the cue ID.
    // Keep malformed timestamps too, so alignment can report the source line.
    const followsWithTiming = blockStart + 1 < i && lines[blockStart + 1].includes('-->');
    if (isVtt && blockStart === 0 && /^WEBVTT(?:[ \t]|$)/.test(first)) continue;
    if (isVtt && !followsWithTiming && (/^NOTE(?:[ \t]|$)/.test(first) || first === 'STYLE' || first === 'REGION')) continue;

    const hasId = !first.includes('-->') && (followsWithTiming || !isVtt && /^\d+$/.test(first));
    const timingIdx = blockStart + Number(hasId);
    const timing = timingIdx < i ? lines[timingIdx].trim() : '';
    const pieces = timing.split('-->');
    const start = pieces.length === 2 ? parseTimestampSec(pieces[0].trim(), isVtt) : NaN;
    const endToken = pieces[1]?.trim().split(/\s+/, 1)[0] ?? '';
    const end = pieces.length === 2 ? parseTimestampSec(endToken, isVtt) : NaN;
    const body = [];
    for (let j = timingIdx + Number(pieces.length >= 2); j < i; j++) {
      const cleaned = lines[j].replace(/<[^>]+>/g, '').replace(/\{\\[^}]+\}/g, '').replace(/\s+/g, ' ').trim();
      if (cleaned) body.push({ lineNo: j + 1, text: decodeEntities(cleaned) });
    }
    blocks.push({ start, end, lineNo: Math.min(timingIdx + 1, i), body });
  }
  return blocks;
}

/** @param {string} text @param {string} [ext] */
export function parseSrtOrVttCues(text, ext = '.srt') {
  return readSubtitleBlocks(text, ext).map(({ body, ...timing }, idx) => ({
    ...timing, index: idx + 1, text: body.map((line) => line.text).join(' '),
  }));
}

/** @param {string} text @param {string} ext */
export function extractSubtitleTextLines(text, ext) {
  return readSubtitleBlocks(text, ext).flatMap((block) => block.body);
}

/**
 * Parse `.ass` / `.ssa` `[Events]` `Dialogue:` rows.
 * @param {string} text
 * @returns {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>}
 */
export function parseAssCues(text) {
  const lines = String(text ?? '').split(/\r\n?|\n/);
  /** @type {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>} */
  const cues = [];
  let inEvents = false;
  let formatCols = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith(';')) continue;
    if (trimmed.startsWith('[')) {
      inEvents = /^\[events\]$/i.test(trimmed);
      continue;
    }
    if (!inEvents) continue;

    if (/^Format:/i.test(trimmed)) {
      formatCols = trimmed.slice(7).split(',').map((c) => c.trim());
      continue;
    }
    if (!/^Dialogue:/i.test(trimmed)) continue;

    const payload = trimmed.slice(9).trim();
    const textColIdx = formatCols.findIndex((c) => c.toLowerCase() === 'text');
    const startColIdx = formatCols.findIndex((c) => c.toLowerCase() === 'start');
    const endColIdx = formatCols.findIndex((c) => c.toLowerCase() === 'end');
    const parts = [];
    let rest = payload;
    for (let c = 0; c < formatCols.length - 1; c++) {
      const comma = rest.indexOf(',');
      if (comma < 0) break;
      parts.push(rest.slice(0, comma).trim());
      rest = rest.slice(comma + 1);
    }
    parts.push(rest.trim());

    const validColumns = startColIdx >= 0 && endColIdx >= 0 && textColIdx === formatCols.length - 1 &&
      parts.length === formatCols.length && new Set(formatCols.map((c) => c.toLowerCase())).size === formatCols.length;
    const start = validColumns ? parseAssTimestampSec(parts[startColIdx]) : NaN;
    const end = validColumns ? parseAssTimestampSec(parts[endColIdx]) : NaN;
    const rawDialogue = parts[textColIdx] ?? '';
    const cleaned = rawDialogue
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\[Nnh]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    cues.push({
      index: cues.length + 1,
      start,
      end,
      text: cleaned,
      lineNo: i + 1,
    });
  }

  return cues;
}

/**
 * Compute median of numeric array.
 * @param {number[]} arr
 * @returns {number}
 */
function median(arr) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Count Latin words and CJK characters in a string.
 * @param {string} text
 */
function countTokensAndCjk(text) {
  const s = String(text ?? '').trim();
  if (!s) return { words: 0, cjk: 0 };
  let cjk = 0;
  for (const ch of s) {
    if (CJK_CHAR_RE.test(ch)) cjk++;
  }
  const nonCjk = s.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').trim();
  const words = nonCjk ? nonCjk.split(/\s+/).filter(Boolean).length : 0;
  return { words, cjk };
}

/**
 * Append a token onto an existing phrase buffer without ugly spaces before punctuation or between CJK chars.
 * @param {string} current
 * @param {string} nextToken
 * @returns {string}
 */
function joinToken(current, nextToken) {
  const tok = String(nextToken ?? '').trim();
  if (!tok) return current;
  if (!current) return tok;
  if (NO_LEADING_SPACE_RE.test(tok)) return current + tok;
  const lastChar = current[current.length - 1];
  const firstChar = tok[0];
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return current + tok;
  }
  return `${current} ${tok}`;
}

/**
 * Group word-level caption items into natural phrase cues.
 * @param {Array<{ index: number, start: number, end: number, text: string, lineNo: number, pageBreakAfter?: boolean }>} words
 * @param {{ gapSec?: number, maxSpanSec?: number, maxWords?: number, maxCjk?: number }} [opts]
 * @returns {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>}
 */
export function groupWordCues(words, opts = {}) {
  if (!Array.isArray(words) || words.length === 0) return [];
  const gapSec = opts.gapSec ?? 0.35;
  const maxSpanSec = opts.maxSpanSec ?? 3.5;
  const maxWords = opts.maxWords ?? 10;
  const maxCjk = opts.maxCjk ?? 20;

  /** @type {Array<{ index: number, start: number, end: number, text: string, lineNo: number }>} */
  const groups = [];
  let cur = null;

  const flush = () => {
    if (!cur) return;
    groups.push({
      index: groups.length + 1,
      start: cur.start,
      end: cur.end,
      text: cur.text.trim(),
      lineNo: cur.lineNo,
    });
    cur = null;
  };

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const token = String(w.text ?? '').trim();
    if (!Number.isFinite(w.start) || !Number.isFinite(w.end) || w.start < 0 || w.end <= w.start) {
      flush();
      groups.push({
        index: groups.length + 1,
        start: w.start,
        end: w.end,
        text: token,
        lineNo: w.lineNo ?? i + 1,
      });
      continue;
    }

    if (!cur) {
      cur = {
        start: w.start,
        end: w.end,
        text: token,
        lineNo: w.lineNo ?? i + 1,
      };
    } else {
      const gap = w.start - cur.end;
      const nextText = joinToken(cur.text, token);
      const span = w.end - cur.start;
      const counts = countTokensAndCjk(nextText);
      const shouldBreakBefore =
        gap >= gapSec ||
        span > maxSpanSec ||
        counts.words > maxWords ||
        counts.cjk > maxCjk;

      if (shouldBreakBefore) {
        flush();
        cur = {
          start: w.start,
          end: w.end,
          text: token,
          lineNo: w.lineNo ?? i + 1,
        };
      } else {
        cur.end = Math.max(cur.end, w.end);
        cur.text = nextText;
      }
    }

    if (w.pageBreakAfter === true || SENTENCE_END_RE.test(token)) {
      flush();
    }
  }
  flush();
  return groups;
}

/** Preserve malformed items so the raw timing check can report their original indices. */
function timeNumber(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && value.trim() ? Number(value) : NaN;
}

/**
 * Parse JSON caption/word formats into canonical cue items.
 * @param {string} rawText
 * @param {{ fps?: number }} [opts]
 */
function parseJsonCaptions(rawText, opts = {}) {
  let parsed;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`Invalid captions JSON: ${err.message}`);
  }

  let format;
  let items;
  let rawGranularity = 'word';
  let startKey = 'start';
  let endKey = 'end';
  let units = 1;
  let inferEnd = false;
  if (Array.isArray(parsed)) {
    items = parsed;
    if (!items.length) return { format: 'json-empty', rawGranularity: 'cue', rawItems: [] };
    const first = items.find(row => row && typeof row === 'object' &&
      ('startMs' in row || 'from' in row || 'start' in row));
    if (first && 'startMs' in first) {
      format = 'remotion-captions-json';
      startKey = 'startMs';
      endKey = 'endMs';
      units = 1000;
    } else if (first && 'from' in first && 'text' in first) {
      format = 'raea-words-frames';
      startKey = 'from';
      endKey = 'to';
      units = opts.fps ?? 30;
      if (!Number.isFinite(units) || units <= 0) throw new Error('Caption fps must be positive');
      inferEnd = true;
    } else if (first && 'start' in first && ('text' in first || 'word' in first)) {
      const isHyperFrames = 'id' in first && 'text' in first && 'end' in first;
      format = isHyperFrames ? 'hyperframes-words-json' : 'raea-words-sec';
      inferEnd = !isHyperFrames;
    } else {
      throw new Error('Unrecognized captions JSON array schema');
    }
  } else {
    const channels = parsed?.results?.channels;
    const formats = [
      { rows: parsed?.lines, name: 'ai-anim-narration-json', mode: 'cue' },
      { rows: channels?.[0]?.alternatives?.[0]?.words, name: 'deepgram-json', mode: 'word' },
      { rows: parsed?.segments, name: 'whisper-segments-json', mode: 'cue' },
      { rows: parsed?.words, name: 'whisper-words-json', mode: 'word' },
    ].filter(f => Array.isArray(f.rows));
    const selected = formats.find(f => f.rows.length) ?? formats[0];
    if (!selected) throw new Error('Unrecognized captions JSON schema');
    items = selected.rows;
    format = selected.name;
    rawGranularity = selected.mode;
    inferEnd = format === 'whisper-words-json';
  }

  const rawItems = items.map((item, idx) => {
    const start = timeNumber(item?.[startKey]) / units;
    let end = timeNumber(item?.[endKey]) / units;
    if (item?.[endKey] === undefined) {
      if (format === 'ai-anim-narration-json') end = start + timeNumber(item?.dur);
      else if (inferEnd) {
        const next = timeNumber(items[idx + 1]?.[startKey]) / units;
        end = Number.isFinite(next) ? Math.max(start + 0.05, next) : start + 0.25;
      }
    }
    const text = format === 'deepgram-json' ? item?.punctuated_word ?? item?.word : item?.text ?? item?.word;
    return {
      index: idx + 1, start, end, lineNo: idx + 1,
      text: typeof text === 'string' || typeof text === 'number' ? String(text).trim() : '',
      ...(format === 'remotion-captions-json' ? { pageBreakAfter: Boolean(item?.pageBreakAfter) } : {}),
    };
  });
  return { format, rawGranularity, rawItems };
}

/**
 * Parse subtitle/word-timestamp input across 8 supported formats and apply optional word grouping.
 * @param {string} rawText
 * @param {string} [ext]
 * @param {{ granularity?: 'auto'|'cue'|'word', fps?: number }} [opts]
 */
export function parseCaptionsInput(rawText, ext = '.srt', opts = {}) {
  const lowerExt = String(ext || '.srt').toLowerCase();
  const granularity = opts.granularity ?? 'auto';

  let format = 'srt';
  /** @type {'cue'|'word'} */
  let rawGranularity = 'cue';
  /** @type {Array<{ index: number, start: number, end: number, text: string, lineNo: number, pageBreakAfter?: boolean }>} */
  let rawItems = [];

  if (lowerExt === '.ass' || lowerExt === '.ssa') {
    format = 'ass';
    rawGranularity = 'cue';
    rawItems = parseAssCues(rawText);
  } else if (lowerExt === '.json') {
    const res = parseJsonCaptions(rawText, opts);
    format = res.format;
    rawGranularity = /** @type {'cue'|'word'} */ (res.rawGranularity);
    rawItems = res.rawItems;
  } else if (lowerExt === '.vtt') {
    format = 'vtt';
    rawGranularity = 'cue';
    rawItems = parseSrtOrVttCues(rawText, '.vtt');
  } else {
    format = 'srt';
    rawGranularity = 'cue';
    rawItems = parseSrtOrVttCues(rawText, '.srt');
  }

  let shouldGroup = false;
  if (rawGranularity === 'word' && rawItems.length > 0) {
    if (granularity === 'cue') {
      shouldGroup = true;
    } else if (granularity === 'auto') {
      const validDurs = rawItems
        .filter((item) => Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start)
        .map((item) => item.end - item.start);
      const wordCounts = rawItems.map((item) => {
        const c = countTokensAndCjk(item.text);
        return c.words + c.cjk;
      });
      if (validDurs.length > 0 && median(validDurs) < 0.55 && median(wordCounts) <= 1.5) {
        shouldGroup = true;
      }
    }
  }

  const cues = shouldGroup ? groupWordCues(rawItems) : rawItems;
  /** @type {'cue'|'word'} */
  const granularityApplied = shouldGroup ? 'cue' : rawGranularity;

  return {
    format,
    rawGranularity,
    rawItems,
    cues,
    granularityApplied,
  };
}
