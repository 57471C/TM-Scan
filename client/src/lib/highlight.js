/**
 * Semi-transparent boxes over extracted sticker values.
 * Text-layer boxes use one pdf.js text item, scaled with the page viewport.
 * OCR boxes use Tesseract word pixels from the 300 DPI page image.
 * A missing text layer falls back to a sticker-sized box at the bottom left.
 * OCR with no matching word does not.
 */

/** PDF user space is 72 points per inch. OCR rasters the page at this DPI. */
export const OCR_RASTER_DPI = 300;
const PDF_POINT_DPI = 72;

/** @typedef {{ str?: string, transform?: number[], width?: number, height?: number }} TextItem */
/** @typedef {{ width: number, height: number, scale?: number, convertToViewportRectangle?: (rect: number[]) => number[] }} PageViewport */
/** @typedef {{ left: number, top: number, width: number, height: number, label: string, field: string, fill: string, border: string, placeholder: boolean }} MatchBox */

const FIELD_STYLES = {
  swpd: { fill: 'rgba(250, 204, 21, 0.4)', border: 'rgba(202, 138, 4, 0.9)' },
  staff_id: { fill: 'rgba(147, 197, 253, 0.45)', border: 'rgba(37, 99, 235, 0.85)' },
  doc_id: { fill: 'rgba(134, 239, 172, 0.45)', border: 'rgba(22, 163, 74, 0.85)' }
};

const FALLBACK_STYLE = { fill: 'rgba(253, 230, 138, 0.35)', border: 'rgba(217, 119, 6, 0.75)' };

/**
 * @param {string | null | undefined} name
 */
export function fieldStyle(name) {
  const key = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  if (key === 'swpd' || key === 'date') return FIELD_STYLES.swpd;
  if (key === 'staff_id' || key === 'staffid' || key === 'staff') return FIELD_STYLES.staff_id;
  if (key === 'doc_id' || key === 'docid') return FIELD_STYLES.doc_id;
  return FALLBACK_STYLE;
}

export function placeholderBox() {
  return {
    left: 4,
    top: 78,
    width: 42,
    height: 16,
    label: 'sticker',
    field: '',
    fill: 'rgba(250, 204, 21, 0.28)',
    border: 'rgba(202, 138, 4, 0.7)',
    placeholder: true
  };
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
 * Resolve when the text layer has finished layout.
 * pdf.js TextLayer.render() does not emit the viewer event, so a resolved
 * render dispatches `textlayerrendered` on `target`. An event that arrives
 * first also unblocks drawing.
 * @param {EventTarget & { dataset?: Record<string, string> }} target
 * @param {Promise<unknown>} renderPromise
 */
export function whenTextLayerRendered(target, renderPromise) {
  if (target?.dataset?.textLayerRendered === 'true') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      target.removeEventListener('textlayerrendered', onEvent);
      if (error) {
        reject(error);
        return;
      }
      if (target.dataset) target.dataset.textLayerRendered = 'true';
      resolve();
    };
    const onEvent = (event) => finish(event?.detail?.error || null);
    target.addEventListener('textlayerrendered', onEvent);
    Promise.resolve(renderPromise).then(
      () => {
        if (settled) return;
        target.dispatchEvent(new CustomEvent('textlayerrendered'));
      },
      (error) => {
        if (settled) return;
        target.dispatchEvent(new CustomEvent('textlayerrendered', { detail: { error } }));
      }
    );
  });
}

/**
 * Word boxes from an OCR sidecar, in pixels of the 300 DPI page image.
 * @typedef {{ text?: string, x?: number, y?: number, w?: number, h?: number, page?: number }} OcrWord
 */

/**
 * Scale OCR word boxes onto the rendered page.
 * A word matches only when its text equals the field value.
 * Vendor and order also match the one WORD-NUMBERS token, such as COLES-284326056,
 * and that token wins over the same letters or digits printed elsewhere.
 * @param {OcrWord[] | null | undefined} boxes
 * @param {PageViewport | null | undefined} viewport
 * @param {Array<{ name?: string, anchor?: string, value?: unknown }> | null | undefined} fields
 * @param {number} pageNumber
 * @returns {MatchBox[]}
 */
