import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  accessLabel,
  applyFieldEdits,
  canSeeDocument,
  csvCell,
  csvDocument,
  isAdmin,
  isAdminOnly,
  normalizeTemplates,
  fieldLabel,
  orderFields,
  reviewFormFields,
  reviewTemplateFields,
  parseTemplate,
  parseUsers,
  safePdfName,
  parseOcrBoxes,
  summarizeDocument,
  documentDetail,
  fileholdRetryStatus,
  tableRow,
  approveHref,
  assignHref,
  nextQueueFilename,
  nextViewAfterDelete,
  templateFlowHref,
  visibleFolders,
  workspaceHref
} from './access.js';
import { possiblyBlankDocument } from './access.js';

const HASH = '$2b$10$lMynrUHKRpigybDTPBBWqOe1ZJATemZltfci5cP4teKu3mBRFRHPO';
const admin = { username: 'admin', templates: ['*'] };
const swp = { username: 'swp', templates: ['swp'] };
const staff = { username: 'staff', templates: ['staff-form'] };

test('an SWP sticker date is labeled File Date', () => {
  assert.equal(fieldLabel('swp', 'swpd'), 'File Date');
  assert.equal(fieldLabel('SWP', 'swpd'), 'File Date');
  assert.equal(fieldLabel('swp', 'staff_id'), 'staff_id');
  assert.equal(fieldLabel('AccountsAP', 'swpd'), 'swpd');
  assert.equal(fieldLabel('Production_jobcard', 'part_description'), 'Description');
  assert.equal(fieldLabel('Production_stockcycle', 'part_description'), 'part_description');
  assert.equal(fieldLabel('Production_stockupdate', 'part_description'), 'part_description');
  assert.equal(fieldLabel('AccountsAP', 'part_description'), 'part_description');
});

test('SWP API values stay in the review form and keep the sidecar text', () => {
  const fields = reviewFormFields('SWP', [
    { name: 'swpd', value: '20261207', confidence: 1, required: true },
    { name: 'doc_id', value: '469', confidence: 1, required: true },
    { name: 'staff_id', value: '4130', confidence: 1, required: true },
    { name: 'DocName', value: 'SWP-PRO - Shuz Tung Mandrel Benders', confidence: 1, required: false },
    { name: 'EmployeeName', value: 'Alistar Tovio', confidence: 1, required: false }
  ]);
  assert.deepEqual(
    fields.map((field) => field.name),
    ['swpd', 'doc_id', 'DocName', 'staff_id', 'EmployeeName', 'WorkArea']
  );
  assert.equal(fields.find((field) => field.name === 'DocName').value, 'SWP-PRO - Shuz Tung Mandrel Benders');
  assert.equal(fields.find((field) => field.name === 'EmployeeName').value, 'Alistar Tovio');
  assert.equal(fields.find((field) => field.name === 'WorkArea').value, null);
  assert.deepEqual(
    reviewFormFields('AccountsAP', [{ name: 'vendor', value: 'Coles' }]).map((field) => field.name),
    ['vendor']
  );
  const training = reviewFormFields('hr-trainingplan', [
    { name: 'staff_id', value: '3710', confidence: 1, required: true },
    { name: 'EmployeeName', value: 'Ada', confidence: 1, required: false }
  ]);
  assert.deepEqual(
    training.map((field) => field.name),
    ['staff_id', 'EmployeeName', 'WorkArea']
  );
  assert.equal(training.find((field) => field.name === 'EmployeeName').value, 'Ada');
  assert.equal(training.find((field) => field.name === 'WorkArea').value, null);
});

