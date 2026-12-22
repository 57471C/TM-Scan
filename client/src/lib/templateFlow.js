function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function mergeLabel(value) {
  const mode = text(value).toLowerCase();
  if (mode === 'jobcard' || mode === 'sticker') return mode;
  return '—';
}

function digits(value) {
  return Number.isInteger(value) && value >= 0 ? String(value) : '—';
}

function keywordsOf(data) {
  const raw = data?.classification?.keywords;
  if (!Array.isArray(raw)) return [];
  const keywords = [];
  for (const entry of raw) {
    const keyword = text(entry);
    if (keyword && !keywords.includes(keyword)) keywords.push(keyword);
  }
  return keywords;
}

function fieldsOf(data) {
  if (!Array.isArray(data?.fields)) return [];
  const fields = [];
  for (const raw of data.fields) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || !raw.name.trim()) continue;
    fields.push({
      name: raw.name.trim(),
      anchor: text(raw.anchor),
      extract: text(raw.extract),
      minDigits: digits(raw.min_digits),
      maxDigits: digits(raw.max_digits)
    });
  }
  return fields;
}

function metadataOf(data) {
  const raw = data?.filehold?.metadataFields;
  if (!Array.isArray(raw)) return [];
  const columns = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string') continue;
    const header = entry.name;
    if (!header.trim() || /[\u0000-\u001f]/.test(header)) continue;
    columns.push({ header, value: typeof entry.value === 'string' ? entry.value : '' });
  }
  return columns;
}

/**
 * Read-only flowchart for one template JSON object.
 * Returns null when the object has no usable id.
 * @param {unknown} data
 */
export function templateFlow(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const record = /** @type {Record<string, any>} */ (data);
  const id = text(record.id);
  if (!id || id.length > 64 || /[\u0000-\u001f/\\]/.test(id)) return null;
  const name = text(record.name) || id;
  const keywords = keywordsOf(record);
  const fields = fieldsOf(record);
  const requireReview = record.require_review === true;
  const destination = requireReview ? 'review' : 'processed';
  const output = record.output && typeof record.output === 'object' ? record.output : {};
  const filehold = record.filehold && typeof record.filehold === 'object' ? record.filehold : {};
  const folderPath = text(filehold.folderPath) || '—';
  const schemaName = text(filehold.schemaName) || '—';
  const rename = text(output.rename) || '—';
  const columns = metadataOf(record);
  const enabled = record.enabled !== false;
  const enabledFallback = record.enabled_fallback !== false;

  /** @type {{ kind: string, title: string, field?: string, lines: { label: string, value: string }[], columns?: { header: string, value: string }[] }[]} */
  const nodes = [
    {
      kind: 'trigger',
      title: 'Trigger',
      lines: [{ label: 'Keywords', value: keywords.length ? keywords.join(', ') : '—' }]
    }
  ];
  for (const field of fields) {
    nodes.push({
      kind: 'field',
      title: field.name,
      field: field.name,
      lines: [
        { label: 'Name', value: field.name },
        { label: 'Anchor', value: field.anchor || '—' },
        { label: 'Extract', value: field.extract || '—' },
        { label: 'Min digits', value: field.minDigits },
        { label: 'Max digits', value: field.maxDigits }
      ]
    });
  }
  nodes.push({
    kind: 'route',
    title: 'Route',
    lines: [
      { label: 'Require review', value: requireReview ? 'true' : 'false' },
      { label: 'Destination', value: destination }
    ]
  });
  nodes.push({
    kind: 'output',
    title: 'Output',
    lines: [
      { label: 'Folder', value: folderPath },
      { label: 'Schema', value: schemaName },
      { label: 'Rename', value: rename },
      { label: 'Merge', value: mergeLabel(record.merge) }
    ],
    columns
  });

  return {
    id,
    name,
    keywords,
    fieldCount: fields.length,
    requireReview,
    destination,
    enabled,
    enabledFallback,
    nodes
  };
}
