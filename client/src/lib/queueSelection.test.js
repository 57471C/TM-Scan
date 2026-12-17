import assert from 'node:assert/strict';
import test from 'node:test';
import { get } from 'svelte/store';
import {
  captureScrollTop,
  filenamesIn,
  queueSelections,
  rememberSelection,
  restoreScrollTop,
  retainFilenames
} from './queueSelection.js';

test('a reloaded list keeps ticks for filenames that are still present', () => {
  const selected = ['a.pdf', 'gone.pdf', 'b.pdf'];
  assert.deepEqual(retainFilenames(selected, ['b.pdf', 'c.pdf', 'a.pdf']), ['a.pdf', 'b.pdf']);
  assert.deepEqual(retainFilenames(selected, []), []);
  assert.deepEqual(retainFilenames(null, ['a.pdf']), []);
  assert.deepEqual(retainFilenames(['a.pdf'], null), []);
});

test('each folder keeps its own checked filenames', () => {
  queueSelections.set({});
  queueSelections.update((current) => rememberSelection(current, 'review', ['one.pdf', 'two.pdf']));
  queueSelections.update((current) => rememberSelection(current, 'exceptions', ['lost.pdf']));
  const stored = get(queueSelections);
  assert.deepEqual(filenamesIn(stored, 'review'), ['one.pdf', 'two.pdf']);
  assert.deepEqual(filenamesIn(stored, 'exceptions'), ['lost.pdf']);
  assert.deepEqual(filenamesIn(stored, 'processed'), []);
  const kept = retainFilenames(filenamesIn(stored, 'review'), ['two.pdf']);
  queueSelections.update((current) => rememberSelection(current, 'review', kept));
  assert.deepEqual(filenamesIn(get(queueSelections), 'review'), ['two.pdf']);
  assert.deepEqual(filenamesIn(get(queueSelections), 'exceptions'), ['lost.pdf']);
  queueSelections.set({});
});

test('scroll capture and restore put the table back', () => {
  assert.equal(captureScrollTop(null), 0);
  assert.equal(captureScrollTop({ scrollTop: -4 }), 0);
  assert.equal(captureScrollTop({ scrollTop: 180 }), 180);

  /** @type {Array<() => void>} */
  const frames = [];
  const previousFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => {
    frames.push(fn);
    return 1;
  };
  const element = { scrollTop: 0, style: { scrollSnapType: '' } };
  restoreScrollTop(element, 240);
  assert.equal(element.scrollTop, 240);
  assert.equal(element.style.scrollSnapType, 'none');
  assert.equal(frames.length, 1);
  frames[0]();
  assert.equal(element.scrollTop, 240);
  assert.equal(element.style.scrollSnapType, '');
  restoreScrollTop(null, 10);
  restoreScrollTop(element, Number.NaN);
  assert.equal(element.scrollTop, 240);
  globalThis.requestAnimationFrame = previousFrame;
});
