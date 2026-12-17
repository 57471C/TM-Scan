import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectDocumentSeed } from './share.js';
import { deleteDocumentFixtures, loadDocumentRows, recordDocument, seedDocumentsOnce } from './documents.js';

const on = { env: { TM_SCAN_DOCUMENTS: 'on' } };

test('a move keeps the intake time and the seed flag does not run twice', async () => {
  const prefix = `zz-docs-${process.pid}-${Date.now()}`;
  const fromName = `${prefix}-a.pdf`;
  const toName = `${prefix}-b.pdf`;
  const metaKey = `${prefix}-seed`;
  const root = await mkdtemp(path.join(tmpdir(), 'tm-scan-docs-'));
  const review = path.join(root, 'review');
  const templates = path.join(root, 'templates');
  const output = path.join(root, 'out');
  await mkdir(review, { recursive: true });
  await mkdir(templates, { recursive: true });
  await mkdir(path.join(output, '-Archive'), { recursive: true });
  await writeFile(path.join(review, `${prefix}-seed.pdf`), '%PDF-1.4');
  await writeFile(
    path.join(review, `${prefix}-seed.json`),
    `${JSON.stringify({
      template_id: 'swp',
      status: 'matched',
      processed_at: '2026-12-17T01:00:00.000Z',
      fields: { staff_id: { value: '1426', confidence: 1 } }
    })}\n`
  );
  const share = {
    root,
    review,
    templates,
    outputRoot: output,
    archive: path.join(output, '-Archive')
  };
  try {
    const intakeAt = '2026-12-17T01:00:00.000Z';
    await recordDocument(
      {
        fromFolder: 'intake',
        fromFilename: fromName,
        folder: 'intake',
        filename: fromName,
        templateId: 'swp',
        status: 'intake',
        partCode: null,
        jobNumber: null,
        staffId: null,
        docId: null,
        swpd: null,
        processedAt: null,
        intake_time: intakeAt,
        review_time: null,
        processed_time: null,
        exception_time: null,
        possiblyBlank: false,
        lookupFailed: false,
        outbound: false,
        outboundIds: [],
        fileholdError: null,
        fileholdSent: false,
        fileholdAttempts: 0,
        fileholdNextRetryAt: null,
        fileholdFailed: false,
        at: intakeAt
      },
      on
    );
    await recordDocument(
      {
        fromFolder: 'intake',
        fromFilename: fromName,
        folder: 'review',
        filename: toName,
        templateId: 'swp',
        status: 'matched',
        partCode: null,
        jobNumber: '17975654',
        staffId: '1426',
        docId: null,
        swpd: null,
        processedAt: null,
        possiblyBlank: false,
        lookupFailed: false,
        outbound: false,
        outboundIds: [],
        fileholdError: null,
        fileholdSent: false,
        fileholdAttempts: 0,
        fileholdNextRetryAt: null,
        fileholdFailed: false,
        at: '2026-12-17T02:00:00.000Z'
      },
      on
    );
    const moved = (await loadDocumentRows(on)).find((row) => row.filename === toName);
    assert.ok(moved);
    assert.equal(moved.folder, 'review');
    assert.equal(moved.job_number, '17975654');
    assert.equal(moved.staff_id, '1426');
    assert.equal(new Date(moved.intake_time).toISOString(), intakeAt);
    assert.equal((await loadDocumentRows(on)).some((row) => row.filename === fromName), false);

    const seeded = await seedDocumentsOnce(() => collectDocumentSeed(share), { ...on, key: metaKey });
    assert.equal(seeded, true);
    const again = await seedDocumentsOnce(() => collectDocumentSeed(share), { ...on, key: metaKey });
    assert.equal(again, false);
    const seededRow = (await loadDocumentRows(on)).find((row) => row.filename === `${prefix}-seed.pdf`);
    assert.equal(seededRow.folder, 'review');
    assert.equal(seededRow.template_id, 'swp');
    assert.equal(seededRow.staff_id, '1426');
  } finally {
    await deleteDocumentFixtures([fromName, toName, `${prefix}-seed.pdf`], metaKey, on);
  }
});

test('a grant query returns that template and leaves exceptions out', async () => {
  const prefix = `zz-docs-${process.pid}-grant`;
  const whsName = `${prefix}-whs.pdf`;
  const otherName = `${prefix}-other.pdf`;
  const exceptionName = `${prefix}-ex.pdf`;
  const templates = new Map([
    ['swp', { id: 'WHS_SWP', sourceId: 'swp' }],
    ['WHS_SWP', { id: 'WHS_SWP', sourceId: 'swp' }]
  ]);
  const user = { username: 'zz-user-whs', templates: ['WHS'], is_admin: false };
  const blank = {
    partCode: null,
    jobNumber: null,
    staffId: null,
    docId: null,
    swpd: null,
    processedAt: null,
    possiblyBlank: false,
    lookupFailed: false,
    outbound: false,
    outboundIds: [],
    fileholdError: null,
    fileholdSent: false,
    fileholdAttempts: 0,
    fileholdNextRetryAt: null,
    fileholdFailed: false
  };
  try {
    await recordDocument({ ...blank, folder: 'review', filename: whsName, templateId: 'swp', status: 'matched' }, on);
    await recordDocument(
      { ...blank, folder: 'review', filename: otherName, templateId: 'AccountsAP', status: 'matched' },
      on
    );
    await recordDocument(
      { ...blank, folder: 'exceptions', filename: exceptionName, templateId: 'swp', status: 'unmatched' },
      on
    );
    const visible = await loadDocumentRows({ ...on, user, templates });
    const names = visible.filter((row) => row.filename.startsWith(prefix)).map((row) => row.filename);
    assert.deepEqual(names, [whsName]);
  } finally {
    await deleteDocumentFixtures([whsName, otherName, exceptionName], undefined, on);
  }
});