test('a matched template shows every defined field when the sidecar omits one', () => {
  const jobcard = parseTemplate({
    id: 'Production_jobcard',
    name: 'Production Job Card',
    fields: [{ name: 'job_number', anchor: 'Job Number', required: true }],
    output: { rename: '{job_number}.pdf' },
    filehold: {
      metadataFields: [
        { name: 'Jobcard Number', value: '{job_number}' },
        { name: 'Part Code', value: '{part_code}' },
        { name: 'FileDate', value: '{file_date}' }
      ]
    }
  });
  assert.deepEqual(reviewTemplateFields(jobcard).map((field) => field.name), ['job_number', 'part_code']);

  const missingPart = summarizeDocument(
    '1_013.pdf',
    {
      template_id: 'Production_jobcard',
      status: 'matched_incomplete',
      fields: { job_number: { value: null, confidence: 0 } }
    },
    'ok'
  );
  const shown = orderFields(missingPart.fieldList, reviewTemplateFields(jobcard));
  assert.deepEqual(shown.map((field) => field.name), ['job_number', 'part_code']);
  assert.equal(shown.find((field) => field.name === 'part_code').value, null);
  assert.equal(shown.find((field) => field.name === 'job_number').required, true);
  assert.equal(shown.find((field) => field.name === 'part_code').required, false);

  const emptyPart = summarizeDocument(
    '1_011.pdf',
    {
      template_id: 'Production_jobcard',
      status: 'matched_incomplete',
      fields: {
        job_number: { value: null, confidence: 0 },
        part_code: { value: null, confidence: 0 }
      }
    },
    'ok'
  );
  assert.deepEqual(
    orderFields(emptyPart.fieldList, reviewTemplateFields(jobcard)).map((field) => [field.name, field.value]),
    [
      ['job_number', null],
      ['part_code', null]
    ]
  );
  assert.deepEqual(
    reviewFormFields('Production_jobcard', shown).map((field) => field.name),
    ['job_number', 'part_code', 'part_description']
  );
  assert.equal(
    reviewFormFields('Production_jobcard', [
      { name: 'job_number', value: '17975654' },
      { name: 'part_code', value: '4AHTRA0980L' },
      { name: 'part_description', value: 'HB TR ang 980 L' }
    ]).find((field) => field.name === 'part_description').value,
    'HB TR ang 980 L'
  );
  assert.deepEqual(
    reviewFormFields('Production_stockcycle', [{ name: 'part_code', value: '4AHTRA0980L' }]).map((field) => field.name),
    ['part_code']
  );
  assert.deepEqual(
    reviewFormFields('Production_stockupdate', [{ name: 'batch_no', value: '12345678' }]).map((field) => field.name),
    ['batch_no']
  );
  assert.deepEqual(
    reviewFormFields('AccountsAP', [
      { name: 'vendor', value: 'Coles' },
      { name: 'part_code', value: '4AHTRA0980L' }
    ]).map((field) => field.name),
    ['vendor', 'part_code']
  );
  assert.deepEqual(
    reviewFormFields('swp', [
      { name: 'doc_id', value: '469' },
      { name: 'part_code', value: '4AHTRA0980L' }
    ]).map((field) => field.name),
    ['doc_id', 'DocName', 'part_code', 'EmployeeName', 'WorkArea']
  );

  const update = parseTemplate({
    id: 'Production_stockupdate',
    fields: [{ name: 'batch_no', anchor: 'Batch No:', required: true }],
    output: { rename: '{yyyymmdd}-{batch_no}.pdf' },
    filehold: {
      metadataFields: [{ name: 'FileDate', value: '{file_date}' }]
    }
  });
  assert.deepEqual(reviewTemplateFields(update).map((field) => field.name), ['batch_no']);

  const cycle = parseTemplate({
    id: 'Production_stockcycle',
    fields: [{ name: 'part_code', anchor: 'Code:', required: true }],
    output: { rename: '{yyyymmdd}-{part_code}.pdf' },
    filehold: {
      metadataFields: [
        { name: 'Part Code', value: '{part_code}' },
        { name: 'FileDate', value: '{file_date}' }
      ]
    }
  });
  assert.deepEqual(reviewTemplateFields(cycle).map((field) => field.name), ['part_code']);

  const swpTemplate = parseTemplate({
    id: 'swp',
    fields: [
      { name: 'swpd', required: true },
      { name: 'doc_id', required: true },
      { name: 'staff_id', required: true }
    ],
    output: { rename: '{StaffID}-{DocName}-{yyyymmdd}.pdf' },
    filehold: {
      metadataFields: [
        { name: 'Document Description', value: '{DocName}' },
        { name: 'Employee Number', value: '{staff_id}' },
        { name: 'Employee Name', value: '{EmployeeName}' },
        { name: 'Work Area', value: '{WorkArea}' },
        { name: 'Key Word Search', value: '{filename}' },
        { name: 'FileDate', value: '{yyyy-mm-dd}' }
      ]
    }
  });
  assert.deepEqual(reviewTemplateFields(swpTemplate).map((field) => field.name), [
    'swpd',
    'doc_id',
    'staff_id',
    'DocName',
    'EmployeeName',
    'WorkArea'
  ]);

  const accounts = parseTemplate({
    id: 'AccountsAP',
    fields: [
      { name: 'vendor', required: true },
      { name: 'order', required: true }
    ],
    output: { rename: '{vendor}-{order}.PDF' },
    filehold: {
      metadataFields: [
        { name: 'Key Word Search', value: '{vendor}' },
        { name: 'FileDate', value: '{dd-Mm-yyyy}' }
      ]
    }
  });
  assert.deepEqual(reviewTemplateFields(accounts).map((field) => field.name), ['vendor', 'order']);
  assert.deepEqual(reviewTemplateFields(null), []);

  const templatePath = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../../templates/Production_jobcard.json');
  const shipped = parseTemplate(JSON.parse(readFileSync(templatePath, 'utf8')), 'Production_jobcard.json');
  assert.deepEqual(reviewTemplateFields(shipped).map((field) => field.name), ['job_number', 'part_code']);
});

