import { chmod, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { templateFileId } from '../access.js';
import { templateFlow } from '../templateFlow.js';
import { activeShare } from './shareConfig.js';
import { shareRoot } from './share.js';

function shareBusy(error) {
  const code = error && typeof error === 'object' ? error.code : '';
  return code === 'EBUSY' || code === 'EAGAIN' || code === 'EWOULDBLOCK';
}

/**
 * Run `action` again when the share says the file is locked.
 * Any other error is thrown on the first attempt.
 * @template T
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export async function retryShareBusy(action) {
  let wait = 40;
  /** @type {unknown} */
  let last;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      last = error;
      if (!shareBusy(error) || attempt === 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, wait));
      wait *= 2;
    }
  }
  throw last;
}

export function templatesDirectory(root = shareRoot()) {
  if (root && typeof root === 'object' && typeof root.templates === 'string') return path.resolve(root.templates);
  return path.join(root, 'templates');
}

/** Read template JSON files and turn each one into a flowchart. Invalid files are skipped. */
export async function readTemplateFlows(dir) {
  const folder = dir || templatesDirectory(await activeShare());
  let names;
  try {
    names = await retryShareBusy(() => readdir(folder));
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') return [];
    throw error;
  }
  const flows = [];
  const seen = new Set();
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    try {
      const parsed = JSON.parse(await retryShareBusy(() => readFile(path.join(folder, name), 'utf8')));
      const flow = templateFlow(parsed);
      if (!flow) continue;
      const stem = templateFileId(name);
      if (stem) {
        flow.sourceId = flow.id;
        flow.label = flow.name;
        flow.id = stem;
        flow.name = stem;
      }
      if (seen.has(flow.id)) continue;
      seen.add(flow.id);
      flows.push(flow);
    } catch (error) {
      console.error(`Skipping template ${name}: ${error.message}`);
    }
  }
  flows.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return flows;
}

/** One write at a time per template file, so two flag toggles both stick. */
const templateFlagWrites = new Map();

/**
 * Write `enabled` and `enabled_fallback` on one template file.
 * Other fields stay as they are. The file mode is kept.
 * Writes for the same file run one after another.
 * @param {string} dir
 * @param {string} id Filename stem, such as `WHS_SWP`.
 * @param {{ enabled?: boolean, enabledFallback?: boolean }} flags
 */
export function writeTemplateFlags(dir, id, flags) {
  const key = `${path.resolve(dir)}\0${id}`;
  const previous = templateFlagWrites.get(key) || Promise.resolve();
  const run = previous.then(
    () => writeTemplateFlagsNow(dir, id, flags),
    () => writeTemplateFlagsNow(dir, id, flags)
  );
  templateFlagWrites.set(key, run);
  const forget = () => {
    if (templateFlagWrites.get(key) === run) templateFlagWrites.delete(key);
  };
  run.then(forget, forget);
  return run;
}

/**
 * @param {string} dir
 * @param {string} id
 * @param {{ enabled?: boolean, enabledFallback?: boolean }} flags
 */
async function writeTemplateFlagsNow(dir, id, flags) {
  const stem = templateFileId(`${id}.json`);
  if (!stem || stem !== id) {
    throw Object.assign(new Error('Template not found'), { status: 404 });
  }
  const enabled = flags?.enabled;
  const enabledFallback = flags?.enabledFallback;
  if (typeof enabled !== 'boolean' && typeof enabledFallback !== 'boolean') {
    throw Object.assign(new Error('Choose a flag to update'), { status: 400 });
  }
  const folder = path.resolve(dir);
  const file = path.join(folder, `${stem}.json`);
  if (path.dirname(file) !== folder) {
    throw Object.assign(new Error('Template not found'), { status: 404 });
  }
  let text;
  let mode;
  try {
    text = await retryShareBusy(() => readFile(file, 'utf8'));
    mode = (await retryShareBusy(() => stat(file))).mode;
  } catch (error) {
    if (error?.code === 'ENOENT') throw Object.assign(new Error('Template not found'), { status: 404 });
    throw error;
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Template file is not valid JSON'), { status: 400 });
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw Object.assign(new Error('Template file is not valid JSON'), { status: 400 });
  }
  if (typeof enabled === 'boolean') data.enabled = enabled;
  if (typeof enabledFallback === 'boolean') data.enabled_fallback = enabledFallback;
  const body = `${JSON.stringify(data, null, 2)}\n`;
  const temp = path.join(folder, `.${stem}.${process.pid}.writing`);
  try {
    await retryShareBusy(() => writeFile(temp, body, { mode }));
    await retryShareBusy(() => chmod(temp, mode));
    await retryShareBusy(() => rename(temp, file));
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  return {
    id: stem,
    enabled: data.enabled !== false,
    enabledFallback: data.enabled_fallback !== false
  };
}
