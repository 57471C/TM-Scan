mod config;
mod ocr;
mod template;

use anyhow::Result;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;
use tokio::time::{sleep, Duration};

const OCR_PREVIEW_CHARS: usize = 2000;

fn is_pdf(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("pdf"))
        .unwrap_or(false)
}

fn output_place(template_matched: bool, accepted_for_processed: bool) -> &'static str {
    if accepted_for_processed {
        "processed"
    } else if template_matched {
        "review"
    } else {
        "exceptions"
    }
}

fn ocr_preview(text: &str) -> String {
    text.chars().take(OCR_PREVIEW_CHARS).collect()
}

fn log_match_path(path: &Path, match_path: &str, template: Option<&template::Template>) {
    tracing::info!(
        "Match path for {:?}: {} template={}",
        path,
        match_path,
        template.map(|t| t.id.as_str()).unwrap_or("none")
    );
}

/// Build the sidecar from an extraction that has already been matched.
/// `template` is `None` when this text matched nothing. OCR word boxes are kept.
fn sidecar_for(
    template: Option<&template::Template>,
    extracted: &ocr::ExtractedText,
    source_file: &str,
) -> template::ReviewSidecar {
    let preview = ocr_preview(&extracted.text);
    match template {
        Some(template) => template::ReviewSidecar::from_template(
            template,
            &extracted.text,
            preview,
            source_file,
            extracted.method,
            extracted.boxes.clone(),
        ),
        None => template::ReviewSidecar::unmatched(
            preview,
            source_file,
            extracted.method,
            extracted.boxes.clone(),
        ),
    }
}

fn page_count(path: &Path) -> usize {
    let output = Command::new("pdfinfo").arg(path).output();
    let Ok(out) = output else {
        return 1;
    };
    if !out.status.success() {
        return 1;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Pages:") {
            if let Ok(n) = rest.trim().parse::<usize>() {
                return n;
            }
        }
    }
    1
}

async fn maybe_split(path: &Path, templates: &[template::Template]) -> Result<bool> {
    let wants_split = templates.iter().any(|t| t.split.as_deref() == Some("page"));
    if !wants_split {
        return Ok(false);
    }
    let pages = page_count(path);
    if pages <= 1 {
        return Ok(false);
    }

    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "page".to_string());
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let pattern = parent.join(format!("{stem}-%d.pdf"));

    tracing::info!(
        "Splitting {:?} ({} pages) into individual files",
        path,
        pages
    );
    let status = Command::new("pdfseparate")
        .arg(path)
        .arg(&pattern)
        .status()?;
    if !status.success() {
        anyhow::bail!("pdfseparate failed for {:?}", path);
    }

    let _ = tokio::fs::remove_file(path).await;
    tracing::info!("Split complete; original removed");
    Ok(true)
}

