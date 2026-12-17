import assert from 'node:assert/strict';
import test from 'node:test';
import { fieldStyle, matchBoxes, matchOcrBoxes, needlesFromFields, placeholderBox, textLayerBoxes, whenTextLayerRendered } from './highlight.js';

const viewport = {
  scale: 1,
  width: 300,
  height: 400,
  convertToViewportRectangle(rect) {
    const [x1, y1, x2, y2] = rect;
    const scale = 1;
    return [x1 * scale, 400 - y2 * scale, x2 * scale, 400 - y1 * scale];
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

test('the smallest text item that contains the value is boxed at its own bounds', () => {
  const boxes = matchBoxes(
    [
      { str: 'SWPD: 20261012', transform: [12, 0, 0, 12, 20, 40], width: 140, height: 12 },
      { str: '20261012', transform: [12, 0, 0, 12, 80, 40], width: 64, height: 12 }
    ],
    viewport,
    [{ name: 'swpd', anchor: 'SWPD:', value: '20261012' }]
  );
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].label, 'swpd:value');
  assert.equal(boxes[0].placeholder, false);
  assert.equal(boxes[0].fill, fieldStyle('swpd').fill);
  assert.ok(Math.abs(boxes[0].left - (80 / 300) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].width - (64 / 300) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].top - ((400 - (40 + 12)) / 400) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].height - (12 / 400) * 100) < 0.01);
  assert.ok(boxes[0].width < 30);
  assert.ok(boxes[0].height < 5);
});

test('a short value uses the item nearest the anchor, not a smaller copy elsewhere', () => {
  const boxes = matchBoxes(
    [
      { str: 'DoclD', transform: [-24, 0, 0, -24, 474.96, 580.08], width: 65.33, height: 24 },
      { str: '32', transform: [-14.5, 0, 0, -14.5, 378.2, 579.8], width: 16.1, height: 14.5 },
      { str: '32', transform: [-8, 0, 0, -8, 299.8, 821.8], width: 8.9, height: 8 }
    ],
    rotatedViewport(),
    [{ name: 'doc_id', anchor: 'DoclD', value: '32' }]
  );
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].fill, 'rgba(134, 239, 172, 0.45)');
  const stickerLeft = ((595.2 - 378.2) / 595.2) * 100;
  const headerLeft = ((595.2 - 299.8) / 595.2) * 100;
  assert.ok(Math.abs(boxes[0].left - stickerLeft) < 0.2);
  assert.ok(Math.abs(boxes[0].left - headerLeft) > 5);
  assert.ok(Math.abs(boxes[0].width - (16.1 / 595.2) * 100) < 0.2);
});

test('rotated sticker text follows the text matrix onto the canvas', () => {
  const boxes = matchBoxes(
    [
      { str: 'SWPD:', transform: [-24, 0, 0, -24, 534.24, 558], width: 78.67, height: 24 },
      { str: '20261012', transform: [-16, 0, 0, -16, 431.52, 558.48], width: 71.17, height: 16 },
      { str: '1426', transform: [-18, 0, 0, -18, 521.28, 580.32], width: 40.03, height: 18 },
      { str: 'DoclD', transform: [-24, 0, 0, -24, 474.96, 580.08], width: 65.33, height: 24 },
      { str: '32', transform: [-14.5, 0, 0, -14.5, 378.2, 579.8], width: 16.1, height: 14.5 }
    ],
    rotatedViewport(),
    [
      { name: 'swpd', anchor: 'SWPD:', value: '20261012' },
      { name: 'staff_id', anchor: 'SWPD:', value: '1426' },
      { name: 'doc_id', anchor: 'DoclD', value: '32' }
    ]
  );
  const byField = Object.fromEntries(boxes.map((box) => [box.field, box]));
  assert.deepEqual(Object.keys(byField).sort(), ['doc_id', 'staff_id', 'swpd']);
  assert.equal(byField.swpd.fill, 'rgba(250, 204, 21, 0.4)');
  assert.equal(byField.staff_id.fill, 'rgba(147, 197, 253, 0.45)');
  assert.equal(byField.doc_id.fill, 'rgba(134, 239, 172, 0.45)');
  assert.ok(Math.abs(byField.swpd.left - ((595.2 - 431.52) / 595.2) * 100) < 0.2);
  assert.ok(Math.abs(byField.swpd.width - (71.17 / 595.2) * 100) < 0.2);
  assert.ok(Math.abs(byField.swpd.top - (542.48 / 841.68) * 100) < 0.2);
  assert.ok(Math.abs(byField.staff_id.left - ((595.2 - 521.28) / 595.2) * 100) < 0.2);
  assert.ok(byField.swpd.width < 15);
});

