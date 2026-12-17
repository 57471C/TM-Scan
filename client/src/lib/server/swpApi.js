import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SWP_API_DEFAULTS,
  SwpConfigError,
  applyEnvToken,
  boltBagRequest,
  docRequest,
  echoSetting,
  lookupKey,
  parseBoltBagPart,
  parseDocPayload,
  parseStaffPayload,
  parseStoredSwpConfig,
  partLookupPlan,
  publicSwpConfig,
  normalizeSwpConfig,
  staffRequest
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
/**
 * Full settings, including the token. Server code only.
 * @param {string} [file]
 * @param {NodeJS.ProcessEnv} [env]
 */
export async function loadSwpRuntime(file = swpApiFilePath(), env = process.env) {
  return applyEnvToken(await readStored(file), env);
}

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

/**
 * Server-side Vision lookup. The token never leaves this process.
 * A failure returns a fixed message and does not include the response body.
 * @param {unknown} field
 * @param {unknown} value
 * @param {{ file?: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 */
export async function lookupSwpValue(field, value, options = {}) {
  const failed = { ok: false, error: 'Lookup failed' };
  if (field !== 'doc_id' && field !== 'staff_id') return failed;
  const key = lookupKey(value);
  if (!key.call) return failed;
  const file = options.file || swpApiFilePath();
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  let config;
  try {
    config = applyEnvToken(await readStored(file), env);
  } catch {
    return failed;
  }
  if (!config.token) return failed;
  const request = field === 'doc_id' ? docRequest(config, key.value) : staffRequest(config, key.value);
  if (request.url.includes(config.token) || request.body.includes(config.token)) return failed;
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    return failed;
  }
  if (!response || response.status !== 200) return failed;
  let payload;
  try {
    payload = await response.json();
  } catch {
    return failed;
  }
  if (field === 'doc_id') {
    const parsed = parseDocPayload(payload);
    if (!parsed.ok) return failed;
    return { ok: true, DocName: parsed.swpName };
  }
  const parsed = parseStaffPayload(payload);
  if (!parsed.ok) return failed;
  return { ok: true, EmployeeName: parsed.employeeName, WorkArea: parsed.workArea };
}

/**
 * Look up a Production job card through GetBoltBagParts.
 * The token stays on the server. A failure is a fixed message with no response body.
 * The part code comes from the response. The description may be empty.
 * @param {unknown} jobNumber
 * @param {{ file?: string, env?: NodeJS.ProcessEnv, fetchImpl?: typeof fetch }} [options]
 */
export async function lookupJobPart(jobNumber, options = {}) {
  const failed = { ok: false, error: 'Lookup failed' };
  const plan = partLookupPlan(jobNumber);
  if (!plan.call) return failed;
  const file = options.file || swpApiFilePath();
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  let config;
  try {
    config = applyEnvToken(await readStored(file), env);
  } catch {
    return failed;
  }
  if (!config.token) return failed;
  const request = boltBagRequest(config, plan.jobNumber);
  if (request.url.includes(config.token) || request.body.includes(config.token)) return failed;
  let response;
  try {
    response = await fetchImpl(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    return failed;
  }
  if (!response || response.status !== 200) return failed;
  let payload;
  try {
    payload = await response.json();
  } catch {
    return failed;
  }
  const parsed = parseBoltBagPart(payload);
  if (!parsed) return failed;
  if (parsed.partCode.includes(config.token) || parsed.description.includes(config.token)) return failed;
  return { ok: true, part_code: parsed.partCode, part_description: parsed.description };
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
