// @ts-check
import { decodeEntities } from './text-entities.mjs';
// Static source scanning. Runtime expressions are left for rendered-text reports.
const COPY_KEYS = new Set(['text', 'caption', 'subtitle', 'title', 'headline', 'narration', 'voiceover', 'copy', 'body', 'stat', 'metric', 'claim']);
const EXPRESSION_KEYWORDS = new Set(['return', 'default', 'yield', 'case', 'throw', 'void', 'typeof', 'delete', 'new', 'await', 'in', 'of', 'instanceof']);

/**
 * Extract JSX text children and explicit copy literals with their source line numbers.
 * @param {string} source
 * @returns {{ lineNo: number, text: string }[]}
 */
export function extractJsxVisibleLines(source) {
  const src = String(source ?? '').replace(/\r\n?/g, '\n');
  const lineStarts = [0];
  for (let n = 0; n < src.length; n++) if (src[n] === '\n') lineStarts.push(n + 1);
  /** @type {{ offset: number, text: string, joinLeft: boolean, joinRight: boolean }[]} */
  const pieces = [];
  const identifiers = /[A-Za-z_$][\w$]*/y;
  const numbers = /-?(?:\d(?:_?\d)*(?:\.\d(?:_?\d)*)?|\.\d(?:_?\d)*)/y;
  const tags = /[A-Za-z_$][\w$.:\-]*/y;

  /** @param {RegExp} re @param {number} at */
  function matchAt(re, at) {
    re.lastIndex = at;
    return re.exec(src)?.[0] ?? '';
  }

  // Only adjacent child text can form one number. Props and object fields are independent.
  function addPiece(offset, text, child) {
    if (!text) return;
    pieces.push({
      offset, text: text.replace(/\s+/g, ' ').trim(),
      joinLeft: child && !/^\s/.test(text),
      joinRight: child && !/\s$/.test(text),
    });
  }

  /** @param {number} at @param {string} text @param {boolean} [child] */
  function emit(at, text, child = false) {
    for (const part of text.split('\n')) {
      addPiece(at, decodeEntities(part), child);
      at += part.length + 1;
    }
  }

  /** @param {number} at */
  function skipTrivia(at) {
    while (at < src.length) {
      if (/\s/.test(src[at])) at++;
      else if (src.startsWith('//', at) || (at === 0 && src.startsWith('#!', at))) {
        const end = src.indexOf('\n', at + 2);
        at = end < 0 ? src.length : end;
      } else if (src.startsWith('/*', at)) {
        const end = src.indexOf('*/', at + 2);
        at = end < 0 ? src.length : end + 2;
      } else break;
    }
    return at;
  }

  /** @param {number} start @param {boolean} [jsxAttribute] @returns {{ end: number, parts: { offset: number, text: string }[], closed: boolean }} */
  function literal(start, jsxAttribute = false) {
    const quote = src[start];
    const parts = [];
    let i = start + 1;
    let from = i;
    while (i < src.length) {
      if (src[i] === quote) {
        parts.push({ offset: from, text: src.slice(from, i) });
        return { end: i + 1, parts, closed: true };
      }
      if (!jsxAttribute && src[i] === '\\') i += 2;
      else if (quote === '`' && src.startsWith('${', i)) {
        parts.push({ offset: from, text: src.slice(from, i) });
        i = scanJs(i + 2, true, false).end;
        from = i;
      } else if (quote !== '`' && !jsxAttribute && /[\r\n]/.test(src[i])) break;
      else i++;
    }
    return { end: i, parts: [], closed: false };
  }

  /** @param {ReturnType<typeof literal>} value @param {boolean} [child] */
  function emitLiteral(value, child = false) {
    for (const { offset, text } of value.parts) {
      // Split first so escaped characters cannot change source offsets.
      let at = offset;
      for (const line of text.split('\n')) {
        const decoded = line.replace(/\\(?:u\{([\da-f]{1,6})\}|u([\da-f]{4})|x([\da-f]{2})|([^\r\n]))/gi,
          (_, wide, unicode, hex, char) => {
            if (wide || unicode || hex) {
              const code = Number.parseInt(wide || unicode || hex, 16);
              return code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
            }
            return /[nrtvb f]/.test(char) ? ' ' : char;
          });
        addPiece(at, decoded, child);
        at += line.length + 1;
      }
    }
  }

  /** @param {number} at */
  function skipRegExp(at) {
    let inClass = false;
    for (let i = at + 1; i < src.length && !/[\r\n]/.test(src[i]); i++) {
      if (src[i] === '\\') i++;
      else if (src[i] === '[') inClass = true;
      else if (src[i] === ']') inClass = false;
      else if (src[i] === '/' && !inClass) return i + 1 + matchAt(identifiers, i + 1).length;
    }
    return at + 1;
  }

  /** @param {number} start @param {boolean} stopAtBrace @param {boolean} collect @returns {{ end: number, closed: boolean }} */
  function scanJs(start, stopAtBrace, collect) {
    let i = start;
    let depth = 0;
    let canStartExpression = true;
    let copyProperty = false;
    let previous = '';
    while ((i = skipTrivia(i)) < src.length) {
      const ch = src[i];
      if (ch === '}' && depth === 0 && stopAtBrace) return { end: i + 1, closed: true };
      if (ch === '{') depth++;
      if (ch === '}' && depth > 0) depth--;
      if (ch === '<' && canStartExpression && (src[i + 1] === '>' || matchAt(tags, i + 1))) {
        const checkpoint = pieces.length;
        const end = scanElement(i, collect);
        if (end > i) {
          i = end;
          canStartExpression = false;
          copyProperty = false;
          previous = 'value';
          continue;
        }
        pieces.length = checkpoint;
      }
      if (ch === '/' && canStartExpression) {
        const end = skipRegExp(i);
        if (end > i + 1) {
          i = end;
          canStartExpression = false;
          copyProperty = false;
          previous = 'value';
          continue;
        }
      }
      const isPropertyPosition = previous === '{' || previous === ',';
      if (ch === '"' || ch === "'" || ch === '`') {
        const value = literal(i);
        if (collect && copyProperty && value.closed) emitLiteral(value);
        copyProperty = canStartExpression = false;
        previous = isPropertyPosition && ch !== '`' && value.closed && COPY_KEYS.has(value.parts[0]?.text) ? 'copy-key' : 'value';
        i = value.end;
        continue;
      }
      const word = matchAt(identifiers, i);
      if (word) {
        copyProperty = false;
        canStartExpression = EXPRESSION_KEYWORDS.has(word);
        previous = isPropertyPosition && COPY_KEYS.has(word) ? 'copy-key' : 'word';
        i += word.length;
        continue;
      }
      copyProperty = ch === ':' && previous === 'copy-key';
      canStartExpression = !/[\w.$)\]}]/.test(ch);
      previous = ch;
      i++;
    }
    return { end: i, closed: !stopAtBrace };
  }

  // Only a standalone literal inside braces is static copy. Nested JSX is
  // scanned for children, never for style objects or other prop expressions.
  /** @param {number} start @param {boolean} collect @param {boolean} child */
  function scanBraces(start, collect, child) {
    if (collect) {
      const from = skipTrivia(start + 1);
      if (src[from] === '"' || src[from] === "'" || src[from] === '`') {
        const value = literal(from);
        const end = skipTrivia(value.end);
        if (value.closed && src[end] === '}') {
          emitLiteral(value, child);
          return end + 1;
        }
      }
      const number = matchAt(numbers, from);
      const end = skipTrivia(from + number.length);
      if (number && src[end] === '}') {
        emit(from, number.replaceAll('_', ''), child);
        return end + 1;
      }
    }
    const expression = scanJs(start + 1, true, collect && child);
    return expression.closed ? expression.end : -1;
  }

  /** @param {number} start @param {boolean} collect */
  function scanElement(start, collect) {
    const fragment = src[start + 1] === '>';
    const name = fragment ? '' : matchAt(tags, start + 1);
    if (!fragment && !name) return -1;
    let i = start + 1 + name.length;
    if (src[i] === ',') return -1; // TSX generic arrow function, e.g. <T,>(value: T) => ...
    if (src[i] === '<') {
      // Generic type arguments on a component are not child text.
      let depth = 1;
      while (++i < src.length && depth) {
        if (src[i] === '<') depth++;
        else if (src[i] === '>' && src[i - 1] !== '=') depth--;
        else if (src[i] === '"' || src[i] === "'") i = literal(i).end - 1;
      }
      if (depth) return -1;
    }
    const component = /^[A-Z_$]/.test(name) || name.includes('.');
    let copyAttribute = false;
    while ((i = skipTrivia(i)) < src.length && src[i] !== '>') {
      const ch = src[i];
      if (src.startsWith('/>', i)) return i + 2;
      const key = matchAt(tags, i);
      if (key) {
        i += key.length;
        copyAttribute = collect && component && COPY_KEYS.has(key) && src[skipTrivia(i)] === '=';
      } else if (ch === '"' || ch === "'") {
        const attr = literal(i, true);
        if (!attr.closed) return -1;
        if (copyAttribute) emit(i + 1, attr.parts[0].text);
        copyAttribute = false;
        i = attr.end;
      } else if (ch === '{') {
        i = scanBraces(i, copyAttribute, false);
        if (i < 0) return -1;
        copyAttribute = false;
      } else if (ch === '<' || ch === '}' || ch === '(' || ch === ')') return -1;
      else i++;
    }
    if (i === src.length) return -1;
    i++;
    if (name === 'script' || name === 'style') {
      const end = src.indexOf('</' + name, i);
      if (end < 0) return -1;
      i = end;
    }
    while (i < src.length) {
      if (src.startsWith('</', i)) {
        const closeName = matchAt(tags, i + 2);
        let end = i + 2 + closeName.length;
        while (end < src.length && /\s/.test(src[end])) end++;
        return closeName === name && src[end] === '>' ? end + 1 : -1;
      }
      if (src[i] === '<') {
        const end = scanElement(i, collect);
        if (end < 0) return -1;
        i = end;
      } else if (src[i] === '{') {
        i = scanBraces(i, collect, true);
        if (i < 0) return -1;
      } else {
        const from = i++;
        while (i < src.length && src[i] !== '<' && src[i] !== '{') i++;
        if (collect) emit(from, src.slice(from, i), true);
      }
    }
    return -1;
  }

  scanJs(0, false, true);
  const lines = [];
  let lineIndex = 0;
  let adjacent = false;
  for (const { offset, text, joinLeft, joinRight } of pieces.sort((a, b) => a.offset - b.offset)) {
    if (!text) {
      adjacent = false;
      continue;
    }
    while (lineIndex + 1 < lineStarts.length && lineStarts[lineIndex + 1] <= offset) lineIndex++;
    const last = lines.at(-1);
    if (last?.lineNo === lineIndex + 1) {
      const joinNumber = adjacent && joinLeft && (
        (/\d$/.test(last.text) && /^(?:[.,](?:\d|$)|[xXkKmMbB](?![A-Za-z_]))/.test(text)) ||
        (/(?:[-−－]|\d[.,])$/.test(last.text) && /^\d/.test(text))
      );
      last.text += (joinNumber ? '' : ' ') + text;
    }
    else lines.push({ lineNo: lineIndex + 1, text });
    adjacent = joinRight;
  }
  return lines;
}
