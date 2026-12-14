export const COLUMNS = ['filename', 'template', 'status', 'staff_id', 'doc_id', 'swpd', 'processed_at'];

export const COLUMN_DEFAULTS = {
  filename: 220,
  template: 110,
  status: 140,
  staff_id: 90,
  doc_id: 80,
  swpd: 100,
  processed_at: 180
};

export const SELECT_COLUMN = 40;
export const ACTION_COLUMN = 92;
export const COLUMN_MIN = 64;
export const COLUMN_MAX = 520;
export const PANEL_DEFAULT = 480;
export const PANEL_MIN = 300;
export const PANEL_MAX = 960;
export const PREVIEW_DEFAULT = 360;
export const PREVIEW_MIN = 140;
export const OCR_DEFAULT = 160;
export const OCR_MIN = 72;
export const QUEUE_DEFAULT = 220;
export const QUEUE_MIN = 120;
export const QUEUE_ROW_HEIGHT = 36;
export const FIELDS_DEFAULT = 380;
export const FIELDS_MIN = 260;
export const FIELDS_MAX = 640;

export const STORAGE = {
  theme: 'tm-scan-theme',
  columns: 'tm-scan-columns',
  panel: 'tm-scan-panel-width',
  preview: 'tm-scan-preview-height',
  ocr: 'tm-scan-ocr-height',
  queue: 'tm-scan-queue-height',
  fields: 'tm-scan-fields-width'
};

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function readSize(value, fallback, min, max) {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return clamp(fallback, min, max);
  return clamp(n, min, max);
}

export function columnWidthsFrom(stored) {
  const next = { ...COLUMN_DEFAULTS };
  if (!stored || typeof stored !== 'object') return next;
  for (const column of COLUMNS) {
    next[column] = readSize(stored[column], COLUMN_DEFAULTS[column], COLUMN_MIN, COLUMN_MAX);
  }
  return next;
}

export function tableWidth(widths) {
  return (
    SELECT_COLUMN +
    ACTION_COLUMN +
    COLUMNS.reduce((sum, column) => sum + (Number(widths?.[column]) || 0), 0)
  );
}

/** Widest the preview panel can be while leaving room for the folder list and the table. */
export function panelLimit(viewportWidth) {
  const width = Number(viewportWidth);
  if (!Number.isFinite(width) || width <= 0) return PANEL_MAX;
  return Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.floor(width - 420)));
}

/**
 * Drag the panel's left edge. A positive delta means the pointer moved right, which narrows the panel.
 */
export function resizePanel(start, delta, viewportWidth) {
  return clamp(start - delta, PANEL_MIN, panelLimit(viewportWidth));
}

/** Drag a handle on the bottom edge of a pane. A positive delta makes that pane taller. */
export function resizeFromBottom(start, delta, min, max) {
  return clamp(start + delta, min, max);
}

/** Drag a handle on the top edge of a pane. A positive delta makes that pane shorter. */
export function resizeFromTop(start, delta, min, max) {
  return clamp(start - delta, min, max);
}

export function resizeColumn(start, delta) {
  return resizeFromBottom(start, delta, COLUMN_MIN, COLUMN_MAX);
}

/** Header, splitters, and the minimum field area kept on screen beside the two panes. */
export const PANE_RESERVE = 264;

/** Tallest the PDF pane can be without covering the current OCR pane and the fields. */
export function previewLimit(asideHeight, ocrHeight = OCR_DEFAULT) {
  const height = Number(asideHeight);
  const ocr = Number(ocrHeight);
  if (!Number.isFinite(height) || height < 480) return 4000;
  const used = Number.isFinite(ocr) ? ocr : OCR_DEFAULT;
  return Math.max(PREVIEW_MIN, Math.floor(height - used - PANE_RESERVE));
}

/** Tallest the OCR pane can be without covering the current PDF pane and the fields. */
export function ocrLimit(asideHeight, previewHeight = PREVIEW_DEFAULT) {
  const height = Number(asideHeight);
  const preview = Number(previewHeight);
  if (!Number.isFinite(height) || height < 480) return 4000;
  const used = Number.isFinite(preview) ? preview : PREVIEW_DEFAULT;
  return Math.max(OCR_MIN, Math.floor(height - used - PANE_RESERVE));
}

/** Tallest the queue table pane can be while leaving room for the verification workbench below. */
export function queueLimit(workspaceHeight) {
  const height = Number(workspaceHeight);
  if (!Number.isFinite(height) || height < 360) return QUEUE_DEFAULT;
  return Math.max(QUEUE_MIN, Math.floor(height - 260));
}

/** Widest the fields column can be while leaving room for the PDF preview beside it. */
export function fieldsLimit(workspaceWidth) {
  const width = Number(workspaceWidth);
  if (!Number.isFinite(width) || width < 640) return FIELDS_DEFAULT;
  return Math.min(FIELDS_MAX, Math.max(FIELDS_MIN, Math.floor(width - 320)));
}

/** Drag the splitter on the right edge of the fields pane. */
export function resizeFields(start, delta, workspaceWidth) {
  return clamp(start + delta, FIELDS_MIN, fieldsLimit(workspaceWidth));
}

/** Snap queue height to whole visible rows after fixed chrome (header, thead, horizontal scrollbar). */
export function snapQueueHeight(height, min, max, chromeHeight, rowHeight = QUEUE_ROW_HEIGHT) {
  const upper = Math.max(min, max);
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) return clamp(height, min, upper);
  const chrome = Number.isFinite(chromeHeight) && chromeHeight > 0 ? chromeHeight : 0;
  const minRows = Math.max(1, Math.ceil((min - chrome) / rowHeight));
  if (chrome + minRows * rowHeight > upper) return clamp(height, min, upper);
  const maxRows = Math.max(minRows, Math.floor((upper - chrome) / rowHeight));
  const rows = clamp(Math.round((height - chrome) / rowHeight), minRows, maxRows);
  return chrome + rows * rowHeight;
}
