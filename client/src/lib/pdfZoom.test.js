import assert from 'node:assert/strict';
import test from 'node:test';
import { initialPreviewZoom } from './pdfZoom.js';

test('portrait pages open fitted to the preview width', () => {
  assert.equal(initialPreviewZoom(true, true), 1);
  assert.equal(initialPreviewZoom(true, false), 1);
});

test('landscape pages with highlights open at 125 percent', () => {
  assert.equal(initialPreviewZoom(false, true), 1.25);
  assert.equal(initialPreviewZoom(false, false), 1);
});
