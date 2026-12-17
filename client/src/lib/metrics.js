import { isAdmin, userCanSeeTemplate } from './access.js';

/** Status values stored in processing_metrics. `archived` is out of the live queues. */
export const METRIC_STATUSES = ['intake', 'review', 'processed', 'exceptions', 'archived'];

export const DURATION_BUCKETS = [
  { id: 'under-1m', label: 'Under 1 min', maxMs: 60 * 1000, color: '#0284c7' },
  { id: '1m-5m', label: '1–5 min', maxMs: 5 * 60 * 1000, color: '#0f766e' },
  { id: '5m-30m', label: '5–30 min', maxMs: 30 * 60 * 1000, color: '#b45309' },
  { id: '30m-2h', label: '30 min–2 h', maxMs: 2 * 60 * 60 * 1000, color: '#6d28d9' },
  { id: '2h-24h', label: '2–24 h', maxMs: 24 * 60 * 60 * 1000, color: '#be123c' },
  { id: 'over-24h', label: 'Over 24 h', maxMs: Infinity, color: '#a8a29e' }
];

const PIE_COLORS = ['#0284c7', '#0f766e', '#b45309', '#be123c', '#6d28d9', '#3f6212', '#0369a1', '#57534e'];

const DEFAULT_DATABASE_URL = 'postgresql://tm_scan@127.0.0.1:5434/tm_scan';

/**
 * Connection string for the metrics database.
 * The default is the TM-Scan cluster on port 5434. `TM_SCAN_DATABASE_URL` overrides it.
 * The value is never logged.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [env]
 */
export function databaseUrl(env = process.env) {
  const configured = typeof env.TM_SCAN_DATABASE_URL === 'string' ? env.TM_SCAN_DATABASE_URL.trim() : '';
  return configured || DEFAULT_DATABASE_URL;
}

/** Drop a postgres URL so a log line cannot carry credentials. */
export function metricsLogText(error) {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return text.replace(/postgres(?:ql)?:\/\/\S+/gi, 'database');
}

/**
 * A metrics filename. Rejects paths and control characters.
 * @param {unknown} name
 */
