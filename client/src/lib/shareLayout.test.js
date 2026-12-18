import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { TEMPLATE_DIR, applyBaseDirectory, configuredPaths, shareDisplayRoot } from './shareLayout.js';

const configured = {
  intake: '/mnt/k_drive/Temp/TM-Scan/intake',
  review: '/mnt/k_drive/Temp/TM-Scan/review',
  processed: '/mnt/k_drive/Temp/TM-Scan/processed',
  exceptions: '/mnt/k_drive/Temp/TM-Scan/exceptions',
  templates: '/mnt/k_drive/Temp/TM-Scan/templates'
};

test('an empty base directory keeps the config.json paths', () => {
  const applied = applyBaseDirectory(configured, '  ', () => true);
  assert.equal(applied.usingBase, false);
  assert.equal(applied.intake, configured.intake);
  assert.equal(applied.processed, configured.processed);
  assert.equal(applied.templates, TEMPLATE_DIR);
  assert.equal(applied.baseDirectory, '');
});

test('a relative base directory keeps the config.json paths', () => {
  const applied = applyBaseDirectory(configured, 'filehold', () => true);
  assert.equal(applied.usingBase, false);
  assert.equal(applied.intake, configured.intake);
  assert.equal(applied.processed, configured.processed);
});

test('a base directory with a missing subfolder keeps the config.json paths', () => {
  const base = '/mnt/filehold/TM-Scan';
  const present = new Set([
    path.join(base, 'input'),
    path.join(base, 'review'),
    path.join(base, 'exceptions')
  ]);
  const applied = applyBaseDirectory(configured, base, (dir) => present.has(dir));
  assert.equal(applied.usingBase, false);
  assert.equal(applied.intake, configured.intake);
  assert.equal(applied.processed, configured.processed);
  assert.equal(applied.templates, TEMPLATE_DIR);
});

test('a complete FileHold base maps input and output and leaves templates on the FileHold template folder', () => {
  const base = '/mnt/filehold/TM-Scan';
  const present = new Set(['input', 'review', 'exceptions', 'output'].map((name) => path.join(base, name)));
  const applied = applyBaseDirectory(configured, `${base}/`, (dir) => present.has(dir));
  assert.equal(applied.usingBase, true);
  assert.equal(applied.templatesFromBase, false);
  assert.equal(applied.intake, path.join(base, 'input'));
  assert.equal(applied.review, path.join(base, 'review'));
  assert.equal(applied.exceptions, path.join(base, 'exceptions'));
  assert.equal(applied.processed, path.join(base, 'output'));
  assert.equal(applied.templates, TEMPLATE_DIR);
  assert.equal(shareDisplayRoot(applied), base);
});

test('a mounted FileHold share uses InPut, Review, Exceptions, and OutPut', () => {
  const base = '/mnt/fh';
  const present = new Set([
    path.join(base, 'InPut'),
    path.join(base, 'InPut', 'Review'),
    path.join(base, 'InPut', 'Exceptions'),
    path.join(base, 'OutPut'),
    path.join(base, 'OutPut', '-Archive')
  ]);
  const applied = applyBaseDirectory(configured, base, (dir) => present.has(dir));
  assert.equal(applied.usingBase, true);
  assert.equal(applied.intake, path.join(base, 'InPut'));
  assert.equal(applied.review, path.join(base, 'InPut', 'Review'));
  assert.equal(applied.exceptions, path.join(base, 'InPut', 'Exceptions'));
  assert.equal(applied.processed, path.join(base, 'OutPut'));
  assert.equal(applied.templates, TEMPLATE_DIR);
  assert.equal(shareDisplayRoot(applied), base);
});

test('a mounted share without OutPut/-Archive keeps the config.json paths', () => {
  const base = '/mnt/fh';
  const present = new Set([path.join(base, 'InPut'), path.join(base, 'OutPut')]);
  const applied = applyBaseDirectory(configured, base, (dir) => present.has(dir));
  assert.equal(applied.usingBase, false);
  assert.equal(applied.intake, configured.intake);
  assert.equal(applied.processed, configured.processed);
});

test('a base templates directory does not replace the FileHold template folder', () => {
  const base = '/mnt/filehold/TM-Scan';
  const present = new Set(
    ['input', 'review', 'exceptions', 'output', 'templates'].map((name) => path.join(base, name))
  );
  const applied = applyBaseDirectory(configured, base, (dir) => present.has(dir));
  assert.equal(applied.templatesFromBase, false);
  assert.equal(applied.templates, TEMPLATE_DIR);
  assert.equal(applied.processed, path.join(base, 'output'));
});

test('config.json paths fill an empty exceptions directory from the intake parent', () => {
  const parsed = configuredPaths({
    intake: configured.intake,
    review: configured.review,
    processed: configured.processed,
    templates: configured.templates
  });
  assert.equal(parsed.exceptions, configured.exceptions);
  assert.equal(parsed.templates, TEMPLATE_DIR);
  assert.equal(parsed.baseDirectory, '');
});
