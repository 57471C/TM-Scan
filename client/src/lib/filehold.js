import { lookupKey } from './swpApi.js';

const PDF_NAME = /^[^\u0000-\u001f\\/]{1,236}\.pdf$/i;

/**
 * True when the template has a FileHold folder and schema to post.
 * @param {{ filehold?: { folderPath?: string, schemaName?: string } } | null | undefined} template
 */
export function fileholdConfigured(template) {
  const folder = text(template?.filehold?.folderPath);
  const schema = text(template?.filehold?.schemaName);
  return Boolean(folder && schema);
}

/**
 * Expanded AddFileHoldDocument fields. `configured: false` means archive locally.
 * @param {any} template
 * @param {any} sidecar
 * @param {Date} [now]
 */
export function fileholdRequest(template, sidecar, now = new Date()) {
  if (!fileholdConfigured(template)) return { ok: false, configured: false, error: '' };
  const folderPath = expandOutputValue(text(template.filehold.folderPath), sidecar, now).trim();
  const schemaName = expandOutputValue(text(template.filehold.schemaName), sidecar, now).trim();
  if (!usableFolder(folderPath)) return { ok: false, configured: true, error: 'FileHold folder path is not ready' };
  if (!usableSchema(schemaName)) return { ok: false, configured: true, error: 'FileHold schema name is not ready' };
  const archiveName = plannedArchiveName(template, sidecar, now);
  if (!archiveName) return { ok: false, configured: true, error: 'FileHold document name is not ready' };
  const documentName = archiveName.replace(/\.pdf$/i, '');
  if (!documentName) return { ok: false, configured: true, error: 'FileHold document name is not ready' };
  if (text(template?.id) === 'Production_jobcard' && !sidecarField(sidecar, 'part_code')) {
    return { ok: false, configured: true, error: PART_CODE_NOT_READY };
  }
  return {
    ok: true,
    configured: true,
    folderPath,
    schemaName,
    documentName,
    archiveName,
    metadata: metadataJson(template, sidecar, now, documentName)
  };
}

/**
 * `{today}` is the UTC date as `dd/mm/yyyy`. `{dd-Mm-yyyy}` is the UTC date as `dd-MM-yyyy`.
 * `{ddmmyy}` is today's UTC date as six digits.
 * `{yyyymmdd}`, `{yyyy-mm-dd}`, `{ddmmyyyy}`, `{dd/mm/yyyy}`, and `{dd-mm-yyyy}` come from the SWP sticker.
 * Stock Update List and Stock Cycle Count use today's UTC date for `{yyyymmdd}`.
 * FileHold reads a dashed day-month string as month-day, so SWP FileDate uses `{yyyy-mm-dd}`.
 * `{PDFfilename}` is left unchanged.
 * @param {string} value
 * @param {any} sidecar
 * @param {Date} [now]
 */
export function expandOutputValue(value, sidecar, now = new Date()) {
  const saved = '\u0001PDFfilename\u0001';
  let out = String(value ?? '').replaceAll('{PDFfilename}', saved);
  if (out.includes('{today}')) out = out.replaceAll('{today}', todayDdmmyyyy(now));
  if (out.includes('{dd-Mm-yyyy}')) out = out.replaceAll('{dd-Mm-yyyy}', todayDdMmYyyy(now));
  if (out.includes('{ddmmyy}')) out = out.replaceAll('{ddmmyy}', todayDdmmyy(now));
  if (stockRenameUsesToday(sidecar) && out.includes('{yyyymmdd}')) {
    out = out.replaceAll('{yyyymmdd}', todayYyyymmdd(now));
  }
  out = replaceSwpTokens(out, sidecar);
  const fields = sidecar?.fields && typeof sidecar.fields === 'object' ? sidecar.fields : {};
  for (const [name, field] of Object.entries(fields)) {
    const placeholder = `{${name}}`;
    if (!out.includes(placeholder)) continue;
    const raw = field && typeof field === 'object' ? field.value : field;
    out = out.replaceAll(placeholder, raw == null ? '' : String(raw));
  }
  return out.replaceAll(saved, '{PDFfilename}');
}

/**
 * HTTP failure text for a FileHold response. Null means the upload was accepted.
 * The token is never included.
 * @param {number} status
 * @param {string} body
 * @param {string} token
 */
