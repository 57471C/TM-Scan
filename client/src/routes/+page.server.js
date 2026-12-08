import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const REVIEW_DIR = process.env.TM_SCAN_REVIEW || '/mnt/k_drive/Temp/TM-Scan/review';

export async function load() {
  let files = [];
  try {
    files = await readdir(REVIEW_DIR);
  } catch {
    return { items: [] };
  }

  const pdfs = files.filter((f) => f.toLowerCase().endsWith('.pdf'));
  const items = [];

  for (const name of pdfs) {
    const jsonPath = join(REVIEW_DIR, name.replace(/\.pdf$/i, '.json'));
    let status = 'unknown';
    try {
      const raw = await readFile(jsonPath, 'utf8');
      const sidecar = JSON.parse(raw);
      status = sidecar.status || 'unknown';
    } catch {
      // no sidecar
    }
    items.push({ name, status });
  }

  return { items };
}
