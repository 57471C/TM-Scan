import { hasLookupFailure } from './validation.js';

/** Share folders the review UI is allowed to open. Archive is the admin list at OutPut/-Archive. */
export const FOLDERS = ['intake', 'review', 'exceptions', 'processed', 'archive', 'templates'];

/** Folders whose checked PDFs can be moved into the share intake folder. */
export const INTAKE_MOVE_FOLDERS = ['review', 'exceptions', 'processed', 'archive'];

const SIDECAR_KEYS = [
  'template_id',
  'status',
  'ocr_preview',
  'fields',
  'overall_confidence',
  'source_file',
  'processed_at',
  'extraction_method',
  'ocr_boxes',
  'filehold_error',
  'filehold_sent',
  'filehold_attempts',
  'filehold_next_retry_at',
  'filehold_failed'
];

/** Matches the scanner cap: one try plus four backed-off retries. */
export const FILEHOLD_ATTEMPT_CAP = 5;

/**
 * A PDF basename. Rejects path separators and `..` so a query value cannot
 * leave the selected share folder.
 * @param {string} name
 */
export function safePdfName(name) {
  if (typeof name !== 'string') return null;
  if (name.length === 0 || name.length > 240) return null;
  if (name !== name.trim()) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  if (!/\.pdf$/i.test(name)) return null;
  return name;
}

/** @param {string} name */
export function safeFieldName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(name);
}

/**
 * Client template id from a template filename. The JSON `id` stays the scanner id.
 * @param {unknown} filename
 */
export function templateFileId(filename) {
  if (typeof filename !== 'string') return '';
  const base = filename.split(/[/\\]/).pop() || '';
  if (!base.toLowerCase().endsWith('.json')) return '';
  const stem = base.slice(0, -'.json'.length).trim();
  if (!stem || stem.length > 64 || stem.includes('..') || /[\u0000-\u001f/\\]/.test(stem)) return '';
  return stem;
}

/**
 * Folder grant `WHS` covers template id `WHS_SWP`. An exact id still matches.
 * @param {unknown} grant
 * @param {unknown} templateId
 */
export function templateGrantCovers(grant, templateId) {
  if (typeof grant !== 'string' || typeof templateId !== 'string') return false;
  const folder = grant.trim();
  const id = templateId.trim();
  if (!folder || !id || folder === '*') return false;
  if (id === folder) return true;
  return id.startsWith(`${folder}_`);
}

/**
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {{ id?: string, sourceId?: string } | string | null | undefined} template
 */
export function userCanSeeTemplate(user, template) {
  if (isAdmin(user)) return true;
  if (!user) return false;
  /** @type {string[]} */
  const ids = [];
  if (typeof template === 'string') ids.push(template);
  else if (template && typeof template === 'object') {
    for (const value of [template.id, template.sourceId]) {
      if (typeof value === 'string' && value.trim() && !ids.includes(value)) ids.push(value);
    }
  }
  return (user.templates || []).some((grant) => ids.some((id) => templateGrantCovers(grant, id)));
}

/**
 * Visible label for a sidecar field. The stored name stays `swpd`.
 * @param {unknown} templateId
 * @param {unknown} name
 */
export function fieldLabel(templateId, name) {
  const id = String(templateId || '').trim().toLowerCase();
  if (id === 'swp' && name === 'swpd') return 'File Date';
  if (id === 'production_jobcard' && name === 'part_description') return 'Description';
  return typeof name === 'string' ? name : '';
}

/** Sidecar values from the Vision API. The review form shows them read-only. */
export const SWP_API_FIELDS = ['DocName', 'EmployeeName', 'WorkArea'];

/** Staff lookup values on a training plan. DocName is not one of them. */
export const HR_API_FIELDS = ['EmployeeName', 'WorkArea'];

/** Vision description stored beside a Production job card part code. */
export const JOBCARD_API_FIELDS = ['part_description'];

