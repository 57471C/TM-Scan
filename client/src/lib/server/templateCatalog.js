import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { templateFileId } from '../access.js';
import { templateFlow } from '../templateFlow.js';
import { activeShare } from './shareConfig.js';
import { shareRoot } from './share.js';

export function templatesDirectory(root = shareRoot()) {
  if (root && typeof root === 'object' && typeof root.templates === 'string') return path.resolve(root.templates);
  return path.join(root, 'templates');
}

/** Read template JSON files and turn each one into a flowchart. Invalid files are skipped. */
export async function readTemplateFlows(dir) {
  const folder = dir || templatesDirectory(await activeShare());
  let names;
  try {
    names = await readdir(folder);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'EACCES' || error?.code === 'EPERM') return [];
    throw error;
  }
  const flows = [];
  const seen = new Set();
  for (const name of names.sort()) {
    if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    try {
      const parsed = JSON.parse(await readFile(path.join(folder, name), 'utf8'));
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