export function matchOcrBoxes(boxes, viewport, fields, pageNumber) {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return [];
  const scale = Number(viewport.scale) > 0 ? Number(viewport.scale) : 1;
  const imageW = (viewport.width / scale) * (OCR_RASTER_DPI / PDF_POINT_DPI);
  const imageH = (viewport.height / scale) * (OCR_RASTER_DPI / PDF_POINT_DPI);
  if (!(imageW > 0) || !(imageH > 0)) return [];
  const words = (boxes || []).filter((box) => {
    const page = Number(box?.page);
    const w = Number(box?.w);
    const h = Number(box?.h);
    return (
      page === pageNumber &&
      typeof box?.text === 'string' &&
      box.text.trim() &&
      Number.isFinite(Number(box.x)) &&
      Number.isFinite(Number(box.y)) &&
      w > 0 &&
      h > 0
    );
  });
  if (!words.length) return [];
  /** @type {MatchBox[]} */
  const marks = [];
  for (const field of fields || []) {
    if (!field || typeof field !== 'object' || marks.length >= 24) continue;
    const name = typeof field.name === 'string' && field.name ? field.name : 'field';
    const value = field.value == null ? '' : String(field.value).trim();
    if (value.length < 2) continue;
    const anchorText = typeof field.anchor === 'string' ? field.anchor.trim() : '';
    const anchor = anchorText.length >= 2 ? nearestWord(words, anchorText, null, '') : null;
    const word = nearestWord(words, value, anchor, name);
    if (!word) continue;
    const box = percentOcrBox(word, imageW, imageH, name);
    if (box) marks.push(box);
  }
  return marks;
}

/**
 * Exact word, or the WORD-NUMBERS token for vendor/order.
 * The token is preferred, so the barcode label wins over the logo and other copies of the number.
 * @param {OcrWord[]} words
 * @param {string} query
 * @param {OcrWord | null} anchor
 * @param {string} fieldName
 */
function nearestWord(words, query, anchor, fieldName) {
  const needle = normalizeWord(query);
  if (!needle) return null;
  /** @type {OcrWord[]} */
  const exact = [];
  /** @type {OcrWord[]} */
  const tokens = [];
  for (const word of words) {
    const kind = wordMatchKind(word, needle, fieldName);
    if (kind === 'token') tokens.push(word);
    else if (kind === 'exact') exact.push(word);
  }
  const hits = tokens.length ? tokens : exact;
  if (!hits.length) return null;
  const anchorCenter = anchor ? wordCenter(anchor) : null;
  hits.sort((a, b) => {
    if (anchorCenter) {
      const dist = wordDistance(a, anchorCenter) - wordDistance(b, anchorCenter);
      if (Math.abs(dist) > 0.5) return dist;
    }
    return wordArea(a) - wordArea(b);
  });
  return hits[0];
}

/**
 * @param {OcrWord} word
 * @param {string} needle
 * @param {string} fieldName
 * @returns {'exact' | 'token' | ''}
 */
function wordMatchKind(word, needle, fieldName) {
  const raw = String(word.text || '').trim();
  if (normalizeWord(raw) === needle) return 'exact';
  const token = wordNumbersToken(raw);
  if (!token) return '';
  const name = String(fieldName || '').toLowerCase();
  if (name === 'vendor' && token.vendor === needle) return 'token';
  if (name === 'order' && token.order === needle) return 'token';
  return '';
}

/** Letters, one hyphen, then digits. The same shape as COLES-284326056. */
function wordNumbersToken(text) {
  const match = /^([A-Za-z]+)-(\d+)$/.exec(text);
  if (!match) return null;
  return { vendor: match[1].toLowerCase(), order: match[2] };
}

