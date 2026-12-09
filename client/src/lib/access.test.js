import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accessLabel,
  applyFieldEdits,
  canSeeDocument,
  csvCell,
  csvDocument,
  isAdminOnly,
  orderFields,
  parseTemplate,
  parseUsers,
  resolveCurrentUser,
  safePdfName,
  parseOcrBoxes,
  summarizeDocument,
  workspaceHref
} from './access.js';

const admin = { username: 'admin', templates: ['*'], admin: true };
const swp = { username: 'swp', templates: ['swp'], admin: false };
const staff = { username: 'staff', templates: ['staff-form'], admin: false };
const wildcard = { username: 'lead', templates: ['*'], admin: false };

test('pdf names stay inside one folder', () => {
  assert.equal(safePdfName('0626_001 Signed.pdf'), '0626_001 Signed.pdf');
  assert.equal(safePdfName('../processed/x.pdf'), null);
  assert.equal(safePdfName('nested/file.pdf'), null);
  assert.equal(safePdfName('notes.txt'), null);
  assert.equal(safePdfName('a..b.pdf'), null);
});

test('admin sees unmatched documents and other users do not', () => {
  const unmatched = { template_id: null, status: 'unmatched' };
  const bare = { template_id: null, status: 'no sidecar' };
  const swpDoc = { template_id: 'swp', status: 'matched' };
  const staffDoc = { template_id: 'staff-form', status: 'matched_incomplete' };

  assert.equal(isAdminOnly(unmatched), true);
  assert.equal(canSeeDocument(admin, unmatched), true);
  assert.equal(canSeeDocument(admin, bare), true);
  assert.equal(canSeeDocument(admin, staffDoc), true);
  assert.equal(canSeeDocument(swp, unmatched), false);
  assert.equal(canSeeDocument(swp, bare), false);
  assert.equal(canSeeDocument(wildcard, unmatched), false);
  assert.equal(canSeeDocument(swp, swpDoc), true);
  assert.equal(canSeeDocument(swp, staffDoc), false);
  assert.equal(canSeeDocument(staff, swpDoc), false);
  assert.equal(canSeeDocument(wildcard, swpDoc), true);
  assert.equal(canSeeDocument(swp, { template_id: 'swp', status: 'unmatched' }), false);
});

test('users.json maps usernames to template ids and requires admin', () => {
  const users = parseUsers({ admin: ['*'], swp: ['swp'] });
  assert.equal(resolveCurrentUser(users, 'swp').username, 'swp');
  assert.equal(resolveCurrentUser(users, '').username, 'admin');
  assert.equal(resolveCurrentUser(users, 'missing').username, 'admin');
  assert.equal(accessLabel(users.admin), 'All documents, including unmatched');
  assert.equal(accessLabel(users.swp), 'swp');
  assert.throws(() => parseUsers({ swp: ['swp'] }), /admin/);
});

test('csv cells follow the server quoting rules and template field order', () => {
  assert.equal(csvCell('1426'), '1426');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  const body = csvDocument({
    fieldNames: ['swpd', 'doc_id', 'staff_id'],
    valuesByName: { staff_id: '1426', doc_id: '32', swpd: '20261012' },
    includeHeader: true
  });
  assert.equal(body, 'swpd,doc_id,staff_id\n20261012,32,1426\n');
  const next = csvDocument({
    fieldNames: ['swpd', 'doc_id', 'staff_id'],
    valuesByName: { swpd: '20261013', doc_id: '7', staff_id: '99' },
    includeHeader: false
  });
  assert.equal(next, '20261013,7,99\n');
});

test('summarize reads the sidecar columns and approval confirms edited fields', () => {
  const doc = summarizeDocument(
    '0626_001 Signed.pdf',
    {
      template_id: 'swp',
      status: 'matched',
      fields: {
        doc_id: { value: '32', confidence: 1 },
        staff_id: { value: '1426', confidence: 1 },
        swpd: { value: '20261012', confidence: 1 }
      },
      processed_at: '2026-12-08T12:17:00.421Z'
    },
    'ok'
  );
  assert.equal(doc.template, 'swp');
  assert.equal(doc.staff_id, '1426');
  assert.equal(doc.doc_id, '32');
  assert.equal(doc.swpd, '20261012');

  const template = parseTemplate({
    id: 'swp',
    name: 'Safe Work Procedure',
    fields: [
      { name: 'swpd', required: true },
      { name: 'doc_id', required: true },
      { name: 'staff_id', required: true }
    ],
    output: { type: 'csv', path: '../processed/swp.csv' }
  });
  const fields = orderFields(doc.fieldList, template.fields);
  assert.deepEqual(fields.map((field) => field.name), ['swpd', 'doc_id', 'staff_id']);

  const updated = applyFieldEdits(
    {
      template_id: 'swp',
      status: 'matched_incomplete',
      ocr_preview: 'SWPD:',
      fields: {
        swpd: { value: '20261012', confidence: 1 },
        doc_id: { value: null, confidence: 0 },
        staff_id: { value: '1426', confidence: 1 }
      },
      overall_confidence: 0.66,
      source_file: 'scan.pdf',
      processed_at: '2026-12-08T00:00:00.000Z',
      extraction_method: 'ocr',
      ocr_boxes: [
        { text: '20260820', x: 738, y: 2523, w: 292, h: 48, page: 1 },
        { text: '', x: 1, y: 1, w: 1, h: 1, page: 1 },
        { text: 'nope', x: 1, y: 1, w: 0, h: 4, page: 1 }
      ]
    },
    { doc_id: ' 32 ' },
    '2026-12-08T12:30:00.000Z'
  );
  assert.equal(updated.status, 'approved');
  assert.equal(updated.fields.doc_id.value, '32');
  assert.equal(updated.fields.doc_id.confidence, 1);
  assert.equal(updated.fields.swpd.value, '20261012');
  assert.equal(updated.processed_at, '2026-12-08T12:30:00.000Z');
  assert.equal(updated.overall_confidence, 1);
  assert.deepEqual(updated.ocr_boxes, [{ text: '20260820', x: 738, y: 2523, w: 292, h: 48, page: 1 }]);
  assert.deepEqual(parseOcrBoxes(null), []);
});

test('workspace links keep the folder and document', () => {
  assert.equal(workspaceHref('review'), '/?folder=review');
  assert.equal(workspaceHref('processed', '0626_001 Signed.pdf'), '/?folder=processed&doc=0626_001+Signed.pdf');
});
