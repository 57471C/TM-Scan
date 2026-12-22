import assert from 'node:assert/strict';
import test from 'node:test';
import { applyForceResult, beginForceSend, forceProgressLabel } from './forceSelection.js';

test('starting a force send unticks the chosen files and marks them sending', () => {
  const started = beginForceSend(['a.pdf', 'b.pdf', 'c.pdf'], ['b.pdf', 'a.pdf']);
  assert.deepEqual(started.checked, ['c.pdf']);
  assert.deepEqual(started.sending, ['b.pdf', 'a.pdf']);
  assert.deepEqual(beginForceSend(['a.pdf'], []), { checked: ['a.pdf'], sending: [] });
  assert.deepEqual(beginForceSend(['a.pdf'], ['missing.pdf']), { checked: ['a.pdf'], sending: [] });
});

test('a failed force send puts only the failed files back', () => {
  const done = applyForceResult(['c.pdf'], ['a.pdf', 'b.pdf'], ['a.pdf'], ['b.pdf']);
  assert.deepEqual(done.checked, ['c.pdf', 'b.pdf']);
  assert.deepEqual(done.sending, []);
  assert.deepEqual(done.failed, ['b.pdf']);
});

test('a refused batch restores every tick and clears the sending status', () => {
  const done = applyForceResult([], ['a.pdf', 'b.pdf'], [], ['a.pdf', 'b.pdf']);
  assert.deepEqual(done.checked, ['a.pdf', 'b.pdf']);
  assert.deepEqual(done.sending, []);
});

test('the progress label counts the documents still sending', () => {
  assert.equal(forceProgressLabel(0), '');
  assert.equal(forceProgressLabel(1), 'Sending 1 document to FileHold…');
  assert.equal(forceProgressLabel(3), 'Sending 3 documents to FileHold…');
});
