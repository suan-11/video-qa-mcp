// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  extractAssTextLines,
  extractHtmlVisibleLines,
  extractPythonManimLines,
  extractStructuredJsonLines,
} from './facts-extractors.mjs';
import { extractJsxVisibleLines } from './facts-jsx.mjs';
import { extractSubtitleTextLines } from './captions-formats.mjs';

export { extractJsxVisibleLines };

const JS_CODE_EXTS = new Set(['.tsx', '.jsx', '.ts', '.js', '.mjs', '.cjs']);
const HTML_CODE_EXTS = new Set(['.html', '.htm']);
const PY_CODE_EXTS = new Set(['.py']);
const UNSUPPORTED_CODE_EXTS = new Set(['.rs', '.go', '.java', '.cpp', '.c', '.rb', '.php']);
// A mathematical minus may touch a label or have a thin space. An ASCII dash
// can also be a list marker, a range separator, or part of an ID such as UTF-8.
const NUMBER_START = /(?:(?<![\d_.])−[^\S\r\n]*|(?<![a-z\d_.])(?:-|－[^\S\r\n]*)|(?<![a-z\d_.]|[a-z][-－]))/;
const NUMBER_VALUE = /(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)/;
const NUMBER_UNIT = /(?:\s*[%％×倍亿万千百]|[xkmb](?![a-z_]))?/;
const NUMBER_TOKEN_RE = new RegExp([
  NUMBER_START.source + NUMBER_VALUE.source + NUMBER_UNIT.source,
  // A percent suffix distinguishes Gain－0.6％ from a hyphenated ID such as UTF－8.
  /(?<=[a-z])－[^\S\r\n]*/.source + NUMBER_VALUE.source + /\s*[%％]/.source,
].join('|'), 'gi');

/**
 * Strip SRT/VTT/ASS cue indices, timestamp lines, and inline tags while preserving 1-based line numbers.
 * @param {string} text
 * @param {string} ext
 * @returns {{ lineNo: number, location?: string, text: string }[]}
 */
export function extractTextLines(text, ext) {
  const lowerExt = ext.toLowerCase();

  if (lowerExt === '.srt' || lowerExt === '.vtt') {
    return extractSubtitleTextLines(text, lowerExt);
  }

  if (lowerExt === '.ass' || lowerExt === '.ssa') {
    return extractAssTextLines(text);
  }

  if (lowerExt === '.json') {
    return extractStructuredJsonLines(text);
  }

  return String(text).split(/\r\n?|\n/).map((l, idx) => ({ lineNo: idx + 1, text: l })).filter((item) => item.text.trim().length > 0);
}

/**
 * Normalize a numeric token and split into canonical number + unit suffix.
 * @param {string} raw
 */
function parseNumToken(raw) {
  // Normalize only the comparison key. Diagnostics retain the original sign and unit.
  const norm = raw.replace(/[,\s]/g, '').replace(/[−－]/g, '-').replace(/％/g, '%').toLowerCase();
  const m = norm.match(/^(-?(?:\d+(?:\.\d+)?|\.\d+))(.*)$/);
  const numPart = m ? m[1] : norm.replace(/[^0-9.-]/g, '');
  let suffix = m ? m[2] : '';
  if (suffix === '×') suffix = 'x';
  const asNum = Number(numPart);
  const canonicalNum = Number.isFinite(asNum) ? String(asNum === 0 ? 0 : asNum) : numPart;
  return { norm, numPart, canonicalNum, suffix };
}

/**
 * Extract numeric tokens from text.
 * @param {string} text
 */
export function tokenizeNumbers(text) {
  return [...String(text).matchAll(NUMBER_TOKEN_RE)].map((m) => m[0].trim());
}

/**
 * Build a lookup set of numeric strings present in facts text, preserving unit suffixes.
 * @param {string} factsText
 */