/**
 * SWP review fields, with DocName after doc_id and EmployeeName and WorkArea after staff_id.
 * Values already on the sidecar are kept. A missing one is an empty read-only input.
 * Other templates are unchanged.
 * @param {unknown} templateId
 * @param {{ name?: string, value?: unknown, confidence?: number | null, required?: boolean, anchor?: string }[] | null | undefined} fields
 */
export function reviewFormFields(templateId, fields) {
  const list = Array.isArray(fields) ? fields.filter((field) => field && typeof field.name === 'string') : [];
  const id = String(templateId || '').trim().toLowerCase();
  if (id === 'hr-trainingplan') return placeApiFields(list, HR_API_FIELDS, { staff_id: HR_API_FIELDS });
  if (id === 'production_jobcard') {
    return placeApiFields(list, JOBCARD_API_FIELDS, { part_code: JOBCARD_API_FIELDS });
  }
  if (id !== 'swp') return list;
  /** @type {Map<string, (typeof list)[number]>} */
  const api = new Map();
  /** @type {typeof list} */
  const base = [];
  for (const field of list) {
    if (SWP_API_FIELDS.includes(field.name)) api.set(field.name, field);
    else base.push(field);
  }
  for (const name of SWP_API_FIELDS) {
    if (!api.has(name)) {
      api.set(name, { name, value: null, confidence: null, required: false, anchor: '' });
    }
  }
  /** @type {typeof list} */
  const ordered = [];
  let placedDoc = false;
  let placedStaff = false;
  for (const field of base) {
    ordered.push(field);
    if (field.name === 'doc_id') {
      ordered.push(api.get('DocName'));
      placedDoc = true;
    }
    if (field.name === 'staff_id') {
      ordered.push(api.get('EmployeeName'));
      ordered.push(api.get('WorkArea'));
      placedStaff = true;
    }
  }
  if (!placedDoc) ordered.push(api.get('DocName'));
  if (!placedStaff) {
    ordered.push(api.get('EmployeeName'));
    ordered.push(api.get('WorkArea'));
  }
  return ordered;
}

/**
 * Insert read-only API fields after the named anchors. Missing values stay empty.
 * @param {{ name?: string, value?: unknown, confidence?: number | null, required?: boolean, anchor?: string }[]} list
 * @param {string[]} apiNames
 * @param {Record<string, string[]>} after
 */
function placeApiFields(list, apiNames, after) {
  /** @type {Map<string, (typeof list)[number]>} */
  const api = new Map();
  /** @type {typeof list} */
  const base = [];
  for (const field of list) {
    if (apiNames.includes(field.name)) api.set(field.name, field);
    else base.push(field);
  }
  for (const name of apiNames) {
    if (!api.has(name)) api.set(name, { name, value: null, confidence: null, required: false, anchor: '' });
  }
  /** @type {Set<string>} */
  const placed = new Set();
  /** @type {typeof list} */
  const ordered = [];
  for (const field of base) {
    ordered.push(field);
    for (const name of after[field.name] || []) {
      ordered.push(api.get(name));
      placed.add(name);
    }
  }
  for (const name of apiNames) {
    if (!placed.has(name)) ordered.push(api.get(name));
  }
  return ordered;
}

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

/** @param {unknown} username */
export function validUsername(username) {
  return typeof username === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(username);
}

/** @param {unknown} value */
export function validPasswordHash(value) {
  if (typeof value !== 'string') return false;
  if (BCRYPT_HASH.test(value)) return true;
  return /^\$argon2(?:id|i|d)\$/.test(value) && value.length >= 50;
}

/**
 * Template grants. `*` means every template and is stored on its own.
 * @param {unknown} templates
 */
