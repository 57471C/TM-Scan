import { OCR_RASTER_DPI } from './highlight.js';

const PDF_POINT_DPI = 72;
const FIELD_MAX = 255;

/**
 * Collapse a captured region into the single line an editable field stores.
 * @param {unknown} text
 */
export function cleanCapturedText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, FIELD_MAX);
}

/**
 * Rendered page size in the 300 DPI pixels the scanner's word boxes use.
 * @param {{ width?: number, height?: number, scale?: number } | null | undefined} viewport
 */
export function ocrImageSize(viewport) {
  const scale = Number(viewport?.scale) > 0 ? Number(viewport.scale) : 1;
  const width = Number(viewport?.width);
  const height = Number(viewport?.height);
  if (!(width > 0) || !(height > 0)) return null;
  return {
    width: (width / scale) * (OCR_RASTER_DPI / PDF_POINT_DPI),
    height: (height / scale) * (OCR_RASTER_DPI / PDF_POINT_DPI)
  };
}

/**
 * Text-layer items or word boxes that overlap a marquee, in reading order.
 * Boxes use percentages of the page. Items on one line keep their own spacing.
 * @param {Array<{ text?: string, left?: number, top?: number, width?: number, height?: number }> | null | undefined} boxes
 * @param {{ left?: number, top?: number, width?: number, height?: number } | null | undefined} marquee
 */
export function textInMarquee(boxes, marquee) {
  if (!marquee || !(Number(marquee.width) > 0) || !(Number(marquee.height) > 0)) return '';
  const hits = (boxes || []).filter((box) => String(box?.text || '').trim() && overlaps(box, marquee));
  return cleanCapturedText(joinReadingOrder(hits));
}

/**
 * Word boxes from the sidecar that sit under the marquee.
 * @param {Array<{ text?: string, x?: number, y?: number, w?: number, h?: number, page?: number }> | null | undefined} words
 * @param {number} pageNumber
 * @param {{ left?: number, top?: number, width?: number, height?: number }} marquee
 * @param {number} imageW
 * @param {number} imageH
 */
export function wordsInMarquee(words, pageNumber, marquee, imageW, imageH) {
  if (!(imageW > 0) || !(imageH > 0)) return '';
  /** @type {Array<{ text: string, left: number, top: number, width: number, height: number }>} */
  const boxes = [];
  for (const word of words || []) {
    if (Number(word?.page) !== pageNumber) continue;
    const text = String(word?.text || '');
    const x = Number(word?.x);
    const y = Number(word?.y);
    const w = Number(word?.w);
    const h = Number(word?.h);
    if (!text.trim() || ![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue;
    boxes.push({
      text,
      left: (x / imageW) * 100,
      top: (y / imageH) * 100,
      width: (w / imageW) * 100,
      height: (h / imageH) * 100
    });
  }
  return textInMarquee(boxes, marquee);
}

/**
 * Marquee percentages as a 300 DPI crop. Too small a drag is ignored.
 * @param {{ left?: number, top?: number, width?: number, height?: number } | null | undefined} marquee
 * @param {number} imageW
 * @param {number} imageH
 */
export function marqueeToPixels(marquee, imageW, imageH) {
  if (!(imageW > 0) || !(imageH > 0)) return null;
  const left = Number(marquee?.left);
  const top = Number(marquee?.top);
  const width = Number(marquee?.width);
  const height = Number(marquee?.height);
  if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return null;
  const x = clampInt((left / 100) * imageW, 0, imageW);
  const y = clampInt((top / 100) * imageH, 0, imageH);
  const right = clampInt(((left + width) / 100) * imageW, 0, imageW);
  const bottom = clampInt(((top + height) / 100) * imageH, 0, imageH);
  const w = right - x;
  const h = bottom - y;
  if (w < 2 || h < 2) return null;
  return { x, y, w, h };
}

/**
 * @param {{ text?: string, left?: number, top?: number, width?: number, height?: number }} box
 * @param {{ left?: number, top?: number, width?: number, height?: number }} marquee
 */
function overlaps(box, marquee) {
  const left = Number(box.left);
  const top = Number(box.top);
  const right = left + Number(box.width);
  const bottom = top + Number(box.height);
  const mLeft = Number(marquee.left);
  const mTop = Number(marquee.top);
  const mRight = mLeft + Number(marquee.width);
  const mBottom = mTop + Number(marquee.height);
  if (![left, top, right, bottom, mLeft, mTop, mRight, mBottom].every(Number.isFinite)) return false;
  return left < mRight && right > mLeft && top < mBottom && bottom > mTop;
}

/**
 * @param {Array<{ text?: string, left?: number, top?: number, width?: number, height?: number }>} boxes
 */
function joinReadingOrder(boxes) {
  const sorted = boxes.slice().sort((a, b) => Number(a.top) - Number(b.top) || Number(a.left) - Number(b.left));
  /** @type {Array<{ top: number, height: number, items: typeof sorted }>} */
  const lines = [];
  for (const box of sorted) {
    const height = Math.max(Number(box.height) || 0, 0.1);
    const line = lines.find((entry) => Math.abs(entry.top - Number(box.top)) <= Math.max(height, entry.height) * 0.6);
    if (line) {
      line.items.push(box);
      line.height = Math.max(line.height, height);
    } else {
      lines.push({ top: Number(box.top), height, items: [box] });
    }
  }
  return lines
    .map((line) => {
      const items = line.items.slice().sort((a, b) => Number(a.left) - Number(b.left));
      let text = '';
      /** @type {typeof items[number] | null} */
      let prev = null;
      for (const item of items) {
        const piece = String(item.text || '');
        if (prev) {
          const gap = Number(item.left) - (Number(prev.left) + Number(prev.width));
          const separated = gap > Math.max(Number(prev.height) || 0, Number(item.height) || 0, 0.4) * 0.2;
          if (separated && !/\s$/.test(text) && !/^\s/.test(piece)) text += ' ';
        }
        text += piece;
        prev = item;
      }
      return text.trim();
    })
    .filter(Boolean)
    .join(' ');
}

/** @param {number} value @param {number} min @param {number} max */
function clampInt(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}
