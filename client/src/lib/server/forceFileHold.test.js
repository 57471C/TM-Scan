import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { showForceFileHold } from '../access.js';
import { ShareError, forceDocumentsToFileHold } from './share.js';
import { binarySupportsForce, parseForceReport, runForceFileHold } from './forceFileHold.js';

process.env.TM_SCAN_METRICS = 'off';
process.env.TM_SCAN_DOCUMENTS = 'off';

const admin = { username: 'admin', templates: ['*'] };
const staff = { username: 'staff', templates: ['swp'] };

async function makeProcessed() {
  const root = await mkdtemp(path.join(tmpdir(), 'tm-scan-force-'));
  await mkdir(path.join(root, 'processed'));
  await mkdir(path.join(root, 'templates'));
  await writeFile(path.join(root, 'processed', 'good.pdf'), '%PDF-1.4\n');
  await writeFile(
    path.join(root, 'processed', 'good.json'),
    `${JSON.stringify({ template_id: 'swp', status: 'approved', fields: {} })}\n`
  );
  return root;
}

async function writeConfig(dir, value) {
  const file = path.join(dir, 'config.json');
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await writeFile(file, text);
  return { file, text };
}

test('force to filehold is only offered to an admin while the api is off', () => {
  assert.equal(showForceFileHold(admin, 'processed', true), true);
  assert.equal(showForceFileHold({ username: 'page', admin: true }, 'processed', true), true);
  assert.equal(showForceFileHold(admin, 'processed', false), false);
  assert.equal(showForceFileHold(staff, 'processed', true), false);
  assert.equal(showForceFileHold({ username: 'other', is_admin: false, templates: [] }, 'processed', true), false);
  assert.equal(showForceFileHold(admin, 'review', true), false);
  assert.equal(showForceFileHold(admin, 'exceptions', true), false);
  assert.equal(showForceFileHold(admin, 'archive', true), false);
  assert.equal(showForceFileHold(null, 'processed', true), false);
});

test('force to filehold uploads the selected processed names and leaves the api flag off', async () => {
  const root = await makeProcessed();
  const { file, text } = await writeConfig(root, { filehold_api: false, note: 'keep' });
  /** @type {string[][]} */
  const calls = [];
  try {
    const result = await forceDocumentsToFileHold({
      root,
      filenames: ['good.pdf', 'good.pdf', '../secret.pdf', 'missing.pdf'],
      user: admin,
      configFile: file,
      run: async (names, options) => {
        calls.push([names, options.configFile]);
        return { sent: ['good.pdf'], failed: [] };
      }
    });
    assert.deepEqual(result.sent, ['good.pdf']);
    assert.deepEqual(result.failed, [{ file: 'missing.pdf', error: 'Document not found' }]);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0][0], ['good.pdf']);
    assert.equal(calls[0][1], file);
    assert.equal(await readFile(file, 'utf8'), text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('force to filehold refuses a non-admin and an enabled api without uploading', async () => {
  const root = await makeProcessed();
  const off = await writeConfig(root, { filehold_api: false, note: 'keep' });
  const onFile = path.join(root, 'on.json');
  const onText = `${JSON.stringify({ filehold_api: true, note: 'keep' }, null, 2)}\n`;
  await writeFile(onFile, onText);
  const omitted = path.join(root, 'omitted.json');
  const omittedText = `${JSON.stringify({ note: 'keep' }, null, 2)}\n`;
  await writeFile(omitted, omittedText);
  let calls = 0;
  const run = async () => {
    calls += 1;
    return { sent: [], failed: [] };
  };
  try {
    await assert.rejects(
      () => forceDocumentsToFileHold({ root, filenames: ['good.pdf'], user: staff, configFile: off.file, run }),
      (error) => error instanceof ShareError && error.status === 403
    );
    await assert.rejects(
      () => forceDocumentsToFileHold({ root, filenames: ['good.pdf'], user: admin, configFile: onFile, run }),
      (error) => error instanceof ShareError && error.status === 409
    );
    await assert.rejects(
      () => forceDocumentsToFileHold({ root, filenames: ['good.pdf'], user: admin, configFile: omitted, run }),
      (error) => error instanceof ShareError && error.status === 409
    );
    await assert.rejects(
      () => forceDocumentsToFileHold({ root, filenames: ['../secret.pdf'], user: admin, configFile: off.file, run }),
      (error) => error instanceof ShareError && error.status === 400
    );
    assert.equal(calls, 0);
    assert.equal(await readFile(off.file, 'utf8'), off.text);
    assert.equal(await readFile(onFile, 'utf8'), onText);
    assert.equal(await readFile(omitted, 'utf8'), omittedText);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the force command is not started unless the binary contains it', async () => {
  const root = await makeProcessed();
  const log = path.join(root, 'ran');
  const plain = path.join(root, 'plain-tm-scan');
  const ready = path.join(root, 'ready-tm-scan');
  await writeFile(plain, '#!/bin/sh\ntouch "$FORCE_LOG"\n');
  await writeFile(
    ready,
    '#!/bin/sh\n# force-filehold\nprintf \'%s\\n\' "$1" "$2" "$TM_SCAN_CONFIG" > "$FORCE_LOG"\nprintf \'%s\\n\' \'{"sent":["good.pdf"],"failed":[]}\'\n'
  );
  await chmod(plain, 0o755);
  await chmod(ready, 0o755);
  try {
    assert.equal(await binarySupportsForce(plain), false);
    assert.equal(await binarySupportsForce(ready), true);
    await assert.rejects(
      () => runForceFileHold(['good.pdf'], { bin: plain, cwd: root, env: { FORCE_LOG: log, PATH: process.env.PATH } }),
      (error) => error.status === 503
    );
    assert.equal(await readFile(log, 'utf8').then(() => true, () => false), false);
    const report = await runForceFileHold(['good.pdf'], {
      bin: ready,
      cwd: root,
      configFile: path.join(root, 'config.json'),
      env: { FORCE_LOG: log, PATH: process.env.PATH }
    });
    assert.deepEqual(report, { sent: ['good.pdf'], failed: [] });
    const lines = (await readFile(log, 'utf8')).trim().split('\n');
    assert.deepEqual(lines, ['force-filehold', 'good.pdf', path.join(root, 'config.json')]);
    assert.deepEqual(parseForceReport('noise\n{"sent":["a.pdf"],"failed":[{"file":"b.pdf","error":"no"}]}\n'), {
      sent: ['a.pdf'],
      failed: [{ file: 'b.pdf', error: 'no' }]
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
