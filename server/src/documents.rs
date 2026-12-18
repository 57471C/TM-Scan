//! Document index for the review lists. A write failure is logged and does not stop the scan.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use tokio_postgres::NoTls;

const DEFAULT_DATABASE_URL: &str = "postgresql://tm_scan@127.0.0.1:5434/tm_scan";

const SCHEMA: &str = "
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
";

static READY: AtomicBool = AtomicBool::new(false);
static WARNED: AtomicBool = AtomicBool::new(false);

struct IndexedDocument {
    folder: String,
    filename: String,
    template_id: String,
    status: String,
    part_code: String,
    job_number: String,
    staff_id: String,
    doc_id: String,
    swpd: String,
    processed_at: String,
    possibly_blank: bool,
    lookup_failed: bool,
    outbound: bool,
    filehold_error: String,
    filehold_sent: bool,
    filehold_attempts: i32,
    filehold_next_retry_at: String,
    filehold_failed: bool,
}

fn database_url() -> String {
    match std::env::var("TM_SCAN_DATABASE_URL") {
        Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => DEFAULT_DATABASE_URL.to_string(),
    }
}

/// Production writes the index. Tests do not, unless `TM_SCAN_DOCUMENTS=on`.
fn indexing_enabled() -> bool {
    match std::env::var("TM_SCAN_DOCUMENTS") {
        Ok(value) if value.eq_ignore_ascii_case("off") => false,
        Ok(value) if value.eq_ignore_ascii_case("on") => true,
        _ => !cfg!(test),
    }
}

fn clean_filename(name: &str) -> Option<&str> {
    let name = name.trim();
    if name.is_empty()
        || name.len() > 255
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
    {
        return None;
    }
    if name.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(name)
}

fn clean_folder(folder: &str) -> Option<&str> {
    match folder {
        "intake" | "review" | "exceptions" | "processed" | "archive" => Some(folder),
        _ => None,
    }
}

