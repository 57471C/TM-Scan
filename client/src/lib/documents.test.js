import assert from 'node:assert/strict';
import test from 'node:test';
import { documentQueryFilter, indexRowFromSummary, rowVisible, stageTimes, workspaceLists } from './documents.js';

const templates = new Map([
  ['swp', { id: 'WHS_SWP', sourceId: 'swp', name: 'Safe Work Procedure' }],
  ['WHS_SWP', { id: 'WHS_SWP', sourceId: 'swp', name: 'Safe Work Procedure' }]
]);

test('index rows keep the queue fields and one stage time', () => {
  const row = indexRowFromSummary({
    folder: 'review',
    filename: 'card.pdf',
    at: '2026-12-17T01:00:00.000Z',
    summary: {
      template_id: 'swp',
      status: 'matched',
      processed_at: '2026-12-17T00:30:00.000Z',
      lookup_failed: false,
      fieldList: [
        { name: 'staff_id', value: '1426' },
        { name: 'doc_id', value: '32' },
        { name: 'part_code', value: '4AHTRA0980L' },
        { name: 'job_number', value: '17975654' }
      ],
      ocr_preview: 'x'.repeat(80)
    }
  });
  assert.equal(row.staffId, '1426');
  assert.equal(row.docId, '32');
  assert.equal(row.partCode, '4AHTRA0980L');
  assert.equal(row.jobNumber, '17975654');
  assert.equal(row.review_time, '2026-12-17T01:00:00.000Z');
  assert.equal(row.processed_time, null);
  assert.equal(row.possiblyBlank, false);
  assert.equal(stageTimes('archive', '2026-12-17T02:00:00.000Z').processed_time, '2026-12-17T02:00:00.000Z');
});

test('grants hide other templates, exceptions, and archive', () => {
  const rows = [
    { folder: 'review', filename: 'swp.pdf', template_id: 'swp', status: 'matched', outbound: false, outbound_ids: [] },
    { folder: 'review', filename: 'ap.pdf', template_id: 'AccountsAP', status: 'matched', outbound: false, outbound_ids: [] },
    { folder: 'exceptions', filename: 'bad.pdf', template_id: 'swp', status: 'unmatched', outbound: false, outbound_ids: [] },
    { folder: 'archive', filename: 'old.pdf', template_id: 'swp', status: 'approved', outbound: false, outbound_ids: [] },
    {
      folder: 'processed',
      filename: 'out.pdf',
      template_id: null,
      status: 'approved',
      outbound: true,
      outbound_ids: ['WHS_SWP']
    }
  ];
  const whs = { username: 'whs', templates: ['WHS'] };
  const admin = { username: 'admin', templates: ['*'] };
  const whsLists = workspaceLists(rows, 'review', whs, templates);
  assert.deepEqual(whsLists.documents.map((doc) => doc.filename), ['swp.pdf']);
  assert.equal(whsLists.folders.find((folder) => folder.id === 'exceptions').count, 0);
  assert.equal(whsLists.folders.find((folder) => folder.id === 'archive').count, 0);
  assert.equal(whsLists.folders.find((folder) => folder.id === 'processed').count, 1);
  assert.equal(workspaceLists(rows, 'review', admin, templates).documents.length, 2);
  assert.equal(rowVisible(whs, { folder: 'archive', template_id: 'swp', status: 'approved', access_id: 'WHS_SWP' }), false);
  const filter = documentQueryFilter(whs, templates);
  assert.match(filter.where, /exceptions/);
  assert.match(filter.where, /archive/);
  assert.deepEqual(filter.params[0].slice().sort(), ['WHS', 'WHS_SWP', 'swp']);
  const adminFilter = documentQueryFilter(admin, templates);
  assert.equal(adminFilter.where, '');
  assert.deepEqual(adminFilter.params, []);
});
