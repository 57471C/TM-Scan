import assert from 'node:assert/strict';
import test from 'node:test';

process.env.TM_SCAN_METRICS = 'on';
process.env.TM_SCAN_DATABASE_URL = 'postgresql://tm_scan@127.0.0.1:1/tm_scan';

const { recordStage } = await import('./metrics.js');

test('recordStage resolves when the database is down', async () => {
  const seen = [];
  const original = console.error;
  console.error = (...args) => {
    seen.push(args.map((item) => String(item)).join(' '));
  };
  try {
    await recordStage({
      fromFilename: 'down.pdf',
      filename: 'down.pdf',
      templateId: 'swp',
      status: 'intake',
      at: '2026-12-17T00:00:00.000Z'
    });
  } finally {
    console.error = original;
  }
  assert.equal(seen.length > 0, true);
  assert.equal(seen.some((line) => line.includes('postgresql://')), false);
  assert.equal(seen.some((line) => line.includes('secret')), false);
});