export function fileHoldResult(status, body, token) {
  const parsed = parseJson(body);
  const message = jsonMessage(parsed, token);
  if (status === 200 || status === 201 || status === 204) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = /** @type {Record<string, unknown>} */ (parsed);
    if (typeof record.status !== 'string' || record.status === 'ok') return null;
    return message || cleanPublicMessage(record.status, token) || 'FileHold upload was refused';
  }
  if (message) return message;
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `FileHold upload failed (HTTP ${status})`;
  return 'FileHold upload failed';
}

/** Saved when a job card is approved before its part code is filled in. */
export const PART_CODE_NOT_READY = 'Part code is not ready';

/**
 * Hide a stale part-code refusal once the part code is filled in.
 * A description on its own does not clear the banner. Other FileHold errors stay.
 * @param {unknown} error
 * @param {unknown} partCode
 */
export function reviewFileHoldError(error, partCode) {
  const message = typeof error === 'string' ? error.trim() : '';
  if (message === PART_CODE_NOT_READY && String(partCode ?? '').trim()) return '';
  return message;
}

/** @param {string} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {Date} now */
function todayDdmmyyyy(now) {
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const year = String(now.getUTCFullYear());
  return `${day}/${month}/${year}`;
}

/** Today's UTC date as `dd-MM-yyyy`. AccountsAP FileDate uses this, not the sticker. */
function todayDdMmYyyy(now) {
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const year = String(now.getUTCFullYear());
  return `${day}-${month}-${year}`;
}

/** Today's UTC date as `yyyymmdd`. Stock renames use this. Other templates keep the sticker token. */
function todayYyyymmdd(now) {
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const year = String(now.getUTCFullYear());
  return `${year}${month}${day}`;
}

/** @param {any} sidecar */
function stockRenameUsesToday(sidecar) {
  const id = text(sidecar?.template_id) || text(sidecar?.id);
  return id === 'Production_stockupdate' || id === 'Production_stockcycle';
}

/** @param {Date} now */
function todayDdmmyy(now) {
  const day = String(now.getUTCDate()).padStart(2, '0');
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const year = String(now.getUTCFullYear() % 100).padStart(2, '0');
  return `${day}${month}${year}`;
}

/** @param {string} out @param {any} sidecar */
function replaceSwpTokens(out, sidecar) {
  const swpd = fieldText(sidecar, 'swpd');
  const dates = stickerFileDates(swpd);
  if (out.includes('{yyyymmdd}')) out = out.replaceAll('{yyyymmdd}', dates ? swpd : '');
  if (out.includes('{ddmmyyyy}')) out = out.replaceAll('{ddmmyyyy}', dates?.compact || '');
  if (out.includes('{dd/mm/yyyy}')) out = out.replaceAll('{dd/mm/yyyy}', dates?.slashed || '');
  if (out.includes('{dd-mm-yyyy}')) out = out.replaceAll('{dd-mm-yyyy}', dates?.dashed || '');
  if (out.includes('{yyyy-mm-dd}')) out = out.replaceAll('{yyyy-mm-dd}', dates?.iso || '');
  if (out.includes('{filename}')) out = out.replaceAll('{filename}', swpFilenameStem(sidecar));
  if (out.includes('{StaffID}')) {
    out = out.replaceAll('{StaffID}', fieldText(sidecar, 'StaffID') || fieldText(sidecar, 'staff_id'));
  }
  for (const name of ['DocName', 'EmployeeName', 'WorkArea']) {
    const placeholder = `{${name}}`;
    if (out.includes(placeholder)) out = out.replaceAll(placeholder, fieldText(sidecar, name));
  }
  return out;
}

/** @param {any} sidecar @param {string} name */
function fieldText(sidecar, name) {
  const raw = sidecar?.fields?.[name];
  const value = raw && typeof raw === 'object' ? raw.value : raw;
  if (value == null) return '';
  return String(value).trim();
}

/** @param {string} swpd */
export function stickerFileDates(swpd) {
  const textValue = String(swpd || '').trim();
  if (!/^\d{8}$/.test(textValue)) return null;
  const year = Number(textValue.slice(0, 4));
  const month = Number(textValue.slice(4, 6));
  const day = Number(textValue.slice(6, 8));
  if (!isCalendarDate(year, month, day)) return null;
  const dd = String(day).padStart(2, '0');
  const mm = String(month).padStart(2, '0');
  return {
    compact: `${dd}${mm}${year}`,
    slashed: `${dd}/${mm}/${year}`,
    dashed: `${dd}-${mm}-${year}`,
    iso: `${year}-${mm}-${dd}`
  };
}