fn field_text(sidecar: &crate::template::ReviewSidecar, name: &str) -> String {
    sidecar
        .fields
        .get(name)
        .and_then(|field| field.value.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("")
        .to_string()
}

/// A page is possibly blank when its preview has fewer than 80 non-whitespace characters.
pub(crate) fn possibly_blank(status: &str, preview: &str) -> bool {
    if status == "no sidecar" || status == "invalid sidecar" || status == "unreadable sidecar" {
        return false;
    }
    preview
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .take(80)
        .count()
        < 80
}

/// Matched SWP or training-plan rows that still need a Vision lookup.
pub(crate) fn lookup_failed(sidecar: &crate::template::ReviewSidecar) -> bool {
    if sidecar.status != "matched" {
        return false;
    }
    let id = sidecar
        .template_id
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase();
    let staff = field_text(sidecar, "staff_id");
    let employee = field_text(sidecar, "EmployeeName");
    if id == "hr-trainingplan" {
        return !staff.is_empty() && employee.is_empty();
    }
    if id != "swp" {
        return false;
    }
    let doc_id = field_text(sidecar, "doc_id");
    let doc_name = field_text(sidecar, "DocName");
    (!doc_id.is_empty() && doc_name.is_empty()) || (!staff.is_empty() && employee.is_empty())
}

fn limited(value: &str, max: usize) -> String {
    value.trim().chars().take(max).collect()
}

fn iso_or_empty(value: &str) -> String {
    let text = value.trim();
    if crate::template::parse_iso8601_utc(text).is_some() {
        text.to_string()
    } else {
        String::new()
    }
}

fn from_sidecar(
    folder: &str,
    filename: &str,
    sidecar: &crate::template::ReviewSidecar,
    outbound: bool,
) -> IndexedDocument {
    IndexedDocument {
        folder: folder.to_string(),
        filename: filename.to_string(),
        template_id: sidecar.template_id.clone().unwrap_or_default(),
        status: sidecar.status.clone(),
        part_code: field_text(sidecar, "part_code"),
        job_number: field_text(sidecar, "job_number"),
        staff_id: field_text(sidecar, "staff_id"),
        doc_id: field_text(sidecar, "doc_id"),
        swpd: field_text(sidecar, "swpd"),
        processed_at: iso_or_empty(&sidecar.processed_at),
        possibly_blank: possibly_blank(&sidecar.status, &sidecar.ocr_preview),
        lookup_failed: lookup_failed(sidecar),
        outbound,
        filehold_error: limited(sidecar.filehold_error.as_deref().unwrap_or(""), 240),
        filehold_sent: sidecar.filehold_sent,
        filehold_attempts: i32::try_from(sidecar.filehold_attempts).unwrap_or(i32::MAX),
        filehold_next_retry_at: iso_or_empty(
            sidecar.filehold_next_retry_at.as_deref().unwrap_or(""),
        ),
        filehold_failed: sidecar.filehold_failed,
    }
}

fn public_db_error(err: &impl std::fmt::Display) -> String {
    let text = err.to_string();
    let mut out = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while !rest.is_empty() {
        let lower = rest.to_ascii_lowercase();
        let skip = if lower.starts_with("postgresql://") {
            "postgresql://".len()
        } else if lower.starts_with("postgres://") {
            "postgres://".len()
        } else {
            0
        };
        if skip == 0 {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
            continue;
        }
        out.push_str("database");
        rest = &rest[skip..];
        if let Some(end) = rest.find(char::is_whitespace) {
            rest = &rest[end..];
        } else {
            rest = "";
        }
    }
    out
}

fn warn_once(err: &impl std::fmt::Display) {
    if WARNED.swap(true, Ordering::SeqCst) {
        return;
    }
    tracing::warn!("Document index was not saved: {}", public_db_error(err));
}

async fn connect() -> Result<tokio_postgres::Client, tokio_postgres::Error> {
    let url = database_url();
    let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    if !READY.load(Ordering::SeqCst) {
        client.batch_execute(SCHEMA).await?;
        READY.store(true, Ordering::SeqCst);
    }
    Ok(client)
}

fn stage_column(folder: &str) -> Option<&'static str> {
    match folder {
        "intake" => Some("intake_time"),
        "review" => Some("review_time"),
        "processed" | "archive" => Some("processed_time"),
        "exceptions" => Some("exception_time"),
        _ => None,
    }
}

