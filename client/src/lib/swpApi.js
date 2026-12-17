import { templateGrantCovers } from './access.js';

export const SWP_API_DEFAULTS = {
  baseUrl: 'https://apps.tmhpl.com.au/triplem.web/VisionAppApi',
  docEndpoint: 'GetSWPDocName',
  staffEndpoint: 'ListEmployeeDetail'
};

/** Vision endpoint that returns bolt-bag part details for a job number. */
export const BOLT_BAG_ENDPOINT = 'GetBoltBagParts';

const PART_CODE = /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{2,40}$/;
const JOB_NUMBER = /^\d{6,8}$/;

const ENDPOINT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const LOOKUP_KEY = /^[A-Za-z0-9_-]{1,32}$/;

export class SwpConfigError extends Error {
  /**
   * @param {string} message
   * @param {number} [status]
   */
  constructor(message, status = 400) {
    super(message);
    this.name = 'SwpConfigError';
    this.status = status;
  }
}

/** Lookups run only for an SWP open in the review folder. */
export function isSwpReview(folder, templateId) {
  return folder === 'review' && String(templateId || '').trim().toLowerCase() === 'swp';
}

/** Staff lookup for SWP or a training plan open in review. Doc lookup stays SWP-only. */
export function isStaffLookupReview(folder, templateId) {
  if (folder !== 'review') return false;
  const id = String(templateId || '').trim().toLowerCase();
  return id === 'swp' || id === 'hr-trainingplan';
}

/** Admins and WHS or HR grants may call ListEmployeeDetail. Accounts stays out. */
const STAFF_LOOKUP_GRANTS = new Set(['swp', 'hr-trainingplan', 'whs', 'hr', 'whs_swp', 'hr_trainingplan']);

export function canUseStaffLookup(user) {
  if (!user || !Array.isArray(user.templates)) return false;
  if (user.templates.includes('*')) return true;
  return user.templates.some((id) => STAFF_LOOKUP_GRANTS.has(String(id).trim().toLowerCase()));
}

/** Part lookup runs only for a Production job card open in review. */
export function isPartLookupReview(folder, templateId) {
  return folder === 'review' && String(templateId || '').trim().toLowerCase() === 'production_jobcard';
}

/** Admins and a Production grant may call GetBoltBagParts. Accounts and SWP stay out. */
export function canUsePartLookup(user) {
  if (!user || !Array.isArray(user.templates)) return false;
  if (user.templates.includes('*')) return true;
  return user.templates.some((grant) => templateGrantCovers(grant, 'Production_jobcard'));
}

/**
 * Call GetBoltBagParts only for a usable job number and part code.
 * An empty part code does not call and is not an error.
 * @param {unknown} jobNumber
 * @param {unknown} partCode
 */
export function partLookupPlan(jobNumber, partCode) {
  const next = String(partCode ?? '').trim();
  if (!next) return { call: false, invalid: false, jobNumber: '', partCode: '' };
  const job = String(jobNumber ?? '').trim();
  if (!PART_CODE.test(next) || !JOB_NUMBER.test(job)) {
    return { call: false, invalid: true, jobNumber: '', partCode: '' };
  }
  return { call: true, invalid: false, jobNumber: job, partCode: next };
}

/**
 * A sidecar id that is safe to send in the lookup body.
 * Empty means there is nothing to look up. Invalid means show a quiet error and do not call.
 * @param {unknown} value
 */
export function lookupKey(value) {
  if (value == null) return { call: false, invalid: false, value: '' };
  const text = String(value).trim();
  if (!text) return { call: false, invalid: false, value: '' };
  if (!LOOKUP_KEY.test(text)) return { call: false, invalid: true, value: text };
  return { call: true, invalid: false, value: text };
}

/** @param {unknown} value */
export function checkBaseUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 300) throw new SwpConfigError('Base URL must be an http(s) URL');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SwpConfigError('Base URL must be an http(s) URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SwpConfigError('Base URL must be an http(s) URL');
  }
  if (url.username || url.password) throw new SwpConfigError('Base URL cannot include a password');
  if (url.search || url.hash) throw new SwpConfigError('Base URL cannot include a query');
  url.search = '';
  url.hash = '';
  return url.toString().replace(/\/$/, '');
}

/**
 * @param {unknown} value
 * @param {string} label
 */
export function checkEndpoint(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!ENDPOINT_NAME.test(text)) throw new SwpConfigError(`${label} must be an endpoint name`);
  return text;
}

