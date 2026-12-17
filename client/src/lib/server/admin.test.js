import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  ADMIN_OPS,
  STATUS_CACHE_MS,
  adminStatus,
  chooseClientPort,
  clearAdminStatusCache,
  repoRoot,
  runAdminOp,
  timeoutFor,
  scriptPath
} from './admin.js';

const exec = promisify(execFile);
const root = repoRoot();

function isServerProcess(exe, cmdline) {
  const base = String(exe || '').replace(/ \(deleted\)$/, '').split('/').pop();
  if (base === 'tm-scan') return true;
  const argv0 = String(cmdline || '').split(' ')[0].split('/').pop();
  return argv0 === 'tm-scan';
}

async function serverPids() {
  const found = [];
  const entries = await readdir('/proc');
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let exe = '';
    let cmdline = '';
    try {
      exe = await readlink(`/proc/${name}/exe`);
    } catch {
      exe = '';
    }
    try {
      cmdline = (await readFile(`/proc/${name}/cmdline`)).toString().replaceAll('\0', ' ');
    } catch {
      cmdline = '';
    }
    if (isServerProcess(exe, cmdline)) found.push(name);
  }
  return found.sort((a, b) => Number(a) - Number(b));
}

function isClientProcess(exe, cmdline, cwd) {
  const cmd = String(cmdline || '');
  const dir = path.join(root, 'client');
  if (cmd.includes('--port 8080') || cmd.includes('--port=8080') || cmd.includes(':8080')) return false;
  if (cmd.includes('/LS-Marker/') || cmd.includes('/LS-Marker ') || String(cwd || '').includes('/LS-Marker') || String(exe || '').includes('/LS-Marker/')) {
    return false;
  }
  const inClient = cwd === dir || String(cwd || '').startsWith(`${dir}${path.sep}`)
    || cmd.includes(`${dir}/`) || cmd.endsWith(dir) || cmd.includes(`${dir} `)
    || String(exe || '').startsWith(`${dir}/`);
  if (!inClient) return false;
  if (cmd.includes('npm run dev')) return true;
  const exeBase = String(exe || '').replace(/ \(deleted\)$/, '').split('/').pop();
  const argv0 = cmd.split(' ')[0].split('/').pop();
  if (exeBase === 'vite' || exeBase === 'vite.js' || argv0 === 'vite' || argv0 === 'vite.js') return true;
  if (cmd.includes('/vite.js') || cmd.includes('/vite/bin/vite') || cmd.includes('/.bin/vite') || cmd.includes('/node_modules/vite/')) {
    return true;
  }
  if ((argv0 === 'sh' || argv0 === 'bash' || argv0 === 'dash') && /(^| )vite( |$)/.test(cmd)) return true;
  return false;
}

async function clientPids() {
  const found = [];
  const entries = await readdir('/proc');
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    let exe = '';
    let cmdline = '';
    let cwd = '';
    try {
      exe = await readlink(`/proc/${name}/exe`);
    } catch {
      exe = '';
    }
    try {
      cmdline = (await readFile(`/proc/${name}/cmdline`)).toString().replaceAll('\0', ' ');
    } catch {
      cmdline = '';
    }
    try {
      cwd = await readlink(`/proc/${name}/cwd`);
    } catch {
      cwd = '';
    }
    if (isClientProcess(exe, cmdline, cwd)) found.push(name);
  }
  return found.sort((a, b) => Number(a) - Number(b));
}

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

