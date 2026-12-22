import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  FOLDERS,
  INTAKE_MOVE_FOLDERS,
  HR_API_FIELDS,
  JOBCARD_API_FIELDS,
  SWP_API_FIELDS,
  applyFieldEdits,
  canSeeDocument,
  fieldText,
  isAdmin,
  orderFields,
  parseTemplate,
  reviewTemplateFields,
  safeFieldName,
  safePdfName,
  summarizeDocument,
  templateFileId,
  userCanSeeTemplate
} from '../access.js';
import { assignTemplateSidecar } from '../validation.js';
import { fileholdConfigured, fileholdRequest } from '../filehold.js';
import { freePairedPdfName, isFileHoldPath, pairedNames, suffixedFileName } from '../clashName.js';
import { documentGroup, sidecarPath } from '../paths.js';
import { shareRootFrom } from '../shareLayout.js';
import { indexRowFromSummary, workspaceLists } from '../documents.js';
import { metricsLogText } from '../metrics.js';
import { forgetDocument, loadDocumentRows, recordDocument, seedDocumentsOnce } from './documents.js';
import { forgetStage, recordStage } from './metrics.js';
import { configFilePath, loadShareSettings } from './shareConfig.js';
import { ForceFileHoldError, runForceFileHold } from './forceFileHold.js';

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

/** Absolute template folders for one path field, excluding the share folder of the same role. */
function extraDirectories(templates, field, primaryDir) {
  /** @type {string[]} */
  const dirs = [];
  const primary = primaryDir ? path.resolve(primaryDir) : '';
  for (const template of templates.values()) {
    const dir = template?.[field];
    if (typeof dir !== 'string' || !dir) continue;
    const resolved = path.resolve(dir);
    if (resolved === primary || dirs.includes(resolved)) continue;
    dirs.push(resolved);
  }
  return dirs;
}

/** Department folders under the FileHold output share. Names starting with `-` are archive buckets. */
const OUTPUT_ROOT = '/mnt/fh/OutPut';
const ARCHIVE_DIR = '/mnt/fh/OutPut/-Archive';
const INPUT_ROOT = '/mnt/fh/InPut';

/**
 * OutPut directories shown in Processed.
 * A user sees the outbound folder of each template they can open.
 * An admin also sees every other department folder under that output root.
 * @param {Map<string, { id?: string, outboundDir?: string }>} templates
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {string | null} primaryDir
 * @param {string} [outputRoot]
 */
async function processedDirectories(templates, user, primaryDir, outputRoot = OUTPUT_ROOT) {
  /** @type {string[]} */
  const dirs = [];
  const primary = primaryDir ? path.resolve(primaryDir) : '';
  const root = path.resolve(outputRoot);
  /** @type {Set<string>} */
  const parents = new Set();
  for (const template of templates.values()) {
    if (!template?.id || !userCanSeeTemplate(user, template)) continue;
    const dir = template.outboundDir;
    if (typeof dir !== 'string' || !dir) continue;
    addUniqueDir(dirs, dir, primary);
    if (isAdmin(user)) parents.add(path.dirname(path.resolve(dir)));
  }
  if (isAdmin(user) && parents.has(root)) {
    let names = [];
    try {
      names = await readdir(root);
    } catch {
      names = [];
    }
    for (const name of names.sort()) {
      if (!name || name.startsWith('.') || name.startsWith('-')) continue;
      if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
      const child = path.join(root, name);
      if (await directoryExists(child)) addUniqueDir(dirs, child, primary);
    }
  }
  return dirs;
}

/** @param {string[]} dirs @param {string} dir @param {string} primary */
function addUniqueDir(dirs, dir, primary) {
  const resolved = path.resolve(dir);
  if (!resolved || resolved === primary || dirs.includes(resolved)) return;
  dirs.push(resolved);
}

/** @param {string | Record<string, string>} root */
function outputRootOf(root) {
  if (isShareMap(root) && typeof root.outputRoot === 'string' && root.outputRoot.trim()) {
    return path.resolve(root.outputRoot);
  }
  return OUTPUT_ROOT;
}

/**
 * Admin archive list. Test maps opt in with `archive` or `outputRoot`.
 * The live app share sets `source` and uses /mnt/fh/OutPut/-Archive.
 * @param {string | Record<string, string>} root
 */
function archiveDirectory(root) {
  if (!isShareMap(root)) return null;
  if (typeof root.archive === 'string') {
    const text = root.archive.trim();
    return text ? path.resolve(text) : null;
  }
  if (typeof root.outputRoot === 'string' && root.outputRoot.trim()) {
    return path.join(path.resolve(root.outputRoot), '-Archive');
  }
  if (typeof root.source === 'string') return ARCHIVE_DIR;
  return null;
}

/**
 * InPut folder scan for the users page. Tests pass `inputRoot` and do not read the live share.
 * @param {string | Record<string, string>} root
 * @param {string | null | undefined} inputRoot
 */
function accessInputRoot(root, inputRoot) {
  if (typeof inputRoot === 'string') {
    const text = inputRoot.trim();
    return text ? path.resolve(text) : null;
  }
  if (isShareMap(root) && typeof root.inputRoot === 'string' && root.inputRoot.trim()) {
    return path.resolve(root.inputRoot);
  }
  if (isShareMap(root) && typeof root.source === 'string') return INPUT_ROOT;
  return null;
}

/**
 * Delete one sidecar or CSV. A missing companion is fine.
 * A regular file or symlink that cannot be removed is an error, so the PDF
 * is not deleted or renamed while its `.json` stays behind.
 * A directory is left in place.
 * @param {string} full
 * @param {string} folderDir
 * @returns {Promise<boolean>}
 */
async function removeCompanion(full, folderDir) {
  const kind = await folderEntryKind(full, folderDir);
  if (kind === 'missing' || kind === 'other') return false;
  if (kind !== 'file' && kind !== 'symlink') {
    throw new ShareError(`Could not delete ${path.basename(full)}`);
  }
  if (!(await removeFolderEntry(full, folderDir)) || (await pathExists(full))) {
    throw new ShareError(`Could not delete ${path.basename(full)}`);
  }
  return true;
}

/**
 * Delete a same-stem JSON or CSV when that PDF is not in the folder.
 * A live PDF keeps its companions. Comparison ignores case, matching FileHold.
 * @param {string} dir
 * @param {string} filename
 */
export async function clearOrphanCompanions(dir, filename) {
  const name = safePdfName(filename);
  if (!name || typeof dir !== 'string' || !dir.trim()) return;
  const folder = path.resolve(dir);
  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (names.some((entry) => entry.toLowerCase() === name.toLowerCase())) return;
  const companions = new Set(pairedNames(name).slice(1).map((entry) => entry.toLowerCase()));
  for (const entry of names) {
    if (!companions.has(entry.toLowerCase())) continue;
    await removeCompanion(path.join(folder, entry), folder);
  }
}

/**
 * Drop leftover sidecars that would force `name-1.pdf`.
 * Stops at the first suffix whose PDF is absent and clears that stem only.
 * @param {string} dir
 * @param {string} filename
 */
async function clearBlockingOrphans(dir, filename) {
  const name = safePdfName(filename);
  if (!name) return;
  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const occupied = new Set(names.map((entry) => entry.toLowerCase()));
  for (let n = 0; n < 10000; n++) {
    const candidate = suffixedFileName(name, n);
    const [pdf] = pairedNames(candidate);
    if (occupied.has(pdf.toLowerCase())) continue;
    await clearOrphanCompanions(dir, candidate);
    return;
  }
}

