mod config;
mod ocr;
mod swp_api;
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

fn log_match_path(path: &Path, match_path: &str, hit: Option<&template::Classified>) {
    tracing::info!(
        "Match path for {:?}: {} template={} keyword={} via={}",
        path,
        match_path,
        hit.map(|hit| hit.template.id.as_str()).unwrap_or("none"),
        hit.map(|hit| hit.keyword.as_str()).unwrap_or("none"),
        hit.map(|hit| hit.via).unwrap_or("none")
    );
}

fn sidecar_for(
    template: Option<&template::Template>,
    extracted: ocr::ExtractedText,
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
            extracted.boxes,
        ),
        None => template::ReviewSidecar::unmatched(
            preview,
            source_file,
            extracted.method,
            extracted.boxes,
        ),
    }
}

async fn read_intake_dir(dir: &Path) -> Option<tokio::fs::ReadDir> {
    match tokio::fs::read_dir(dir).await {
        Ok(entries) => Some(entries),
        Err(err) => {
            tracing::error!("Could not read intake {}: {}", dir.display(), err);
            None
        }
    }
}

fn page_count(path: &Path) -> usize {
    let output = match Command::new("pdfinfo").arg(path).output() {
        Ok(out) => out,
        Err(err) => {
            tracing::error!("pdfinfo failed for {:?}: {}", path, err);
            return 1;
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        tracing::error!(
            "pdfinfo failed for {:?} (status {}): {}",
            path,
            output.status,
            stderr.trim()
        );
        return 1;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("Pages:") {
            if let Ok(n) = rest.trim().parse::<usize>() {
                return n;
            }
        }
    }
    tracing::error!("pdfinfo returned no page count for {:?}", path);
    1
}

async fn split_for_template(path: &Path, template: &template::Template) -> Result<bool> {
    if template.split.as_deref() != Some("page") {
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
        "Splitting {:?} ({} pages) for template {}",
        path,
        pages,
        template.id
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

fn planned_rename(
    template: &template::Template,
    sidecar: &template::ReviewSidecar,
) -> Option<String> {
    let pattern = template.output.rename.as_deref()?;
    if pattern.trim().is_empty() {
        return None;
    }
    if template.id == "swp" && !template::swp_output_name_ready(sidecar) {
        return None;
    }
    let new_name = template::expand_output_value(pattern, sidecar);
    if new_name.is_empty() || new_name == pattern {
        return None;
    }
    if template.id == "swp" && !usable_swp_pdf_name(&new_name) {
        return None;
    }
    Some(new_name)
}

fn usable_swp_pdf_name(name: &str) -> bool {
    name.len() <= 240
        && name.ends_with(".pdf")
        && name.trim() == name
        && !name.contains('{')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.chars().any(|ch| ch.is_control())
}

async fn maybe_rename(
    dest: &Path,
    template: Option<&template::Template>,
    sidecar: &template::ReviewSidecar,
) -> PathBuf {
    let Some(template) = template else {
        return dest.to_path_buf();
    };
    let Some(new_name) = planned_rename(template, sidecar) else {
        if template.id == "swp"
            && template
                .output
                .rename
                .as_deref()
                .is_some_and(|pattern| !pattern.trim().is_empty())
        {
            tracing::info!(
                "SWP rename skipped; staff id, document name, or sticker date is missing"
            );
        }
        return dest.to_path_buf();
    };

    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let new_path = parent.join(&new_name);

    if new_path == dest {
        return dest.to_path_buf();
    }

    match tokio::fs::rename(dest, &new_path).await {
        Ok(()) => {
            tracing::info!("Renamed {:?} -> {:?}", dest, new_path);
            let old_json = dest.with_extension("json");
            let new_json = new_path.with_extension("json");
            if let Err(err) = tokio::fs::rename(&old_json, &new_json).await {
                tracing::error!(
                    "JSON rename failed {:?} -> {:?}: {}",
                    old_json,
                    new_json,
                    err
                );
            }
            let old_csv = dest.with_extension("csv");
            let new_csv = new_path.with_extension("csv");
            if let Err(err) = tokio::fs::rename(&old_csv, &new_csv).await {
                tracing::error!("CSV rename failed {:?} -> {:?}: {}", old_csv, new_csv, err);
            }
            new_path
        }
        Err(e) => {
            tracing::error!("Rename failed {:?} -> {:?}: {}", dest, new_path, e);
            dest.to_path_buf()
        }
    }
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

    let source_file = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();

    let mut extracted = match ocr::ocr_pdf(path).await {
        Ok(extracted) => {
            tracing::info!(
                "Extracted text ({} chars) for {:?}",
                extracted.text.len(),
                path
            );
            extracted
        }
        Err(e) => {
            tracing::error!("OCR failed for {:?}: {:#}", path, e);
            ocr::ExtractedText {
                text: String::new(),
                method: ocr::METHOD_OCR,
                boxes: Vec::new(),
            }
        }
    };

    let text_layer = extracted.method == ocr::METHOD_TEXT_LAYER;
    let mut hit = template::classify(templates, &extracted.text, &extracted.boxes);
    if text_layer && hit.is_none() {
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
                hit = template::classify(templates, &ocr.text, &ocr.boxes);
                log_match_path(path, "ocr-fallback", hit.as_ref());
                extracted = ocr;
            }
            Err(e) => {
                tracing::error!("OCR fallback failed for {:?}: {:#}", path, e);
                log_match_path(path, "text-layer", None);
            }
        }
    } else if text_layer || !extracted.text.is_empty() || !extracted.boxes.is_empty() {
        let match_path = if text_layer { "text-layer" } else { "ocr" };
        log_match_path(path, match_path, hit.as_ref());
    }

    if hit.is_none() {
        match ocr::ocr_top_right_retries(path).await {
            Ok(attempts) => {
                for attempt in attempts {
                    let retry_hit = template::classify(
                        templates,
                        &attempt.extracted.text,
                        &attempt.extracted.boxes,
                    );
                    log_match_path(path, attempt.label, retry_hit.as_ref());
                    if retry_hit.is_some() {
                        if !extracted.text.is_empty() && !attempt.extracted.text.is_empty() {
                            extracted.text.push('\n');
                        }
                        extracted.text.push_str(&attempt.extracted.text);
                        extracted.boxes.extend(attempt.extracted.boxes);
                        if extracted.method == ocr::METHOD_TEXT_LAYER {
                            extracted.method = ocr::METHOD_OCR;
                        }
                        hit = retry_hit;
                        break;
                    }
                }
            }
            Err(e) => {
                tracing::error!("Top-right sticker retry failed for {:?}: {:#}", path, e);
            }
        }
    }

    let matched = hit.as_ref().map(|hit| hit.template);
    let mut sidecar = sidecar_for(matched, extracted, &source_file);

    if let Some(template) = matched {
        match split_for_template(path, template).await {
            Ok(true) => return,
            Ok(false) => {}
            Err(e) => tracing::error!("Split failed for {:?}: {:#}", path, e),
        }
        if template::swp_needs_sticker(template, &sidecar) {
            match ocr::ocr_sticker_region(path, &sidecar.ocr_boxes).await {
                Ok(sticker) => {
                    tracing::info!("Sticker OCR for {:?}: {}", path, sticker.trim());
                    template::fill_missing_swp_fields(template, &mut sidecar, &sticker);
                }
                Err(e) => tracing::error!("Sticker OCR failed for {:?}: {:#}", path, e),
            }
        }
        if template.id == "swp" {
            swp_api::enrich_swp_sidecar(&mut sidecar).await;
        }
    }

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
                    if !csv_path.as_os_str().is_empty() {
                        tracing::info!("Appended CSV row to {}", csv_path.display());
                    }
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
    match template::write_per_file_csv(&dest, &sidecar, matched).await {
        Ok(csv_path) => tracing::info!("Wrote per-file CSV {:?}", csv_path),
        Err(e) => tracing::error!("Per-file CSV failed for {:?}: {:#}", dest, e),
    }

    let _final = maybe_rename(&dest, matched, &sidecar).await;
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let cfg = config::Config::load()?;
    let templates = template::load_templates(&cfg.templates)?;

    let base = cfg.base_directory.trim();
    let base_label = if base.is_empty() { "(unset)" } else { base };
    tracing::info!(
        "Config paths: intake={} review={} processed={} exceptions={} templates={} base={}",
        cfg.intake.display(),
        cfg.review.display(),
        cfg.processed.display(),
        cfg.exceptions.display(),
        cfg.templates.display(),
        base_label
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
    if let Some(mut entries) = read_intake_dir(&cfg.intake).await {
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
        if let Some(mut entries) = read_intake_dir(&cfg.intake).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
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
                current.insert(path);
            }
        }

        seen = current;
    }
}

