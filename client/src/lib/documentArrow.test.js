import assert from 'node:assert/strict';
import test from 'node:test';
import { documentArrow } from './documentArrow.js';

const open = { selected: true, folder: 'review', shortcutsOpen: false };

test('up and down move the highlighted row instead of scrolling the queue', () => {
  assert.equal(documentArrow({ key: 'ArrowUp', target: { tagName: 'A' } }, open), 'prev');
  assert.equal(documentArrow({ key: 'ArrowDown', target: { tagName: 'TR' } }, open), 'next');
  assert.equal(documentArrow({ key: 'ArrowDown' }, open), 'next');
  assert.equal(documentArrow({ key: 'ArrowLeft' }, open), '');
  assert.equal(documentArrow({ key: 'ArrowDown', ctrlKey: true }, open), '');
  assert.equal(documentArrow({ key: 'ArrowDown', shiftKey: true }, open), '');
  assert.equal(documentArrow({ key: 'ArrowDown' }, { ...open, selected: false }), '');
  assert.equal(documentArrow({ key: 'ArrowDown' }, { ...open, folder: 'templates' }), '');
  assert.equal(documentArrow({ key: 'ArrowDown' }, { ...open, shortcutsOpen: true }), '');
});

test('plain arrows stay in a field or on a resize handle', () => {
  const field = { tagName: 'INPUT', getAttribute: (name) => (name === 'type' ? 'text' : null) };
  const box = { tagName: 'INPUT', getAttribute: () => 'checkbox' };
  const handle = { tagName: 'DIV', getAttribute: (name) => (name === 'role' ? 'slider' : null) };
  assert.equal(documentArrow({ key: 'ArrowDown', target: field }, open), '');
  assert.equal(documentArrow({ key: 'ArrowUp', altKey: true, target: field }, open), 'prev');
  assert.equal(documentArrow({ key: 'ArrowDown', target: box }, open), 'next');
  assert.equal(documentArrow({ key: 'ArrowUp', target: handle }, open), '');
  assert.equal(documentArrow({ key: 'ArrowDown', target: { tagName: 'SELECT' } }, open), '');
  assert.equal(documentArrow({ key: 'ArrowDown', target: { tagName: 'TEXTAREA' } }, open), '');
});