/**
 * Destination PDF name. FileHold folders append the lowest free `-N`
 * when that stem's PDF, JSON, or CSV is already there. Other folders keep the name.
 * An orphan JSON or CSV is removed first so a send back to intake can reuse the stem.
 * @param {string | null | undefined} dir
 * @param {string} filename
 */
async function placedPdfName(dir, filename) {
  if (typeof dir !== 'string' || !isFileHoldPath(dir)) return filename;
  await clearBlockingOrphans(dir, filename);
  /** @type {string[]} */
  let names = [];
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const free = freePairedPdfName(filename, names);
  if (!free) throw new ShareError('No free filename');
  return free;
}

/** A PDF name inside an absolute directory. `..` and a non-directory parent are rejected. */
function fileInDirectory(dir, filename) {
  if (typeof dir !== 'string' || !dir.trim()) return null;
  const name = safePdfName(filename);
  if (!name) return null;
  const folder = path.resolve(dir);
  const full = path.resolve(folder, name);
  if (path.dirname(full) !== folder) return null;
  return full;
}

/**
 * The PDF in the share folder, or in a template folder for intake, review, exceptions, or processed.
 * The share folder wins when the same filename is in both.
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {string} filename
 * @param {Map<string, { id?: string, intakeDir?: string, reviewDir?: string, exceptionsDir?: string, outboundDir?: string }>} templates
 * @param {{ templates?: string[] } | null} [user]
 */
async function findFolderFile(root, folder, filename, templates, user = null) {
  const name = safePdfName(filename);
  if (!name) return null;
  /** @type {string[]} */
  const dirs = [];
  const primaryDir = folderDirectory(root, folder);
  if (primaryDir) dirs.push(path.resolve(primaryDir));
  /** @type {string[]} */
  let outboundDirs = [];
  if (folder === 'intake' || folder === 'review' || folder === 'exceptions') {
    const field = folder === 'intake' ? 'intakeDir' : folder === 'review' ? 'reviewDir' : 'exceptionsDir';
    dirs.push(...extraDirectories(templates, field, primaryDir));
  } else if (folder === 'processed') {
    outboundDirs = await processedDirectories(templates, user, primaryDir, outputRootOf(root));
    dirs.push(...outboundDirs);
  } else if (folder === 'archive' && isAdmin(user)) {
    const archiveDir = archiveDirectory(root);
    if (archiveDir) dirs.push(path.resolve(archiveDir));
  }
  for (const dir of dirs) {
    const full = path.resolve(dir, name);
    if (path.dirname(full) !== dir) continue;
    if (await pathExists(full)) return { path: full, dir, outbound: outboundDirs.includes(dir) };
  }
  return null;
}

/**
 * Template file ids and sidecar ids that own one outbound directory.
 * @param {Map<string, { id?: string, sourceId?: string, outboundDir?: string }>} templates
 * @param {string} dir
 */
function outboundIdsFor(templates, dir) {
  const resolved = path.resolve(dir);
  /** @type {string[]} */
  const ids = [];
  for (const template of uniqueTemplates(templates)) {
    if (!template?.outboundDir || path.resolve(template.outboundDir) !== resolved) continue;
    for (const value of [template.id, template.sourceId]) {
      if (typeof value === 'string' && value.trim() && !ids.includes(value)) ids.push(value);
    }
  }
  return ids;
}

/**
 * @param {string | null | undefined} primary
 * @param {string[]} extras
 * @param {Map<string, { id?: string, sourceId?: string, outboundDir?: string }>} [templates]
 * @param {boolean} [outbound]
 */
function seedDirs(primary, extras, templates, outbound = false) {
  /** @type {{ dir: string, outbound: boolean, outboundIds: string[] }[]} */
  const dirs = [];
  if (primary) dirs.push({ dir: path.resolve(primary), outbound: false, outboundIds: [] });
  for (const dir of extras || []) {
    dirs.push({
      dir,
      outbound,
      outboundIds: outbound && templates ? outboundIdsFor(templates, dir) : []
    });
  }
  return dirs;
}

/**
 * One-time sidecar read for the document index. Permission errors throw so the seed flag stays unset.
 * @param {string | Record<string, string>} root
 */
export async function collectDocumentSeed(root) {
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const admin = { username: 'seed', templates: ['*'] };
  const archive = archiveDirectory(root);
  /** @type {{ folder: string, dirs: { dir: string, outbound: boolean, outboundIds: string[] }[] }[]} */
  const groups = [
    { folder: 'archive', dirs: archive ? seedDirs(archive, []) : [] },
    {
      folder: 'intake',
      dirs: seedDirs(folderDirectory(root, 'intake'), extraDirectories(templates, 'intakeDir', folderDirectory(root, 'intake')))
    },
    {
      folder: 'review',
      dirs: seedDirs(folderDirectory(root, 'review'), extraDirectories(templates, 'reviewDir', folderDirectory(root, 'review')))
    },
    {
      folder: 'exceptions',
      dirs: seedDirs(
        folderDirectory(root, 'exceptions'),
        extraDirectories(templates, 'exceptionsDir', folderDirectory(root, 'exceptions'))
      )
    },
    {
      folder: 'processed',
      dirs: seedDirs(
        folderDirectory(root, 'processed'),
        await processedDirectories(templates, admin, folderDirectory(root, 'processed'), outputRootOf(root)),
        templates,
        true
      )
    }
  ];
  /** @type {any[]} */
  const rows = [];
  for (const group of groups) {
    const seen = new Set();
    for (const entry of group.dirs) {
      const listed = await listDirectory(entry.dir);
      if (listed.error) throw new Error('not readable');
      for (const doc of listed.documents) {
        if (seen.has(doc.filename)) continue;
        seen.add(doc.filename);
        const summary = withTemplate(doc, templates);
        const row = indexRowFromSummary({
          folder: group.folder,
          filename: doc.filename,
          summary,
          outbound: entry.outbound,
          outboundIds: entry.outboundIds,
          at: summary.processed_at || null
        });
        if (row) rows.push(row);
      }
    }
  }
  return rows;
}

/**
 * The file move has already succeeded. A database failure is logged inside recordDocument.
 * @param {{ fromFolder: string, fromFilename: string, folder: string, filename: string, summary: any, outbound?: boolean, outboundIds?: string[], at?: Date }} input
 */
async function rememberDocument(input) {
  const row = indexRowFromSummary(input);
  if (!row) return;
  await recordDocument({ fromFolder: input.fromFolder, fromFilename: input.fromFilename, ...row, at: input.at });
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} dir
 */
