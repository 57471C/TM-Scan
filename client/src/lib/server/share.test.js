import assert from 'node:assert/strict';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canSeeDocument } from '../access.js';
import {
  ShareError,
  approveDocument,
  assignTemplateDocument,
  deleteDocument,
  deleteDocuments,
  listAccessFolders,
  loadWorkspace,
  moveDocument,
  moveDocuments,
  openPdf,
  retryProcessedDocuments,
  clearFileHoldRetry,
  clearOrphanCompanions,
  intakeDirectoryForException,
  intakeDirectoryForTemplate,
  redetectDocument,
  retryDetectDocuments,
  sendDocumentsToIntake,
  visibleDocument
} from './share.js';

process.env.TM_SCAN_DOCUMENTS = 'off';

const swpTemplate = {
  id: 'swp',
  name: 'Safe Work Procedure',
  fields: [
    { name: 'swpd', required: true },
    { name: 'doc_id', required: true },
    { name: 'staff_id', required: true }
  ],
  output: { rename: '{StaffID}-{DocName}-{yyyymmdd}.pdf' },
  filehold: {
    folderPath: 'Human Resources/Scanned Personnel Records/{StaffID}',
    schemaName: 'HR-WHS',
    metadataFields: [
      { name: 'Employee Number', value: '{StaffID}' },
      { name: 'FileDate', value: '{dd/mm/yyyy}' }
    ]
  }
};

const admin = { username: 'admin', templates: ['*'], admin: true };
const swpUser = { username: 'swp', templates: ['swp'], admin: false };
const staffUser = { username: 'staff', templates: ['staff-form'], admin: false };

function sidecar(overrides = {}) {
  return {
    template_id: 'swp',
    status: 'matched_incomplete',
    ocr_preview: 'SWPD: 20261012',
    fields: {
      swpd: { value: '20261012', confidence: 1 },
      doc_id: { value: null, confidence: 0 },
      staff_id: { value: '1426', confidence: 1 },
      DocName: { value: 'Procedure', confidence: 1 }
    },
    overall_confidence: 0.66,
    source_file: 'scan.pdf',
    processed_at: '2026-12-08T00:00:00.000Z',
    extraction_method: 'text-layer',
    ...overrides
  };
}

async function makeShare() {
  const root = await mkdtemp(path.join(tmpdir(), 'tm-scan-review-'));
  for (const folder of ['intake', 'review', 'exceptions', 'processed', 'templates']) {
    await mkdir(path.join(root, folder));
  }
  await writeFile(path.join(root, 'templates', 'swp.json'), `${JSON.stringify(swpTemplate, null, 2)}\n`);
  return root;
}

async function putReview(root, filename, body, pdf = '%PDF-1.4\n') {
  await writeFile(path.join(root, 'review', filename), pdf);
  await writeFile(path.join(root, 'review', filename.replace(/\.pdf$/i, '.json')), `${JSON.stringify(body, null, 2)}\n`);
}

