/**
 * Semi-transparent boxes over template anchors and extracted values.
 * Coordinates are percentages of the rendered page. A missing text layer
 * falls back to a sticker-sized box at the bottom left.
 */

/** @typedef {{ str?: string, transform?: number[], width?: number, height?: number }} TextItem */
/** @typedef {{ width: number, height: number, convertToViewportRectangle: (rect: number[]) => number[] }} PageViewport */
/** @typedef {{ left: number, top: number, width: number, height: number, label: string, placeholder: boolean }} MatchBox */

export function placeholderBox() {
  return { left: 4, top: 78, width: 42, height: 16, label: 'sticker', placeholder: true };
}

/**
 * @param {Array<{ name?: string, anchor?: string, value?: unknown }> | null | undefined} fields
 */
export function needlesFromFields(fields) {
  /** @type {{ label: string, text: string }[]} */
  const needles = [];
  const seen = new Set();
  for (const field of fields || []) {
    if (!field || typeof field !== 'object') continue;
    const name = typeof field.name === 'string' && field.name ? field.name : 'field';
    const anchor = typeof field.anchor === 'string' ? field.anchor.trim() : '';
    const value = field.value == null ? '' : String(field.value).trim();
    for (const [kind, text] of [
      ['anchor', anchor],
      ['value', value]
    ]) {
      if (text.length < 2) continue;
      const key = text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      needles.push({ label: `${name}:${kind}`, text });
    }
  }
  return needles;
}

/**
 * @param {TextItem[] | null | undefined} items
 * @param {PageViewport | null | undefined} viewport
 * @param {Array<{ name?: string, anchor?: string, value?: unknown }> | null | undefined} fields
 * @returns {MatchBox[]}
 */
export function matchBoxes(items, viewport, fields) {
  const needles = needlesFromFields(fields);
  if (!viewport || !items?.length || needles.length === 0) return [];
  /** @type {{ item: TextItem, start: number }[]} */
  const runs = [];
  let text = '';
  for (const item of items) {
    const str = typeof item?.str === 'string' ? item.str : '';
    if (!str) continue;
    runs.push({ item, start: text.length });
    text += str;
  }
  const hay = text.toLowerCase();
  /** @type {MatchBox[]} */
  const boxes = [];
  for (const needle of needles) {
    const query = needle.text.toLowerCase();
    let from = 0;
    while (from < hay.length && boxes.length < 24) {
      const at = hay.indexOf(query, from);
      if (at < 0) break;
      const rect = spanPdfRect(runs, at, at + query.length);
      if (rect) boxes.push(percentBox(viewport, rect, needle.label));
      from = at + query.length;
    }
  }
  return boxes;
}

/**
 * @param {{ item: TextItem, start: number }[]} runs
 * @param {number} start
 * @param {number} end
 */
function spanPdfRect(runs, start, end) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let any = false;
  for (const run of runs) {
    const str = run.item.str || '';
    const runEnd = run.start + str.length;
    if (runEnd <= start || run.start >= end) continue;
    const localStart = Math.max(0, start - run.start);
    const localEnd = Math.min(str.length, end - run.start);
    const rect = itemSliceRect(run.item, localStart, localEnd);
    if (!rect) continue;
    any = true;
    minX = Math.min(minX, rect[0]);
    minY = Math.min(minY, rect[1]);
    maxX = Math.max(maxX, rect[2]);
    maxY = Math.max(maxY, rect[3]);
  }
  if (!any) return null;
  return [minX, minY, maxX, maxY];
}

/**
 * @param {TextItem} item
 * @param {number} start
 * @param {number} end
 * @returns {number[] | null}
 */
function itemSliceRect(item, start, end) {
  const transform = item.transform;
  if (!Array.isArray(transform) || transform.length < 6) return null;
  const str = item.str || '';
  const len = Math.max(str.length, 1);
  const width = Number(item.width);
  const charW = Number.isFinite(width) && width > 0 ? width / len : Math.abs(Number(transform[0])) || 6;
  const height = Number(item.height);
  const h = Number.isFinite(height) && height > 0 ? height : Math.abs(Number(transform[3])) || 10;
  const x = Number(transform[4]) + charW * start;
  const y = Number(transform[5]);
  const w = Math.max(charW * (end - start), 4);
  return [x, y, x + w, y + h];
}

/**
 * @param {PageViewport} viewport
 * @param {number[]} pdfRect
 * @param {string} label
 * @returns {MatchBox}
 */
function percentBox(viewport, pdfRect, label) {
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(pdfRect);
  const rawLeft = (Math.min(x1, x2) / viewport.width) * 100;
  const rawTop = (Math.min(y1, y2) / viewport.height) * 100;
  const rawWidth = (Math.abs(x2 - x1) / viewport.width) * 100;
  const rawHeight = (Math.abs(y2 - y1) / viewport.height) * 100;
  const left = clamp(rawLeft, 0, 99);
  const top = clamp(rawTop, 0, 99);
  const width = clamp(rawWidth, 1, 100 - left);
  const height = clamp(rawHeight, 1, 100 - top);
  return { left, top, width, height, label, placeholder: false };
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