test('viewport scale moves the box when the canvas size stays fixed', () => {
  const item = { str: '20261012', transform: [10, 0, 0, 10, 30, 50], width: 40, height: 10 };
  const fields = [{ name: 'swpd', anchor: 'SWPD:', value: '20261012' }];
  const boxes = matchBoxes([item], { scale: 2, width: 300, height: 400 }, fields);
  assert.ok(Math.abs(boxes[0].left - ((30 * 2) / 300) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].top - ((400 - (50 + 10) * 2) / 400) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].width - ((40 * 2) / 300) * 100) < 0.01);
  assert.ok(Math.abs(boxes[0].height - ((10 * 2) / 400) * 100) < 0.01);
});

test('a value split across items is not stretched into one box', () => {
  const boxes = matchBoxes(
    [
      { str: 'SW', transform: [12, 0, 0, 12, 20, 40], width: 20, height: 12 },
      { str: 'PD:', transform: [12, 0, 0, 12, 40, 40], width: 28, height: 12 }
    ],
    viewport,
    [{ name: 'swpd', anchor: 'SWPD:', value: null }]
  );
  assert.deepEqual(boxes, []);
});

test('missing text keeps the bottom-left placeholder', () => {
  assert.deepEqual(matchBoxes([], viewport, [{ name: 'swpd', anchor: 'SWPD:', value: '1' }]), []);
  const box = placeholderBox();
  assert.equal(box.placeholder, true);
  assert.ok(box.top >= 70);
  assert.ok(box.left < 20);
  assert.match(box.fill, /^rgba\(/);
});

test('text layer boxes keep each item for a later marquee', () => {
  const boxes = textLayerBoxes(
    [
      { str: '  ', transform: [12, 0, 0, 12, 10, 40], width: 8, height: 12 },
      { str: '4130', transform: [12, 0, 0, 12, 80, 40], width: 64, height: 12 }
    ],
    viewport
  );
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].text, '4130');
  assert.ok(Math.abs(boxes[0].left - (80 / 300) * 100) < 0.01);
  assert.ok(boxes[0].width > 0);
  assert.ok(boxes[0].height > 0);
});

test('ocr word boxes scale onto the page and keep the sticker number', () => {
  const pageW = 595.2;
  const pageH = 841.44;
  const scale = 0.8;
  const viewport = { scale, width: pageW * scale, height: pageH * scale };
  const imageW = pageW * (300 / 72);
  const imageH = pageH * (300 / 72);
  const boxes = matchOcrBoxes(
    [
      { text: 'SWPD:', x: 309, y: 2520, w: 183, h: 67, page: 1 },
      { text: '20260820', x: 738, y: 2523, w: 292, h: 48, page: 1 },
      { text: '20260820', x: 40, y: 80, w: 80, h: 20, page: 1 },
      { text: '4130', x: 354, y: 2616, w: 146, h: 49, page: 1 },
      { text: 'DocID', x: 560, y: 2616, w: 177, h: 48, page: 1 },
      { text: '97', x: 760, y: 2616, w: 40, h: 40, page: 2 }
    ],
    viewport,
    [
      { name: 'swpd', anchor: 'SWPD:', value: '20260820' },
      { name: 'staff_id', anchor: 'SWPD:', value: '4130' },
      { name: 'doc_id', anchor: 'DocID', value: null }
    ],
    1
  );
  const byField = Object.fromEntries(boxes.map((box) => [box.field, box]));
  assert.deepEqual(Object.keys(byField).sort(), ['staff_id', 'swpd']);
  assert.equal(byField.swpd.fill, 'rgba(250, 204, 21, 0.4)');
  assert.equal(byField.staff_id.fill, 'rgba(147, 197, 253, 0.45)');
  assert.equal(byField.swpd.placeholder, false);
  assert.ok(Math.abs(byField.swpd.left - (738 / imageW) * 100) < 0.01);
  assert.ok(Math.abs(byField.swpd.top - (2523 / imageH) * 100) < 0.01);
  assert.ok(Math.abs(byField.swpd.width - (292 / imageW) * 100) < 0.01);
  assert.ok(Math.abs(byField.swpd.height - (48 / imageH) * 100) < 0.01);
  assert.ok(byField.swpd.width < 15);
  assert.ok(byField.swpd.height < 2);
  assert.ok(Math.abs(byField.staff_id.left - (354 / imageW) * 100) < 0.01);
  assert.deepEqual(matchOcrBoxes([], viewport, [{ name: 'swpd', anchor: 'SWPD:', value: '20260820' }], 1), []);
});