/** @param {string | undefined} text */
function normalizeWord(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

/** @param {OcrWord} word */
function wordCenter(word) {
  return { x: Number(word.x) + Number(word.w) / 2, y: Number(word.y) + Number(word.h) / 2 };
}

/** @param {OcrWord} word @param {{ x: number, y: number }} point */
function wordDistance(word, point) {
  const center = wordCenter(word);
  return Math.hypot(center.x - point.x, center.y - point.y);
}

/** @param {OcrWord} word */
function wordArea(word) {
  return Number(word.w) * Number(word.h);
}

/**
 * @param {OcrWord} word
 * @param {number} imageW
 * @param {number} imageH
 * @param {string} field
 * @returns {MatchBox | null}
 */
function percentOcrBox(word, imageW, imageH, field) {
  const left = clamp((Number(word.x) / imageW) * 100, 0, 100);
  const top = clamp((Number(word.y) / imageH) * 100, 0, 100);
  const width = clamp((Number(word.w) / imageW) * 100, 0, 100 - left);
  const height = clamp((Number(word.h) / imageH) * 100, 0, 100 - top);
  if (!(width > 0) || !(height > 0)) return null;
  const style = fieldStyle(field);
  return {
    left,
    top,
    width,
    height,
    label: `${field}:value`,
    field,
    fill: style.fill,
    border: style.border,
    placeholder: false
  };
}

/**
 * @param {TextItem[] | null | undefined} items
 * @param {PageViewport | null | undefined} viewport
 * @param {Array<{ name?: string, anchor?: string, value?: unknown }> | null | undefined} fields
 * @returns {MatchBox[]}
 */
export function matchBoxes(items, viewport, fields) {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0) || !items?.length) return [];
  const usable = items.filter((item) => typeof item?.str === 'string' && item.str.trim());
  /** @type {MatchBox[]} */
  const boxes = [];
  for (const field of fields || []) {
    if (!field || typeof field !== 'object' || boxes.length >= 24) continue;
    const name = typeof field.name === 'string' && field.name ? field.name : 'field';
    const anchorText = typeof field.anchor === 'string' ? field.anchor.trim() : '';
    const value = field.value == null ? '' : String(field.value).trim();
    const anchorItem = anchorText.length >= 2 ? smallestMatch(usable, anchorText, null) : null;
    const query = value.length >= 2 ? value : anchorText.length >= 2 ? anchorText : '';
    if (!query) continue;
    const kind = value.length >= 2 ? 'value' : 'anchor';
    const item = smallestMatch(usable, query, kind === 'value' ? anchorItem : null);
    if (!item) continue;
    const rect = itemPdfRect(item);
    if (!rect) continue;
    const box = percentBox(viewport, rect, name, kind);
    if (box) boxes.push(box);
  }
  return boxes;
}

/**
 * Short values such as "32" also occur outside the sticker. Prefer items
 * near the template anchor, then the smallest of those.
 * @param {TextItem[]} items
 * @param {string} query
 * @param {TextItem | null} anchor
 */
function smallestMatch(items, query, anchor) {
  const needle = query.toLowerCase();
  /** @type {TextItem[]} */
  let hits = [];
  for (const item of items) {
    if (!item.str.toLowerCase().includes(needle)) continue;
    if (!itemPdfRect(item)) continue;
    hits.push(item);
  }
  if (!hits.length) return null;
  const anchorPoint = anchor ? pointOf(anchor) : null;
  if (anchor && anchorPoint) {
    const reach = Math.max(120, Math.abs(Number(anchor.height) || 0) * 8);
    const near = hits.filter((item) => {
      const point = pointOf(item);
      return point != null && Math.hypot(point.x - anchorPoint.x, point.y - anchorPoint.y) <= reach;
    });
    if (near.length) hits = near;
  }
  hits.sort((a, b) => {
    const areaDelta = itemArea(a) - itemArea(b);
    if (Math.abs(areaDelta) > 0.01) return areaDelta;
    return a.str.length - b.str.length;
  });
  return hits[0];
}

/** @param {TextItem} item */
function itemArea(item) {
  return Math.abs(Number(item.width) || 0) * Math.abs(Number(item.height) || 0);
}

