import assert from 'node:assert/strict';
import test from 'node:test';
import { rustServerState } from './serverStatus.js';

test('the server button is green only while the Rust watcher is running', () => {
  assert.deepEqual(rustServerState('Rust server running (826706)\nVite client running (474415)\n'), {
    running: true,
    detail: 'Rust server running (826706)'
  });
  assert.deepEqual(rustServerState('Rust server stopped\nVite client stopped\n'), {
    running: false,
    detail: 'Rust server stopped'
  });
  assert.equal(rustServerState('Vite client running (474415)').running, false);
  assert.equal(rustServerState('').detail, 'Rust server status unknown');
});
