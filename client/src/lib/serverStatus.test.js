import assert from 'node:assert/strict';
import test from 'node:test';
import { adminButtonEnabled, adminButtonTitle, rustServerState, viteClientState } from './serverStatus.js';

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

test('vite build stays disabled until the dev server is stopped', () => {
  const running = viteClientState('Rust server running (1)\nVite client running (2)\n');
  const stopped = viteClientState('Rust server stopped\nVite client stopped\n');
  assert.equal(running.running, true);
  assert.equal(stopped.running, false);
  assert.equal(viteClientState('').known, false);

  const up = { pending: '', serverRunning: true, clientRunning: true, clientKnown: true };
  assert.equal(adminButtonEnabled({ ...up, id: 'stop-client' }), true);
  assert.equal(adminButtonEnabled({ ...up, id: 'build-client' }), false);
  assert.equal(adminButtonEnabled({ ...up, id: 'restart-client' }), true);
  assert.equal(adminButtonTitle({ ...up, id: 'build-client' }), 'Stop the Vite client before building');

  const down = { pending: '', serverRunning: false, clientRunning: false, clientKnown: true };
  assert.equal(adminButtonEnabled({ ...down, id: 'stop-client' }), false);
  assert.equal(adminButtonEnabled({ ...down, id: 'build-client' }), true);
  assert.equal(adminButtonEnabled({ ...down, id: 'stop-server' }), false);
  assert.equal(adminButtonEnabled({ ...down, id: 'build-server' }), true);

  const busy = { ...up, pending: 'stop-client' };
  assert.equal(adminButtonEnabled({ ...busy, id: 'build-client' }), false);
  assert.equal(adminButtonEnabled({ ...busy, id: 'restart-server' }), false);
  assert.equal(adminButtonTitle({ ...busy, id: 'restart-server' }), 'Wait for the current action to finish');
});
