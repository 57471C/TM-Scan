import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_COLUMN,
  COLUMN_DEFAULTS,
  COLUMN_MAX,
  COLUMN_MIN,
  FIELDS_DEFAULT,
  FIELDS_MAX,
  FIELDS_MIN,
  OCR_MIN,
  PANEL_MAX,
  PANEL_MIN,
  PREVIEW_MIN,
  QUEUE_DEFAULT,
  QUEUE_MIN,
  QUEUE_ROW_HEIGHT,
  SELECT_COLUMN,
  columnWidthsFrom,
  fieldsLimit,
  ocrLimit,
  panelLimit,
  previewLimit,
  queueLimit,
  resizeColumn,
  resizeFields,
  resizeFromTop,
  resizePanel,
  snapQueueHeight,
  tableWidth
} from './panes.js';

test('column widths fall back and stay inside the limits', () => {
  const fresh = columnWidthsFrom(null);
  assert.equal(fresh.filename, COLUMN_DEFAULTS.filename);
  assert.equal(tableWidth(fresh), 920 + SELECT_COLUMN + ACTION_COLUMN);

  const stored = columnWidthsFrom({ filename: 10, status: 900, swpd: '150', doc_id: 'nope', extra: 400 });
  assert.equal(stored.filename, COLUMN_MIN);
  assert.equal(stored.status, COLUMN_MAX);
  assert.equal(stored.swpd, 150);
  assert.equal(stored.doc_id, COLUMN_DEFAULTS.doc_id);
  assert.equal(stored.template, COLUMN_DEFAULTS.template);
  assert.equal('extra' in stored, false);
});

test('panel, preview, and OCR drags follow the pointer and stop at the edges', () => {
  assert.equal(panelLimit(1600), PANEL_MAX);
  assert.equal(panelLimit(900), 480);
  assert.equal(panelLimit(600), PANEL_MIN);

  assert.equal(resizePanel(480, 40, 1600), 440);
  assert.equal(resizePanel(480, -800, 1600), PANEL_MAX);
  assert.equal(resizePanel(320, 80, 1600), PANEL_MIN);

  assert.equal(resizeColumn(220, 30), 250);
  assert.equal(resizeColumn(80, -40), COLUMN_MIN);

  assert.equal(previewLimit(900, 160), 476);
  assert.equal(previewLimit(200, 160), 4000);
  assert.equal(ocrLimit(900, 360), 276);
  assert.equal(ocrLimit(900, 700), OCR_MIN);
  assert.equal(resizeFromTop(160, 40, OCR_MIN, 300), 120);
  assert.equal(resizeFromTop(160, -40, OCR_MIN, 300), 200);
  assert.equal(Math.max(PREVIEW_MIN, 140), 140);

  assert.equal(queueLimit(300), QUEUE_DEFAULT);
  assert.equal(queueLimit(800), 540);
  assert.equal(queueLimit(370), QUEUE_MIN);

  assert.equal(fieldsLimit(500), FIELDS_DEFAULT);
  assert.equal(fieldsLimit(1200), FIELDS_MAX);
  assert.equal(fieldsLimit(700), 380);
  assert.equal(resizeFields(380, 50, 1200), 430);
  assert.equal(resizeFields(380, -300, 1200), FIELDS_MIN);
  assert.equal(resizeFields(380, 500, 700), 380);
});

test('snapQueueHeight aligns queue height to whole rows above chrome', () => {
  assert.equal(QUEUE_ROW_HEIGHT, 36);
  // chrome = 69 (header 37 + thead 32), rowHeight = 36
  assert.equal(snapQueueHeight(220, QUEUE_MIN, 400, 69, 36), 213); // 4 rows
  assert.equal(snapQueueHeight(165, QUEUE_MIN, 400, 69, 36), 177); // 3 rows
  // Clamps to minRows and maxRows without exceeding upper bound
  assert.equal(snapQueueHeight(120, QUEUE_MIN, 400, 69, 36), 141); // 2 rows (>= 120)
  assert.equal(snapQueueHeight(500, QUEUE_MIN, 260, 69, 36), 249); // 5 rows (<= 260)
  // Accounts for extra chrome (e.g. horizontal scrollbar +15px)
  assert.equal(snapQueueHeight(220, QUEUE_MIN, 400, 84, 36), 228); // 84 + 4*36
  // Falls back cleanly on invalid rowHeight or tight upper bound
  assert.equal(snapQueueHeight(220, QUEUE_MIN, 400, 69, 0), 220);
  assert.equal(snapQueueHeight(150, QUEUE_MIN, 130, 110, 36), 130);
});
