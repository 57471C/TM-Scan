/**
 * Narrow a queue in the browser. The needle is matched against the filename
 * and the text of the visible columns. The server list is left unchanged.
 * @param {Array<Record<string, unknown>> | null | undefined} documents
 * @param {unknown} query
 * @param {(doc: Record<string, unknown>) => string} [textOf]
 */
export function filterDocuments(documents, query, textOf = queueRowText) {
  const list = Array.isArray(documents) ? documents.slice() : [];
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return list;
  return list.filter((doc) => textOf(doc).toLowerCase().includes(needle));
}

/**
 * Text a row shows in the folder table.
 * Status and the processed time are passed in already formatted, because those
 * cells do not show the raw sidecar values. A blank em dash is not searchable.
 * @param {Record<string, unknown> | null | undefined} doc
 * @param {{ statusText?: (doc: Record<string, unknown>) => string, processedText?: (doc: Record<string, unknown>) => string, extraText?: (doc: Record<string, unknown>) => string }} [options]
 */
export function queueRowText(doc, options = {}) {
  const status = options.statusText ? options.statusText(doc || {}) : doc?.status;
  const processed = options.processedText ? options.processedText(doc || {}) : doc?.processed_at;
  const extra = options.extraText ? options.extraText(doc || {}) : '';
  return [
    doc?.filename,
    doc?.template,
    status,
    doc?.staff_id,
    doc?.doc_id,
    doc?.swpd,
    doc?.processed_at,
    processed,
    doc?.possibly_blank ? 'Possibly blank' : '',
    extra
  ]
    .map((value) => (value == null ? '' : String(value).trim()))
    .filter((value) => value && value !== '—')
    .join('\n');
}