async fn write_moved(
    from_folder: &str,
    from_name: &str,
    row: &IndexedDocument,
) -> Result<(), tokio_postgres::Error> {
    let mut client = connect().await?;
    let transaction = client.transaction().await?;
    let previous = transaction
        .query_opt(
            "SELECT intake_time, review_time, processed_time, exception_time
             FROM documents WHERE folder = $1 AND filename = $2",
            &[&from_folder, &from_name],
        )
        .await?;
    if from_folder != row.folder || from_name != row.filename {
        transaction
            .execute(
                "DELETE FROM documents WHERE folder = $1 AND filename = $2",
                &[&from_folder, &from_name],
            )
            .await?;
    }
    let now = crate::template::system_time_to_iso8601(SystemTime::now());
    let mut intake = String::new();
    let mut review = String::new();
    let mut processed = String::new();
    let mut exception = String::new();
    if let Some(times) = previous {
        if let Some(value) = times.get::<_, Option<SystemTime>>(0) {
            intake = crate::template::system_time_to_iso8601(value);
        }
        if let Some(value) = times.get::<_, Option<SystemTime>>(1) {
            review = crate::template::system_time_to_iso8601(value);
        }
        if let Some(value) = times.get::<_, Option<SystemTime>>(2) {
            processed = crate::template::system_time_to_iso8601(value);
        }
        if let Some(value) = times.get::<_, Option<SystemTime>>(3) {
            exception = crate::template::system_time_to_iso8601(value);
        }
    }
    if row.folder != "archive" {
        match stage_column(&row.folder) {
            Some("intake_time") => intake = now,
            Some("review_time") => review = now,
            Some("processed_time") => processed = now,
            Some("exception_time") => exception = now,
            _ => {}
        }
    } else if processed.is_empty() {
        processed = row.processed_at.clone();
    }
    transaction
        .execute(
            "INSERT INTO documents (
               folder, filename, template_id, status, part_code, job_number, staff_id, doc_id, swpd,
               processed_at, intake_time, review_time, processed_time, exception_time, updated_at,
               possibly_blank, lookup_failed, outbound, outbound_ids,
               filehold_error, filehold_sent, filehold_attempts, filehold_next_retry_at, filehold_failed
             ) VALUES (
               $1, $2, NULLIF($3, ''), $4, NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''), NULLIF($9, ''),
               NULLIF($10, '')::timestamptz, NULLIF($11, '')::timestamptz, NULLIF($12, '')::timestamptz,
               NULLIF($13, '')::timestamptz, NULLIF($14, '')::timestamptz, now(),
               $15, $16, $17, '{}',
               NULLIF($18, ''), $19, $20, NULLIF($21, '')::timestamptz, $22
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
               filehold_error = EXCLUDED.filehold_error,
               filehold_sent = EXCLUDED.filehold_sent,
               filehold_attempts = EXCLUDED.filehold_attempts,
               filehold_next_retry_at = EXCLUDED.filehold_next_retry_at,
               filehold_failed = EXCLUDED.filehold_failed",
            &[
                &row.folder,
                &row.filename,
                &row.template_id,
                &row.status,
                &row.part_code,
                &row.job_number,
                &row.staff_id,
                &row.doc_id,
                &row.swpd,
                &row.processed_at,
                &intake,
                &review,
                &processed,
                &exception,
                &row.possibly_blank,
                &row.lookup_failed,
                &row.outbound,
                &row.filehold_error,
                &row.filehold_sent,
                &row.filehold_attempts,
                &row.filehold_next_retry_at,
                &row.filehold_failed,
            ],
        )
        .await?;
    transaction.commit().await?;
    Ok(())
}

async fn guarded(write: impl std::future::Future<Output = Result<(), tokio_postgres::Error>>) {
    match tokio::time::timeout(Duration::from_secs(3), write).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            READY.store(false, Ordering::SeqCst);
            warn_once(&err);
        }
        Err(err) => warn_once(&err),
    }
}

/// Remember a PDF that is still waiting in intake. An existing row is left as it is.
pub(crate) async fn ensure_intake(filename: &str) {
    if !indexing_enabled() {
        return;
    }
    let Some(name) = clean_filename(filename) else {
        return;
    };
    let name = name.to_string();
    guarded(async move {
        let client = connect().await?;
        client
            .execute(
                "INSERT INTO documents (folder, filename, status, intake_time, updated_at)
                 VALUES ('intake', $1, 'intake', now(), now())
                 ON CONFLICT (folder, filename) DO NOTHING",
                &[&name],
            )
            .await?;
        Ok(())
    })
    .await;
}

/// Move or refresh one indexed document from its sidecar. The file move has already succeeded.
pub(crate) async fn note_moved(
    from_folder: &str,
    from_name: &str,
    folder: &str,
    to_name: &str,
    sidecar: &crate::template::ReviewSidecar,
    outbound: bool,
) {
    if !indexing_enabled() {
        return;
    }
    let (Some(from_folder), Some(from_name), Some(folder), Some(to_name)) = (
        clean_folder(from_folder),
        clean_filename(from_name),
        clean_folder(folder),
        clean_filename(to_name),
    ) else {
        return;
    };
    let row = from_sidecar(folder, to_name, sidecar, outbound);
    let from_folder = from_folder.to_string();
    let from_name = from_name.to_string();
    guarded(write_moved(&from_folder, &from_name, &row)).await;
}

