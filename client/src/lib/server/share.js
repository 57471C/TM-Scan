import { appendFile, copyFile, lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FOLDERS,
  SWP_API_FIELDS,
  applyFieldEdits,
  canSeeDocument,
  csvDocument,
  fieldText,
  orderFields,
  parseTemplate,
  safeFieldName,
  safePdfName,
  summarizeDocument
} from '../access.js';
import { documentGroup, resolveOutputPath, sidecarPath } from '../paths.js';
import { shareRootFrom } from '../shareLayout.js';

export class ShareError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'ShareError';
    this.status = status;
  }
}

/** Base TM-Scan share. TM_SCAN_REVIEW still works and means its parent directory. */
export function shareRoot() {
  return shareRootFrom(process.env);
}

/** A string root uses folder names under that parent. A share map uses its own directory for each id. */
function isShareMap(root) {
  return Boolean(root) && typeof root === 'object';
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} folder
 */
function folderDirectory(root, folder) {
  if (!FOLDERS.includes(folder)) return null;
  if (isShareMap(root)) {
    const dir = root[folder];
    if (typeof dir !== 'string' || dir.trim() === '') return null;
    return path.resolve(dir);
  }
  if (typeof root !== 'string' || root.trim() === '') return null;
  return path.resolve(root, folder);
}

