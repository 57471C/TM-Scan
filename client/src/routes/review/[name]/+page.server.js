import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { error } from '@sveltejs/kit';

const REVIEW_DIR = process.env.TM_SCAN_REVIEW || '/mnt/k_drive/Temp/TM-Scan/review';

export async function load({ params }) {
  const name = params.name;
  const jsonPath = join(REVIEW_DIR, name.replace(/\.pdf$/i, '.json'));

  let sidecar = null;
  try {
    const raw = await readFile(jsonPath, 'utf8');
    sidecar = JSON.parse(raw);
  } catch {
    // missing sidecar is ok for now
  }

  return { name, sidecar };
}
