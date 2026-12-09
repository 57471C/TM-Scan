import assert from 'node:assert/strict';
import test from 'node:test';
import { matchBoxes, needlesFromFields, placeholderBox } from './highlight.js';

const viewport = {
  width: 300,
  height: 400,
  convertToViewportRectangle(rect) {
    const [x1, y1, x2, y2] = rect;
    return [x1, 400 - y2, x2, 400 - y1];
  }
};

test('needles come from anchors and extracted values', () => {
  assert.deepEqual(
    needlesFromFields([
      { name: 'swpd', anchor: 'SWPD:', value: '20261012' },
      { name: 'doc_id', anchor: 'DocID', value: '32' },
      { name: 'staff_id', anchor: ' ', value: null }
    ]).map((needle) => needle.text),
    ['SWPD:', '20261012', 'DocID', '32']
  );
});

test('matched sticker text is boxed from the text-layer position', () => {
  const boxes = matchBoxes(
    [
      {
        str: 'SWPD: 20261012',
        transform: [12, 0, 0, 12, 20, 40],
        width: 112,
        height: 12
      }
    ],
    viewport,
    [{ name: 'swpd', anchor: 'SWPD:', value: '20261012' }]
  );
  assert.equal(boxes.length, 2);
  assert.equal(boxes.every((box) => box.placeholder === false), true);
  assert.ok(boxes.every((box) => box.top > 70), 'sticker text sits toward the bottom of the page');
  assert.ok(boxes[0].left < boxes[1].left);
  assert.ok(boxes[0].width < 30);
});

test('a match split across text items still produces a box', () => {
  const boxes = matchBoxes(
    [
      { str: 'SW', transform: [12, 0, 0, 12, 20, 40], width: 20, height: 12 },
      { str: 'PD:', transform: [12, 0, 0, 12, 40, 40], width: 28, height: 12 }
    ],
    viewport,
    [{ name: 'swpd', anchor: 'SWPD:', value: null }]
  );
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].label, 'swpd:anchor');
  assert.ok(boxes[0].width > 8);
});

test('missing text keeps the bottom-left placeholder', () => {
  assert.deepEqual(matchBoxes([], viewport, [{ name: 'swpd', anchor: 'SWPD:', value: '1' }]), []);
  const box = placeholderBox();
  assert.equal(box.placeholder, true);
  assert.ok(box.top >= 70);
  assert.ok(box.left < 20);
});
