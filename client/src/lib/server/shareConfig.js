import { chmod, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyBaseDirectory,
  configuredPaths,
  legacySharePaths,
  shareDisplayRoot,
  shareRootFrom
} from '../shareLayout.js';

/** @type {Map<string, Promise<unknown>>} */
const writeLocks = new Map();

export class ShareConfigError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'ShareConfigError';
    this.status = status;
  }
}

/** @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env] */
export function configFilePath(env = process.env) {
  if (env.TM_SCAN_CONFIG) return env.TM_SCAN_CONFIG;
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../server/config.json');
}

/**
 * Blank stays blank. A set value must be an absolute path.
 * @param {unknown} value
 */
export function normalizeBaseDirectory(value) {
  const text = value == null ? '' : String(value);
  if (/[\u0000-\u001f]/.test(text)) {
    throw new ShareConfigError('Base directory must be an absolute path');
  }
  const trimmed = text.trim();
  if (!trimmed) return '';
  if (trimmed.length > 4096) throw new ShareConfigError('Base directory is too long');
  if (!path.isAbsolute(trimmed)) throw new ShareConfigError('Base directory must be an absolute path');
  return path.resolve(trimmed);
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

/** @param {string} dir */
async function directoryExists(dir) {
  try {
    const info = await stat(dir);
    return info.isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {{ intake: string, review: string, processed: string, exceptions: string, templates: string }} fallback
 * @param {string} baseDirectory
 */
async function resolveBase(fallback, baseDirectory) {
  const stored = baseDirectory.trim();
  if (!stored || !path.isAbsolute(stored)) {
    return applyBaseDirectory(fallback, stored, () => false);
  }
  const root = path.resolve(stored);
  const candidates = [
    'input',
    'InPut',
    'review',
    'Review',
    'exceptions',
    'Exceptions',
    'output',
    'OutPut',
    'templates',
    '-Template',
    path.join('InPut', 'Review'),
    path.join('InPut', 'Exceptions'),
    path.join('input', 'Review'),
    path.join('input', 'Exceptions'),
    path.join('OutPut', '-Archive'),
    path.join('output', '-Archive')
  ];
  /** @type {Set<string>} */
  const existing = new Set();
  await Promise.all(
    candidates.map(async (name) => {
      const dir = path.resolve(root, name);
      if (await directoryExists(dir)) existing.add(dir);
    })
  );
  return applyBaseDirectory(fallback, stored, (dir) => existing.has(path.resolve(dir)));
}

/**
 * @param {Record<string, string | undefined>} env
 */
function legacyShare(env) {
  const root = shareRootFrom(env);
  return {
    ...legacySharePaths(root),
    baseDirectory: '',
    usingBase: false,
    templatesFromBase: false,
    baseAbsolute: true,
    source: env.TM_SCAN_ROOT || env.TM_SCAN_REVIEW ? 'env' : 'config',
    root
  };
}

/**
 * @param {unknown} parsed
 * @param {Record<string, string | undefined>} env
 */
async function resolveParsed(parsed, env) {
  const configured = configuredPaths(parsed);
  const storedBase = configured?.baseDirectory || '';
  if (!storedBase.trim() && (env.TM_SCAN_ROOT || env.TM_SCAN_REVIEW)) {
    return legacyShare(env);
  }
  const fallback = configured || {
    ...legacySharePaths(shareRootFrom(env)),
    baseDirectory: storedBase
  };
  const applied = await resolveBase(fallback, storedBase);
  return {
    ...applied,
    source: applied.usingBase ? 'base' : 'config',
    root: shareDisplayRoot(applied)
  };
}

/**
 * Folders the review app lists. A missing config file keeps the env or default share.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 * @param {string} [file]
 */
export async function activeShare(env = process.env, file = configFilePath(env)) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return await resolveParsed(parsed, env);
  } catch {
    return legacyShare(env);
  }
}

/**
 * Settings view of the saved base directory.
 * @param {string} [file]
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export async function loadShareSettings(file = configFilePath(), env = process.env) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    const share = await resolveParsed(parsed, env);
    return { ...share, fileholdApi: fileholdApiEnabled(parsed), error: '' };
  } catch {
    return {
      ...legacyShare(env),
      fileholdApi: true,
      error: 'config.json could not be read.'
    };
  }
}

/**
 * Write only `base_directory` back into config.json. Other keys stay as they are.
 * @param {unknown} value
 * @param {string} [file]
 */
export function saveBaseDirectory(value, file = configFilePath()) {
  const baseDirectory = normalizeBaseDirectory(value);
  return withLock(file, async () => {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new ShareConfigError('config.json could not be read', 500);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ShareConfigError('config.json could not be read', 500);
    }
    const mode = (await stat(file)).mode & 0o777;
    parsed.base_directory = baseDirectory;
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode });
    await chmod(tmp, mode);
    await rename(tmp, file);
    return { baseDirectory };
  });
}

/** Missing or non-false keeps FileHold posts on. */
export function fileholdApiEnabled(parsed) {
  return !parsed || typeof parsed !== 'object' || parsed.filehold_api !== false;
}

/**
 * Write only `filehold_api` back into config.json. Other keys stay as they are.
 * @param {unknown} value
 * @param {string} [file]
 */
export function saveFileHoldApi(value, file = configFilePath()) {
  const enabled = value === true || value === 'true' || value === '1' || value === 'on';
  return withLock(file, async () => {
    let parsed;
    try {
      parsed = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new ShareConfigError('config.json could not be read', 500);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ShareConfigError('config.json could not be read', 500);
    }
    const mode = (await stat(file)).mode & 0o777;
    parsed.filehold_api = enabled;
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, { mode });
    await chmod(tmp, mode);
    await rename(tmp, file);
    return { enabled };
  });
}
