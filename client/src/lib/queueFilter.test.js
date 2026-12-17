import assert from 'node:assert/strict';
import test from 'node:test';
import { filterDocuments, queueRowText } from './queueFilter.js';

const docs = [
  {
    filename: 'Invoice-10.pdf',
    template: 'Accounts',
    status: 'matched_incomplete',
    staff_id: '4130',
    doc_id: '',
    swpd: '20261214',
    processed_at: '2026-12-14T01:02:00.000Z',
    ocr_preview: 'secret-token'
  },
  {
    filename: 'blank-page.pdf',
    template: 'WHS',
    status: 'unmatched',
    staff_id: '',
    doc_id: '32',
    swpd: '',
    processed_at: '',
    possibly_blank: true
  }
];

const statusText = (doc) => (doc.status === 'matched_incomplete' ? 'Needs fields' : 'Unmatched');
const processedText = (doc) => (doc.processed_at ? '14 Dec, 01:02' : '');

test('an empty filter keeps every row and does not mutate the list', () => {
  const filtered = filterDocuments(docs, '   ');
  assert.deepEqual(filtered.map((doc) => doc.filename), ['Invoice-10.pdf', 'blank-page.pdf']);
  assert.notEqual(filtered, docs);
});

test('the filter matches filename or any visible value, ignoring case', () => {
  const textOf = (doc) => queueRowText(doc, { statusText, processedText });
  assert.deepEqual(filterDocuments(docs, 'invoice-10', textOf).map((doc) => doc.filename), ['Invoice-10.pdf']);
  assert.deepEqual(filterDocuments(docs, 'ACCOUNTS', textOf).map((doc) => doc.filename), ['Invoice-10.pdf']);
  assert.deepEqual(filterDocuments(docs, 'needs', textOf).map((doc) => doc.filename), ['Invoice-10.pdf']);
  assert.deepEqual(filterDocuments(docs, '4130', textOf).map((doc) => doc.filename), ['Invoice-10.pdf']);
  assert.deepEqual(filterDocuments(docs, '14 dec', textOf).map((doc) => doc.filename), ['Invoice-10.pdf']);
  assert.deepEqual(filterDocuments(docs, 'possibly blank', textOf).map((doc) => doc.filename), ['blank-page.pdf']);
  assert.deepEqual(filterDocuments(docs, 'secret-token', textOf), []);
  assert.deepEqual(filterDocuments(docs, 'matched_incomplete', textOf), []);
});