export function buildFactsNumberSet(factsText) {
  const exact = new Set();
  const canonicalWithSuffix = new Set();
  const unitless = new Set();
  for (const token of tokenizeNumbers(factsText)) {
    const { norm, numPart, canonicalNum, suffix } = parseNumToken(token);
    exact.add(norm);
    canonicalWithSuffix.add(`${canonicalNum}:${suffix}`);
    if (suffix === '') {
      if (numPart) unitless.add(numPart);
      if (canonicalNum) unitless.add(canonicalNum);
    }
  }
  return { exact, canonicalWithSuffix, unitless };
}

/**
 * Verify numeric claims in subtitle/transcript/script/JSX files against a facts file.
 * JS/TS/JSX/TSX files are scanned for visible text & copy properties; other source languages remain in unchecked_files.
 *
 * @param {string} factsPath
 * @param {string[]} targetPaths
 */
export function verifyFactsAgainstFiles(factsPath, targetPaths) {
  if (!factsPath || !existsSync(factsPath)) {
    throw new Error(`Facts file not found: ${factsPath}`);
  }
  const factsText = readFileSync(factsPath, 'utf8');
  const factNums = buildFactsNumberSet(factsText);

  const verified = [];
  const unverified = [];
  const uncheckedFiles = [];
  /** @type {string[]} */
  const scannedCodeFiles = [];
  const findings = [];

  for (const filePath of targetPaths) {
    if (!existsSync(filePath)) {
      uncheckedFiles.push({ path: filePath, reason: 'File not found' });
      findings.push({
        code: 'facts.missing_target',
        at: null,
        message: 'Fact-check target not found: ' + filePath,
        detail: { file: filePath },
      });
      continue;
    }
    const ext = path.extname(filePath).toLowerCase();
    const content = readFileSync(filePath, 'utf8');
    /** @type {Array<{ lineNo: number, location?: string, text: string }>} */
    let lines;
    if (JS_CODE_EXTS.has(ext)) {
      scannedCodeFiles.push(filePath);
      lines = extractJsxVisibleLines(content);
    } else if (HTML_CODE_EXTS.has(ext)) {
      scannedCodeFiles.push(filePath);
      lines = extractHtmlVisibleLines(content);
    } else if (PY_CODE_EXTS.has(ext)) {
      scannedCodeFiles.push(filePath);
      lines = extractPythonManimLines(content);
    } else if (UNSUPPORTED_CODE_EXTS.has(ext)) {
      uncheckedFiles.push({
        path: filePath,
        reason: `Unsupported source code extension "${ext}" (only .tsx/.jsx/.ts/.js/.mjs/.cjs/.html/.htm/.py are scanned)`,
      });
      continue;
    } else {
      lines = extractTextLines(content, ext);
    }
    for (const entry of lines) {
      const { lineNo, text, location } = entry;
      for (const token of tokenizeNumbers(text)) {
        const { norm, numPart, canonicalNum, suffix } = parseNumToken(token);
        const matched = suffix !== ''
          ? factNums.exact.has(norm) || factNums.canonicalWithSuffix.has(`${canonicalNum}:${suffix}`)
          : factNums.exact.has(norm) || factNums.unitless.has(numPart) || factNums.unitless.has(canonicalNum);
        if (matched) {
          verified.push({ file: filePath, line: lineNo, token });
        } else {
          const item = { file: filePath, line: lineNo, ...(location ? { location } : {}), token, context: text.slice(0, 120) };
          unverified.push(item);
          findings.push({
            code: 'facts.unverified_number',
            at: null,
            message: `Unverified number "${token}" at ${path.basename(filePath)}:${location || lineNo}`,
            detail: item,
          });
        }
      }
    }
  }

  return {
    facts_path: factsPath,
    checked_count: verified.length + unverified.length,
    verified_count: verified.length,
    unverified_count: unverified.length,
    unverified,
    scanned_code_files: scannedCodeFiles,
    unchecked_files: uncheckedFiles,
    findings,
  };
}