export function normalizeTemplates(templates) {
  if (!Array.isArray(templates)) throw new Error('Templates must be a list of strings');
  /** @type {string[]} */
  const cleaned = [];
  for (const entry of templates) {
    if (typeof entry !== 'string') throw new Error('Templates must be a list of strings');
    const id = entry.trim();
    if (!id) throw new Error('Templates must be a list of strings');
    if (id.length > 64 || /[\u0000-\u001f/\\]/.test(id)) throw new Error(`Invalid template id ${id}`);
    if (!cleaned.includes(id)) cleaned.push(id);
  }
  if (cleaned.includes('*')) return ['*'];
  return cleaned;
}

/**
 * @param {unknown} parsed
 */
export function parseUsers(parsed) {
  if (!Array.isArray(parsed)) throw new Error('users.json must be an array of users');
  /** @type {Record<string, { username: string, password_hash: string, templates: string[], admin: boolean }>} */
  const users = {};
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Each user must be an object');
    }
    const record = /** @type {Record<string, unknown>} */ (entry);
    const username = record.username;
    if (!validUsername(username)) throw new Error(`Invalid username ${username}`);
    if (users[username]) throw new Error(`Duplicate username ${username}`);
    if (!validPasswordHash(record.password_hash)) {
      throw new Error(`User ${username} needs a password hash`);
    }
    let templates;
    try {
      templates = normalizeTemplates(record.templates);
    } catch {
      throw new Error(`Templates for ${username} must be a list of strings`);
    }
    users[username] = {
      username,
      password_hash: record.password_hash,
      templates,
      admin: templates.includes('*')
    };
  }
  return users;
}

/** A user with `is_admin` or `templates: ["*"]` can manage users and see unmatched documents. */
export function isAdmin(user) {
  if (!user) return false;
  if (user.is_admin === true) return true;
  return Array.isArray(user.templates) && user.templates.includes('*');
}

/** Processed action bar. Hidden unless an admin has the FileHold API turned off. */
export function showForceFileHold(user, folder, fileholdApiOff) {
  if (folder !== 'processed' || fileholdApiOff !== true || !user) return false;
  return user.admin === true || isAdmin(user);
}

/** @param {{ username: string, templates?: string[] } | null | undefined} user */
export function accessLabel(user) {
  if (!user) return 'No user';
  if (isAdmin(user)) return 'All documents, including unmatched';
  const templates = user.templates || [];
  if (templates.length === 0) return 'No folders assigned';
  return templates.join(', ');
}

/**
 * Unmatched and sidecar-less documents are admin-only.
 * @param {{ template_id?: string | null, status?: string }} doc
 */
export function isAdminOnly(doc) {
  const templateId = doc?.template_id;
  const noTemplate = templateId == null || String(templateId).trim() === '';
  return noTemplate || doc?.status === 'unmatched';
}

/**
 * @param {{ username?: string, templates?: string[] } | null | undefined} user
 * @param {{ template_id?: string | null, status?: string }} doc
 * @param {string} [folder]
 */
export function canSeeDocument(user, doc, folder) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (folder === 'exceptions' || folder === 'archive' || isAdminOnly(doc)) return false;
  /** @type {string[]} */
  const ids = [];
  for (const value of [doc?.access_id, doc?.template_id]) {
    if (typeof value === 'string' && value.trim() && !ids.includes(value)) ids.push(value);
  }
  return (user.templates || []).some((grant) => ids.some((id) => templateGrantCovers(grant, id)));
}

/** @param {string} folder @param {string} [doc] */
export function workspaceHref(folder, doc) {
  const params = new URLSearchParams();
  params.set('folder', folder);
  if (doc) params.set('doc', doc);
  return `/?${params.toString()}`;
}

/**
 * The queue row after `filename`. Null when that row is missing or last.
 * @param {{ filename?: string }[] | null | undefined} documents
 * @param {string} filename
 */
export function nextQueueFilename(documents, filename) {
  const list = Array.isArray(documents) ? documents : [];
  const index = list.findIndex((doc) => doc?.filename === filename);
  if (index < 0) return null;
  const next = list[index + 1]?.filename;
  return typeof next === 'string' && next ? next : null;
}