test('a tm-scan server matches by executable or command line, including a replaced binary', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const result = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     check() { if is_server_process "$1" "$2"; then printf 'yes %s\\n' "$3"; else printf 'no %s\\n' "$3"; fi; }
     check "/home/terry/TM-Scan/server/target/release/tm-scan" "" live
     check "/home/terry/TM-Scan/server/target/release/tm-scan (deleted)" "" replaced
     check "/tmp/other/tm-scan" "" other-path
     check "" "/home/terry/TM-Scan/server/target/release/tm-scan" cmdline
     check "" "/home/terry/TM-Scan/server/target/debug/tm-scan --flag" cmdline-args
     check "/home/terry/TM-Scan/server/target/debug/deps/tm_scan-abc" "tm_scan-abc" cargo-test
     check "/usr/bin/bash" "bash scripts/stop-server.sh" stop-script
     check "/usr/bin/grep" "grep tm-scan server.log" mention
     check "" "" empty`
  ]);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^yes live$/m);
  assert.match(result.stdout, /^yes replaced$/m);
  assert.match(result.stdout, /^yes other-path$/m);
  assert.match(result.stdout, /^yes cmdline$/m);
  assert.match(result.stdout, /^yes cmdline-args$/m);
  assert.match(result.stdout, /^no cargo-test$/m);
  assert.match(result.stdout, /^no stop-script$/m);
  assert.match(result.stdout, /^no mention$/m);
  assert.match(result.stdout, /^no empty$/m);
});

test('stop waits for the scanner to exit and kills only a process that stays up', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const logDir = await mkdtemp(path.join(tmpdir(), 'tm-scan-stop-'));
  const gone = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     unset TM_SCAN_DRY_RUN
     LOG_DIR=${JSON.stringify(logDir)}
     export TM_SCAN_STOP_GRACE_SECS=2
     server_pids() {
       local n=0
       [[ -f "$LOG_DIR/calls" ]] && n=$(cat "$LOG_DIR/calls")
       n=$((n + 1))
       printf '%s' "$n" > "$LOG_DIR/calls"
       if [[ "$n" -le 2 ]]; then printf '111\\n222\\n'; fi
     }
     kill_pids() { printf '%s\\n' "$1" >> "$LOG_DIR/signals"; cat >/dev/null; }
     sleep() { :; }
     stop_server
     printf 'exit %s\\n' $?
     printf 'signals %s\\n' "$(paste -sd, "$LOG_DIR/signals")"`
  ]);
  assert.match(gone.stdout, /stop-server: stopping pids=111,222/);
  assert.match(gone.stdout, /stop-server: stopped pids=111,222/);
  assert.match(gone.stdout, /exit 0/);
  assert.match(gone.stdout, /signals -TERM/);
  assert.doesNotMatch(gone.stdout, /-KILL/);
  assert.doesNotMatch(gone.stdout, /still running/);

  const stuck = await exec('bash', [
    '-c',
    `set +e
     source ${JSON.stringify(lib)}
     unset TM_SCAN_DRY_RUN
     LOG_DIR=${JSON.stringify(logDir)}
     export TM_SCAN_STOP_GRACE_SECS=1
     : > "$LOG_DIR/signals"
     server_pids() { printf '3530986\\n'; }
     kill_pids() { printf '%s\\n' "$1" >> "$LOG_DIR/signals"; cat >/dev/null; }
     sleep() { :; }
     stop_server
     printf 'exit %s\\n' $?
     printf 'signals %s\\n' "$(paste -sd, "$LOG_DIR/signals")"`
  ]);
  assert.match(stuck.stdout, /stop-server: killed pids=3530986 still running pids=3530986/);
  assert.match(stuck.stdout, /signals -TERM,-KILL/);
  assert.match(stuck.stdout, /exit 1/);
});

test('server stop and restart wait longer than the scanner grace period', () => {
  assert.equal(timeoutFor('stop-server'), 210 * 1000);
  assert.equal(timeoutFor('restart-server'), 210 * 1000);
  assert.ok(timeoutFor('stop-server') > 180 * 1000);
  assert.equal(timeoutFor('stop-client'), 30 * 1000);
  assert.equal(timeoutFor('build-server'), 10 * 60 * 1000);
});

