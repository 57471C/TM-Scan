import assert from 'node:assert/strict';
import test from 'node:test';
import { freePairedPdfName, isFileHoldPath, pairedNames, suffixedFileName } from './clashName.js';

test('filehold paths are the /mnt/fh tree only', () => {
  assert.equal(isFileHoldPath('/mnt/fh/OutPut/-Archive'), true);
  assert.equal(isFileHoldPath('/mnt/fh/InPut/Production/Exceptions'), true);
  assert.equal(isFileHoldPath('/mnt/fh'), true);
  assert.equal(isFileHoldPath('/mnt/fh-other/file.pdf'), false);
  assert.equal(isFileHoldPath('/tmp/tm-scan/archive'), false);
  assert.equal(isFileHoldPath('/mnt/k_drive/Temp/TM-Scan/processed'), false);
  assert.equal(isFileHoldPath(''), false);
});

test('suffix is inserted before the extension', () => {
  assert.equal(suffixedFileName('17998158.pdf', 0), '17998158.pdf');
  assert.equal(suffixedFileName('17998158.pdf', 1), '17998158-1.pdf');
  assert.equal(suffixedFileName('17998158.pdf', 2), '17998158-2.pdf');
  assert.equal(suffixedFileName('File.PDF', 1), 'File-1.PDF');
  assert.equal(suffixedFileName('a.b.pdf', 1), 'a.b-1.pdf');
  assert.deepEqual(pairedNames('File.PDF'), ['File.PDF', 'File.json', 'File.csv']);
  assert.deepEqual(pairedNames('17998158-1.pdf'), ['17998158-1.pdf', '17998158-1.json', '17998158-1.csv']);
});

test('the lowest free -N is shared by the pdf, json, and csv', () => {
  assert.equal(freePairedPdfName('17998158.pdf', []), '17998158.pdf');
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.pdf']), '17998158-1.pdf');
  assert.equal(
    freePairedPdfName('17998158.pdf', ['17998158.pdf', '17998158-1.pdf']),
    '17998158-2.pdf'
  );
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.json']), '17998158-1.pdf');
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.csv']), '17998158-1.pdf');
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.PDF']), '17998158-1.pdf');
  assert.equal(
    freePairedPdfName('17998158.pdf', ['17998158.pdf', '17998158-1.json']),
    '17998158-2.pdf'
  );
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.pdf', '17998158-2.pdf']), '17998158-1.pdf');
  assert.equal(freePairedPdfName('17998158.pdf', ['17998158.pdf'], 1), null);
});