/**
 * Blank token keeps the previous token. The token is never returned to the browser.
 * @param {{ baseUrl?: unknown, docEndpoint?: unknown, staffEndpoint?: unknown, token?: unknown }} input
 * @param {{ token?: string }} [previous]
 */
export function normalizeSwpConfig(input, previous = { token: '' }) {
  const baseUrl = checkBaseUrl(input?.baseUrl);
  const docEndpoint = checkEndpoint(input?.docEndpoint, 'Doc endpoint');
  const staffEndpoint = checkEndpoint(input?.staffEndpoint, 'Staff endpoint');
  let token = typeof previous?.token === 'string' ? previous.token : '';
  if (typeof input?.token === 'string' && input.token.length > 0) {
    if (input.token.length > 500 || /[\u0000-\u001f]/.test(input.token)) {
      throw new SwpConfigError('Token is invalid');
    }
    token = input.token;
  }
  if (token && (baseUrl.includes(token) || docEndpoint.includes(token) || staffEndpoint.includes(token))) {
    throw new SwpConfigError('Keep the token in the token field');
  }
  return { baseUrl, docEndpoint, staffEndpoint, token };
}

/** @param {unknown} parsed */
export function parseStoredSwpConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SwpConfigError('SWP settings could not be read');
  }
  const record = /** @type {Record<string, unknown>} */ (parsed);
  return normalizeSwpConfig(
    {
      baseUrl: typeof record.baseUrl === 'string' && record.baseUrl.trim() ? record.baseUrl : SWP_API_DEFAULTS.baseUrl,
      docEndpoint:
        typeof record.docEndpoint === 'string' && record.docEndpoint.trim()
          ? record.docEndpoint
          : SWP_API_DEFAULTS.docEndpoint,
      staffEndpoint:
        typeof record.staffEndpoint === 'string' && record.staffEndpoint.trim()
          ? record.staffEndpoint
          : SWP_API_DEFAULTS.staffEndpoint,
      token: typeof record.token === 'string' ? record.token : ''
    },
    { token: '' }
  );
}

/**
 * An environment token overrides the file. The file copy is left as it was.
 * @param {{ baseUrl: string, docEndpoint: string, staffEndpoint: string, token: string }} config
 * @param {NodeJS.ProcessEnv} [env]
 */
export function applyEnvToken(config, env = process.env) {
  const fromEnv = env?.TM_SCAN_SWP_API_TOKEN;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return { ...config, token: fromEnv, tokenSource: 'env' };
  }
  return { ...config, tokenSource: config.token ? 'file' : 'none' };
}

/** Fields the browser is allowed to see. The token is not one of them. */
export function publicSwpConfig(config) {
  return {
    baseUrl: config.baseUrl,
    docEndpoint: config.docEndpoint,
    staffEndpoint: config.staffEndpoint,
    tokenSet: Boolean(config.token),
    tokenSource: config.tokenSource || (config.token ? 'file' : 'none')
  };
}

/** @param {string} baseUrl @param {string} endpoint */
export function endpointUrl(baseUrl, endpoint) {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = `${path}/${String(endpoint).replace(/^\/+/, '')}`;
  url.search = '';
  url.hash = '';
  return url;
}

/**
 * Call the API only after doc_id or staff_id changes. An unchanged blur does not call.
 * @param {unknown} field
 * @param {unknown} before
 * @param {unknown} after
 */
export function lookupPlan(field, before, after) {
  if (field !== 'doc_id' && field !== 'staff_id') return { call: false, invalid: false, value: '' };
  const previous = String(before ?? '').trim();
  const next = String(after ?? '').trim();
  if (next === previous) return { call: false, invalid: false, value: '' };
  const key = lookupKey(next);
  if (!key.call) return { call: false, invalid: key.invalid, value: '' };
  return { call: true, invalid: false, value: key.value };
}

/**
 * Copy looked-up names into the draft. A missing or blank name keeps the previous value.
 * A failed payload leaves the draft unchanged.
 * @param {Record<string, string>} draft
 * @param {unknown} field
 * @param {unknown} payload
 */
export function applyLookupNames(draft, field, payload) {
  const next = { ...(draft || {}) };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return next;
  const record = /** @type {Record<string, unknown>} */ (payload);
  if (record.ok !== true) return next;
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  if (field === 'doc_id') {
    const docName = text(record.DocName);
    if (docName) next.DocName = docName;
  } else if (field === 'staff_id') {
    const employee = text(record.EmployeeName);
    const area = text(record.WorkArea);
    if (employee) next.EmployeeName = employee;
    if (area) next.WorkArea = area;
  }
  return next;
}