/**
 * Row to show after a queue delete. The open document stays when it is not
 * deleted. Otherwise the next remaining row after the first deleted one, or
 * the previous row when the rest of the list is deleted.
 * @param {{ filename?: string }[] | null | undefined} documents
 * @param {string[] | null | undefined} removed
 * @param {string | null | undefined} open
 * @returns {string}
 */
export function nextViewAfterDelete(documents, removed, open) {
  const list = Array.isArray(documents) ? documents : [];
  const gone = new Set((Array.isArray(removed) ? removed : []).filter((name) => typeof name === 'string' && name));
  const current = typeof open === 'string' ? open : '';
  if (current && !gone.has(current)) return current;
  const first = list.findIndex((doc) => gone.has(doc?.filename));
  if (first < 0) return '';
  for (let index = first + 1; index < list.length; index += 1) {
    const name = list[index]?.filename;
    if (typeof name === 'string' && name && !gone.has(name)) return name;
  }
  for (let index = first - 1; index >= 0; index -= 1) {
    const name = list[index]?.filename;
    if (typeof name === 'string' && name && !gone.has(name)) return name;
  }
  return '';
}

/**
 * Review URL after a successful approve. `next` is the following queue row.
 * @param {{ moved: string, queued: boolean, next?: string | null, original?: string }} input
 */
export function approveHref({ moved, queued, next, original }) {
  const params = new URLSearchParams({
    folder: 'review',
    moved: String(moved || ''),
    queued: queued ? '1' : '0'
  });
  const nextName = safePdfName(next || '');
  if (nextName && nextName !== safePdfName(original || '') && nextName !== safePdfName(moved || '')) {
    params.set('doc', nextName);
  }
  return `/?${params.toString()}`;
}

/**
 * Exceptions URL after a successful assign. `next` is the following queue row.
 * @param {{ assigned: string, templateId?: string, next?: string | null }} input
 */
export function assignHref({ assigned, templateId, next }) {
  const params = new URLSearchParams({
    folder: 'exceptions',
    assigned: String(assigned || '')
  });
  const template = String(templateId || '').trim();
  if (template) params.set('assignedTemplate', template);
  const nextName = safePdfName(next || '');
  const assignedName = safePdfName(assigned || '');
  if (nextName && nextName !== assignedName) params.set('doc', nextName);
  return `/?${params.toString()}`;
}

/** Sidebar folders. Templates and Archive are admin-only. */
export function visibleFolders(folders, admin) {
  return (folders || []).filter((folder) => (folder.id !== 'templates' && folder.id !== 'archive') || admin);
}

/** @param {string} id */
export function templateFlowHref(id) {
  const params = new URLSearchParams({ folder: 'templates', flow: id });
  return `/?${params.toString()}`;
}

/** @param {string} folder @param {string} doc */
export function fileHref(folder, doc) {
  const params = new URLSearchParams({ folder, name: doc });
  return `/file?${params.toString()}`;
}