test('AccountsAP highlights only the barcode WORD-NUMBERS label', () => {
  const viewport = { scale: 1, width: 1000, height: 1400 };
  const imageW = 1000 * (300 / 72);
  const imageH = 1400 * (300 / 72);
  const boxes = matchOcrBoxes(
    [
      { text: 'AccountsAP', x: 1172, y: 104, w: 197, h: 29, page: 1 },
      { text: 'coles', x: 188, y: 180, w: 193, h: 61, page: 1 },
      { text: 'COLES-284326056', x: 1121, y: 243, w: 291, h: 33, page: 1 },
      { text: '284326056', x: 2116, y: 226, w: 143, h: 21, page: 1 },
      { text: '284326056', x: 1691, y: 814, w: 177, h: 26, page: 1 },
      { text: 'Coles', x: 166, y: 436, w: 91, h: 28, page: 1 },
      { text: 'BusinessOrders@coles.com.au', x: 294, y: 363, w: 519, h: 37, page: 1 }
    ],
    viewport,
    [
      { name: 'vendor', anchor: 'AccountsAP', value: 'COLES' },
      { name: 'order', anchor: 'AccountsAP', value: '284326056' }
    ],
    1
  );
  assert.equal(boxes.length, 2);
  for (const box of boxes) {
    assert.ok(Math.abs(box.left - (1121 / imageW) * 100) < 0.01);
    assert.ok(Math.abs(box.top - (243 / imageH) * 100) < 0.01);
    assert.ok(Math.abs(box.width - (291 / imageW) * 100) < 0.01);
    assert.ok(Math.abs(box.height - (33 / imageH) * 100) < 0.01);
  }
  assert.deepEqual(boxes.map((box) => box.field).sort(), ['order', 'vendor']);
});

test('drawing waits until textlayerrendered', async () => {
  const target = new EventTarget();
  let release = () => {};
  const renderPromise = new Promise((resolve) => {
    release = resolve;
  });
  let finished = false;
  const pending = whenTextLayerRendered(target, renderPromise).then(() => {
    finished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(finished, false);
  release();
  await pending;
  assert.equal(finished, true);
});

test('an early textlayerrendered event unblocks drawing', async () => {
  const target = new EventTarget();
  let release = () => {};
  const renderPromise = new Promise((resolve) => {
    release = resolve;
  });
  const pending = whenTextLayerRendered(target, renderPromise);
  target.dispatchEvent(new CustomEvent('textlayerrendered'));
  await pending;
  release();
});

function rotatedViewport() {
  const pageWidth = 595.2;
  const pageHeight = 841.68;
  const scale = 0.8;
  return {
    scale,
    width: pageWidth * scale,
    height: pageHeight * scale,
    convertToViewportRectangle(rect) {
      const map = (x, y) => [(pageWidth - x) * scale, y * scale];
      const [x1, y1] = map(rect[0], rect[1]);
      const [x2, y2] = map(rect[2], rect[3]);
      return [x1, y1, x2, y2];
    }
  };
}
