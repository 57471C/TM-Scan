import { spawn } from 'node:child_process';
import { access, appendFile, constants, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORBIDDEN_PORT = 8080;
export const PREFERRED_CLIENT_PORT = 5173;

export const ADMIN_OPS = [
  'stop-server',
  'build-server',
  'restart-server',
  'stop-client',
  'build-client',
  'restart-client'
];

const DETACHED = new Set(['stop-client', 'restart-client']);

export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
}

export function scriptPath(op, root = repoRoot()) {
  if (!ADMIN_OPS.includes(op)) throw new Error('Unknown admin action');
  const script = path.join(root, 'scripts', `${op}.sh`);
  if (path.basename(script) !== `${op}.sh`) throw new Error('Unknown admin action');
  return script;
}

export function logFile(env = process.env, root = repoRoot()) {
  return path.join(env.TM_SCAN_LOG_DIR || path.join(root, 'scripts', 'logs'), 'admin.log');
}

export function chooseClientPort(isFree, preferred = PREFERRED_CLIENT_PORT) {
  if (preferred === FORBIDDEN_PORT) throw new Error('Refusing port 8080.');
  if (isFree(preferred)) return preferred;
  for (let port = PREFERRED_CLIENT_PORT; port <= 5199; port += 1) {
    if (port === FORBIDDEN_PORT) continue;
    if (isFree(port)) return port;
  }
  throw new Error('No free port for the Vite client.');
}

/** Stop waits out the scanner grace period (scripts/lib.sh, default 180s) before it can report. */
const SERVER_STOP_TIMEOUT_MS = 210 * 1000;

/** @param {string} op */
export function timeoutFor(op) {
  if (op.startsWith('build-')) return 10 * 60 * 1000;
  if (op === 'stop-server' || op === 'restart-server') return SERVER_STOP_TIMEOUT_MS;
  return 30 * 1000;
}

function tail(text) {
  const value = String(text || '');
  return value.length <= 8000 ? value : value.slice(-8000);
}

function runCaptured(script, env, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(script, [], { env });
    let output = '';
    const take = (chunk) => {
      output = tail(output + chunk.toString());
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      const error = new Error(`Timed out: ${path.basename(script)}`);
      error.output = output;
      reject(error);
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      error.output = output;
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code: code ?? 1, output: output.trim() });
    });
  });
}

export async function readAdminLog(env = process.env) {
  try {
    const text = await readFile(logFile(env), 'utf8');
    return text.trim().split('\n').slice(-40).join('\n');
  } catch (error) {
    if (error?.code === 'ENOENT') return '';
    throw error;
  }
}

/** Review loads and the 15s status poll share one read for this long. */
export const STATUS_CACHE_MS = 5000;

/** @type {{ key: string, at: number, promise: Promise<string> } | null} */
let statusCache = null;

/** @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env */
function statusCacheKey(env) {
  return `${env.TM_SCAN_ROOT || ''}\0${env.TM_SCAN_LOG_DIR || ''}`;
}

/** @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env */
async function readStatusScript(env) {
  const script = path.join(repoRoot(), 'scripts', 'status.sh');
  const result = await runCaptured(script, env, 8000);
  if (!result.ok) throw new Error(result.output || 'Could not read service status');
  return result.output;
}

/** Drop a cached status after Stop or Start so the next load sees the new process. */
export function clearAdminStatusCache() {
  statusCache = null;
}

/**
 * The two lines status.sh prints. Concurrent callers share one run, and a fresh
 * result is reused for a few seconds.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export async function adminStatus(env = process.env) {
  const key = statusCacheKey(env);
  const now = Date.now();
  if (statusCache && statusCache.key === key && now - statusCache.at < STATUS_CACHE_MS) {
    return statusCache.promise;
  }
  const at = now;
  const promise = readStatusScript(env).then(
    (text) => text,
    (error) => {
      if (statusCache && statusCache.at === at && statusCache.key === key) statusCache = null;
      throw error;
    }
  );
  statusCache = { key, at, promise };
  return promise;
}

export async function runAdminOp(op, env = process.env) {
  clearAdminStatusCache();
  const script = scriptPath(op);
  await access(script, constants.X_OK);
  if (DETACHED.has(op)) {
    const child = spawn(script, [], { env, detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    const line = `${new Date().toISOString()} ${op}: scheduled`;
    await appendFile(logFile(env), `${line}\n`);
    return {
      ok: true,
      code: 0,
      output: `${line}\nThe Vite client will disconnect, then come back with npm run dev -- --host on port 5173.`
    };
  }
  return runCaptured(script, env, timeoutFor(op));
}