/** @param {string} value */
export function csvCell(value) {
  const text = value == null ? '' : String(value);
  if (/[",\n\r]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

/**
 * One CSV record in template field order. Header is included only for a new file.
 * @param {{ fieldNames: string[], valuesByName: Record<string, string>, includeHeader: boolean }} input
 */
export function csvDocument({ fieldNames, valuesByName, includeHeader }) {
  const lines = [];
  if (includeHeader) lines.push(fieldNames.map((name) => csvCell(name)).join(','));
  lines.push(fieldNames.map((name) => csvCell(valuesByName[name] ?? '')).join(','));
  return `${lines.join('\n')}\n`;
}

/**
 * @param {unknown} data
 * @param {string} [filename] Template filename. Its stem becomes the client id.
 */
export function parseTemplate(data, filename = '') {
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || data.id === '') return null;
  const record = /** @type {Record<string, any>} */ (data);
  const sourceId = record.id;
  const fileId = templateFileId(filename);
  const fields = Array.isArray(record.fields)
    ? record.fields.flatMap((field) => {
        if (!field || typeof field.name !== 'string' || !safeFieldName(field.name)) return [];
        return [{
          name: field.name,
          required: Boolean(field.required),
          anchor: typeof field.anchor === 'string' ? field.anchor : ''
        }];
      })
    : [];
  const output = record.output && typeof record.output === 'object' ? record.output : {};
  const filehold = record.filehold && typeof record.filehold === 'object' ? record.filehold : {};
  const metadataFields = Array.isArray(filehold.metadataFields)
    ? filehold.metadataFields.flatMap((field) => {
        if (!field || typeof field !== 'object' || typeof field.name !== 'string') return [];
        const name = field.name;
        if (!name.trim() || name.length > 80 || /[\u0000-\u001f]/.test(name)) return [];
        return [{ name, value: typeof field.value === 'string' ? field.value : '' }];
      })
    : [];
  return {
    id: fileId || sourceId,
    sourceId,
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : sourceId,
    fields,
    output: {
      type: typeof output.type === 'string' ? output.type : '',
      path: typeof output.path === 'string' ? output.path : '',
      rename: typeof output.rename === 'string' ? output.rename : ''
    },
    filehold: {
      folderPath: typeof filehold.folderPath === 'string' ? filehold.folderPath : '',
      schemaName: typeof filehold.schemaName === 'string' ? filehold.schemaName : '',
      metadataFields
    },
    reviewDir: absoluteDirectory(record, 'review'),
    exceptionsDir: absoluteDirectory(record, 'exceptions'),
    outboundDir: absoluteDirectory(record, 'outbound'),
    intakeDir: absoluteDirectory(record, 'intake'),
    enabled: record.enabled !== false,
    enabledFallback: record.enabled_fallback !== false
  };
}

/** Absolute folder from a template path. Relative paths and `..` are ignored. */
function absoluteDirectory(record, key) {
  const paths = record.paths;
  if (!paths || typeof paths !== 'object' || Array.isArray(paths)) return '';
  const value = paths[key];
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text.startsWith('/') || text.length > 300) return '';
  if (text.includes('\0') || text.includes('\\') || text.split('/').includes('..')) return '';
  return text;
}

/**
 * @param {string} filename
 * @param {any} sidecar
 * @param {'ok' | 'missing' | 'invalid' | 'unreadable'} sidecarState
 */
export function summarizeDocument(filename, sidecar, sidecarState) {
  const source = sidecar && typeof sidecar === 'object' ? sidecar : null;
  const templateId =
    source && typeof source.template_id === 'string' && source.template_id.trim() ? source.template_id : null;
  let status = 'no sidecar';
  if (sidecarState === 'invalid') status = 'invalid sidecar';
  else if (sidecarState === 'unreadable') status = 'unreadable sidecar';
  else if (source) status = typeof source.status === 'string' && source.status ? source.status : 'unknown';

  /** @type {{ name: string, value: string | null, confidence: number }[]} */
  const fieldList = [];
  const rawFields = source?.fields && typeof source.fields === 'object' ? source.fields : {};
  for (const [name, raw] of Object.entries(rawFields)) {
    if (!safeFieldName(name)) continue;
    const normalized = normalizeField(raw);
    fieldList.push({ name, value: normalized.value, confidence: normalized.confidence });
  }

  return {
    filename,
    template_id: templateId,
    template: templateId || '',
    status,
    lookup_failed: hasLookupFailure({ template_id: templateId, status, fieldList }),
    staff_id: textFromList(fieldList, 'staff_id'),
    doc_id: textFromList(fieldList, 'doc_id'),
    swpd: textFromList(fieldList, 'swpd'),
    processed_at: source && typeof source.processed_at === 'string' ? source.processed_at : '',
    overall_confidence: source && typeof source.overall_confidence === 'number' ? source.overall_confidence : null,
    extraction_method: source && typeof source.extraction_method === 'string' ? source.extraction_method : '',
    source_file: source && typeof source.source_file === 'string' && source.source_file ? source.source_file : filename,
    ocr_preview: source && typeof source.ocr_preview === 'string' ? source.ocr_preview : '',
    ocr_boxes: parseOcrBoxes(source?.ocr_boxes),
    filehold_error: cleanFileHoldError(source?.filehold_error),
    filehold_sent: source?.filehold_sent === true,
    filehold_attempts: cleanFileHoldAttempts(source?.filehold_attempts),
    filehold_next_retry_at: cleanFileHoldRetryAt(source?.filehold_next_retry_at),
    filehold_failed: source?.filehold_failed === true,
    fieldList
  };
}

/**
 * Queue and detail label for a FileHold upload that has failed at least once.
 * An empty state means the document is not waiting on a retry.
 * @param {{ filehold_attempts?: unknown, filehold_failed?: unknown, filehold_error?: unknown } | null | undefined} doc
 */
export function fileholdRetryStatus(doc) {
  const cap = FILEHOLD_ATTEMPT_CAP;
  const attempts = cleanFileHoldAttempts(doc?.filehold_attempts);
  const error = cleanFileHoldError(doc?.filehold_error);
  const paused = doc?.filehold_failed === true || attempts >= cap;
  if (!paused && attempts === 0 && !error) {
    return { state: '', label: '', attempts: 0, cap };
  }
  if (paused) {
    const shown = attempts > 0 ? Math.min(attempts, cap) : cap;
    return { state: 'paused', label: `Upload paused (${shown}/${cap})`, attempts: shown, cap };
  }
  return {
    state: 'retrying',
    label: attempts > 0 ? `Retrying (${attempts}/${cap})` : 'Retrying',
    attempts,
    cap
  };
}

/** @param {unknown} value */
function cleanFileHoldAttempts(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 1000) return 0;
  return n;
}

