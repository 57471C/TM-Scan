import assert from 'node:assert/strict';
import test from 'node:test';
import { marqueeToPixels, textInMarquee, wordsInMarquee } from './fieldCapture.js';

const staff = { text: 'Staff', left: 10, top: 20, width: 8, height: 2 };
const number = { text: '4130', left: 20, top: 20.2, width: 6, height: 2 };
const below = { text: 'Doc', left: 10, top: 30, width: 5, height: 2 };

test('a marquee reads overlapping text in reading order and skips the rest', () => {
  const marquee = { left: 9, top: 19, width: 20, height: 4 };
  assert.equal(textInMarquee([below, number, staff], marquee), 'Staff 4130');
  assert.equal(textInMarquee([staff, number, below], { left: 0, top: 0, width: 1, height: 1 }), '');
  assert.equal(textInMarquee([{ text: '  SWPD:  ', left: 10, top: 20, width: 12, height: 2 }], marquee), 'SWPD:');
});

test('word boxes under the marquee are used and other pages are not', () => {
  const words = [
    { text: 'SWPD', x: 100, y: 200, w: 40, h: 20, page: 1 },
    { text: '20261214', x: 150, y: 200, w: 80, h: 20, page: 1 },
    { text: 'other', x: 100, y: 200, w: 40, h: 20, page: 2 }
  ];
  const marquee = { left: 8, top: 18, width: 20, height: 6 };
  assert.equal(wordsInMarquee(words, 1, marquee, 1000, 1000), 'SWPD 20261214');
  assert.equal(wordsInMarquee(words, 2, { left: 0, top: 0, width: 5, height: 5 }, 1000, 1000), '');
});

test('a marquee becomes a 300 DPI crop and a tiny one is ignored', () => {
  assert.deepEqual(marqueeToPixels({ left: 10, top: 20, width: 30, height: 40 }, 1000, 500), {
    x: 100,
    y: 100,
    w: 300,
    h: 200
  });
  assert.equal(marqueeToPixels({ left: 10, top: 10, width: 0.05, height: 0.05 }, 1000, 1000), null);
  assert.equal(marqueeToPixels({ left: 99, top: 99, width: 5, height: 5 }, 1000, 1000).x, 990);
});