function leavesShareProcessed(root, dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const primary = folderDirectory(root, 'processed');
  if (!primary) return true;
  return path.resolve(dir) !== path.resolve(primary);
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {{ username: string, templates?: string[] }} user
 */
async function loadIndexedWorkspace(root, folder, user) {
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const listed = workspaceLists(await loadDocumentRows({ user, templates }), folder, user, templates);
  /** @type {{ id: string, missing: boolean, error: string | null, count: number }[]} */
  const folders = [];
  for (const item of listed.folders) {
    if (item.id === 'templates') {
      folders.push(item);
      continue;
    }
    const dir = item.id === 'archive' ? archiveDirectory(root) : folderDirectory(root, item.id);
    const exists = dir ? await directoryExists(dir) : false;
    folders.push({ ...item, missing: !exists && item.count === 0 });
  }
  return {
    root: displayRoot(root),
    shareMissing: false,
    folders,
    documents: listed.documents
  };
}

/**
 * @param {string | Record<string, string>} root
 */
function unavailableWorkspace(root) {
  return {
    root: displayRoot(root),
    shareMissing: false,
    folders: FOLDERS.map((id) => ({ id, missing: false, error: 'Document index is unavailable.', count: 0 })),
    documents: []
  };
}

/**
 * Folder lists come from the document index. Tests set TM_SCAN_DOCUMENTS=off and keep reading the share.
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {{ username: string, templates?: string[] }} user
 */
export async function loadWorkspace(root, folder, user) {
  if (process.env.TM_SCAN_DOCUMENTS === 'off') return loadWorkspaceFromShare(root, folder, user);
  const shareMissing = isShareMap(root)
    ? !(await directoryExists(displayRoot(root)))
    : !(await directoryExists(root));
  if (shareMissing) {
    return {
      root: displayRoot(root),
      shareMissing: true,
      folders: FOLDERS.map((id) => ({ id, missing: true, error: null, count: 0 })),
      documents: []
    };
  }
  try {
    await seedDocumentsOnce(() => collectDocumentSeed(root));
    return await loadIndexedWorkspace(root, folder, user);
  } catch (error) {
    console.error('documents', metricsLogText(error));
    return unavailableWorkspace(root);
  }
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {{ username: string, templates?: string[] }} user
 */
async function loadWorkspaceFromShare(root, folder, user) {
  const shareMissing = isShareMap(root)
    ? !(await directoryExists(displayRoot(root)))
    : !(await directoryExists(root));
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const extraIntake = extraDirectories(templates, 'intakeDir', folderDirectory(root, 'intake'));
  const extraReview = extraDirectories(templates, 'reviewDir', folderDirectory(root, 'review'));
  const extraExceptions = extraDirectories(templates, 'exceptionsDir', folderDirectory(root, 'exceptions'));
  const extraProcessed = await processedDirectories(
    templates,
    user,
    folderDirectory(root, 'processed'),
    outputRootOf(root)
  );
  const listed = await Promise.all(
    FOLDERS.map(async (id) => {
      const extras =
        id === 'intake'
          ? extraIntake
          : id === 'review'
            ? extraReview
            : id === 'exceptions'
              ? extraExceptions
              : id === 'processed'
                ? extraProcessed
                : [];
      // The open folder is the only one that reads sidecars. Other badges count
      // PDF names, so a large drop does not make every folder change re-read it.
      if (id !== folder && isAdmin(user)) {
        const counted =
          id === 'archive'
            ? await countPdfNames(archiveDirectory(root), [])
            : await countPdfNames(folderDirectory(root, id), extras);
        return { id, missing: counted.missing, error: counted.error, count: counted.count, documents: [] };
      }
      if (id === 'archive') {
        const dir = isAdmin(user) ? archiveDirectory(root) : null;
        const result = dir ? await listDirectory(dir) : { missing: true, error: null, documents: [] };
        const visible = isAdmin(user) ? result.documents.map((doc) => withTemplate(doc, templates)) : [];
        return {
          id,
          missing: result.missing,
          error: result.error,
          count: visible.length,
          documents: id === folder ? visible : []
        };
      }
      const result = await listDocuments(root, id, extras);
      const visible = result.documents
        .map((doc) => withTemplate(doc, templates))
        .filter((doc) => canSeeDocument(user, doc, id) || (id === 'processed' && doc.outbound));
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
 * Save the edited fields and move the PDF and sidecar to processed.
 * FileHold is not called here. The scan server posts processed PDFs on its poll.
 * @param {{ root: string | Record<string, string>, filename: string, edits: Record<string, string>, user: { username: string, templates?: string[] }, now?: Date }} input
 */
export async function approveDocument({ root, filename, edits, user, now = new Date() }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);

  const templatesDir = folderDirectory(root, 'templates') || '';
  const templates = await loadTemplateIndex(templatesDir);
  const located = await findFolderFile(root, 'review', name, templates);
  if (!located) throw new ShareError('Document not found', 404);
  const srcPdf = located.path;

  const srcInfo = await realFileInside(srcPdf);
  if (!srcInfo) throw new ShareError('Document not found', 404);

  const srcJson = sidecarPath(srcPdf);
  const read = await readSidecar(srcJson);
  if (read.state === 'invalid' || read.state === 'unreadable') {
    throw new ShareError('Sidecar JSON could not be read');
  }

  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, 'review')) throw new ShareError('Document not found', 404);

  const template = summary.template_id ? templates.get(summary.template_id) : null;
  if (summary.template_id && !template) {
    throw new ShareError(`Template ${summary.template_id} was not found`);
  }

  // The form also shows rename and FileHold placeholders, such as part_code,
  // which are not entries in template.fields and are absent until first saved.
  const allowed = new Set([
    ...summary.fieldList.map((field) => field.name),
    ...reviewTemplateFields(template).map((field) => field.name)
  ]);
  const templateId = String(summary.template_id || '').toLowerCase();
  if (templateId === 'swp') {
    for (const name of SWP_API_FIELDS) allowed.add(name);
  } else if (templateId === 'hr-trainingplan') {
    for (const name of HR_API_FIELDS) allowed.add(name);
  } else if (templateId === 'production_jobcard') {
    for (const name of JOBCARD_API_FIELDS) allowed.add(name);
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
  }

  const prepared = template && fileholdConfigured(template) ? fileholdRequest(template, updated, now) : null;
  if (prepared && !prepared.ok) {
    await rememberFileHoldError(srcJson, prepared.error);
    throw new ShareError(prepared.error);
  }

  const archiveName = prepared?.ok ? prepared.archiveName : name;
  const outboundDir = template?.outboundDir || folderDirectory(root, 'processed');
  const placedName = await placedPdfName(outboundDir, archiveName);
  const finalPdf = fileInDirectory(outboundDir, placedName);
  const finalJson = finalPdf ? sidecarPath(finalPdf) : null;
  if (!finalPdf || !finalJson) throw new ShareError('FileHold document name is not ready');
  if (!isFileHoldPath(outboundDir || '') && (await exists(finalPdf) || await exists(finalJson))) {
    throw new ShareError(`${archiveName} is already in processed`);
  }

  const originalRaw = read.raw;
  await mkdir(path.dirname(finalPdf), { recursive: true });
  try {
    await moveFile(srcPdf, finalPdf);
    await writeFile(finalJson, `${JSON.stringify(updated, null, 2)}\n`);
    if (originalRaw != null && srcJson !== finalJson) await unlink(srcJson);
  } catch (error) {
    try {
      await rollback({ srcPdf, destPdf: finalPdf, srcJson, destJson: finalJson, originalRaw });
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }

  await recordStage({
    fromFilename: name,
    filename: placedName,
    templateId: summary.template_id,
    status: 'processed',
    at: now
  });
  const indexed = withTemplate(summarizeDocument(placedName, updated, 'ok'), templates);
  const outbound = leavesShareProcessed(root, outboundDir || '');
  await rememberDocument({
    fromFolder: 'review',
    fromFilename: name,
    folder: 'processed',
    filename: placedName,
    summary: indexed,
    outbound,
    outboundIds: outbound ? outboundIdsFor(templates, outboundDir || '') : [],
    at: now
  });
  return { filename: placedName, queued: Boolean(prepared?.ok) };
}

/**
 * A missing, empty, invalid, or unreadable sidecar is replaced rather than edited.
 * @param {{ state?: string, sidecar?: unknown }} read
 */
function sidecarNeedsReplacement(read) {
  if (!read || read.state !== 'ok') return true;
  const sidecar = read.sidecar;
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) return true;
  return Object.keys(sidecar).length === 0;
}

/**
 * New sidecar for an exceptions PDF that had nothing usable to keep.
 * @param {{ id: string, sourceId?: string, fields?: { name: string }[] }} template
 * @param {string} filename
 * @param {string} processedAt
 */
function freshAssignedSidecar(template, filename, processedAt) {
  return {
    ...assignTemplateSidecar({}, template, filename, processedAt),
    status: 'matched'
  };
}

/**
 * Assign a template to an exceptions PDF and move it into that template's review folder.
 * A missing, empty, invalid, or unreadable sidecar is replaced with a new matched sidecar.
 * @param {{ root: string | Record<string, string>, filename: string, templateId: string, user: { username: string, templates?: string[] }, now?: Date }} input
 */
export async function assignTemplateDocument({ root, filename, templateId, user, now = new Date() }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);

  const templatesDir = folderDirectory(root, 'templates') || '';
  const templates = await loadTemplateIndex(templatesDir);
  const located = await findFolderFile(root, 'exceptions', name, templates);
  if (!located) throw new ShareError('Document not found', 404);
  const srcPdf = located.path;

  const srcInfo = await realFileInside(srcPdf);
  if (!srcInfo) throw new ShareError('Document not found', 404);

  const srcJson = sidecarPath(srcPdf);
  const read = await readSidecar(srcJson);

  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, 'exceptions')) throw new ShareError('Document not found', 404);

  const template = templates.get(String(templateId || '').trim());
  if (!template) {
    throw new ShareError('Select a valid template', 400);
  }
  if (!userCanSeeTemplate(user, template)) {
    throw new ShareError('Template access denied', 403);
  }

  const updated = sidecarNeedsReplacement(read)
    ? freshAssignedSidecar(template, name, now.toISOString())
    : assignTemplateSidecar(read.sidecar, template, name, now.toISOString());

  const reviewDir = template.reviewDir || folderDirectory(root, 'review');
  const placedName = await placedPdfName(reviewDir, name);
  const destPdf = fileInDirectory(reviewDir, placedName);
  const destJson = destPdf ? sidecarPath(destPdf) : null;
  if (!destPdf || !destJson) throw new ShareError('Document not found', 404);
  if (!isFileHoldPath(reviewDir || '') && (await exists(destPdf) || await exists(destJson))) {
    throw new ShareError(`${name} is already in review`);
  }

  const hadSidecar = read.state !== 'missing';
  const preserveSourceSidecar = read.state === 'unreadable';
  const originalRaw = preserveSourceSidecar ? null : read.raw;
  await mkdir(path.dirname(destPdf), { recursive: true });
  try {
    await moveFile(srcPdf, destPdf);
    await writeFile(destJson, `${JSON.stringify(updated, null, 2)}\n`);
    if (hadSidecar && srcJson !== destJson) {
      try {
        await unlink(srcJson);
      } catch (error) {
        if (error.code !== 'ENOENT' && preserveSourceSidecar) console.error(error);
        else if (error.code !== 'ENOENT') throw error;
      }
    }
  } catch (error) {
    try {
      await rollback({ srcPdf, destPdf, srcJson, destJson, originalRaw, preserveSourceSidecar });
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }

  await recordStage({
    fromFilename: name,
    filename: placedName,
    templateId: template.sourceId || template.id,
    status: 'review',
    at: now
  });
  await rememberDocument({
    fromFolder: 'exceptions',
    fromFilename: name,
    folder: 'review',
    filename: placedName,
    summary: withTemplate(summarizeDocument(placedName, updated, 'ok'), templates),
    at: now
  });
  return { filename: placedName, templateId: template.id, templateName: template.name };
}

/** @param {string} jsonPath @param {string} message */
async function rememberFileHoldError(jsonPath, message) {
  const read = await readSidecar(jsonPath);
  if (read.state !== 'ok' || !read.sidecar || typeof read.sidecar !== 'object') return;
  const next = { ...read.sidecar, filehold_error: message };
  await writeFile(jsonPath, `${JSON.stringify(next, null, 2)}\n`);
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
  const templates = await templatesForFolder(root, folder);
  const located = await findFolderFile(root, folder, filename, templates, user);
  const full = located?.path;
  if (!full) return null;
  const info = await realFileInside(full);
  if (!info) return null;
  const read = await readSidecar(sidecarPath(full));
  const summary = withTemplate(summarizeDocument(path.basename(full), read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, folder) && !located.outbound) return null;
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
  const templates = await templatesForFolder(root, folder);
  const located = await findFolderFile(root, folder, filename, templates, user);
  const full = located?.path;
  if (!full) return null;
  const info = await realFileInside(full);
  if (!info) return null;
  const read = await readSidecar(sidecarPath(full));
  const summary = withTemplate(summarizeDocument(path.basename(full), read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, folder) && !located.outbound) return null;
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
  const templates = await templatesForFolder(root, folder);
  const located = await findFolderFile(root, folder, name, templates, user);
  const group = located ? documentGroup(located.path) : null;
  if (!group || !located) throw new ShareError('Document not found', 404);

  const info = await realFileInside(group.pdf);
  if (!info) throw new ShareError('Document not found', 404);
  const read = await readSidecar(group.json);
  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, folder) && !located.outbound) throw new ShareError('Document not found', 404);

  const folderDir = located.dir;
  /** @type {string[]} */
  const removed = [];
  for (const target of [group.csv, group.json]) {
    if (await removeCompanion(target, folderDir)) removed.push(path.basename(target));
  }
  if (!(await removeFolderEntry(group.pdf, folderDir))) throw new ShareError('Document not found', 404);
  removed.push(name);
  await forgetStage(name);
  await forgetDocument(folder, name);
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
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const located = await findFolderFile(root, 'review', name, templates);
  const srcPdf = located?.path;
  const srcGroup = srcPdf ? documentGroup(srcPdf) : null;
  if (!srcGroup || !located) throw new ShareError('Document not found', 404);

  const reviewDir = located.dir;
  if ((await folderEntryKind(srcGroup.pdf, reviewDir)) !== 'file') {
    throw new ShareError('Document not found', 404);
  }
  const read = await readSidecar(srcGroup.json);
  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, 'review')) throw new ShareError('Document not found', 404);

  const template = summary.template_id ? templates.get(summary.template_id) : null;
  const outboundDir = template?.outboundDir || folderDirectory(root, 'processed');
  const placedName = await placedPdfName(outboundDir, name);
  const destPdf = fileInDirectory(outboundDir, placedName);
  const destGroup = destPdf ? documentGroup(destPdf) : null;
  if (!destPdf || !destGroup) throw new ShareError('Document not found', 404);
  const fileHoldDest = isFileHoldPath(outboundDir || '');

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
    if (!fileHoldDest && (await pathExists(toPath))) {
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
      if (!fileHoldDest && (await pathExists(entry.toPath))) {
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

  const movedAt = new Date();
  await recordStage({
    fromFilename: name,
    filename: placedName,
    templateId: summary.template_id,
    status: 'processed',
    at: movedAt
  });
  const outbound = leavesShareProcessed(root, outboundDir || '');
  await rememberDocument({
    fromFolder: 'review',
    fromFilename: name,
    folder: 'processed',
    filename: placedName,
    summary: { ...summary, filename: placedName },
    outbound,
    outboundIds: outbound ? outboundIdsFor(templates, outboundDir || '') : [],
    at: movedAt
  });
  return { filename: placedName, moved: planned.map((entry) => path.basename(entry.fromPath)) };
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
 * Intake folder for an exceptions PDF.
 * The directory that holds the PDF picks the template. Several templates can
 * share that exceptions folder when they share one intake. A sidecar template
 * id breaks a tie. A PDF in the share exceptions folder goes back to the share intake.
 * @param {{ directory: string, templates: Map<string, { exceptionsDir?: string, intakeDir?: string }>, shareExceptions?: string | null, shareIntake?: string | null, templateId?: string | null }} input
 */
export function intakeDirectoryForException({ directory, templates, shareExceptions, shareIntake, templateId }) {
  const dir = path.resolve(directory);
  /** @type {{ exceptionsDir?: string, intakeDir?: string }[]} */
  const owners = [];
  const seen = new Set();
  for (const template of templates.values()) {
    if (!template || seen.has(template)) continue;
    seen.add(template);
    if (!template.exceptionsDir || path.resolve(template.exceptionsDir) !== dir) continue;
    owners.push(template);
  }

  const named = templateId ? templates.get(String(templateId)) : null;
  if (named?.intakeDir && owners.includes(named)) return path.resolve(named.intakeDir);

  /** @type {string[]} */
  const intakes = [];
  for (const template of owners) {
    if (!template.intakeDir) continue;
    const intake = path.resolve(template.intakeDir);
    if (!intakes.includes(intake)) intakes.push(intake);
  }
  if (intakes.length === 1) return intakes[0];
  if (intakes.length > 1) throw new ShareError('Template intake is ambiguous');

  const shareExc = shareExceptions ? path.resolve(shareExceptions) : '';
  const shareIn = shareIntake ? path.resolve(shareIntake) : '';
  if (shareIn && shareExc && dir === shareExc) return shareIn;
  throw new ShareError('This document has no template intake folder');
}

/**
 * Move one exceptions PDF back to its template intake and delete the sidecar.
 * The scanner's next poll treats a PDF with no sidecar as a new document.
 * @param {{ root: string | Record<string, string>, filename: string, user: { username: string, templates?: string[] } }} input
 */
async function retryDetectDocument({ root, filename, user }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const located = await findFolderFile(root, 'exceptions', name, templates);
  if (!located) throw new ShareError('Document not found', 404);
  const group = documentGroup(located.path);
  if (!group) throw new ShareError('Document not found', 404);
  if ((await folderEntryKind(group.pdf, located.dir)) !== 'file') {
    throw new ShareError('Document not found', 404);
  }

  const read = await readSidecar(group.json);
  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, 'exceptions')) throw new ShareError('Document not found', 404);

  const intakeDir = intakeDirectoryForException({
    directory: located.dir,
    templates,
    shareExceptions: folderDirectory(root, 'exceptions'),
    shareIntake: folderDirectory(root, 'intake'),
    templateId: summary.template_id
  });
  const placedName = await placedPdfName(intakeDir, name);
  const destPdf = fileInDirectory(intakeDir, placedName);
  if (!destPdf) throw new ShareError('This document has no template intake folder');
  if (path.resolve(path.dirname(destPdf)) === path.resolve(located.dir)) {
    throw new ShareError('This document has no template intake folder');
  }
  if (!isFileHoldPath(intakeDir) && (await pathExists(destPdf))) {
    throw new ShareError(`${name} is already in intake`);
  }

  await mkdir(intakeDir, { recursive: true });
  try {
    const destGroup = documentGroup(destPdf);
    if (destGroup) {
      await removeCompanion(destGroup.json, intakeDir);
      await removeCompanion(destGroup.csv, intakeDir);
    }
    await moveEntry(group.pdf, destPdf);
    await removeCompanion(group.json, located.dir);
    await removeCompanion(group.csv, located.dir);
  } catch (error) {
    try {
      if (await pathExists(destPdf)) await moveEntry(destPdf, group.pdf);
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }
  const returnedAt = new Date();
  await recordStage({
    fromFilename: name,
    filename: placedName,
    templateId: summary.template_id,
    status: 'intake',
    at: returnedAt
  });
  await rememberDocument({
    fromFolder: 'exceptions',
    fromFilename: name,
    folder: 'intake',
    filename: placedName,
    summary: summarizeDocument(placedName, null, 'missing'),
    at: returnedAt
  });
  return { filename: placedName };
}

/**
 * Return selected exception PDFs to their template intake folders and delete the sidecars.
 * The scanner detects each PDF again on its next poll.
 * @param {{ root: string | Record<string, string>, filenames: string[], user: { username: string, templates?: string[] } }} input
 */
export async function retryDetectDocuments({ root, filenames, user }) {
  /** @type {string[]} */
  const unique = [];
  const seen = new Set();
  for (const raw of filenames || []) {
    const name = safePdfName(String(raw || ''));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) throw new ShareError('Choose a document to retry');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  /** @type {string[]} */
  const retried = [];
  /** @type {string[]} */
  const failed = [];
  /** @type {unknown} */
  let lastError = null;
  for (const name of unique) {
    try {
      const result = await retryDetectDocument({ root, filename: name, user });
      retried.push(result.filename);
    } catch (cause) {
      failed.push(name);
      lastError = cause;
    }
  }
  if (retried.length === 0) {
    if (lastError instanceof ShareError || lastError?.name === 'ShareError') throw lastError;
    throw new ShareError('Document not found', 404);
  }
  return { retried, failed };
}

/**
 * Move one review or exceptions PDF to the selected template's intake and
 * leave a `.force` file so the scanner extracts that template instead of classifying.
 * @param {{ root: string | Record<string, string>, folder: string, filename: string, templateId: string, user: { username: string, templates?: string[] } }} input
 */
export async function redetectDocument({ root, folder, filename, templateId, user }) {
  if (!isAdmin(user)) throw new ShareError('Admin only', 403);
  if (folder !== 'review' && folder !== 'exceptions') throw new ShareError('Document not found', 404);
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const template = templates.get(String(templateId || '').trim());
  if (!template) throw new ShareError('Select a valid template', 400);
  const forcedId = String(template.sourceId || template.id || '').trim();
  if (!forcedId || !/^[A-Za-z0-9_-]{1,64}$/.test(forcedId)) {
    throw new ShareError('Select a valid template', 400);
  }

  const located = await findFolderFile(root, folder, name, templates);
  if (!located) throw new ShareError('Document not found', 404);
  const group = documentGroup(located.path);
  if (!group) throw new ShareError('Document not found', 404);
  if ((await folderEntryKind(group.pdf, located.dir)) !== 'file') {
    throw new ShareError('Document not found', 404);
  }
  const read = await readSidecar(group.json);
  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, folder)) throw new ShareError('Document not found', 404);

  const intakeDir = intakeDirectoryForRedetect({
    template,
    templates,
    shareIntake: folderDirectory(root, 'intake')
  });
  if (path.resolve(located.dir) === path.resolve(intakeDir)) {
    throw new ShareError('This document is already in intake');
  }
  const placedName = await placedPdfName(intakeDir, name);
  const destPdf = fileInDirectory(intakeDir, placedName);
  if (!destPdf) throw new ShareError('This document has no template intake folder');
  if (!isFileHoldPath(intakeDir) && (await pathExists(destPdf))) {
    throw new ShareError(`${name} is already in intake`);
  }
  const destForce = path.join(path.dirname(destPdf), `${path.basename(destPdf).replace(/\.pdf$/i, '')}.force`);
  if (path.dirname(path.resolve(destForce)) !== path.resolve(intakeDir)) {
    throw new ShareError('This document has no template intake folder');
  }

  await mkdir(intakeDir, { recursive: true });
  try {
    const destGroup = documentGroup(destPdf);
    if (destGroup) {
      await removeCompanion(destGroup.json, intakeDir);
      await removeCompanion(destGroup.csv, intakeDir);
    }
    if (await pathExists(destForce)) await removeCompanion(destForce, intakeDir);
    await moveEntry(group.pdf, destPdf);
    await writeFile(destForce, `${forcedId}\n`);
    await removeCompanion(group.json, located.dir);
    await removeCompanion(group.csv, located.dir);
  } catch (error) {
    try {
      if (await pathExists(destPdf) && !(await pathExists(group.pdf))) await moveEntry(destPdf, group.pdf);
      if (await pathExists(destForce)) await unlink(destForce);
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }

  const returnedAt = new Date();
  await recordStage({
    fromFilename: name,
    filename: placedName,
    templateId: forcedId,
    status: 'intake',
    at: returnedAt
  });
  await rememberDocument({
    fromFolder: folder,
    fromFilename: name,
    folder: 'intake',
    filename: placedName,
    summary: summarizeDocument(placedName, null, 'missing'),
    at: returnedAt
  });
  return { filename: placedName, templateId: forcedId, templateName: template.name || forcedId };
}