/** @param {unknown} value */
function cleanFileHoldRetryAt(value) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text)) return '';
  return text;
}

/** @param {unknown} value */
function cleanFileHoldError(value) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    if (ch.codePointAt(0) > 0x1f && ch !== '\u007f') out += ch;
  }
  return [...out.trim()].slice(0, 240).join('');
}

/**
 * Tesseract word boxes stored on an OCR sidecar.
 * @param {unknown} value
 * @returns {{ text: string, x: number, y: number, w: number, h: number, page: number }[]}
 */
export function parseOcrBoxes(value) {
  if (!Array.isArray(value)) return [];
  /** @type {{ text: string, x: number, y: number, w: number, h: number, page: number }[]} */
  const boxes = [];
  for (const raw of value) {
    if (!raw || typeof raw !== 'object') continue;
    const record = /** @type {Record<string, unknown>} */ (raw);
    const text = typeof record.text === 'string' ? record.text.trim() : '';
    const x = Number(record.x);
    const y = Number(record.y);
    const w = Number(record.w);
    const h = Number(record.h);
    const page = Number(record.page);
    if (!text || ![x, y, w, h, page].every(Number.isFinite)) continue;
    if (w <= 0 || h <= 0 || page < 1) continue;
    boxes.push({ text, x, y, w, h, page });
  }
  return boxes;
}

/**
 * Placeholders the server fills from the clock, the sticker date, or the filename.
 * They are not review inputs. `{StaffID}` is an alias of `staff_id`, not a second field.
 */
const GENERATED_PLACEHOLDERS = new Set([
  'today',
  'file_date',
  'filename',
  'pdffilename',
  'yyyymmdd',
  'yyyy-mm-dd',
  'ddmmyyyy',
  'dd-mm-yyyy',
  'ddmmyy',
  'dd/mm/yyyy'
]);

/** @param {string} name */
function fieldKey(name) {
  return String(name || '').toLowerCase().replace(/[_-]/g, '');
}

