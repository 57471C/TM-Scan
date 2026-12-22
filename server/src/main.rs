mod config;
mod documents;
mod metrics;
mod ocr;
mod swp_api;
mod template;

use anyhow::{Context, Result};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::signal::unix::{signal, SignalKind};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;
use tokio::time::{sleep, Duration};

/// Set by SIGTERM or SIGINT. Checked before another PDF starts.
/// PDFs already in progress are left to finish.
static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

fn stop_requested() -> bool {
    STOP_REQUESTED.load(Ordering::SeqCst)
}

fn request_stop() {
    STOP_REQUESTED.store(true, Ordering::SeqCst);
}

fn watch_stop_signals() {
    tokio::spawn(async {
        let mut terminate = match signal(SignalKind::terminate()) {
            Ok(stream) => stream,
            Err(err) => {
                tracing::error!("Could not listen for SIGTERM: {err}");
                return;
            }
        };
        let mut interrupt = match signal(SignalKind::interrupt()) {
            Ok(stream) => stream,
            Err(err) => {
                tracing::error!("Could not listen for SIGINT: {err}");
                return;
            }
        };
        tokio::select! {
            _ = terminate.recv() => {
                tracing::info!("SIGTERM received; finishing work already in progress");
            }
            _ = interrupt.recv() => {
                tracing::info!("SIGINT received; finishing work already in progress");
            }
        }
        request_stop();
    });
}

/// True when stop was requested. Wakes within 250ms during the poll sleep.
async fn pause_for_poll(seconds: u64) -> bool {
    pause_while(&STOP_REQUESTED, Duration::from_secs(seconds)).await
}

async fn pause_while(flag: &AtomicBool, duration: Duration) -> bool {
    let step = Duration::from_millis(250);
    let mut left = duration;
    while !left.is_zero() {
        if flag.load(Ordering::SeqCst) {
            return true;
        }
        let slice = if left < step { left } else { step };
        sleep(slice).await;
        left = left.saturating_sub(slice);
    }
    flag.load(Ordering::SeqCst)
}

const OCR_PREVIEW_CHARS: usize = 2000;
/// New PDFs taken from one intake folder on each pass.
const PDFS_PER_PASS: usize = 10;
/// Outbound FileHold posts at once. They run off the intake poll, so a timeout
/// does not hold the next batch. Four is the cap. A finished call, including a
/// refusal, frees its slot for the next PDF. That document's own retry wait
/// does not hold the slot.
const FILEHOLD_CONCURRENCY: usize = 4;
/// One immediate attempt plus four backed-off retries. The next failure pauses automatic retries.
const MAX_FILEHOLD_ATTEMPTS: u32 = 5;

/// Wait after failure 1, 2, 3, and 4. Failure 5 reaches the cap and does not schedule another wait.
fn filehold_retry_delay(attempts: u32) -> Option<Duration> {
    let secs = match attempts {
        1 => 10,
        2 => 60,
        3 => 300,
        4 => 1_800,
        _ => return None,
    };
    Some(Duration::from_secs(secs))
}

fn filehold_retry_waiting(sidecar: &template::ReviewSidecar, now: std::time::SystemTime) -> bool {
    let Some(text) = sidecar.filehold_next_retry_at.as_deref() else {
        return false;
    };
    match template::parse_iso8601_utc(text) {
        Some(at) => at > now,
        None => false,
    }
}

fn record_filehold_failure(
    sidecar: &mut template::ReviewSidecar,
    message: String,
    now: std::time::SystemTime,
) {
    sidecar.filehold_attempts = sidecar.filehold_attempts.saturating_add(1);
    sidecar.filehold_error = Some(message);
    if sidecar.filehold_attempts >= MAX_FILEHOLD_ATTEMPTS {
        sidecar.filehold_failed = true;
        sidecar.filehold_next_retry_at = None;
        return;
    }
    sidecar.filehold_failed = false;
    sidecar.filehold_next_retry_at = filehold_retry_delay(sidecar.filehold_attempts)
        .and_then(|delay| now.checked_add(delay))
        .map(template::system_time_to_iso8601);
}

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

fn intake_has_jobcard(templates: &[template::Template]) -> bool {
    templates
        .iter()
        .any(|template| template.id == "Production_jobcard")
}

struct ProductionBarcode {
    /// False when this intake does not classify Production_jobcard.
    attempted: bool,
    payloads: Option<Vec<String>>,
}

struct RotatedTitle {
    /// False when this intake does not classify Production_jobcard.
    attempted: bool,
    /// None when the read was skipped or failed. Some keeps the strip text so
    /// a later sticker retry does not render the page again.
    extracted: Option<ocr::ExtractedText>,
}

/// Bottom-right JobCard barcode for a Production intake page.
/// Other intakes skip the render. A failed read leaves `payloads` empty so
/// the sticker-crop retries can try again.
async fn read_production_barcode(
    path: &Path,
    templates: &[template::Template],
) -> ProductionBarcode {
    if !intake_has_jobcard(templates) {
        return ProductionBarcode {
            attempted: false,
            payloads: None,
        };
    }
    match ocr::read_bottom_right_barcode(path).await {
        Ok(values) => ProductionBarcode {
            attempted: true,
            payloads: Some(values),
        },
        Err(err) => {
            tracing::error!(
                "Bottom-right barcode read failed for {:?}: {err:#}; using text job number",
                path
            );
            ProductionBarcode {
                attempted: true,
                payloads: None,
            }
        }
    }
}

fn classify_with_jobcard_barcode<'a>(
    templates: &'a [template::Template],
    payloads: Option<&[String]>,
) -> Option<template::Classified<'a>> {
    template::classify_jobcard_barcode(templates, payloads?)
}

/// Prefer a bottom-right JobCard barcode for job_number. A missing library,
/// a failed render, or a payload that is not a job number leaves the text value.
async fn apply_jobcard_barcode(
    path: &Path,
    template: &template::Template,
    sidecar: &mut template::ReviewSidecar,
) {
    match ocr::read_bottom_right_barcode(path).await {
        Ok(values) => apply_jobcard_barcode_values(path, template, sidecar, &values),
        Err(err) => {
            tracing::error!(
                "Bottom-right barcode read failed for {:?}: {err:#}; using text job number",
                path
            );
        }
    }
}

fn apply_jobcard_barcode_values(
    path: &Path,
    template: &template::Template,
    sidecar: &mut template::ReviewSidecar,
    values: &[String],
) {
    if template::apply_bottom_right_barcode(template, sidecar, values) {
        let job = sidecar
            .fields
            .get("job_number")
            .and_then(|field| field.value.as_deref())
            .unwrap_or("");
        tracing::info!("job_number from bottom-right barcode for {:?}: {job}", path);
    } else if values.is_empty() {
        tracing::info!(
            "Bottom-right barcode missing for {:?}; using text job number",
            path
        );
    } else {
        tracing::info!(
            "Bottom-right barcode {values:?} is not a job number for {:?}; using text",
            path
        );
    }
}

/// Right-edge title block for a Production intake page that the upright extract
/// did not match. Other intakes skip the render. A failed read leaves
/// `extracted` empty so the sticker-crop retries can try again.
async fn read_rotated_title(path: &Path, templates: &[template::Template]) -> RotatedTitle {
    if !intake_has_jobcard(templates) {
        return RotatedTitle {
            attempted: false,
            extracted: None,
        };
    }
    match ocr::ocr_rotated_right_strip(path).await {
        Ok(extracted) => RotatedTitle {
            attempted: true,
            extracted: Some(extracted),
        },
        Err(err) => {
            tracing::error!("Rotated title-block OCR failed for {:?}: {err:#}", path);
            RotatedTitle {
                attempted: true,
                extracted: None,
            }
        }
    }
}

/// Top margin for a Production intake page that the upright extract and the
/// right-edge strip did not match. Other intakes skip the render. A failed
/// read leaves `extracted` empty so the sticker-crop retries can try again.
async fn read_top_margin(path: &Path, templates: &[template::Template]) -> RotatedTitle {
    if !intake_has_jobcard(templates) {
        return RotatedTitle {
            attempted: false,
            extracted: None,
        };
    }
    match ocr::ocr_top_margin(path).await {
        Ok(extracted) => RotatedTitle {
            attempted: true,
            extracted: Some(extracted),
        },
        Err(err) => {
            tracing::error!("Top-margin OCR failed for {:?}: {err:#}", path);
            RotatedTitle {
                attempted: true,
                extracted: None,
            }
        }
    }
}

/// Left edge for a Production intake page that the top margin did not match.
/// Other intakes skip the render. A failed read leaves `extracted` empty so
/// the sticker-crop retries can try again.
async fn read_left_edge(path: &Path, templates: &[template::Template]) -> RotatedTitle {
    if !intake_has_jobcard(templates) {
        return RotatedTitle {
            attempted: false,
            extracted: None,
        };
    }
    match ocr::ocr_rotated_left_strip(path).await {
        Ok(extracted) => RotatedTitle {
            attempted: true,
            extracted: Some(extracted),
        },
        Err(err) => {
            tracing::error!("Rotated left-edge OCR failed for {:?}: {err:#}", path);
            RotatedTitle {
                attempted: true,
                extracted: None,
            }
        }
    }
}

/// When a margin crop matches Production_jobcard, append its text and return
/// the hit. Word boxes stay out of the page extract: they use crop coordinates,
/// and the cell-below job-number read would pick the wrong box.
/// `label` is the match-path name (`rotated-title`, `top-margin`, `rotated-left`).
fn take_rotated_title<'a>(
    path: &Path,
    templates: &'a [template::Template],
    rotated: &RotatedTitle,
    extracted: &mut ocr::ExtractedText,
    page_read: &mut bool,
    label: &str,
) -> Option<template::Classified<'a>> {
    let Some(strip) = rotated.extracted.as_ref() else {
        return None;
    };
    if strip.text.chars().any(|ch| !ch.is_whitespace()) {
        *page_read = true;
    }
    let hit = template::classify_jobcard_rotated(templates, &strip.text);
    log_match_path(path, label, hit.as_ref());
    if hit.is_some() {
        append_rotated_title(extracted, &strip.text);
    }
    hit
}

fn append_rotated_title(extracted: &mut ocr::ExtractedText, strip: &str) {
    if strip.is_empty() {
        return;
    }
    if !extracted.text.is_empty() {
        extracted.text.push('\n');
    }
    extracted.text.push_str(strip);
    if extracted.method == ocr::METHOD_TEXT_LAYER {
        extracted.method = ocr::METHOD_OCR;
    }
}

/// Route candidates, plus a template named by a sibling `.force` file.
/// The file stays in place. An id this intake would skip is still included
/// when that template is loaded, so an admin choice is used while the template is turned off.
fn templates_for_pdf(
    path: &Path,
    route_templates: &[template::Template],
    all_templates: &[template::Template],
) -> Vec<template::Template> {
    let mut active = route_templates.to_vec();
    let Ok(text) = std::fs::read_to_string(path.with_extension("force")) else {
        return active;
    };
    let id = text.trim();
    if !forced_template_id(id) || active.iter().any(|item| item.id == id) {
        return active;
    }
    if let Some(template) = all_templates.iter().find(|item| item.id == id) {
        active.push(template.clone());
    }
    active
}

/// A sibling `.force` file names the template to use instead of classification.
/// The file is removed once it has been read. An unknown or unsafe id is ignored.
fn take_forced_template<'a>(
    path: &Path,
    templates: &'a [template::Template],
) -> Option<&'a template::Template> {
    let force_path = path.with_extension("force");
    let text = std::fs::read_to_string(&force_path).ok()?;
    let _ = std::fs::remove_file(&force_path);
    let id = text.trim();
    if !forced_template_id(id) {
        tracing::warn!("Ignoring force file for {:?}: bad template id", path);
        return None;
    }
    let template = templates.iter().find(|item| item.id == id);
    if template.is_none() {
        tracing::warn!(
            "Forced template {id} is not active on this intake for {:?}",
            path
        );
    }
    template
}

/// Template ids are a short token: letters, digits, `_`, and `-`.
fn forced_template_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn sidecar_for(
    template: Option<&template::Template>,
    extracted: ocr::ExtractedText,
    source_file: &str,
) -> template::ReviewSidecar {
    // The preview is only the review snippet. Field extraction uses the full
    // page text, because a training-plan staff id can sit past the first 2000 characters.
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

    for companion in [path.with_extension("json"), path.with_extension("csv")] {
        match tokio::fs::remove_file(&companion).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::error!("Split delete failed for {:?}: {}", companion, err),
        }
    }
    let _ = tokio::fs::remove_file(path).await;
    tracing::info!("Split complete; original removed");
    Ok(true)
}

/// Live FileHold share. Moves into this tree pick a free `-N` name.
const FILEHOLD_MOUNT: &str = "/mnt/fh";

fn is_filehold_path(path: &Path) -> bool {
    path.starts_with(FILEHOLD_MOUNT)
}

fn entry_exists(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok()
}

/// Insert `-n` before the extension. Zero keeps the original name.
fn suffixed_file_name(file_name: &OsStr, n: u32) -> std::ffi::OsString {
    if n == 0 {
        return file_name.to_os_string();
    }
    let path = Path::new(file_name);
    let stem = path.file_stem().unwrap_or(file_name);
    let mut name = std::ffi::OsString::from(stem);
    name.push(format!("-{n}"));
    if let Some(ext) = path.extension() {
        name.push(".");
        name.push(ext);
    }
    name
}

/// True when the PDF, its `.json`, or its `.csv` is already in `dir`.
fn paired_name_taken(dir: &Path, file_name: &OsStr) -> bool {
    let pdf = dir.join(file_name);
    entry_exists(&pdf)
        || entry_exists(&pdf.with_extension("json"))
        || entry_exists(&pdf.with_extension("csv"))
}

/// Lowest name whose PDF, `.json`, and `.csv` are all absent.
fn lowest_free_paired_name(dir: &Path, file_name: &OsStr) -> Option<std::ffi::OsString> {
    for n in 0..10_000u32 {
        let candidate = suffixed_file_name(file_name, n);
        if !paired_name_taken(dir, &candidate) {
            return Some(candidate);
        }
    }
    None
}

/// True when `dir` has a PDF of this name. Case is ignored, matching FileHold.
fn pdf_name_present(dir: &Path, file_name: &OsStr) -> bool {
    let wanted = file_name.to_string_lossy();
    match std::fs::read_dir(dir) {
        Ok(entries) => entries.flatten().any(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .eq_ignore_ascii_case(&wanted)
        }),
        Err(_) => entry_exists(&dir.join(file_name)),
    }
}

fn remove_companion_file(path: &Path) {
    match std::fs::remove_file(path) {
        Ok(()) => tracing::info!("Removed orphan companion {:?}", path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => tracing::error!("Could not remove orphan companion {:?}: {}", path, err),
    }
}

/// Drop a leftover `.json` or `.csv` when that stem has no PDF.
/// FileHold treats either companion as a taken name, which would save the
/// next PDF as `name-1.pdf` and write a second sidecar beside the leftover.
fn release_orphan_companions(dir: &Path, file_name: &OsStr) {
    if pdf_name_present(dir, file_name) {
        return;
    }
    let pdf = dir.join(file_name);
    let mut wanted = Vec::new();
    for companion in [pdf.with_extension("json"), pdf.with_extension("csv")] {
        if let Some(name) = companion.file_name() {
            wanted.push(name.to_string_lossy().to_ascii_lowercase());
        }
        remove_companion_file(&companion);
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let lower = name.to_string_lossy().to_ascii_lowercase();
        if wanted.iter().any(|item| item == &lower) {
            remove_companion_file(&dir.join(name));
        }
    }
}

/// FileHold directories get the lowest free `-N` suffix. Other directories keep the name.
/// The first suffix with no PDF loses any leftover sidecar before the name is chosen.
fn clash_free_file_name(dir: &Path, file_name: &OsStr) -> Option<std::ffi::OsString> {
    if !is_filehold_path(dir) {
        return Some(file_name.to_os_string());
    }
    for n in 0..10_000u32 {
        let candidate = suffixed_file_name(file_name, n);
        if pdf_name_present(dir, &candidate) {
            continue;
        }
        release_orphan_companions(dir, &candidate);
        break;
    }
    let free = lowest_free_paired_name(dir, file_name)?;
    if free != file_name {
        tracing::info!(
            "Filename clash in {}: {:?} -> {:?}",
            dir.display(),
            file_name,
            free
        );
    }
    Some(free)
}

fn planned_rename(
    template: &template::Template,
    sidecar: &template::ReviewSidecar,
) -> Option<String> {
    template::planned_archive_name(template, sidecar)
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
        } else if template.id == "hr-trainingplan"
            && template
                .output
                .rename
                .as_deref()
                .is_some_and(|pattern| !pattern.trim().is_empty())
        {
            tracing::info!("Training plan rename skipped; staff id is missing");
        }
        return dest.to_path_buf();
    };

    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let planned = parent.join(&new_name);
    if planned == dest {
        return dest.to_path_buf();
    }
    let Some(free_name) = clash_free_file_name(parent, OsStr::new(&new_name)) else {
        tracing::error!("No free filename for {} in {}", new_name, parent.display());
        return dest.to_path_buf();
    };
    let new_path = parent.join(free_name);

    match tokio::fs::rename(dest, &new_path).await {
        Ok(()) => {
            tracing::info!("Renamed {:?} -> {:?}", dest, new_path);
            let old_json = dest.with_extension("json");
            let new_json = new_path.with_extension("json");
            if let Err(err) = tokio::fs::rename(&old_json, &new_json).await {
                if err.kind() != std::io::ErrorKind::NotFound {
                    tracing::error!(
                        "JSON rename failed {:?} -> {:?}: {}",
                        old_json,
                        new_json,
                        err
                    );
                    if let Err(back) = tokio::fs::rename(&new_path, dest).await {
                        tracing::error!(
                            "Could not move {:?} back after the sidecar rename failed: {}",
                            new_path,
                            back
                        );
                    }
                    return dest.to_path_buf();
                }
            }
            let old_csv = dest.with_extension("csv");
            let new_csv = new_path.with_extension("csv");
            if let Err(err) = tokio::fs::rename(&old_csv, &new_csv).await {
                if err.kind() != std::io::ErrorKind::NotFound {
                    tracing::error!("CSV rename failed {:?} -> {:?}: {}", old_csv, new_csv, err);
                }
            }
            new_path
        }
        Err(e) => {
            tracing::error!("Rename failed {:?} -> {:?}: {}", dest, new_path, e);
            dest.to_path_buf()
        }
    }
}

