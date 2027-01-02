// @ts-check
/**
 * Opening legibility analysis (zero dependencies).
 *
 * Finds text-like lines in grayscale frames using local-contrast binarization,
 * connected components, and horizontal line grouping. It measures line height as a
 * share of frame height so the hook probe can flag openings whose text is too small
 * to read in a phone feed, or that stack too many lines of text at once.
 */

const r2 = (x) => Number(x.toFixed(2));
const r3 = (x) => Number(x.toFixed(3));

export const LEGIBILITY_FPS = 3;
const LIGHT = 1;
const DARK = 2;

/**
 * Pick the analysis raster size for a video: landscape is scaled to 540px tall,
 * portrait/square to 960px tall, preserving aspect ratio with an even width.
 * @param {number} width
 * @param {number} height
 */
export function legibilityRaster(width, height) {
  const W = Number(width) > 0 ? Number(width) : 1920;
  const H = Number(height) > 0 ? Number(height) : 1080;
  const outH = H >= W ? 960 : 540;
  const outW = Math.max(2, Math.round((outH * W) / H / 2) * 2);
  return { w: outW, h: outH };
}

/**
 * Detect text-like lines in one grayscale frame.
 * @param {Uint8Array|Buffer} gray  w*h luma bytes
 * @param {number} w
 * @param {number} h
 * @param {{ contrast?: number }} [opts]
 * @returns {Array<{ x: number, y: number, w: number, h: number, heightPct: number, glyphs: number }>}
 */