/** @param {string | { root?: string }} root */
function displayRoot(root) {
  if (typeof root === 'string') return root;
  if (typeof root?.root === 'string') return root.root;
  return '';
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {string} filename
 */
function containedFile(root, folder, filename) {
  const dir = folderDirectory(root, folder);
  if (!dir) return null;
  const name = safePdfName(filename);
  if (!name) return null;
  const full = path.resolve(dir, name);
  if (path.dirname(full) !== dir) return null;
  return full;
}

/**
 * @param {string} root
 * @param {string} folder
 * @param {{ username: string, templates?: string[] }} user
 */
export async function loadWorkspace(root, folder, user) {
  const shareMissing = isShareMap(root)
    ? !(await directoryExists(displayRoot(root)))
    : !(await directoryExists(root));
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const listed = await Promise.all(
    FOLDERS.map(async (id) => {
      const result = await listDocuments(root, id);
      const visible = result.documents
        .filter((doc) => canSeeDocument(user, doc, id))
        .map((doc) => withTemplate(doc, templates));
      return {
        id,
        missing: result.missing,
        error: result.error,
        count: visible.length,
        documents: id === folder ? visible : []
      };
    })
  );
  const active = listed.find((item) => item.id === folder);
  return {
    root: displayRoot(root),
    shareMissing,
    folders: listed.map(({ id, missing, error, count }) => ({ id, missing, error, count })),
    documents: active?.documents || []
  };
}

/**
 * Move a review PDF and its updated sidecar to processed, then append the template CSV.
 * The CSV write is last. If it fails, the files are moved back.
 * @param {{ root: string, filename: string, edits: Record<string, string>, user: { username: string, templates?: string[] }, now?: Date }} input
 */
export async function approveDocument({ root, filename, edits, user, now = new Date() }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);

  const srcPdf = containedFile(root, 'review', name);
  const destPdf = containedFile(root, 'processed', name);
  if (!srcPdf || !destPdf) throw new ShareError('Document not found', 404);

  const srcInfo = await realFileInside(srcPdf);
  if (!srcInfo) throw new ShareError('Document not found', 404);

  const srcJson = sidecarPath(srcPdf);
  const destJson = sidecarPath(destPdf);
  const read = await readSidecar(srcJson);
  if (read.state === 'invalid' || read.state === 'unreadable') {
    throw new ShareError('Sidecar JSON could not be read');
  }

  const summary = summarizeDocument(name, read.sidecar, read.state);
  if (!canSeeDocument(user, summary, 'review')) throw new ShareError('Document not found', 404);
  if (await exists(destPdf) || await exists(destJson)) {
    throw new ShareError(`${name} is already in processed`);
  }

  const templatesDir = folderDirectory(root, 'templates') || '';
  const templates = await loadTemplateIndex(templatesDir);
  const template = summary.template_id ? templates.get(summary.template_id) : null;
  if (summary.template_id && !template) {
    throw new ShareError(`Template ${summary.template_id} was not found`);
  }

  const allowed = new Set([
    ...summary.fieldList.map((field) => field.name),
    ...(template?.fields || []).map((field) => field.name)
  ]);
  if (String(summary.template_id || '').toLowerCase() === 'swp') {
    for (const name of SWP_API_FIELDS) allowed.add(name);
  }
  /** @type {Record<string, string>} */
  const cleanEdits = {};
  for (const [key, value] of Object.entries(edits || {})) {
    if (allowed.has(key) && safeFieldName(key)) cleanEdits[key] = String(value);
  }

  const base = {
    ...(read.sidecar || {}),
    source_file: summary.source_file || name
  };
  const updated = applyFieldEdits(base, cleanEdits, now.toISOString());
  if (!updated.source_file) updated.source_file = name;

  if (template) {
    const missing = template.fields.filter((field) => field.required && !fieldText(updated, field.name));
    if (missing.length > 0) {
      throw new ShareError(`Fill required fields: ${missing.map((field) => field.name).join(', ')}`);
    }
    if (template.output.type.toLowerCase() !== 'csv') {
      throw new ShareError(`Template ${template.id} does not write a CSV`);
    }
    const csvPath = resolveOutputPath(template.output.path, templatesDir);
    if (!csvPath) throw new ShareError(`Template ${template.id} has an empty CSV path`);
  }

  const originalRaw = read.raw;
  await mkdir(path.dirname(destPdf), { recursive: true });
  try {
    await moveFile(srcPdf, destPdf);
    await writeFile(destJson, `${JSON.stringify(updated, null, 2)}\n`);
    if (originalRaw != null) await unlink(srcJson);
  } catch (error) {
    try {
      await rollback({ srcPdf, destPdf, srcJson, destJson, originalRaw });
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }

  if (!template) {
    return { filename: name, csvWritten: false };
  }

  try {
    await appendTemplateCsv(template, templatesDir, updated);
  } catch (error) {
    try {
      await rollback({ srcPdf, destPdf, srcJson, destJson, originalRaw });
    } catch (rollbackError) {
      console.error(rollbackError);
      throw new ShareError('CSV append failed and the move could not be undone');
    }
    const code = error && typeof error === 'object' && 'code' in error ? error.code : 'error';
    throw new ShareError(`CSV append failed (${code})`);
  }

  return { filename: name, csvWritten: true };
}

/**
 * Open a PDF for the current user. Hidden documents are reported as missing.
 * @param {string} root
 * @param {string} folder
 * @param {string} filename
 * @param {{ username: string, templates?: string[] }} user
 */
export async function openPdf(root, folder, filename, user) {
  if (!FOLDERS.includes(folder)) return null;
  const full = containedFile(root, folder, filename);
  if (!full) return null;
  const info = await realFileInside(full);
  if (!info) return null;
  const read = await readSidecar(sidecarPath(full));
  const summary = summarizeDocument(path.basename(full), read.sidecar, read.state);
  if (!canSeeDocument(user, summary, folder)) return null;
  return { path: info.path, size: info.size, filename: path.basename(full) };
}

/**
 * Sidecar summary for a PDF the user is allowed to see. Hidden documents are missing.
 * @param {string} root
 * @param {string} folder
 * @param {string} filename
 * @param {{ username: string, templates?: string[] }} user
 */
export async function visibleDocument(root, folder, filename, user) {
  if (!FOLDERS.includes(folder)) return null;
  const full = containedFile(root, folder, filename);
  if (!full) return null;
  const info = await realFileInside(full);
  if (!info) return null;
  const read = await readSidecar(sidecarPath(full));
  const summary = summarizeDocument(path.basename(full), read.sidecar, read.state);
  if (!canSeeDocument(user, summary, folder)) return null;
  return summary;
}

/**
 * Remove one PDF and the .json and .csv with the same stem from the current folder.
 * A missing companion is ignored. Files outside that folder are left alone.
 * @param {{ root: string, folder: string, filename: string, user: { username: string, templates?: string[] } }} input
 */
export async function deleteDocument({ root, folder, filename, user }) {
  if (!FOLDERS.includes(folder)) throw new ShareError('Document not found', 404);
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const pdfPath = containedFile(root, folder, name);
  const group = pdfPath ? documentGroup(pdfPath) : null;
  if (!group) throw new ShareError('Document not found', 404);

  const info = await realFileInside(group.pdf);
  if (!info) throw new ShareError('Document not found', 404);
  const read = await readSidecar(group.json);
  const summary = summarizeDocument(name, read.sidecar, read.state);
  if (!canSeeDocument(user, summary, folder)) throw new ShareError('Document not found', 404);

  const folderDir = folderDirectory(root, folder);
  if (!folderDir) throw new ShareError('Document not found', 404);
  /** @type {string[]} */
  const removed = [];
  for (const target of [group.csv, group.json, group.pdf]) {
    if (await removeFolderEntry(target, folderDir)) removed.push(path.basename(target));
  }
  if (!removed.includes(name)) throw new ShareError('Document not found', 404);
  return { filename: name, folder, removed };
}

/**
 * Delete every selected PDF and the JSON and CSV with the same stem.
 * Files the user cannot see are skipped and reported. Other files stay.
 * @param {{ root: string, folder: string, filenames: string[], user: { username: string, templates?: string[] } }} input
 */
export async function deleteDocuments({ root, folder, filenames, user }) {
  /** @type {string[]} */
  const unique = [];
  const seen = new Set();
  for (const raw of filenames || []) {
    const name = safePdfName(String(raw || ''));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) throw new ShareError('Choose a document to delete');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  /** @type {string[]} */
  const removed = [];
  /** @type {string[]} */
  const failed = [];
  for (const name of unique) {
    try {
      const result = await deleteDocument({ root, folder, filename: name, user });
      removed.push(result.filename);
    } catch {
      failed.push(name);
    }
  }
  if (removed.length === 0) throw new ShareError('Document not found', 404);
  return { folder, removed, failed };
}

/**
 * Move one review PDF and the .json and .csv with the same stem to processed.
 * A missing companion is skipped. The sidecar is not rewritten and no template CSV is appended.
 * @param {{ root: string, filename: string, user: { username: string, templates?: string[] } }} input
 */
export async function moveDocument({ root, filename, user }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const srcPdf = containedFile(root, 'review', name);
  const destPdf = containedFile(root, 'processed', name);
  const srcGroup = srcPdf ? documentGroup(srcPdf) : null;
  const destGroup = destPdf ? documentGroup(destPdf) : null;
  if (!srcGroup || !destGroup) throw new ShareError('Document not found', 404);

  const reviewDir = folderDirectory(root, 'review');
  if (!reviewDir) throw new ShareError('Document not found', 404);
  if ((await folderEntryKind(srcGroup.pdf, reviewDir)) !== 'file') {
    throw new ShareError('Document not found', 404);
  }
  const read = await readSidecar(srcGroup.json);
  const summary = summarizeDocument(name, read.sidecar, read.state);
  if (!canSeeDocument(user, summary, 'review')) throw new ShareError('Document not found', 404);

  const pairs = [
    [srcGroup.csv, destGroup.csv],
    [srcGroup.json, destGroup.json],
    [srcGroup.pdf, destGroup.pdf]
  ];
  /** @type {{ fromPath: string, toPath: string }[]} */
  const planned = [];
  for (const [fromPath, toPath] of pairs) {
    const kind = await folderEntryKind(fromPath, reviewDir);
    if (kind === 'missing' || kind === 'other') continue;
    if (kind !== 'file' && kind !== 'symlink') throw new ShareError('Document not found', 404);
    if (await pathExists(toPath)) {
      throw new ShareError(`${path.basename(toPath)} is already in processed`);
    }
    planned.push({ fromPath, toPath });
  }
  if (!planned.some((entry) => path.basename(entry.fromPath) === name)) {
    throw new ShareError('Document not found', 404);
  }

  await mkdir(path.dirname(destPdf), { recursive: true });
  /** @type {{ fromPath: string, toPath: string }[]} */
  const done = [];
  try {
    for (const entry of planned) {
      if (await pathExists(entry.toPath)) {
        throw new ShareError(`${path.basename(entry.toPath)} is already in processed`);
      }
      await moveEntry(entry.fromPath, entry.toPath);
      done.push(entry);
    }
  } catch (error) {
    for (const entry of done.reverse()) {
      try {
        if (await pathExists(entry.toPath)) await moveEntry(entry.toPath, entry.fromPath);
      } catch (rollbackError) {
        console.error(rollbackError);
      }
    }
    throw error;
  }

  return { filename: name, moved: planned.map((entry) => path.basename(entry.fromPath)) };
}

/**
 * Move each selected review PDF and the JSON and CSV with the same stem to processed.
 * Files the user cannot see are skipped and reported. Other folders are refused.
 * @param {{ root: string, from: string, to: string, filenames: string[], user: { username: string, templates?: string[] } }} input
 */
export async function moveDocuments({ root, from, to, filenames, user }) {
  if (from !== 'review' || to !== 'processed') {
    throw new ShareError('Documents can only be moved from review to processed');
  }

  /** @type {string[]} */
  const unique = [];
  const seen = new Set();
  for (const raw of filenames || []) {
    const name = safePdfName(String(raw || ''));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) throw new ShareError('Choose a document to move');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  /** @type {string[]} */
  const moved = [];
  /** @type {string[]} */
  const failed = [];
  /** @type {unknown} */
  let lastError = null;
  for (const name of unique) {
    try {
      const result = await moveDocument({ root, filename: name, user });
      moved.push(result.filename);
    } catch (cause) {
      failed.push(name);
      lastError = cause;
    }
  }
  if (moved.length === 0) {
    if (lastError instanceof ShareError || lastError?.name === 'ShareError') throw lastError;
    throw new ShareError('Document not found', 404);
  }
  return { from, to, moved, failed };
}

/**
 * @param {string} root
 * @param {string} folder
 */
async function listDocuments(root, folder) {
  const dir = folderDirectory(root, folder);
  if (!dir) return { missing: true, error: null, documents: [] };
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true, error: null, documents: [] };
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { missing: false, error: 'not readable', documents: [] };
    }
    throw error;
  }

  const pdfs = names
    .filter((name) => safePdfName(name))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const documents = [];
  for (const filename of pdfs) {
    const full = path.join(dir, filename);
    const info = await realFileInside(full);
    if (!info) continue;
    const read = await readSidecar(sidecarPath(full));
    documents.push(summarizeDocument(filename, read.sidecar, read.state));
  }
  return { missing: false, error: null, documents };
}