/// One intake move or rename at a time, so two PDFs cannot claim the same name.
/// OCR, matching, and the SWP lookup do not take this lock.
static DESTINATION_MOVE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

async fn delete_blank_page(path: &Path) {
    for companion in [path.with_extension("json"), path.with_extension("csv")] {
        match tokio::fs::remove_file(&companion).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::error!("Blank page delete failed for {:?}: {}", companion, err),
        }
    }
    match tokio::fs::remove_file(path).await {
        Ok(()) => {
            tracing::info!("blank page deleted: {:?}", path);
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                documents::forget("intake", name).await;
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => tracing::error!("Blank page delete failed for {:?}: {}", path, err),
    }
}

/// The upright pass missed, or it named a template and left a required field empty.
fn needs_orientation(
    templates: &[template::Template],
    hit: Option<&template::Classified>,
    extracted: &ocr::ExtractedText,
) -> bool {
    if templates.is_empty() {
        return false;
    }
    match hit {
        None => true,
        Some(hit) => sidecar_for(Some(hit.template), extracted.clone(), "").status != "matched",
    }
}

/// `Some` is a template hit. The bool is true when every required field is present.
fn judge_orientation<'a>(
    templates: &'a [template::Template],
    candidate: &ocr::ExtractedText,
) -> Option<(template::Classified<'a>, bool)> {
    let hit = template::classify(templates, &candidate.text, &candidate.boxes)?;
    let complete = sidecar_for(Some(hit.template), candidate.clone(), "").status == "matched";
    Some((hit, complete))
}

/// First complete quarter-turn wins. When the upright page matched nothing,
/// the first classifying turn is kept if none of the turns are complete.
/// `turns` is `(degrees, classified, complete)` in the order they were read.
fn choose_orientation(original_unmatched: bool, turns: &[(u16, bool, bool)]) -> Option<u16> {
    if let Some((degrees, _, _)) = turns.iter().copied().find(|(_, _, complete)| *complete) {
        return Some(degrees);
    }
    if original_unmatched {
        return turns
            .iter()
            .copied()
            .find(|(_, classified, _)| *classified)
            .map(|(degrees, _, _)| degrees);
    }
    None
}

fn adopt_rotation<'a>(
    path: &Path,
    hit: &mut Option<template::Classified<'a>>,
    extracted: &mut ocr::ExtractedText,
    page_read: &mut bool,
    degrees: u16,
    candidate: ocr::ExtractedText,
    classified: template::Classified<'a>,
) {
    if candidate.text.chars().any(|ch| !ch.is_whitespace()) {
        *page_read = true;
    }
    *extracted = candidate;
    *hit = Some(classified);
    tracing::info!("Applied {degrees} degree rotation to {:?}", path);
    log_match_path(path, "orientation", hit.as_ref());
}

async fn read_rotated_extract(
    path: &Path,
    page: &ocr::RenderedPage,
    degrees: u16,
) -> Option<ocr::ExtractedText> {
    match page.extract_rotated(degrees).await {
        Ok(extracted) => Some(extracted),
        Err(err) => {
            tracing::error!(
                "Rotated OCR at {degrees} degrees failed for {:?}: {err:#}",
                path
            );
            None
        }
    }
}

/// One confident OSD angle, or 90 then 180 then 270. Runs on the intake task
/// that already holds the concurrency permit, so the extra reads count against it.
async fn correct_orientation<'a>(
    path: &Path,
    templates: &'a [template::Template],
    hit: &mut Option<template::Classified<'a>>,
    extracted: &mut ocr::ExtractedText,
    page_read: &mut bool,
) -> Option<u16> {
    let page = match ocr::render_orientation_page(path).await {
        Ok(page) => page,
        Err(err) => {
            tracing::error!("Orientation render failed for {:?}: {err:#}", path);
            return None;
        }
    };
    let report = match page.orientation().await {
        Ok(report) => report,
        Err(err) => {
            tracing::error!("OSD failed for {:?}: {err:#}", path);
            None
        }
    };
    match ocr::osd_plan(report) {
        ocr::OsdPlan::KeepUpright => {
            tracing::info!("Orientation for {:?}: 0 degrees", path);
            Some(0)
        }
        ocr::OsdPlan::RotateOnce(degrees) => {
            let Some(candidate) = read_rotated_extract(path, &page, degrees).await else {
                return None;
            };
            let Some((classified, complete)) = judge_orientation(templates, &candidate) else {
                tracing::info!(
                    "OSD rotation of {degrees} degrees did not match {:?}; keeping the first extract",
                    path
                );
                return None;
            };
            if !complete && hit.is_some() {
                tracing::info!(
                    "OSD rotation of {degrees} degrees did not match {:?}; keeping the first extract",
                    path
                );
                return None;
            }
            adopt_rotation(
                path, hit, extracted, page_read, degrees, candidate, classified,
            );
            Some(degrees)
        }
        ocr::OsdPlan::TryRemaining => {
            let original_unmatched = hit.is_none();
            let mut seen = Vec::new();
            let mut kept = Vec::new();
            for degrees in [90u16, 180, 270] {
                let Some(candidate) = read_rotated_extract(path, &page, degrees).await else {
                    seen.push((degrees, false, false));
                    continue;
                };
                let (classified, complete) = match judge_orientation(templates, &candidate) {
                    Some((_, complete)) => (true, complete),
                    None => (false, false),
                };
                seen.push((degrees, classified, complete));
                kept.push((degrees, candidate));
                if complete {
                    break;
                }
            }
            if let Some(degrees) = choose_orientation(original_unmatched, &seen) {
                if let Some((_, candidate)) = kept.into_iter().find(|(turn, _)| *turn == degrees) {
                    if let Some((classified, _)) = judge_orientation(templates, &candidate) {
                        adopt_rotation(
                            path, hit, extracted, page_read, degrees, candidate, classified,
                        );
                        return Some(degrees);
                    }
                }
            }
            tracing::info!("Orientation did not change the match for {:?}", path);
            None
        }
    }
}

struct HeldJobcard {
    intake: PathBuf,
    job_number: String,
    path: PathBuf,
    text: String,
    sidecar: template::ReviewSidecar,
    review: PathBuf,
    processed: PathBuf,
    exceptions: PathBuf,
    private_outbound: bool,
    template_id: String,
    /// End-of-pass checks already survived. The next pass files this page alone.
    waits: u8,
}

struct OpenSticker {
    intake: PathBuf,
    path: PathBuf,
    sidecar: template::ReviewSidecar,
    review: PathBuf,
    processed: PathBuf,
    exceptions: PathBuf,
    private_outbound: bool,
    template_id: String,
}

/// Job-card pages waiting for the other page with the same job number.
static HELD_JOBCARDS: tokio::sync::Mutex<Vec<HeldJobcard>> =
    tokio::sync::Mutex::const_new(Vec::new());

/// The sticker page that later unmatched pages append to. One batch per intake.
static OPEN_STICKERS: tokio::sync::Mutex<Vec<OpenSticker>> =
    tokio::sync::Mutex::const_new(Vec::new());

enum JobcardGate {
    /// This page is parked until its partner arrives or the next pass files it.
    Wait,
    Ready {
        earlier: HeldJobcard,
        later: HeldJobcard,
    },
}

fn intake_name_key(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

fn merging_temp(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "page.pdf".to_string());
    path.with_file_name(format!(".{name}.merging"))
}

/// Write `first` then `second` onto `dest`. `dest` may be `first`.
async fn combine_pdfs(first: &Path, second: &Path, dest: &Path) -> Result<()> {
    let temp = merging_temp(dest);
    let first = first.to_path_buf();
    let second = second.to_path_buf();
    let temp_for_task = temp.clone();
    let joined = tokio::task::spawn_blocking(move || {
        Command::new("pdfunite")
            .arg(&first)
            .arg(&second)
            .arg(&temp_for_task)
            .status()
    })
    .await
    .context("pdfunite task panicked")?;
    let status = match joined {
        Ok(status) => status,
        Err(err) => {
            let _ = tokio::fs::remove_file(&temp).await;
            return Err(err).context("pdfunite failed to start");
        }
    };
    if !status.success() {
        let _ = tokio::fs::remove_file(&temp).await;
        anyhow::bail!("pdfunite failed");
    }
    if let Err(err) = tokio::fs::rename(&temp, dest).await {
        let _ = tokio::fs::remove_file(&temp).await;
        return Err(err).context("Could not replace the merged PDF");
    }
    Ok(())
}

fn path_file_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string()
}

async fn delete_pdf_files(path: &Path) {
    for companion in [path.with_extension("json"), path.with_extension("csv")] {
        match tokio::fs::remove_file(&companion).await {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::error!("Could not remove {:?}: {}", companion, err),
        }
    }
    match tokio::fs::remove_file(path).await {
        Ok(()) => tracing::info!("Removed merged file {:?}", path),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => tracing::error!("Could not remove {:?}: {}", path, err),
    }
}

async fn forget_unless(path: &Path, kept_source: &str) {
    let source = path_file_name(path);
    if source.is_empty() || source == kept_source {
        return;
    }
    metrics::forget(&source).await;
    documents::forget("intake", &source).await;
}

async fn discard_intake_file(path: &Path) {
    let source = path_file_name(path);
    delete_pdf_files(path).await;
    if !source.is_empty() {
        metrics::forget(&source).await;
        documents::forget("intake", &source).await;
    }
}

async fn sidecar_preview(pdf: &Path) -> String {
    let json = pdf.with_extension("json");
    let Ok(text) = tokio::fs::read_to_string(&json).await else {
        return String::new();
    };
    serde_json::from_str::<template::ReviewSidecar>(&text)
        .map(|sidecar| sidecar.ocr_preview)
        .unwrap_or_default()
}

struct FoldedJobcard {
    path: PathBuf,
    /// Record the current source as moved to `path`.
    note_move: bool,
    /// Replace the sidecar on `path` with the current page.
    write_sidecar: bool,
}

enum FoldResult {
    /// No one-page file is waiting under the unsuffixed name.
    Unchanged,
    /// `dest` was merged or dropped. The caller must not move it again.
    Done(FoldedJobcard),
    /// Both pages were the no-drawing notice and were removed.
    /// `removed` is the file that was already in the destination folder.
    Deleted { removed: PathBuf },
}

/// Fold `dest` into an existing one-page `name.pdf` instead of saving `name-1`.
/// `dest` is the page just moved into the destination folder. Its sidecar is not written yet.
async fn fold_jobcard(
    dest: &Path,
    template: &template::Template,
    sidecar: &template::ReviewSidecar,
) -> FoldResult {
    let Some(name) = template::planned_archive_name(template, sidecar) else {
        return FoldResult::Unchanged;
    };
    let parent = dest.parent().unwrap_or_else(|| Path::new("."));
    let existing = parent.join(&name);
    if existing == dest || !entry_exists(&existing) || page_count(&existing) != 1 {
        return FoldResult::Unchanged;
    }
    let existing_text = sidecar_preview(&existing).await;
    let plan = template::plan_jobcard_merge(
        &template.blank_phrases,
        &existing_text,
        &sidecar.ocr_preview,
    );
    let current_is_form = template::jobcard_text_is_form(&sidecar.ocr_preview);
    let existing_is_form = template::jobcard_text_is_form(&existing_text);
    match plan {
        template::JobcardPlan::KeepNone => {
            discard_intake_file(dest).await;
            discard_intake_file(&existing).await;
            tracing::info!("Deleted no-drawing pages for {}", name);
            FoldResult::Deleted { removed: existing }
        }
        template::JobcardPlan::KeepFirst => {
            discard_intake_file(dest).await;
            tracing::info!("Dropped no-drawing page; kept {:?}", existing);
            FoldResult::Done(FoldedJobcard {
                path: existing,
                note_move: false,
                write_sidecar: false,
            })
        }
        template::JobcardPlan::KeepSecond => {
            if let Err(err) = tokio::fs::rename(dest, &existing).await {
                tracing::error!("Could not replace {:?} with {:?}: {}", existing, dest, err);
                return FoldResult::Unchanged;
            }
            tracing::info!("Replaced no-drawing page with {:?}", existing);
            FoldResult::Done(FoldedJobcard {
                path: existing,
                note_move: true,
                write_sidecar: true,
            })
        }
        template::JobcardPlan::Both { first_then_second } => {
            let (lead, follow) = if first_then_second {
                (existing.clone(), dest.to_path_buf())
            } else {
                (dest.to_path_buf(), existing.clone())
            };
            if let Err(err) = combine_pdfs(&lead, &follow, &existing).await {
                tracing::error!("Jobcard merge into {:?} failed: {:#}", existing, err);
                return FoldResult::Unchanged;
            }
            if follow != existing {
                delete_pdf_files(&follow).await;
            }
            if lead != existing && lead != follow {
                let _ = tokio::fs::remove_file(&lead).await;
            }
            tracing::info!("Merged jobcard pages into {:?}", existing);
            FoldResult::Done(FoldedJobcard {
                path: existing,
                note_move: true,
                write_sidecar: current_is_form && !existing_is_form,
            })
        }
    }
}

async fn gate_jobcard(incoming: HeldJobcard) -> JobcardGate {
    let mut guard = HELD_JOBCARDS.lock().await;
    let mut earlier = None;
    let mut keep = Vec::new();
    for item in guard.drain(..) {
        if earlier.is_none()
            && item.intake == incoming.intake
            && item.job_number == incoming.job_number
        {
            earlier = Some(item);
        } else {
            keep.push(item);
        }
    }
    *guard = keep;
    if let Some(earlier) = earlier {
        JobcardGate::Ready {
            earlier,
            later: incoming,
        }
    } else {
        guard.push(incoming);
        JobcardGate::Wait
    }
}

/// Remove a held page for this job. Does not park another page.
async fn take_held_job(intake: &Path, job_number: &str) -> Option<HeldJobcard> {
    let mut guard = HELD_JOBCARDS.lock().await;
    let mut found = None;
    let mut keep = Vec::new();
    for item in guard.drain(..) {
        if found.is_none() && item.intake == intake && item.job_number == job_number {
            found = Some(item);
        } else {
            keep.push(item);
        }
    }
    *guard = keep;
    found
}

async fn intake_path_is_held(path: &Path) -> bool {
    if HELD_JOBCARDS
        .lock()
        .await
        .iter()
        .any(|item| item.path == path)
    {
        return true;
    }
    OPEN_STICKERS
        .lock()
        .await
        .iter()
        .any(|item| item.path == path)
}

fn jobcard_destination<'a>(
    template: &template::Template,
    sidecar: &template::ReviewSidecar,
    review: &'a Path,
    processed: &'a Path,
    exceptions: &'a Path,
) -> &'a Path {
    let accepted = template::routes_to_processed(template, sidecar);
    match output_place(true, accepted) {
        "processed" => processed,
        "exceptions" => exceptions,
        _ => review,
    }
}

fn published_jobcard_is_waiting(
    template: &template::Template,
    sidecar: &template::ReviewSidecar,
    review: &Path,
    processed: &Path,
    exceptions: &Path,
) -> bool {
    let Some(name) = template::planned_archive_name(template, sidecar) else {
        return false;
    };
    let dest = jobcard_destination(template, sidecar, review, processed, exceptions).join(name);
    entry_exists(&dest) && page_count(&dest) == 1
}

async fn publish_held_jobcard(held: HeldJobcard, templates: &[template::Template]) {
    let template = templates.iter().find(|item| item.id == held.template_id);
    tracing::info!(
        "Filing held jobcard {} from {:?}",
        held.job_number,
        held.path
    );
    publish_document(
        &held.path,
        &held.review,
        &held.processed,
        &held.exceptions,
        template,
        &held.sidecar,
        held.private_outbound,
    )
    .await;
}

async fn settle_held_jobcards(
    intake: &Path,
    templates: &[template::Template],
    waiting_empty: bool,
) {
    let due = {
        let mut guard = HELD_JOBCARDS.lock().await;
        let mut due = Vec::new();
        let mut keep = Vec::new();
        for mut held in guard.drain(..) {
            if held.intake != intake {
                keep.push(held);
                continue;
            }
            if waiting_empty || held.waits >= 1 {
                due.push(held);
            } else {
                held.waits += 1;
                keep.push(held);
            }
        }
        *guard = keep;
        due
    };
    for held in due {
        publish_held_jobcard(held, templates).await;
    }
}

async fn sticker_is_open(intake: &Path) -> bool {
    OPEN_STICKERS
        .lock()
        .await
        .iter()
        .any(|item| item.intake == intake)
}