export function metricFilename(name) {
  if (typeof name !== 'string') return null;
  const text = name.trim();
  if (text.length < 1 || text.length > 255) return null;
  if (text.includes('/') || text.includes('\\') || text.includes('..')) return null;
  if (/[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

/**
 * A sidecar template id, or null when the document is unmatched.
 * An illegal id is rejected (`undefined`) so the caller can skip the write.
 * @param {unknown} id
 * @returns {string | null | undefined}
 */
export function metricTemplateId(id) {
  if (id == null) return null;
  if (typeof id !== 'string') return undefined;
  const text = id.trim();
  if (!text) return null;
  if (text.length > 128) return undefined;
  if (text.includes('/') || text.includes('\\') || text.includes('..')) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(text)) return undefined;
  return text;
}

/**
 * The one timestamp column a stage sets. Archived sets none, so earlier times stay.
 * @param {string} status
 * @param {Date | string} [at]
 */
export function stageTimes(status, at = new Date()) {
  if (!METRIC_STATUSES.includes(status)) return null;
  const stamp = at instanceof Date ? at.toISOString() : typeof at === 'string' && at.trim() ? at.trim() : null;
  const times = {
    intake_time: null,
    review_time: null,
    processed_time: null,
    exception_time: null
  };
  if (status === 'intake') times.intake_time = stamp;
  else if (status === 'review') times.review_time = stamp;
  else if (status === 'processed') times.processed_time = stamp;
  else if (status === 'exceptions') times.exception_time = stamp;
  return { status, ...times };
}

/** @param {unknown} value */
function isoTime(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return null;
}

/** @param {unknown} sidecar @param {string} key */
function sidecarTime(sidecar, key) {
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) return null;
  return isoTime(/** @type {Record<string, unknown>} */ (sidecar)[key]);
}

/**
 * One backfill row. Later folders overwrite earlier ones, so this replaces every column.
 * @param {{ filename: unknown, status: string, sidecar?: unknown, mtime?: Date | string | null }} input
 */
export function snapshotRow({ filename, status, sidecar, mtime }) {
  const name = metricFilename(filename);
  if (!name || !METRIC_STATUSES.includes(status)) return null;
  const seen = isoTime(mtime);
  const processedAt = sidecarTime(sidecar, 'processed_at') || seen;
  const archivedAt = sidecarTime(sidecar, 'archived_at');
  const rawTemplate =
    sidecar && typeof sidecar === 'object' && !Array.isArray(sidecar)
      ? /** @type {Record<string, unknown>} */ (sidecar).template_id
      : null;
  const parsedTemplate = metricTemplateId(rawTemplate);
  const templateId = parsedTemplate === undefined ? null : parsedTemplate;
  const times = {
    intake_time: null,
    review_time: null,
    processed_time: null,
    exception_time: null
  };
  if (status === 'intake') {
    times.intake_time = seen;
  } else if (status === 'review') {
    times.intake_time = processedAt;
    times.review_time = processedAt;
  } else if (status === 'exceptions') {
    times.intake_time = processedAt;
    times.exception_time = processedAt;
  } else if (status === 'processed') {
    times.intake_time = processedAt;
    times.processed_time = processedAt;
  } else if (status === 'archived') {
    times.intake_time = processedAt;
    times.processed_time = archivedAt || processedAt;
  }
  return { filename: name, templateId, status, ...times };
}

/** @param {unknown} value */
function timeMs(value) {
  if (value == null || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Stats for one set of metric rows.
 * Processed counts and mix use `processed_time`. Queues are the current status.
 * The processing-time graph (dots, duration buckets, and docs/min) skips exceptions.
 * Review is a partial match: the row is in review, or it kept a review_time.
 * @param {Record<string, unknown>[]} rows
 * @param {Date} [now]
 */
export function summarizeMetrics(rows, now = new Date()) {
  const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now.getTime() : Date.now();
  const day = 24 * 60 * 60 * 1000;
  const cutoff = { h24: at - day, d7: at - 7 * day, d30: at - 30 * day };
  const processed = { h24: 0, d7: 0, d30: 0 };
  let perMinute = 0;
  const queues = { intake: 0, review: 0, processed: 0, exceptions: 0 };
  /** @type {Map<string, number>} */
  const mixCounts = new Map();
  const durations = DURATION_BUCKETS.map((bucket) => ({ id: bucket.id, label: bucket.label, count: 0 }));
  /** @type {{ at: number, durationMs: number }[]} */
  const points = [];
  /** @type {Map<string, { templateId: string | null, total: number, success: number, exceptions: number, review: number }>} */
  const groups = new Map();

  for (const row of rows || []) {
    const status = typeof row?.status === 'string' ? row.status : '';
    if (Object.prototype.hasOwnProperty.call(queues, status)) queues[status] += 1;
    const templateKey = typeof row?.template_id === 'string' && row.template_id.trim() ? row.template_id.trim() : '';
    let group = groups.get(templateKey);
    if (!group) {
      group = { templateId: templateKey || null, total: 0, success: 0, exceptions: 0, review: 0 };
      groups.set(templateKey, group);
    }
    group.total += 1;
    if (status === 'processed' || status === 'archived') group.success += 1;
    if (status === 'exceptions') group.exceptions += 1;
    if (status === 'review' || timeMs(row?.review_time) != null) group.review += 1;

    const processedMs = timeMs(row?.processed_time);
    if (processedMs == null || processedMs < cutoff.d30) continue;
    if (processedMs >= cutoff.h24) processed.h24 += 1;
    if (processedMs >= cutoff.d7) processed.d7 += 1;
    processed.d30 += 1;
    mixCounts.set(templateKey, (mixCounts.get(templateKey) || 0) + 1);
    if (status === 'exceptions') continue;
    if (processedMs >= at - 60 * 1000) perMinute += 1;
    const intakeMs = timeMs(row?.intake_time);
    if (intakeMs == null) continue;
    const elapsed = processedMs - intakeMs;
    const bucket = DURATION_BUCKETS.findIndex((item) => elapsed < item.maxMs);
    if (bucket >= 0) {
      durations[bucket].count += 1;
      points.push({ at: processedMs, durationMs: Math.max(0, elapsed) });
    }
  }

  const mix = [...mixCounts.entries()]
    .map(([key, count]) => ({ templateId: key || null, count }))
    .sort((a, b) => b.count - a.count || String(a.templateId || '').localeCompare(String(b.templateId || '')));

  const templates = [...groups.values()]
    .map((group) => {
      const decided = group.success + group.exceptions;
      return {
        templateId: group.templateId,
        total: group.total,
        success: group.success,
        exceptions: group.exceptions,
        review: group.review,
        successRate: decided === 0 ? null : group.success / decided,
        exceptionRate: group.total === 0 ? null : group.exceptions / group.total
      };
    })
    .sort((a, b) => String(a.templateId || '').localeCompare(String(b.templateId || '')));

  points.sort((a, b) => a.at - b.at || a.durationMs - b.durationMs);

  return { processed, mix, queues, durations, templates, points, perMinute };
}

/**
 * @param {Record<string, unknown>[]} rows
 * @param {string[] | null | undefined} ids Null means every row. A list drops unmatched rows.
 */
export function rowsForGrants(rows, ids) {
  if (ids == null) return (rows || []).slice();
  const allowed = new Set(ids);
  return (rows || []).filter((row) => typeof row?.template_id === 'string' && allowed.has(row.template_id));
}

/**
 * Template ids whose rows a user may see. Admin is null (no filter).
 * Grants expand to both the file id and the sidecar source id.
 * @param {{ templates?: string[] } | null | undefined} user
 * @param {{ id?: string, sourceId?: string }[]} templates
 */
export function metricTemplateIds(user, templates) {
  if (isAdmin(user)) return null;
  /** @type {string[]} */
  const ids = [];
  for (const template of templates || []) {
    if (!userCanSeeTemplate(user, template)) continue;
    for (const value of [template?.sourceId, template?.id]) {
      if (typeof value === 'string' && value.trim() && !ids.includes(value)) ids.push(value);
    }
  }
  return ids;
}

/**
 * Pie slices for a mix. One slice is a circle, because a full arc path does not draw.
 * @param {{ label?: string, count?: number }[]} mix
 */
export function pieSlices(mix) {
  const slices = (mix || []).filter((item) => Number(item?.count) > 0);
  const total = slices.reduce((sum, item) => sum + Number(item.count), 0);
  if (total <= 0) return [];
  const colored = slices.map((item, index) => ({
    label: item.label || 'Unmatched',
    count: Number(item.count),
    fraction: Number(item.count) / total,
    color: PIE_COLORS[index % PIE_COLORS.length],
    circle: false,
    d: ''
  }));
  if (colored.length === 1) {
    colored[0].circle = true;
    return colored;
  }
  const cx = 50;
  const cy = 50;
  const radius = 42;
  let angle = -Math.PI / 2;
  const start = angle;
  colored.forEach((slice, index) => {
    const end = index === colored.length - 1 ? start + Math.PI * 2 : angle + slice.fraction * Math.PI * 2;
    const large = end - angle > Math.PI ? 1 : 0;
    const x1 = cx + radius * Math.cos(angle);
    const y1 = cy + radius * Math.sin(angle);
    const x2 = cx + radius * Math.cos(end);
    const y2 = cy + radius * Math.sin(end);
    slice.d = `M ${cx} ${cy} L ${x1.toFixed(3)} ${y1.toFixed(3)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(3)} ${y2.toFixed(3)} Z`;
    angle = end;
  });
  return colored;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** @param {number} ms */
function dayLabel(ms) {
  const date = new Date(ms);
  return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

/** @param {number} ms */
function durationLabel(ms) {
  const value = Math.max(0, ms);
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60 * 1000) return `${Math.round(value / 1000)}s`;
  if (value < 60 * 60 * 1000) {
    const minutes = value / (60 * 1000);
    return `${minutes < 10 ? minutes.toFixed(1) : Math.round(minutes)} min`;
  }
  if (value < 48 * 60 * 60 * 1000) {
    const hours = value / (60 * 60 * 1000);
    return `${hours < 10 ? hours.toFixed(1) : Math.round(hours)} h`;
  }
  const days = value / DAY_MS;
  return `${days < 10 ? days.toFixed(1) : Math.round(days)} d`;
}

/** @param {number} durationMs */
function bucketIndex(durationMs) {
  const elapsed = Math.max(0, durationMs);
  const index = DURATION_BUCKETS.findIndex((bucket) => elapsed < bucket.maxMs);
  return index < 0 ? DURATION_BUCKETS.length - 1 : index;
}

const Y_MIN_MS = 50;
const Y_MAX_MS = 24 * 60 * 60 * 1000;
const Y_MARKS = [
  { ms: 100, label: '100ms' },
  { ms: 250, label: '250ms' },
  { ms: 500, label: '500ms' },
  { ms: 1000, label: '1s' },
  { ms: 60 * 1000, label: '1m' },
  { ms: 5 * 60 * 1000, label: '5m' },
  { ms: 30 * 60 * 1000, label: '30m' },
  { ms: 2 * 60 * 60 * 1000, label: '2h' },
  { ms: Y_MAX_MS, label: '24h' }
];

/**
 * Scatter layout for documents finished in the last 30 days.
 * X is when processing finished, tightened to the dates that have dots.
 * Y is duration on a log scale from 50ms. Shorter times sit higher, so a
 * sub-second document is above the 1s line.
 * @param {{ at?: number, durationMs?: number }[]} points
 * @param {number} nowMs
 */
export function durationPlot(points, nowMs) {
  const width = 640;
  const height = 360;
  const left = 56;
  const right = 12;
  const top = 14;
  const bottom = 28;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const windowStart = now - 30 * DAY_MS;
  const round = (value) => Math.round(value * 10) / 10;
  const finite = (points || []).filter((point) => Number.isFinite(point?.at) && Number.isFinite(point?.durationMs));
  const earliest = finite.reduce((min, point) => Math.min(min, point.at), now);
  const start = Math.min(now, Math.max(windowStart, earliest));
  const span = Math.max(now - start, 60 * 60 * 1000);
  const xOf = (at) => round(left + Math.min(1, Math.max(0, (at - start) / span)) * plotWidth);
  const yOf = (durationMs) => {
    const value = Math.min(Y_MAX_MS, Math.max(Y_MIN_MS, durationMs));
    const t = (Math.log(value) - Math.log(Y_MIN_MS)) / (Math.log(Y_MAX_MS) - Math.log(Y_MIN_MS));
    return round(top + t * plotHeight);
  };
  const yTicks = Y_MARKS.map((mark) => ({ y: yOf(mark.ms), label: mark.label }));
  const dots = finite.map((point) => {
    const index = bucketIndex(point.durationMs);
    return {
      x: xOf(point.at),
      y: yOf(point.durationMs),
      bucketId: DURATION_BUCKETS[index].id,
      color: DURATION_BUCKETS[index].color,
      title: `${durationLabel(point.durationMs)} · ${dayLabel(point.at)}`
    };
  });
  const axisLabel = (ms) => (span >= 2 * DAY_MS ? dayLabel(ms) : `${dayLabel(ms)} ${hourLabel(ms)}`);
  const xTicks = [
    { x: left, at: start, anchor: 'start' },
    { x: round(left + plotWidth / 2), at: start + span / 2, anchor: 'middle' },
    { x: round(left + plotWidth), at: now, anchor: 'end' }
  ].map((tick) => ({ ...tick, label: axisLabel(tick.at) }));
  return { width, height, left, right, top, bottom, plotWidth, yTicks, xTicks, dots };
}

/** @param {number} ms */
function hourLabel(ms) {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