/// Index a PDF that moved without a usable sidecar.
pub(crate) async fn note_bare(
    from_folder: &str,
    from_name: &str,
    folder: &str,
    to_name: &str,
    status: &str,
) {
    if !indexing_enabled() {
        return;
    }
    let (Some(from_folder), Some(from_name), Some(folder), Some(to_name)) = (
        clean_folder(from_folder),
        clean_filename(from_name),
        clean_folder(folder),
        clean_filename(to_name),
    ) else {
        return;
    };
    let status = status.trim();
    if status.is_empty() || status.chars().any(|ch| ch.is_control()) {
        return;
    }
    let row = IndexedDocument {
        folder: folder.to_string(),
        filename: to_name.to_string(),
        template_id: String::new(),
        status: status.chars().take(64).collect(),
        part_code: String::new(),
        job_number: String::new(),
        staff_id: String::new(),
        doc_id: String::new(),
        swpd: String::new(),
        processed_at: String::new(),
        possibly_blank: false,
        lookup_failed: false,
        outbound: false,
        filehold_error: String::new(),
        filehold_sent: false,
        filehold_attempts: 0,
        filehold_next_retry_at: String::new(),
        filehold_failed: false,
    };
    let from_folder = from_folder.to_string();
    let from_name = from_name.to_string();
    guarded(write_moved(&from_folder, &from_name, &row)).await;
}

/// Drop a row when the PDF was deleted or split away.
pub(crate) async fn forget(folder: &str, filename: &str) {
    if !indexing_enabled() {
        return;
    }
    let (Some(folder), Some(name)) = (clean_folder(folder), clean_filename(filename)) else {
        return;
    };
    let folder = folder.to_string();
    let name = name.to_string();
    guarded(async move {
        let client = connect().await?;
        client
            .execute(
                "DELETE FROM documents WHERE folder = $1 AND filename = $2",
                &[&folder, &name],
            )
            .await?;
        Ok(())
    })
    .await;
}

#[cfg(test)]
mod tests {
    use super::{lookup_failed, possibly_blank, public_db_error};
    use crate::template::{ExtractedField, ReviewSidecar};
    use std::collections::BTreeMap;

    fn sidecar(status: &str, template: Option<&str>, fields: &[(&str, &str)]) -> ReviewSidecar {
        let mut map = BTreeMap::new();
        for (name, value) in fields {
            map.insert(
                (*name).to_string(),
                ExtractedField {
                    value: Some((*value).to_string()),
                    confidence: 1.0,
                },
            );
        }
        ReviewSidecar {
            template_id: template.map(str::to_string),
            status: status.to_string(),
            ocr_preview: String::new(),
            fields: map,
            overall_confidence: 1.0,
            source_file: "a.pdf".to_string(),
            processed_at: String::new(),
            extraction_method: String::new(),
            ocr_boxes: Vec::new(),
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        }
    }

    #[test]
    fn blank_preview_needs_eighty_characters() {
        assert!(possibly_blank("matched", "short"));
        assert!(!possibly_blank("matched", &"a".repeat(80)));
        assert!(!possibly_blank("no sidecar", ""));
    }

    #[test]
    fn lookup_waits_for_the_vision_name() {
        let waiting = sidecar(
            "matched",
            Some("swp"),
            &[("doc_id", "32"), ("staff_id", "1426")],
        );
        assert!(lookup_failed(&waiting));
        let ready = sidecar(
            "matched",
            Some("swp"),
            &[
                ("doc_id", "32"),
                ("DocName", "Procedure"),
                ("staff_id", "1426"),
                ("EmployeeName", "Ada"),
            ],
        );
        assert!(!lookup_failed(&ready));
        let training = sidecar("matched", Some("hr-trainingplan"), &[("staff_id", "1426")]);
        assert!(lookup_failed(&training));
    }

    #[test]
    fn database_errors_do_not_keep_the_url() {
        let text = public_db_error(&"failed postgresql://tm_scan:secret@127.0.0.1/tm_scan now");
        assert!(!text.contains("postgresql://"));
        assert!(!text.contains("secret"));
        assert!(text.contains("database"));
        assert!(text.contains("now"));
    }
}