async fn close_sticker_batch(intake: &Path, templates: &[template::Template]) {
    let open = {
        let mut guard = OPEN_STICKERS.lock().await;
        let mut open = None;
        let mut keep = Vec::new();
        for item in guard.drain(..) {
            if open.is_none() && item.intake == intake {
                open = Some(item);
            } else {
                keep.push(item);
            }
        }
        *guard = keep;
        open
    };
    let Some(open) = open else {
        return;
    };
    let template = templates.iter().find(|item| item.id == open.template_id);
    tracing::info!("Closed sticker batch {:?}", open.path);
    publish_document(
        &open.path,
        &open.review,
        &open.processed,
        &open.exceptions,
        template,
        &open.sidecar,
        open.private_outbound,
    )
    .await;
}

async fn finish_jobcard_pair(
    earlier: HeldJobcard,
    later: HeldJobcard,
    templates: &[template::Template],
) {
    let template = templates.iter().find(|item| item.id == earlier.template_id);
    let phrases = template
        .map(|item| item.blank_phrases.as_slice())
        .unwrap_or(&[]);
    let plan = template::plan_jobcard_merge(phrases, &earlier.text, &later.text);
    match plan {
        template::JobcardPlan::KeepNone => {
            tracing::info!(
                "Deleted both no-drawing pages for job {}",
                earlier.job_number
            );
            discard_intake_file(&earlier.path).await;
            discard_intake_file(&later.path).await;
        }
        template::JobcardPlan::KeepFirst => {
            tracing::info!(
                "Job {} dropped the no-drawing page {:?}",
                earlier.job_number,
                later.path
            );
            discard_intake_file(&later.path).await;
            publish_held_jobcard(earlier, templates).await;
        }
        template::JobcardPlan::KeepSecond => {
            tracing::info!(
                "Job {} dropped the no-drawing page {:?}",
                earlier.job_number,
                earlier.path
            );
            discard_intake_file(&earlier.path).await;
            publish_held_jobcard(later, templates).await;
        }
        template::JobcardPlan::Both { first_then_second } => {
            let prefer_later = template::jobcard_text_is_form(&later.text)
                && !template::jobcard_text_is_form(&earlier.text);
            let lead = if first_then_second {
                earlier.path.clone()
            } else {
                later.path.clone()
            };
            let follow = if first_then_second {
                later.path.clone()
            } else {
                earlier.path.clone()
            };
            if let Err(err) = combine_pdfs(&lead, &follow, &lead).await {
                tracing::error!("Jobcard merge for {} failed: {:#}", earlier.job_number, err);
                publish_held_jobcard(earlier, templates).await;
                publish_held_jobcard(later, templates).await;
                return;
            }
            let mut kept = if prefer_later { later } else { earlier };
            let kept_source = kept.sidecar.source_file.clone();
            delete_pdf_files(&follow).await;
            forget_unless(&follow, &kept_source).await;
            forget_unless(&lead, &kept_source).await;
            kept.path = lead;
            tracing::info!("Merged job {} into {:?}", kept.job_number, kept.path);
            publish_held_jobcard(kept, templates).await;
        }
    }
}