/**
 * Review fields for one matched template.
 * Defined fields come first. A `{name}` in the rename pattern or FileHold metadata
 * is included so a missing sidecar key still shows an empty input.
 * @param {{ fields?: { name?: string, required?: boolean, anchor?: string }[], output?: { rename?: string }, filehold?: { metadataFields?: { value?: string }[] } } | null | undefined} template
 * @returns {{ name: string, required: boolean, anchor: string }[]}
 */
export function reviewTemplateFields(template) {
  const defined = Array.isArray(template?.fields)
    ? template.fields.flatMap((field) => {
        if (!field || !safeFieldName(field.name)) return [];
        return [{
          name: field.name,
          required: Boolean(field.required),
          anchor: typeof field.anchor === 'string' ? field.anchor : ''
        }];
      })
    : [];
  const seen = new Set(defined.map((field) => fieldKey(field.name)));
  /** @type {{ name: string, required: boolean, anchor: string }[]} */
  const extras = [];
  for (const name of placeholderFieldNames(template)) {
    const key = fieldKey(name);
    if (!safeFieldName(name) || seen.has(key) || GENERATED_PLACEHOLDERS.has(name.toLowerCase())) continue;
    seen.add(key);
    extras.push({ name, required: false, anchor: '' });
  }
  return [...defined, ...extras];
}

/** @param {{ output?: { rename?: string }, filehold?: { metadataFields?: { value?: string }[] } } | null | undefined} template */
function placeholderFieldNames(template) {
  /** @type {string[]} */
  const texts = [];
  if (typeof template?.output?.rename === 'string') texts.push(template.output.rename);
  const metadata = template?.filehold?.metadataFields;
  if (Array.isArray(metadata)) {
    for (const field of metadata) {
      if (field && typeof field.value === 'string') texts.push(field.value);
    }
  }
  /** @type {string[]} */
  const names = [];
  for (const text of texts) {
    for (const match of text.matchAll(/\{([A-Za-z][A-Za-z0-9_-]{0,63})\}/g)) {
      names.push(match[1]);
    }
  }
  return names;
}

/**
 * @param {{ name: string, value: string | null, confidence: number | null }[]} fieldList
 * @param {{ name: string, required?: boolean, anchor?: string }[]} templateFields
 */
export function orderFields(fieldList, templateFields) {
  const byName = new Map(fieldList.map((field) => [field.name, field]));
  /** @type {{ name: string, value: string | null, confidence: number | null, required: boolean }[]} */
  const ordered = [];
  for (const field of templateFields || []) {
    const existing = byName.get(field.name);
    const anchor = typeof field.anchor === 'string' ? field.anchor : '';
    ordered.push(
      existing
        ? { ...existing, required: Boolean(field.required), anchor }
        : { name: field.name, value: null, confidence: null, required: Boolean(field.required), anchor }
    );
    byName.delete(field.name);
  }
  for (const field of byName.values()) {
    ordered.push({ ...field, required: false, anchor: field.anchor || '' });
  }
  return ordered;
}

/**
 * Human approval confirms every submitted value. Empty values stay empty at
 * confidence 0 so a required-field check can still reject them.
 * @param {any} sidecar
 * @param {Record<string, string>} edits
 * @param {string} processedAt
 */