#[cfg(test)]
mod tests {
    use super::ocr_preview;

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
    fn swp_rename_needs_the_api_name_and_the_sticker_date() {
        use std::collections::BTreeMap;

        let swp: super::template::Template = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../templates/swp.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let accounts: super::template::Template = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../templates/AccountsAP.json"),
            )
            .unwrap(),
        )
        .unwrap();

        fn sidecar(pairs: &[(&str, &str)]) -> super::template::ReviewSidecar {
            let mut fields = BTreeMap::new();
            for (name, value) in pairs {
                fields.insert(
                    (*name).to_string(),
                    super::template::ExtractedField {
                        value: Some((*value).to_string()),
                        confidence: 1.0,
                    },
                );
            }
            super::template::ReviewSidecar {
                template_id: Some("swp".into()),
                status: "matched".into(),
                ocr_preview: String::new(),
                fields,
                overall_confidence: 1.0,
                source_file: "page.pdf".into(),
                processed_at: String::new(),
                extraction_method: "text-layer".into(),
                ocr_boxes: vec![],
            }
        }

        let waiting = sidecar(&[("swpd", "20261207"), ("staff_id", "4130")]);
        assert!(super::planned_rename(&swp, &waiting).is_none());
        let ready = sidecar(&[
            ("swpd", "20261207"),
            ("staff_id", "4130"),
            ("DocName", "SWP-PRO - Shuz Tung Mandrel Benders"),
        ]);
        assert_eq!(
            super::planned_rename(&swp, &ready).as_deref(),
            Some("4130-SWP-PRO - Shuz Tung Mandrel Benders-07122026.pdf")
        );
        let invoice = sidecar(&[
            ("vendor", "BAYFORD"),
            ("order", "500560"),
            ("swpd", "20261207"),
        ]);
        assert_eq!(
            super::planned_rename(&accounts, &invoice).as_deref(),
            Some("BAYFORD-500560.PDF")
        );
    }

    #[test]
    fn pdf_extension_is_case_insensitive() {
        use std::path::Path;
        assert!(super::is_pdf(Path::new("file.pdf")));
        assert!(super::is_pdf(Path::new("file.PDF")));
        assert!(super::is_pdf(Path::new("file.Pdf")));
        assert!(!super::is_pdf(Path::new("file.txt")));
    }
}
