import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { deleteMetricRows, loadRows, readFolderSnapshots, recordStage } from './metrics.js';

process.env.TM_SCAN_METRICS = 'on';

test('readFolderSnapshots stays in the folder it was given', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'tm-scan-metrics-'));
  const intake = path.join(root, 'intake');
  const review = path.join(root, 'review');
  const nested = path.join(intake, 'Review');
  await mkdir(nested, { recursive: true });
  await mkdir(review, { recursive: true });
  await writeFile(path.join(intake, 'new.pdf'), '%PDF-1.4');
  await writeFile(path.join(nested, 'hidden.pdf'), '%PDF-1.4');
  await writeFile(
    path.join(review, 'card.pdf'),
    '%PDF-1.4'
  );
  await writeFile(
    path.join(review, 'card.json'),
    `${JSON.stringify({ template_id: 'swp', processed_at: '2026-12-17T01:00:00.000Z' })}\n`
  );
  const rows = await readFolderSnapshots([
    { dir: intake, status: 'intake' },
    { dir: path.join(root, 'missing'), status: 'exceptions' },
    { dir: review, status: 'review' }
  ]);
  const names = rows.map((row) => row.filename).sort();
  assert.deepEqual(names, ['card.pdf', 'new.pdf']);
  const card = rows.find((row) => row.filename === 'card.pdf');
  assert.equal(card.templateId, 'swp');
  assert.equal(card.review_time, '2026-12-17T01:00:00.000Z');
  assert.equal(rows.some((row) => row.filename === 'hidden.pdf'), false);
});

test('recordStage keeps intake time when a document is renamed into processed', async () => {
  const prefix = `zz-metrics-${process.pid}-${Date.now()}-`;
  const fromName = `${prefix}a.pdf`;
  const toName = `${prefix}b.pdf`;
  const intakeAt = new Date('2026-12-17T01:00:00.000Z');
  const processedAt = new Date('2026-12-17T02:00:00.000Z');
  const archivedAt = new Date('2026-12-17T03:00:00.000Z');
  try {
    await recordStage({
      fromFilename: fromName,
      filename: fromName,
      templateId: 'swp',
      status: 'intake',
      at: intakeAt
    });
    await recordStage({
      fromFilename: fromName,
      filename: toName,
      templateId: 'swp',
      status: 'processed',
      at: processedAt
    });
    const afterMove = await loadRows(null);
    const moved = afterMove.find((row) => row.filename === toName);
    assert.ok(moved, 'renamed row');
    assert.equal(afterMove.some((row) => row.filename === fromName), false);
    assert.equal(moved.status, 'processed');
    assert.equal(moved.template_id, 'swp');
    assert.equal(new Date(moved.intake_time).toISOString(), intakeAt.toISOString());
    assert.equal(new Date(moved.processed_time).toISOString(), processedAt.toISOString());
    assert.equal(moved.review_time, null);

    await recordStage({
      fromFilename: toName,
      filename: toName,
      templateId: 'swp',
      status: 'archived',
      at: archivedAt
    });
    const afterArchive = await loadRows(['swp']);
    const archived = afterArchive.find((row) => row.filename === toName);
    assert.equal(archived.status, 'archived');
    assert.equal(new Date(archived.processed_time).toISOString(), processedAt.toISOString());
    assert.equal(archived.exception_time, null);
  } finally {
    await deleteMetricRows([fromName, toName]);
  }
});
