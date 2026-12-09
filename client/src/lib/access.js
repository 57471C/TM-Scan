/** Share folders the review UI is allowed to open. */
export const FOLDERS = ['intake', 'review', 'exceptions', 'processed', 'templates'];

const SIDECAR_KEYS = [
  'template_id',
  'status',
  'ocr_preview',
  'fields',
  'overall_confidence',
  'source_file',
  'processed_at',
  'extraction_method',
  'ocr_boxes'
];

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
 * @param {unknown} parsed
 */
export function parseUsers(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('users.json must be an object of username to template id list');
  }
  /** @type {Record<string, { username: string, templates: string[], admin: boolean }>} */
  const users = {};
  for (const [username, templates] of Object.entries(parsed)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(username)) {
      throw new Error(`Invalid username ${username}`);
    }
    if (!Array.isArray(templates) || templates.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
      throw new Error(`Templates for ${username} must be a list of strings`);
    }
    users[username] = {
      username,
      templates: templates.map((entry) => entry.trim()),
      admin: username === 'admin'
    };
  }
  if (!users.admin) {
    throw new Error('users.json must include an admin user');
  }
  return users;
}

/**
 * @param {Record<string, { username: string }>} users
 * @param {string | undefined} requested
 */
export function resolveCurrentUser(users, requested) {
  if (requested && users[requested]) return users[requested];
  if (users.admin) return users.admin;
  const first = Object.values(users)[0];
  if (!first) throw new Error('users.json has no users');
  return first;
}

/** @param {Record<string, unknown>} users */
export function sortedUsernames(users) {
  return Object.keys(users).sort((a, b) => {
    if (a === 'admin') return -1;
    if (b === 'admin') return 1;
    return a.localeCompare(b);
  });
}

/** @param {{ username: string, templates?: string[] }} user */
export function accessLabel(user) {
  if (!user) return 'No user';
  if (user.username === 'admin') return 'All documents, including unmatched';
  const templates = user.templates || [];
  if (templates.includes('*')) return 'All templated documents';
  if (templates.length === 0) return 'No templates assigned';
  return templates.join(', ');
}

/**
 * Unmatched and sidecar-less documents are visible only to admin.
 * A non-admin `*` grant still does not include those documents.
 * @param {{ template_id?: string | null, status?: string }} doc
 */
export function isAdminOnly(doc) {
  const templateId = doc?.template_id;
  const noTemplate = templateId == null || String(templateId).trim() === '';
  return noTemplate || doc?.status === 'unmatched';
}

/**
 * @param {{ username: string, templates?: string[] } | null | undefined} user
 * @param {{ template_id?: string | null, status?: string }} doc
 */
export function canSeeDocument(user, doc) {
  if (!user) return false;
  if (user.username === 'admin') return true;
  if (isAdminOnly(doc)) return false;
  const templates = user.templates || [];
  if (templates.includes('*')) return true;
  return templates.includes(String(doc.template_id));
}

/** @param {string} folder @param {string} [doc] */
export function workspaceHref(folder, doc) {
  const params = new URLSearchParams();
  params.set('folder', folder);
  if (doc) params.set('doc', doc);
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

/** @param {unknown} data */
export function parseTemplate(data) {
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || data.id === '') return null;
  const record = /** @type {Record<string, any>} */ (data);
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
  return {
    id: record.id,
    name: typeof record.name === 'string' && record.name.trim() ? record.name.trim() : record.id,
    fields,
    output: {
      type: typeof output.type === 'string' ? output.type : '',
      path: typeof output.path === 'string' ? output.path : ''
    }
  };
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
    staff_id: textFromList(fieldList, 'staff_id'),
    doc_id: textFromList(fieldList, 'doc_id'),
    swpd: textFromList(fieldList, 'swpd'),
    processed_at: source && typeof source.processed_at === 'string' ? source.processed_at : '',
    overall_confidence: source && typeof source.overall_confidence === 'number' ? source.overall_confidence : null,
    extraction_method: source && typeof source.extraction_method === 'string' ? source.extraction_method : '',
    source_file: source && typeof source.source_file === 'string' && source.source_file ? source.source_file : filename,
    ocr_preview: source && typeof source.ocr_preview === 'string' ? source.ocr_preview : '',
    ocr_boxes: parseOcrBoxes(source?.ocr_boxes),
    fieldList
  };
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
 * @param {{ name: string, value: string | null, confidence: number | null }[]} fieldList
 * @param {{ name: string, required?: boolean }[]} templateFields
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
    staff_id: doc.staff_id,
    doc_id: doc.doc_id,
    swpd: doc.swpd,
    processed_at: doc.processed_at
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