test('workspace lists visible pdfs and hides other templates', async () => {
  const root = await makeShare();
  try {
    await putReview(root, 'swp form.pdf', sidecar({ source_file: 'swp form.pdf' }));
    await putReview(root, 'bare.pdf', sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'bare.pdf' }));
    await writeFile(path.join(root, 'intake', 'waiting.pdf'), '%PDF-1.4\n');

    const asSwp = await loadWorkspace(root, 'review', swpUser);
    assert.deepEqual(asSwp.documents.map((doc) => doc.filename), ['swp form.pdf']);
    assert.equal(asSwp.documents[0].staff_id, '1426');
    assert.equal(asSwp.documents[0].swpd, '20261012');
    assert.equal(asSwp.folders.find((folder) => folder.id === 'review').count, 1);
    assert.equal(asSwp.folders.find((folder) => folder.id === 'intake').count, 0);

    const asAdmin = await loadWorkspace(root, 'review', admin);
    assert.deepEqual(
      asAdmin.documents.map((doc) => doc.filename),
      ['bare.pdf', 'swp form.pdf']
    );
    assert.equal(asAdmin.folders.find((folder) => folder.id === 'intake').count, 1);
    assert.equal(canSeeDocument(staffUser, asSwp.documents[0]), false);

    const hidden = await openPdf(root, 'review', 'swp form.pdf', staffUser);
    assert.equal(hidden, null);
    const opened = await openPdf(root, 'review', '../processed/swp.csv', admin);
    assert.equal(opened, null);

    await writeFile(path.join(root, 'exceptions', 'lost.pdf'), '%PDF-1.4\n');
    await writeFile(
      path.join(root, 'exceptions', 'lost.json'),
      `${JSON.stringify(sidecar({ template_id: 'swp', status: 'matched', source_file: 'lost.pdf' }), null, 2)}\n`
    );
    const exceptionsAsSwp = await loadWorkspace(root, 'exceptions', swpUser);
    assert.deepEqual(exceptionsAsSwp.documents, []);
    assert.equal(exceptionsAsSwp.folders.find((folder) => folder.id === 'exceptions').count, 0);
    assert.equal(await openPdf(root, 'exceptions', 'lost.pdf', swpUser), null);
    const exceptionsAsAdmin = await loadWorkspace(root, 'exceptions', admin);
    assert.deepEqual(exceptionsAsAdmin.documents.map((doc) => doc.filename), ['lost.pdf']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve moves the pdf and sidecar to processed without calling FileHold', async () => {
  const root = await makeShare();
  try {
    await putReview(
      root,
      'scan.pdf',
      sidecar({
        filehold_error: 'stale',
        filehold_sent: true,
        filehold_attempts: 4,
        filehold_next_retry_at: '2099-01-01T00:00:00.000Z',
        filehold_failed: true
      })
    );
    const now = new Date('2026-12-08T12:30:00.000Z');
    const result = await approveDocument({
      root,
      filename: 'scan.pdf',
      user: swpUser,
      edits: { doc_id: '32', swpd: '20261012', staff_id: '1426' },
      now
    });
    assert.equal(result.queued, true);
    assert.equal(result.filename, '1426-Procedure-20261012.pdf');
    await assert.rejects(readFile(path.join(root, 'review', 'scan.pdf')));
    const saved = JSON.parse(await readFile(path.join(root, 'processed', '1426-Procedure-20261012.json'), 'utf8'));
    assert.equal(saved.status, 'approved');
    assert.equal(saved.fields.doc_id.value, '32');
    assert.equal(saved.processed_at, '2026-12-08T12:30:00.000Z');
    assert.equal(saved.filehold_error, undefined);
    assert.equal(saved.filehold_sent, undefined);
    assert.equal(saved.filehold_attempts, undefined);
    assert.equal(saved.filehold_next_retry_at, undefined);
    assert.equal(saved.filehold_failed, undefined);
    assert.equal(await readFile(path.join(root, 'processed', '1426-Procedure-20261012.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(root, 'processed', 'swp.csv')));

    await putReview(root, 'second.pdf', sidecar({ source_file: 'second.pdf' }));
    const second = await approveDocument({
      root,
      filename: 'second.pdf',
      user: admin,
      edits: { doc_id: '7', swpd: '20261013', staff_id: '99' },
      now
    });
    assert.equal(second.filename, '99-Procedure-20261013.pdf');
    await assert.rejects(readFile(path.join(root, 'processed', 'swp.csv')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve rejects an empty required field and a user who cannot see the document', async () => {
  const root = await makeShare();
  try {
    await putReview(root, 'scan.pdf', sidecar());
    await assert.rejects(
      approveDocument({
        root,
        filename: 'scan.pdf',
        user: swpUser,
        edits: { doc_id: '   ' },
        now: new Date('2026-12-08T12:30:00.000Z')
      }),
      (error) => error instanceof ShareError && /doc_id/.test(error.message)
    );
    await assert.rejects(
      approveDocument({
        root,
        filename: 'scan.pdf',
        user: staffUser,
        edits: { doc_id: '32' },
        now: new Date('2026-12-08T12:30:00.000Z')
      }),
      (error) => error instanceof ShareError && error.status === 404
    );
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(root, 'processed', 'swp.csv')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve stays in review when the FileHold document name is not ready', async () => {
  const root = await makeShare();
  try {
    const body = sidecar();
    delete body.fields.DocName;
    await putReview(root, 'scan.pdf', body);
    await assert.rejects(
      approveDocument({
        root,
        filename: 'scan.pdf',
        user: admin,
        edits: { doc_id: '32', swpd: '20261012', staff_id: '1426' },
        now: new Date('2026-12-08T12:30:00.000Z')
      }),
      /FileHold document name is not ready/
    );
    const restored = JSON.parse(await readFile(path.join(root, 'review', 'scan.json'), 'utf8'));
    assert.equal(restored.status, 'matched_incomplete');
    assert.equal(restored.fields.doc_id.value, null);
    assert.equal(restored.filehold_error, 'FileHold document name is not ready');
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(root, 'processed', 'scan.pdf')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve keeps a typed job-card part code that was not on the sidecar', async () => {
  const root = await makeShare();
  const outbound = path.join(root, 'processed');
  try {
    await writeFile(
      path.join(root, 'templates', 'Production_jobcard.json'),
      `${JSON.stringify({
        id: 'Production_jobcard',
        name: 'Production Job Card',
        fields: [{ name: 'job_number', required: true }],
        output: { rename: '{job_number}.pdf' },
        paths: { outbound },
        filehold: {
          folderPath: 'a Triple M/Scanned Files/Production',
          schemaName: 'ScanProduction',
          metadataFields: [
            { name: 'Jobcard Number', value: '{job_number}' },
            { name: 'Part Code', value: '{part_code}' }
          ]
        }
      })}\n`
    );
    await putReview(
      root,
      '1_008.pdf',
      sidecar({
        template_id: 'Production_jobcard',
        source_file: '1_008.pdf',
        fields: { job_number: { value: null, confidence: 0 } },
        filehold_error: 'Part code is not ready'
      })
    );
    const now = new Date('2026-12-17T05:00:00.000Z');
    await assert.rejects(
      approveDocument({
        root,
        filename: '1_008.pdf',
        user: admin,
        edits: { job_number: '17975654', part_code: '   ', notes: 'ignore' },
        now
      }),
      (error) => error instanceof ShareError && error.message === 'Part code is not ready'
    );
    const refused = JSON.parse(await readFile(path.join(root, 'review', '1_008.json'), 'utf8'));
    assert.equal(refused.fields.part_code, undefined);
    assert.equal(refused.fields.job_number.value, null);
    assert.equal(refused.filehold_error, 'Part code is not ready');

    const result = await approveDocument({
      root,
      filename: '1_008.pdf',
      user: admin,
      edits: {
        job_number: '17975654',
        part_code: '4AHTRA0980R',
        part_description: 'HB TR ang 980 R',
        notes: 'ignore'
      },
      now
    });
    assert.equal(result.filename, '17975654.pdf');
    assert.equal(result.queued, true);
    const saved = JSON.parse(await readFile(path.join(outbound, '17975654.json'), 'utf8'));
    assert.equal(saved.fields.job_number.value, '17975654');
    assert.equal(saved.fields.part_code.value, '4AHTRA0980R');
    assert.equal(saved.fields.part_description.value, 'HB TR ang 980 R');
    assert.equal(saved.fields.notes, undefined);
    assert.equal(saved.filehold_error, undefined);
    assert.equal(await readFile(path.join(outbound, '17975654.pdf'), 'utf8'), '%PDF-1.4\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('admin can approve a document that has no template without writing a csv', async () => {
  const root = await makeShare();
  try {
    await putReview(
      root,
      'loose.pdf',
      sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'loose.pdf' })
    );
    const result = await approveDocument({
      root,
      filename: 'loose.pdf',
      user: admin,
      edits: {},
      now: new Date('2026-12-08T12:30:00.000Z')
    });
    assert.equal(result.queued, false);
    const saved = JSON.parse(await readFile(path.join(root, 'processed', 'loose.json'), 'utf8'));
    assert.equal(saved.status, 'approved');
    assert.equal(saved.template_id, null);
    await assert.rejects(readFile(path.join(root, 'processed', 'swp.csv')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('delete removes the pdf, json, and csv with the same stem from the current folder', async () => {
  const root = await makeShare();
  const outside = await mkdtemp(path.join(tmpdir(), 'tm-scan-outside-'));
  try {
    await putReview(root, 'scan.pdf', sidecar());
    await writeFile(path.join(root, 'review', 'scan.csv'), 'swpd,doc_id,staff_id\n20261012,,1426\n');
    await putReview(root, 'keep.pdf', sidecar({ source_file: 'keep.pdf' }));
    await writeFile(path.join(root, 'review', 'keep.csv'), 'keep\n');
    await writeFile(path.join(root, 'review', 'notes.csv'), 'not a document\n');
    await writeFile(path.join(root, 'processed', 'scan.pdf'), '%PDF-1.4\n');
    await writeFile(path.join(root, 'processed', 'scan.json'), '{}\n');
    await writeFile(path.join(root, 'processed', 'scan.csv'), 'processed\n');
    await writeFile(path.join(root, 'processed', 'swp.csv'), 'template\n');
    await writeFile(path.join(outside, 'linked.csv'), 'outside\n');
    await putReview(root, 'link.pdf', sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'link.pdf' }));
    await symlink(path.join(outside, 'linked.csv'), path.join(root, 'review', 'link.csv'));
    await putReview(root, 'dir.pdf', sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'dir.pdf' }));
    await mkdir(path.join(root, 'review', 'dir.csv'));

    const result = await deleteDocument({ root, folder: 'review', filename: 'scan.pdf', user: admin });
    assert.deepEqual(result.removed.sort(), ['scan.csv', 'scan.json', 'scan.pdf']);
    for (const name of ['scan.pdf', 'scan.json', 'scan.csv']) {
      await assert.rejects(readFile(path.join(root, 'review', name)));
    }
    assert.equal(await readFile(path.join(root, 'review', 'keep.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'review', 'keep.csv'), 'utf8'), 'keep\n');
    assert.equal(await readFile(path.join(root, 'review', 'notes.csv'), 'utf8'), 'not a document\n');
    assert.equal(await readFile(path.join(root, 'processed', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'processed', 'scan.csv'), 'utf8'), 'processed\n');
    assert.equal(await readFile(path.join(root, 'processed', 'swp.csv'), 'utf8'), 'template\n');
    assert.equal(await readFile(path.join(outside, 'linked.csv'), 'utf8'), 'outside\n');

    const unlinked = await deleteDocument({ root, folder: 'review', filename: 'link.pdf', user: admin });
    assert.deepEqual(unlinked.removed.sort(), ['link.csv', 'link.json', 'link.pdf']);
    await assert.rejects(lstat(path.join(root, 'review', 'link.csv')));
    assert.equal(await readFile(path.join(outside, 'linked.csv'), 'utf8'), 'outside\n');

    const directoryLeft = await deleteDocument({ root, folder: 'review', filename: 'dir.pdf', user: admin });
    assert.deepEqual(directoryLeft.removed.sort(), ['dir.json', 'dir.pdf']);
    assert.equal((await lstat(path.join(root, 'review', 'dir.csv'))).isDirectory(), true);

    await assert.rejects(
      deleteDocument({ root, folder: 'review', filename: '../processed/scan.pdf', user: admin }),
      (error) => error instanceof ShareError && error.status === 404
    );
    assert.equal(await readFile(path.join(root, 'processed', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');

    await assert.rejects(
      deleteDocument({ root, folder: 'review', filename: 'keep.pdf', user: staffUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    assert.equal(await readFile(path.join(root, 'review', 'keep.pdf'), 'utf8'), '%PDF-1.4\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('delete selected removes each chosen pdf, json, and csv', async () => {
  const root = await makeShare();
  try {
    for (const name of ['alpha', 'beta', 'gamma']) {
      await putReview(root, `${name}.pdf`, sidecar({ source_file: `${name}.pdf` }));
      await writeFile(path.join(root, 'review', `${name}.csv`), `${name}\n`);
    }
    await writeFile(path.join(root, 'review', 'notes.csv'), 'leave\n');
    await writeFile(path.join(root, 'processed', 'alpha.pdf'), '%PDF-1.4\n');
    await writeFile(path.join(root, 'processed', 'alpha.csv'), 'processed\n');

    const result = await deleteDocuments({
      root,
      folder: 'review',
      filenames: ['alpha.pdf', 'beta.pdf', 'alpha.pdf', '../processed/alpha.pdf'],
      user: admin
    });
    assert.deepEqual(result.removed, ['alpha.pdf', 'beta.pdf']);
    assert.deepEqual(result.failed, []);
    for (const name of ['alpha.pdf', 'alpha.json', 'alpha.csv', 'beta.pdf', 'beta.json', 'beta.csv']) {
      await assert.rejects(readFile(path.join(root, 'review', name)));
    }
    assert.equal(await readFile(path.join(root, 'review', 'gamma.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'review', 'gamma.csv'), 'utf8'), 'gamma\n');
    assert.equal(await readFile(path.join(root, 'review', 'notes.csv'), 'utf8'), 'leave\n');
    assert.equal(await readFile(path.join(root, 'processed', 'alpha.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'processed', 'alpha.csv'), 'utf8'), 'processed\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('move to processed relocates the pdf, json, and csv without rewriting them', async () => {
  const root = await makeShare();
  const outside = await mkdtemp(path.join(tmpdir(), 'tm-scan-outside-'));
  try {
    const body = sidecar();
    await putReview(root, 'scan.pdf', body);
    await writeFile(path.join(root, 'review', 'scan.csv'), 'per-file\n');
    await writeFile(path.join(root, 'processed', 'swp.csv'), 'template\n');
    await writeFile(path.join(root, 'review', 'notes.csv'), 'leave\n');
    await writeFile(path.join(root, 'intake', 'scan.pdf'), '%PDF-1.4 intake\n');
    const jsonBefore = await readFile(path.join(root, 'review', 'scan.json'), 'utf8');

    const result = await moveDocument({ root, filename: 'scan.pdf', user: admin });
    assert.deepEqual(result.moved.sort(), ['scan.csv', 'scan.json', 'scan.pdf']);
    assert.equal(await readFile(path.join(root, 'processed', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'processed', 'scan.json'), 'utf8'), jsonBefore);
    assert.equal(JSON.parse(jsonBefore).status, 'matched_incomplete');
    assert.equal(await readFile(path.join(root, 'processed', 'scan.csv'), 'utf8'), 'per-file\n');
    for (const name of ['scan.pdf', 'scan.json', 'scan.csv']) {
      await assert.rejects(readFile(path.join(root, 'review', name)));
    }
    assert.equal(await readFile(path.join(root, 'processed', 'swp.csv'), 'utf8'), 'template\n');
    assert.equal(await readFile(path.join(root, 'review', 'notes.csv'), 'utf8'), 'leave\n');
    assert.equal(await readFile(path.join(root, 'intake', 'scan.pdf'), 'utf8'), '%PDF-1.4 intake\n');

    await putReview(root, 'bare.pdf', sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'bare.pdf' }));
    await rm(path.join(root, 'review', 'bare.json'));
    const bare = await moveDocument({ root, filename: 'bare.pdf', user: admin });
    assert.deepEqual(bare.moved, ['bare.pdf']);
    assert.equal(await readFile(path.join(root, 'processed', 'bare.pdf'), 'utf8'), '%PDF-1.4\n');

    await writeFile(path.join(outside, 'linked.csv'), 'outside\n');
    await putReview(root, 'link.pdf', sidecar({ source_file: 'link.pdf' }));
    await symlink(path.join(outside, 'linked.csv'), path.join(root, 'review', 'link.csv'));
    await moveDocument({ root, filename: 'link.pdf', user: admin });
    assert.equal((await lstat(path.join(root, 'processed', 'link.csv'))).isSymbolicLink(), true);
    assert.equal(await readFile(path.join(outside, 'linked.csv'), 'utf8'), 'outside\n');
    await assert.rejects(lstat(path.join(root, 'review', 'link.csv')));

    await putReview(root, 'dir.pdf', sidecar({ source_file: 'dir.pdf' }));
    await mkdir(path.join(root, 'review', 'dir.csv'));
    const directoryLeft = await moveDocument({ root, filename: 'dir.pdf', user: admin });
    assert.deepEqual(directoryLeft.moved.sort(), ['dir.json', 'dir.pdf']);
    assert.equal((await lstat(path.join(root, 'review', 'dir.csv'))).isDirectory(), true);

    await putReview(root, 'taken.pdf', sidecar({ source_file: 'taken.pdf' }));
    await writeFile(path.join(root, 'review', 'taken.csv'), 'review\n');
    await writeFile(path.join(root, 'processed', 'taken.pdf'), 'already\n');
    await assert.rejects(
      moveDocument({ root, filename: 'taken.pdf', user: admin }),
      (error) => error instanceof ShareError && error.message.includes('already in processed')
    );
    assert.equal(await readFile(path.join(root, 'review', 'taken.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'review', 'taken.csv'), 'utf8'), 'review\n');
    assert.equal(await readFile(path.join(root, 'processed', 'taken.pdf'), 'utf8'), 'already\n');

    await assert.rejects(
      moveDocuments({ root, from: 'intake', to: 'processed', filenames: ['scan.pdf'], user: admin }),
      (error) => error instanceof ShareError
    );
    assert.equal(await readFile(path.join(root, 'intake', 'scan.pdf'), 'utf8'), '%PDF-1.4 intake\n');

    await putReview(root, 'keep.pdf', sidecar({ source_file: 'keep.pdf' }));
    await assert.rejects(
      moveDocument({ root, filename: 'keep.pdf', user: staffUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    assert.equal(await readFile(path.join(root, 'review', 'keep.pdf'), 'utf8'), '%PDF-1.4\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('move selected relocates each chosen trio and leaves the rest', async () => {
  const root = await makeShare();
  try {
    for (const name of ['alpha', 'beta', 'gamma']) {
      await putReview(root, `${name}.pdf`, sidecar({ source_file: `${name}.pdf` }));
      await writeFile(path.join(root, 'review', `${name}.csv`), `${name}\n`);
    }
    await writeFile(path.join(root, 'processed', 'alpha.pdf'), 'already\n');
    await writeFile(path.join(root, 'processed', 'swp.csv'), 'template\n');

    const result = await moveDocuments({
      root,
      from: 'review',
      to: 'processed',
      filenames: ['beta.pdf', 'alpha.pdf', 'beta.pdf', '../processed/beta.pdf'],
      user: admin
    });
    assert.deepEqual(result.moved, ['beta.pdf']);
    assert.deepEqual(result.failed, ['alpha.pdf']);
    assert.equal(await readFile(path.join(root, 'processed', 'beta.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'processed', 'beta.csv'), 'utf8'), 'beta\n');
    assert.equal(JSON.parse(await readFile(path.join(root, 'processed', 'beta.json'), 'utf8')).status, 'matched_incomplete');
    await assert.rejects(readFile(path.join(root, 'review', 'beta.pdf')));
    assert.equal(await readFile(path.join(root, 'review', 'alpha.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'review', 'alpha.csv'), 'utf8'), 'alpha\n');
    assert.equal(await readFile(path.join(root, 'review', 'gamma.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(await readFile(path.join(root, 'processed', 'alpha.pdf'), 'utf8'), 'already\n');
    assert.equal(await readFile(path.join(root, 'processed', 'swp.csv'), 'utf8'), 'template\n');

    const listed = await loadWorkspace(root, 'review', admin);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['alpha.pdf', 'gamma.pdf']);
    const processed = await loadWorkspace(root, 'processed', admin);
    assert.equal(processed.documents.some((doc) => doc.filename === 'beta.pdf'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve stores edited SWP API fields and skips a blank new one', async () => {
  const root = await makeShare();
  try {
    const base = sidecar();
    await putReview(
      root,
      'scan.pdf',
      sidecar({
        fields: {
          ...base.fields,
          DocName: { value: 'Old name', confidence: 1 }
        }
      })
    );
    await approveDocument({
      root,
      filename: 'scan.pdf',
      user: admin,
      edits: {
        doc_id: '32',
        swpd: '20261012',
        staff_id: '1426',
        DocName: 'New name',
        EmployeeName: 'Ada',
        WorkArea: ''
      },
    });
    const saved = JSON.parse(
      await readFile(path.join(root, 'processed', '1426-New name-20261012.json'), 'utf8')
    );
    assert.equal(saved.fields.DocName.value, 'New name');
    assert.equal(saved.fields.EmployeeName.value, 'Ada');
    assert.equal(saved.fields.WorkArea, undefined);
    assert.equal(saved.fields.staff_id.value, '1426');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('visible documents keep swp ids and hide other templates', async () => {
  const root = await makeShare();
  try {
    await putReview(root, 'scan.pdf', sidecar());
    await putReview(
      root,
      'invoice.pdf',
      sidecar({
        template_id: 'AccountsAP',
        source_file: 'invoice.pdf',
        fields: { vendor: { value: 'Coles', confidence: 1 } }
      })
    );
    const swp = await visibleDocument(root, 'review', 'scan.pdf', swpUser);
    assert.equal(swp.template_id, 'swp');
    assert.equal(swp.doc_id, '');
    assert.equal(swp.staff_id, '1426');
    assert.equal(await visibleDocument(root, 'review', 'invoice.pdf', swpUser), null);
    assert.equal((await visibleDocument(root, 'review', 'invoice.pdf', admin)).template_id, 'AccountsAP');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a FileHold share map reads input as intake and output as processed', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'tm-scan-filehold-'));
  const localTemplates = path.join(base, 'local-templates');
  const share = {
    root: base,
    intake: path.join(base, 'input'),
    review: path.join(base, 'review'),
    exceptions: path.join(base, 'exceptions'),
    processed: path.join(base, 'output'),
    templates: localTemplates
  };
  try {
    for (const dir of [share.intake, share.review, share.exceptions, share.processed, localTemplates]) {
      await mkdir(dir);
    }
    await writeFile(path.join(localTemplates, 'swp.json'), `${JSON.stringify(swpTemplate, null, 2)}\n`);
    await writeFile(path.join(share.intake, 'waiting.pdf'), '%PDF-1.4 intake\n');
    await writeFile(path.join(share.review, 'scan.pdf'), '%PDF-1.4\n');
    await writeFile(
      path.join(share.review, 'scan.json'),
      `${JSON.stringify(sidecar({ source_file: 'scan.pdf' }), null, 2)}\n`
    );

    const listed = await loadWorkspace(share, 'intake', admin);
    assert.equal(listed.root, base);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['waiting.pdf']);
    assert.equal(listed.folders.find((folder) => folder.id === 'review').count, 1);

    const opened = await openPdf(share, 'intake', 'waiting.pdf', admin);
    assert.equal(opened.filename, 'waiting.pdf');

    const approved = await approveDocument({
      root: share,
      filename: 'scan.pdf',
      edits: { swpd: '20261012', doc_id: '469', staff_id: '1426' },
      user: admin
    });
    assert.equal(approved.queued, true);
    assert.equal(approved.filename, '1426-Procedure-20261012.pdf');
    assert.equal(await readFile(path.join(share.processed, '1426-Procedure-20261012.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(share.review, 'scan.pdf')));
    await assert.rejects(readFile(path.join(base, 'processed', 'swp.csv')));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('intake lists every template intake folder, including Production', async () => {
  const root = await makeShare();
  const production = await mkdtemp(path.join(tmpdir(), 'tm-scan-production-intake-'));
  const accounts = await mkdtemp(path.join(tmpdir(), 'tm-scan-accounts-intake-'));
  try {
    await writeFile(
      path.join(root, 'templates', 'Production_jobcard.json'),
      `${JSON.stringify({
        id: 'Production_jobcard',
        name: 'Production Job Card',
        fields: [{ name: 'job_number', required: true }],
        paths: { intake: production }
      })}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'Accounts_AccountsAP.json'),
      `${JSON.stringify({
        id: 'AccountsAP',
        name: 'Accounts AP Invoice',
        fields: [],
        paths: { intake: accounts }
      })}\n`
    );
    await writeFile(path.join(root, 'intake', 'waiting.pdf'), '%PDF-share\n');
    await writeFile(path.join(production, '1_050.pdf'), '%PDF-production\n');
    await writeFile(path.join(accounts, 'invoice.pdf'), '%PDF-accounts\n');

    const listed = await loadWorkspace(root, 'intake', admin);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['1_050.pdf', 'invoice.pdf', 'waiting.pdf']);
    assert.equal(listed.documents.find((doc) => doc.filename === '1_050.pdf').status, 'no sidecar');
    assert.equal(listed.folders.find((folder) => folder.id === 'intake').count, 3);

    const opened = await openPdf(root, 'intake', '1_050.pdf', admin);
    assert.equal(opened.filename, '1_050.pdf');
    assert.equal(await readFile(opened.path, 'utf8'), '%PDF-production\n');

    const fromReview = await loadWorkspace(root, 'review', admin);
    assert.equal(fromReview.folders.find((folder) => folder.id === 'intake').count, 3);
    assert.deepEqual(fromReview.documents, []);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(production, { recursive: true, force: true });
    await rm(accounts, { recursive: true, force: true });
  }
});

test('another folder counts intake names once while intake is not open', async () => {
  const root = await makeShare();
  const production = await mkdtemp(path.join(tmpdir(), 'tm-scan-production-count-'));
  try {
    await writeFile(
      path.join(root, 'templates', 'Production_jobcard.json'),
      `${JSON.stringify({
        id: 'Production_jobcard',
        name: 'Production Job Card',
        fields: [],
        paths: { intake: production }
      })}\n`
    );
    await writeFile(path.join(root, 'intake', 'waiting.pdf'), '%PDF-share\n');
    await writeFile(path.join(production, 'waiting.pdf'), '%PDF-production\n');
    await writeFile(path.join(production, '1_200.pdf'), '%PDF-drop\n');

    const listed = await loadWorkspace(root, 'review', admin);
    assert.equal(listed.folders.find((folder) => folder.id === 'intake').count, 2);
    assert.deepEqual(listed.documents, []);

    const intake = await loadWorkspace(root, 'intake', admin);
    assert.deepEqual(intake.documents.map((doc) => doc.filename), ['1_200.pdf', 'waiting.pdf']);
    const opened = await openPdf(root, 'intake', 'waiting.pdf', admin);
    assert.equal(await readFile(opened.path, 'utf8'), '%PDF-share\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(production, { recursive: true, force: true });
  }
});

test('assignTemplateDocument sets template and moves an exceptions pdf to review', async () => {
  const root = await makeShare();
  try {
    await writeFile(path.join(root, 'exceptions', 'crooked.pdf'), '%PDF-1.4 crooked\n');
    await writeFile(
      path.join(root, 'exceptions', 'crooked.json'),
      `${JSON.stringify(
        {
          template_id: null,
          status: 'unmatched',
          ocr_preview: 'crooked SWP text',
          fields: {},
          overall_confidence: 0,
          source_file: 'crooked.pdf',
          processed_at: '2026-12-15T00:00:00.000Z',
          extraction_method: 'ocr'
        },
        null,
        2
      )}\n`
    );

    await assert.rejects(
      assignTemplateDocument({ root, filename: 'crooked.pdf', templateId: 'swp', user: swpUser }),
      (error) => error instanceof ShareError && error.status === 404
    );

    const moved = await assignTemplateDocument({
      root,
      filename: 'crooked.pdf',
      templateId: 'swp',
      user: admin,
      now: new Date('2026-12-15T01:00:00.000Z')
    });
    assert.equal(moved.filename, 'crooked.pdf');
    assert.equal(moved.templateId, 'swp');

    await assert.rejects(readFile(path.join(root, 'exceptions', 'crooked.pdf')));
    await assert.rejects(readFile(path.join(root, 'exceptions', 'crooked.json')));

    const saved = JSON.parse(await readFile(path.join(root, 'review', 'crooked.json'), 'utf8'));
    assert.equal(saved.template_id, 'swp');
    assert.equal(saved.status, 'matched_incomplete');
    assert.equal(saved.ocr_preview, 'crooked SWP text');
    assert.deepEqual(Object.keys(saved.fields), ['swpd', 'doc_id', 'staff_id']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('assignTemplateDocument replaces a missing, empty, or unreadable sidecar', async () => {
  const root = await makeShare();
  const review = await mkdtemp(path.join(tmpdir(), 'tm-scan-assign-review-'));
  const locked = path.join(root, 'exceptions', 'locked.json');
  try {
    await writeFile(
      path.join(root, 'templates', 'swp.json'),
      `${JSON.stringify({ ...swpTemplate, paths: { review } }, null, 2)}\n`
    );
    const cases = [
      ['missing.pdf', null],
      ['blank.pdf', ''],
      ['spaces.pdf', '  \n'],
      ['empty.pdf', '{}\n'],
      ['bad.pdf', '{'],
      ['locked.pdf', 'not-json']
    ];
    for (const [filename, body] of cases) {
      await writeFile(path.join(root, 'exceptions', filename), `%PDF-${filename.slice(0, -4)}\n`);
      if (body != null) {
        await writeFile(path.join(root, 'exceptions', filename.replace(/\.pdf$/i, '.json')), body);
      }
    }
    await chmod(locked, 0);

    const listed = await loadWorkspace(root, 'exceptions', admin);
    const status = Object.fromEntries(listed.documents.map((doc) => [doc.filename, doc.status]));
    assert.equal(status['missing.pdf'], 'no sidecar');
    assert.equal(status['blank.pdf'], 'invalid sidecar');
    assert.equal(status['spaces.pdf'], 'invalid sidecar');
    assert.equal(status['empty.pdf'], 'unknown');
    assert.equal(status['bad.pdf'], 'invalid sidecar');
    assert.equal(status['locked.pdf'], 'unreadable sidecar');

    await assert.rejects(
      assignTemplateDocument({ root, filename: 'missing.pdf', templateId: 'swp', user: swpUser }),
      (error) => error instanceof ShareError && error.status === 404
    );

    const now = new Date('2026-12-16T03:00:00.000Z');
    for (const [filename] of cases) {
      const moved = await assignTemplateDocument({
        root,
        filename,
        templateId: 'swp',
        user: admin,
        now
      });
      assert.equal(moved.filename, filename);
      assert.equal(moved.templateId, 'swp');
      const saved = JSON.parse(await readFile(path.join(review, filename.replace(/\.pdf$/i, '.json')), 'utf8'));
      assert.equal(saved.template_id, 'swp');
      assert.equal(saved.status, 'matched');
      assert.equal(saved.source_file, filename);
      assert.equal(saved.processed_at, now.toISOString());
      assert.equal(saved.ocr_preview, '');
      assert.deepEqual(saved.ocr_boxes, []);
      assert.equal(saved.overall_confidence, 0);
      assert.deepEqual(saved.fields.swpd, { value: null, confidence: 0 });
      assert.deepEqual(saved.fields.doc_id, { value: null, confidence: 0 });
      assert.deepEqual(saved.fields.staff_id, { value: null, confidence: 0 });
      assert.equal(await readFile(path.join(review, filename), 'utf8'), `%PDF-${filename.slice(0, -4)}\n`);
      await assert.rejects(readFile(path.join(root, 'exceptions', filename)));
      await assert.rejects(readFile(path.join(root, 'exceptions', filename.replace(/\.pdf$/i, '.json'))));
      await assert.rejects(readFile(path.join(root, 'review', filename)));
    }
  } finally {
    try {
      await chmod(locked, 0o644);
    } catch {
      // The locked sidecar was already removed.
    }
    await rm(root, { recursive: true, force: true });
    await rm(review, { recursive: true, force: true });
  }
});

test('a training plan in its own review folder is listed and approved into processed', async () => {
  const root = await makeShare();
  const extra = await mkdtemp(path.join(tmpdir(), 'tm-scan-hr-review-'));
  const now = new Date('2026-12-15T00:00:00.000Z');
  try {
    const hrTemplate = {
      id: 'hr-trainingplan',
      name: 'HR Training Plan',
      fields: [{ name: 'staff_id', required: true }],
      output: { rename: '{StaffID} - TP - {ddmmyy}.pdf' },
      paths: { review: extra },
      filehold: {
        folderPath: 'Human Resources/Scanned Personnel Records/{StaffID}',
        schemaName: 'HR',
        metadataFields: [
          { name: 'Document Description', value: 'Training Plan' },
          { name: 'Employee Number', value: '{StaffID}' },
          { name: 'Employee Name', value: '{EmployeeName}' },
          { name: 'Work Area', value: '{WorkArea}' },
          { name: 'Key Word Search', value: '{filename}' }
        ]
      }
    };
    await writeFile(path.join(root, 'templates', 'hr-trainingplan.json'), `${JSON.stringify(hrTemplate)}\n`);
    await putReview(root, 'scan.pdf', sidecar({ source_file: 'scan.pdf' }));
    await writeFile(path.join(extra, 'scan.pdf'), '%PDF-1.4 extra\n');
    await writeFile(
      path.join(extra, 'scan.json'),
      `${JSON.stringify(
        sidecar({
          template_id: 'hr-trainingplan',
          source_file: 'scan.pdf',
          fields: { staff_id: { value: '9999', confidence: 1 } }
        })
      )}\n`
    );
    await writeFile(path.join(extra, 'plan.pdf'), '%PDF-1.4 plan\n');
    await writeFile(
      path.join(extra, 'plan.json'),
      `${JSON.stringify(
        sidecar({
          template_id: 'hr-trainingplan',
          status: 'matched',
          source_file: 'plan.pdf',
          fields: {
            staff_id: { value: '3710', confidence: 1 },
            EmployeeName: { value: 'Ada', confidence: 1 },
            WorkArea: { value: 'Yard', confidence: 1 }
          }
        })
      )}\n`
    );

    const listed = await loadWorkspace(root, 'review', admin);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['plan.pdf', 'scan.pdf']);
    assert.equal(listed.documents.find((doc) => doc.filename === 'scan.pdf').staff_id, '1426');
    assert.equal(listed.documents.find((doc) => doc.filename === 'plan.pdf').template_id, 'hr-trainingplan');
    assert.equal(listed.folders.find((folder) => folder.id === 'review').count, 2);
    const asSwp = await loadWorkspace(root, 'review', swpUser);
    assert.deepEqual(asSwp.documents.map((doc) => doc.filename), ['scan.pdf']);

    const opened = await openPdf(root, 'review', 'plan.pdf', admin);
    assert.equal(opened.filename, 'plan.pdf');
    assert.equal(await readFile(opened.path, 'utf8'), '%PDF-1.4 plan\n');

    const approved = await approveDocument({
      root,
      filename: 'plan.pdf',
      edits: { staff_id: '3710', EmployeeName: 'Ada', WorkArea: 'Yard' },
      user: admin,
      now
    });
    assert.equal(approved.filename, '3710 - TP - 151226.pdf');
    assert.equal(approved.queued, true);
    await assert.rejects(readFile(path.join(extra, 'plan.pdf')));
    const saved = JSON.parse(await readFile(path.join(root, 'processed', '3710 - TP - 151226.json'), 'utf8'));
    assert.equal(saved.fields.EmployeeName.value, 'Ada');
    assert.equal(saved.fields.WorkArea.value, 'Yard');
    assert.equal(saved.fields.staff_id.value, '3710');
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(extra, { recursive: true, force: true });
  }
});

test('a routed template lists its exceptions and sends accepted files to its outbound folder', async () => {
  const root = await makeShare();
  const review = await mkdtemp(path.join(tmpdir(), 'tm-scan-route-review-'));
  const exceptions = await mkdtemp(path.join(tmpdir(), 'tm-scan-route-exceptions-'));
  const outbound = await mkdtemp(path.join(tmpdir(), 'tm-scan-route-outbound-'));
  try {
    await writeFile(
      path.join(root, 'templates', 'swp.json'),
      `${JSON.stringify({ ...swpTemplate, paths: { review, exceptions, outbound } }, null, 2)}\n`
    );
    await writeFile(path.join(exceptions, 'lost.pdf'), '%PDF-1.4 lost\n');
    await writeFile(
      path.join(exceptions, 'lost.json'),
      `${JSON.stringify(
        sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'lost.pdf' }),
        null,
        2
      )}\n`
    );
    await writeFile(path.join(review, 'scan.pdf'), '%PDF-1.4\n');
    await writeFile(
      path.join(review, 'scan.json'),
      `${JSON.stringify(sidecar({ source_file: 'scan.pdf' }), null, 2)}\n`
    );

    const listed = await loadWorkspace(root, 'exceptions', admin);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['lost.pdf']);
    const opened = await openPdf(root, 'exceptions', 'lost.pdf', admin);
    assert.equal(opened.filename, 'lost.pdf');

    const assigned = await assignTemplateDocument({
      root,
      filename: 'lost.pdf',
      templateId: 'swp',
      user: admin,
      now: new Date('2026-12-15T01:00:00.000Z')
    });
    assert.equal(assigned.templateId, 'swp');
    assert.equal(await readFile(path.join(review, 'lost.pdf'), 'utf8'), '%PDF-1.4 lost\n');
    await assert.rejects(readFile(path.join(exceptions, 'lost.pdf')));
    await assert.rejects(readFile(path.join(root, 'review', 'lost.pdf')));

    const approved = await approveDocument({
      root,
      filename: 'scan.pdf',
      edits: { swpd: '20261012', doc_id: '469', staff_id: '1426' },
      user: admin,
      now: new Date('2026-12-15T02:00:00.000Z')
    });
    assert.equal(approved.filename, '1426-Procedure-20261012.pdf');
    assert.equal(await readFile(path.join(outbound, '1426-Procedure-20261012.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(root, 'processed', approved.filename)));

    const moved = await moveDocument({ root, filename: 'lost.pdf', user: admin });
    assert.equal(moved.filename, 'lost.pdf');
    assert.equal(await readFile(path.join(outbound, 'lost.pdf'), 'utf8'), '%PDF-1.4 lost\n');
    await assert.rejects(readFile(path.join(root, 'processed', 'lost.pdf')));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(review, { recursive: true, force: true });
    await rm(exceptions, { recursive: true, force: true });
    await rm(outbound, { recursive: true, force: true });
  }
});

test('processed lists OutPut folders for the templates a user can see', async () => {
  const root = await makeShare();
  const output = await mkdtemp(path.join(tmpdir(), 'tm-scan-output-'));
  const accountsDir = path.join(output, 'Accounts');
  const whsDir = path.join(output, 'WHS');
  const hrDir = path.join(output, 'HR');
  const payrollDir = path.join(output, 'Payroll');
  const archiveDir = path.join(output, '-Archive');
  const accountsUser = { username: 'accounts', templates: ['AccountsAP'], admin: false };
  const whsUser = { username: 'whs', templates: ['swp'], admin: false };
  try {
    for (const dir of [accountsDir, whsDir, hrDir, payrollDir, archiveDir]) await mkdir(dir);
    await writeFile(
      path.join(root, 'templates', 'swp.json'),
      `${JSON.stringify({ ...swpTemplate, paths: { outbound: whsDir } }, null, 2)}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'AccountsAP.json'),
      `${JSON.stringify({ id: 'AccountsAP', name: 'Accounts AP Invoice', fields: [], paths: { outbound: accountsDir } })}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'HR_TrainingPlan.json'),
      `${JSON.stringify({ id: 'hr-trainingplan', name: 'HR Training Plan', fields: [], paths: { outbound: hrDir } })}\n`
    );
    await writeFile(path.join(accountsDir, 'invoice.pdf'), '%PDF-1.4 invoice\n');
    await writeFile(
      path.join(accountsDir, 'invoice.json'),
      `${JSON.stringify(sidecar({ template_id: 'AccountsAP', source_file: 'invoice.pdf', fields: {} }))}\n`
    );
    await writeFile(path.join(accountsDir, 'bare.pdf'), '%PDF-1.4 bare\n');
    await writeFile(path.join(whsDir, 'procedure.pdf'), '%PDF-1.4 procedure\n');
    await writeFile(
      path.join(whsDir, 'procedure.json'),
      `${JSON.stringify(sidecar({ source_file: 'procedure.pdf' }))}\n`
    );
    await writeFile(path.join(hrDir, 'plan.pdf'), '%PDF-1.4 plan\n');
    await writeFile(path.join(payrollDir, 'pay.pdf'), '%PDF-1.4 pay\n');
    await writeFile(path.join(archiveDir, 'old.pdf'), '%PDF-1.4 old\n');
    await putReview(root, 'queue.pdf', sidecar({ source_file: 'queue.pdf' }));
    await writeFile(path.join(root, 'processed', 'local.pdf'), '%PDF-1.4 local\n');
    await writeFile(
      path.join(root, 'processed', 'local.json'),
      `${JSON.stringify(sidecar({ source_file: 'local.pdf' }))}\n`
    );

    const share = {
      root,
      intake: path.join(root, 'intake'),
      review: path.join(root, 'review'),
      exceptions: path.join(root, 'exceptions'),
      processed: path.join(root, 'processed'),
      templates: path.join(root, 'templates'),
      outputRoot: output
    };

    const accounts = await loadWorkspace(share, 'processed', accountsUser);
    assert.deepEqual(accounts.documents.map((doc) => doc.filename), ['bare.pdf', 'invoice.pdf']);
    const whs = await loadWorkspace(share, 'processed', whsUser);
    assert.deepEqual(whs.documents.map((doc) => doc.filename), ['local.pdf', 'procedure.pdf']);
    const asAdmin = await loadWorkspace(share, 'processed', admin);
    assert.deepEqual(asAdmin.documents.map((doc) => doc.filename), [
      'bare.pdf',
      'invoice.pdf',
      'local.pdf',
      'pay.pdf',
      'plan.pdf',
      'procedure.pdf'
    ]);

    const review = await loadWorkspace(share, 'review', admin);
    assert.deepEqual(review.documents.map((doc) => doc.filename), ['queue.pdf']);
    assert.equal(review.folders.find((folder) => folder.id === 'processed').count, 6);

    const opened = await openPdf(share, 'processed', 'bare.pdf', accountsUser);
    assert.equal(opened.filename, 'bare.pdf');
    assert.equal(await readFile(opened.path, 'utf8'), '%PDF-1.4 bare\n');
    assert.equal(await openPdf(share, 'processed', 'procedure.pdf', accountsUser), null);
    const detail = await visibleDocument(share, 'processed', 'invoice.pdf', accountsUser);
    assert.equal(detail.template_id, 'AccountsAP');
    assert.equal(await openPdf(share, 'review', 'invoice.pdf', accountsUser), null);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

test('filename template ids follow folder grants and archive stays admin-only', async () => {
  const root = await makeShare();
  const output = await mkdtemp(path.join(tmpdir(), 'tm-scan-grants-'));
  const input = await mkdtemp(path.join(tmpdir(), 'tm-scan-input-'));
  const accountsDir = path.join(output, 'Accounts');
  const whsDir = path.join(output, 'WHS');
  const archiveDir = path.join(output, '-Archive');
  const whsUser = { username: 'ryan', templates: ['WHS'], admin: false };
  const accountsUser = { username: 'marc', templates: ['Accounts'], admin: false };
  const share = {
    root,
    intake: path.join(root, 'intake'),
    review: path.join(root, 'review'),
    exceptions: path.join(root, 'exceptions'),
    processed: path.join(root, 'processed'),
    templates: path.join(root, 'templates'),
    outputRoot: output,
    inputRoot: input
  };
  try {
    await mkdir(path.join(input, 'WHS'));
    await mkdir(path.join(input, 'Accounts'));
    await mkdir(path.join(input, 'Payroll'));
    await mkdir(path.join(input, '-Template'));
    await mkdir(path.join(input, '.hidden'));
    for (const dir of [accountsDir, whsDir, archiveDir]) await mkdir(dir);
    await writeFile(
      path.join(root, 'templates', 'WHS_SWP.json'),
      `${JSON.stringify({ ...swpTemplate, paths: { outbound: whsDir } }, null, 2)}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'Accounts_AccountsAP.json'),
      `${JSON.stringify({ id: 'AccountsAP', name: 'Accounts AP Invoice', fields: [], paths: { outbound: accountsDir } })}\n`
    );
    await putReview(root, 'procedure.pdf', sidecar({ template_id: 'swp', source_file: 'procedure.pdf' }));
    await writeFile(path.join(accountsDir, 'invoice.pdf'), '%PDF-1.4 invoice\n');
    await writeFile(
      path.join(accountsDir, 'invoice.json'),
      `${JSON.stringify(sidecar({ template_id: 'AccountsAP', source_file: 'invoice.pdf', fields: {} }))}\n`
    );
    await writeFile(path.join(whsDir, 'done.pdf'), '%PDF-1.4 done\n');
    await writeFile(path.join(archiveDir, 'old.pdf'), '%PDF-1.4 old\n');
    await writeFile(path.join(root, 'exceptions', 'lost.pdf'), '%PDF-1.4 lost\n');
    await writeFile(
      path.join(root, 'exceptions', 'lost.json'),
      `${JSON.stringify(sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'lost.pdf' }))}\n`
    );

    const review = await loadWorkspace(share, 'review', whsUser);
    assert.deepEqual(review.documents.map((doc) => doc.filename), ['procedure.pdf']);
    assert.equal(review.documents[0].template, 'WHS_SWP');
    assert.equal(review.documents[0].template_id, 'swp');
    assert.equal(review.documents[0].template_name, 'Safe Work Procedure');
    const accountsReview = await loadWorkspace(share, 'review', accountsUser);
    assert.deepEqual(accountsReview.documents.map((doc) => doc.filename), []);

    const processed = await loadWorkspace(share, 'processed', whsUser);
    assert.deepEqual(processed.documents.map((doc) => doc.filename), ['done.pdf']);
    const accountsProcessed = await loadWorkspace(share, 'processed', accountsUser);
    assert.deepEqual(accountsProcessed.documents.map((doc) => doc.filename), ['invoice.pdf']);
    const processedAdmin = await loadWorkspace(share, 'processed', admin);
    assert.deepEqual(processedAdmin.documents.map((doc) => doc.filename), ['done.pdf', 'invoice.pdf']);

    const archived = await loadWorkspace(share, 'archive', admin);
    assert.deepEqual(archived.documents.map((doc) => doc.filename), ['old.pdf']);
    assert.equal(await openPdf(share, 'archive', 'old.pdf', whsUser), null);
    assert.equal((await openPdf(share, 'archive', 'old.pdf', admin)).filename, 'old.pdf');
    const hiddenArchive = await loadWorkspace(share, 'archive', whsUser);
    assert.deepEqual(hiddenArchive.documents, []);

    await assert.rejects(
      () => approveDocument({ root: share, filename: 'procedure.pdf', edits: {}, user: accountsUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    await assert.rejects(
      () => approveDocument({ root: share, filename: 'procedure.pdf', edits: {}, user: whsUser }),
      (error) => error instanceof ShareError && error.status !== 404
    );

    const assigned = await assignTemplateDocument({
      root: share,
      filename: 'lost.pdf',
      templateId: 'WHS_SWP',
      user: admin,
      now: new Date('2026-12-16T00:00:00.000Z')
    });
    assert.equal(assigned.templateId, 'WHS_SWP');
    const saved = JSON.parse(await readFile(path.join(root, 'review', 'lost.json'), 'utf8'));
    assert.equal(saved.template_id, 'swp');

    assert.deepEqual(await listAccessFolders(share, input), ['Accounts', 'Payroll', 'WHS']);
    const prefixesOnly = { ...share };
    delete prefixesOnly.inputRoot;
    assert.deepEqual(await listAccessFolders(prefixesOnly), ['Accounts', 'WHS']);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
    await rm(input, { recursive: true, force: true });
  }
});

test('clearFileHoldRetry drops backoff fields and keeps an accepted upload', () => {
  const next = clearFileHoldRetry({
    template_id: 'swp',
    status: 'approved',
    filehold_error: 'FileHold upload timed out',
    filehold_attempts: 5,
    filehold_next_retry_at: '2099-01-01T00:00:00.000Z',
    filehold_failed: true,
    filehold_sent: true
  });
  assert.equal(next.template_id, 'swp');
  assert.equal(next.status, 'approved');
  assert.equal(next.filehold_sent, true);
  assert.equal(next.filehold_error, undefined);
  assert.equal(next.filehold_attempts, undefined);
  assert.equal(next.filehold_next_retry_at, undefined);
  assert.equal(next.filehold_failed, undefined);
});

test('retry resets a processed sidecar the user can see and refuses the rest', async () => {
  const root = await makeShare();
  const output = await mkdtemp(path.join(tmpdir(), 'tm-scan-retry-'));
  const accountsDir = path.join(output, 'Accounts');
  const whsDir = path.join(output, 'WHS');
  const accountsUser = { username: 'accounts', templates: ['AccountsAP'], admin: false };
  const share = {
    root,
    intake: path.join(root, 'intake'),
    review: path.join(root, 'review'),
    exceptions: path.join(root, 'exceptions'),
    processed: path.join(root, 'processed'),
    templates: path.join(root, 'templates'),
    outputRoot: output
  };
  const failed = {
    ...sidecar({ status: 'approved', source_file: 'scan.pdf' }),
    filehold_error: 'FileHold upload timed out',
    filehold_attempts: 2,
    filehold_next_retry_at: '2099-01-01T00:00:00.000Z',
    filehold_failed: false,
    filehold_sent: false
  };
  try {
    await mkdir(accountsDir);
    await mkdir(whsDir);
    await writeFile(
      path.join(root, 'templates', 'AccountsAP.json'),
      `${JSON.stringify({ id: 'AccountsAP', name: 'Accounts AP Invoice', fields: [], paths: { outbound: accountsDir } })}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'swp.json'),
      `${JSON.stringify({ ...swpTemplate, paths: { outbound: whsDir } }, null, 2)}\n`
    );
    await writeFile(path.join(root, 'processed', 'scan.pdf'), '%PDF-1.4 scan\n');
    await writeFile(path.join(root, 'processed', 'scan.json'), `${JSON.stringify(failed, null, 2)}\n`);
    await writeFile(path.join(accountsDir, 'invoice.pdf'), '%PDF-1.4 invoice\n');
    await writeFile(
      path.join(accountsDir, 'invoice.json'),
      `${JSON.stringify({
        ...sidecar({ template_id: 'AccountsAP', status: 'approved', source_file: 'invoice.pdf', fields: {} }),
        filehold_error: 'FileHold upload was refused',
        filehold_attempts: 5,
        filehold_failed: true,
        filehold_next_retry_at: '2099-01-01T00:00:00.000Z'
      })}\n`
    );
    await putReview(root, 'queue.pdf', sidecar({ source_file: 'queue.pdf' }));

    const before = await loadWorkspace(share, 'processed', admin);
    const listed = before.documents.find((doc) => doc.filename === 'scan.pdf');
    assert.equal(listed.filehold_attempts, 2);
    assert.equal(listed.filehold_error, 'FileHold upload timed out');
    assert.equal(listed.filehold_failed, false);
    assert.equal(listed.filehold_next_retry_at, '2099-01-01T00:00:00.000Z');

    await assert.rejects(
      () => retryProcessedDocuments({ root: share, filenames: ['../scan.pdf'], user: admin }),
      (error) => error instanceof ShareError && /choose a document/i.test(error.message)
    );
    await assert.rejects(
      () => retryProcessedDocuments({ root: share, filenames: ['scan.pdf'], user: staffUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    await assert.rejects(
      () => retryProcessedDocuments({ root: share, filenames: ['invoice.pdf'], user: swpUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    await assert.rejects(
      () => retryProcessedDocuments({ root: share, filenames: ['queue.pdf'], user: admin }),
      (error) => error instanceof ShareError && error.status === 404
    );
    const untouched = JSON.parse(await readFile(path.join(root, 'processed', 'scan.json'), 'utf8'));
    assert.equal(untouched.filehold_attempts, 2);
    const hiddenInvoice = JSON.parse(await readFile(path.join(accountsDir, 'invoice.json'), 'utf8'));
    assert.equal(hiddenInvoice.filehold_failed, true);

    const accounts = await retryProcessedDocuments({
      root: share,
      filenames: ['invoice.pdf', 'invoice.pdf', 'missing.pdf'],
      user: accountsUser
    });
    assert.deepEqual(accounts.retried, ['invoice.pdf']);
    assert.deepEqual(accounts.failed, ['missing.pdf']);
    const invoice = JSON.parse(await readFile(path.join(accountsDir, 'invoice.json'), 'utf8'));
    assert.equal(invoice.template_id, 'AccountsAP');
    assert.equal(invoice.filehold_error, undefined);
    assert.equal(invoice.filehold_attempts, undefined);
    assert.equal(invoice.filehold_next_retry_at, undefined);
    assert.equal(invoice.filehold_failed, undefined);
    assert.equal(await readFile(path.join(accountsDir, 'invoice.pdf'), 'utf8'), '%PDF-1.4 invoice\n');

    const result = await retryProcessedDocuments({
      root: share,
      filenames: ['scan.pdf', 'scan.pdf'],
      user: admin
    });
    assert.deepEqual(result.retried, ['scan.pdf']);
    assert.deepEqual(result.failed, []);
    const saved = JSON.parse(await readFile(path.join(root, 'processed', 'scan.json'), 'utf8'));
    assert.equal(saved.status, 'approved');
    assert.equal(saved.template_id, 'swp');
    assert.equal(saved.filehold_error, undefined);
    assert.equal(saved.filehold_attempts, undefined);
    assert.equal(saved.filehold_next_retry_at, undefined);
    assert.equal(saved.filehold_failed, undefined);
    assert.equal(await readFile(path.join(root, 'processed', 'scan.pdf'), 'utf8'), '%PDF-1.4 scan\n');
    const after = await visibleDocument(share, 'processed', 'scan.pdf', admin);
    assert.equal(after.filehold_attempts, 0);
    assert.equal(after.filehold_error, '');
    assert.equal(after.filehold_failed, false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(output, { recursive: true, force: true });
  }
});

test('intakeDirectoryForException follows the exceptions folder and breaks an intake tie', () => {
  const whs = { id: 'WHS_SWP', exceptionsDir: '/dept/WHS/Exceptions', intakeDir: '/dept/WHS' };
  const accounts = { id: 'Accounts_AccountsAP', exceptionsDir: '/dept/Accounts/Exceptions', intakeDir: '/dept/Accounts' };
  const templates = new Map([
    ['WHS_SWP', whs],
    ['swp', whs],
    ['Accounts_AccountsAP', accounts],
    ['AccountsAP', accounts]
  ]);
  assert.equal(
    intakeDirectoryForException({
      directory: '/dept/WHS/Exceptions',
      templates,
      shareExceptions: '/share/exceptions',
      shareIntake: '/share/intake',
      templateId: null
    }),
    '/dept/WHS'
  );
  assert.equal(
    intakeDirectoryForException({
      directory: '/share/exceptions',
      templates,
      shareExceptions: '/share/exceptions',
      shareIntake: '/share/intake',
      templateId: null
    }),
    '/share/intake'
  );
  const sharedA = { id: 'a', exceptionsDir: '/dept/Shared/Exceptions', intakeDir: '/dept/A' };
  const sharedB = { id: 'b', exceptionsDir: '/dept/Shared/Exceptions', intakeDir: '/dept/B' };
  const ambiguous = new Map([
    ['a', sharedA],
    ['b', sharedB]
  ]);
  assert.throws(
    () => intakeDirectoryForException({ directory: '/dept/Shared/Exceptions', templates: ambiguous, templateId: null }),
    (error) => error instanceof ShareError && /ambiguous/.test(error.message)
  );
  assert.equal(
    intakeDirectoryForException({
      directory: '/dept/Shared/Exceptions',
      templates: ambiguous,
      templateId: 'b'
    }),
    '/dept/B'
  );
});

test('redetect sends the pdf to the chosen template intake with a force file', async () => {
  const root = await makeShare();
  const prodIn = await mkdtemp(path.join(tmpdir(), 'tm-scan-job-in-'));
  let quietIn = '';
  try {
    await writeFile(
      path.join(root, 'templates', 'Production_jobcard.json'),
      `${JSON.stringify({
        id: 'Production_jobcard',
        name: 'Job Card',
        fields: [],
        paths: {
          intake: prodIn,
          review: path.join(root, 'review'),
          exceptions: path.join(root, 'exceptions'),
          outbound: path.join(root, 'processed')
        }
      })}\n`
    );
    await putReview(root, 'job.pdf', sidecar({ template_id: 'swp', source_file: 'job.pdf' }));
    await writeFile(path.join(root, 'exceptions', 'lost.pdf'), '%PDF-1.4 lost\n');
    await writeFile(
      path.join(root, 'exceptions', 'lost.json'),
      `${JSON.stringify(sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'lost.pdf' }))}\n`
    );

    await assert.rejects(
      () => redetectDocument({ root, folder: 'review', filename: 'job.pdf', templateId: 'Production_jobcard', user: swpUser }),
      (error) => error instanceof ShareError && error.status === 403
    );
    await assert.rejects(
      () => redetectDocument({ root, folder: 'processed', filename: 'job.pdf', templateId: 'swp', user: admin }),
      (error) => error instanceof ShareError && error.status === 404
    );

    const review = await redetectDocument({
      root,
      folder: 'review',
      filename: 'job.pdf',
      templateId: 'Production_jobcard',
      user: admin
    });
    assert.equal(review.templateId, 'Production_jobcard');
    assert.equal(review.templateName, 'Job Card');
    assert.equal(await readFile(path.join(prodIn, 'job.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal((await readFile(path.join(prodIn, 'job.force'), 'utf8')).trim(), 'Production_jobcard');
    await assert.rejects(() => readFile(path.join(root, 'review', 'job.pdf')));
    await assert.rejects(() => readFile(path.join(root, 'review', 'job.json')));

    const loose = await redetectDocument({
      root,
      folder: 'exceptions',
      filename: 'lost.pdf',
      templateId: 'swp',
      user: admin
    });
    assert.equal(loose.filename, 'lost.pdf');
    assert.equal((await readFile(path.join(root, 'intake', 'lost.force'), 'utf8')).trim(), 'swp');
    await assert.rejects(() => readFile(path.join(root, 'exceptions', 'lost.pdf')));
    await assert.rejects(() => readFile(path.join(root, 'exceptions', 'lost.json')));

    await writeFile(
      path.join(root, 'templates', 'Production_stockupdate.json'),
      `${JSON.stringify({
        id: 'Production_stockupdate',
        name: 'Stock Update',
        enabled: false,
        fields: [],
        paths: {
          intake: prodIn,
          review: path.join(root, 'review'),
          exceptions: path.join(root, 'exceptions'),
          outbound: path.join(root, 'processed')
        }
      })}\n`
    );
    quietIn = await mkdtemp(path.join(tmpdir(), 'tm-scan-quiet-in-'));
    await writeFile(
      path.join(root, 'templates', 'quiet.json'),
      `${JSON.stringify({
        id: 'quiet',
        name: 'Quiet',
        enabled: false,
        enabled_fallback: false,
        fields: [],
        paths: {
          intake: quietIn,
          review: path.join(root, 'review'),
          exceptions: path.join(root, 'exceptions'),
          outbound: path.join(root, 'processed')
        }
      })}\n`
    );
    await putReview(root, 'update.pdf', sidecar({ template_id: 'swp', source_file: 'update.pdf' }));
    await writeFile(path.join(root, 'exceptions', 'quiet.pdf'), '%PDF-1.4 quiet\n');
    await writeFile(
      path.join(root, 'exceptions', 'quiet.json'),
      `${JSON.stringify(sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'quiet.pdf' }))}\n`
    );

    const update = await redetectDocument({
      root,
      folder: 'review',
      filename: 'update.pdf',
      templateId: 'Production_stockupdate',
      user: admin
    });
    assert.equal(update.templateId, 'Production_stockupdate');
    assert.equal((await readFile(path.join(prodIn, 'update.force'), 'utf8')).trim(), 'Production_stockupdate');

    const quiet = await redetectDocument({
      root,
      folder: 'exceptions',
      filename: 'quiet.pdf',
      templateId: 'quiet',
      user: admin
    });
    assert.equal(quiet.templateId, 'quiet');
    assert.equal((await readFile(path.join(root, 'intake', 'quiet.force'), 'utf8')).trim(), 'quiet');
    await assert.rejects(() => readFile(path.join(quietIn, 'quiet.pdf')));
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(prodIn, { recursive: true, force: true });
    if (quietIn) await rm(quietIn, { recursive: true, force: true });
  }
});

test('retry detect returns exception PDFs to each template intake and deletes the sidecars', async () => {
  const root = await makeShare();
  const whsIn = await mkdtemp(path.join(tmpdir(), 'tm-scan-whs-in-'));
  const whsEx = await mkdtemp(path.join(tmpdir(), 'tm-scan-whs-ex-'));
  const accIn = await mkdtemp(path.join(tmpdir(), 'tm-scan-acc-in-'));
  const accEx = await mkdtemp(path.join(tmpdir(), 'tm-scan-acc-ex-'));
  const review = path.join(root, 'review');
  const outbound = path.join(root, 'processed');
  try {
    await writeFile(
      path.join(root, 'templates', 'WHS_SWP.json'),
      `${JSON.stringify({
        id: 'swp',
        name: 'Safe Work Procedure',
        fields: [],
        paths: { intake: whsIn, review, exceptions: whsEx, outbound }
      })}\n`
    );
    await writeFile(
      path.join(root, 'templates', 'Accounts_AccountsAP.json'),
      `${JSON.stringify({
        id: 'AccountsAP',
        name: 'Accounts AP Invoice',
        fields: [],
        paths: { intake: accIn, review, exceptions: accEx, outbound }
      })}\n`
    );
    await writeFile(path.join(whsEx, 'lost.pdf'), '%PDF-1.4 lost\n');
    await writeFile(
      path.join(whsEx, 'lost.json'),
      `${JSON.stringify(sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'lost.pdf' }))}\n`
    );
    await writeFile(path.join(whsEx, 'lost.csv'), 'old,row\n');
    await writeFile(path.join(whsIn, 'lost.json'), '{"stale":true}\n');
    await writeFile(path.join(whsEx, 'bare.pdf'), '%PDF-1.4 bare\n');
    await writeFile(path.join(accEx, 'invoice.pdf'), '%PDF-1.4 invoice\n');
    await writeFile(
      path.join(accEx, 'invoice.json'),
      `${JSON.stringify(sidecar({ template_id: 'AccountsAP', status: 'unmatched', fields: {}, source_file: 'invoice.pdf' }))}\n`
    );
    await writeFile(path.join(root, 'exceptions', 'loose.pdf'), '%PDF-1.4 loose\n');
    await writeFile(
      path.join(root, 'exceptions', 'loose.json'),
      `${JSON.stringify(sidecar({ template_id: null, status: 'unmatched', fields: {}, source_file: 'loose.pdf' }))}\n`
    );
    await writeFile(path.join(whsEx, 'clash.pdf'), '%PDF-1.4 clash-src\n');
    await writeFile(path.join(whsEx, 'clash.json'), '{}\n');
    await writeFile(path.join(whsIn, 'clash.pdf'), '%PDF-1.4 clash-dest\n');

    await assert.rejects(
      () => retryDetectDocuments({ root, filenames: ['../lost.pdf'], user: admin }),
      (error) => error instanceof ShareError && /Choose a document/.test(error.message)
    );
    await assert.rejects(
      () => retryDetectDocuments({ root, filenames: ['lost.pdf'], user: swpUser }),
      (error) => error instanceof ShareError && error.status === 404
    );
    assert.equal(await readFile(path.join(whsEx, 'lost.pdf'), 'utf8'), '%PDF-1.4 lost\n');

    const result = await retryDetectDocuments({
      root,
      filenames: ['lost.pdf', 'lost.pdf', 'bare.pdf', 'invoice.pdf', 'loose.pdf', 'clash.pdf', 'missing.pdf'],
      user: admin
    });
    assert.deepEqual(result.retried, ['lost.pdf', 'bare.pdf', 'invoice.pdf', 'loose.pdf']);
    assert.deepEqual(result.failed, ['clash.pdf', 'missing.pdf']);

    assert.equal(await readFile(path.join(whsIn, 'lost.pdf'), 'utf8'), '%PDF-1.4 lost\n');
    assert.equal(await readFile(path.join(whsIn, 'bare.pdf'), 'utf8'), '%PDF-1.4 bare\n');
    assert.equal(await readFile(path.join(accIn, 'invoice.pdf'), 'utf8'), '%PDF-1.4 invoice\n');
    assert.equal(await readFile(path.join(root, 'intake', 'loose.pdf'), 'utf8'), '%PDF-1.4 loose\n');
    await assert.rejects(readFile(path.join(whsEx, 'lost.pdf')));
    await assert.rejects(readFile(path.join(whsEx, 'lost.json')));
    await assert.rejects(readFile(path.join(whsEx, 'lost.csv')));
    await assert.rejects(readFile(path.join(whsIn, 'lost.json')));
    await assert.rejects(readFile(path.join(whsEx, 'bare.pdf')));
    await assert.rejects(readFile(path.join(accEx, 'invoice.pdf')));
    await assert.rejects(readFile(path.join(accEx, 'invoice.json')));
    await assert.rejects(readFile(path.join(accIn, 'invoice.json')));
    await assert.rejects(readFile(path.join(root, 'exceptions', 'loose.pdf')));
    await assert.rejects(readFile(path.join(root, 'exceptions', 'loose.json')));
    await assert.rejects(readFile(path.join(root, 'intake', 'loose.json')));
    assert.equal(await readFile(path.join(whsEx, 'clash.pdf'), 'utf8'), '%PDF-1.4 clash-src\n');
    assert.equal(await readFile(path.join(whsEx, 'clash.json'), 'utf8'), '{}\n');
    assert.equal(await readFile(path.join(whsIn, 'clash.pdf'), 'utf8'), '%PDF-1.4 clash-dest\n');

    const listed = await loadWorkspace(root, 'exceptions', admin);
    assert.deepEqual(listed.documents.map((doc) => doc.filename), ['clash.pdf']);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(whsIn, { recursive: true, force: true });
    await rm(whsEx, { recursive: true, force: true });
    await rm(accIn, { recursive: true, force: true });
    await rm(accEx, { recursive: true, force: true });
  }
});

test('intakeDirectoryForTemplate prefers the template intake and falls back to the share', () => {
  assert.equal(
    intakeDirectoryForTemplate({ template: { intakeDir: '/dept/Production' }, shareIntake: '/share/intake' }),
    '/dept/Production'
  );
  assert.equal(
    intakeDirectoryForTemplate({ template: { intakeDir: '' }, shareIntake: '/share/intake' }),
    '/share/intake'
  );
  assert.throws(
    () => intakeDirectoryForTemplate({ template: { intakeDir: '' }, shareIntake: '' }),
    (error) => error instanceof ShareError && /no template intake/.test(error.message)
  );
});

test('clearOrphanCompanions deletes a sidecar that has no PDF', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-orphan-'));
  try {
    await writeFile(path.join(dir, '17998158.json'), '{}\n');
    await writeFile(path.join(dir, '17998158.csv'), 'row\n');
    await writeFile(path.join(dir, 'keep.pdf'), '%PDF\n');
    await writeFile(path.join(dir, 'keep.json'), '{"keep":true}\n');
    await writeFile(path.join(dir, 'Keep.PDF'), '%PDF\n');
    await writeFile(path.join(dir, 'Keep.json'), '{"case":true}\n');
    await writeFile(path.join(dir, '17998158-1.json'), '{"suffix":true}\n');

    await clearOrphanCompanions(dir, '17998158.pdf');
    await assert.rejects(readFile(path.join(dir, '17998158.json')));
    await assert.rejects(readFile(path.join(dir, '17998158.csv')));
    assert.equal(await readFile(path.join(dir, 'keep.json'), 'utf8'), '{"keep":true}\n');
    assert.equal(await readFile(path.join(dir, 'Keep.json'), 'utf8'), '{"case":true}\n');

    await clearOrphanCompanions(dir, 'keep.pdf');
    assert.equal(await readFile(path.join(dir, 'keep.json'), 'utf8'), '{"keep":true}\n');
    await clearOrphanCompanions(dir, 'Keep.pdf');
    assert.equal(await readFile(path.join(dir, 'Keep.json'), 'utf8'), '{"case":true}\n');

    await clearOrphanCompanions(dir, '17998158-1.pdf');
    await assert.rejects(readFile(path.join(dir, '17998158-1.json')));
    assert.equal(await readFile(path.join(dir, 'keep.pdf'), 'utf8'), '%PDF\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('admin send to intake moves the pdf and deletes the json and csv', async () => {
  const root = await makeShare();
  const prodIn = await mkdtemp(path.join(tmpdir(), 'tm-scan-prod-in-'));
  const prodReview = await mkdtemp(path.join(tmpdir(), 'tm-scan-prod-review-'));
  const prodOut = await mkdtemp(path.join(tmpdir(), 'tm-scan-prod-out-'));
  const archiveDir = await mkdtemp(path.join(tmpdir(), 'tm-scan-archive-'));
  try {
    await writeFile(
      path.join(root, 'templates', 'Production_jobcard.json'),
      `${JSON.stringify({
        id: 'Production_jobcard',
        name: 'Production Job Card',
        fields: [],
        paths: { intake: prodIn, review: prodReview, outbound: prodOut }
      })}\n`
    );
    await writeFile(path.join(root, 'review', 'scan.pdf'), '%PDF-1.4 scan\n');
    await writeFile(
      path.join(root, 'review', 'scan.json'),
      `${JSON.stringify(sidecar({ source_file: 'scan.pdf' }))}\n`
    );
    await writeFile(path.join(root, 'review', 'scan.csv'), 'old,row\n');
    await writeFile(path.join(root, 'intake', 'scan.json'), '{"stale":true}\n');
    await writeFile(path.join(root, 'intake', 'scan.csv'), 'stale,csv\n');
    await writeFile(path.join(root, 'intake', 'busy.json'), '{"keep":true}\n');

    await writeFile(path.join(prodReview, 'job.pdf'), '%PDF-1.4 job\n');
    await writeFile(
      path.join(prodReview, 'job.json'),
      `${JSON.stringify(sidecar({ template_id: 'Production_jobcard', source_file: 'job.pdf' }))}\n`
    );
    await writeFile(path.join(prodReview, 'job.csv'), 'job,row\n');

    await writeFile(path.join(prodOut, 'done.pdf'), '%PDF-1.4 done\n');
    await writeFile(
      path.join(prodOut, 'done.json'),
      `${JSON.stringify(sidecar({ template_id: 'Production_jobcard', source_file: 'done.pdf' }))}\n`
    );
    await writeFile(path.join(prodOut, 'done.csv'), 'done,row\n');

    await writeFile(path.join(root, 'exceptions', 'odd.pdf'), '%PDF-1.4 odd\n');
    await writeFile(path.join(root, 'exceptions', 'odd.json'), `${JSON.stringify(sidecar({ source_file: 'odd.pdf' }))}\n`);
    await writeFile(path.join(archiveDir, 'old.pdf'), '%PDF-1.4 old\n');
    await writeFile(path.join(archiveDir, 'old.csv'), 'old,row\n');

    await writeFile(path.join(root, 'review', 'bare.pdf'), '%PDF-1.4 bare\n');

    const share = {
      root,
      intake: path.join(root, 'intake'),
      review: path.join(root, 'review'),
      exceptions: path.join(root, 'exceptions'),
      processed: path.join(root, 'processed'),
      templates: path.join(root, 'templates'),
      archive: archiveDir
    };

    await assert.rejects(
      () => sendDocumentsToIntake({ root, folder: 'review', filenames: ['scan.pdf'], user: swpUser }),
      (error) => error instanceof ShareError && error.status === 403 && /Admin only/.test(error.message)
    );
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4 scan\n');
    assert.equal(await readFile(path.join(root, 'review', 'scan.json'), 'utf8') !== '', true);

    await assert.rejects(
      () => sendDocumentsToIntake({ root, folder: 'intake', filenames: ['scan.pdf'], user: admin }),
      (error) => error instanceof ShareError && /review, exceptions, processed, or archive/.test(error.message)
    );
    await assert.rejects(
      () => sendDocumentsToIntake({ root, folder: 'review', filenames: ['../scan.pdf'], user: admin }),
      (error) => error instanceof ShareError && /Choose a document/.test(error.message)
    );

    const reviewResult = await sendDocumentsToIntake({
      root,
      folder: 'review',
      filenames: ['scan.pdf', 'scan.pdf', 'job.pdf', 'bare.pdf'],
      user: admin
    });
    assert.deepEqual(reviewResult.sent, ['scan.pdf', 'job.pdf', 'bare.pdf']);
    assert.deepEqual(reviewResult.stayed, []);
    assert.deepEqual(reviewResult.failed, []);
    assert.equal(await readFile(path.join(root, 'intake', 'scan.pdf'), 'utf8'), '%PDF-1.4 scan\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'scan.json')));
    await assert.rejects(readFile(path.join(root, 'intake', 'scan.csv')));
    await assert.rejects(readFile(path.join(root, 'review', 'scan.pdf')));
    await assert.rejects(readFile(path.join(root, 'review', 'scan.json')));
    await assert.rejects(readFile(path.join(root, 'review', 'scan.csv')));
    assert.equal(await readFile(path.join(root, 'intake', 'job.pdf'), 'utf8'), '%PDF-1.4 job\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'job.json')));
    await assert.rejects(readFile(path.join(root, 'intake', 'job.csv')));
    await assert.rejects(readFile(path.join(prodReview, 'job.pdf')));
    await assert.rejects(readFile(path.join(prodReview, 'job.json')));
    await assert.rejects(readFile(path.join(prodReview, 'job.csv')));
    await assert.rejects(readFile(path.join(prodIn, 'job.pdf')));
    assert.equal(await readFile(path.join(root, 'intake', 'bare.pdf'), 'utf8'), '%PDF-1.4 bare\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'bare.json')));
    assert.equal(await readFile(path.join(root, 'intake', 'busy.json'), 'utf8'), '{"keep":true}\n');

    const processedResult = await sendDocumentsToIntake({
      root: share,
      folder: 'processed',
      filenames: ['done.pdf'],
      user: admin
    });
    assert.deepEqual(processedResult.sent, ['done.pdf']);
    assert.equal(await readFile(path.join(root, 'intake', 'done.pdf'), 'utf8'), '%PDF-1.4 done\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'done.json')));
    await assert.rejects(readFile(path.join(root, 'intake', 'done.csv')));
    await assert.rejects(readFile(path.join(prodOut, 'done.pdf')));
    await assert.rejects(readFile(path.join(prodOut, 'done.json')));
    await assert.rejects(readFile(path.join(prodOut, 'done.csv')));
    await assert.rejects(readFile(path.join(prodIn, 'done.pdf')));

    const exceptionsResult = await sendDocumentsToIntake({
      root: share,
      folder: 'exceptions',
      filenames: ['odd.pdf'],
      user: admin
    });
    assert.deepEqual(exceptionsResult.sent, ['odd.pdf']);
    assert.equal(await readFile(path.join(root, 'intake', 'odd.pdf'), 'utf8'), '%PDF-1.4 odd\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'odd.json')));
    await assert.rejects(readFile(path.join(root, 'exceptions', 'odd.json')));

    const archiveResult = await sendDocumentsToIntake({
      root: share,
      folder: 'archive',
      filenames: ['old.pdf'],
      user: admin
    });
    assert.deepEqual(archiveResult.sent, ['old.pdf']);
    assert.equal(await readFile(path.join(root, 'intake', 'old.pdf'), 'utf8'), '%PDF-1.4 old\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'old.csv')));
    await assert.rejects(readFile(path.join(archiveDir, 'old.pdf')));
    await assert.rejects(readFile(path.join(archiveDir, 'old.csv')));

    await writeFile(path.join(root, 'review', 'scan.pdf'), '%PDF-1.4 again\n');
    await writeFile(
      path.join(root, 'review', 'scan.json'),
      `${JSON.stringify(sidecar({ source_file: 'scan.pdf' }))}\n`
    );
    await writeFile(path.join(root, 'review', 'scan.csv'), 'again,row\n');
    await writeFile(path.join(root, 'intake', 'scan.csv'), 'intake,row\n');
    const stayed = await sendDocumentsToIntake({ root, folder: 'review', filenames: ['scan.pdf'], user: admin });
    assert.deepEqual(stayed.sent, []);
    assert.deepEqual(stayed.stayed, ['scan.pdf']);
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4 again\n');
    await assert.rejects(readFile(path.join(root, 'review', 'scan.json')));
    await assert.rejects(readFile(path.join(root, 'review', 'scan.csv')));
    assert.equal(await readFile(path.join(root, 'intake', 'scan.pdf'), 'utf8'), '%PDF-1.4 scan\n');
    await assert.rejects(readFile(path.join(root, 'intake', 'scan.csv')));

    const listed = await loadWorkspace(root, 'review', admin);
    assert.equal(listed.documents.some((doc) => doc.filename === 'scan.pdf'), true);
    assert.equal(listed.documents.some((doc) => doc.filename === 'job.pdf'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(prodIn, { recursive: true, force: true });
    await rm(prodReview, { recursive: true, force: true });
    await rm(prodOut, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
});