/**
 * Intake folder for an admin redetect.
 * The template's own intake is used when that folder is watched.
 * A private intake is watched when this template, or another, is enabled for it.
 * Otherwise the share intake is used, including when the chosen template is turned off.
 * @param {{ template?: { intakeDir?: string } | null, templates?: Iterable<{ sourceId?: string, id?: string, enabled?: boolean, intakeDir?: string }> | { values(): Iterable<{ sourceId?: string, id?: string, enabled?: boolean, intakeDir?: string }> }, shareIntake?: string | null }} input
 */
export function intakeDirectoryForRedetect({ template, templates, shareIntake }) {
  const share = typeof shareIntake === 'string' && shareIntake.trim() ? path.resolve(shareIntake.trim()) : '';
  const own = typeof template?.intakeDir === 'string' && template.intakeDir.trim()
    ? path.resolve(template.intakeDir.trim())
    : '';
  /** @type {Set<string>} */
  const watched = new Set();
  if (share) watched.add(share);
  /** @type {Set<string>} */
  const seen = new Set();
  const values = templates && typeof templates.values === 'function' ? templates.values() : templates || [];
  for (const item of values) {
    const key = String(item?.sourceId || item?.id || '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (item?.enabled === false) continue;
    const dir = typeof item?.intakeDir === 'string' ? item.intakeDir.trim() : '';
    if (dir) watched.add(path.resolve(dir));
  }
  if (own && watched.has(own)) return own;
  if (share) return share;
  throw new ShareError('This document has no template intake folder');
}

/**
 * Intake folder for a document whose template is already known.
 * The template intake path wins. Otherwise the share intake folder is used.
 * @param {{ template?: { intakeDir?: string } | null, shareIntake?: string | null }} input
 */
export function intakeDirectoryForTemplate({ template, shareIntake }) {
  const configured = typeof template?.intakeDir === 'string' ? template.intakeDir.trim() : '';
  if (configured) return path.resolve(configured);
  const fallback = typeof shareIntake === 'string' ? shareIntake.trim() : '';
  if (fallback) return path.resolve(fallback);
  throw new ShareError('This document has no template intake folder');
}

/**
 * JSON or CSV path that shares a PDF stem and stays inside its folder.
 * @param {string} pdfPath
 * @param {string} folderDir
 * @param {'.json' | '.csv'} extension
 */
function stemCompanion(pdfPath, folderDir, extension) {
  const full = pdfPath.replace(/\.pdf$/i, extension);
  if (path.dirname(path.resolve(full)) !== path.resolve(folderDir)) return null;
  return full;
}

/**
 * Move one PDF into the share intake folder and delete its JSON and CSV.
 * A missing companion is skipped. A PDF already in intake stays put, and its local JSON and CSV are still deleted.
 * The scanner is not called.
 * @param {{ root: string | Record<string, string>, folder: string, filename: string, user: { username: string, templates?: string[] } }} input
 * @returns {Promise<{ filename: string, moved: boolean }>}
 */
async function sendDocumentToIntake({ root, folder, filename, user }) {
  if (!isAdmin(user)) throw new ShareError('Admin only', 403);
  if (!INTAKE_MOVE_FOLDERS.includes(folder)) {
    throw new ShareError('Documents can only be sent to intake from review, exceptions, processed, or archive');
  }
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const templates = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const located = await findFolderFile(root, folder, name, templates, user);
  if (!located) throw new ShareError('Document not found', 404);
  if ((await folderEntryKind(located.path, located.dir)) !== 'file') {
    throw new ShareError('Document not found', 404);
  }
  const jsonPath = stemCompanion(located.path, located.dir, '.json');
  const csvPath = stemCompanion(located.path, located.dir, '.csv');
  if (!jsonPath || !csvPath) throw new ShareError('Document not found', 404);

  const read = await readSidecar(jsonPath);
  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, folder) && !located.outbound) {
    throw new ShareError('Document not found', 404);
  }

  const intakeDir = folderDirectory(root, 'intake');
  if (!intakeDir) throw new ShareError('Intake folder is not available');
  if (path.resolve(located.dir) === path.resolve(intakeDir)) {
    throw new ShareError(`${name} is already in intake`);
  }
  const destPdf = fileInDirectory(intakeDir, name);
  if (!destPdf) throw new ShareError('Intake folder is not available');

  const sentAt = new Date();
  const intakeCsv = stemCompanion(destPdf, intakeDir, '.csv');
  const leaveInPlace = async () => {
    await removeCompanion(jsonPath, located.dir);
    await removeCompanion(csvPath, located.dir);
    if (intakeCsv) await removeCompanion(intakeCsv, intakeDir);
    await rememberDocument({
      fromFolder: folder,
      fromFilename: name,
      folder,
      filename: name,
      summary: summarizeDocument(name, null, 'missing'),
      outbound: located.outbound,
      outboundIds: located.outbound ? outboundIdsFor(templates, located.dir) : [],
      at: sentAt
    });
    return { filename: name, moved: false };
  };

  if (await pathExists(destPdf)) return leaveInPlace();

  await mkdir(intakeDir, { recursive: true });
  if (await pathExists(destPdf)) return leaveInPlace();

  await moveEntry(located.path, destPdf);
  try {
    await removeCompanion(jsonPath, located.dir);
    await removeCompanion(csvPath, located.dir);
    const intakeJson = stemCompanion(destPdf, intakeDir, '.json');
    if (intakeJson) await removeCompanion(intakeJson, intakeDir);
    if (intakeCsv) await removeCompanion(intakeCsv, intakeDir);
  } catch (error) {
    try {
      if (await pathExists(destPdf)) await moveEntry(destPdf, located.path);
    } catch (rollbackError) {
      console.error(rollbackError);
    }
    throw error;
  }

  await recordStage({
    fromFilename: name,
    filename: name,
    templateId: summary.template_id,
    status: 'intake',
    at: sentAt
  });
  await rememberDocument({
    fromFolder: folder,
    fromFilename: name,
    folder: 'intake',
    filename: name,
    summary: summarizeDocument(name, null, 'missing'),
    at: sentAt
  });
  return { filename: name, moved: true };
}

