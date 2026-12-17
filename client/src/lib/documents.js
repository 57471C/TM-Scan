import { FOLDERS, canSeeDocument, isAdmin, possiblyBlankDocument, templateGrantCovers } from './access.js';

const DOCUMENT_FOLDERS = ['intake', 'review', 'exceptions', 'processed', 'archive'];

/**
 * The review UI reads the index unless tests turn it off.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function documentsEnabled(env = process.env) {
  return env.TM_SCAN_DOCUMENTS !== 'off';
}

/** @param {unknown} name */
export function documentFilename(name) {
  if (typeof name !== 'string') return '';
  const text = name.trim();
  if (!text || text.length > 255 || text.includes('/') || text.includes('\\') || text.includes('..')) return '';
  if ([...text].some((ch) => ch.charCodeAt(0) < 32)) return '';
  return text;
}

/** @param {unknown} folder */
export function documentFolder(folder) {
  return typeof folder === 'string' && DOCUMENT_FOLDERS.includes(folder) ? folder : '';
}

/** @param {unknown} status */
export function documentStatus(status) {
  if (typeof status !== 'string') return '';
  const text = status.trim();
  if (!text || text.length > 64) return '';
  if ([...text].some((ch) => ch.charCodeAt(0) < 32)) return '';
  return text;
}

/** @param {unknown} value */
function nullableText(value, max) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if ([...text].some((ch) => ch.charCodeAt(0) < 32)) return null;
  return [...text].slice(0, max).join('');
}

/** @param {unknown} value */
function textList(value) {
  if (!Array.isArray(value)) return [];
  /** @type {string[]} */
  const ids = [];
  for (const item of value) {
    const text = nullableText(item, 128);
    if (!text || text.includes('/') || text.includes('\\') || text.includes('..') || ids.includes(text)) continue;
    ids.push(text);
  }
  return ids;
}

/** @param {unknown} at */
export function timeStamp(at) {
  const parsed = at instanceof Date ? at : new Date(typeof at === 'string' ? at : '');
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/**
 * One stage clock for the folder a document just entered.
 * Archive keeps the processed time it already has.
 * @param {string} folder
 * @param {unknown} at
 */
export function stageTimes(folder, at) {
  const stamp = timeStamp(at);
  return {
    intake_time: folder === 'intake' ? stamp : null,
    review_time: folder === 'review' ? stamp : null,
    processed_time: folder === 'processed' || folder === 'archive' ? stamp : null,
    exception_time: folder === 'exceptions' ? stamp : null
  };
}

/**
 * @param {{ fieldList?: { name?: string, value?: unknown }[], fields?: { name?: string, value?: unknown }[] }} summary
 * @param {string} name
 */
function fieldValue(summary, name) {
  const list = Array.isArray(summary?.fieldList) ? summary.fieldList : Array.isArray(summary?.fields) ? summary.fields : [];
  const found = list.find((field) => field?.name === name);
  const raw = found ? found.value : summary?.[name];
  return nullableText(raw, 240);
}

/**
 * Index row for a sidecar summary. Null when the folder or filename is unusable.
 * @param {{ folder: unknown, filename: unknown, summary: any, outbound?: boolean, outboundIds?: string[], at?: unknown }} input
 */
export function indexRowFromSummary(input) {
  const folder = documentFolder(input?.folder);
  const filename = documentFilename(input?.filename);
  const summary = input?.summary && typeof input.summary === 'object' ? input.summary : {};
  const status = documentStatus(summary.status) || (folder === 'intake' ? 'no sidecar' : '');
  if (!folder || !filename || !status) return null;
  const times = stageTimes(folder, input?.at);
  return {
    folder,
    filename,
    templateId: nullableText(summary.template_id, 128),
    status,
    partCode: fieldValue(summary, 'part_code'),
    jobNumber: fieldValue(summary, 'job_number'),
    staffId: fieldValue(summary, 'staff_id'),
    docId: fieldValue(summary, 'doc_id'),
    swpd: fieldValue(summary, 'swpd'),
    processedAt: timeStamp(summary.processed_at),
    ...times,
    possiblyBlank: possiblyBlankDocument(summary),
    lookupFailed: summary.lookup_failed === true,
    outbound: input?.outbound === true,
    outboundIds: textList(input?.outboundIds),
    fileholdError: nullableText(summary.filehold_error, 240),
    fileholdSent: summary.filehold_sent === true,
    fileholdAttempts: cleanAttempts(summary.filehold_attempts),
    fileholdNextRetryAt: timeStamp(summary.filehold_next_retry_at),
    fileholdFailed: summary.filehold_failed === true
  };
}

/** @param {unknown} value */
function cleanAttempts(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000) return 0;
  return n;
}

