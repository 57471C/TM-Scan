import pg from 'pg';
import {
  documentQueryFilter,
  documentsEnabled,
  documentFilename,
  documentFolder,
  stageTimes,
  timeStamp
} from '../documents.js';
import { databaseUrl, metricsLogText } from '../metrics.js';

const { Pool } = pg;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  folder TEXT NOT NULL,
  filename TEXT NOT NULL,
  template_id TEXT,
  status TEXT NOT NULL,
  part_code TEXT,
  job_number TEXT,
  staff_id TEXT,
  doc_id TEXT,
  swpd TEXT,
  processed_at TIMESTAMPTZ,
  intake_time TIMESTAMPTZ,
  review_time TIMESTAMPTZ,
  processed_time TIMESTAMPTZ,
  exception_time TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  possibly_blank BOOLEAN NOT NULL DEFAULT false,
  lookup_failed BOOLEAN NOT NULL DEFAULT false,
  outbound BOOLEAN NOT NULL DEFAULT false,
  outbound_ids TEXT[] NOT NULL DEFAULT '{}',
  filehold_error TEXT,
  filehold_sent BOOLEAN NOT NULL DEFAULT false,
  filehold_attempts INTEGER NOT NULL DEFAULT 0,
  filehold_next_retry_at TIMESTAMPTZ,
  filehold_failed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (folder, filename)
);
CREATE INDEX IF NOT EXISTS documents_folder ON documents (folder);
CREATE INDEX IF NOT EXISTS documents_template ON documents (template_id);
CREATE TABLE IF NOT EXISTS documents_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** @type {Pool | null} */
let pool = null;
/** @type {string} */
let poolUrl = '';
/** @type {Promise<void> | null} */
let schemaPromise = null;

function getPool() {
  const url = databaseUrl(process.env);
  if (!pool || poolUrl !== url) {
    if (pool) pool.end().catch(() => {});
    poolUrl = url;
    pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 3000,
      max: 4
    });
    pool.on('error', (error) => {
      console.error('documents', metricsLogText(error));
    });
  }
  return pool;
}

function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = getPool()
      .query(SCHEMA)
      .then(() => {})
      .catch((error) => {
        schemaPromise = null;
        throw error;
      });
  }
  return schemaPromise;
}

/** @param {unknown} value */
function isoOrNull(value) {
  if (value == null || value === '') return null;
  return timeStamp(value);
}

/**
 * @param {import('pg').PoolClient} client
 * @param {any} row
 * @param {{ intake_time: string | null, review_time: string | null, processed_time: string | null, exception_time: string | null }} times
 */
async function upsertRow(client, row, times) {
  await client.query(
    `INSERT INTO documents (
       folder, filename, template_id, status, part_code, job_number, staff_id, doc_id, swpd,
       processed_at, intake_time, review_time, processed_time, exception_time, updated_at,
       possibly_blank, lookup_failed, outbound, outbound_ids,
       filehold_error, filehold_sent, filehold_attempts, filehold_next_retry_at, filehold_failed
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9,
       $10::timestamptz, $11::timestamptz, $12::timestamptz, $13::timestamptz, $14::timestamptz, now(),
       $15, $16, $17, $18::text[],
       $19, $20, $21, $22::timestamptz, $23
     )
     ON CONFLICT (folder, filename) DO UPDATE SET
       template_id = EXCLUDED.template_id,
       status = EXCLUDED.status,
       part_code = EXCLUDED.part_code,
       job_number = EXCLUDED.job_number,
       staff_id = EXCLUDED.staff_id,
       doc_id = EXCLUDED.doc_id,
       swpd = EXCLUDED.swpd,
       processed_at = COALESCE(EXCLUDED.processed_at, documents.processed_at),
       intake_time = COALESCE(EXCLUDED.intake_time, documents.intake_time),
       review_time = COALESCE(EXCLUDED.review_time, documents.review_time),
       processed_time = COALESCE(EXCLUDED.processed_time, documents.processed_time),
       exception_time = COALESCE(EXCLUDED.exception_time, documents.exception_time),
       updated_at = now(),
       possibly_blank = EXCLUDED.possibly_blank,
       lookup_failed = EXCLUDED.lookup_failed,
       outbound = documents.outbound OR EXCLUDED.outbound,
       outbound_ids = CASE
         WHEN cardinality(EXCLUDED.outbound_ids) > 0 THEN EXCLUDED.outbound_ids
         ELSE documents.outbound_ids
       END,
       filehold_error = EXCLUDED.filehold_error,
       filehold_sent = EXCLUDED.filehold_sent,
       filehold_attempts = EXCLUDED.filehold_attempts,
       filehold_next_retry_at = EXCLUDED.filehold_next_retry_at,
       filehold_failed = EXCLUDED.filehold_failed`,
    [
      row.folder,
      row.filename,
      row.templateId,
      row.status,
      row.partCode,
      row.jobNumber,
      row.staffId,
      row.docId,
      row.swpd,
      row.processedAt,
      times.intake_time,
      times.review_time,
      times.processed_time,
      times.exception_time,
      row.possiblyBlank,
      row.lookupFailed,
      row.outbound,
      row.outboundIds,
      row.fileholdError,
      row.fileholdSent,
      row.fileholdAttempts,
      row.fileholdNextRetryAt,
      row.fileholdFailed
    ]
  );
}