/**
 * @param {Map<string, any>} templates
 * @param {any} doc
 */
function withTemplate(doc, templates) {
  const template = doc.template_id ? templates.get(doc.template_id) : null;
  return {
    ...doc,
    template_name: template?.name || '',
    fields: orderFields(doc.fieldList, template?.fields || [])
  };
}

/** Template ids from the share templates directory. */
export async function listTemplateIds(root) {
  const index = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  return [...index.keys()].sort((a, b) => a.localeCompare(b));
}

/** @param {string} templatesDir */
async function loadTemplateIndex(templatesDir) {
  /** @type {Map<string, ReturnType<typeof parseTemplate>>} */
  const index = new Map();
  let names = [];
  try {
    names = await readdir(templatesDir);
  } catch {
    return index;
  }
  names.sort();
  for (const name of names) {
    if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    try {
      const parsed = JSON.parse(await readFile(path.join(templatesDir, name), 'utf8'));
      const template = parseTemplate(parsed);
      if (template && !index.has(template.id)) index.set(template.id, template);
    } catch (error) {
      console.error(`Skipping template ${name}: ${error.message}`);
    }
  }
  return index;
}

/**
 * @param {NonNullable<ReturnType<typeof parseTemplate>>} template
 * @param {string} templatesDir
 * @param {any} sidecar
 */
