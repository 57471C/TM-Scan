import assert from 'node:assert/strict';
import test from 'node:test';
import { get } from 'svelte/store';
import {
  captureScrollTop,
  filenamesIn,
  queueSelections,
  rememberSelection,
  restoreScrollTop,
  retainFilenames,
  targetRowScrollTop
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

/**
 * @param {{ top: number, height: number }} rect
 * @param {{ scrollTop?: number, scrollHeight?: number, clientHeight?: number }} [metrics]
 */
function scrollBox(rect, metrics = {}) {
  const height = rect.height;
  return {
    scrollTop: metrics.scrollTop ?? 0,
    scrollHeight: metrics.scrollHeight ?? 4000,
    clientHeight: metrics.clientHeight ?? 400,
    getBoundingClientRect() {
      return { top: rect.top, bottom: rect.top + height, height };
    }
  };
}

test('targetRowScrollTop leaves a visible row and a non-scrolling list alone', () => {
  const header = 32;
  const container = scrollBox({ top: 10, height: 400 }, { scrollTop: 80, scrollHeight: 2400, clientHeight: 400 });
  const visibleTop = 10 + header;
  const visibleBottom = 10 + 400;
  assert.equal(targetRowScrollTop(container, scrollBox({ top: visibleTop, height: 36 }), header), null);
  assert.equal(targetRowScrollTop(container, scrollBox({ top: visibleBottom - 36, height: 36 }), header), null);
  assert.equal(targetRowScrollTop(container, scrollBox({ top: 80, height: 36 }), header), null);
  assert.equal(targetRowScrollTop(null, scrollBox({ top: 0, height: 36 })), null);
  assert.equal(targetRowScrollTop(container, null), null);

  const locked = scrollBox({ top: 0, height: 400 }, { scrollTop: 0, scrollHeight: 400, clientHeight: 400 });
  assert.equal(targetRowScrollTop(locked, scrollBox({ top: 900, height: 36 }), header), null);
  const shorter = scrollBox({ top: 0, height: 400 }, { scrollTop: 0, scrollHeight: 200, clientHeight: 400 });
  assert.equal(targetRowScrollTop(shorter, scrollBox({ top: 900, height: 36 }), header), null);
});

test('targetRowScrollTop centers a row below the sticky header on a row boundary', () => {
  const header = 32;
  const rowHeight = 36;
  const clientHeight = 200;
  const container = scrollBox({ top: 0, height: clientHeight }, { scrollTop: 0, scrollHeight: 4000, clientHeight });
  const rowTop = 800;
  const top = targetRowScrollTop(container, scrollBox({ top: rowTop, height: rowHeight }), header);
  assert.equal(typeof top, 'number');
  assert.ok(top > 0);
  assert.equal(top % rowHeight, 0);
  const nextRowTop = rowTop - top;
  const ideal = header + (clientHeight - header - rowHeight) / 2;
  assert.ok(Math.abs(nextRowTop - ideal) <= rowHeight / 2);
  assert.ok(nextRowTop >= header);
  assert.ok(nextRowTop + rowHeight <= clientHeight);

  const hiddenHeader = 40;
  const hiddenScroll = 400;
  const hiddenContainerTop = 100;
  const hiddenClient = 400;
  const hiddenRowTop = 110;
  const hidden = scrollBox(
    { top: hiddenContainerTop, height: hiddenClient },
    { scrollTop: hiddenScroll, scrollHeight: 3000, clientHeight: hiddenClient }
  );
  const hiddenTop = targetRowScrollTop(hidden, scrollBox({ top: hiddenRowTop, height: hiddenHeader }), hiddenHeader);
  assert.equal(typeof hiddenTop, 'number');
  assert.equal(hiddenTop % hiddenHeader, 0);
  const hiddenContentTop = hiddenScroll + (hiddenRowTop - hiddenContainerTop);
  const hiddenNext = hiddenContainerTop + hiddenContentTop - hiddenTop;
  const hiddenIdeal = hiddenContainerTop + hiddenHeader + (hiddenClient - hiddenHeader - hiddenHeader) / 2;
  assert.ok(hiddenNext >= hiddenContainerTop + hiddenHeader);
  assert.ok(Math.abs(hiddenNext - hiddenIdeal) <= hiddenHeader / 2);
});

test('targetRowScrollTop clamps to the top and bottom of the scroll range', () => {
  const header = 32;
  const rowHeight = 36;
  const covered = scrollBox({ top: 0, height: 300 }, { scrollTop: 0, scrollHeight: 2000, clientHeight: 300 });
  assert.equal(targetRowScrollTop(covered, scrollBox({ top: 0, height: rowHeight }), header), 0);

  const clientHeight = 180;
  const scrollHeight = 500;
  const maxScroll = scrollHeight - clientHeight;
  const farHeader = 20;
  const far = scrollBox({ top: 0, height: clientHeight }, { scrollTop: 0, scrollHeight, clientHeight });
  const farRowTop = 2000;
  const raw = farRowTop - farHeader - (clientHeight - farHeader - rowHeight) / 2;
  assert.ok(raw > maxScroll);
  assert.equal(targetRowScrollTop(far, scrollBox({ top: farRowTop, height: rowHeight }), farHeader), maxScroll);

  const nearMax = scrollBox({ top: 0, height: 200 }, { scrollTop: 0, scrollHeight: 300, clientHeight: 200 });
  const alignedPastEnd = targetRowScrollTop(nearMax, scrollBox({ top: 200, height: 40 }), 0);
  assert.equal(alignedPastEnd, 100);
});