/**
 * Keep clocks from the row being left behind when a move changes folder or name.
 * @param {any} row
 * @param {any} previous
 * @param {unknown} at
 */
function mergedTimes(row, previous, at) {
  const stage = stageTimes(row.folder, at);
  const prev = previous || {};
  return {
    intake_time: stage.intake_time || isoOrNull(prev.intake_time) || row.intake_time || null,
    review_time: stage.review_time || isoOrNull(prev.review_time) || row.review_time || null,
    processed_time:
      (row.folder === 'processed' ? stage.processed_time : null) ||
      isoOrNull(prev.processed_time) ||
      row.processed_time ||
      null,
    exception_time: stage.exception_time || isoOrNull(prev.exception_time) || row.exception_time || null
  };
}

/**
 * Update the index after a file move has already succeeded.
 * A database failure is logged and does not throw.
 * @param {any} input
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 */
export async function recordDocument(input, options = {}) {
  try {
    const env = options.env || process.env;
    if (!documentsEnabled(env)) return;
    const folder = documentFolder(input?.folder);
    const filename = documentFilename(input?.filename);
    const fromFolder = documentFolder(input?.fromFolder) || folder;
    const fromFilename = documentFilename(input?.fromFilename) || filename;
    if (!folder || !filename || !input?.status) return;
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query(
        `SELECT intake_time, review_time, processed_time, exception_time
         FROM documents WHERE folder = $1 AND filename = $2`,
        [fromFolder, fromFilename]
      );
      if (fromFolder !== folder || fromFilename !== filename) {
        await client.query('DELETE FROM documents WHERE folder = $1 AND filename = $2', [fromFolder, fromFilename]);
      }
      await upsertRow(client, input, mergedTimes(input, existing.rows[0], input.at || new Date()));
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* the failed statement already aborted the transaction */
      }
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error('documents', metricsLogText(error));
  }
}

/**
 * Remove one indexed document after the PDF has been deleted.
 * @param {unknown} folder
 * @param {unknown} filename
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 */
export async function forgetDocument(folder, filename, options = {}) {
  try {
    const env = options.env || process.env;
    if (!documentsEnabled(env)) return;
    const cleanFolder = documentFolder(folder);
    const cleanName = documentFilename(filename);
    if (!cleanFolder || !cleanName) return;
    await ensureSchema();
    await getPool().query('DELETE FROM documents WHERE folder = $1 AND filename = $2', [cleanFolder, cleanName]);
  } catch (error) {
    console.error('documents', metricsLogText(error));
  }
}