/**
 * List row the review table already understands. Sidecar text and boxes stay out.
 * @param {any} row
 * @param {Map<string, { id?: string, name?: string }>} [templates]
 */
export function listDocument(row, templates = new Map()) {
  const template = row?.template_id ? templates.get(row.template_id) : null;
  const accessId = typeof template?.id === 'string' ? template.id : '';
  return {
    filename: row.filename,
    folder: row.folder,
    template_id: row.template_id || null,
    access_id: accessId,
    template: accessId || row.template_id || '',
    template_name: template?.name || '',
    status: row.status,
    lookup_failed: row.lookup_failed === true,
    staff_id: row.staff_id || '',
    doc_id: row.doc_id || '',
    swpd: row.swpd || '',
    part_code: row.part_code || '',
    job_number: row.job_number || '',
    processed_at: row.processed_at || '',
    possibly_blank: row.possibly_blank === true,
    outbound: row.outbound === true,
    outbound_ids: Array.isArray(row.outbound_ids) ? row.outbound_ids : [],
    filehold_error: row.filehold_error || '',
    filehold_sent: row.filehold_sent === true,
    filehold_attempts: cleanAttempts(row.filehold_attempts),
    filehold_next_retry_at: row.filehold_next_retry_at || '',
    filehold_failed: row.filehold_failed === true
  };
}

/**
 * Template ids a non-admin may see. Includes the grant, the template file id, and the sidecar id.
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {Map<string, { id?: string, sourceId?: string }>} [templateIndex]
 */
export function visibleTemplateIds(user, templateIndex = new Map()) {
  const grants = Array.isArray(user?.templates) ? user.templates : [];
  /** @type {string[]} */
  const ids = [];
  const add = (value) => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (!text || text === '*' || ids.includes(text)) return;
    ids.push(text);
  };
  for (const grant of grants) add(grant);
  const seen = new Set();
  for (const template of templateIndex.values()) {
    if (!template || seen.has(template)) continue;
    seen.add(template);
    const keys = [template.id, template.sourceId].filter((value) => typeof value === 'string' && value.trim());
    if (grants.some((grant) => keys.some((id) => templateGrantCovers(grant, id)))) {
      for (const id of keys) add(id);
    }
  }
  return ids;
}

/**
 * SQL restriction for one user's grants. Admin has no restriction.
 * @param {{ templates?: string[], is_admin?: boolean } | null | undefined} user
 * @param {Map<string, { id?: string, sourceId?: string }>} [templateIndex]
 */
export function documentQueryFilter(user, templateIndex = new Map()) {
  if (!user || isAdmin(user)) return { where: '', params: [] };
  return {
    where: `WHERE folder NOT IN ('exceptions', 'archive')
      AND (
        (template_id = ANY($1::text[]) AND status IS DISTINCT FROM 'unmatched')
        OR (folder = 'processed' AND outbound AND outbound_ids && $1::text[])
      )`,
    params: [visibleTemplateIds(user, templateIndex)]
  };
}

/**
 * Admin sees every row. Other users see granted templates, plus processed files
 * that sit in an outbound folder their grant owns. Exceptions and archive stay admin-only.
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {any} doc
 */
export function rowVisible(user, doc) {
  if (!user || !doc) return false;
  if (isAdmin(user)) return true;
  if (canSeeDocument(user, doc, doc.folder)) return true;
  if (doc.folder !== 'processed' || doc.outbound !== true) return false;
  const ids = Array.isArray(doc.outbound_ids) ? doc.outbound_ids : [];
  return (user.templates || []).some((grant) => ids.some((id) => templateGrantCovers(grant, id)));
}

/**
 * Folder badges and the open folder's rows. Templates is not a document folder.
 * @param {any[]} rows
 * @param {string} folder
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {Map<string, { id?: string, name?: string }>} [templates]
 */
export function workspaceLists(rows, folder, user, templates = new Map()) {
  const visible = (rows || []).map((row) => listDocument(row, templates)).filter((doc) => rowVisible(user, doc));
  const listed = FOLDERS.map((id) => {
    const documents = visible.filter((doc) => doc.folder === id);
    return {
      id,
      missing: false,
      error: null,
      count: documents.length,
      documents: id === folder ? documents : []
    };
  });
  const active = listed.find((item) => item.id === folder);
  return {
    folders: listed.map(({ id, missing, error, count }) => ({ id, missing, error, count })),
    documents: active?.documents || []
  };
}