test('pdf names stay inside one folder', () => {
  assert.equal(safePdfName('0626_001 Signed.pdf'), '0626_001 Signed.pdf');
  assert.equal(safePdfName('../processed/x.pdf'), null);
  assert.equal(safePdfName('nested/file.pdf'), null);
  assert.equal(safePdfName('notes.txt'), null);
  assert.equal(safePdfName('a..b.pdf'), null);
});

test('a star grant sees unmatched and exception documents', () => {
  const unmatched = { template_id: null, status: 'unmatched' };
  const bare = { template_id: null, status: 'no sidecar' };
  const swpDoc = { template_id: 'swp', status: 'matched' };
  const staffDoc = { template_id: 'staff-form', status: 'matched_incomplete' };

  assert.equal(isAdmin(admin), true);
  assert.equal(isAdmin(swp), false);
  assert.equal(isAdminOnly(unmatched), true);
  assert.equal(canSeeDocument(admin, unmatched), true);
  assert.equal(canSeeDocument(admin, bare), true);
  assert.equal(canSeeDocument(admin, staffDoc), true);
  assert.equal(canSeeDocument(admin, swpDoc, 'exceptions'), true);
  assert.equal(canSeeDocument(swp, unmatched), false);
  assert.equal(canSeeDocument(swp, bare), false);
  assert.equal(canSeeDocument(swp, swpDoc, 'exceptions'), false);
  assert.equal(canSeeDocument(swp, swpDoc), true);
  assert.equal(canSeeDocument(swp, staffDoc), false);
  assert.equal(canSeeDocument(staff, swpDoc), false);
  assert.equal(canSeeDocument(null, swpDoc), false);
  assert.equal(canSeeDocument(swp, { template_id: 'swp', status: 'unmatched' }), false);
});

