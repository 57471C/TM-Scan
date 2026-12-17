import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { sidecarPath } from '../paths.js';
import {
  METRIC_STATUSES,
  databaseUrl,
  metricFilename,
  metricTemplateId,
  metricsLogText,
  snapshotRow,
  stageTimes
} from '../metrics.js';

const { Pool } = pg;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS processing_metrics (
  filename TEXT PRIMARY KEY,
  template_id TEXT,
  status TEXT NOT NULL,
  intake_time TIMESTAMPTZ,
  review_time TIMESTAMPTZ,
  processed_time TIMESTAMPTZ,
  exception_time TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS processing_metrics_processed_time ON processing_metrics (processed_time);
CREATE INDEX IF NOT EXISTS processing_metrics_template ON processing_metrics (template_id);
CREATE INDEX IF NOT EXISTS processing_metrics_status ON processing_metrics (status);
CREATE TABLE IF NOT EXISTS metrics_meta (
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
/** @type {string} */
let schemaUrl = '';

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
      console.error('metrics', metricsLogText(error));
    });
  }
  return pool;
}

async function runSchema() {
  const client = await getPool().connect();
  try {
    await client.query(SCHEMA);
  } finally {
    client.release();
  }
}

/** Create the metrics tables. A failed attempt is retried on the next call. */
export function ensureSchema() {
  const url = databaseUrl(process.env);
  if (!schemaPromise || schemaUrl !== url) {
    schemaUrl = url;
    schemaPromise = runSchema().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

/**
 * @param {import('pg').PoolClient} client
 * @param {{ filename: string, templateId: string | null, status: string, intake_time: string | null, review_time: string | null, processed_time: string | null, exception_time: string | null }} row
 * @param {'coalesce' | 'overwrite'} mode
 */
async function upsertRow(client, row, mode) {
  if (mode === 'overwrite') {
    await client.query(
      `INSERT INTO processing_metrics
         (filename, template_id, status, intake_time, review_time, processed_time, exception_time)
       VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::timestamptz)
       ON CONFLICT (filename) DO UPDATE SET
         template_id = EXCLUDED.template_id,
         status = EXCLUDED.status,
         intake_time = EXCLUDED.intake_time,
         review_time = EXCLUDED.review_time,
         processed_time = EXCLUDED.processed_time,
         exception_time = EXCLUDED.exception_time`,
      [
        row.filename,
        row.templateId,
        row.status,
        row.intake_time,
        row.review_time,
        row.processed_time,
        row.exception_time
      ]
    );
    return;
  }
  await client.query(
    `INSERT INTO processing_metrics
       (filename, template_id, status, intake_time, review_time, processed_time, exception_time)
     VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::timestamptz)
     ON CONFLICT (filename) DO UPDATE SET
       template_id = COALESCE(EXCLUDED.template_id, processing_metrics.template_id),
       status = EXCLUDED.status,
       intake_time = COALESCE(EXCLUDED.intake_time, processing_metrics.intake_time),
       review_time = COALESCE(EXCLUDED.review_time, processing_metrics.review_time),
       processed_time = COALESCE(EXCLUDED.processed_time, processing_metrics.processed_time),
       exception_time = COALESCE(EXCLUDED.exception_time, processing_metrics.exception_time)`,
    [
      row.filename,
      row.templateId,
      row.status,
      row.intake_time,
      row.review_time,
      row.processed_time,
      row.exception_time
    ]
  );
}

/**
 * Update one document after a file move has already succeeded.
 * A database failure is logged and does not throw.
 * @param {{ fromFilename?: unknown, filename?: unknown, templateId?: unknown, status?: unknown, at?: Date | string }} input
 */
export async function recordStage(input) {
  try {
    if (process.env.TM_SCAN_METRICS === 'off') return;
    const filename = metricFilename(input?.filename);
    const fromName = metricFilename(input?.fromFilename || input?.filename);
    const status = typeof input?.status === 'string' && METRIC_STATUSES.includes(input.status) ? input.status : '';
    const times = status ? stageTimes(status, input?.at || new Date()) : null;
    if (!filename || !fromName || !times) {
      console.error('metrics', 'rejected metric update');
      return;
    }
    const templateId = metricTemplateId(input?.templateId);
    if (templateId === undefined) {
      console.error('metrics', 'rejected metric update');
      return;
    }
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      if (fromName !== filename) {
        await client.query('DELETE FROM processing_metrics WHERE filename = $1', [filename]);
      }
      const updated = await client.query(
        `UPDATE processing_metrics
         SET filename = $1,
             template_id = COALESCE($2, template_id),
             status = $3,
             intake_time = COALESCE($4::timestamptz, intake_time),
             review_time = COALESCE($5::timestamptz, review_time),
             processed_time = COALESCE($6::timestamptz, processed_time),
             exception_time = COALESCE($7::timestamptz, exception_time)
         WHERE filename = $8`,
        [
          filename,
          templateId,
          status,
          times.intake_time,
          times.review_time,
          times.processed_time,
          times.exception_time,
          fromName
        ]
      );
      if (updated.rowCount === 0) {
        await upsertRow(
          client,
          {
            filename,
            templateId,
            status,
            intake_time: times.intake_time,
            review_time: times.review_time,
            processed_time: times.processed_time,
            exception_time: times.exception_time
          },
          'coalesce'
        );
      }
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
    console.error('metrics', metricsLogText(error));
  }
}

/**
 * Remove a row after the PDF itself has been deleted. A database failure is logged.
 * @param {unknown} filename
 */
export async function forgetStage(filename) {
  try {
    if (process.env.TM_SCAN_METRICS === 'off') return;
    const name = metricFilename(filename);
    if (!name) return;
    await ensureSchema();
    await getPool().query('DELETE FROM processing_metrics WHERE filename = $1', [name]);
  } catch (error) {
    console.error('metrics', metricsLogText(error));
  }
}

/**
 * Replace rows from a one-time folder walk. Does not keep older timestamps.
 * @param {{ filename: string, templateId: string | null, status: string, intake_time: string | null, review_time: string | null, processed_time: string | null, exception_time: string | null }[]} rows
 */
export async function writeSnapshots(rows) {
  await ensureSchema();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const row of rows) {
      if (!metricFilename(row.filename) || !METRIC_STATUSES.includes(row.status)) continue;
      await upsertRow(client, row, 'overwrite');
    }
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
}

/**
 * Walk the share once, the first time Stats is opened.
 * The flag is set only after the walk finishes. A permission error leaves it unset.
 * @param {() => Promise<{ filename: string, templateId: string | null, status: string, intake_time: string | null, review_time: string | null, processed_time: string | null, exception_time: string | null }[]>} loadSnapshots
 */
export async function backfillOnce(loadSnapshots) {
  await ensureSchema();
  const existing = await getPool().query(`SELECT 1 FROM metrics_meta WHERE key = 'backfill'`);
  if (existing.rowCount > 0) return;
  const snapshots = await loadSnapshots();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    for (const row of snapshots) {
      if (!metricFilename(row.filename) || !METRIC_STATUSES.includes(row.status)) continue;
      await upsertRow(client, row, 'overwrite');
    }
    await client.query(
      `INSERT INTO metrics_meta (key, value) VALUES ('backfill', $1) ON CONFLICT (key) DO NOTHING`,
      [new Date().toISOString()]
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
}

/**
 * Read one level of each folder. Missing folders are skipped. Permission errors propagate.
 * Intake children such as Review are not walked.
 * @param {{ dir: string, status: string }[]} folders
 */
export async function readFolderSnapshots(folders) {
  /** @type {NonNullable<ReturnType<typeof snapshotRow>>[]} */
  const rows = [];
  for (const folder of folders || []) {
    if (!folder?.dir || !METRIC_STATUSES.includes(folder.status)) continue;
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await readdir(folder.dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.pdf')) continue;
      const filename = metricFilename(entry.name);
      if (!filename || filename !== entry.name) continue;
      const pdfPath = path.join(folder.dir, entry.name);
      let fileStat;
      try {
        fileStat = await stat(pdfPath);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      let sidecar = null;
      try {
        sidecar = JSON.parse(await readFile(sidecarPath(pdfPath), 'utf8'));
      } catch {
        sidecar = null;
      }
      const row = snapshotRow({ filename, status: folder.status, sidecar, mtime: fileStat.mtime });
      if (row) rows.push(row);
    }
  }
  return rows;
}

/**
 * @param {string[] | null | undefined} templateIds Null returns every row.
 */
export async function loadRows(templateIds) {
  await ensureSchema();
  const sql = `SELECT filename, template_id, status, intake_time, review_time, processed_time, exception_time
               FROM processing_metrics`;
  const result = Array.isArray(templateIds)
    ? await getPool().query(`${sql} WHERE template_id = ANY($1::text[])`, [templateIds])
    : await getPool().query(sql);
  return result.rows;
}

/**
 * Remove fixture rows. Used by tests; a failure throws so cleanup is visible.
 * @param {string[]} filenames
 */
export async function deleteMetricRows(filenames) {
  const names = (filenames || []).map((name) => metricFilename(name)).filter(Boolean);
  if (names.length === 0) return;
  await ensureSchema();
  await getPool().query('DELETE FROM processing_metrics WHERE filename = ANY($1::text[])', [names]);
}
