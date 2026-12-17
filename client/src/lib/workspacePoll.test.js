import assert from 'node:assert/strict';
import test from 'node:test';
import { pollsWorkspace, SERVER_STATUS_POLL_MS, WORKSPACE_POLL_FOLDERS, WORKSPACE_POLL_MS } from './workspacePoll.js';

test('the workspace poll is a few seconds and leaves the server status interval', () => {
  assert.ok(WORKSPACE_POLL_MS >= 1000);
  assert.ok(WORKSPACE_POLL_MS <= 3000);
  assert.equal(SERVER_STATUS_POLL_MS, 15000);
  assert.ok(WORKSPACE_POLL_MS < SERVER_STATUS_POLL_MS);
  assert.deepEqual(WORKSPACE_POLL_FOLDERS, ['intake', 'review', 'exceptions']);
  assert.equal(pollsWorkspace('intake'), true);
  assert.equal(pollsWorkspace('review'), true);
  assert.equal(pollsWorkspace('exceptions'), true);
  assert.equal(pollsWorkspace('processed'), false);
  assert.equal(pollsWorkspace('archive'), false);
  assert.equal(pollsWorkspace('templates'), false);
});