test('a template grant stays visible outside the exceptions folder', () => {
  const swpDoc = { template_id: 'swp', status: 'matched' };
  const staffDoc = { template_id: 'staff-form', status: 'matched' };
  const both = { username: 'both', templates: ['swp', 'staff-form'] };
  const none = { username: 'none', templates: [] };

  assert.equal(canSeeDocument(swp, swpDoc, 'review'), true);
  assert.equal(canSeeDocument(swp, swpDoc, 'processed'), true);
  assert.equal(canSeeDocument(swp, swpDoc, 'intake'), true);
  assert.equal(canSeeDocument(both, swpDoc), true);
  assert.equal(canSeeDocument(both, staffDoc), true);
  assert.equal(canSeeDocument(both, { template_id: 'AccountsAP', status: 'matched' }), false);
  assert.equal(canSeeDocument(none, swpDoc), false);
  assert.equal(canSeeDocument(none, swpDoc, 'processed'), false);
  assert.equal(isAdminOnly({ template_id: '  ', status: 'matched' }), true);
  assert.equal(canSeeDocument(swp, { template_id: '  ', status: 'matched' }), false);
});

test('a folder grant covers every template file with that prefix', () => {
  const whs = { username: 'ryan', templates: ['WHS'] };
  const accounts = { username: 'marc', templates: ['Accounts'] };
  const swpFile = { template_id: 'swp', access_id: 'WHS_SWP', status: 'matched' };
  const accountsFile = { template_id: 'AccountsAP', access_id: 'Accounts_AccountsAP', status: 'matched' };

  assert.equal(canSeeDocument(whs, swpFile, 'review'), true);
  assert.equal(canSeeDocument(whs, swpFile, 'processed'), true);
  assert.equal(canSeeDocument(whs, accountsFile, 'review'), false);
  assert.equal(canSeeDocument(whs, swpFile, 'exceptions'), false);
  assert.equal(canSeeDocument(whs, swpFile, 'archive'), false);
  assert.equal(canSeeDocument(accounts, accountsFile), true);
  assert.equal(canSeeDocument(accounts, swpFile), false);
  assert.equal(canSeeDocument(admin, { template_id: null, status: 'no sidecar' }, 'archive'), true);

  const named = parseTemplate({ id: 'swp', name: 'Safe Work Procedure', fields: [] }, 'WHS_SWP.json');
  assert.equal(named.id, 'WHS_SWP');
  assert.equal(named.sourceId, 'swp');
  assert.equal(named.name, 'Safe Work Procedure');
  const plain = parseTemplate({ id: 'swp', name: 'Safe Work Procedure', fields: [] });
  assert.equal(plain.id, 'swp');
  assert.equal(plain.sourceId, 'swp');
});

test('users.json is an array of hashed users', () => {
  const users = parseUsers([
    { username: 'admin', password_hash: HASH, templates: ['*'] },
    { username: 'swp', password_hash: HASH, templates: [' swp ', 'swp'] }
  ]);
  assert.equal(users.swp.templates.length, 1);
  assert.equal(users.swp.templates[0], 'swp');
  assert.equal(users.admin.admin, true);
  assert.equal(users.swp.admin, false);
  assert.equal(accessLabel(users.admin), 'All documents, including unmatched');
  assert.equal(accessLabel(users.swp), 'swp');
  assert.deepEqual(normalizeTemplates(['AccountsAP', '*', 'swp']), ['*']);
  assert.throws(() => parseUsers({ admin: ['*'] }), /array/);
  assert.throws(() => parseUsers([{ username: 'swp', password_hash: 'secret', templates: ['swp'] }]), /hash/);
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

  const withApi = applyFieldEdits(
    {
      template_id: 'swp',
      fields: {
        staff_id: { value: '1426', confidence: 1 },
        DocName: { value: 'Old name', confidence: 1 }
      }
    },
    { DocName: ' New name ', EmployeeName: 'Ada', WorkArea: '  ' },
    '2026-12-13T00:00:00.000Z'
  );
  assert.equal(withApi.fields.DocName.value, 'New name');
  assert.equal(withApi.fields.EmployeeName.value, 'Ada');
  assert.equal(withApi.fields.WorkArea, undefined);
  assert.equal(withApi.fields.staff_id.value, '1426');
});

