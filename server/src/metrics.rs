//! Processing metrics for the Stats page. A write failure is logged and does not stop the scan.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use tokio_postgres::NoTls;

const DEFAULT_DATABASE_URL: &str = "postgresql://tm_scan@127.0.0.1:5434/tm_scan";

const SCHEMA: &str = "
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
";

static READY: AtomicBool = AtomicBool::new(false);
static WARNED: AtomicBool = AtomicBool::new(false);

/// Which of intake, review, processed, and exception time a status writes.
/// Archived writes none, so the processed time already stored is kept.
pub(crate) fn columns_for_status(status: &str) -> Option<[bool; 4]> {
    match status {
        "intake" => Some([true, false, false, false]),
        "review" => Some([false, true, false, false]),
        "processed" => Some([false, false, true, false]),
        "exceptions" => Some([false, false, false, true]),
        "archived" => Some([false, false, false, false]),
        _ => None,
    }
}

fn database_url() -> String {
    match std::env::var("TM_SCAN_DATABASE_URL") {
        Ok(value) if !value.trim().is_empty() => value.trim().to_string(),
        _ => DEFAULT_DATABASE_URL.to_string(),
    }
}

/// Production writes metrics. Tests do not, unless `TM_SCAN_METRICS=on`.
fn metrics_enabled() -> bool {
    match std::env::var("TM_SCAN_METRICS") {
        Ok(value) if value.eq_ignore_ascii_case("off") => false,
        Ok(value) if value.eq_ignore_ascii_case("on") => true,
        _ => !cfg!(test),
    }
}

fn metric_filename(name: &str) -> Option<&str> {
    let name = name.trim();
    if name.is_empty() || name.len() > 255 {
        return None;
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return None;
    }
    if name.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(name)
}

/// Empty means SQL NULL. `Err` means the id is illegal and the write is skipped.
fn metric_template_id(id: &str) -> Result<&str, ()> {
    let id = id.trim();
    if id.is_empty() {
        return Ok("");
    }
    if id.len() > 128 || id.contains('/') || id.contains('\\') || id.contains("..") {
        return Err(());
    }
    if id.chars().any(|ch| ch.is_control()) {
        return Err(());
    }
    Ok(id)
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
    tracing::warn!(
        "Processing metrics were not saved: {}",
        public_db_error(err)
    );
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

async fn apply_stage(
    from_name: &str,
    to_name: &str,
    template: &str,
    status: &str,
    intake: &str,
    review: &str,
    processed: &str,
    exception: &str,
) -> Result<(), tokio_postgres::Error> {
    let mut client = connect().await?;
    let transaction = client.transaction().await?;
    if from_name != to_name {
        transaction
            .execute(
                "DELETE FROM processing_metrics WHERE filename = $1",
                &[&to_name],
            )
            .await?;
    }
    let updated = transaction
        .execute(
            "UPDATE processing_metrics
             SET filename = $1,
                 template_id = COALESCE(NULLIF($2, ''), template_id),
                 status = $3,
                 intake_time = COALESCE(NULLIF($4, '')::timestamptz, intake_time),
                 review_time = COALESCE(NULLIF($5, '')::timestamptz, review_time),
                 processed_time = COALESCE(NULLIF($6, '')::timestamptz, processed_time),
                 exception_time = COALESCE(NULLIF($7, '')::timestamptz, exception_time)
             WHERE filename = $8",
            &[
                &to_name, &template, &status, &intake, &review, &processed, &exception, &from_name,
            ],
        )
        .await?;
    if updated == 0 {
        transaction
            .execute(
                "INSERT INTO processing_metrics
                   (filename, template_id, status, intake_time, review_time, processed_time, exception_time)
                 VALUES ($1, NULLIF($2, ''), $3, NULLIF($4, '')::timestamptz, NULLIF($5, '')::timestamptz, NULLIF($6, '')::timestamptz, NULLIF($7, '')::timestamptz)
                 ON CONFLICT (filename) DO UPDATE SET
                   template_id = COALESCE(EXCLUDED.template_id, processing_metrics.template_id),
                   status = EXCLUDED.status,
                   intake_time = COALESCE(EXCLUDED.intake_time, processing_metrics.intake_time),
                   review_time = COALESCE(EXCLUDED.review_time, processing_metrics.review_time),
                   processed_time = COALESCE(EXCLUDED.processed_time, processing_metrics.processed_time),
                   exception_time = COALESCE(EXCLUDED.exception_time, processing_metrics.exception_time)",
                &[&to_name, &template, &status, &intake, &review, &processed, &exception],
            )
            .await?;
    }
    transaction.commit().await?;
    Ok(())
}

/// Insert or update one document. `from` is the previous filename when a move renamed it.
pub(crate) async fn record(from: &str, to: &str, template_id: Option<&str>, status: &str) {
    if !metrics_enabled() {
        return;
    }
    let Some(to_name) = metric_filename(to) else {
        tracing::warn!("Processing metrics skipped a row: rejected filename");
        return;
    };
    let from_name = metric_filename(from).unwrap_or(to_name);
    let Some(flags) = columns_for_status(status) else {
        tracing::warn!("Processing metrics skipped a row: rejected status");
        return;
    };
    let template = match template_id {
        Some(id) => match metric_template_id(id) {
            Ok(id) => id,
            Err(()) => {
                tracing::warn!("Processing metrics skipped a row: rejected template");
                return;
            }
        },
        None => "",
    };
    let at = crate::template::system_time_to_iso8601(SystemTime::now());
    let mut stamps = [String::new(), String::new(), String::new(), String::new()];
    for (index, set) in flags.iter().enumerate() {
        if *set {
            stamps[index] = at.clone();
        }
    }
    let write = apply_stage(
        from_name, to_name, template, status, &stamps[0], &stamps[1], &stamps[2], &stamps[3],
    );
    match tokio::time::timeout(Duration::from_secs(3), write).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            READY.store(false, Ordering::SeqCst);
            warn_once(&err);
        }
        Err(err) => warn_once(&err),
    }
}

/// Drop a row when the original PDF was split away or deleted.
pub(crate) async fn forget(filename: &str) {
    if !metrics_enabled() {
        return;
    }
    let Some(name) = metric_filename(filename) else {
        return;
    };
    let write = async {
        let client = connect().await?;
        client
            .execute(
                "DELETE FROM processing_metrics WHERE filename = $1",
                &[&name],
            )
            .await?;
        Ok::<(), tokio_postgres::Error>(())
    };
    match tokio::time::timeout(Duration::from_secs(3), write).await {
        Ok(Ok(())) => {}
        Ok(Err(err)) => {
            READY.store(false, Ordering::SeqCst);
            warn_once(&err);
        }
        Err(err) => warn_once(&err),
    }
}

#[cfg(test)]
mod tests {
    use super::{columns_for_status, public_db_error};

    #[test]
    fn status_sets_one_timestamp_column() {
        assert_eq!(
            columns_for_status("intake"),
            Some([true, false, false, false])
        );
        assert_eq!(
            columns_for_status("review"),
            Some([false, true, false, false])
        );
        assert_eq!(
            columns_for_status("processed"),
            Some([false, false, true, false])
        );
        assert_eq!(
            columns_for_status("exceptions"),
            Some([false, false, false, true])
        );
        assert_eq!(
            columns_for_status("archived"),
            Some([false, false, false, false])
        );
        assert_eq!(columns_for_status("deleted"), None);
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