export function detectTextLines(gray, w, h, opts = {}) {
  const contrast = opts.contrast ?? 32;
  const n = w * h;
  // Summed-area table for local mean
  const sat = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    for (let x = 0; x < w; x++) {
      rowSum += gray[y * w + x];
      sat[(y + 1) * (w + 1) + (x + 1)] = sat[y * (w + 1) + (x + 1)] + rowSum;
    }
  }
  const rad = Math.max(6, Math.round(h * 0.025));
  const ink = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - rad);
    const y1 = Math.min(h, y + rad + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - rad);
      const x1 = Math.min(w, x + rad + 1);
      const area = (y1 - y0) * (x1 - x0);
      const sum = sat[y1 * (w + 1) + x1] - sat[y0 * (w + 1) + x1] - sat[y1 * (w + 1) + x0] + sat[y0 * (w + 1) + x0];
      // Keep bright strokes separate from their dark halos (and vice versa).
      // Joining both signs can turn a tightly spaced title into one component.
      const delta = gray[y * w + x] - sum / area;
      if (Math.abs(delta) >= contrast) ink[y * w + x] = delta > 0 ? LIGHT : DARK;
    }
  }

  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  // Preserve both edges for thin text. For titles taller than the local
  // contrast window, also recover strokes separately on light/dark backgrounds.
  const out = linesFromInk(ink, w, h, seen, stack, LIGHT | DARK, 3);
  const titles = [
    ...linesFromInk(ink, w, h, seen, stack, LIGHT, 2 * rad),
    ...linesFromInk(ink, w, h, seen, stack, DARK, 2 * rad),
  ];
  // A halo can itself look like a line. Prefer the tighter of two title boxes.
  for (const title of titles.sort((a, b) => a.h - b.h)) {
    const duplicate = out.some(box => {
      const dx = Math.min(box.x + box.w, title.x + title.w) - Math.max(box.x, title.x);
      const dy = Math.min(box.y + box.h, title.y + title.h) - Math.max(box.y, title.y);
      return dx > 0.7 * Math.min(box.w, title.w) && dy > 0.7 * Math.min(box.h, title.h);
    });
    if (!duplicate) out.push(title);
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

function linesFromInk(ink, w, h, seen, stack, mask, minHeight) {
  // 8-connected components. Reuse the frame scratch space across masks.
  seen.fill(0);
  const n = w * h;
  const minGlyphHeight = Math.max(3, minHeight * 0.45);
  const glyphs = [];
  for (let p = 0; p < n; p++) {
    if (!(ink[p] & mask) || seen[p]) continue;
    let sp = 0;
    stack[sp++] = p;
    seen[p] = 1;
    let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
    while (sp > 0) {
      const q = stack[--sp];
      const qy = (q / w) | 0;
      const qx = q - qy * w;
      area++;
      if (qx < x0) x0 = qx;
      if (qx > x1) x1 = qx;
      if (qy < y0) y0 = qy;
      if (qy > y1) y1 = qy;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = qy + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = qx + dx;
          if (nx < 0 || nx >= w) continue;
          const r = ny * w + nx;
          if ((ink[r] & mask) && !seen[r]) {
            seen[r] = 1;
            stack[sp++] = r;
          }
        }
      }
    }
    const cw = x1 - x0 + 1;
    const ch = y1 - y0 + 1;
    if (ch < minGlyphHeight || ch > h * 0.25) continue;
    if (cw > ch * 10 || cw * 6 < ch) continue;
    const fill = area / (cw * ch);
    if (fill < 0.08 || fill > 0.95) continue;
    if (cw * ch < 6) continue;
    glyphs.push({ x0, y0, x1, y1, area, ch, cy: (y0 + y1) / 2 });
  }
  glyphs.sort((a, b) => a.x0 - b.x0);

  // Group glyphs into horizontal lines
  /** @type {Array<{ x0: number, y0: number, x1: number, y1: number, refH: number, cy: number, count: number, heights: number[], ink: number }>} */
  const lines = [];
  for (const g of glyphs) {
    let best = null;
    let bestGap = Infinity;
    for (const ln of lines) {
      const ratio = g.ch / ln.refH;
      if (ratio < 0.45 || ratio > 2.2) continue;
      const tol = 0.4 * Math.max(ln.refH, g.ch);
      if (Math.abs(g.cy - ln.cy) > tol) continue;
      const gap = g.x0 - ln.x1;
      if (gap > 1.3 * Math.max(ln.refH, g.ch) || gap < -ln.refH) continue;
      if (gap < bestGap) { bestGap = gap; best = ln; }
    }
    if (best) {
      best.x0 = Math.min(best.x0, g.x0);
      best.x1 = Math.max(best.x1, g.x1);
      best.y0 = Math.min(best.y0, g.y0);
      best.y1 = Math.max(best.y1, g.y1);
      best.refH = Math.max(best.refH, g.ch);
      best.cy = (best.y0 + best.y1) / 2;
      best.count++;
      best.heights.push(g.ch);
      best.ink += g.area;
    } else {
      lines.push({ x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, refH: g.ch, cy: g.cy, count: 1, heights: [g.ch], ink: g.area });
    }
  }

  /** Ink share inside a clamped rectangle. */
  const inkShare = (x0, y0, x1, y1) => {
    const xa = Math.max(0, x0), xb = Math.min(w - 1, x1);
    const ya = Math.max(0, y0), yb = Math.min(h - 1, y1);
    if (xb < xa || yb < ya) return 0;
    let c = 0;
    for (let y = ya; y <= yb; y++) {
      const off = y * w;
      for (let x = xa; x <= xb; x++) if (ink[off + x] & mask) c++;
    }
    return c / ((xb - xa + 1) * (yb - ya + 1));
  };

  const out = [];
  for (const ln of lines) {
    const lw = ln.x1 - ln.x0 + 1;
    const lh = ln.y1 - ln.y0 + 1;
    // Text glyphs share a common height. Small text needs 3 such glyphs; large text (>= 3% of
    // frame height) often renders each CJK character as a single component, so 2 suffice.
    const tallNeeded = lh >= h * 0.03 ? 2 : 3;
    if (lh < minHeight || ln.count < tallNeeded || lw < lh * 2) continue;
    if (ln.heights.filter((gh) => gh >= 0.6 * lh).length < tallNeeded) continue;
    // Text strokes cover a moderate share of their line box.
    const density = ln.ink / (lw * lh);
    if (density < 0.08 || density > 0.7) continue;
    // Text lines sit on clean leading: thin bands just above and below stay mostly empty.
    const band = Math.max(1, Math.round(lh * 0.18));
    const above = inkShare(ln.x0, ln.y0 - band, ln.x1, ln.y0 - 1);
    const below = inkShare(ln.x0, ln.y1 + 1, ln.x1, ln.y1 + band);
    if (above > 0.06 || below > 0.06) continue;
    out.push({ x: ln.x0, y: ln.y0, w: lw, h: lh, heightPct: r2((lh / h) * 100), glyphs: ln.count });
  }
  return out;
}