test('FileHold retry fields are shown on processed rows and cleared on approve', () => {
  const doc = summarizeDocument(
    'invoice.pdf',
    {
      template_id: 'AccountsAP',
      status: 'approved',
      fields: {},
      filehold_error: 'FileHold upload timed out',
      filehold_attempts: 2,
      filehold_next_retry_at: '2026-12-16T01:02:03.000Z',
      filehold_failed: false,
      filehold_sent: false
    },
    'ok'
  );
  assert.equal(doc.filehold_error, 'FileHold upload timed out');
  assert.equal(doc.filehold_attempts, 2);
  assert.equal(doc.filehold_next_retry_at, '2026-12-16T01:02:03.000Z');
  assert.equal(doc.filehold_failed, false);
  assert.equal(doc.filehold_sent, false);
  const row = tableRow(doc);
  assert.equal(row.filehold_attempts, 2);
  assert.equal(row.filehold_failed, false);
  assert.equal(fileholdRetryStatus(row).state, 'retrying');
  assert.equal(fileholdRetryStatus(row).label, 'Retrying (2/5)');
  const detail = documentDetail('processed', doc);
  assert.equal(detail.filehold_error, 'FileHold upload timed out');
  assert.equal(detail.filehold_next_retry_at, '2026-12-16T01:02:03.000Z');
  assert.equal(fileholdRetryStatus({ filehold_attempts: 5, filehold_failed: true, filehold_error: 'refused' }).label, 'Upload paused (5/5)');
  assert.equal(fileholdRetryStatus({ filehold_attempts: 5, filehold_failed: true, filehold_error: 'refused' }).state, 'paused');
  assert.equal(fileholdRetryStatus({ filehold_error: 'FileHold upload timed out' }).label, 'Retrying');
  assert.equal(fileholdRetryStatus({ status: 'approved' }).state, '');

  const messy = summarizeDocument(
    'invoice.pdf',
    {
      template_id: 'AccountsAP',
      status: 'approved',
      filehold_attempts: -3,
      filehold_failed: 'yes',
      filehold_next_retry_at: 'tomorrow'
    },
    'ok'
  );
  assert.equal(messy.filehold_attempts, 0);
  assert.equal(messy.filehold_failed, false);
  assert.equal(messy.filehold_next_retry_at, '');
  assert.equal(fileholdRetryStatus(messy).state, '');

  const approved = applyFieldEdits(
    {
      template_id: 'swp',
      status: 'matched',
      fields: { staff_id: { value: '1426', confidence: 1 } },
      filehold_error: 'stale',
      filehold_sent: true,
      filehold_attempts: 4,
      filehold_next_retry_at: '2099-01-01T00:00:00.000Z',
      filehold_failed: true
    },
    { staff_id: '1426' },
    '2026-12-16T00:00:00.000Z'
  );
  assert.equal(approved.status, 'approved');
  assert.equal(approved.filehold_error, undefined);
  assert.equal(approved.filehold_sent, undefined);
  assert.equal(approved.filehold_attempts, undefined);
  assert.equal(approved.filehold_next_retry_at, undefined);
  assert.equal(approved.filehold_failed, undefined);
  assert.equal(approved.fields.staff_id.value, '1426');
});

test('approve advances to the next queue row and clears the last one', () => {
  const documents = [{ filename: 'a.pdf' }, { filename: 'b.pdf' }, { filename: 'c.pdf' }];
  assert.equal(nextQueueFilename(documents, 'a.pdf'), 'b.pdf');
  assert.equal(nextQueueFilename(documents, 'c.pdf'), null);
  assert.equal(nextQueueFilename(documents, 'missing.pdf'), null);
  assert.equal(nextQueueFilename([], 'a.pdf'), null);
  const advanced = new URL(approveHref({ moved: 'a-renamed.pdf', queued: true, next: 'b.pdf', original: 'a.pdf' }), 'http://local');
  assert.equal(advanced.searchParams.get('folder'), 'review');
  assert.equal(advanced.searchParams.get('doc'), 'b.pdf');
  assert.equal(advanced.searchParams.get('moved'), 'a-renamed.pdf');
  assert.equal(advanced.searchParams.get('queued'), '1');
  const cleared = new URL(approveHref({ moved: 'c-renamed.pdf', queued: false, next: null, original: 'c.pdf' }), 'http://local');
  assert.equal(cleared.searchParams.get('doc'), null);
  assert.equal(cleared.searchParams.get('queued'), '0');
  assert.equal(new URL(approveHref({ moved: 'a.pdf', queued: false, next: 'a.pdf', original: 'a.pdf' }), 'http://local').searchParams.get('doc'), null);
});