/**
 * POST {base}/GetSWPDocName with JSON {DocID} and X-API-Key.
 * The token stays in the header so it is not written into a URL or body.
 * @param {{ baseUrl: string, docEndpoint: string, token: string }} config
 * @param {string} docId
 */
export function docRequest(config, docId) {
  return postRequest(config.baseUrl, config.docEndpoint, config.token, { DocID: docId });
}

/**
 * POST {base}/ListEmployeeDetail with JSON {EmployeeNumber} and X-API-Key.
 * @param {{ baseUrl: string, staffEndpoint: string, token: string }} config
 * @param {string} employeeNumber
 */
export function staffRequest(config, employeeNumber) {
  return postRequest(config.baseUrl, config.staffEndpoint, config.token, { EmployeeNumber: employeeNumber });
}

/**
 * POST {base}/GetBoltBagParts with JSON {JobcardNumber} and X-API-Key.
 * @param {{ baseUrl: string, token: string }} config
 * @param {string} jobNumber
 */
export function boltBagRequest(config, jobNumber) {
  return postRequest(config.baseUrl, BOLT_BAG_ENDPOINT, config.token, { JobcardNumber: jobNumber });
}

/**
 * @param {string} baseUrl
 * @param {string} endpoint
 * @param {string} token
 * @param {Record<string, string>} body
 */
function postRequest(baseUrl, endpoint, token, body) {
  return {
    url: endpointUrl(baseUrl, endpoint).toString(),
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'x-api-key': token
    },
    body: JSON.stringify(body)
  };
}

/** @param {unknown} value */
function cleanLabel(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 200) return null;
  if (/[\u0000-\u001f]/.test(text)) return null;
  return text;
}

/** @param {unknown} payload */
function okData(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = /** @type {Record<string, unknown>} */ (payload);
  if (record.status !== 'ok' || !record.data || typeof record.data !== 'object' || Array.isArray(record.data)) {
    return null;
  }
  return /** @type {Record<string, unknown>} */ (record.data);
}

/** @param {unknown} payload */
export function parseDocPayload(payload) {
  const data = okData(payload);
  if (!data) return { ok: false, error: 'SWP lookup was refused' };
  const swpName = cleanLabel(data.SWPName);
  if (!swpName) return { ok: false, error: 'SWP lookup returned no name' };
  return { ok: true, swpName };
}

/**
 * Description for one part code in a GetBoltBagParts body.
 * The kit key's `des` wins. A component `ic` matches when the code is that item.
 * @param {unknown} payload
 * @param {unknown} partCode
 * @returns {string | null}
 */
export function parseBoltBagDescription(payload, partCode) {
  const wanted = String(partCode ?? '').trim();
  if (!PART_CODE.test(wanted)) return null;
  const data = okData(payload);
  if (!data) return null;
  const wantedLower = wanted.toLowerCase();
  for (const [key, value] of Object.entries(data)) {
    if (key.toLowerCase() !== wantedLower || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const description = cleanLabel(/** @type {Record<string, unknown>} */ (value).des);
    if (description) return description;
  }
  for (const value of Object.values(data)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const parts = /** @type {Record<string, unknown>} */ (value).parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const record = /** @type {Record<string, unknown>} */ (part);
      const ic = typeof record.ic === 'string' ? record.ic.trim() : '';
      if (ic.toLowerCase() !== wantedLower) continue;
      const description = cleanLabel(record.des);
      if (description) return description;
    }
  }
  return null;
}

/** @param {unknown} payload */
export function parseStaffPayload(payload) {
  const data = okData(payload);
  if (!data) return { ok: false, error: 'SWP lookup was refused' };
  const employeeName = cleanLabel(data.EmployeeName);
  const workArea = cleanLabel(data.WorkArea);
  if (!employeeName && !workArea) return { ok: false, error: 'SWP lookup returned no staff details' };
  return { ok: true, employeeName, workArea };
}

/**
 * @param {unknown} text
 * @param {string} secret
 */
export function redactSecret(text, secret) {
  let value = String(text ?? '');
  if (!secret) return value;
  value = value.split(secret).join('[redacted]');
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) value = value.split(encoded).join('[redacted]');
  return value;
}

/**
 * A value that can be sent back to the settings form.
 * Anything that contained a token is replaced with the fallback.
 * @param {unknown} value
 * @param {unknown[]} secrets
 * @param {string} fallback
 */
export function echoSetting(value, secrets, fallback) {
  const original = typeof value === 'string' ? value : '';
  let text = original;
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret) text = redactSecret(text, secret);
  }
  if (text !== original || /token=/i.test(original)) return fallback;
  return text;
}
