mod config;
mod ocr;
mod template;

use anyhow::Result;
use std::collections::HashSet;
use std::path::PathBuf;
use tokio::time::{sleep, Duration};

const OCR_PREVIEW_CHARS: usize = 500;

fn ocr_preview(text: &str) -> String {
    text.chars().take(OCR_PREVIEW_CHARS).collect()
}

async fn process_pdf(
    path: &PathBuf,
    review: &PathBuf,
    processed: &PathBuf,
    templates_dir: &PathBuf,
    templates: &[template::Template],
) {
    tracing::info!("Processing PDF: {:?}", path);

    let (sidecar, matched) = match ocr::ocr_pdf(path).await {
        Ok(text) => {
            let preview = ocr_preview(&text);
            tracing::info!("Text preview for {:?}: {}", path, preview);
            match template::find_match(templates, &text) {
                Some(template) => (
                    template::ReviewSidecar::from_template(template, &text, preview),
                    Some(template),
                ),
                None => (template::ReviewSidecar::unmatched(preview), None),
            }
        }
        Err(e) => {
            tracing::error!("OCR failed for {:?}: {:#}", path, e);
            (template::ReviewSidecar::unmatched(String::new()), None)
        }
    };
    tracing::info!(
        "template={} status={} fields={}",
        sidecar.template_id.as_deref().unwrap_or("none"),
        sidecar.status,
        sidecar.fields.len()
    );

    let Some(name) = path.file_name() else {
        return;
    };
    let dest_dir = match matched {
        Some(template) if template::routes_to_processed(template, &sidecar) => {
            match template::append_output_csv(template, templates_dir, &sidecar).await {
                Ok(csv_path) => {
                    tracing::info!("Appended CSV row to {}", csv_path.display());
                    processed
                }
                Err(e) => {
                    tracing::error!(
                        "CSV append failed for {:?}: {:#}; sending to review",
                        path,
                        e
                    );
                    review
                }
            }
        }
        Some(template) if sidecar.status == "matched" => {
            tracing::info!(
                "template={} confidence={} is not above threshold {}; sending to review",
                template.id,
                sidecar.overall_confidence,
                template.confidence_threshold
            );
            review
        }
        _ => review,
    };
    let place = if dest_dir == processed {
        "processed"
    } else {
        "review"
    };
    let dest = dest_dir.join(name);
    if let Err(e) = tokio::fs::rename(path, &dest).await {
        tracing::error!("Move failed for {:?}: {}", path, e);
        return;
    }
    tracing::info!("Moved to {}: {:?}", place, dest);
    match template::write_review_sidecar(&dest, &sidecar).await {
        Ok(sidecar_path) => tracing::info!("Wrote sidecar {:?}", sidecar_path),
        Err(e) => tracing::error!("Sidecar write failed for {:?}: {:#}", dest, e),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let cfg = config::Config::load()?;
    let templates = template::load_templates(&cfg.templates)?;

    // Process anything already sitting in intake at startup
    tracing::info!("Checking for existing PDFs in intake...");
    if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().map(|e| e == "pdf").unwrap_or(false) {
                process_pdf(
                    &path,
                    &cfg.review,
                    &cfg.processed,
                    &cfg.templates,
                    &templates,
                )
                .await;
            }
        }
    }

    // Track files we've already seen so we only process new ones going forward
    let mut seen: HashSet<PathBuf> = HashSet::new();

    tracing::info!("Polling {:?} every {}s", cfg.intake, cfg.poll_interval_secs);

    loop {
        sleep(Duration::from_secs(cfg.poll_interval_secs)).await;

        let mut current = HashSet::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
                current.insert(path.clone());

                if path.extension().map(|e| e == "pdf").unwrap_or(false) && !seen.contains(&path) {
                    process_pdf(
                        &path,
                        &cfg.review,
                        &cfg.processed,
                        &cfg.templates,
                        &templates,
                    )
                    .await;
                }
            }
        }

        seen = current;
    }
}

#[cfg(test)]
mod tests {
    use super::ocr_preview;

    #[test]
    fn preview_keeps_the_first_500_characters() {
        let text: String = "á".repeat(600);
        let preview = ocr_preview(&text);
        assert_eq!(preview.chars().count(), 500);
        assert!(text.starts_with(&preview));
    }

    #[test]
    fn preview_keeps_short_text() {
        assert_eq!(ocr_preview("invoice"), "invoice");
    }
}