/**
 * Move selected PDFs into the share intake folder and delete their JSON and CSV files.
 * Admin only. Review, exceptions, processed, and archive are accepted. The scanner is not called.
 * @param {{ root: string | Record<string, string>, folder: string, filenames: string[], user: { username: string, templates?: string[] } }} input
 */
export async function sendDocumentsToIntake({ root, folder, filenames, user }) {
  if (!isAdmin(user)) throw new ShareError('Admin only', 403);
  if (!INTAKE_MOVE_FOLDERS.includes(folder)) {
    throw new ShareError('Documents can only be sent to intake from review, exceptions, processed, or archive');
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
  if (unique.length === 0) throw new ShareError('Choose a document to send');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  /** @type {string[]} */
  const sent = [];
  /** @type {string[]} */
  const stayed = [];
  /** @type {string[]} */
  const failed = [];
  /** @type {unknown} */
  let lastError = null;
  for (const name of unique) {
    try {
      const result = await sendDocumentToIntake({ root, folder, filename: name, user });
      if (result.moved) sent.push(result.filename);
      else stayed.push(result.filename);
    } catch (cause) {
      failed.push(name);
      lastError = cause;
    }
  }
  if (sent.length === 0 && stayed.length === 0) {
    if (lastError instanceof ShareError || lastError?.name === 'ShareError') throw lastError;
    throw new ShareError('Document not found', 404);
  }
  return { sent, stayed, failed };
}

/**
 * Upload selected processed PDFs through the scanner's FileHold path and move
 * each accepted PDF and sidecar to archive. Admin only, and only while
 * filehold_api is false. This does not write that flag.
 * @param {{ root: string | Record<string, string>, filenames: string[], user: { username: string, templates?: string[] }, configFile?: string, run?: typeof runForceFileHold, bin?: string, env?: NodeJS.ProcessEnv, cwd?: string }} input
 */
export async function forceDocumentsToFileHold({ root, filenames, user, configFile, run, bin, env, cwd }) {
  if (!isAdmin(user)) throw new ShareError('Admin only', 403);
  const file = configFile || configFilePath();
  const settings = await loadShareSettings(file);
  if (settings.fileholdApi !== false) throw new ShareError('FileHold API is enabled', 409);

  /** @type {string[]} */
  const unique = [];
  const seen = new Set();
  for (const raw of filenames || []) {
    const name = safePdfName(String(raw || ''));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) throw new ShareError('Choose a document to send');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  const templates = await templatesForFolder(root, 'processed');
  /** @type {string[]} */
  const present = [];
  /** @type {{ file: string, error: string }[]} */
  const failed = [];
  for (const name of unique) {
    const located = await findFolderFile(root, 'processed', name, templates, user);
    if (!located) {
      failed.push({ file: name, error: 'Document not found' });
      continue;
    }
    const info = await realFileInside(located.path);
    if (!info) {
      failed.push({ file: name, error: 'Document not found' });
      continue;
    }
    const read = await readSidecar(sidecarPath(located.path));
    const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
    if (!canSeeDocument(user, summary, 'processed') && !located.outbound) {
      failed.push({ file: name, error: 'Document not found' });
      continue;
    }
    present.push(name);
  }
  if (present.length === 0) {
    throw new ShareError(failed[0]?.error || 'Document not found', 404);
  }

  const invoke = run || runForceFileHold;
  let result;
  try {
    result = await invoke(present, { bin, env, cwd, configFile: file });
  } catch (cause) {
    if (cause instanceof ForceFileHoldError || cause?.name === 'ForceFileHoldError') {
      throw new ShareError(cause.message, cause.status || 500);
    }
    throw new ShareError('Could not send these documents to FileHold', 500);
  }
  const sent = (Array.isArray(result?.sent) ? result.sent : []).filter(
    (name) => typeof name === 'string' && present.includes(name)
  );
  for (const item of Array.isArray(result?.failed) ? result.failed : []) {
    const itemFile = typeof item?.file === 'string' ? item.file : '';
    if (!itemFile || !present.includes(itemFile) || sent.includes(itemFile)) continue;
    const error = typeof item?.error === 'string' && item.error ? item.error : 'FileHold upload failed';
    failed.push({ file: itemFile, error });
  }
  if (sent.length === 0 && failed.length === 0) {
    throw new ShareError('Could not send these documents to FileHold', 500);
  }
  return { sent, failed };
}

const FILEHOLD_RETRY_KEYS = ['filehold_attempts', 'filehold_next_retry_at', 'filehold_failed', 'filehold_error'];

/**
 * Drop upload backoff so the scanner's next poll can post the PDF again.
 * `filehold_sent` stays, so an accepted upload still only retries the archive move.
 * @param {any} sidecar
 */
export function clearFileHoldRetry(sidecar) {
  const next = { ...(sidecar && typeof sidecar === 'object' && !Array.isArray(sidecar) ? sidecar : {}) };
  for (const key of FILEHOLD_RETRY_KEYS) delete next[key];
  return next;
}

/**
 * Reset FileHold retry state on one processed PDF, including a template outbound folder.
 * @param {{ root: string | Record<string, string>, filename: string, user: { username: string, templates?: string[] } }} input
 */
async function retryProcessedDocument({ root, filename, user }) {
  const name = safePdfName(filename);
  if (!name) throw new ShareError('Document not found', 404);
  const templates = await templatesForFolder(root, 'processed');
  const located = await findFolderFile(root, 'processed', name, templates, user);
  if (!located) throw new ShareError('Document not found', 404);

  const info = await realFileInside(located.path);
  if (!info) throw new ShareError('Document not found', 404);
  const jsonPath = sidecarPath(located.path);
  const read = await readSidecar(jsonPath);
  if (read.state !== 'ok' || !read.sidecar || typeof read.sidecar !== 'object' || Array.isArray(read.sidecar)) {
    throw new ShareError('Sidecar JSON could not be read');
  }

  const summary = withTemplate(summarizeDocument(name, read.sidecar, read.state), templates);
  if (!canSeeDocument(user, summary, 'processed') && !located.outbound) {
    throw new ShareError('Document not found', 404);
  }

  const next = clearFileHoldRetry(read.sidecar);
  await writeFile(jsonPath, `${JSON.stringify(next, null, 2)}\n`);
  await rememberDocument({
    fromFolder: 'processed',
    fromFilename: name,
    folder: 'processed',
    filename: name,
    summary: withTemplate(summarizeDocument(name, next, 'ok'), templates),
    outbound: located.outbound,
    outboundIds: located.outbound ? outboundIdsFor(templates, located.dir) : [],
    at: new Date()
  });
  return { filename: name };
}

/**
 * Queue processed documents for another FileHold attempt.
 * The browser does not call FileHold. The scanner uploads on its next poll.
 * @param {{ root: string | Record<string, string>, filenames: string[], user: { username: string, templates?: string[] } }} input
 */
export async function retryProcessedDocuments({ root, filenames, user }) {
  /** @type {string[]} */
  const unique = [];
  const seen = new Set();
  for (const raw of filenames || []) {
    const name = safePdfName(String(raw || ''));
    if (!name || seen.has(name)) continue;
    seen.add(name);
    unique.push(name);
  }
  if (unique.length === 0) throw new ShareError('Choose a document to retry');
  if (unique.length > 200) throw new ShareError('Too many documents selected');

  /** @type {string[]} */
  const retried = [];
  /** @type {string[]} */
  const failed = [];
  for (const name of unique) {
    try {
      const result = await retryProcessedDocument({ root, filename: name, user });
      retried.push(result.filename);
    } catch {
      failed.push(name);
    }
  }
  if (retried.length === 0) throw new ShareError('Document not found', 404);
  return { retried, failed };
}

/**
 * @param {string | Record<string, string>} root
 * @param {string} folder
 * @param {string[]} [extraDirs]
 */
async function listDocuments(root, folder, extraDirs = []) {
  const primary = await listDirectory(folderDirectory(root, folder));
  if (extraDirs.length === 0) return primary;
  const seen = new Set(primary.documents.map((doc) => doc.filename));
  let missing = primary.missing;
  let error = primary.error;
  for (const dir of extraDirs) {
    const extra = await listDirectory(dir);
    if (!extra.missing) missing = false;
    if (extra.error && !error) error = extra.error;
    for (const doc of extra.documents) {
      if (seen.has(doc.filename)) continue;
      seen.add(doc.filename);
      primary.documents.push(folder === 'processed' ? { ...doc, outbound: true } : doc);
    }
  }
  primary.documents.sort((a, b) => a.filename.localeCompare(b.filename, undefined, { numeric: true }));
  return { missing, error, documents: primary.documents };
}

const PDF_READ_CONCURRENCY = 32;

/**
 * PDF names in one directory. Sidecars are not opened.
 * @param {string | null} dir
 */
async function pdfNamesIn(dir) {
  if (!dir) return { missing: true, error: null, names: [] };
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true, error: null, names: [] };
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      return { missing: false, error: 'not readable', names: [] };
    }
    throw error;
  }
  return { missing: false, error: null, names: names.filter((name) => safePdfName(name)) };
}

