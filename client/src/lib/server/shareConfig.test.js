import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TEMPLATE_DIR } from '../shareLayout.js';
import {
  ShareConfigError,
  activeShare,
  fileholdApiEnabled,
  loadShareSettings,
  normalizeBaseDirectory,
  saveBaseDirectory,
  saveFileHoldApi
} from './shareConfig.js';

const configured = {
  intake: '/mnt/k_drive/Temp/TM-Scan/intake',
  review: '/mnt/k_drive/Temp/TM-Scan/review',
  processed: '/mnt/k_drive/Temp/TM-Scan/processed',
  exceptions: '/mnt/k_drive/Temp/TM-Scan/exceptions',
  templates: '/mnt/k_drive/Temp/TM-Scan/templates',
  poll_interval_secs: 30
};

async function tempConfig(extra = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-share-config-'));
  const file = path.join(dir, 'config.json');
  await writeFile(file, `${JSON.stringify({ ...configured, ...extra }, null, 2)}\n`);
  return { dir, file };
}

test('filehold api defaults on and only an explicit false turns it off', async () => {
  assert.equal(fileholdApiEnabled(null), true);
  assert.equal(fileholdApiEnabled({}), true);
  assert.equal(fileholdApiEnabled({ filehold_api: true }), true);
  assert.equal(fileholdApiEnabled({ filehold_api: 'off' }), true);
  assert.equal(fileholdApiEnabled({ filehold_api: false }), false);

  const { dir, file } = await tempConfig({ note: 'keep' });
  try {
    const settings = await loadShareSettings(file, {});
    assert.equal(settings.fileholdApi, true);
    const disabled = await saveFileHoldApi('false', file);
    assert.equal(disabled.enabled, false);
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(parsed.filehold_api, false);
    assert.equal(parsed.intake, configured.intake);
    assert.equal(parsed.note, 'keep');
    const saved = await loadShareSettings(file, {});
    assert.equal(saved.fileholdApi, false);
    const enabled = await saveFileHoldApi(true, file);
    assert.equal(enabled.enabled, true);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).filehold_api, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a blank base directory is stored without rewriting the other paths', async () => {
  const { dir, file } = await tempConfig({ note: 'keep' });
  try {
    assert.equal(normalizeBaseDirectory('   '), '');
    const saved = await saveBaseDirectory('  ', file);
    assert.equal(saved.baseDirectory, '');
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(parsed.base_directory, '');
    assert.equal(parsed.intake, configured.intake);
    assert.equal(parsed.processed, configured.processed);
    assert.equal(parsed.templates, configured.templates);
    assert.equal(parsed.poll_interval_secs, 30);
    assert.equal(parsed.note, 'keep');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a base directory must be absolute and the saved file keeps its mode', async () => {
  const { dir, file } = await tempConfig();
  try {
    assert.throws(() => normalizeBaseDirectory('filehold'), ShareConfigError);
    assert.throws(() => normalizeBaseDirectory('/tmp/filehold\n/etc'), ShareConfigError);
    const mode = (await stat(file)).mode & 0o777;
    const saved = await saveBaseDirectory('/mnt/filehold/TM-Scan/', file);
    assert.equal(saved.baseDirectory, '/mnt/filehold/TM-Scan');
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(parsed.base_directory, '/mnt/filehold/TM-Scan');
    assert.equal(parsed.intake, configured.intake);
    assert.equal((await stat(file)).mode & 0o777, mode);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the review share follows a FileHold base whose subfolders exist', async () => {
  const { dir, file } = await tempConfig();
  const base = path.join(dir, 'filehold');
  try {
    for (const name of ['input', 'review', 'exceptions', 'output']) {
      await mkdir(path.join(base, name), { recursive: true });
    }
    await saveBaseDirectory(base, file);
    const share = await activeShare({}, file);
    assert.equal(share.usingBase, true);
    assert.equal(share.templatesFromBase, false);
    assert.equal(share.intake, path.join(base, 'input'));
    assert.equal(share.review, path.join(base, 'review'));
    assert.equal(share.exceptions, path.join(base, 'exceptions'));
    assert.equal(share.processed, path.join(base, 'output'));
    assert.equal(share.templates, TEMPLATE_DIR);
    assert.equal(share.root, base);

    const settings = await loadShareSettings(file, {});
    assert.equal(settings.error, '');
    assert.equal(settings.baseDirectory, base);
    assert.equal(settings.usingBase, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the review share follows a mounted FileHold base', async () => {
  const { dir, file } = await tempConfig({ archive: '/custom/archive' });
  const base = path.join(dir, 'share');
  try {
    await mkdir(path.join(base, 'InPut', 'Review'), { recursive: true });
    await mkdir(path.join(base, 'InPut', 'Exceptions'), { recursive: true });
    await mkdir(path.join(base, 'OutPut', '-Archive'), { recursive: true });
    await saveBaseDirectory(base, file);
    const share = await activeShare({}, file);
    assert.equal(share.usingBase, true);
    assert.equal(share.intake, path.join(base, 'InPut'));
    assert.equal(share.review, path.join(base, 'InPut', 'Review'));
    assert.equal(share.exceptions, path.join(base, 'InPut', 'Exceptions'));
    assert.equal(share.processed, path.join(base, 'OutPut'));
    assert.equal(share.templates, TEMPLATE_DIR);
    assert.equal(share.root, base);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a base directory with a missing output folder keeps config.json paths', async () => {
  const { dir, file } = await tempConfig();
  const base = path.join(dir, 'filehold');
  try {
    for (const name of ['input', 'review', 'exceptions']) await mkdir(path.join(base, name), { recursive: true });
    await saveBaseDirectory(base, file);
    const share = await activeShare({ TM_SCAN_ROOT: path.join(dir, 'env-root') }, file);
    assert.equal(share.usingBase, false);
    assert.equal(share.source, 'config');
    assert.equal(share.intake, configured.intake);
    assert.equal(share.processed, configured.processed);
    assert.equal(share.templates, TEMPLATE_DIR);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an empty base directory still honors TM_SCAN_ROOT', async () => {
  const { dir, file } = await tempConfig({ base_directory: '' });
  const root = path.join(dir, 'env-root');
  try {
    const share = await activeShare({ TM_SCAN_ROOT: root }, file);
    assert.equal(share.usingBase, false);
    assert.equal(share.source, 'env');
    assert.equal(share.root, root);
    assert.equal(share.intake, path.join(root, 'intake'));
    assert.equal(share.processed, path.join(root, 'processed'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('an unreadable config falls back to the default share', async () => {
  const share = await activeShare({}, path.join(tmpdir(), 'tm-scan-missing-config.json'));
  assert.equal(share.usingBase, false);
  assert.equal(share.intake, '/mnt/k_drive/Temp/TM-Scan/intake');
  const settings = await loadShareSettings(path.join(tmpdir(), 'tm-scan-missing-config.json'), {});
  assert.equal(settings.error, 'config.json could not be read.');
});