/**
 * Analyze a stack of opening grayscale frames for small text and text overload.
 * @param {Buffer|Uint8Array} grayBuf  concatenated w*h frames
 * @param {{ w: number, h: number, fps: number, minTextPct?: number, smallLinesMin?: number, contrast?: number }} opts
 */
export function analyzeOpeningLegibility(grayBuf, opts) {
  const { w, h, fps } = opts;
  const minTextPct = opts.minTextPct ?? 2.5;
  const frameSize = w * h;
  const n = Math.floor(grayBuf.length / frameSize);
  /** @type {Array<{ sec: number, lines: number, smallLines: number }>} */
  const perFrame = [];
  let worstSmall = { sec: 0, count: -1, boxes: /** @type {any[]} */ ([]) };
  let worstLines = { sec: 0, count: 0 };
  let minLineHeightPct = null;
  const frameLines = [];
  for (let i = 0; i < n; i++) {
    const frame = grayBuf.subarray(i * frameSize, (i + 1) * frameSize);
    frameLines.push(detectTextLines(frame, w, h, { contrast: opts.contrast }));
  }
  // Real text holds on screen; texture noise does not. Keep lines that persist into an
  // adjacent sampled frame (single-frame input keeps everything).
  const sameLine = (a, b) => {
    const ratio = a.h / b.h;
    if (ratio < 0.7 || ratio > 1.43) return false;
    if (Math.abs((a.y + a.h / 2) - (b.y + b.h / 2)) > 0.5 * Math.max(a.h, b.h)) return false;
    const overlap = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    return overlap >= 0.5 * Math.min(a.w, b.w);
  };
  for (let i = 0; i < n; i++) {
    const lines = n < 2 ? frameLines[i] : frameLines[i].filter((l) =>
      (i > 0 && frameLines[i - 1].some((p) => sameLine(l, p))) ||
      (i + 1 < n && frameLines[i + 1].some((q) => sameLine(l, q))));
    const small = lines.filter((l) => l.heightPct < minTextPct);
    const sec = r3(i / fps);
    perFrame.push({ sec, lines: lines.length, smallLines: small.length });
    for (const l of lines) {
      if (minLineHeightPct === null || l.heightPct < minLineHeightPct) minLineHeightPct = l.heightPct;
    }
    if (small.length > worstSmall.count) {
      worstSmall = {
        sec,
        count: small.length,
        boxes: small.slice(0, 12).map((l) => ({
          x: r3(l.x / w), y: r3(l.y / h), w: r3(l.w / w), h: r3(l.h / h), heightPct: l.heightPct,
        })),
      };
    }
    if (lines.length > worstLines.count) worstLines = { sec, count: lines.length };
  }
  return {
    sampledFrames: n,
    raster: `${w}x${h}`,
    minTextPct,
    maxTextLines: worstLines.count,
    maxTextLinesAt: worstLines.sec,
    smallTextLines: Math.max(0, worstSmall.count),
    smallTextAt: worstSmall.sec,
    minLineHeightPct,
    smallLineBoxes: worstSmall.boxes,
    perFrame,
  };
}