export function applyFieldEdits(sidecar, edits, processedAt) {
  const source = sidecar && typeof sidecar === 'object' ? sidecar : {};
  /** @type {Record<string, { value: string | null, confidence: number }>} */
  const fields = {};
  const rawFields = source.fields && typeof source.fields === 'object' ? source.fields : {};
  for (const [name, raw] of Object.entries(rawFields)) {
    if (!safeFieldName(name)) continue;
    fields[name] = normalizeField(raw);
  }
  for (const [name, value] of Object.entries(edits || {})) {
    if (!safeFieldName(name)) continue;
    const text = String(value ?? '').trim();
    if (text === '' && !Object.prototype.hasOwnProperty.call(fields, name)) continue;
    fields[name] = {
      value: text === '' ? null : text,
      confidence: text === '' ? 0 : 1
    };
  }
  const confidences = Object.values(fields).map((field) => field.confidence);
  const overall = confidences.length ? confidences.reduce((sum, n) => sum + n, 0) / confidences.length : 0;
  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const [key, value] of Object.entries(source)) {
    if (!SIDECAR_KEYS.includes(key)) extra[key] = value;
  }
  return {
    template_id: source.template_id ?? null,
    status: 'approved',
    ocr_preview: typeof source.ocr_preview === 'string' ? source.ocr_preview : '',
    fields,
    overall_confidence: overall,
    source_file: typeof source.source_file === 'string' ? source.source_file : '',
    processed_at: processedAt,
    extraction_method: typeof source.extraction_method === 'string' ? source.extraction_method : '',
    ocr_boxes: parseOcrBoxes(source.ocr_boxes),
    ...extra
  };
}

/** @param {any} sidecar @param {string} name */
export function fieldText(sidecar, name) {
  const value = sidecar?.fields?.[name]?.value;
  if (value == null) return '';
  return String(value).trim();
}

/** @param {any} doc */
export function tableRow(doc) {
  return {
    filename: doc.filename,
    template: doc.template,
    status: doc.status,
    lookup_failed: Boolean(doc.lookup_failed),
    staff_id: doc.staff_id,
    doc_id: doc.doc_id,
    swpd: doc.swpd,
    processed_at: doc.processed_at,
    filehold_error: doc.filehold_error || '',
    filehold_sent: doc.filehold_sent === true,
    filehold_attempts: cleanFileHoldAttempts(doc.filehold_attempts),
    filehold_next_retry_at: doc.filehold_next_retry_at || '',
    filehold_failed: doc.filehold_failed === true
  };
}

/** @param {string} folder @param {any} doc */
export function documentDetail(folder, doc) {
  return {
    ...tableRow(doc),
    template_id: doc.template_id,
    template_name: doc.template_name || '',
    overall_confidence: doc.overall_confidence,
    extraction_method: doc.extraction_method,
    source_file: doc.source_file,
    ocr_preview: doc.ocr_preview,
    ocr_boxes: doc.ocr_boxes || [],
    fields: doc.fields,
    filehold_error: doc.filehold_error || '',
    filehold_sent: doc.filehold_sent === true,
    filehold_attempts: cleanFileHoldAttempts(doc.filehold_attempts),
    filehold_next_retry_at: doc.filehold_next_retry_at || '',
    filehold_failed: doc.filehold_failed === true,
    pdfUrl: fileHref(folder, doc.filename)
  };
}

/** @param {unknown} raw */
function normalizeField(raw) {
  if (raw && typeof raw === 'object') {
    const record = /** @type {Record<string, unknown>} */ (raw);
    const text = record.value == null ? '' : String(record.value).trim();
    const value = text === '' ? null : text;
    const confidence = typeof record.confidence === 'number' ? record.confidence : value ? 1 : 0;
    return { value, confidence };
  }
  if (typeof raw === 'string' && raw.trim()) return { value: raw.trim(), confidence: 1 };
  return { value: null, confidence: 0 };
}

/** @param {{ name: string, value: string | null }[]} fieldList @param {string} name */
function textFromList(fieldList, name) {
  const field = fieldList.find((item) => item.name === name);
  return field?.value ?? '';
}

/** A page is possibly blank when its sidecar preview has fewer than 80 non-whitespace characters. */
export function possiblyBlankDocument(doc) {
  const status = typeof doc?.status === 'string' ? doc.status : '';
  if (status === 'no sidecar' || status === 'invalid sidecar' || status === 'unreadable sidecar') return false;
  const text = typeof doc?.ocr_preview === 'string' ? doc.ocr_preview : '';
  let count = 0;
  for (const ch of text) {
    if (!/\s/u.test(ch)) count += 1;
    if (count >= 80) return false;
  }
  return true;
}