/** @param {number} year @param {number} month @param {number} day */
function isCalendarDate(year, month, day) {
  if (year < 1900 || year > 2100 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const max = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month];
  return Boolean(max) && day <= max;
}

/** @param {any} sidecar */
function swpFilenameStem(sidecar) {
  const staff = fieldText(sidecar, 'StaffID') || fieldText(sidecar, 'staff_id');
  if (!lookupKey(staff).call) return '';
  const doc = sanitizeDocName(fieldText(sidecar, 'DocName'));
  if (!doc) return '';
  const swpd = fieldText(sidecar, 'swpd');
  if (!stickerFileDates(swpd)) return '';
  const stem = `${staff}-${doc}-${swpd}`;
  if (stem.length > 236 || stem.includes('..') || stem.includes('/') || stem.includes('\\')) return '';
  return stem;
}

/** @param {string} value */
function sanitizeDocName(value) {
  let out = '';
  let prevDot = false;
  for (const ch of String(value || '')) {
    const code = ch.codePointAt(0);
    if (code <= 0x1f || code === 0x7f || '\\/:*?"<>|{}'.includes(ch)) {
      prevDot = false;
      continue;
    }
    if (ch === '.') {
      if (prevDot) continue;
      prevDot = true;
    } else {
      prevDot = false;
    }
    out += ch;
  }
  out = [...out].slice(0, 150).join('').trim().replace(/^\.+|\.+$/g, '').trim();
  if (!out || out === '.' || out === '..') return '';
  return out;
}

/**
 * @param {any} template
 * @param {any} sidecar
 * @param {Date} now
 */
function plannedArchiveName(template, sidecar, now) {
  const pattern = text(template?.output?.rename);
  if (!pattern) return '';
  const scannerId = text(template?.sourceId) || text(template?.id);
  if (scannerId === 'swp' && !swpFilenameStem(sidecar)) return '';
  if (pattern.includes('{StaffID}') && !(fieldText(sidecar, 'StaffID') || fieldText(sidecar, 'staff_id'))) {
    return '';
  }
  const name = expandOutputValue(pattern, sidecarForRename(template, sidecar), now);
  if (!name || name === pattern || !usablePdfName(name)) return '';
  return name;
}

/**
 * Stock renames read `{yyyymmdd}` from the template id when the sidecar has not stored one yet.
 * @param {any} template
 * @param {any} sidecar
 */
function sidecarForRename(template, sidecar) {
  const id = text(template?.id);
  if (id !== 'Production_stockupdate' && id !== 'Production_stockcycle') return sidecar;
  const source = sidecar && typeof sidecar === 'object' ? sidecar : {};
  if (text(source.template_id)) return source;
  return { ...source, template_id: id };
}

/** @param {string} name */
function usablePdfName(name) {
  return (
    name.length <= 240 &&
    PDF_NAME.test(name) &&
    name.trim() === name &&
    !name.includes('{') &&
    !name.includes('..')
  );
}

/** @param {string} value */
function usableFolder(value) {
  return (
    Boolean(value) &&
    value.length <= 300 &&
    value.trim() === value &&
    !value.includes('{') &&
    !value.includes('}') &&
    !value.includes('\\') &&
    !value.includes('..') &&
    !/[\u0000-\u001f]/.test(value)
  );
}

/** @param {string} value */
function usableSchema(value) {
  return (
    Boolean(value) &&
    value.length <= 80 &&
    value.trim() === value &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !value.includes('{') &&
    !value.includes('}') &&
    !/[\u0000-\u001f]/.test(value)
  );
}

/**
 * @param {any} template
 * @param {any} sidecar
 * @param {Date} now
 */
/**
 * Template metadata fields only, in template order. A trailing space in a key is kept.
 * `{filename}` is the document name, which is the archive filename without its extension.
 * Employee Number is a JSON integer. Every other value stays a string.
 * A job card sends Jobcard Number and FileDate, plus Part Code from the bolt-bag API.
 * The upload is refused when that code is missing. Stock Update List sends FileDate only.
 * Stock Cycle Count sends Part Code when it has a value, plus FileDate.
 * Document Name, Jobcard Number, and BatchNo are not sent for either stock template.
 * @param {any} template
 * @param {any} sidecar
 * @param {Date} now
 * @param {string} documentName
 */