async fn process_pdf(
    path: &PathBuf,
    review: &PathBuf,
    processed: &PathBuf,
    exceptions: &PathBuf,
    templates_dir: &PathBuf,
    templates: &[template::Template],
) {
    tracing::info!("Processing PDF: {:?}", path);

    match maybe_split(path, templates).await {
        Ok(true) => return,
        Ok(false) => {}
        Err(e) => {
            tracing::error!("Split check failed for {:?}: {:#}", path, e);
        }
    }

    let source_file = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();

    let (sidecar, matched) = match ocr::ocr_pdf(path).await {
        Ok(extracted) => {
            tracing::info!(
                "Extracted text ({} chars) for {:?}",
                extracted.text.len(),
                path
            );
            let text_layer = extracted.method == ocr::METHOD_TEXT_LAYER;
            let text_match = template::find_match(templates, &extracted.text);
            if text_layer && text_match.is_none() {
                // The embedded text did not classify. OCR the page so a sticker
                // keyword that is not in that text layer can still match.
                tracing::info!(
                    "Text layer for {:?} matched no template; trying ocr-fallback",
                    path
                );
                match ocr::ocr_pdf_force_ocr(path).await {
                    Ok(ocr) => {
                        tracing::info!(
                            "Extracted text ({} chars) for {:?} via ocr-fallback",
                            ocr.text.len(),
                            path
                        );
                        let matched = template::find_match(templates, &ocr.text);
                        log_match_path(path, "ocr-fallback", matched);
                        (sidecar_for(matched, &ocr, &source_file), matched)
                    }
                    Err(e) => {
                        tracing::error!("OCR fallback failed for {:?}: {:#}", path, e);
                        log_match_path(path, "text-layer", None);
                        (sidecar_for(None, &extracted, &source_file), None)
                    }
                }
            } else {
                let match_path = if text_layer { "text-layer" } else { "ocr" };
                log_match_path(path, match_path, text_match);
                (
                    sidecar_for(text_match, &extracted, &source_file),
                    text_match,
                )
            }
        }
        Err(e) => {
            tracing::error!("OCR failed for {:?}: {:#}", path, e);
            (
                template::ReviewSidecar::unmatched(
                    String::new(),
                    &source_file,
                    ocr::METHOD_OCR,
                    Vec::new(),
                ),
                None,
            )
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
    let accepted_for_processed = match matched {
        Some(template) if template::routes_to_processed(template, &sidecar) => {
            match template::append_output_csv(template, templates_dir, &sidecar).await {
                Ok(csv_path) => {
                    tracing::info!("Appended CSV row to {}", csv_path.display());
                    true
                }
                Err(e) => {
                    tracing::error!(
                        "CSV append failed for {:?}: {:#}; sending to review",
                        path,
                        e
                    );
                    false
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
            false
        }
        _ => false,
    };
    let place = output_place(matched.is_some(), accepted_for_processed);
    let dest_dir = match place {
        "processed" => processed,
        "exceptions" => exceptions,
        _ => review,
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
    match template::write_per_file_csv(&dest, &sidecar).await {
        Ok(csv_path) => tracing::info!("Wrote per-file CSV {:?}", csv_path),
        Err(e) => tracing::error!("Per-file CSV failed for {:?}: {:#}", dest, e),
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let cfg = config::Config::load()?;
    let templates = template::load_templates(&cfg.templates)?;

    tracing::info!(
        "Config paths: intake={} review={} processed={} exceptions={} templates={}",
        cfg.intake.display(),
        cfg.review.display(),
        cfg.processed.display(),
        cfg.exceptions.display(),
        cfg.templates.display()
    );
    tracing::info!(
        "{} templates loaded; poll interval {}s",
        templates.len(),
        cfg.poll_interval_secs
    );
    for t in &templates {
        tracing::info!("  template: {} ({}) split={:?}", t.id, t.name, t.split);
    }
    tracing::info!("Ready");

    tracing::info!("Checking for existing PDFs in intake...");
    if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if is_pdf(&path) {
                process_pdf(
                    &path,
                    &cfg.review,
                    &cfg.processed,
                    &cfg.exceptions,
                    &cfg.templates,
                    &templates,
                )
                .await;
            }
        }
    }

    let mut seen: HashSet<PathBuf> = HashSet::new();

    loop {
        sleep(Duration::from_secs(cfg.poll_interval_secs)).await;

        let mut current = HashSet::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
                current.insert(path.clone());

                if is_pdf(&path) && !seen.contains(&path) {
                    process_pdf(
                        &path,
                        &cfg.review,
                        &cfg.processed,
                        &cfg.exceptions,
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
    use crate::template;
    use std::path::PathBuf;

    #[test]
    fn preview_keeps_the_first_2000_characters() {
        let text: String = "á".repeat(2500);
        let preview = ocr_preview(&text);
        assert_eq!(preview.chars().count(), 2000);
        assert!(text.starts_with(&preview));
    }

    #[test]
    fn preview_keeps_short_text() {
        assert_eq!(ocr_preview("invoice"), "invoice");
    }

    #[test]
    fn unmatched_documents_go_to_exceptions() {
        assert_eq!(super::output_place(false, false), "exceptions");
        assert_eq!(super::output_place(true, false), "review");
        assert_eq!(super::output_place(true, true), "processed");
    }

    #[test]
    fn pdf_extension_is_case_insensitive() {
        use std::path::Path;
        assert!(super::is_pdf(Path::new("file.pdf")));
        assert!(super::is_pdf(Path::new("file.PDF")));
        assert!(super::is_pdf(Path::new("file.Pdf")));
        assert!(!super::is_pdf(Path::new("file.txt")));
    }

    fn scratch_dir() -> PathBuf {
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("tm-scan-match-{}-{n}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// One-page PDF whose text layer is the given sentence. The sentence must not contain `()`.
    fn write_text_pdf(dir: &std::path::Path, name: &str, sentence: &str) -> PathBuf {
        let content = format!("BT /F1 12 Tf 36 720 Td ({sentence}) Tj ET\n");
        let content = content.into_bytes();
        let objects = [
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>".to_vec(),
            {
                let mut stream = format!("<< /Length {} >>\nstream\n", content.len()).into_bytes();
                stream.extend_from_slice(&content);
                stream.extend_from_slice(b"endstream");
                stream
            },
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        ];
        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets = vec![0usize];
        for (index, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n", index + 1).as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for offset in offsets.iter().skip(1) {
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        let path = dir.join(name);
        std::fs::write(&path, out).unwrap();
        path
    }

    fn sticker_template(keyword: &str) -> template::Template {
        let json = format!(
            r#"{{
                "id": "sticker",
                "name": "Sticker",
                "classification": {{ "keywords": ["{keyword}"] }},
                "fields": [{{
                    "name": "code",
                    "anchor": "MissingAnchor",
                    "extract": "rest_of_line",
                    "direction": "right",
                    "required": true
                }}],
                "output": {{ "type": "csv", "path": "out.csv" }},
                "confidence_threshold": 0.5
            }}"#
        );
        serde_json::from_str(&json).unwrap()
    }

    #[tokio::test]
    async fn text_layer_match_keeps_the_text_and_skips_ocr_boxes() {
        let dir = scratch_dir();
        let review = dir.join("review");
        let processed = dir.join("processed");
        let exceptions = dir.join("exceptions");
        for folder in [&review, &processed, &exceptions] {
            std::fs::create_dir(folder).unwrap();
        }
        let sentence =
            "STICKERWORD this invoice has plenty of embedded text about vendors and dates.";
        let pdf = write_text_pdf(&dir, "hit.pdf", sentence);
        let templates = vec![sticker_template("STICKERWORD")];
        super::process_pdf(&pdf, &review, &processed, &exceptions, &dir, &templates).await;
        let sidecar: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(review.join("hit.json")).unwrap())
                .unwrap();
        assert_eq!(sidecar["template_id"], "sticker");
        assert_eq!(sidecar["extraction_method"], "text-layer");
        assert_eq!(sidecar["ocr_boxes"], serde_json::json!([]));
        assert!(sidecar["ocr_preview"]
            .as_str()
            .unwrap()
            .contains("STICKERWORD"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn text_layer_miss_falls_back_to_ocr_and_keeps_word_boxes() {
        let dir = scratch_dir();
        let review = dir.join("review");
        let processed = dir.join("processed");
        let exceptions = dir.join("exceptions");
        for folder in [&review, &processed, &exceptions] {
            std::fs::create_dir(folder).unwrap();
        }
        let sentence = "This invoice has plenty of embedded text about vendors and dates but no sticker keyword.";
        let pdf = write_text_pdf(&dir, "miss.pdf", sentence);
        let templates = vec![sticker_template("ZZZSTICKER")];
        super::process_pdf(&pdf, &review, &processed, &exceptions, &dir, &templates).await;
        let sidecar: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(exceptions.join("miss.json")).unwrap())
                .unwrap();
        assert_eq!(sidecar["template_id"], serde_json::Value::Null);
        assert_eq!(sidecar["extraction_method"], "ocr");
        let boxes = sidecar["ocr_boxes"].as_array().unwrap();
        assert!(!boxes.is_empty(), "ocr-fallback kept no word boxes");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