test('exceptions delete keeps the open row or moves to the next remaining one', () => {
  const documents = [{ filename: 'a.pdf' }, { filename: 'b.pdf' }, { filename: 'c.pdf' }, { filename: 'd.pdf' }];
  assert.equal(nextViewAfterDelete(documents, ['b.pdf'], 'a.pdf'), 'a.pdf');
  assert.equal(nextViewAfterDelete(documents, ['b.pdf', 'c.pdf'], 'b.pdf'), 'd.pdf');
  assert.equal(nextViewAfterDelete(documents, ['b.pdf', 'c.pdf'], ''), 'd.pdf');
  assert.equal(nextViewAfterDelete(documents, ['d.pdf'], 'd.pdf'), 'c.pdf');
  assert.equal(nextViewAfterDelete(documents, ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'], 'a.pdf'), '');
  assert.equal(nextViewAfterDelete(null, ['a.pdf'], 'a.pdf'), '');
  assert.equal(nextViewAfterDelete(documents, [], 'b.pdf'), 'b.pdf');
});

test('assign stays in exceptions and opens the next row', () => {
  const advanced = new URL(assignHref({ assigned: 'a.pdf', templateId: 'WHS_SWP', next: 'b.pdf' }), 'http://local');
  assert.equal(advanced.searchParams.get('folder'), 'exceptions');
  assert.equal(advanced.searchParams.get('doc'), 'b.pdf');
  assert.equal(advanced.searchParams.get('assigned'), 'a.pdf');
  assert.equal(advanced.searchParams.get('assignedTemplate'), 'WHS_SWP');
  const cleared = new URL(assignHref({ assigned: 'c.pdf', templateId: 'Accounts_AccountsAP', next: '' }), 'http://local');
  assert.equal(cleared.searchParams.get('folder'), 'exceptions');
  assert.equal(cleared.searchParams.get('doc'), null);
  assert.equal(new URL(assignHref({ assigned: 'a.pdf', templateId: 'swp', next: 'a.pdf' }), 'http://local').searchParams.get('doc'), null);
});

test('workspace links keep the folder and document', () => {
  assert.equal(workspaceHref('review'), '/?folder=review');
  assert.equal(workspaceHref('processed', '0626_001 Signed.pdf'), '/?folder=processed&doc=0626_001+Signed.pdf');
  assert.equal(templateFlowHref('AccountsAP'), '/?folder=templates&flow=AccountsAP');
  const folders = [{ id: 'review' }, { id: 'templates' }, { id: 'archive' }, { id: 'processed' }];
  assert.deepEqual(visibleFolders(folders, true).map((folder) => folder.id), ['review', 'templates', 'archive', 'processed']);
  assert.deepEqual(visibleFolders(folders, false).map((folder) => folder.id), ['review', 'processed']);
});

test('a short exceptions preview is possibly blank and a missing sidecar is not', () => {
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: '' }), true);
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: '   \n' }), true);
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: 'x'.repeat(19) }), true);
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: 'x'.repeat(79) }), true);
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: `x${' '.repeat(30)}y` }), true);
  assert.equal(possiblyBlankDocument({ status: 'unmatched', ocr_preview: 'x'.repeat(80) }), false);
  assert.equal(possiblyBlankDocument({ status: 'no sidecar', ocr_preview: '' }), false);
  assert.equal(possiblyBlankDocument({ status: 'invalid sidecar', ocr_preview: '' }), false);
  assert.equal(possiblyBlankDocument({ status: 'unreadable sidecar', ocr_preview: '' }), false);
});