/** @param {any} row */
function mapRow(row) {
  return {
    folder: row.folder,
    filename: row.filename,
    template_id: row.template_id,
    status: row.status,
    part_code: row.part_code,
    job_number: row.job_number,
    staff_id: row.staff_id,
    doc_id: row.doc_id,
    swpd: row.swpd,
    processed_at: isoOrNull(row.processed_at),
    intake_time: isoOrNull(row.intake_time),
    review_time: isoOrNull(row.review_time),
    processed_time: isoOrNull(row.processed_time),
    exception_time: isoOrNull(row.exception_time),
    possibly_blank: row.possibly_blank === true,
    lookup_failed: row.lookup_failed === true,
    outbound: row.outbound === true,
    outbound_ids: Array.isArray(row.outbound_ids) ? row.outbound_ids : [],
    filehold_error: row.filehold_error,
    filehold_sent: row.filehold_sent === true,
    filehold_attempts: Number(row.filehold_attempts) || 0,
    filehold_next_retry_at: isoOrNull(row.filehold_next_retry_at),
    filehold_failed: row.filehold_failed === true
  };
}

/**
 * Indexed documents visible to this user. Admin reads every row. Other users are
 * limited to their granted templates. Omit `user` to read the whole table.
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined>, user?: { templates?: string[], is_admin?: boolean } | null, templates?: Map<string, { id?: string, sourceId?: string }> }} [options]
 */
export async function loadDocumentRows(options = {}) {
  const env = options.env || process.env;
  if (!documentsEnabled(env)) return [];
  await ensureSchema();
  const filter = documentQueryFilter(options.user, options.templates);
  const result = await getPool().query(
    `SELECT folder, filename, template_id, status, part_code, job_number, staff_id, doc_id, swpd,
            processed_at, intake_time, review_time, processed_time, exception_time,
            possibly_blank, lookup_failed, outbound, outbound_ids,
            filehold_error, filehold_sent, filehold_attempts, filehold_next_retry_at, filehold_failed
     FROM documents
     ${filter.where}
     ORDER BY folder, filename`,
    filter.params
  );
  return result.rows.map(mapRow);
}

/**
 * Walk the share once. `loadRows` reads sidecars. The flag is set only after that finishes.
 * @param {() => Promise<any[]>} loadRows
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined>, key?: string }} [options]
 */
export async function seedDocumentsOnce(loadRows, options = {}) {
  const env = options.env || process.env;
  if (!documentsEnabled(env)) return false;
  const key = typeof options.key === 'string' && options.key.trim() ? options.key.trim() : 'seed';
  await ensureSchema();
  const existing = await getPool().query('SELECT 1 FROM documents_meta WHERE key = $1', [key]);
  if (existing.rowCount > 0) return false;
  const rows = await loadRows();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const row of rows || []) {
      if (!documentFolder(row?.folder) || !documentFilename(row?.filename) || !row?.status) continue;
      await upsertRow(client, row, {
        intake_time: row.intake_time || null,
        review_time: row.review_time || null,
        processed_time: row.processed_time || null,
        exception_time: row.exception_time || null
      });
    }
    await client.query(
      `INSERT INTO documents_meta (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
      [key, new Date().toISOString()]
    );
    await client.query('COMMIT');
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* already aborted */
    }
    throw error;
  } finally {
    client.release();
  }
  return true;
}

/**
 * Remove test rows and a test seed flag. Production seed uses the key `seed`.
 * @param {string[]} filenames
 * @param {string} [metaKey]
 * @param {{ env?: NodeJS.ProcessEnv | Record<string, string | undefined> }} [options]
 */
export async function deleteDocumentFixtures(filenames, metaKey, options = {}) {
  const env = options.env || process.env;
  if (!documentsEnabled(env)) return;
  await ensureSchema();
  const names = (filenames || []).map((name) => documentFilename(name)).filter(Boolean);
  if (names.length > 0) {
    await getPool().query('DELETE FROM documents WHERE filename = ANY($1::text[])', [names]);
  }
  if (typeof metaKey === 'string' && metaKey.trim() && metaKey !== 'seed') {
    await getPool().query('DELETE FROM documents_meta WHERE key = $1', [metaKey.trim()]);
  }
}
