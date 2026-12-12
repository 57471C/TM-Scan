import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SWP_API_DEFAULTS,
  SwpConfigError,
  applyEnvToken,
  docRequest,
  echoSetting,
  lookupKey,
  parseDocPayload,
  parseStaffPayload,
  parseStoredSwpConfig,
  publicSwpConfig,
  redactSecret,
  staffRequest,
  normalizeSwpConfig
} from '../swpApi.js';

/** @type {Map<string, Promise<unknown>>} */
const writeLocks = new Map();

export function swpApiFilePath(env = process.env) {
  if (env.TM_SCAN_SWP_API) return env.TM_SCAN_SWP_API;
  if (env.TM_SCAN_CONFIG) return path.join(path.dirname(env.TM_SCAN_CONFIG), 'swp-api.json');
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../server/swp-api.json');
}

function emptyStored() {
  return {
    baseUrl: SWP_API_DEFAULTS.baseUrl,
    docEndpoint: SWP_API_DEFAULTS.docEndpoint,
    staffEndpoint: SWP_API_DEFAULTS.staffEndpoint,
    token: ''
  };
}

/**
 * @param {string} file
 * @param {() => Promise<any>} fn
 */
function withLock(file, fn) {
  const previous = writeLocks.get(file) || Promise.resolve();
  const run = previous.then(fn, fn);
  writeLocks.set(
    file,
    run.then(
      () => {},
      () => {}
    )
  );
  return run;
}

/** @param {string} file */
async function readStored(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStored();
    throw new SwpConfigError('SWP settings could not be read');
  }
  try {
    return parseStoredSwpConfig(JSON.parse(text));
  } catch (error) {
    if (error instanceof SwpConfigError || error?.name === 'SwpConfigError') throw error;
    throw new SwpConfigError('SWP settings could not be read');
  }
}

/** @param {string} file @param {{ baseUrl: string, docEndpoint: string, staffEndpoint: string, token: string }} config */
async function writeStored(file, config) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const body = {
    baseUrl: config.baseUrl,
    docEndpoint: config.docEndpoint,
    staffEndpoint: config.staffEndpoint,
    token: config.token
  };
  await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  await rename(tmp, file);
  await chmod(file, 0o600);
}

/**
 * @param {string} [file]
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function loadSwpSettings(file = swpApiFilePath(), env = process.env) {
  try {
    const stored = await readStored(file);
    return { config: publicSwpConfig(applyEnvToken(stored, env)), error: '' };
  } catch {
    return {
      config: publicSwpConfig(applyEnvToken(emptyStored(), env)),
      error: 'Saved SWP settings could not be read. Saving replaces them.'
    };
  }
}

/**
 * @param {{ baseUrl?: unknown, docEndpoint?: unknown, staffEndpoint?: unknown, token?: unknown }} input
 * @param {string} [file]
 * @param {NodeJS.ProcessEnv} [env]
 */
/**
 * @param {unknown} value
 * @param {unknown} typedSecret
 * @param {string} fallback
 * @param {string} [file]
 */
export async function echoSwpField(value, typedSecret, fallback, file = swpApiFilePath()) {
  /** @type {unknown[]} */
  const secrets = [typedSecret];
  try {
    secrets.push((await readStored(file)).token);
  } catch {
    // A missing or unreadable file has no token to hide.
  }
  return echoSetting(value, secrets, fallback);
}

export function saveSwpConfig(input, file = swpApiFilePath(), env = process.env) {
  return withLock(file, async () => {
    let current = emptyStored();
    let unreadable = false;
    try {
      current = await readStored(file);
    } catch {
      unreadable = true;
    }
    const typed = typeof input?.token === 'string' ? input.token : '';
    const envSet = typeof env?.TM_SCAN_SWP_API_TOKEN === 'string' && Boolean(env.TM_SCAN_SWP_API_TOKEN.trim());
    if (unreadable && !typed && !envSet) {
      throw new SwpConfigError('Enter the token again. The saved settings could not be read.');
    }
    const next = normalizeSwpConfig(input, current);
    await writeStored(file, next);
    return publicSwpConfig(applyEnvToken(next, env));
  });
}

