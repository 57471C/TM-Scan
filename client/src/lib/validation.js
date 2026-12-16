const SIDECAR_META_IGNORE = new Set([
  'filehold_error',
  'filehold_sent',
  'filehold_attempts',
  'filehold_next_retry_at',
  'filehold_failed'
]);

/**
 * Resolve trimmed string value for a field from live drafts or the sidecar list.
 * @param {Record<string, unknown>} values
 * @param {{ name: string, value?: unknown }[]} fields
 * @param {string} name
 */
function resolvedFieldValue(values, fields, name) {
  if (values && Object.hasOwn(values, name)) {
    return String(values[name] ?? '').trim();
  }
  const entry = (fields || []).find((field) => field?.name === name);
  return entry?.value == null ? '' : String(entry.value).trim();
}

/**
 * Validate review fields across required-field checks, live lookup errors, and
 * template-specific database checks (currently SWP Vision lookups).
 * @param {{ templateId?: string | null, fields?: { name: string, value?: unknown, required?: boolean }[], values?: Record<string, unknown>, lookupErrors?: Record<string, string> }} input
 */
export function validateReviewFields({ templateId, fields = [], values = {}, lookupErrors = {} }) {
  /** @type {{ field: string, fields: string[], kind: 'required' | 'lookup', message: string, blocking: boolean }[]} */
  const issues = [];
  const id = String(templateId || '').trim().toLowerCase();
  const isSwp = id === 'swp';
  const checksStaff = isSwp || id === 'hr-trainingplan';

  for (const field of fields || []) {
    if (!field?.required) continue;
    const val = resolvedFieldValue(values, fields, field.name);
    if (!val) {
      issues.push({
        field: field.name,
        fields: [field.name],
        kind: 'required',
        message: 'Required field is missing.',
        blocking: true
      });
    }
  }

  for (const [name, rawMsg] of Object.entries(lookupErrors || {})) {
    const msg = String(rawMsg || '').trim();
    if (!msg) continue;
    let affected = [name];
    if (isSwp && name === 'doc_id') affected = ['doc_id', 'DocName'];
    else if (checksStaff && name === 'staff_id') affected = ['staff_id', 'EmployeeName', 'WorkArea'];
    issues.push({
      field: name,
      fields: affected,
      kind: 'lookup',
      message: msg,
      blocking: true
    });
  }

  if (isSwp) {
    const docId = resolvedFieldValue(values, fields, 'doc_id');
    const docName = resolvedFieldValue(values, fields, 'DocName');
    const docLiveErr = String(lookupErrors?.doc_id || '').trim();
    if (docId && !docName && !docLiveErr) {
      issues.push({
        field: 'doc_id',
        fields: ['doc_id', 'DocName'],
        kind: 'lookup',
        message: 'Database check: Doc ID not found in database.',
        blocking: true
      });
    }
  }

  if (checksStaff) {
    const staffId = resolvedFieldValue(values, fields, 'staff_id');
    const employeeName = resolvedFieldValue(values, fields, 'EmployeeName');
    const staffLiveErr = String(lookupErrors?.staff_id || '').trim();
    if (staffId && !employeeName && !staffLiveErr) {
      issues.push({
        field: 'staff_id',
        fields: ['staff_id', 'EmployeeName', 'WorkArea'],
        kind: 'lookup',
        message: 'Database check: Staff ID not found in database.',
        blocking: true
      });
    }
  }

  /** @type {Record<string, { kind: 'required' | 'lookup', message: string }>} */
  const fieldFlags = {};
  for (const issue of issues) {
    for (const fname of issue.fields) {
      if (!fieldFlags[fname] || issue.kind === 'lookup') {
        fieldFlags[fname] = { kind: issue.kind, message: issue.message };
      }
    }
  }

  return {
    issues,
    fieldFlags,
    blocking: issues.some((issue) => issue.blocking)
  };
}

/**
 * Detect whether a matched queue document has an unresolved database lookup.
 * Used to surface a failure status chip in the queue list and toolbar.
 * @param {{ template_id?: string | null, template?: string | null, status?: string, fieldList?: { name: string, value?: unknown }[], fields?: { name: string, value?: unknown }[] } | null | undefined} doc
 */
export function hasLookupFailure(doc) {
  if (!doc || doc.status !== 'matched') return false;
  const tpl = String(doc.template_id ?? doc.template ?? '').trim().toLowerCase();
  const list = Array.isArray(doc.fieldList) ? doc.fieldList : Array.isArray(doc.fields) ? doc.fields : [];
  const staffId = resolvedFieldValue({}, list, 'staff_id');
  const employeeName = resolvedFieldValue({}, list, 'EmployeeName');
  if (tpl === 'hr-trainingplan') return Boolean(staffId && !employeeName);
  if (tpl !== 'swp') return false;
  const docId = resolvedFieldValue({}, list, 'doc_id');
  const docName = resolvedFieldValue({}, list, 'DocName');
  return Boolean((docId && !docName) || (staffId && !employeeName));
}

/**
 * Build an updated sidecar when assigning a template to an exceptions document.
 * Preserves OCR text/boxes and any non-empty overlapping fields, resets status
 * to `matched_incomplete` so the document enters review for verification.
 * @param {any} sidecar
 * @param {{ id: string, sourceId?: string, fields?: { name: string }[] }} template
 * @param {string} filename
 * @param {string} processedAt
 */
export function assignTemplateSidecar(sidecar, template, filename, processedAt) {
  const source = sidecar && typeof sidecar === 'object' ? sidecar : {};
  const existingFields = source.fields && typeof source.fields === 'object' ? source.fields : {};

  /** @type {Record<string, { value: string | null, confidence: number }>} */
  const fields = {};
  for (const field of template.fields || []) {
    const prev = existingFields[field.name];
    const prevVal = prev && typeof prev === 'object' ? prev.value : prev;
    const text = prevVal == null ? '' : String(prevVal).trim();
    if (text) {
      const conf = typeof prev?.confidence === 'number' ? prev.confidence : 1;
      fields[field.name] = { value: text, confidence: conf };
    } else {
      fields[field.name] = { value: null, confidence: 0 };
    }
  }

  /** @type {Record<string, unknown>} */
  const extra = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      ![
        'template_id',
        'status',
        'ocr_preview',
        'fields',
        'overall_confidence',
        'source_file',
        'processed_at',
        'extraction_method',
        'ocr_boxes'
      ].includes(key) &&
      !SIDECAR_META_IGNORE.has(key)
    ) {
      extra[key] = value;
    }
  }

  return {
    template_id: template.sourceId || template.id,
    status: 'matched_incomplete',
    ocr_preview: typeof source.ocr_preview === 'string' ? source.ocr_preview : '',
    fields,
    overall_confidence: 0,
    source_file: typeof source.source_file === 'string' && source.source_file ? source.source_file : filename,
    processed_at: processedAt,
    extraction_method: typeof source.extraction_method === 'string' ? source.extraction_method : '',
    ocr_boxes: Array.isArray(source.ocr_boxes) ? source.ocr_boxes : [],
    ...extra
  };
}