test('a vite dev server matches npm, vite, and this client directory only', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const client = path.join(root, 'client');
  const result = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     check() { if is_client_process "$1" "$2" "$3"; then printf 'yes %s\\n' "$4"; else printf 'no %s\\n' "$4"; fi; }
     check /usr/bin/node "npm run dev --host --port 5173 --strictPort" "$CLIENT_DIR" npm
     check /usr/bin/dash "sh -c vite dev --host --port 5173 --strictPort" "$CLIENT_DIR" shell
     check /usr/bin/node "node $CLIENT_DIR/node_modules/.bin/vite dev --host --port 5173 --strictPort" /tmp vite-bin
     check "/tmp/vite (deleted)" vite "$CLIENT_DIR" replaced
     check /usr/bin/node "npm run dev" /home/terry/TM-Dash other-npm
     check /usr/bin/node "node /home/terry/TM-Dash/node_modules/.bin/vite dev" /home/terry/TM-Dash other-vite
     check /usr/bin/node "npm run preview --host 0.0.0.0 --port 8080" /home/terry/LS-Marker marker
     check /usr/bin/node "npm test" "$CLIENT_DIR" npm-test
     check /usr/bin/node "node --test src/lib/server/admin.test.js" "$CLIENT_DIR" tests
     check /usr/bin/grep "grep vite $CLIENT_DIR/package.json" "$CLIENT_DIR" mention`
  ]);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^yes npm$/m);
  assert.match(result.stdout, /^yes shell$/m);
  assert.match(result.stdout, /^yes vite-bin$/m);
  assert.match(result.stdout, /^yes replaced$/m);
  assert.match(result.stdout, /^no other-npm$/m);
  assert.match(result.stdout, /^no other-vite$/m);
  assert.match(result.stdout, /^no marker$/m);
  assert.match(result.stdout, /^no npm-test$/m);
  assert.match(result.stdout, /^no tests$/m);
  assert.match(result.stdout, /^no mention$/m);
  assert.equal(client.endsWith('/client'), true);
});

test('client stop logs the killed pids and refuses to finish while one remains', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const logDir = await mkdtemp(path.join(tmpdir(), 'tm-scan-stop-client-'));
  const gone = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     unset TM_SCAN_DRY_RUN
     LOG_DIR=${JSON.stringify(logDir)}
     client_pids() {
       local n=0
       [[ -f "$LOG_DIR/calls" ]] && n=$(cat "$LOG_DIR/calls")
       n=$((n + 1))
       printf '%s' "$n" > "$LOG_DIR/calls"
       if [[ "$n" -le 2 ]]; then printf '3018805\\n3018818\\n3018819\\n'; fi
     }
     kill_pids() { cat >/dev/null; }
     sleep() { :; }
     stop_client
     printf 'exit %s\\n' $?`
  ]);
  assert.match(gone.stdout, /stop-client: killed pids=3018805,3018818,3018819/);
  assert.match(gone.stdout, /exit 0/);
  assert.doesNotMatch(gone.stdout, /still running/);

  const stuck = await exec('bash', [
    '-c',
    `set +e
     source ${JSON.stringify(lib)}
     unset TM_SCAN_DRY_RUN
     LOG_DIR=${JSON.stringify(logDir)}
     client_pids() { printf '3018819\\n'; }
     kill_pids() { cat >/dev/null; }
     sleep() { :; }
     stop_client
     printf 'exit %s\\n' $?`
  ]);
  assert.match(stuck.stdout, /stop-client: killed pids=3018819 still running pids=3018819/);
  assert.match(stuck.stdout, /exit 1/);
});

test('pid lookup matches the process scan without walking every process', async () => {
  const lib = path.join(root, 'scripts', 'lib.sh');
  const started = Date.now();
  const listed = await exec('bash', [
    '-c',
    `set -euo pipefail
     source ${JSON.stringify(lib)}
     printf 'SERVER\\n'
     server_pids
     printf 'CLIENT\\n'
     client_pids`
  ]);
  const elapsed = Date.now() - started;
  assert.equal(listed.stderr, '');
  assert.ok(elapsed < 200, `pid lookup took ${elapsed}ms`);
  const clientAt = listed.stdout.indexOf('\nCLIENT\n');
  assert.ok(clientAt > 0);
  const serverLines = listed.stdout.slice('SERVER\n'.length, clientAt).split('\n').filter(Boolean);
  const clientLines = listed.stdout.slice(clientAt + '\nCLIENT\n'.length).split('\n').filter(Boolean);
  assert.deepEqual(serverLines, await serverPids());
  assert.deepEqual(clientLines, await clientPids());
});

test('status.sh keeps the two-line shape and returns quickly', async () => {
  const started = Date.now();
  const result = await exec(path.join(root, 'scripts', 'status.sh'));
  const elapsed = Date.now() - started;
  assert.equal(result.stderr, '');
  assert.match(
    result.stdout,
    /^Rust server (running \(\d+(,\d+)*\)|stopped)\nVite client (running \(\d+(,\d+)*\)|stopped)\n$/
  );
  assert.ok(elapsed < 200, `status.sh took ${elapsed}ms`);
});

test('admin status is reused for a few seconds', async () => {
  clearAdminStatusCache();
  const firstStarted = Date.now();
  const [first, concurrent] = await Promise.all([adminStatus(), adminStatus()]);
  const firstElapsed = Date.now() - firstStarted;
  assert.equal(concurrent, first);
  assert.match(first, /^Rust server (running \(\d+(,\d+)*\)|stopped)\nVite client (running \(\d+(,\d+)*\)|stopped)$/);
  const secondStarted = Date.now();
  const second = await adminStatus();
  const secondElapsed = Date.now() - secondStarted;
  assert.equal(second, first);
  assert.ok(secondElapsed < 40, `cached status took ${secondElapsed}ms after a ${firstElapsed}ms read`);
  assert.ok(STATUS_CACHE_MS >= 3000 && STATUS_CACHE_MS <= 10000);
  clearAdminStatusCache();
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
