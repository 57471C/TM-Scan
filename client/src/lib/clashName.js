import path from 'node:path';

/** Live FileHold share. Moves into this tree pick a free `-N` name. */
export const FILEHOLD_MOUNT = '/mnt/fh';

/**
 * @param {string} filePath
 */
export function isFileHoldPath(filePath) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return false;
  const resolved = path.resolve(filePath);
  const root = path.resolve(FILEHOLD_MOUNT);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/**
 * Insert `-n` before the extension. Zero keeps the original name.
 * `17998158.pdf` with 1 is `17998158-1.pdf`. `File.PDF` keeps the extension case.
 * @param {string} filename
 * @param {number} n
 */
export function suffixedFileName(filename, n) {
  if (!n) return filename;
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  return `${stem}-${n}${ext}`;
}

/**
 * PDF, sidecar, and CSV names that share one stem.
 * The sidecar and CSV extensions match the movers (`File.PDF` → `File.json`).
 * @param {string} filename
 */
export function pairedNames(filename) {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  const pdf = filename;
  return [pdf, `${stem}.json`, `${stem}.csv`];
}

/**
 * Lowest name whose PDF, `.json`, and `.csv` are all absent.
 * `-1` is used before `-2`. A free `-1` wins even when `-2` is already taken.
 * Comparison ignores case, matching the FileHold SMB share.
 * Returns null when every candidate through `limit` is taken.
 * @param {string} filename
 * @param {Iterable<string>} existingNames
 * @param {number} [limit]
 */
export function freePairedPdfName(filename, existingNames, limit = 10000) {
  const occupied = new Set();
  for (const name of existingNames) occupied.add(String(name).toLowerCase());
  for (let n = 0; n < limit; n++) {
    const candidate = suffixedFileName(filename, n);
    const taken = pairedNames(candidate).some((name) => occupied.has(name.toLowerCase()));
    if (!taken) return candidate;
  }
  return null;
}
