import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  ADMIN_OPS,
  chooseClientPort,
  passwordMatches,
  repoRoot,
  runAdminOp,
  scriptPath
} from './admin.js';

const exec = promisify(execFile);
const root = repoRoot();

async function serverPids() {
  const found = [];
  const entries = await readdir('/proc');
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const exe = await readlink(`/proc/${name}/exe`);
      if (exe.startsWith('/home/terry/TM-Scan/server/target/') && exe.endsWith('/tm-scan')) found.push(name);
    } catch {
      continue;
    }
  }
  return found.sort();
}

async function clientPids() {
  const found = [];
  const entries = await readdir('/proc');
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let cmd = '';
    try {
      cmd = await readFile(`/proc/${name}/cmdline`);
    } catch {
      continue;
    }
    const text = cmd.toString().replaceAll('\0', ' ');
    if (text.includes('/home/terry/TM-Scan/client/node_modules/.bin/vite')) found.push(name);
  }
  return found.sort();
}

test('admin password is the hard-coded value and nothing nearby', () => {
  assert.equal(passwordMatches('admin'), true);
  assert.equal(passwordMatches('Admin'), false);
  assert.equal(passwordMatches('admin '), false);
  assert.equal(passwordMatches(''), false);
});

test('admin actions only map onto the known scripts', () => {
  assert.equal(path.basename(scriptPath('restart-client')), 'restart-client.sh');
  assert.equal(path.dirname(scriptPath('stop-server')), path.join(root, 'scripts'));
  assert.deepEqual(ADMIN_OPS.includes('stop-server'), true);
  assert.throws(() => scriptPath('stop-server;rm'), /Unknown admin action/);
  assert.throws(() => scriptPath('../stop-server'), /Unknown admin action/);
});

test('vite port choice stays off 8080', () => {
  assert.equal(chooseClientPort(() => true), 5173);
  assert.equal(
    chooseClientPort((port) => port !== 5173),
    5174
  );
  assert.throws(() => chooseClientPort(() => true, 8080), /8080/);
  assert.equal(
    chooseClientPort((port) => port >= 5176),
    5176
  );
});

test('a process that exits during the scan does not print a cmdline error', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const result = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     read_cmdline /tmp/tm-scan-missing-cmdline-$$
     client_pids >/dev/null`
  ]);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, '');
});

test('shell port choice refuses 8080 and prefers 5173', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const preferred = await exec('bash', [
    '-c',
    `source ${JSON.stringify(lib)}; port_listening() { return 1; }; choose_client_port`
  ]);
  assert.equal(preferred.stdout.trim(), '5173');

  const next = await exec('bash', [
    '-c',
    `source ${JSON.stringify(lib)}; port_listening() { [[ "$1" == 5173 ]]; }; choose_client_port`
  ]);
  assert.equal(next.stdout.trim(), '5174');

  const refused = await exec('bash', [
    '-c',
    `source ${JSON.stringify(lib)}; choose_client_port 8080`
  ]).then(
    () => ({ code: 0, stderr: '' }),
    (error) => error
  );
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /8080/);
});

test('dry-run buttons call the scripts and leave the live processes alone', async () => {
  const serverBefore = await serverPids();
  const clientBefore = await clientPids();
  const logDir = await mkdtemp(path.join(tmpdir(), 'tm-scan-admin-'));
  const env = {
    ...process.env,
    TM_SCAN_DRY_RUN: '1',
    TM_SCAN_RESTART_DELAY: '0',
    TM_SCAN_LOG_DIR: logDir
  };

  const stopped = await runAdminOp('stop-server', env);
  assert.match(stopped.output, /stop-server:/);
  if (serverBefore.length) assert.match(stopped.output, /dry-run/);
  const stoppedClient = await runAdminOp('stop-client', env);
  assert.match(stoppedClient.output, /stop-client: scheduled/);
  assert.match(stoppedClient.output, /npm run dev -- --host/);
  const built = await runAdminOp('build-client', env);
  assert.match(built.output, /build-client: dry-run npm run build/);
  const restarted = await runAdminOp('restart-server', env);
  assert.match(restarted.output, /stop-server:/);
  assert.match(restarted.output, /start-server:/);
  const scheduled = await runAdminOp('restart-client', env);
  assert.match(scheduled.output, /restart-client: scheduled/);
  assert.match(scheduled.output, /npm run dev -- --host/);
  assert.doesNotMatch(scheduled.output, /8080/);

  const deadline = Date.now() + 4000;
  let log = '';
  while (Date.now() < deadline) {
    try {
      log = await readFile(path.join(logDir, 'admin.log'), 'utf8');
    } catch {
      log = '';
    }
    const clientNoted = clientBefore.length ? log.includes('stop-client: dry-run') : log.includes('stop-client:');
    if (clientNoted && log.includes('start-client:') && log.includes('--host')) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(log, /--host/);
  assert.match(log, /--strictPort/);
  assert.doesNotMatch(log, /8080/);

  assert.deepEqual(await serverPids(), serverBefore);
  assert.deepEqual(await clientPids(), clientBefore);
});