function metadataJson(template, sidecar, now, documentName) {
  if (isProductionTemplate(template)) return productionMetadata(template, sidecar, now);
  /** @type {Record<string, string | number>} */
  const pairs = {};
  const raw = template?.filehold?.metadataFields;
  if (!Array.isArray(raw)) return null;
  for (const field of raw) {
    if (!field || typeof field.name !== 'string') continue;
    const name = field.name;
    if (!name.trim() || /[\u0000-\u001f]/.test(name) || Object.prototype.hasOwnProperty.call(pairs, name)) continue;
    const value = typeof field.value === 'string' ? field.value : '';
    const expanded = value.trim() === '{filename}' ? documentName : expandOutputValue(value, sidecar, now);
    if (name === 'Employee Number') {
      const number = employeeNumber(expanded);
      if (number !== undefined) pairs[name] = number;
      continue;
    }
    pairs[name] = expanded;
  }
  if (Object.keys(pairs).length === 0) return null;
  return JSON.stringify(pairs);
}

function isProductionTemplate(template) {
  const id = text(template?.id);
  return id === 'Production_jobcard' || id === 'Production_stockupdate' || id === 'Production_stockcycle';
}

/** @param {any} sidecar @param {string} name */
function sidecarField(sidecar, name) {
  const fields = sidecar?.fields && typeof sidecar.fields === 'object' ? sidecar.fields : {};
  const field = fields[name];
  const raw = field && typeof field === 'object' ? field.value : field;
  return raw == null ? '' : String(raw).trim();
}

/**
 * ScanProduction metadata. A job card has already been refused when its API part
 * code is missing. Stock Update List sends FileDate only. Stock Cycle Count omits
 * an empty part code. Document Name and BatchNo are not sent.
 * @param {any} template
 * @param {any} sidecar
 * @param {Date} now
 */
function productionMetadata(template, sidecar, now) {
  const id = text(template?.id);
  if (id === 'Production_stockupdate') {
    return JSON.stringify({ FileDate: todayDdMmYyyy(now) });
  }
  if (id === 'Production_stockcycle') {
    /** @type {Record<string, string>} */
    const pairs = {};
    const partCode = sidecarField(sidecar, 'part_code');
    if (partCode) pairs['Part Code'] = partCode;
    pairs.FileDate = todayDdMmYyyy(now);
    return JSON.stringify(pairs);
  }
  /** @type {Record<string, string>} */
  const pairs = { 'Jobcard Number': sidecarField(sidecar, 'job_number') };
  const partCode = sidecarField(sidecar, 'part_code');
  if (partCode) pairs['Part Code'] = partCode;
  pairs.FileDate = todayDdMmYyyy(now);
  return JSON.stringify(pairs);
}

/** @param {string} value */
function employeeNumber(value) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return undefined;
  const number = Number(text);
  if (!Number.isSafeInteger(number)) return undefined;
  return number;
}

/** @param {string} body */
function parseJson(body) {
  if (!body || body.length > 100_000) return null;
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** @param {unknown} parsed @param {string} token */
function jsonMessage(parsed, token) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
  const record = /** @type {Record<string, unknown>} */ (parsed);
  for (const key of ['message', 'error', 'Message', 'title', 'Error', 'detail', 'Detail', 'Title']) {
    const clean = cleanPublicMessage(record[key], token);
    if (clean) return clean;
  }
  return jsonDataMessage(record.data, token);
}

/** String `data`, or `message` / `error` inside a `data` object. */
function jsonDataMessage(data, token) {
  if (typeof data === 'string') return cleanPublicMessage(data, token);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
  const record = /** @type {Record<string, unknown>} */ (data);
  for (const key of ['message', 'error']) {
    const clean = cleanPublicMessage(record[key], token);
    if (clean) return clean;
  }
  return '';
}

/** @param {unknown} value @param {string} token */
function cleanPublicMessage(value, token) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    if (ch.codePointAt(0) > 0x1f && ch !== '\u007f') out += ch;
  }
  if (token) out = out.replaceAll(token, '');
  out = out.trim();
  return out ? [...out].slice(0, 240).join('') : '';
}
