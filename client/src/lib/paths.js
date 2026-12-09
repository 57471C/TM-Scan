import path from 'node:path';
import { FOLDERS, safePdfName } from './access.js';

/**
 * Absolute path of a PDF inside one allowlisted share folder.
 * Returns null when the name could leave that folder.
 * @param {string} root
 * @param {string} folder
 * @param {string} filename
 */
export function containedJoin(root, folder, filename) {
  if (!FOLDERS.includes(folder)) return null;
  const name = safePdfName(filename);
  if (!name) return null;
  const dir = path.resolve(root, folder);
  const full = path.resolve(dir, name);
  if (path.dirname(full) !== dir) return null;
  return full;
}

/**
 * Template CSV paths are relative to the templates directory, matching the
 * server (`../processed/swp.csv` lands next to the other share folders).
 * @param {string} outputPath
 * @param {string} templatesDir
 */
export function resolveOutputPath(outputPath, templatesDir) {
  if (typeof outputPath !== 'string' || outputPath.trim() === '') return null;
  const joined = path.isAbsolute(outputPath) ? outputPath : path.join(templatesDir, outputPath);
  return path.normalize(joined);
}

/** @param {string} pdfPath */
export function sidecarPath(pdfPath) {
  return pdfPath.replace(/\.pdf$/i, '.json');
}

/**
 * The PDF, sidecar, and per-file CSV that share one stem.
 * The companions stay in the PDF's directory.
 * @param {string} pdfPath
 * @returns {{ pdf: string, json: string, csv: string } | null}
 */
export function documentGroup(pdfPath) {
  if (typeof pdfPath !== 'string' || !/\.pdf$/i.test(pdfPath)) return null;
  const pdf = path.resolve(pdfPath);
  const dir = path.dirname(pdf);
  const json = pdf.replace(/\.pdf$/i, '.json');
  const csv = pdf.replace(/\.pdf$/i, '.csv');
  if (path.dirname(json) !== dir || path.dirname(csv) !== dir) return null;
  return { pdf, json, csv };
}