/** @param {TextItem} item */
function pointOf(item) {
  const transform = item.transform;
  if (!Array.isArray(transform) || transform.length < 6) return null;
  const x = Number(transform[4]);
  const y = Number(transform[5]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/**
 * Glyph bounds in PDF user space. The text matrix scale can be negative
 * (a 180° page draws the sticker backwards), so width and height follow
 * that direction instead of always extending up and to the right.
 * @param {TextItem} item
 * @returns {number[] | null}
 */
function itemPdfRect(item) {
  const transform = item.transform;
  if (!Array.isArray(transform) || transform.length < 6) return null;
  const x = Number(transform[4]);
  const y = Number(transform[5]);
  const width = Number(item.width);
  const height = Number(item.height);
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const xSign = axisSign(Number(transform[0]), Number(transform[1]));
  const ySign = axisSign(Number(transform[3]), Number(transform[2]));
  return [x, y, x + xSign * width, y + ySign * height];
}

/** @param {number} primary @param {number} secondary */
function axisSign(primary, secondary) {
  if (primary > 0) return 1;
  if (primary < 0) return -1;
  if (secondary > 0) return 1;
  if (secondary < 0) return -1;
  return 1;
}

/**
 * @param {PageViewport} viewport
 * @param {number[]} pdfRect
 * @param {string} field
 * @param {string} kind
 * @returns {MatchBox | null}
 */
function percentBox(viewport, pdfRect, field, kind) {
  const [x1, y1, x2, y2] = viewportRect(viewport, pdfRect);
  const widthPx = Math.abs(x2 - x1);
  const heightPx = Math.abs(y2 - y1);
  if (!(widthPx > 0) || !(heightPx > 0)) return null;
  const left = clamp((Math.min(x1, x2) / viewport.width) * 100, 0, 100);
  const top = clamp((Math.min(y1, y2) / viewport.height) * 100, 0, 100);
  const width = clamp((widthPx / viewport.width) * 100, 0, 100 - left);
  const height = clamp((heightPx / viewport.height) * 100, 0, 100 - top);
  if (!(width > 0) || !(height > 0)) return null;
  const style = fieldStyle(field);
  return {
    left,
    top,
    width,
    height,
    label: `${field}:${kind}`,
    field,
    fill: style.fill,
    border: style.border,
    placeholder: false
  };
}

/**
 * One box per text-layer item, in percentages of the rendered page.
 * Empty strings stay out. A space-only item stays out.
 * @param {TextItem[] | null | undefined} items
 * @param {PageViewport | null | undefined} viewport
 * @returns {Array<{ text: string, left: number, top: number, width: number, height: number }>}
 */
export function textLayerBoxes(items, viewport) {
  if (!viewport || !(viewport.width > 0) || !(viewport.height > 0)) return [];
  /** @type {Array<{ text: string, left: number, top: number, width: number, height: number }>} */
  const boxes = [];
  for (const item of items || []) {
    const text = typeof item?.str === 'string' ? item.str : '';
    if (!text.trim()) continue;
    const rect = itemPdfRect(item);
    if (!rect) continue;
    const [x1, y1, x2, y2] = viewportRect(viewport, rect);
    const widthPx = Math.abs(x2 - x1);
    const heightPx = Math.abs(y2 - y1);
    if (!(widthPx > 0) || !(heightPx > 0)) continue;
    const left = clamp((Math.min(x1, x2) / viewport.width) * 100, 0, 100);
    const top = clamp((Math.min(y1, y2) / viewport.height) * 100, 0, 100);
    const width = clamp((widthPx / viewport.width) * 100, 0, 100 - left);
    const height = clamp((heightPx / viewport.height) * 100, 0, 100 - top);
    if (!(width > 0) || !(height > 0)) continue;
    boxes.push({ text, left, top, width, height });
  }
  return boxes;
}

/** @param {PageViewport} viewport @param {number[]} pdfRect */
function viewportRect(viewport, pdfRect) {
  if (typeof viewport.convertToViewportRectangle === 'function') {
    return viewport.convertToViewportRectangle(pdfRect);
  }
  const scale = Number(viewport.scale) > 0 ? Number(viewport.scale) : 1;
  const [x1, y1, x2, y2] = pdfRect;
  return [x1 * scale, viewport.height - y2 * scale, x2 * scale, viewport.height - y1 * scale];
}

/** @param {number} value @param {number} min @param {number} max */
function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
