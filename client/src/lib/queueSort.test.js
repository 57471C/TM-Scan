import assert from 'node:assert/strict';
import test from 'node:test';
import { nextSort, readQueueSort, sortDocuments } from './queueSort.js';

const statusText = (doc) => {
  if (doc.status === 'matched_incomplete') return 'Needs fields';
  if (doc.status === 'matched') return 'Matched';
  return doc.status ? String(doc.status) : 'Unknown';
};

test('a header click cycles ascending, descending, then the original order', () => {
  assert.deepEqual(nextSort(null, 'filename'), { column: 'filename', direction: 'asc' });
  assert.deepEqual(nextSort({ column: 'filename', direction: 'asc' }, 'filename'), {
    column: 'filename',
    direction: 'desc'
  });
  assert.deepEqual(nextSort({ column: 'filename', direction: 'desc' }, 'filename'), {
    column: '',
    direction: ''
  });
  assert.deepEqual(nextSort({ column: 'filename', direction: 'desc' }, 'status'), {
    column: 'status',
    direction: 'asc'
  });
  assert.deepEqual(nextSort({ column: 'filename', direction: 'asc' }, 'missing'), {
    column: '',
    direction: ''
  });
});

test('stored sort ignores an unknown column or direction', () => {
  assert.deepEqual(readQueueSort(null), { column: '', direction: '' });
  assert.deepEqual(readQueueSort({ column: 'secret', direction: 'asc' }), { column: '', direction: '' });
  assert.deepEqual(readQueueSort({ column: 'template', direction: 'sideways' }), { column: '', direction: '' });
  assert.deepEqual(readQueueSort({ column: 'processed_at', direction: 'desc' }), {
    column: 'processed_at',
    direction: 'desc'
  });
});

test('sorting covers the visible columns and pages from the sorted list', () => {
  const docs = [
    { filename: 'b-10.pdf', template: 'WHS', status: 'matched', staff_id: '99', doc_id: '2', swpd: '20261202', processed_at: '2026-12-02T00:00:00.000Z' },
    { filename: 'a-2.pdf', template: '', status: 'matched_incomplete', staff_id: '', doc_id: '10', swpd: '', processed_at: '' },
    { filename: 'a-10.pdf', template: 'Accounts', status: 'matched', staff_id: '100', doc_id: '', swpd: '20261210', processed_at: '2026-12-10T00:00:00.000Z' }
  ];

  const byName = sortDocuments(docs, { column: 'filename', direction: 'asc' });
  assert.deepEqual(byName.map((doc) => doc.filename), ['a-2.pdf', 'a-10.pdf', 'b-10.pdf']);
  assert.deepEqual(sortDocuments(docs, { column: 'filename', direction: 'desc' }).map((doc) => doc.filename), [
    'b-10.pdf',
    'a-10.pdf',
    'a-2.pdf'
  ]);

  assert.deepEqual(sortDocuments(docs, { column: 'template', direction: 'asc' }).map((doc) => doc.template), [
    'Accounts',
    'WHS',
    ''
  ]);
  assert.deepEqual(
    sortDocuments(docs, { column: 'status', direction: 'asc' }, statusText).map((doc) => doc.filename),
    ['b-10.pdf', 'a-10.pdf', 'a-2.pdf']
  );
  assert.deepEqual(sortDocuments(docs, { column: 'staff_id', direction: 'asc' }).map((doc) => doc.staff_id), [
    '99',
    '100',
    ''
  ]);
  assert.deepEqual(sortDocuments(docs, { column: 'doc_id', direction: 'desc' }).map((doc) => doc.doc_id), [
    '10',
    '2',
    ''
  ]);
  assert.deepEqual(sortDocuments(docs, { column: 'swpd', direction: 'asc' }).map((doc) => doc.filename), [
    'b-10.pdf',
    'a-10.pdf',
    'a-2.pdf'
  ]);
  assert.deepEqual(
    sortDocuments(docs, { column: 'processed_at', direction: 'desc' }).map((doc) => doc.filename),
    ['a-10.pdf', 'b-10.pdf', 'a-2.pdf']
  );

  const page = sortDocuments(docs, { column: 'filename', direction: 'asc' }).slice(0, 2);
  assert.deepEqual(page.map((doc) => doc.filename), ['a-2.pdf', 'a-10.pdf']);
});

test('clearing the sort restores the original order and equal rows stay stable', () => {
  const docs = [
    { filename: 'same.pdf', template: 'WHS', status: 'matched' },
    { filename: 'same.pdf', template: 'WHS', status: 'matched' },
    { filename: 'other.pdf', template: 'Accounts', status: 'matched' }
  ];
  const sorted = sortDocuments(docs, { column: 'template', direction: 'asc' });
  assert.equal(sorted[0], docs[2]);
  assert.equal(sorted[1], docs[0]);
  assert.equal(sorted[2], docs[1]);
  const cleared = sortDocuments(docs, nextSort({ column: 'template', direction: 'desc' }, 'template'));
  assert.deepEqual(cleared, docs);
  assert.notEqual(cleared, docs);
});