async fn process_pdf(
    path: &PathBuf,
    review: &PathBuf,
    processed: &PathBuf,
    exceptions: &PathBuf,
    templates: &[template::Template],
    private_outbound: bool,
) {
    tracing::info!("Processing PDF: {:?}", path);
    if intake_path_is_held(path).await {
        tracing::info!("Already held for merge: {:?}", path);
        return;
    }

    let source_file = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();

    let mut page_read = false;
    let mut extracted = match ocr::ocr_pdf(path).await {
        Ok(extracted) => {
            page_read = true;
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
    // An 8-digit JobCard barcode classifies the page before keywords, on the
    // full page and again during sticker-crop retries when that read failed.
    let mut jobcard_barcode = read_production_barcode(path, templates).await;
    let barcode_hit = classify_with_jobcard_barcode(templates, jobcard_barcode.payloads.as_deref());
    let mut hit = if barcode_hit.is_some() {
        log_match_path(path, "barcode", barcode_hit.as_ref());
        barcode_hit
    } else {
        let mut hit = template::classify(templates, &extracted.text, &extracted.boxes);
        if text_layer && hit.is_none() {
            tracing::info!(
                "Text layer for {:?} matched no template; trying ocr-fallback",
                path
            );
            match ocr::ocr_pdf_force_ocr(path).await {
                Ok(ocr) => {
                    page_read = true;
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
        hit
    };

    // The first text layer or OCR pass missed, or it left a required field empty.
    // Orientation stays on this task, so the extra reads count against max_concurrent.
    let mut applied_rotation = None;
    if needs_orientation(templates, hit.as_ref(), &extracted) {
        applied_rotation =
            correct_orientation(path, templates, &mut hit, &mut extracted, &mut page_read).await;
    }

    // Upright text and the bottom-right barcode missed. Portrait drawings print
    // the job number down the right edge, so read that strip on its side.
    let mut rotated_title = RotatedTitle {
        attempted: false,
        extracted: None,
    };
    if hit.is_none() {
        rotated_title = read_rotated_title(path, templates).await;
        if let Some(rotated_hit) = take_rotated_title(
            path,
            templates,
            &rotated_title,
            &mut extracted,
            &mut page_read,
            "rotated-title",
        ) {
            hit = Some(rotated_hit);
        }
    }

    // The job number on these drawings sits outside the border: across the
    // top margin when the sheet is landscape, or up the left edge when it is
    // portrait. Same acceptance rule as the right-edge strip.
    let mut top_margin = RotatedTitle {
        attempted: false,
        extracted: None,
    };
    let mut left_edge = RotatedTitle {
        attempted: false,
        extracted: None,
    };
    if hit.is_none() {
        top_margin = read_top_margin(path, templates).await;
        if let Some(margin_hit) = take_rotated_title(
            path,
            templates,
            &top_margin,
            &mut extracted,
            &mut page_read,
            "top-margin",
        ) {
            hit = Some(margin_hit);
        }
    }
    if hit.is_none() {
        left_edge = read_left_edge(path, templates).await;
        if let Some(margin_hit) = take_rotated_title(
            path,
            templates,
            &left_edge,
            &mut extracted,
            &mut page_read,
            "rotated-left",
        ) {
            hit = Some(margin_hit);
        }
    }

    if hit.is_none() {
        match ocr::ocr_top_right_retries(path).await {
            Ok(attempts) => {
                for attempt in attempts {
                    if jobcard_barcode.attempted && jobcard_barcode.payloads.is_none() {
                        jobcard_barcode = read_production_barcode(path, templates).await;
                    }
                    if let Some(barcode_hit) = classify_with_jobcard_barcode(
                        templates,
                        jobcard_barcode.payloads.as_deref(),
                    ) {
                        log_match_path(path, attempt.label, Some(&barcode_hit));
                        hit = Some(barcode_hit);
                        break;
                    }
                    if rotated_title.attempted && rotated_title.extracted.is_none() {
                        rotated_title = read_rotated_title(path, templates).await;
                        if let Some(rotated_hit) = take_rotated_title(
                            path,
                            templates,
                            &rotated_title,
                            &mut extracted,
                            &mut page_read,
                            "rotated-title",
                        ) {
                            hit = Some(rotated_hit);
                            break;
                        }
                    }
                    if top_margin.attempted && top_margin.extracted.is_none() {
                        top_margin = read_top_margin(path, templates).await;
                        if let Some(margin_hit) = take_rotated_title(
                            path,
                            templates,
                            &top_margin,
                            &mut extracted,
                            &mut page_read,
                            "top-margin",
                        ) {
                            hit = Some(margin_hit);
                            break;
                        }
                    }
                    if left_edge.attempted && left_edge.extracted.is_none() {
                        left_edge = read_left_edge(path, templates).await;
                        if let Some(margin_hit) = take_rotated_title(
                            path,
                            templates,
                            &left_edge,
                            &mut extracted,
                            &mut page_read,
                            "rotated-left",
                        ) {
                            hit = Some(margin_hit);
                            break;
                        }
                    }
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

    if let Some(template) = take_forced_template(path, templates) {
        tracing::info!("Using forced template {} for {:?}", template.id, path);
        hit = Some(template::Classified {
            template,
            keyword: String::new(),
            via: template::VIA_TEXT,
        });
    }

    if page_read
        && template::blank_page_should_delete(
            templates,
            &extracted.text,
            &extracted.boxes,
            hit.is_some(),
        )
    {
        delete_blank_page(path).await;
        return;
    }

    if !source_file.is_empty() {
        let template_id = hit.as_ref().map(|found| found.template.id.as_str());
        metrics::record(&source_file, &source_file, template_id, "intake").await;
    }

    let matched = hit.as_ref().map(|hit| hit.template);
    let page_text = if matched
        .is_some_and(|item| template::merge_kind(item) == Some(template::MergeKind::Jobcard))
    {
        extracted.text.clone()
    } else {
        String::new()
    };
    let mut sidecar = sidecar_for(matched, extracted, &source_file);
    if applied_rotation.unwrap_or(0) != 0 {
        // Field extraction already used these boxes. They sit in the upright
        // raster, and the review preview draws boxes on the original PDF.
        sidecar.ocr_boxes.clear();
    }

    if let Some(template) = matched {
        // A turned page skips this crop: it was taken from the stored PDF's corner.
        if template::wants_bottom_right_barcode(template) && applied_rotation.unwrap_or(0) == 0 {
            // Text extraction already filled job_number. A readable JobCard
            // barcode replaces it before rename and the Vision lookup.
            // The Production intake read above is reused so the page is not rendered twice.
            if let Some(values) = jobcard_barcode.payloads.as_ref() {
                apply_jobcard_barcode_values(path, template, &mut sidecar, values);
            } else {
                apply_jobcard_barcode(path, template, &mut sidecar).await;
            }
        }
        if let Some(strip) = rotated_title.extracted.as_ref() {
            if template::fill_job_number_from_rotated_title(template, &mut sidecar, &strip.text) {
                let job = sidecar
                    .fields
                    .get("job_number")
                    .and_then(|field| field.value.as_deref())
                    .unwrap_or("");
                tracing::info!("job_number from rotated title block for {:?}: {job}", path);
            }
        }
        if let Some(strip) = top_margin.extracted.as_ref() {
            if template::fill_job_number_from_rotated_title(template, &mut sidecar, &strip.text) {
                let job = sidecar
                    .fields
                    .get("job_number")
                    .and_then(|field| field.value.as_deref())
                    .unwrap_or("");
                tracing::info!("job_number from top margin for {:?}: {job}", path);
            }
        }
        if let Some(strip) = left_edge.extracted.as_ref() {
            if template::fill_job_number_from_rotated_title(template, &mut sidecar, &strip.text) {
                let job = sidecar
                    .fields
                    .get("job_number")
                    .and_then(|field| field.value.as_deref())
                    .unwrap_or("");
                tracing::info!("job_number from left edge for {:?}: {job}", path);
            }
        }
        match split_for_template(path, template).await {
            Ok(true) => {
                if !source_file.is_empty() {
                    metrics::forget(&source_file).await;
                    documents::forget("intake", &source_file).await;
                }
                return;
            }
            Ok(false) => {}
            Err(e) => tracing::error!("Split failed for {:?}: {:#}", path, e),
        }
        // Sticker crops use original-page coordinates, so a turned page skips them.
        if template::swp_needs_sticker(template, &sidecar) && applied_rotation.unwrap_or(0) == 0 {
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
        } else if template.id == "hr-trainingplan" {
            swp_api::enrich_staff_sidecar(&mut sidecar).await;
        } else if template.id == "Production_jobcard" {
            swp_api::enrich_production_sidecar(&mut sidecar).await;
        } else if template.id == "Production_stockcycle" {
            swp_api::enrich_stock_cycle_sidecar(&mut sidecar).await;
        }
    }

    tracing::info!(
        "template={} status={} fields={}",
        sidecar.template_id.as_deref().unwrap_or("none"),
        sidecar.status,
        sidecar.fields.len()
    );

    offer_merge(
        path,
        review,
        processed,
        exceptions,
        templates,
        matched,
        sidecar,
        &page_text,
        private_outbound,
    )
    .await;
}

/// Hold, append, or publish this page once its template fields are known.
async fn offer_merge(
    path: &Path,
    review: &Path,
    processed: &Path,
    exceptions: &Path,
    templates: &[template::Template],
    matched: Option<&template::Template>,
    sidecar: template::ReviewSidecar,
    page_text: &str,
    private_outbound: bool,
) {
    if let Some(template) = matched {
        if template::merge_kind(template) == Some(template::MergeKind::Jobcard) {
            jobcard_after_extract(
                path,
                review,
                processed,
                exceptions,
                templates,
                template,
                sidecar,
                page_text,
                private_outbound,
            )
            .await;
            return;
        }
    }
    if templates
        .iter()
        .any(|item| template::merge_kind(item) == Some(template::MergeKind::Sticker))
    {
        sticker_after_extract(
            path,
            review,
            processed,
            exceptions,
            templates,
            matched,
            sidecar,
            private_outbound,
        )
        .await;
        return;
    }
    publish_document(
        path,
        review,
        processed,
        exceptions,
        matched,
        &sidecar,
        private_outbound,
    )
    .await;
}

/// Hold this job-card page, merge it with its partner, or drop a no-drawing page.
async fn jobcard_after_extract(
    path: &Path,
    review: &Path,
    processed: &Path,
    exceptions: &Path,
    templates: &[template::Template],
    template: &template::Template,
    sidecar: template::ReviewSidecar,
    page_text: &str,
    private_outbound: bool,
) {
    if template::text_has_blank_phrase(&template.blank_phrases, page_text) {
        let intake = path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let job = template::field_text(&sidecar, "job_number").map(str::to_string);
        if let Some(job) = job {
            if let Some(partner) = take_held_job(&intake, &job).await {
                tracing::info!("Dropped no-drawing page {:?}; filing held job {job}", path);
                discard_intake_file(path).await;
                publish_held_jobcard(partner, templates).await;
                return;
            }
        }
        tracing::info!("Dropped no-drawing page {:?}", path);
        discard_intake_file(path).await;
        return;
    }

    let Some(job) = template::field_text(&sidecar, "job_number").map(str::to_string) else {
        publish_document(
            path,
            review,
            processed,
            exceptions,
            Some(template),
            &sidecar,
            private_outbound,
        )
        .await;
        return;
    };

    if published_jobcard_is_waiting(template, &sidecar, review, processed, exceptions) {
        publish_document(
            path,
            review,
            processed,
            exceptions,
            Some(template),
            &sidecar,
            private_outbound,
        )
        .await;
        return;
    }

    let intake = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let incoming = HeldJobcard {
        intake,
        job_number: job.clone(),
        path: path.to_path_buf(),
        text: page_text.to_string(),
        sidecar,
        review: review.to_path_buf(),
        processed: processed.to_path_buf(),
        exceptions: exceptions.to_path_buf(),
        private_outbound,
        template_id: template.id.clone(),
        waits: 0,
    };
    match gate_jobcard(incoming).await {
        JobcardGate::Wait => {
            tracing::info!("Holding jobcard {job} at {:?} for its other page", path);
        }
        JobcardGate::Ready { earlier, later } => {
            finish_jobcard_pair(earlier, later, templates).await;
        }
    }
}

/// Start a sticker document, append a continuation page, or file the page alone.
async fn sticker_after_extract(
    path: &Path,
    review: &Path,
    processed: &Path,
    exceptions: &Path,
    templates: &[template::Template],
    matched: Option<&template::Template>,
    sidecar: template::ReviewSidecar,
    private_outbound: bool,
) {
    let intake = path
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .to_path_buf();
    let has_sticker = matched
        .is_some_and(|item| template::merge_kind(item) == Some(template::MergeKind::Sticker));
    let open = sticker_is_open(&intake).await;
    match template::sticker_action(has_sticker, matched.is_some(), open) {
        template::StickerAction::Leave => {
            publish_document(
                path,
                review,
                processed,
                exceptions,
                matched,
                &sidecar,
                private_outbound,
            )
            .await;
        }
        template::StickerAction::Start => {
            close_sticker_batch(&intake, templates).await;
            tracing::info!("Sticker batch started at {:?}", path);
            let mut guard = OPEN_STICKERS.lock().await;
            guard.push(OpenSticker {
                intake,
                path: path.to_path_buf(),
                sidecar,
                review: review.to_path_buf(),
                processed: processed.to_path_buf(),
                exceptions: exceptions.to_path_buf(),
                private_outbound,
                template_id: matched.map(|item| item.id.clone()).unwrap_or_default(),
            });
        }
        template::StickerAction::Append => {
            let main = {
                let guard = OPEN_STICKERS.lock().await;
                guard
                    .iter()
                    .find(|item| item.intake == intake)
                    .map(|item| item.path.clone())
            };
            let Some(main) = main else {
                publish_document(
                    path,
                    review,
                    processed,
                    exceptions,
                    matched,
                    &sidecar,
                    private_outbound,
                )
                .await;
                return;
            };
            match combine_pdfs(&main, path, &main).await {
                Ok(()) => {
                    tracing::info!("Appended {:?} to sticker batch {:?}", path, main);
                    discard_intake_file(path).await;
                }
                Err(err) => {
                    tracing::error!("Could not append {:?} to {:?}: {:#}", path, main, err);
                    publish_document(
                        path,
                        review,
                        processed,
                        exceptions,
                        matched,
                        &sidecar,
                        private_outbound,
                    )
                    .await;
                }
            }
        }
    }
}

async fn publish_document(
    path: &Path,
    review: &Path,
    processed: &Path,
    exceptions: &Path,
    template: Option<&template::Template>,
    sidecar: &template::ReviewSidecar,
    private_outbound: bool,
) {
    let Some(name) = path.file_name() else {
        return;
    };
    let source_file = sidecar.source_file.clone();
    let accepted_for_processed = match template {
        Some(template) if template::routes_to_processed(template, sidecar) => true,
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
    let place = output_place(template.is_some(), accepted_for_processed);
    let dest_dir = match place {
        "processed" => processed,
        "exceptions" => exceptions,
        _ => review,
    };
    enum Filed {
        Deleted { removed: PathBuf },
        Moved { path: PathBuf, note_move: bool },
    }
    let filed = {
        let _destination = DESTINATION_MOVE.lock().await;
        let Some(dest_name) = clash_free_file_name(dest_dir, name) else {
            tracing::error!("No free filename for {:?} in {}", name, dest_dir.display());
            return;
        };
        let dest = dest_dir.join(dest_name);
        if let Err(err) = tokio::fs::rename(path, &dest).await {
            tracing::error!("Move failed for {:?}: {}", path, err);
            return;
        }
        tracing::info!("Moved to {}: {:?}", place, dest);

        let folded = if let Some(template) = template {
            if template::merge_kind(template) == Some(template::MergeKind::Jobcard) {
                fold_jobcard(&dest, template, sidecar).await
            } else {
                FoldResult::Unchanged
            }
        } else {
            FoldResult::Unchanged
        };
        match folded {
            FoldResult::Deleted { removed } => Filed::Deleted { removed },
            FoldResult::Done(folded) => {
                if folded.write_sidecar {
                    match template::write_review_sidecar(&folded.path, sidecar).await {
                        Ok(sidecar_path) => tracing::info!("Wrote sidecar {:?}", sidecar_path),
                        Err(err) => {
                            tracing::error!("Sidecar write failed for {:?}: {:#}", folded.path, err)
                        }
                    }
                    write_template_csv(&folded.path, template, sidecar).await;
                }
                Filed::Moved {
                    path: folded.path,
                    note_move: folded.note_move,
                }
            }
            FoldResult::Unchanged => {
                match template::write_review_sidecar(&dest, sidecar).await {
                    Ok(sidecar_path) => tracing::info!("Wrote sidecar {:?}", sidecar_path),
                    Err(err) => tracing::error!("Sidecar write failed for {:?}: {:#}", dest, err),
                }
                let final_path = maybe_rename(&dest, template, sidecar).await;
                write_template_csv(&final_path, template, sidecar).await;
                Filed::Moved {
                    path: final_path,
                    note_move: true,
                }
            }
        }
    };
    let (final_path, note_move) = match filed {
        Filed::Deleted { removed } => {
            if !source_file.is_empty() {
                metrics::forget(&source_file).await;
                documents::forget("intake", &source_file).await;
            }
            let removed_name = path_file_name(&removed);
            if !removed_name.is_empty() {
                metrics::forget(&removed_name).await;
                documents::forget(place, &removed_name).await;
            }
            return;
        }
        Filed::Moved { path, note_move } => (path, note_move),
    };
    if !note_move {
        if !source_file.is_empty() {
            metrics::forget(&source_file).await;
            documents::forget("intake", &source_file).await;
        }
        return;
    }
    let final_name = final_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    if !source_file.is_empty() && !final_name.is_empty() {
        metrics::record(
            &source_file,
            final_name,
            sidecar.template_id.as_deref(),
            place,
        )
        .await;
        documents::note_moved(
            "intake",
            &source_file,
            place,
            final_name,
            sidecar,
            place == "processed" && private_outbound,
        )
        .await;
    }
}

async fn write_template_csv(
    pdf: &Path,
    template: Option<&template::Template>,
    sidecar: &template::ReviewSidecar,
) {
    let Some(template) = template else {
        return;
    };
    let Some(filename) = pdf.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    let Some(body) = template::render_output_csv(template, sidecar, filename) else {
        return;
    };
    let path = pdf.with_extension("csv");
    match tokio::fs::write(&path, body).await {
        Ok(()) => tracing::info!("Wrote CSV {:?}", path),
        Err(err) => tracing::error!("CSV write failed for {:?}: {}", path, err),
    }
}

/// Post processed PDFs that have not been sent. A success moves the PDF and
/// sidecar to archive. A failure stays in processed until its own backoff
/// elapses, and the next PDF starts without waiting for that attempt.
/// After five failures, automatic retries pause until a manual retry.
async fn send_processed(
    processed: &Path,
    exceptions: &Path,
    archive: &Path,
    templates: &[template::Template],
) {
    send_processed_with(
        processed,
        exceptions,
        archive,
        templates,
        &LiveUpload,
        std::time::SystemTime::now(),
    )
    .await;
}

trait FileHoldUpload {
    fn upload<'a>(
        &'a self,
        pdf: &'a Path,
        template: &'a template::Template,
        sidecar: &'a template::ReviewSidecar,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>;
}

struct LiveUpload;

impl FileHoldUpload for LiveUpload {
    fn upload<'a>(
        &'a self,
        pdf: &'a Path,
        template: &'a template::Template,
        sidecar: &'a template::ReviewSidecar,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
        Box::pin(swp_api::upload_filehold_document(pdf, template, sidecar))
    }
}

async fn list_outbound_pdfs(processed: &Path) -> Option<Vec<PathBuf>> {
    let mut pdfs = Vec::new();
    let mut entries = match tokio::fs::read_dir(processed).await {
        Ok(entries) => entries,
        Err(err) => {
            tracing::error!("Could not read processed {}: {}", processed.display(), err);
            return None;
        }
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let is_file = entry
            .file_type()
            .await
            .map(|kind| kind.is_file())
            .unwrap_or(false);
        if is_file && is_pdf(&path) {
            pdfs.push(path);
        }
    }
    Some(pdfs)
}

async fn send_processed_with(
    processed: &Path,
    exceptions: &Path,
    archive: &Path,
    templates: &[template::Template],
    upload: &(impl FileHoldUpload + Sync),
    now: std::time::SystemTime,
) {
    // Same lock as intake publish, so this list is only complete PDF pairs.
    let Some(mut pdfs) = ({
        let _destination = DESTINATION_MOVE.lock().await;
        list_outbound_pdfs(processed).await
    }) else {
        return;
    };
    pdfs.sort();
    let mut pdfs = pdfs.into_iter();
    let mut running: Vec<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + '_>>> =
        Vec::new();
    let mut logged_stop = false;
    loop {
        while running.len() < FILEHOLD_CONCURRENCY {
            if stop_requested() {
                if !logged_stop {
                    tracing::info!(
                        "Stop requested; leaving the rest of {}",
                        processed.display()
                    );
                    logged_stop = true;
                }
                break;
            }
            let Some(pdf) = pdfs.next() else {
                break;
            };
            // A refusal returns as soon as FileHold answers. The retry timer
            // stays on this sidecar, and the freed slot takes the next PDF.
            running.push(Box::pin(async move {
                send_one(&pdf, exceptions, archive, templates, upload, now, false).await;
            }));
        }
        if running.is_empty() {
            break;
        }
        finish_one_filehold(&mut running).await;
    }
}

/// Wait until one in-flight upload finishes, then drop it so its slot can be reused.
async fn finish_one_filehold<'a>(
    jobs: &mut Vec<std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>>>,
) {
    std::future::poll_fn(|cx| {
        let mut index = 0;
        while index < jobs.len() {
            if std::future::Future::poll(jobs[index].as_mut(), cx).is_ready() {
                drop(jobs.swap_remove(index));
                return std::task::Poll::Ready(());
            }
            index += 1;
        }
        std::task::Poll::Pending
    })
    .await;
}

enum SendOutcome {
    Archived,
    Failed(String),
    Skipped,
    Excepted,
}

async fn send_one(
    pdf: &Path,
    exceptions: &Path,
    archive: &Path,
    templates: &[template::Template],
    upload: &impl FileHoldUpload,
    now: std::time::SystemTime,
    force: bool,
) -> SendOutcome {
    let json_path = pdf.with_extension("json");
    let bytes = match tokio::fs::read(&json_path).await {
        Ok(bytes) => bytes,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            move_invalid_sidecar(pdf, exceptions, "sidecar is missing").await;
            return SendOutcome::Excepted;
        }
        Err(err) => {
            move_invalid_sidecar(
                pdf,
                exceptions,
                &format!("sidecar could not be read ({err})"),
            )
            .await;
            return SendOutcome::Excepted;
        }
    };
    let mut sidecar: template::ReviewSidecar = match serde_json::from_slice(&bytes) {
        Ok(sidecar) => sidecar,
        Err(err) => {
            move_invalid_sidecar(pdf, exceptions, &format!("sidecar is invalid ({err})")).await;
            return SendOutcome::Excepted;
        }
    };
    let Some(template_id) = sidecar.template_id.clone() else {
        return if force {
            SendOutcome::Failed("No template".to_string())
        } else {
            SendOutcome::Skipped
        };
    };
    let Some(template) = templates.iter().find(|template| template.id == template_id) else {
        let message = format!("template {template_id} was not found");
        tracing::error!("FileHold upload failed for {:?}: {message}", pdf);
        return if force {
            SendOutcome::Failed(message)
        } else {
            SendOutcome::Skipped
        };
    };
    if !template::filehold_configured(template) {
        return if force {
            SendOutcome::Failed("FileHold upload is not configured".to_string())
        } else {
            SendOutcome::Skipped
        };
    }
    if sidecar.filehold_sent {
        return match move_sent_pair(pdf, archive).await {
            Ok(archived_name) => {
                tracing::info!("Moved already accepted {:?} to archive", pdf);
                note_archived(pdf, sidecar.template_id.as_deref()).await;
                note_archived_document(pdf, &archived_name, &sidecar).await;
                SendOutcome::Archived
            }
            Err(message) => {
                tracing::error!("{message}");
                SendOutcome::Failed(message)
            }
        };
    }
    // Automatic posts wait out backoff. A force send was chosen by an admin
    // for this file, so the pause does not apply. The upload loop still passes
    // force=false and still skips paused files.
    if !force && (sidecar.filehold_failed || filehold_retry_waiting(&sidecar, now)) {
        return SendOutcome::Skipped;
    }
    match upload.upload(pdf, template, &sidecar).await {
        Ok(()) => {
            sidecar.filehold_sent = true;
            sidecar.filehold_error = None;
            sidecar.filehold_attempts = 0;
            sidecar.filehold_next_retry_at = None;
            sidecar.filehold_failed = false;
            sidecar.archived_at = Some(template::system_time_to_iso8601(now));
            if let Err(err) = template::write_review_sidecar(pdf, &sidecar).await {
                tracing::error!(
                    "FileHold accepted {:?}, but the sidecar could not be marked sent: {:#}",
                    pdf,
                    err
                );
                return SendOutcome::Failed(
                    "FileHold accepted the PDF, but the sidecar could not be marked sent"
                        .to_string(),
                );
            }
            match move_sent_pair(pdf, archive).await {
                Ok(archived_name) => {
                    tracing::info!("FileHold accepted {:?}; moved to archive", pdf);
                    note_archived(pdf, sidecar.template_id.as_deref()).await;
                    note_archived_document(pdf, &archived_name, &sidecar).await;
                    SendOutcome::Archived
                }
                Err(message) => {
                    sidecar.filehold_error = Some(message.clone());
                    if let Err(err) = template::write_review_sidecar(pdf, &sidecar).await {
                        tracing::error!("Could not record FileHold error for {:?}: {:#}", pdf, err);
                    } else {
                        note_processed_document(pdf, &sidecar).await;
                    }
                    tracing::error!("{message}");
                    SendOutcome::Failed(message)
                }
            }
        }
        Err(message) => {
            tracing::error!("FileHold upload failed for {:?}: {message}", pdf);
            record_filehold_failure(&mut sidecar, message.clone(), now);
            if sidecar.filehold_failed {
                tracing::warn!(
                    "FileHold automatic retries paused for {:?} after {} failed attempts; waiting for a manual retry",
                    pdf,
                    sidecar.filehold_attempts
                );
            }
            if let Err(err) = template::write_review_sidecar(pdf, &sidecar).await {
                tracing::error!("Could not record FileHold error for {:?}: {:#}", pdf, err);
            } else {
                note_processed_document(pdf, &sidecar).await;
            }
            SendOutcome::Failed(message)
        }
    }
}

async fn note_archived(pdf: &Path, template_id: Option<&str>) {
    let Some(name) = pdf.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    metrics::record(name, name, template_id, "archived").await;
}

async fn note_archived_document(
    pdf: &Path,
    archived_name: &str,
    sidecar: &template::ReviewSidecar,
) {
    let Some(name) = pdf.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    documents::note_moved("processed", name, "archive", archived_name, sidecar, false).await;
}

async fn note_processed_document(pdf: &Path, sidecar: &template::ReviewSidecar) {
    let Some(name) = pdf.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    documents::note_moved("processed", name, "processed", name, sidecar, false).await;
}

async fn move_sent_pair(pdf: &Path, archive_dir: &Path) -> Result<String, String> {
    let _destination = DESTINATION_MOVE.lock().await;
    let Some(name) = pdf.file_name() else {
        return Err("FileHold accepted the PDF, but it could not be moved to archive".to_string());
    };
    let Some(dest_name) = clash_free_file_name(archive_dir, name) else {
        return Err(format!(
            "FileHold accepted the PDF, but {} has no free name in archive",
            name.to_string_lossy()
        ));
    };
    let dest_pdf = archive_dir.join(&dest_name);
    let src_json = pdf.with_extension("json");
    let dest_json = dest_pdf.with_extension("json");
    if !is_filehold_path(archive_dir) && (dest_pdf.exists() || dest_json.exists()) {
        return Err(format!(
            "FileHold accepted the PDF, but {} is already in archive",
            name.to_string_lossy()
        ));
    }
    if let Err(err) = tokio::fs::rename(pdf, &dest_pdf).await {
        return Err(format!(
            "FileHold accepted the PDF, but it could not be moved to archive ({err})"
        ));
    }
    if let Err(err) = tokio::fs::rename(&src_json, &dest_json).await {
        let _ = tokio::fs::rename(&dest_pdf, pdf).await;
        return Err(format!(
            "FileHold accepted the PDF, but it could not be moved to archive ({err})"
        ));
    }
    let src_csv = pdf.with_extension("csv");
    let dest_csv = dest_pdf.with_extension("csv");
    if let Err(err) = tokio::fs::rename(&src_csv, &dest_csv).await {
        if err.kind() != std::io::ErrorKind::NotFound {
            tracing::error!("CSV move failed {:?} -> {:?}: {}", src_csv, dest_csv, err);
        }
    }
    tracing::info!(
        "Moved PDF {:?} and sidecar {:?} to {}",
        dest_pdf,
        dest_json,
        archive_dir.display()
    );
    Ok(dest_name.to_string_lossy().into_owned())
}

const ARCHIVE_KEEP: Duration = Duration::from_secs(10 * 24 * 60 * 60);

/// Delete files in archive that are older than 10 days.
/// `archived_at` on the sidecar is the clock. A file without that field uses
/// its modified time, which is how archives written before the field still age out.
async fn purge_archive(archive: &Path, now: std::time::SystemTime) {
    let Some(cutoff) = now.checked_sub(ARCHIVE_KEEP) else {
        return;
    };
    let mut entries = match tokio::fs::read_dir(archive).await {
        Ok(entries) => entries,
        Err(err) => {
            tracing::error!("Could not read archive {}: {}", archive.display(), err);
            return;
        }
    };
    while let Ok(Some(entry)) = entries.next_entry().await {
        let path = entry.path();
        let meta = match tokio::fs::symlink_metadata(&path).await {
            Ok(meta) => meta,
            Err(err) => {
                tracing::error!("Could not read {:?}: {}", path, err);
                continue;
            }
        };
        if meta.is_dir() {
            continue;
        }
        let modified = match meta.modified() {
            Ok(modified) => modified,
            Err(err) => {
                tracing::error!("Could not read the age of {:?}: {}", path, err);
                continue;
            }
        };
        let age = if modified < cutoff {
            archived_instant(&path).await.unwrap_or(modified)
        } else {
            modified
        };
        if age >= cutoff {
            continue;
        }
        let removing_pdf = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"));
        if removing_pdf {
            for companion in [path.with_extension("json"), path.with_extension("csv")] {
                match tokio::fs::remove_file(&companion).await {
                    Ok(()) => {
                        tracing::info!("Deleted archived companion with its PDF: {:?}", companion)
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                    Err(err) => tracing::error!("Could not delete {:?}: {}", companion, err),
                }
            }
        }
        match tokio::fs::remove_file(&path).await {
            Ok(()) => tracing::info!("Deleted archived file older than 10 days: {:?}", path),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => tracing::error!("Could not delete {:?}: {}", path, err),
        }
    }
}

/// One scanner holds this for its whole life. The kernel drops it when the
/// process exits. Settings Stop asks that process to finish PDFs already in
/// progress and exit, which releases the lock.
mod scanner_lock {
    use std::fs::{File, OpenOptions, TryLockError};
    use std::io::{Read, Seek, SeekFrom, Write};
    use std::path::{Path, PathBuf};

    pub(super) struct Held {
        _file: File,
    }

    #[derive(Debug)]
    pub(super) struct Busy {
        pub(super) pid: Option<u32>,
    }

    #[derive(Debug)]
    pub(super) enum Error {
        Busy(Busy),
        Io(std::io::Error),
    }

    /// Beside the config file, so every binary that loads that config shares it.
    pub(super) fn path() -> PathBuf {
        if let Ok(raw) = std::env::var("TM_SCAN_LOCK") {
            let path = PathBuf::from(raw.trim());
            if !path.as_os_str().is_empty() {
                return path;
            }
        }
        let raw = std::env::var("TM_SCAN_CONFIG").unwrap_or_else(|_| "config.json".to_string());
        let config = PathBuf::from(raw.trim());
        let config = if config.is_absolute() {
            config
        } else {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(config)
        };
        let mut lock = config;
        lock.set_file_name("tm-scan.lock");
        lock
    }

    pub(super) fn acquire(path: &Path) -> Result<Held, Error> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(Error::Io)?;
            }
        }
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .open(path)
            .map_err(Error::Io)?;
        match file.try_lock() {
            Ok(()) => {
                file.set_len(0).map_err(Error::Io)?;
                writeln!(file, "{}", std::process::id()).map_err(Error::Io)?;
                file.flush().map_err(Error::Io)?;
                Ok(Held { _file: file })
            }
            Err(TryLockError::WouldBlock) => Err(Error::Busy(Busy {
                pid: read_pid(&mut file),
            })),
            Err(TryLockError::Error(err)) => Err(Error::Io(err)),
        }
    }

    fn read_pid(file: &mut File) -> Option<u32> {
        file.seek(SeekFrom::Start(0)).ok()?;
        let mut text = String::new();
        file.read_to_string(&mut text).ok()?;
        text.split_whitespace().next()?.parse().ok()
    }
}

/// Archive time stored beside this file. PDFs and CSVs use the same-stem sidecar.
async fn archived_instant(path: &Path) -> Option<std::time::SystemTime> {
    let json_path = match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("json") => path.to_path_buf(),
        _ => path.with_extension("json"),
    };
    let bytes = tokio::fs::read(&json_path).await.ok()?;
    let sidecar: template::ReviewSidecar = serde_json::from_slice(&bytes).ok()?;
    template::parse_iso8601_utc(sidecar.archived_at.as_deref()?)
}

const FORCE_FILEHOLD_LIMIT: usize = 200;

struct OutboundPlace {
    dir: PathBuf,
    exceptions: PathBuf,
}

struct ForceFailure {
    file: String,
    error: String,
}

struct ForceReport {
    sent: Vec<String>,
    failed: Vec<ForceFailure>,
}

fn force_pdf_name(name: &str) -> bool {
    if name.is_empty() || name.len() > 240 || name != name.trim() {
        return false;
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") || name.contains('\0') {
        return false;
    }
    if name.chars().any(|ch| ch.is_control()) {
        return false;
    }
    is_pdf(Path::new(name))
}

fn push_place(
    places: &mut Vec<OutboundPlace>,
    seen: &mut Vec<PathBuf>,
    dir: PathBuf,
    exceptions: PathBuf,
) {
    if seen.iter().any(|item| item == &dir) {
        return;
    }
    seen.push(dir.clone());
    places.push(OutboundPlace { dir, exceptions });
}

/// Share processed first, then each route outbound, then other department
/// folders beside those outbounds. `-Archive` and dot folders are left out.
fn outbound_places(
    processed: &Path,
    exceptions: &Path,
    routes: &[template::IntakeRoute],
) -> Vec<OutboundPlace> {
    let mut places = Vec::new();
    let mut seen = Vec::new();
    push_place(
        &mut places,
        &mut seen,
        processed.to_path_buf(),
        exceptions.to_path_buf(),
    );
    for route in routes {
        push_place(
            &mut places,
            &mut seen,
            route.outbound.clone(),
            route.exceptions.clone(),
        );
    }
    let mut parents = Vec::new();
    for route in routes {
        let Some(parent) = route.outbound.parent() else {
            continue;
        };
        if parent.as_os_str().is_empty() || parents.iter().any(|item: &PathBuf| item == parent) {
            continue;
        }
        parents.push(parent.to_path_buf());
    }
    for parent in parents {
        let entries = match std::fs::read_dir(&parent) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        let mut names: Vec<_> = entries.filter_map(|entry| entry.ok()).collect();
        names.sort_by_key(|entry| entry.file_name());
        for entry in names {
            let name = entry.file_name();
            let Some(text) = name.to_str() else {
                continue;
            };
            if text.starts_with('.') || text.starts_with('-') {
                continue;
            }
            if text.contains('/') || text.contains('\\') || text.contains("..") {
                continue;
            }
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            push_place(&mut places, &mut seen, path, exceptions.to_path_buf());
        }
    }
    places
}

fn find_force_pdf<'a>(name: &str, places: &'a [OutboundPlace]) -> Option<(PathBuf, &'a Path)> {
    for place in places {
        let path = place.dir.join(name);
        if path.is_file() {
            return Some((path, place.exceptions.as_path()));
        }
    }
    None
}

fn force_report_json(report: &ForceReport) -> String {
    let failed = report
        .failed
        .iter()
        .map(|item| {
            serde_json::json!({
                "file": item.file,
                "error": item.error,
            })
        })
        .collect::<Vec<_>>();
    serde_json::json!({
        "sent": report.sent,
        "failed": failed,
    })
    .to_string()
}

/// Upload the named processed PDFs and move each accepted pair to archive.
/// Does not read or write `filehold_api`. The automatic loop is unchanged.
async fn force_filehold_files(
    names: &[String],
    places: &[OutboundPlace],
    archive: &Path,
    templates: &[template::Template],
    upload: &impl FileHoldUpload,
    now: std::time::SystemTime,
) -> ForceReport {
    let mut report = ForceReport {
        sent: Vec::new(),
        failed: Vec::new(),
    };
    let mut seen = HashSet::new();
    for raw in names {
        let name = raw.as_str();
        if name.is_empty() {
            continue;
        }
        if !force_pdf_name(name) {
            report.failed.push(ForceFailure {
                file: name.to_string(),
                error: "Document not found".to_string(),
            });
            continue;
        }
        if !seen.insert(name.to_string()) {
            continue;
        }
        if report.sent.len() + report.failed.len() >= FORCE_FILEHOLD_LIMIT {
            report.failed.push(ForceFailure {
                file: name.to_string(),
                error: "Too many documents selected".to_string(),
            });
            continue;
        }
        let Some((path, exceptions)) = find_force_pdf(name, places) else {
            report.failed.push(ForceFailure {
                file: name.to_string(),
                error: "Document not found".to_string(),
            });
            continue;
        };
        match send_one(
            path.as_path(),
            exceptions,
            archive,
            templates,
            upload,
            now,
            true,
        )
        .await
        {
            SendOutcome::Archived => report.sent.push(name.to_string()),
            SendOutcome::Failed(error) => report.failed.push(ForceFailure {
                file: name.to_string(),
                error,
            }),
            SendOutcome::Skipped => report.failed.push(ForceFailure {
                file: name.to_string(),
                error: "FileHold upload was skipped".to_string(),
            }),
            SendOutcome::Excepted => report.failed.push(ForceFailure {
                file: name.to_string(),
                error: "Sidecar could not be read".to_string(),
            }),
        }
    }
    report
}

/// One-shot upload for named processed PDFs. Runs without the scanner lock
/// and leaves `filehold_api` as it is, so the automatic loop stays off.
async fn force_filehold_command(names: &[String]) -> Result<ForceReport> {
    if names.is_empty() {
        anyhow::bail!("Choose a document");
    }
    let cfg = config::Config::load()?;
    let template_dir = PathBuf::from(template::TEMPLATE_DIR);
    let templates = template::load_templates(&template_dir)?;
    let routes = template::intake_routes(
        &templates,
        &cfg.intake,
        &cfg.review,
        &cfg.exceptions,
        &cfg.processed,
    );
    let places = outbound_places(&cfg.processed, &cfg.exceptions, &routes);
    Ok(force_filehold_files(
        names,
        &places,
        &cfg.archive,
        &templates,
        &LiveUpload,
        std::time::SystemTime::now(),
    )
    .await)
}

/// One contiguous copy of the command name. Release compares split the
/// literal into registers, and the review app looks for these bytes before
/// it will start the binary.
#[used]
static FORCE_FILEHOLD_MARKER: [u8; 14] = *b"force-filehold";

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("force-filehold") {
        tracing_subscriber::fmt::init();
        let report = force_filehold_command(&args[1..]).await?;
        println!("{}", force_report_json(&report));
        return Ok(());
    }

    tracing_subscriber::fmt::init();

    // Before the first intake scan and before the poll loop. A second process
    // logs and returns without uploading.
    let _scanner_lock = match scanner_lock::acquire(&scanner_lock::path()) {
        Ok(held) => held,
        Err(scanner_lock::Error::Busy(busy)) => {
            match busy.pid {
                Some(pid) => {
                    tracing::info!("Another scanner is already running (pid {pid}); exiting")
                }
                None => tracing::info!("Another scanner is already running; exiting"),
            }
            return Ok(());
        }
        Err(scanner_lock::Error::Io(err)) => {
            return Err(err).context("Could not take the scanner lock");
        }
    };

    let cfg = config::Config::load()?;
    let template_dir = PathBuf::from(template::TEMPLATE_DIR);
    let templates = template::load_templates(&template_dir)?;

    let base = cfg.base_directory.trim();
    let base_label = if base.is_empty() { "(unset)" } else { base };
    tracing::info!(
        "Config paths: intake={} review={} processed={} archive={} exceptions={} templates={} base={}",
        cfg.intake.display(),
        cfg.review.display(),
        cfg.processed.display(),
        cfg.archive.display(),
        cfg.exceptions.display(),
        template_dir.display(),
        base_label
    );
    tracing::info!(
        "{} templates loaded; poll interval {}s; processing up to {} intake PDFs at once",
        templates.len(),
        cfg.poll_interval_secs,
        cfg.max_concurrent
    );
    for t in &templates {
        tracing::info!(
            "  template: {} ({}) split={:?} merge={:?}",
            t.id,
            t.name,
            t.split,
            t.merge
        );
    }
    tracing::info!("Ready");
    tracing::info!(
        "FileHold uploads run separately from intake, up to {FILEHOLD_CONCURRENCY} at a time"
    );
    watch_stop_signals();

    let routes = template::intake_routes(
        &templates,
        &cfg.intake,
        &cfg.review,
        &cfg.exceptions,
        &cfg.processed,
    );
    for route in &routes {
        let ids: Vec<&str> = route
            .template_indexes
            .iter()
            .filter_map(|index| templates.get(*index).map(|item| item.id.as_str()))
            .collect();
        tracing::info!(
            "Intake {} -> review {} exceptions {} outbound {} templates {}",
            route.intake.display(),
            route.review.display(),
            route.exceptions.display(),
            route.outbound.display(),
            if ids.is_empty() {
                "none".to_string()
            } else {
                ids.join(", ")
            }
        );
    }

    let uploads = {
        let routes = routes.clone();
        let templates = templates.clone();
        let archive = cfg.archive.clone();
        let poll_interval_secs = cfg.poll_interval_secs;
        tokio::spawn(async move {
            filehold_upload_loop(routes, archive, templates, poll_interval_secs).await;
        })
    };

    tracing::info!("Checking for existing PDFs in intake...");
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut current: HashSet<PathBuf> = HashSet::new();
    if !stop_requested() {
        for route in &routes {
            if stop_requested() {
                break;
            }
            scan_intake(
                route,
                &templates,
                &seen,
                &mut current,
                route.outbound != cfg.processed,
                cfg.max_concurrent,
            )
            .await;
        }
    }
    if !stop_requested() {
        purge_archive(&cfg.archive, std::time::SystemTime::now()).await;
    }

    seen.clear();

    while !stop_requested() {
        if pause_for_poll(cfg.poll_interval_secs).await {
            break;
        }
        current.clear();
        for route in &routes {
            if stop_requested() {
                break;
            }
            scan_intake(
                route,
                &templates,
                &seen,
                &mut current,
                route.outbound != cfg.processed,
                cfg.max_concurrent,
            )
            .await;
        }
        if stop_requested() {
            break;
        }
        seen = current.clone();
        purge_archive(&cfg.archive, std::time::SystemTime::now()).await;
    }
    if let Err(err) = uploads.await {
        tracing::error!("FileHold upload task stopped: {err}");
    }
    tracing::info!("Stopped");
    Ok(())
}

/// Posts outbound PDFs until stop. The intake poll does not await this function.
/// Each pass keeps four uploads in flight. A refusal frees its slot for the next
/// PDF and leaves that document on its own retry timer. The pass then waits out
/// the intake poll before looking again.
async fn filehold_upload_loop(
    routes: Vec<template::IntakeRoute>,
    archive: PathBuf,
    templates: Vec<template::Template>,
    poll_interval_secs: u64,
) {
    let mut announced: Option<bool> = None;
    while !stop_requested() {
        let enabled = config::filehold_api_enabled();
        if announced != Some(enabled) {
            if enabled {
                tracing::info!("FileHold API is enabled");
            } else {
                tracing::info!("FileHold API is disabled; processed documents stay in place");
            }
            announced = Some(enabled);
        }
        if enabled {
            send_outbounds(&routes, &archive, &templates).await;
        }
        if stop_requested() {
            break;
        }
        if pause_for_poll(poll_interval_secs).await {
            break;
        }
    }
}

/// Post each distinct outbound folder. Accepted PDFs all move to the shared archive.
async fn send_outbounds(
    routes: &[template::IntakeRoute],
    archive: &Path,
    templates: &[template::Template],
) {
    let mut seen = Vec::new();
    for route in routes {
        if seen.iter().any(|dir: &PathBuf| dir == &route.outbound) {
            continue;
        }
        seen.push(route.outbound.clone());
        if stop_requested() {
            break;
        }
        send_processed(&route.outbound, &route.exceptions, archive, templates).await;
    }
}

/// A missing, unreadable, or invalid sidecar cannot be filed. Move the PDF and
/// any partial sidecar out of outbound so FileHold is not retried.
async fn move_invalid_sidecar(pdf: &Path, exceptions: &Path, reason: &str) {
    let moved = {
        let _destination = DESTINATION_MOVE.lock().await;
        relocate_outbound_pair(pdf, exceptions).await
    };
    match moved {
        Ok(dest_name) => {
            tracing::error!("Moved {:?} to exceptions because {reason}", pdf);
            if let Some(name) = pdf.file_name().and_then(|name| name.to_str()) {
                metrics::record(name, name, None, "exceptions").await;
                documents::note_bare(
                    "processed",
                    name,
                    "exceptions",
                    &dest_name,
                    "invalid sidecar",
                )
                .await;
            }
        }
        Err(err) => {
            tracing::error!(
                "Could not move {:?} to exceptions because {reason}: {err}",
                pdf
            )
        }
    }
}

async fn relocate_outbound_pair(pdf: &Path, exceptions: &Path) -> Result<String, String> {
    let Some(name) = pdf.file_name() else {
        return Err("the PDF has no file name".to_string());
    };
    if let Err(err) = tokio::fs::create_dir_all(exceptions).await {
        return Err(format!("could not create exceptions ({err})"));
    }
    let Some(dest_name) = clash_free_file_name(exceptions, name) else {
        return Err(format!(
            "{} has no free name in exceptions",
            name.to_string_lossy()
        ));
    };
    let dest_pdf = exceptions.join(&dest_name);
    let src_json = pdf.with_extension("json");
    let dest_json = dest_pdf.with_extension("json");
    if !is_filehold_path(exceptions) && (dest_pdf.exists() || dest_json.exists()) {
        return Err(format!(
            "{} is already in exceptions",
            name.to_string_lossy()
        ));
    }
    if let Err(err) = tokio::fs::rename(pdf, &dest_pdf).await {
        return Err(err.to_string());
    }
    if !src_json.exists() {
        return Ok(dest_name.to_string_lossy().into_owned());
    }
    if let Err(err) = tokio::fs::rename(&src_json, &dest_json).await {
        let _ = tokio::fs::rename(&dest_pdf, pdf).await;
        return Err(err.to_string());
    }
    Ok(dest_name.to_string_lossy().into_owned())
}

/// New PDFs to OCR this pass, and the directory entries that stay seen.
/// A new PDF past the limit is left out of `current`, so the next pass still picks it up.
fn select_intake_batch(
    paths: &[PathBuf],
    seen: &HashSet<PathBuf>,
    limit: usize,
) -> (Vec<PathBuf>, HashSet<PathBuf>) {
    let mut batch = Vec::new();
    let mut current = HashSet::new();
    for path in paths {
        if is_pdf(path) && !seen.contains(path) {
            if batch.len() >= limit {
                continue;
            }
            batch.push(path.clone());
        }
        current.insert(path.clone());
    }
    (batch, current)
}

/// Run `work` for each item with at most `limit` items in flight.
/// Stop leaves items not yet started. A panic in one item does not cancel the rest.
async fn run_limited<T, F, Fut>(items: Vec<T>, limit: usize, intake: &Path, work: F)
where
    T: Send + 'static,
    F: Fn(T) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let limit = limit.max(1);
    let slots = Arc::new(Semaphore::new(limit));
    let mut running = JoinSet::new();
    for item in items {
        if stop_requested() {
            tracing::info!("Stop requested; leaving the rest of {}", intake.display());
            break;
        }
        let Ok(permit) = slots.clone().acquire_owned().await else {
            break;
        };
        if stop_requested() {
            tracing::info!("Stop requested; leaving the rest of {}", intake.display());
            break;
        }
        let job = work(item);
        running.spawn(async move {
            let _permit = permit;
            job.await;
        });
    }
    while let Some(finished) = running.join_next().await {
        if let Err(err) = finished {
            tracing::error!("Intake task failed: {err}");
        }
    }
}

/// OCR, match, and file one PDF. A panic still moves a PDF left in intake to exceptions.
async fn run_intake_pdf(
    path: PathBuf,
    review: PathBuf,
    processed: PathBuf,
    exceptions: PathBuf,
    templates: Arc<Vec<template::Template>>,
    all_templates: Arc<Vec<template::Template>>,
    private_outbound: bool,
) {
    let source = path.clone();
    let failed_exceptions = exceptions.clone();
    let joined = tokio::spawn(async move {
        let active = templates_for_pdf(&path, templates.as_slice(), all_templates.as_slice());
        process_pdf(
            &path,
            &review,
            &processed,
            &exceptions,
            &active,
            private_outbound,
        )
        .await;
    })
    .await;
    if let Err(err) = joined {
        tracing::error!("Processing failed for {:?}: {err}", source);
        move_failed_intake_pdf(&source, &failed_exceptions).await;
    }
}

/// A panicked task left this PDF in intake. File it under exceptions.
async fn move_failed_intake_pdf(pdf: &Path, exceptions: &Path) {
    if !entry_exists(pdf) {
        return;
    }
    let _destination = DESTINATION_MOVE.lock().await;
    if !entry_exists(pdf) {
        return;
    }
    let source_name = pdf
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("")
        .to_string();
    match relocate_outbound_pair(pdf, exceptions).await {
        Ok(dest_name) => {
            tracing::error!("Moved {:?} to exceptions after processing failed", pdf);
            if !source_name.is_empty() {
                metrics::record(&source_name, &dest_name, None, "exceptions").await;
                documents::note_bare(
                    "intake",
                    &source_name,
                    "exceptions",
                    &dest_name,
                    "processing failed",
                )
                .await;
            }
        }
        Err(err) => tracing::error!(
            "Could not move {:?} to exceptions after processing failed: {err}",
            pdf
        ),
    }
}

async fn scan_intake(
    route: &template::IntakeRoute,
    templates: &[template::Template],
    seen: &HashSet<PathBuf>,
    current: &mut HashSet<PathBuf>,
    private_outbound: bool,
    max_concurrent: usize,
) {
    let active = Arc::new(template::select_templates(
        templates,
        &route.template_indexes,
    ));
    let sticker_run = active
        .iter()
        .any(|item| template::merge_kind(item) == Some(template::MergeKind::Sticker));
    let Some(mut entries) = read_intake_dir(&route.intake).await else {
        return;
    };
    let mut paths = Vec::new();
    while let Ok(Some(entry)) = entries.next_entry().await {
        paths.push(entry.path());
    }
    if sticker_run {
        paths.sort_by(|left, right| intake_name_key(left).cmp(&intake_name_key(right)));
    }
    for path in &paths {
        if is_pdf(path) {
            if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                documents::ensure_intake(name).await;
            }
        }
    }
    let (batch, next_seen) = select_intake_batch(&paths, seen, PDFS_PER_PASS);
    let waiting = paths
        .iter()
        .filter(|path| is_pdf(path) && !seen.contains(*path))
        .count()
        .saturating_sub(batch.len());
    if waiting > 0 {
        tracing::info!(
            "Intake {} processing {} PDFs; {} wait for the next pass",
            route.intake.display(),
            batch.len(),
            waiting
        );
    }
    let review = route.review.clone();
    let outbound = route.outbound.clone();
    let exceptions = route.exceptions.clone();
    let settle_templates = Arc::clone(&active);
    let catalog = Arc::new(templates.to_vec());
    let limit = if sticker_run { 1 } else { max_concurrent };
    run_limited(batch, limit, &route.intake, move |path| {
        let review = review.clone();
        let outbound = outbound.clone();
        let exceptions = exceptions.clone();
        let active = Arc::clone(&active);
        let catalog = Arc::clone(&catalog);
        async move {
            run_intake_pdf(
                path,
                review,
                outbound,
                exceptions,
                active,
                catalog,
                private_outbound,
            )
            .await;
        }
    })
    .await;
    settle_held_jobcards(&route.intake, settle_templates.as_slice(), waiting == 0).await;
    if waiting == 0 {
        close_sticker_batch(&route.intake, settle_templates.as_slice()).await;
    }
    current.extend(next_seen);
}