/**
 * Unique PDF count for a share folder plus template folders.
 * The same filename in two folders counts once, matching the open list.
 * @param {string | null} primaryDir
 * @param {string[]} extraDirs
 */
async function countPdfNames(primaryDir, extraDirs) {
  /** @type {Set<string>} */
  const seen = new Set();
  let missing = true;
  /** @type {string | null} */
  let error = null;
  const dirs = [primaryDir, ...(extraDirs || [])].filter((dir) => typeof dir === 'string' && dir);
  for (const dir of dirs) {
    const listed = await pdfNamesIn(dir);
    if (!listed.missing) missing = false;
    if (listed.error && !error) error = listed.error;
    for (const name of listed.names) seen.add(name);
  }
  return { missing, error, count: seen.size };
}

/** @param {string | null} dir */
async function listDirectory(dir) {
  if (!dir) return { missing: true, error: null, documents: [] };
  const listed = await pdfNamesIn(dir);
  if (listed.missing || listed.error) return { missing: listed.missing, error: listed.error, documents: [] };
  let realDir = '';
  try {
    realDir = await realpath(dir);
  } catch {
    realDir = '';
  }
  const pdfs = listed.names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const rows = await mapLimited(pdfs, PDF_READ_CONCURRENCY, async (filename) => {
    const full = path.join(dir, filename);
    const info = realDir ? await fileInsideKnownDir(full, realDir) : await realFileInside(full);
    if (!info) return null;
    const read = await readSidecar(sidecarPath(full));
    return summarizeDocument(filename, read.sidecar, read.state);
  });
  return { missing: false, error: null, documents: rows.filter((row) => row) };
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {number} limit
 * @param {(item: T) => Promise<R>} mapper
 */
async function mapLimited(items, limit, mapper) {
  /** @type {R[]} */
  const results = new Array(items.length);
  let next = 0;
  const workers = Math.min(Math.max(limit, 1), items.length);
  async function worker() {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await mapper(items[index]);
    }
  }
  if (workers > 0) await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

/**
 * @param {Map<string, any>} templates
 * @param {any} doc
 */
function withTemplate(doc, templates) {
  const template = doc.template_id ? templates.get(doc.template_id) : null;
  const accessId = template?.id || '';
  return {
    ...doc,
    access_id: accessId,
    template: accessId || doc.template || '',
    template_name: template?.name || '',
    fields: orderFields(doc.fieldList, reviewTemplateFields(template))
  };
}

/** Client template ids from the share templates directory. Scanner ids are not listed twice. */
export async function listTemplateIds(root) {
  const index = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  const ids = new Set();
  for (const template of index.values()) {
    if (template?.id) ids.add(template.id);
  }
  return [...ids].sort((a, b) => a.localeCompare(b));
}

/**
 * InPut folder names a user can be granted. Prefixes come from template filenames
 * (`WHS_SWP` → `WHS`). Immediate InPut directories are included, except `.` and `-` names.
 * @param {string | Record<string, string>} root
 * @param {string} [inputRoot]
 */
export async function listAccessFolders(root, inputRoot) {
  /** @type {Set<string>} */
  const names = new Set();
  const templatesDir = folderDirectory(root, 'templates') || '';
  let files = [];
  try {
    files = await readdir(templatesDir);
  } catch {
    files = [];
  }
  for (const name of files) {
    if (!name.endsWith('.json') || name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const stem = templateFileId(name);
    const cut = stem.indexOf('_');
    if (cut <= 0) continue;
    const grant = stem.slice(0, cut);
    if (grant.length <= 64 && !/[\u0000-\u001f/\\]/.test(grant)) names.add(grant);
  }
  const input = accessInputRoot(root, inputRoot);
  if (input) {
    let entries = [];
    try {
      entries = await readdir(input);
    } catch {
      entries = [];
    }
    for (const name of entries) {
      if (!name || name.startsWith('.') || name.startsWith('-')) continue;
      if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
      if (name.length > 64 || /[\u0000-\u001f]/.test(name)) continue;
      if (await directoryExists(path.join(input, name))) names.add(name);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Review, exceptions, and processed look in each template's private folder as well as the share folder. */
async function templatesForFolder(root, folder) {
  if (
    folder !== 'intake' &&
    folder !== 'review' &&
    folder !== 'exceptions' &&
    folder !== 'processed' &&
    folder !== 'archive'
  ) {
    return new Map();
  }
  return loadTemplateIndex(folderDirectory(root, 'templates') || '');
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
      const template = parseTemplate(parsed, name);
      if (!template) continue;
      if (!index.has(template.id)) index.set(template.id, template);
      if (template.sourceId && !index.has(template.sourceId)) index.set(template.sourceId, template);
    } catch (error) {
      console.error(`Skipping template ${name}: ${error.message}`);
    }
  }
  return index;
}

/** @param {Map<string, { id?: string, sourceId?: string, name?: string, intakeDir?: string, reviewDir?: string, exceptionsDir?: string, outboundDir?: string }>} index */
function uniqueTemplates(index) {
  const seen = new Set();
  const list = [];
  for (const template of index.values()) {
    if (!template || seen.has(template)) continue;
    seen.add(template);
    list.push(template);
  }
  return list;
}

/** Template ids and display names for the Stats filter. */
export async function metricTemplateCatalog(root) {
  const index = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  return uniqueTemplates(index).map((template) => ({
    id: template.id,
    sourceId: template.sourceId,
    name: template.name
  }));
}

/**
 * Folders for the one-time metrics backfill.
 * Archive is first so a later live folder overwrites the same filename.
 * @param {string | Record<string, string>} root
 */
export async function metricFolders(root) {
  const index = await loadTemplateIndex(folderDirectory(root, 'templates') || '');
  /** @type {{ dir: string, status: string }[]} */
  const folders = [];
  const seen = new Set();
  const push = (dir, status) => {
    if (typeof dir !== 'string' || dir.trim() === '') return;
    const resolved = path.resolve(dir);
    if (seen.has(resolved)) return;
    seen.add(resolved);
    folders.push({ dir: resolved, status });
  };
  push(archiveDirectory(root), 'archived');
  for (const template of uniqueTemplates(index)) {
    push(template.intakeDir, 'intake');
    push(template.reviewDir, 'review');
    push(template.exceptionsDir, 'exceptions');
    push(template.outboundDir, 'processed');
  }
  push(folderDirectory(root, 'intake'), 'intake');
  push(folderDirectory(root, 'review'), 'review');
  push(folderDirectory(root, 'exceptions'), 'exceptions');
  push(folderDirectory(root, 'processed'), 'processed');
  return folders;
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

/**
 * A regular file whose real path stays in `realDir`. The directory is already resolved.
 * @param {string} full
 * @param {string} realDir
 */
async function fileInsideKnownDir(full, realDir) {
  let linked;
  try {
    linked = await lstat(full);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (linked.isSymbolicLink() || !linked.isFile()) return null;
  const real = await realpath(full);
  if (path.dirname(real) !== realDir) return null;
  return { path: real, size: linked.size };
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
async function rollback({ srcPdf, destPdf, srcJson, destJson, originalRaw, preserveSourceSidecar = false }) {
  if (await exists(destPdf)) await moveFile(destPdf, srcPdf);
  if (originalRaw != null) await writeFile(srcJson, originalRaw);
  else if (!preserveSourceSidecar && (await exists(srcJson))) await unlink(srcJson);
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
