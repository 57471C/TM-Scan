import assert from 'node:assert/strict';
import test from 'node:test';
import { STATS_REFRESH_MS, statsRefreshDelay, statsUpdatedLabel } from './statsRefresh.js';

const updatedAt = 1_700_000_000_000;

test('stats refresh waits 30 seconds while the page is visible', () => {
  assert.equal(STATS_REFRESH_MS, 30_000);
  assert.equal(statsRefreshDelay({ ok: true, visible: true, updatedAt, now: updatedAt }), 30_000);
  assert.equal(
    statsRefreshDelay({ ok: true, visible: true, updatedAt, now: updatedAt + 10_000 }),
    20_000
  );
  assert.equal(statsRefreshDelay({ ok: true, visible: true, updatedAt, now: updatedAt + 45_000 }), 0);
});

test('stats refresh pauses when the tab is hidden or the last fetch failed', () => {
  assert.equal(statsRefreshDelay({ ok: true, visible: false, updatedAt, now: updatedAt + 45_000 }), null);
  assert.equal(statsRefreshDelay({ ok: false, visible: true, updatedAt, now: updatedAt }), null);
  assert.equal(statsRefreshDelay({ ok: true, visible: true, updatedAt: Number.NaN, now: updatedAt }), null);
});

test('the updated label counts whole seconds', () => {
  assert.equal(statsUpdatedLabel(updatedAt, updatedAt), 'updated 0s ago');
  assert.equal(statsUpdatedLabel(updatedAt, updatedAt + 12_900), 'updated 12s ago');
});
