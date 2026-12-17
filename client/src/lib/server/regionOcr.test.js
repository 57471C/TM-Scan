import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { parseRegion, readRegionText } from './regionOcr.js';

test('a region crop must be a real page rectangle', () => {
  assert.deepEqual(parseRegion({ page: 2, x: 10.2, y: 20.6, w: 30.2, h: 40.4 }), {
    page: 2,
    x: 10,
    y: 21,
    w: 30,
    h: 40
  });
  assert.equal(parseRegion({ page: 0, x: 1, y: 1, w: 10, h: 10 }), null);
  assert.equal(parseRegion({ page: 1, x: -1, y: 1, w: 10, h: 10 }), null);
  assert.equal(parseRegion({ page: 1, x: 1, y: 1, w: 1, h: 10 }), null);
  assert.equal(parseRegion({ page: 1.5, x: 1, y: 1, w: 10, h: 10 }), null);
});

test('region OCR crops that page and returns one line of text', async () => {
  /** @type {string[]} */
  const commands = [];
  const text = await readRegionText(
    '/mnt/fh/Review/page.pdf',
    { page: 3, x: 12, y: 40, w: 80, h: 20 },
    async (command, args) => {
      commands.push(`${command} ${args.join(' ')}`);
      if (command === 'tesseract') {
        await writeFile(`${args[1]}.txt`, '  Staff   4130 \n');
      }
      return { stdout: '', stderr: '' };
    }
  );
  assert.equal(text, 'Staff 4130');
  assert.match(commands[0], /^pdftoppm /);
  assert.match(commands[0], /-f 3 -l 3/);
  assert.match(commands[0], /-r 300 -x 12 -y 40 -W 80 -H 20/);
  assert.match(commands[0], /\/mnt\/fh\/Review\/page\.pdf /);
  assert.match(commands[1], /^tesseract /);
  assert.match(commands[1], /--psm 6 txt$/);
});