async function appendTemplateCsv(template, templatesDir, sidecar) {
  const csvPath = resolveOutputPath(template.output.path, templatesDir);
  if (!csvPath) throw new ShareError(`Template ${template.id} has an empty CSV path`);
  const parent = path.dirname(csvPath);
  if (parent && parent !== '.') await mkdir(parent, { recursive: true });

  let includeHeader = true;
  try {
    const info = await stat(csvPath);
    includeHeader = info.size === 0;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  /** @type {Record<string, string>} */
  const valuesByName = {};
  const fieldNames = template.fields.map((field) => field.name);
  for (const fieldName of fieldNames) valuesByName[fieldName] = fieldText(sidecar, fieldName);
  await appendFile(csvPath, csvDocument({ fieldNames, valuesByName, includeHeader }));
}

/** @param {string} jsonPath */
async function readSidecar(jsonPath) {
  let raw;
  try {
    raw = await readFile(jsonPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { state: 'missing', sidecar: null, raw: null };
    return { state: 'unreadable', sidecar: null, raw: null };
  }
  try {
    return { state: 'ok', sidecar: JSON.parse(raw), raw };
  } catch {
    return { state: 'invalid', sidecar: null, raw };
  }
}

/**
 * Delete a regular file or a symlink that sits directly in the folder.
 * Directories and paths that resolve outside the folder are left in place.
 * @param {string} full
 * @param {string} folderDir
 */
async function removeFolderEntry(full, folderDir) {
  const resolved = path.resolve(full);
  if (path.dirname(resolved) !== path.resolve(folderDir)) return false;
  let linked;
  try {
    linked = await lstat(resolved);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (linked.isSymbolicLink()) {
    await unlink(resolved);
    return true;
  }
  if (!linked.isFile()) return false;
  const info = await realFileInside(resolved);
  if (!info) return false;
  await unlink(resolved);
  return true;
}

/** Follow a file only when the real path is still the same directory entry. */
async function realFileInside(full) {
  let linked;
  try {
    linked = await lstat(full);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (linked.isSymbolicLink() || !linked.isFile()) return null;
  const real = await realpath(full);
  const realDir = await realpath(path.dirname(full));
  if (path.dirname(real) !== realDir) return null;
  const info = await stat(real);
  if (!info.isFile()) return null;
  return { path: real, size: info.size };
}

/**
 * Classify one directory entry without following links.
 * `file` is a regular file whose real path stays in the folder.
 * @param {string} full
 * @param {string} folderDir
 */
async function folderEntryKind(full, folderDir) {
  const resolved = path.resolve(full);
  if (path.dirname(resolved) !== path.resolve(folderDir)) return 'outside';
  let linked;
  try {
    linked = await lstat(resolved);
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    throw error;
  }
  if (linked.isSymbolicLink()) return 'symlink';
  if (!linked.isFile()) return 'other';
  const info = await realFileInside(resolved);
  return info ? 'file' : 'outside';
}

/** @param {string} file */
async function pathExists(file) {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

/** @param {string} from @param {string} to */
async function moveFile(from, to) {
  try {
    await rename(from, to);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await copyFile(from, to);
    await unlink(from);
  }
}

/** Move a regular file, or rename a symlink without copying its target. */
async function moveEntry(from, to) {
  const linked = await lstat(from);
  if (linked.isSymbolicLink()) {
    await rename(from, to);
    return;
  }
  await moveFile(from, to);
}

/**
 * @param {{ srcPdf: string, destPdf: string, srcJson: string, destJson: string, originalRaw: string | null }} paths
 */
async function rollback({ srcPdf, destPdf, srcJson, destJson, originalRaw }) {
  if (await exists(destPdf)) await moveFile(destPdf, srcPdf);
  if (originalRaw != null) await writeFile(srcJson, originalRaw);
  else if (await exists(srcJson)) await unlink(srcJson);
  if (await exists(destJson)) await unlink(destJson);
}

/** @param {string} file */
async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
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
