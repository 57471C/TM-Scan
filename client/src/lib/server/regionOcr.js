import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { cleanCapturedText } from '../fieldCapture.js';

const exec = promisify(execFile);
const DPI = '300';

/**
 * Crop rectangle in 300 DPI pixels. The same space as sidecar word boxes.
 * @param {unknown} input
 */
export function parseRegion(input) {
  const body = input && typeof input === 'object' ? /** @type {Record<string, unknown>} */ (input) : {};
  const page = Number(body.page);
  const x = Number(body.x);
  const y = Number(body.y);
  const w = Number(body.w);
  const h = Number(body.h);
  if (!Number.isInteger(page) || page < 1 || page > 200) return null;
  if (![x, y, w, h].every((value) => Number.isFinite(value) && value >= 0)) return null;
  const xi = Math.round(x);
  const yi = Math.round(y);
  const wi = Math.round(w);
  const hi = Math.round(h);
  if (wi < 2 || hi < 2 || wi > 8000 || hi > 8000) return null;
  return { page, x: xi, y: yi, w: wi, h: hi };
}

/**
 * Read one cropped page region. `run` is execFile so tests do not call tesseract.
 * @param {string} pdfPath
 * @param {{ page: number, x: number, y: number, w: number, h: number }} region
 * @param {typeof execFile} [run]
 */
export async function readRegionText(pdfPath, region, run = exec) {
  const pdf = path.resolve(pdfPath);
  const dir = await mkdtemp(path.join(tmpdir(), 'tm-scan-region-'));
  try {
    const prefix = path.join(dir, 'page');
    await run(
      'pdftoppm',
      [
        '-png',
        '-f',
        String(region.page),
        '-l',
        String(region.page),
        '-r',
        DPI,
        '-x',
        String(region.x),
        '-y',
        String(region.y),
        '-W',
        String(region.w),
        '-H',
        String(region.h),
        '-singlefile',
        pdf,
        prefix
      ],
      { timeout: 20000 }
    );
    const base = path.join(dir, 'ocr');
    await run('tesseract', [path.join(dir, 'page.png'), base, '--dpi', DPI, '--psm', '6', 'txt'], {
      timeout: 20000
    });
    return cleanCapturedText(await readFile(`${base}.txt`, 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
