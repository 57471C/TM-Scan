import assert from 'node:assert/strict';
import test from 'node:test';
import { containedJoin, resolveOutputPath, sidecarPath } from './paths.js';

test('contained paths cannot leave the share folder', () => {
  const root = '/mnt/k_drive/Temp/TM-Scan';
  assert.equal(containedJoin(root, 'review', '0626_001 Signed.pdf'), `${root}/review/0626_001 Signed.pdf`);
  assert.equal(containedJoin(root, 'review', '../processed/x.pdf'), null);
  assert.equal(containedJoin(root, 'secret', 'x.pdf'), null);
  assert.equal(sidecarPath(`${root}/review/File.PDF`), `${root}/review/File.json`);
});

test('template csv paths resolve from the templates directory', () => {
  const templates = '/mnt/k_drive/Temp/TM-Scan/templates';
  assert.equal(resolveOutputPath('../processed/swp.csv', templates), '/mnt/k_drive/Temp/TM-Scan/processed/swp.csv');
  assert.equal(resolveOutputPath('/var/out/swp.csv', templates), '/var/out/swp.csv');
  assert.equal(resolveOutputPath('   ', templates), null);
});
