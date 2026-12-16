import assert from 'node:assert/strict';
import test from 'node:test';
import { assignTemplateSidecar, hasLookupFailure, validateReviewFields } from './validation.js';

const swpResolved = [
  { name: 'swpd', value: '20261214', required: true },
  { name: 'doc_id', value: '469', required: true },
  { name: 'DocName', value: 'SWP-PRO - Pipe Polisher', required: false },
  { name: 'staff_id', value: '4157', required: true },
  { name: 'EmployeeName', value: 'Dean Phillips', required: false },
  { name: 'WorkArea', value: 'Steel Proc (PRO)', required: false }
];

test('SWP valid resolved fields pass with no blocking issues', () => {
  const result = validateReviewFields({ templateId: 'swp', fields: swpResolved });
  assert.equal(result.issues.length, 0);
  assert.deepEqual(result.fieldFlags, {});
  assert.equal(result.blocking, false);
});

test('SWP fake doc_id and staff_id flag all lookup-linked fields and block approval', () => {
  const fields = [
    { name: 'swpd', value: '20261214', required: true },
    { name: 'doc_id', value: '12345', required: true },
    { name: 'DocName', value: null, required: false },
    { name: 'staff_id', value: '5123', required: true },
    { name: 'EmployeeName', value: null, required: false },
    { name: 'WorkArea', value: null, required: false }
  ];
  const result = validateReviewFields({ templateId: 'swp', fields });
  assert.equal(result.blocking, true);
  assert.equal(result.issues.length, 2);
  assert.equal(result.issues[0].field, 'doc_id');
  assert.equal(result.issues[1].field, 'staff_id');
  for (const name of ['doc_id', 'DocName', 'staff_id', 'EmployeeName', 'WorkArea']) {
    assert.equal(result.fieldFlags[name]?.kind, 'lookup');
  }
  assert.equal(result.fieldFlags.swpd, undefined);
});

test('SWP live lookupErrors take precedence without duplicating database check issues', () => {
  const fields = [
    { name: 'swpd', value: '20261214', required: true },
    { name: 'doc_id', value: '99999', required: true },
    { name: 'DocName', value: null, required: false },
    { name: 'staff_id', value: '4157', required: true },
    { name: 'EmployeeName', value: 'Dean Phillips', required: false },
    { name: 'WorkArea', value: 'Steel Proc (PRO)', required: false }
  ];
  const result = validateReviewFields({
    templateId: 'swp',
    fields,
    values: { doc_id: '99999' },
    lookupErrors: { doc_id: 'Lookup failed' }
  });
  assert.equal(result.blocking, true);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].kind, 'lookup');
  assert.equal(result.issues[0].message, 'Lookup failed');
  assert.equal(result.fieldFlags.doc_id?.kind, 'lookup');
  assert.equal(result.fieldFlags.DocName?.kind, 'lookup');
});

test('generic template missing required field creates a required blocking flag', () => {
  const fields = [
    { name: 'vendor', value: 'TRIPLEM', required: true },
    { name: 'order', value: '', required: true }
  ];
  const result = validateReviewFields({ templateId: 'AccountsAP', fields });
  assert.equal(result.blocking, true);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].field, 'order');
  assert.equal(result.issues[0].kind, 'required');
  assert.equal(result.fieldFlags.order?.kind, 'required');
  assert.equal(result.fieldFlags.vendor, undefined);
});

test('hasLookupFailure detects matched SWP with missing DB names and ignores resolved or approved docs', () => {
  assert.equal(
    hasLookupFailure({
      template_id: 'swp',
      status: 'matched',
      fieldList: [
        { name: 'doc_id', value: '12345' },
        { name: 'staff_id', value: '5123' }
      ]
    }),
    true
  );
  assert.equal(
    hasLookupFailure({
      template_id: 'swp',
      status: 'matched',
      fieldList: swpResolved
    }),
    false
  );
  assert.equal(
    hasLookupFailure({
      template_id: 'swp',
      status: 'approved',
      fieldList: [{ name: 'doc_id', value: '12345' }]
    }),
    false
  );
  assert.equal(
    hasLookupFailure({
      template_id: 'AccountsAP',
      status: 'matched',
      fieldList: [{ name: 'vendor', value: 'ACME' }]
    }),
    false
  );
  assert.equal(
    hasLookupFailure({
      template_id: 'hr-trainingplan',
      status: 'matched',
      fieldList: [{ name: 'staff_id', value: '3710' }]
    }),
    true
  );
  const training = validateReviewFields({
    templateId: 'hr-trainingplan',
    fields: [
      { name: 'staff_id', value: '3710', required: true },
      { name: 'EmployeeName', value: 'Ada', required: false },
      { name: 'WorkArea', value: 'Yard', required: false }
    ]
  });
  assert.equal(training.blocking, false);
});

test('assignTemplateSidecar sets template_id, status matched_incomplete, initializes fields, and keeps OCR context', () => {
  const updated = assignTemplateSidecar(
    {
      template_id: null,
      status: 'unmatched',
      ocr_preview: 'crooked SWP text',
      ocr_boxes: [{ text: '20261214', x: 10, y: 20, w: 30, h: 10, page: 1 }],
      extraction_method: 'ocr',
      source_file: 'scan-001.pdf',
      filehold_error: 'stale error',
      filehold_sent: true,
      filehold_attempts: 5,
      filehold_next_retry_at: '2099-01-01T00:00:00.000Z',
      filehold_failed: true,
      fields: { swpd: { value: '20261214', confidence: 0.9 } }
    },
    {
      id: 'swp',
      fields: [{ name: 'swpd' }, { name: 'doc_id' }, { name: 'staff_id' }]
    },
    'scan-001.pdf',
    '2026-12-15T00:00:00.000Z'
  );
  assert.equal(updated.template_id, 'swp');
  const named = assignTemplateSidecar(
    {},
    { id: 'WHS_SWP', sourceId: 'swp', fields: [] },
    'scan-001.pdf',
    '2026-12-16T00:00:00.000Z'
  );
  assert.equal(named.template_id, 'swp');
  assert.equal(updated.status, 'matched_incomplete');
  assert.equal(updated.overall_confidence, 0);
  assert.equal(updated.ocr_preview, 'crooked SWP text');
  assert.equal(updated.ocr_boxes.length, 1);
  assert.equal(updated.filehold_error, undefined);
  assert.equal(updated.filehold_sent, undefined);
  assert.equal(updated.filehold_attempts, undefined);
  assert.equal(updated.filehold_next_retry_at, undefined);
  assert.equal(updated.filehold_failed, undefined);
  assert.deepEqual(updated.fields.swpd, { value: '20261214', confidence: 0.9 });
  assert.deepEqual(updated.fields.doc_id, { value: null, confidence: 0 });
  assert.deepEqual(updated.fields.staff_id, { value: null, confidence: 0 });
});
