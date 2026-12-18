import path from 'node:path';

export const DEFAULT_SHARE_ROOT = '/mnt/k_drive/Temp/TM-Scan';

/** Template JSON files. The left menu and template list always read this directory. */
export const TEMPLATE_DIR = '/mnt/fh/InPut/-Template';

/** Disk names under a FileHold base. Logical folder ids stay intake and processed. */
export const FILEHOLD_DIR_NAMES = {
  intake: 'input',
  review: 'review',
  exceptions: 'exceptions',
  processed: 'output',
  templates: 'templates'
};

/**
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function shareRootFrom(env = {}) {
  if (env.TM_SCAN_ROOT) return env.TM_SCAN_ROOT;
  if (env.TM_SCAN_REVIEW) return path.dirname(env.TM_SCAN_REVIEW);
  return DEFAULT_SHARE_ROOT;
}

/** @param {string} root */
export function legacySharePaths(root) {
  return {
    intake: path.join(root, 'intake'),
    review: path.join(root, 'review'),
    exceptions: path.join(root, 'exceptions'),
    processed: path.join(root, 'processed'),
    templates: TEMPLATE_DIR
  };
}

/**
 * Paths already stored in config.json. An empty exceptions value uses the intake parent.
 * @param {unknown} json
 */
export function configuredPaths(json) {
  if (!json || typeof json !== 'object') return null;
  const record = /** @type {Record<string, unknown>} */ (json);
  const intake = asPath(record.intake);
  const review = asPath(record.review);
  const processed = asPath(record.processed);
  if (!intake || !review || !processed) return null;
  const exceptions = asPath(record.exceptions) || path.join(path.dirname(intake), 'exceptions');
  const baseDirectory = typeof record.base_directory === 'string' ? record.base_directory : '';
  return { intake, review, processed, exceptions, templates: TEMPLATE_DIR, baseDirectory };
}

/**
 * First candidate that is an existing directory.
 * @param {string} parent
 * @param {string[]} names
 * @param {(dir: string) => boolean} isDirectory
 */
function firstExisting(parent, names, isDirectory) {
  for (const name of names) {
    const dir = path.join(parent, name);
    if (isDirectory(dir)) return dir;
  }
  return '';
}

/**
 * Use the flat `input`, `review`, `exceptions`, and `output` folders when all four
 * exist. Otherwise use the mounted share: `InPut`, `InPut/Review`, `InPut/Exceptions`,
 * and `OutPut`, which also requires `OutPut/-Archive`. Templates always stay in TEMPLATE_DIR.
 * @param {{ intake: string, review: string, processed: string, exceptions: string, templates: string }} configured
 * @param {unknown} baseDirectory
 * @param {(dir: string) => boolean} isDirectory
 */
export function applyBaseDirectory(configured, baseDirectory, isDirectory) {
  const stored = typeof baseDirectory === 'string' ? baseDirectory.trim() : '';
  const kept = {
    intake: configured.intake,
    review: configured.review,
    exceptions: configured.exceptions,
    processed: configured.processed,
    templates: TEMPLATE_DIR,
    baseDirectory: stored,
    usingBase: false,
    templatesFromBase: false,
    baseAbsolute: !stored || path.isAbsolute(stored)
  };
  if (!stored || !path.isAbsolute(stored)) return kept;
  const root = path.resolve(stored);
  const flat = {
    intake: path.join(root, FILEHOLD_DIR_NAMES.intake),
    review: path.join(root, FILEHOLD_DIR_NAMES.review),
    exceptions: path.join(root, FILEHOLD_DIR_NAMES.exceptions),
    processed: path.join(root, FILEHOLD_DIR_NAMES.processed)
  };
  if (['intake', 'review', 'exceptions', 'processed'].every((key) => isDirectory(flat[key]))) {
    return {
      ...flat,
      templates: TEMPLATE_DIR,
      baseDirectory: stored,
      usingBase: true,
      templatesFromBase: false,
      baseAbsolute: true
    };
  }
  const input = firstExisting(root, ['InPut', 'input'], isDirectory);
  const output = firstExisting(root, ['OutPut', 'output'], isDirectory);
  const archive = output ? firstExisting(output, ['-Archive'], isDirectory) : '';
  const review = input ? firstExisting(input, ['Review', 'review'], isDirectory) : '';
  const exceptions = input ? firstExisting(input, ['Exceptions', 'exceptions'], isDirectory) : '';
  if (!input || !output || !archive || !review || !exceptions) return kept;
  return {
    intake: input,
    review,
    exceptions,
    processed: output,
    templates: TEMPLATE_DIR,
    baseDirectory: stored,
    usingBase: true,
    templatesFromBase: false,
    baseAbsolute: true
  };
}

/** Header path for a resolved share. FileHold shows the base; a normal share shows its parent. */
export function shareDisplayRoot(paths) {
  if (paths.usingBase) return path.dirname(paths.intake);
  const parent = path.dirname(paths.intake);
  const expected = {
    intake: 'intake',
    review: 'review',
    exceptions: 'exceptions',
    processed: 'processed'
  };
  const aligned = Object.entries(expected).every(
    ([key, name]) => path.resolve(paths[key]) === path.resolve(parent, name)
  );
  return aligned ? parent : paths.review;
}

/** @param {unknown} value */
function asPath(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed;
}