/**
 * @param {unknown} error
 * @param {string} token
 * @param {(line: string) => void} log
 */
function report(error, token, log) {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : 'Error';
  const message =
    error && typeof error === 'object' && 'message' in error ? redactSecret(String(error.message || ''), token) : '';
  log(`SWP lookup failed: ${name}${message ? `: ${message}` : ''}`);
}

/** @param {Response | { body?: { cancel?: () => Promise<void> } }} response */
async function cancelBody(response) {
  try {
    await response.body?.cancel?.();
  } catch {
    // The status is enough. The body is not logged.
  }
}

/**
 * @param {'doc' | 'staff'} kind
 * @param {{ baseUrl: string, docEndpoint: string, staffEndpoint: string, token: string }} config
 * @param {string} value
 * @param {typeof fetch} fetchImpl
 * @param {number} timeoutMs
 * @param {(line: string) => void} log
 */
async function callLookup(kind, config, value, fetchImpl, timeoutMs, log) {
  const request = kind === 'doc' ? docRequest(config, value) : staffRequest(config, value);
  try {
    const response = await fetchImpl(request.url, {
      method: 'GET',
      headers: request.headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (response.status >= 300 && response.status < 400) {
      await cancelBody(response);
      return { ok: false, error: 'SWP lookup failed' };
    }
    if (!response.ok) {
      await cancelBody(response);
      const status = Number.isInteger(response.status) ? response.status : 0;
      return { ok: false, error: status ? `SWP lookup failed (HTTP ${status})` : 'SWP lookup failed' };
    }
    let payload;
    try {
      const text = await response.text();
      if (text.length > 100000) return { ok: false, error: 'SWP lookup returned an unreadable response' };
      payload = JSON.parse(text);
    } catch {
      return { ok: false, error: 'SWP lookup returned an unreadable response' };
    }
    return kind === 'doc' ? parseDocPayload(payload) : parseStaffPayload(payload);
  } catch (error) {
    report(error, config.token, log);
    const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') return { ok: false, error: 'SWP lookup timed out' };
    return { ok: false, error: 'SWP lookup failed' };
  }
}

/**
 * Looks up DocID and staff id. Failures are quiet result objects. This does not throw.
 * @param {{ docId?: unknown, staffId?: unknown }} ids
 * @param {{ file?: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch, timeoutMs?: number, log?: (line: string) => void }} [options]
 */
export async function lookupSwpFields({ docId, staffId } = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const env = options.env || process.env;
  const file = options.file || swpApiFilePath(env);
  const log = options.log || console.error;
  const timeoutMs = options.timeoutMs ?? 5000;
  const docKey = lookupKey(docId);
  const staffKey = lookupKey(staffId);
  const docInvalid = docKey.invalid ? { ok: false, error: 'Doc ID could not be looked up' } : null;
  const staffInvalid = staffKey.invalid ? { ok: false, error: 'Staff ID could not be looked up' } : null;
  if (!docKey.call && !staffKey.call) {
    return { doc: docInvalid, staff: staffInvalid };
  }

  let config;
  try {
    config = applyEnvToken(await readStored(file), env);
  } catch (error) {
    report(error, '', log);
    const failed = { ok: false, error: 'SWP lookup is unavailable' };
    return {
      doc: docKey.call ? failed : docInvalid,
      staff: staffKey.call ? failed : staffInvalid
    };
  }
  if (!config.token) {
    const missing = { ok: false, error: 'SWP lookup is not configured' };
    return {
      doc: docKey.call ? missing : docInvalid,
      staff: staffKey.call ? missing : staffInvalid
    };
  }

  const [doc, staff] = await Promise.all([
    docKey.call ? callLookup('doc', config, docKey.value, fetchImpl, timeoutMs, log) : Promise.resolve(docInvalid),
    staffKey.call
      ? callLookup('staff', config, staffKey.value, fetchImpl, timeoutMs, log)
      : Promise.resolve(staffInvalid)
  ]);
  return { doc, staff };
}
