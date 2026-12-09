import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { canSeeDocument } from '../access.js';
import { ShareError, approveDocument, deleteDocument, deleteDocuments, loadWorkspace, openPdf } from './share.js';

const swpTemplate = {
  id: 'swp',
  name: 'Safe Work Procedure',
  fields: [
    { name: 'swpd', required: true },
    { name: 'doc_id', required: true },
    { name: 'staff_id', required: true }
  ],
  output: { type: 'csv', path: '../processed/swp.csv' }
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
      staff_id: { value: '1426', confidence: 1 }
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
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('approve moves the pdf and sidecar and appends one csv row', async () => {
  const root = await makeShare();
  try {
    await putReview(root, 'scan.pdf', sidecar());
    const now = new Date('2026-12-08T12:30:00.000Z');
    const result = await approveDocument({
      root,
      filename: 'scan.pdf',
      user: swpUser,
      edits: { doc_id: '32', swpd: '20261012', staff_id: '1426' },
      now
    });
    assert.equal(result.csvWritten, true);
    await assert.rejects(readFile(path.join(root, 'review', 'scan.pdf')));
    const saved = JSON.parse(await readFile(path.join(root, 'processed', 'scan.json'), 'utf8'));
    assert.equal(saved.status, 'approved');
    assert.equal(saved.fields.doc_id.value, '32');
    assert.equal(saved.processed_at, '2026-12-08T12:30:00.000Z');
    assert.equal(await readFile(path.join(root, 'processed', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    assert.equal(
      await readFile(path.join(root, 'processed', 'swp.csv'), 'utf8'),
      'swpd,doc_id,staff_id\n20261012,32,1426\n'
    );

    await putReview(root, 'second.pdf', sidecar({ source_file: 'second.pdf' }));
    await approveDocument({
      root,
      filename: 'second.pdf',
      user: admin,
      edits: { doc_id: '7', swpd: '20261013', staff_id: '99' },
      now
    });
    assert.equal(
      await readFile(path.join(root, 'processed', 'swp.csv'), 'utf8'),
      'swpd,doc_id,staff_id\n20261012,32,1426\n20261013,7,99\n'
    );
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

test('a failed csv append puts the review files back', async () => {
  const root = await makeShare();
  try {
    await putReview(root, 'scan.pdf', sidecar());
    await mkdir(path.join(root, 'processed', 'swp.csv'));
    await assert.rejects(
      approveDocument({
        root,
        filename: 'scan.pdf',
        user: admin,
        edits: { doc_id: '32' },
        now: new Date('2026-12-08T12:30:00.000Z')
      }),
      /CSV append failed/
    );
    const restored = JSON.parse(await readFile(path.join(root, 'review', 'scan.json'), 'utf8'));
    assert.equal(restored.status, 'matched_incomplete');
    assert.equal(await readFile(path.join(root, 'review', 'scan.pdf'), 'utf8'), '%PDF-1.4\n');
    await assert.rejects(readFile(path.join(root, 'processed', 'scan.pdf')));
    await assert.rejects(readFile(path.join(root, 'processed', 'scan.json')));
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
    assert.equal(result.csvWritten, false);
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
