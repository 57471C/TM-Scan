import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_COLUMN,
  COLUMN_DEFAULTS,
  COLUMN_MAX,
  COLUMN_MIN,
  OCR_MIN,
  PANEL_MAX,
  PANEL_MIN,
  PREVIEW_MIN,
  SELECT_COLUMN,
  columnWidthsFrom,
  ocrLimit,
  panelLimit,
  previewLimit,
  resizeColumn,
  resizeFromTop,
  resizePanel,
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
});