#[cfg(test)]
mod tests {
    use super::ocr_preview;
    use std::collections::HashSet;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;

    #[tokio::test]
    async fn pause_returns_as_soon_as_stop_is_requested() {
        let flag = AtomicBool::new(true);
        let started = std::time::Instant::now();
        assert!(super::pause_while(&flag, Duration::from_secs(30)).await);
        assert!(started.elapsed() < Duration::from_millis(500));
    }

    #[tokio::test]
    async fn pause_waits_out_the_interval_when_stop_is_not_requested() {
        let flag = AtomicBool::new(false);
        let started = std::time::Instant::now();
        assert!(!super::pause_while(&flag, Duration::from_millis(300)).await);
        assert!(started.elapsed() >= Duration::from_millis(250));
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn intake_pass_takes_ten_new_pdfs_and_leaves_the_rest_unseen() {
        let paths: Vec<PathBuf> = (0..12)
            .map(|n| PathBuf::from(format!("/in/{n}.pdf")))
            .collect();
        let (batch, current) =
            super::select_intake_batch(&paths, &HashSet::new(), super::PDFS_PER_PASS);
        assert_eq!(batch.len(), 10);
        assert_eq!(batch[0], paths[0]);
        assert_eq!(batch[9], paths[9]);
        assert!(current.contains(&paths[0]));
        assert!(!current.contains(&paths[10]));
        assert!(!current.contains(&paths[11]));
    }

    #[test]
    fn intake_pass_keeps_an_already_seen_pdf_and_a_non_pdf() {
        let seen_pdf = PathBuf::from("/in/old.pdf");
        let fresh = PathBuf::from("/in/new.PDF");
        let note = PathBuf::from("/in/note.txt");
        let mut seen = HashSet::new();
        seen.insert(seen_pdf.clone());
        let paths = vec![seen_pdf.clone(), note.clone(), fresh.clone()];
        let (batch, current) = super::select_intake_batch(&paths, &seen, super::PDFS_PER_PASS);
        assert_eq!(batch, vec![fresh.clone()]);
        assert!(current.contains(&seen_pdf));
        assert!(current.contains(&note));
        assert!(current.contains(&fresh));
    }

    #[test]
    fn sticker_intake_names_sort_in_scan_order() {
        let mut names = ["1_002.pdf", "1.pdf", "1_001.PDF", "1_010.pdf"];
        names.sort_by(|left, right| {
            super::intake_name_key(std::path::Path::new(left))
                .cmp(&super::intake_name_key(std::path::Path::new(right)))
        });
        assert_eq!(names, ["1.pdf", "1_001.PDF", "1_002.pdf", "1_010.pdf"]);
    }

    #[tokio::test]
    async fn combine_pdfs_appends_onto_the_first_file() {
        let root = scratch("merge-pdf");
        let first = root.join("first.pdf");
        let second = root.join("second.pdf");
        write_blank_pdf(&first);
        write_blank_pdf(&second);
        super::combine_pdfs(&first, &second, &first)
            .await
            .expect("pdfunite merges onto the first file");
        assert_eq!(super::page_count(&first), 2);
        assert!(second.exists());
        assert!(!root.join(".first.pdf.merging").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn write_blank_pdf(path: &std::path::Path) {
        let status = std::process::Command::new("gs")
            .arg("-q")
            .arg("-dNOPAUSE")
            .arg("-dBATCH")
            .arg("-sDEVICE=pdfwrite")
            .arg(format!("-sOutputFile={}", path.display()))
            .arg("-c")
            .arg("showpage")
            .status()
            .expect("gs starts");
        assert!(status.success(), "gs writes a one-page pdf");
    }

    #[tokio::test]
    async fn intake_batch_runs_at_most_the_configured_number_and_keeps_going_after_a_panic() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let finished = Arc::new(AtomicUsize::new(0));
        let (release, wait) = tokio::sync::watch::channel(false);
        let limit = 3usize;
        super::run_limited(
            vec![0u32, 1, 2, 3, 4, 5],
            limit,
            std::path::Path::new("intake"),
            {
                let active = Arc::clone(&active);
                let peak = Arc::clone(&peak);
                let finished = Arc::clone(&finished);
                move |item| {
                    let active = Arc::clone(&active);
                    let peak = Arc::clone(&peak);
                    let finished = Arc::clone(&finished);
                    let release = release.clone();
                    let mut wait = wait.clone();
                    async move {
                        if item == 0 {
                            panic!("pdf failed");
                        }
                        let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                        peak.fetch_max(now, Ordering::SeqCst);
                        if now >= limit {
                            let _ = release.send(true);
                        }
                        tokio::time::timeout(Duration::from_secs(2), wait.wait_for(|open| *open))
                            .await
                            .expect("three PDFs should be in flight together")
                            .expect("concurrency gate closed");
                        active.fetch_sub(1, Ordering::SeqCst);
                        finished.fetch_add(1, Ordering::SeqCst);
                    }
                }
            },
        )
        .await;

        assert!(peak.load(Ordering::SeqCst) <= limit);
        assert_eq!(peak.load(Ordering::SeqCst), limit);
        assert_eq!(finished.load(Ordering::SeqCst), 5);
    }

    #[tokio::test]
    async fn a_panicked_intake_pdf_is_moved_to_exceptions() {
        let root = scratch("intake-fail");
        let intake = root.join("intake");
        std::fs::create_dir_all(&intake).unwrap();
        let pdf = intake.join("bad.pdf");
        std::fs::write(&pdf, b"%PDF-1.4\n").unwrap();
        super::move_failed_intake_pdf(&pdf, &root.join("exceptions")).await;
        assert!(!pdf.exists());
        assert_eq!(
            std::fs::read(root.join("exceptions").join("bad.pdf")).unwrap(),
            b"%PDF-1.4\n"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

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
    fn rotated_title_text_is_appended_without_its_boxes() {
        let mut extracted = super::ocr::ExtractedText {
            text: "DE-BURR".into(),
            method: super::ocr::METHOD_TEXT_LAYER,
            boxes: vec![],
        };
        super::append_rotated_title(&mut extracted, "Job Number 17997682\n");
        assert_eq!(extracted.text, "DE-BURR\nJob Number 17997682\n");
        assert_eq!(extracted.method, super::ocr::METHOD_OCR);
        assert!(extracted.boxes.is_empty());
        super::append_rotated_title(&mut extracted, "");
        assert_eq!(extracted.text, "DE-BURR\nJob Number 17997682\n");

        let mut ocr = super::ocr::ExtractedText {
            text: String::new(),
            method: super::ocr::METHOD_OCR,
            boxes: vec![super::ocr::OcrBox {
                text: "upright".into(),
                x: 1,
                y: 2,
                w: 3,
                h: 4,
                page: 1,
            }],
        };
        super::append_rotated_title(&mut ocr, "17997682");
        assert_eq!(ocr.text, "17997682");
        assert_eq!(ocr.method, super::ocr::METHOD_OCR);
        assert_eq!(ocr.boxes.len(), 1);
        assert_eq!(ocr.boxes[0].text, "upright");
    }

    #[test]
    fn training_plan_extraction_uses_the_full_page_text() {
        let template: super::template::Template = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../templates/HR_TrainingPlan.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let mut text = "NUMBER 41 82\n".to_string();
        text.push_str(&"x\n".repeat(1200));
        text.push_str("Employee Label\n3710\n");
        assert!(text.chars().count() > super::OCR_PREVIEW_CHARS);
        let preview = super::ocr_preview(&text);
        assert_eq!(preview.chars().count(), super::OCR_PREVIEW_CHARS);
        assert!(!preview.contains("Employee Label"));
        assert!(!preview.contains("3710"));
        let sidecar = super::sidecar_for(
            Some(&template),
            super::ocr::ExtractedText {
                text,
                method: super::ocr::METHOD_OCR,
                boxes: Vec::new(),
            },
            "plan.pdf",
        );
        assert_eq!(sidecar.fields["staff_id"].value.as_deref(), Some("3710"));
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
                std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../templates/WHS_SWP.json"),
            )
            .unwrap(),
        )
        .unwrap();
        let accounts: super::template::Template = serde_json::from_str(
            &std::fs::read_to_string(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("../templates/Accounts_AccountsAP.json"),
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
                filehold_error: None,
                filehold_sent: false,
                filehold_attempts: 0,
                filehold_next_retry_at: None,
                filehold_failed: false,
                archived_at: None,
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
            Some("4130-SWP-PRO - Shuz Tung Mandrel Benders-20261207.pdf")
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

    struct ScriptedUpload {
        results: std::sync::Mutex<Vec<Result<(), String>>>,
        calls: std::sync::Mutex<u32>,
    }

    impl super::FileHoldUpload for ScriptedUpload {
        fn upload<'a>(
            &'a self,
            _pdf: &'a std::path::Path,
            _template: &'a super::template::Template,
            _sidecar: &'a super::template::ReviewSidecar,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            *self.calls.lock().expect("calls") += 1;
            let result = self
                .results
                .lock()
                .expect("results")
                .pop()
                .unwrap_or(Ok(()));
            Box::pin(async move { result })
        }
    }

    fn load_template(name: &str) -> super::template::Template {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("../templates/{name}"));
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    fn extracted(text: &str) -> super::ocr::ExtractedText {
        super::ocr::ExtractedText {
            text: text.into(),
            method: super::ocr::METHOD_OCR,
            boxes: Vec::new(),
        }
    }

    #[test]
    fn orientation_runs_when_the_page_is_unmatched_or_incomplete() {
        let templates = vec![load_template("Accounts_AccountsAP.json")];
        let unmatched = extracted("nothing useful");
        assert!(super::needs_orientation(&templates, None, &unmatched));
        assert!(!super::needs_orientation(&[], None, &unmatched));

        let incomplete_text = "AccountsAP\ninvoice only";
        let incomplete_hit =
            super::template::classify(&templates, incomplete_text, &[]).expect("keyword");
        assert!(super::needs_orientation(
            &templates,
            Some(&incomplete_hit),
            &extracted(incomplete_text)
        ));

        let complete_text = "AccountsAP\nBAYFORD-500560";
        let complete_hit =
            super::template::classify(&templates, complete_text, &[]).expect("barcode");
        assert!(!super::needs_orientation(
            &templates,
            Some(&complete_hit),
            &extracted(complete_text)
        ));
    }

    #[test]
    fn judge_orientation_marks_a_complete_accounts_match() {
        let templates = vec![load_template("Accounts_AccountsAP.json")];
        let (hit, complete) =
            super::judge_orientation(&templates, &extracted("AccountsAP\nBAYFORD-500560")).unwrap();
        assert_eq!(hit.template.id, "AccountsAP");
        assert!(complete);
        let (_hit, complete) =
            super::judge_orientation(&templates, &extracted("AccountsAP\ninvoice only")).unwrap();
        assert!(!complete);
        assert!(super::judge_orientation(&templates, &extracted("no keywords")).is_none());
    }

    #[test]
    fn orientation_fallback_stops_at_the_first_complete_match() {
        let turns = [(90, true, false), (180, true, true), (270, true, true)];
        assert_eq!(super::choose_orientation(true, &turns), Some(180));
        assert_eq!(super::choose_orientation(false, &turns), Some(180));

        let later = [(90, false, false), (180, true, false), (270, true, true)];
        assert_eq!(super::choose_orientation(true, &later), Some(270));

        let partial = [(90, true, false), (180, false, false), (270, true, false)];
        assert_eq!(super::choose_orientation(true, &partial), Some(90));
        assert_eq!(super::choose_orientation(false, &partial), None);

        let none = [(90, false, false), (180, false, false), (270, false, false)];
        assert_eq!(super::choose_orientation(true, &none), None);
    }

    fn scratch(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tm-scan-send-{}-{}-{}",
            label,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(dir.join("processed")).unwrap();
        std::fs::create_dir_all(dir.join("archive")).unwrap();
        std::fs::create_dir_all(dir.join("exceptions")).unwrap();
        dir
    }

    fn invoice_sidecar(sent: bool) -> super::template::ReviewSidecar {
        let mut fields = std::collections::BTreeMap::new();
        fields.insert(
            "vendor".into(),
            super::template::ExtractedField {
                value: Some("BAYFORD".into()),
                confidence: 1.0,
            },
        );
        fields.insert(
            "order".into(),
            super::template::ExtractedField {
                value: Some("500560".into()),
                confidence: 1.0,
            },
        );
        super::template::ReviewSidecar {
            template_id: Some("AccountsAP".into()),
            status: "approved".into(),
            ocr_preview: String::new(),
            fields,
            overall_confidence: 1.0,
            source_file: "scan.pdf".into(),
            processed_at: String::new(),
            extraction_method: "text-layer".into(),
            ocr_boxes: vec![],
            filehold_error: None,
            filehold_sent: sent,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        }
    }

    fn clock(secs: u64) -> std::time::SystemTime {
        std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs)
    }

    fn read_sidecar(path: &std::path::Path) -> super::template::ReviewSidecar {
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }

    fn write_pair(dir: &std::path::Path, name: &str, sidecar: &super::template::ReviewSidecar) {
        std::fs::write(dir.join(name), b"%PDF-1.4\n").unwrap();
        let json = serde_json::to_vec_pretty(sidecar).unwrap();
        std::fs::write(dir.join(name).with_extension("json"), json).unwrap();
    }

    struct HoldUpload {
        in_flight: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        peak: std::sync::Arc<std::sync::atomic::AtomicUsize>,
        go: std::sync::Arc<AtomicBool>,
    }

    impl super::FileHoldUpload for HoldUpload {
        fn upload<'a>(
            &'a self,
            _pdf: &'a std::path::Path,
            _template: &'a super::template::Template,
            _sidecar: &'a super::template::ReviewSidecar,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            let in_flight = self.in_flight.clone();
            let peak = self.peak.clone();
            let go = self.go.clone();
            Box::pin(async move {
                let now = in_flight.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                peak.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                while !go.load(std::sync::atomic::Ordering::SeqCst) {
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
                in_flight.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
                Ok(())
            })
        }
    }

    #[tokio::test]
    async fn filehold_uploads_four_at_a_time() {
        let root = scratch("filehold-limit");
        let processed = root.join("processed");
        let archive = root.join("archive");
        for name in ["a.PDF", "b.PDF", "c.PDF", "d.PDF", "e.PDF"] {
            write_pair(&processed, name, &invoice_sidecar(false));
        }
        let in_flight = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let peak = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let go = std::sync::Arc::new(AtomicBool::new(false));
        let upload = HoldUpload {
            in_flight: in_flight.clone(),
            peak: peak.clone(),
            go: go.clone(),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let exceptions = root.join("exceptions");
        let send = super::send_processed_with(
            &processed,
            &exceptions,
            &archive,
            &templates,
            &upload,
            clock(1_700_000_000),
        );
        tokio::pin!(send);
        let mut released = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            tokio::select! {
                _ = &mut send => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(20)) => {
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "uploads did not overlap"
                    );
                    if !released && in_flight.load(std::sync::atomic::Ordering::SeqCst) >= 4 {
                        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                        assert_eq!(in_flight.load(std::sync::atomic::Ordering::SeqCst), 4);
                        assert_eq!(peak.load(std::sync::atomic::Ordering::SeqCst), 4);
                        go.store(true, std::sync::atomic::Ordering::SeqCst);
                        released = true;
                    }
                }
            }
        }
        assert!(released);
        assert_eq!(peak.load(std::sync::atomic::Ordering::SeqCst), 4);
        for name in ["a.PDF", "b.PDF", "c.PDF", "d.PDF", "e.PDF"] {
            assert!(archive.join(name).exists(), "{name} was not archived");
            assert!(!processed.join(name).exists(), "{name} stayed in processed");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    struct GatedFailUpload {
        hold: String,
        release: std::sync::Arc<AtomicBool>,
        calls: std::sync::Mutex<Vec<String>>,
    }

    impl super::FileHoldUpload for GatedFailUpload {
        fn upload<'a>(
            &'a self,
            pdf: &'a std::path::Path,
            _template: &'a super::template::Template,
            _sidecar: &'a super::template::ReviewSidecar,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            let name = pdf
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .to_string();
            self.calls.lock().expect("calls").push(name.clone());
            let hold = self.hold.clone();
            let release = self.release.clone();
            Box::pin(async move {
                if name == hold {
                    while !release.load(std::sync::atomic::Ordering::SeqCst) {
                        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                    }
                    Err("Metadata field 'Work Area' does not have the choice 'Sales (SAL)'".into())
                } else {
                    Ok(())
                }
            })
        }
    }

    #[tokio::test]
    async fn filehold_refusal_does_not_block_the_queue() {
        let root = scratch("filehold-refuse");
        let processed = root.join("processed");
        let archive = root.join("archive");
        for name in ["a-fail.PDF", "b-ready.PDF", "c-ready.PDF"] {
            write_pair(&processed, name, &invoice_sidecar(false));
        }
        let release = std::sync::Arc::new(AtomicBool::new(false));
        let upload = GatedFailUpload {
            hold: "a-fail.PDF".into(),
            release: release.clone(),
            calls: std::sync::Mutex::new(Vec::new()),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let exceptions = root.join("exceptions");
        let now = clock(1_700_000_000);
        let send =
            super::send_processed_with(&processed, &exceptions, &archive, &templates, &upload, now);
        tokio::pin!(send);
        let mut saw_later = false;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            tokio::select! {
                _ = &mut send => break,
                _ = tokio::time::sleep(std::time::Duration::from_millis(20)) => {
                    assert!(
                        tokio::time::Instant::now() < deadline,
                        "later documents waited for the failing upload"
                    );
                    let calls = upload.calls.lock().expect("calls").clone();
                    if !saw_later
                        && calls.iter().any(|name| name == "b-ready.PDF")
                        && calls.iter().any(|name| name == "c-ready.PDF")
                    {
                        assert!(
                            !release.load(std::sync::atomic::Ordering::SeqCst),
                            "the failing upload finished before later documents started"
                        );
                        saw_later = true;
                        release.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                }
            }
        }
        assert!(
            saw_later,
            "later documents did not start while the refusal was in flight"
        );
        assert!(archive.join("b-ready.PDF").exists());
        assert!(archive.join("c-ready.PDF").exists());
        assert!(processed.join("a-fail.PDF").exists());
        assert!(!archive.join("a-fail.PDF").exists());
        let saved = read_sidecar(&processed.join("a-fail.json"));
        assert_eq!(saved.filehold_attempts, 1);
        assert!(!saved.filehold_failed);
        assert_eq!(
            saved.filehold_error.as_deref(),
            Some("Metadata field 'Work Area' does not have the choice 'Sales (SAL)'")
        );
        let next =
            super::template::parse_iso8601_utc(saved.filehold_next_retry_at.as_deref().unwrap())
                .unwrap();
        assert_eq!(next, now + std::time::Duration::from_secs(10));

        let calls_after = upload.calls.lock().expect("calls").len();
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        assert_eq!(upload.calls.lock().expect("calls").len(), calls_after);
        assert_eq!(
            read_sidecar(&processed.join("a-fail.json")).filehold_attempts,
            1
        );

        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now + std::time::Duration::from_secs(10),
        )
        .await;
        assert_eq!(
            read_sidecar(&processed.join("a-fail.json")).filehold_attempts,
            2
        );
        assert!(processed.join("a-fail.PDF").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_processed_pdf_is_posted_and_then_moved_to_archive() {
        let root = scratch("posted");
        let processed = root.join("processed");
        let archive = root.join("archive");
        write_pair(&processed, "BAYFORD-500560.PDF", &invoice_sidecar(false));
        let upload = ScriptedUpload {
            results: std::sync::Mutex::new(vec![Ok(())]),
            calls: std::sync::Mutex::new(0),
        };
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &[load_template("Accounts_AccountsAP.json")],
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 1);
        assert!(!processed.join("BAYFORD-500560.PDF").exists());
        assert!(!processed.join("BAYFORD-500560.json").exists());
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        assert!(archive.join("BAYFORD-500560.json").exists());
        let saved: super::template::ReviewSidecar =
            serde_json::from_slice(&std::fs::read(archive.join("BAYFORD-500560.json")).unwrap())
                .unwrap();
        assert!(saved.filehold_sent);
        assert!(saved.filehold_error.is_none());
        assert_eq!(
            super::template::parse_iso8601_utc(saved.archived_at.as_deref().unwrap()).unwrap(),
            clock(1_700_000_000)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_failed_upload_stays_in_processed_and_retries() {
        let root = scratch("retry");
        let processed = root.join("processed");
        let archive = root.join("archive");
        write_pair(&processed, "BAYFORD-500560.PDF", &invoice_sidecar(false));
        let upload = ScriptedUpload {
            results: std::sync::Mutex::new(vec![
                Err("FileHold upload timed out".into()),
                Err("FileHold upload failed (HTTP 500)".into()),
            ]),
            calls: std::sync::Mutex::new(0),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let start = clock(1_700_000_000);
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            start,
        )
        .await;
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            start + std::time::Duration::from_secs(10),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 2);
        assert!(processed.join("BAYFORD-500560.PDF").exists());
        assert!(!archive.join("BAYFORD-500560.PDF").exists());
        let saved: super::template::ReviewSidecar =
            serde_json::from_slice(&std::fs::read(processed.join("BAYFORD-500560.json")).unwrap())
                .unwrap();
        assert!(!saved.filehold_sent);
        assert!(!saved.filehold_failed);
        assert_eq!(saved.filehold_attempts, 2);
        assert_eq!(
            saved.filehold_error.as_deref(),
            Some("FileHold upload timed out")
        );
        let next =
            super::template::parse_iso8601_utc(saved.filehold_next_retry_at.as_deref().unwrap())
                .unwrap();
        assert_eq!(next, start + std::time::Duration::from_secs(70));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn an_accepted_pdf_is_moved_without_posting_again() {
        let root = scratch("sent");
        let processed = root.join("processed");
        let archive = root.join("archive");
        write_pair(&processed, "BAYFORD-500560.PDF", &invoice_sidecar(true));
        let upload = ScriptedUpload {
            results: std::sync::Mutex::new(vec![Err("should not post".into())]),
            calls: std::sync::Mutex::new(0),
        };
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &[load_template("Accounts_AccountsAP.json")],
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 0);
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        assert!(archive.join("BAYFORD-500560.json").exists());
        assert!(!processed.join("BAYFORD-500560.PDF").exists());
        assert!(!processed.join("BAYFORD-500560.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_template_without_filehold_stays_in_processed() {
        let root = scratch("local");
        let processed = root.join("processed");
        let archive = root.join("archive");
        let mut sidecar = invoice_sidecar(false);
        sidecar.template_id = Some("staff-form".into());
        write_pair(&processed, "form.pdf", &sidecar);
        let upload = ScriptedUpload {
            results: std::sync::Mutex::new(vec![Err("should not post".into())]),
            calls: std::sync::Mutex::new(0),
        };
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &[load_template("example.json")],
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 0);
        assert!(processed.join("form.pdf").exists());
        assert!(!archive.join("form.pdf").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn archive_files_older_than_ten_days_are_deleted() {
        let root = scratch("purge");
        let archive = root.join("archive");
        let old_pdf = archive.join("old.pdf");
        let old_json = archive.join("old.json");
        let fresh = archive.join("fresh.pdf");
        let old_csv = archive.join("old.csv");
        std::fs::write(&old_pdf, b"%PDF-1.4\n").unwrap();
        std::fs::write(&old_json, b"{}\n").unwrap();
        std::fs::write(&old_csv, b"row\n").unwrap();
        std::fs::write(&fresh, b"%PDF-1.4\n").unwrap();
        std::fs::create_dir(archive.join("keep-dir")).unwrap();
        let now = std::time::SystemTime::now();
        let old = now - std::time::Duration::from_secs(10 * 24 * 60 * 60 + 60);
        std::fs::File::open(&old_pdf)
            .unwrap()
            .set_modified(old)
            .unwrap();
        std::fs::File::open(&old_json)
            .unwrap()
            .set_modified(old)
            .unwrap();
        super::purge_archive(&archive, now).await;
        assert!(!old_pdf.exists());
        assert!(!old_json.exists());
        assert!(!old_csv.exists());
        assert!(fresh.exists());
        assert!(archive.join("keep-dir").is_dir());

        let kept_pdf = archive.join("kept.pdf");
        let kept_json = archive.join("kept.json");
        let kept_csv = archive.join("kept.csv");
        std::fs::write(&kept_pdf, b"%PDF-1.4\n").unwrap();
        std::fs::write(&kept_csv, b"row\n").unwrap();
        let mut kept = invoice_sidecar(true);
        kept.archived_at = Some(super::template::system_time_to_iso8601(now));
        std::fs::write(&kept_json, serde_json::to_vec_pretty(&kept).unwrap()).unwrap();
        for path in [&kept_pdf, &kept_json, &kept_csv] {
            std::fs::File::open(path)
                .unwrap()
                .set_modified(old)
                .unwrap();
        }
        let stale_pdf = archive.join("stale.pdf");
        let stale_json = archive.join("stale.json");
        std::fs::write(&stale_pdf, b"%PDF-1.4\n").unwrap();
        let mut stale = invoice_sidecar(true);
        stale.archived_at = Some(super::template::system_time_to_iso8601(old));
        std::fs::write(&stale_json, serde_json::to_vec_pretty(&stale).unwrap()).unwrap();
        std::fs::File::open(&stale_pdf)
            .unwrap()
            .set_modified(old)
            .unwrap();
        std::fs::File::open(&stale_json)
            .unwrap()
            .set_modified(old)
            .unwrap();

        super::purge_archive(&archive, now).await;
        assert!(kept_pdf.exists());
        assert!(kept_json.exists());
        assert!(kept_csv.exists());
        assert!(!stale_pdf.exists());
        assert!(!stale_json.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    struct NamedUpload {
        fail: String,
        calls: std::sync::Mutex<Vec<String>>,
    }

    impl super::FileHoldUpload for NamedUpload {
        fn upload<'a>(
            &'a self,
            pdf: &'a std::path::Path,
            _template: &'a super::template::Template,
            _sidecar: &'a super::template::ReviewSidecar,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            let name = pdf
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("")
                .to_string();
            self.calls.lock().expect("calls").push(name.clone());
            let fail = self.fail.clone();
            Box::pin(async move {
                if name == fail {
                    Err("FileHold upload failed (HTTP 500)".into())
                } else {
                    Ok(())
                }
            })
        }
    }

    struct CountingUpload {
        fail_times: u32,
        calls: std::sync::Mutex<u32>,
    }

    impl super::FileHoldUpload for CountingUpload {
        fn upload<'a>(
            &'a self,
            _pdf: &'a std::path::Path,
            _template: &'a super::template::Template,
            _sidecar: &'a super::template::ReviewSidecar,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>>
        {
            let mut calls = self.calls.lock().expect("calls");
            *calls += 1;
            let failed = *calls <= self.fail_times;
            Box::pin(async move {
                if failed {
                    Err("FileHold upload failed (HTTP 500)".into())
                } else {
                    Ok(())
                }
            })
        }
    }

    #[tokio::test]
    async fn backoff_skips_a_waiting_file_and_still_uploads_the_ready_one() {
        let root = scratch("backoff");
        let processed = root.join("processed");
        let archive = root.join("archive");
        let now = clock(1_700_000_000);
        let mut waiting = invoice_sidecar(false);
        waiting.filehold_attempts = 1;
        waiting.filehold_error = Some("FileHold upload failed (HTTP 500)".into());
        waiting.filehold_next_retry_at = Some(super::template::system_time_to_iso8601(
            now + std::time::Duration::from_secs(10),
        ));
        write_pair(&processed, "a-waiting.PDF", &waiting);
        write_pair(&processed, "b-ready.PDF", &invoice_sidecar(false));
        let upload = NamedUpload {
            fail: "a-waiting.PDF".into(),
            calls: std::sync::Mutex::new(Vec::new()),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        assert_eq!(upload.calls.lock().unwrap().as_slice(), ["b-ready.PDF"]);
        assert!(processed.join("a-waiting.PDF").exists());
        assert!(archive.join("b-ready.PDF").exists());
        let still = read_sidecar(&processed.join("a-waiting.json"));
        assert_eq!(still.filehold_attempts, 1);

        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now + std::time::Duration::from_secs(10),
        )
        .await;
        assert_eq!(
            upload.calls.lock().unwrap().as_slice(),
            ["b-ready.PDF", "a-waiting.PDF"]
        );
        assert!(processed.join("a-waiting.PDF").exists());
        assert_eq!(
            read_sidecar(&processed.join("a-waiting.json")).filehold_attempts,
            2
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn the_retry_cap_pauses_automatic_uploads() {
        let root = scratch("cap");
        let processed = root.join("processed");
        let archive = root.join("archive");
        write_pair(&processed, "BAYFORD-500560.PDF", &invoice_sidecar(false));
        let upload = CountingUpload {
            fail_times: 100,
            calls: std::sync::Mutex::new(0),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let start = clock(1_700_000_000);
        assert_eq!(
            super::template::parse_iso8601_utc(&super::template::system_time_to_iso8601(start)),
            Some(start)
        );
        let delays = [10_u64, 60, 300, 1_800];
        let mut now = start;
        for (index, delay) in delays.iter().enumerate() {
            super::send_processed_with(
                &processed,
                &root.join("exceptions"),
                &archive,
                &templates,
                &upload,
                now,
            )
            .await;
            let saved = read_sidecar(&processed.join("BAYFORD-500560.json"));
            assert_eq!(saved.filehold_attempts, (index as u32) + 1);
            assert!(!saved.filehold_failed);
            assert_eq!(
                saved.filehold_error.as_deref(),
                Some("FileHold upload failed (HTTP 500)")
            );
            let next = super::template::parse_iso8601_utc(
                saved.filehold_next_retry_at.as_deref().unwrap(),
            )
            .unwrap();
            assert_eq!(next, now + std::time::Duration::from_secs(*delay));
            now = next;
        }
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        let paused = read_sidecar(&processed.join("BAYFORD-500560.json"));
        assert_eq!(paused.filehold_attempts, 5);
        assert!(paused.filehold_failed);
        assert!(paused.filehold_next_retry_at.is_none());
        assert_eq!(*upload.calls.lock().unwrap(), 5);
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now + std::time::Duration::from_secs(86_400),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 5);
        assert!(processed.join("BAYFORD-500560.PDF").exists());
        assert!(!archive.join("BAYFORD-500560.PDF").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn clearing_retry_fields_resumes_the_next_upload() {
        let root = scratch("manual");
        let processed = root.join("processed");
        let archive = root.join("archive");
        let mut paused = invoice_sidecar(false);
        paused.filehold_attempts = 5;
        paused.filehold_failed = true;
        paused.filehold_error = Some("FileHold upload failed (HTTP 500)".into());
        write_pair(&processed, "BAYFORD-500560.PDF", &paused);
        let upload = CountingUpload {
            fail_times: 0,
            calls: std::sync::Mutex::new(0),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let now = clock(1_700_000_000);
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 0);
        assert!(processed.join("BAYFORD-500560.PDF").exists());

        let mut cleared = read_sidecar(&processed.join("BAYFORD-500560.json"));
        cleared.filehold_attempts = 0;
        cleared.filehold_next_retry_at = None;
        cleared.filehold_failed = false;
        cleared.filehold_error = None;
        let json = serde_json::to_vec_pretty(&cleared).unwrap();
        std::fs::write(processed.join("BAYFORD-500560.json"), json).unwrap();

        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 1);
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        let saved = read_sidecar(&archive.join("BAYFORD-500560.json"));
        assert!(saved.filehold_sent);
        assert_eq!(saved.filehold_attempts, 0);
        assert!(!saved.filehold_failed);
        assert!(saved.filehold_error.is_none());
        assert!(saved.filehold_next_retry_at.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn an_old_sidecar_without_retry_fields_still_uploads() {
        let root = scratch("legacy");
        let processed = root.join("processed");
        let archive = root.join("archive");
        std::fs::write(processed.join("BAYFORD-500560.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(
            processed.join("BAYFORD-500560.json"),
            br#"{
  "template_id": "AccountsAP",
  "status": "approved",
  "ocr_preview": "",
  "fields": {
    "vendor": { "value": "BAYFORD", "confidence": 1.0 },
    "order": { "value": "500560", "confidence": 1.0 }
  },
  "overall_confidence": 1.0,
  "source_file": "scan.pdf",
  "processed_at": "2026-12-01T00:00:00.000Z",
  "extraction_method": "text-layer",
  "ocr_boxes": []
}
"#,
        )
        .unwrap();
        let upload = CountingUpload {
            fail_times: 0,
            calls: std::sync::Mutex::new(0),
        };
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &[load_template("Accounts_AccountsAP.json")],
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 1);
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        let saved = read_sidecar(&archive.join("BAYFORD-500560.json"));
        assert!(saved.filehold_sent);
        assert_eq!(saved.filehold_attempts, 0);
        assert!(!saved.filehold_failed);
        assert!(saved.filehold_next_retry_at.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_sent_sidecar_moves_to_archive_even_when_retry_fields_say_wait() {
        let root = scratch("sent-retry");
        let processed = root.join("processed");
        let archive = root.join("archive");
        let mut sidecar = invoice_sidecar(true);
        sidecar.filehold_attempts = 5;
        sidecar.filehold_failed = true;
        sidecar.filehold_error = Some("FileHold upload failed (HTTP 500)".into());
        sidecar.filehold_next_retry_at = Some("2999-01-01T00:00:00.000Z".into());
        write_pair(&processed, "BAYFORD-500560.PDF", &sidecar);
        let upload = CountingUpload {
            fail_times: 100,
            calls: std::sync::Mutex::new(0),
        };
        super::send_processed_with(
            &processed,
            &root.join("exceptions"),
            &archive,
            &[load_template("Accounts_AccountsAP.json")],
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 0);
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        assert!(archive.join("BAYFORD-500560.json").exists());
        assert!(!processed.join("BAYFORD-500560.PDF").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn an_invalid_sidecar_moves_to_exceptions_and_is_not_uploaded() {
        let root = scratch("bad-sidecar");
        let processed = root.join("processed");
        let exceptions = root.join("exceptions");
        let archive = root.join("archive");
        std::fs::write(processed.join("EMPTY-1.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(processed.join("EMPTY-1.json"), b"").unwrap();
        std::fs::write(processed.join("MISSING-2.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(processed.join("BROKEN-3.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(processed.join("BROKEN-3.json"), b"{").unwrap();
        std::fs::write(exceptions.join("TAKEN-4.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(processed.join("TAKEN-4.PDF"), b"%PDF-1.4\n").unwrap();
        std::fs::write(processed.join("TAKEN-4.json"), b"").unwrap();
        write_pair(&processed, "BAYFORD-500560.PDF", &invoice_sidecar(false));
        let upload = CountingUpload {
            fail_times: 0,
            calls: std::sync::Mutex::new(0),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        super::send_processed_with(
            &processed,
            &exceptions,
            &archive,
            &templates,
            &upload,
            clock(1_700_000_000),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 1);
        for name in [
            "EMPTY-1.PDF",
            "EMPTY-1.json",
            "MISSING-2.PDF",
            "BROKEN-3.PDF",
            "BROKEN-3.json",
        ] {
            assert!(!processed.join(name).exists(), "{name} stayed in processed");
            assert!(exceptions.join(name).exists(), "{name} was not moved");
        }
        assert!(!exceptions.join("MISSING-2.json").exists());
        assert_eq!(std::fs::read(exceptions.join("EMPTY-1.json")).unwrap(), b"");
        assert_eq!(
            std::fs::read(exceptions.join("BROKEN-3.json")).unwrap(),
            b"{"
        );
        assert!(processed.join("TAKEN-4.PDF").exists());
        assert!(processed.join("TAKEN-4.json").exists());
        assert!(archive.join("BAYFORD-500560.PDF").exists());
        super::send_processed_with(
            &processed,
            &exceptions,
            &archive,
            &templates,
            &upload,
            clock(1_700_000_100),
        )
        .await;
        assert_eq!(*upload.calls.lock().unwrap(), 1);
        assert!(processed.join("TAKEN-4.PDF").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn force_filehold_uploads_the_selected_pdf_and_moves_the_pair_to_archive() {
        let root = scratch("force");
        let processed = root.join("processed");
        let other = root.join("department");
        let archive = root.join("archive");
        let exceptions = root.join("exceptions");
        std::fs::create_dir_all(&other).unwrap();
        let config = root.join("config.json");
        std::fs::write(&config, b"{\"filehold_api\":false,\"note\":\"keep\"}\n").unwrap();
        let mut paused = invoice_sidecar(false);
        paused.filehold_attempts = 5;
        paused.filehold_failed = true;
        paused.filehold_error = Some("FileHold upload failed (HTTP 500)".into());
        write_pair(&processed, "keep-me.PDF", &invoice_sidecar(false));
        write_pair(&processed, "paused.PDF", &paused);
        std::fs::write(processed.join("paused.csv"), b"paused-row\n").unwrap();
        write_pair(&other, "dept.PDF", &invoice_sidecar(false));
        let upload = NamedUpload {
            fail: "keep-me.PDF".into(),
            calls: std::sync::Mutex::new(Vec::new()),
        };
        let templates = [load_template("Accounts_AccountsAP.json")];
        let places = vec![
            super::OutboundPlace {
                dir: processed.clone(),
                exceptions: exceptions.clone(),
            },
            super::OutboundPlace {
                dir: other.clone(),
                exceptions: exceptions.clone(),
            },
        ];
        let now = clock(1_700_000_000);
        let report = super::force_filehold_files(
            &[
                "paused.PDF".into(),
                "dept.PDF".into(),
                "keep-me.PDF".into(),
                "../secret.PDF".into(),
                "paused.PDF".into(),
                "missing.PDF".into(),
            ],
            &places,
            &archive,
            &templates,
            &upload,
            now,
        )
        .await;
        assert_eq!(
            report.sent,
            ["paused.PDF".to_string(), "dept.PDF".to_string()]
        );
        assert_eq!(report.failed.len(), 3);
        assert_eq!(report.failed[0].file, "keep-me.PDF");
        assert_eq!(report.failed[1].file, "../secret.PDF");
        assert_eq!(report.failed[1].error, "Document not found");
        assert_eq!(report.failed[2].file, "missing.PDF");
        assert_eq!(
            upload.calls.lock().unwrap().as_slice(),
            ["paused.PDF", "dept.PDF", "keep-me.PDF"]
        );
        assert!(archive.join("paused.PDF").is_file());
        assert!(archive.join("paused.json").is_file());
        assert_eq!(
            std::fs::read(archive.join("paused.csv")).unwrap(),
            b"paused-row\n"
        );
        assert!(!processed.join("paused.PDF").exists());
        assert!(!processed.join("paused.json").exists());
        assert!(!processed.join("paused.csv").exists());
        let saved = read_sidecar(&archive.join("paused.json"));
        assert!(saved.filehold_sent);
        assert!(!saved.filehold_failed);
        assert!(archive.join("dept.PDF").is_file());
        assert!(archive.join("dept.json").is_file());
        assert!(processed.join("keep-me.PDF").is_file());
        assert!(processed.join("keep-me.json").is_file());
        assert_eq!(
            std::fs::read(&config).unwrap(),
            b"{\"filehold_api\":false,\"note\":\"keep\"}\n"
        );
        assert!(!super::force_pdf_name("nested/file.PDF"));
        assert!(super::force_pdf_name("dept.PDF"));
        let json = super::force_report_json(&report);
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed["sent"][0], "paused.PDF");
        assert_eq!(parsed["failed"][1]["error"], "Document not found");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn forced_template_file_selects_that_template() {
        let root = scratch("force-template");
        let pdf = root.join("page.pdf");
        std::fs::write(&pdf, b"%PDF").unwrap();
        std::fs::write(pdf.with_extension("force"), b" swp \n").unwrap();
        let templates: Vec<super::template::Template> = vec![serde_json::from_str(
            r#"{
                "id": "swp",
                "name": "SWP",
                "classification": { "keywords": ["SWPD"] },
                "fields": [],
                "output": { "type": "file" },
                "confidence_threshold": 0.5
            }"#,
        )
        .unwrap()];
        let forced = super::take_forced_template(&pdf, &templates).expect("swp");
        assert_eq!(forced.id, "swp");
        assert!(!pdf.with_extension("force").exists());

        std::fs::write(pdf.with_extension("force"), b"missing").unwrap();
        assert!(super::take_forced_template(&pdf, &templates).is_none());
        assert!(!pdf.with_extension("force").exists());

        std::fs::write(pdf.with_extension("force"), b"../swp").unwrap();
        assert!(super::take_forced_template(&pdf, &templates).is_none());
        assert!(super::forced_template_id("Production_jobcard"));
        assert!(super::forced_template_id("hr-trainingplan"));
        assert!(!super::forced_template_id(""));
        assert!(!super::forced_template_id("has space"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn forced_template_is_added_when_the_route_omits_it() {
        let root = scratch("force-route");
        let pdf = root.join("page.pdf");
        std::fs::write(&pdf, b"%PDF").unwrap();
        std::fs::write(pdf.with_extension("force"), b"swp\n").unwrap();
        let swp: super::template::Template = serde_json::from_str(
            r#"{
                "id": "swp",
                "name": "SWP",
                "enabled": false,
                "enabled_fallback": false,
                "classification": { "keywords": ["SWPD"] },
                "fields": [],
                "output": { "type": "file" },
                "confidence_threshold": 0.5
            }"#,
        )
        .unwrap();
        let accounts: super::template::Template = serde_json::from_str(
            r#"{
                "id": "AccountsAP",
                "name": "Accounts",
                "classification": { "keywords": ["Invoice"] },
                "fields": [],
                "output": { "type": "file" },
                "confidence_threshold": 0.5
            }"#,
        )
        .unwrap();
        let chosen = super::templates_for_pdf(&pdf, std::slice::from_ref(&accounts), &[accounts.clone(), swp.clone()]);
        assert_eq!(chosen.len(), 2);
        assert_eq!(chosen[1].id, "swp");
        assert!(pdf.with_extension("force").exists());

        let already = super::templates_for_pdf(&pdf, &[swp.clone()], &[swp.clone()]);
        assert_eq!(already.len(), 1);

        std::fs::write(pdf.with_extension("force"), b"../swp").unwrap();
        let ignored = super::templates_for_pdf(&pdf, std::slice::from_ref(&accounts), &[accounts.clone(), swp]);
        assert_eq!(ignored.len(), 1);
        assert_eq!(ignored[0].id, "AccountsAP");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn force_filehold_marker_is_the_command_name() {
        assert_eq!(super::FORCE_FILEHOLD_MARKER, *b"force-filehold");
    }

    #[test]
    fn outbound_places_skip_archive_buckets() {
        let root = scratch("places");
        let processed = root.join("processed");
        let parent = root.join("OutPut");
        let hr = parent.join("HR");
        let archive = parent.join("-Archive");
        let hidden = parent.join(".hidden");
        std::fs::create_dir_all(&hr).unwrap();
        std::fs::create_dir_all(&archive).unwrap();
        std::fs::create_dir_all(&hidden).unwrap();
        let routes = vec![super::template::IntakeRoute {
            intake: root.join("intake"),
            review: root.join("review"),
            exceptions: root.join("exceptions"),
            outbound: hr.clone(),
            template_indexes: vec![],
        }];
        let places = super::outbound_places(&processed, &root.join("exceptions"), &routes);
        let dirs: Vec<_> = places.iter().map(|place| place.dir.clone()).collect();
        assert!(dirs.contains(&processed));
        assert!(dirs.contains(&hr));
        assert!(!dirs.iter().any(|dir| dir == &archive || dir == &hidden));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn filehold_paths_are_the_mount_only() {
        assert!(super::is_filehold_path(std::path::Path::new(
            "/mnt/fh/OutPut/-Archive"
        )));
        assert!(super::is_filehold_path(std::path::Path::new("/mnt/fh")));
        assert!(!super::is_filehold_path(std::path::Path::new(
            "/mnt/fh-other/file.pdf"
        )));
        assert!(!super::is_filehold_path(std::path::Path::new(
            "/mnt/k_drive/Temp/TM-Scan/archive"
        )));
    }

    #[test]
    fn the_lowest_free_suffix_is_shared_by_pdf_json_and_csv() {
        let root = scratch("clash-names");
        let dir = root.join("archive");
        let name = std::ffi::OsStr::new("17998158.pdf");
        assert_eq!(
            super::lowest_free_paired_name(&dir, name).unwrap(),
            "17998158.pdf"
        );
        std::fs::write(dir.join("17998158.pdf"), b"pdf").unwrap();
        assert_eq!(
            super::lowest_free_paired_name(&dir, name).unwrap(),
            "17998158-1.pdf"
        );
        std::fs::write(dir.join("17998158-1.json"), b"{}\n").unwrap();
        assert_eq!(
            super::lowest_free_paired_name(&dir, name).unwrap(),
            "17998158-2.pdf"
        );
        std::fs::remove_file(dir.join("17998158-1.json")).unwrap();
        std::fs::write(dir.join("17998158-2.pdf"), b"pdf").unwrap();
        assert_eq!(
            super::lowest_free_paired_name(&dir, name).unwrap(),
            "17998158-1.pdf"
        );
        std::fs::write(dir.join("17998158-1.csv"), b"row\n").unwrap();
        assert_eq!(
            super::lowest_free_paired_name(&dir, name).unwrap(),
            "17998158-3.pdf"
        );
        std::fs::write(dir.join("File.PDF"), b"pdf").unwrap();
        std::fs::write(dir.join("File.json"), b"{}\n").unwrap();
        assert_eq!(
            super::lowest_free_paired_name(&dir, std::ffi::OsStr::new("File.PDF")).unwrap(),
            "File-1.PDF"
        );
        assert_eq!(
            super::clash_free_file_name(&dir, name).unwrap(),
            "17998158.pdf"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn an_orphan_sidecar_is_removed_when_the_pdf_is_gone() {
        let root = scratch("orphan-sidecar");
        let dir = root.join("archive");
        let name = std::ffi::OsStr::new("17998158.pdf");
        std::fs::write(dir.join("17998158.json"), b"{}\n").unwrap();
        std::fs::write(dir.join("17998158.csv"), b"row\n").unwrap();
        super::release_orphan_companions(&dir, name);
        assert!(!dir.join("17998158.json").exists());
        assert!(!dir.join("17998158.csv").exists());

        std::fs::write(dir.join("17998158.pdf"), b"%PDF").unwrap();
        std::fs::write(dir.join("17998158.json"), b"{}\n").unwrap();
        super::release_orphan_companions(&dir, name);
        assert!(dir.join("17998158.pdf").exists());
        assert!(dir.join("17998158.json").exists());

        std::fs::write(dir.join("17998158-1.json"), b"{}\n").unwrap();
        super::release_orphan_companions(&dir, std::ffi::OsStr::new("17998158-1.pdf"));
        assert!(!dir.join("17998158-1.json").exists());
        assert!(dir.join("17998158.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn a_non_filehold_archive_refuses_an_existing_name() {
        let root = scratch("clash-keep");
        let processed = root.join("processed");
        let archive = root.join("archive");
        write_pair(&processed, "17998158.pdf", &invoice_sidecar(true));
        std::fs::write(archive.join("17998158.pdf"), b"keep").unwrap();
        let err = super::move_sent_pair(&processed.join("17998158.pdf"), &archive)
            .await
            .unwrap_err();
        assert!(err.contains("already in archive"));
        assert_eq!(
            std::fs::read(archive.join("17998158.pdf")).unwrap(),
            b"keep"
        );
        assert!(processed.join("17998158.pdf").exists());
        assert!(processed.join("17998158.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn scanner_lock_rejects_a_second_process_and_clears_when_the_holder_exits() {
        let dir = std::env::temp_dir().join(format!(
            "tm-scan-lock-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("tm-scan.lock");
        // A pid left by a dead process is not a lock.
        std::fs::write(&path, "1\n").unwrap();
        let held = super::scanner_lock::acquire(&path).unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap().trim(),
            std::process::id().to_string()
        );
        match super::scanner_lock::acquire(&path) {
            Err(super::scanner_lock::Error::Busy(busy)) => {
                assert_eq!(busy.pid, Some(std::process::id()));
            }
            Ok(_) => panic!("second scanner acquired the lock"),
            Err(super::scanner_lock::Error::Io(err)) => panic!("lock io error: {err}"),
        }
        assert_eq!(
            std::fs::read_to_string(&path).unwrap().trim(),
            std::process::id().to_string()
        );
        drop(held);
        let again = super::scanner_lock::acquire(&path).unwrap();
        drop(again);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
