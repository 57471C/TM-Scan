//! Document templates loaded from the configured templates directory.
//!
//! AccountsAP matches a `VENDOR-NUMBER` barcode first (letters, one hyphen,
//! digits). A leading or trailing punctuation mark on that token is ignored.
//! Only when no barcode is present does the `AccountsAP` keyword match.
//! Other templates match when the OCR text contains every classification
//! keyword, unless `classification.match` is `any`. Whitespace and case are
//! ignored. A template with `classification.position` of `top` looks only at
//! the first lines, so a later page cannot match it. If several templates
//! match, the higher `classification.priority` wins. At the same priority,
//! the one with the most keyword hits wins, and a tie keeps the earlier
//! template. If nothing matches, the SWP template still matches a bare
//! `SWPD` token, without the colon in its listed keyword.
//! A template is classified on its own intake when `enabled` is true, and on
//! the share intake when `enabled_fallback` is true. Both default to true.
//! An absolute outbound path is where that route's accepted PDFs wait for FileHold.
//! `merge` of `jobcard` or `sticker` combines pages that would otherwise be
//! saved as `name-1` and `name-2`. Absent, null, or any other value keeps that suffix.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Every `*.json` file in this directory is a template. It is not a config path.
pub const TEMPLATE_DIR: &str = "/mnt/fh/InPut/-Template";

#[derive(Debug, Deserialize, Clone)]
#[allow(dead_code)]
pub struct Template {
    pub id: String,
    pub name: String,
    pub classification: Classification,
    pub fields: Vec<Field>,
    pub output: Output,
    pub confidence_threshold: f64,
    #[serde(default)]
    pub filehold: FileHold,
    #[serde(default)]
    pub split: Option<String>,
    /// When true, always route to review even if confidence is high.
    /// Human verification is required before the document can be processed.
    #[serde(default)]
    pub require_review: bool,
    /// After OCR, delete an unmatched page with fewer than 20 non-whitespace characters.
    #[serde(default)]
    pub delete_blank_pages: bool,
    /// Page text that means the PDF is blank. A hit deletes it on this template's intake.
    /// Case and extra whitespace are ignored, including when the page also matches.
    #[serde(default)]
    pub blank_phrases: Vec<String>,
    /// Private intake, review, exceptions, and outbound. Absent templates use the share folders.
    #[serde(default)]
    pub paths: Option<TemplatePaths>,
    /// When true, this template is classified for its own intake folder.
    #[serde(default = "default_enabled")]
    pub enabled: bool,
    /// When true, this template is classified for the main fallback intake.
    #[serde(default = "default_enabled")]
    pub enabled_fallback: bool,
    /// `jobcard` or `sticker`. Absent and null keep the `-N` clash suffix.
    #[serde(default)]
    pub merge: Option<String>,
}

/// How a template combines pages that would otherwise clash on the file name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MergeKind {
    /// Two pages that share a job number become one PDF.
    Jobcard,
    /// A sticker starts a document. Later pages without a sticker are appended.
    Sticker,
}

/// `jobcard` and `sticker` are the only modes. Anything else leaves clash suffixes alone.
pub fn merge_kind(template: &Template) -> Option<MergeKind> {
    match template.merge.as_deref().map(str::trim) {
        Some(value) if value.eq_ignore_ascii_case("jobcard") => Some(MergeKind::Jobcard),
        Some(value) if value.eq_ignore_ascii_case("sticker") => Some(MergeKind::Sticker),
        _ => None,
    }
}

/// What to do with one page in a sticker run.
/// A sticker always starts a document. An unmatched page appends only while a
/// batch is already open. Anything else is filed on its own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StickerAction {
    Start,
    Append,
    Leave,
}

pub fn sticker_action(has_sticker: bool, matched: bool, batch_open: bool) -> StickerAction {
    if has_sticker {
        StickerAction::Start
    } else if !matched && batch_open {
        StickerAction::Append
    } else {
        StickerAction::Leave
    }
}

/// How two job-card pages become one PDF.
/// `first` is the page that arrived earlier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobcardPlan {
    /// The earlier page is the document. Drop the later page.
    KeepFirst,
    /// The later page is the document. Drop the earlier page.
    KeepSecond,
    /// Both pages are the no-drawing notice. Keep neither.
    KeepNone,
    /// Keep both. `first_then_second` is the page order in the PDF.
    Both { first_then_second: bool },
}

/// Pair two job-card pages. A blank phrase drops that page.
/// A form page is placed ahead of the other page. When both look alike, the
/// earlier page stays first.
pub fn plan_jobcard_merge(phrases: &[String], first: &str, second: &str) -> JobcardPlan {
    let drop_first = text_has_blank_phrase(phrases, first);
    let drop_second = text_has_blank_phrase(phrases, second);
    if drop_first && drop_second {
        return JobcardPlan::KeepNone;
    }
    if drop_first {
        return JobcardPlan::KeepSecond;
    }
    if drop_second {
        return JobcardPlan::KeepFirst;
    }
    let first_form = jobcard_text_is_form(first);
    let second_form = jobcard_text_is_form(second);
    let first_then_second = match (first_form, second_form) {
        (true, false) => true,
        (false, true) => false,
        _ => true,
    };
    JobcardPlan::Both { first_then_second }
}

/// True when the page reads as the job-card form rather than the drawing.
pub fn jobcard_text_is_form(text: &str) -> bool {
    let normalized = normalize(text);
    normalized.contains("receipted")
        || normalized.contains("job qty")
        || normalized.contains("process(machine)")
        || normalized.contains("pieces/length")
}

/// True when `text` contains one of the phrases. Case and extra whitespace are ignored.
pub fn text_has_blank_phrase(phrases: &[String], text: &str) -> bool {
    let haystack = normalize(text);
    phrases.iter().any(|phrase| {
        let phrase = normalize(phrase);
        !phrase.is_empty() && haystack.contains(&phrase)
    })
}

fn default_enabled() -> bool {
    true
}

#[derive(Debug, Deserialize, Clone)]
pub struct Classification {
    pub keywords: Vec<String>,
    /// `top` matches keywords in the first lines only. Absent means the whole document.
    #[serde(default)]
    pub position: Option<String>,
    /// `any` matches when one keyword is present. Absent means every keyword.
    #[serde(default, rename = "match")]
    pub match_mode: Option<String>,
    /// Higher values are tried ahead of a template with more keyword hits.
    #[serde(default)]
    pub priority: i32,
}

#[derive(Debug, Deserialize, Clone, Default)]
pub struct TemplatePaths {
    #[serde(default)]
    pub intake: String,
    #[serde(default)]
    pub review: String,
    #[serde(default)]
    pub exceptions: String,
    /// Accepted PDFs wait here for FileHold. Empty uses the share processed folder.
    #[serde(default)]
    pub outbound: String,
}

/// Absolute folders for a template that does not use the share intake.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoutedDirs {
    pub intake: PathBuf,
    pub review: PathBuf,
    pub exceptions: PathBuf,
    pub outbound: Option<PathBuf>,
}

impl Template {
    /// Intake, review, and exceptions must be absolute. A partial paths object stays on the share folders.
    pub fn routed_dirs(&self) -> Option<RoutedDirs> {
        let paths = self.paths.as_ref()?;
        Some(RoutedDirs {
            intake: absolute_dir(&paths.intake)?,
            review: absolute_dir(&paths.review)?,
            exceptions: absolute_dir(&paths.exceptions)?,
            outbound: absolute_dir(&paths.outbound),
        })
    }
}

fn absolute_dir(value: &str) -> Option<PathBuf> {
    let text = value.trim();
    if text.is_empty() || text.len() > 300 || text.chars().any(|ch| ch.is_control()) {
        return None;
    }
    let path = PathBuf::from(text);
    if !path.is_absolute() {
        return None;
    }
    if path
        .components()
        .any(|component| matches!(component, std::path::Component::ParentDir))
    {
        return None;
    }
    Some(path)
}

#[derive(Debug, Deserialize, Clone)]
pub struct Field {
    pub name: String,
    pub anchor: String,
    pub extract: String,
    #[allow(dead_code)]
    pub direction: String,
    pub required: bool,
    #[serde(default)]
    pub min_digits: Option<usize>,
    #[serde(default)]
    pub max_digits: Option<usize>,
    /// Second anchor used when the primary anchor has no in-range number.
    #[serde(default)]
    pub fallback: Option<String>,
    /// Image barcode that overrides this field when the payload is in range.
    /// Absent means the text or OCR extract is the only source.
    #[serde(default)]
    pub barcode: Option<FieldBarcode>,
}

/// Where to read an image barcode for one field.
/// `region` `bottom-right` is the JobCard barcode on a production job card.
/// The printed `label` records which mark that is. The decoder returns only the payload.
#[derive(Debug, Deserialize, Clone, PartialEq, Eq)]
pub struct FieldBarcode {
    pub region: String,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Deserialize, Clone, PartialEq)]
pub struct FileHoldField {
    pub name: String,
    #[serde(default)]
    pub value: String,
}

#[derive(Debug, Deserialize, Clone, Default, PartialEq)]
pub struct FileHold {
    #[serde(default, rename = "folderPath")]
    pub folder_path: String,
    #[serde(default, rename = "schemaName")]
    pub schema_name: String,
    #[serde(default, rename = "metadataFields")]
    pub metadata_fields: Vec<FileHoldField>,
}

#[derive(Debug, Deserialize, Clone)]
pub struct Output {
    #[serde(default, rename = "type")]
    #[allow(dead_code)]
    pub output_type: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub path: String,
    #[serde(default)]
    pub rename: Option<String>,
    /// One header row and one value row written beside the PDF. Absent means no CSV.
    #[serde(default)]
    pub csv: Option<CsvOutput>,
}

#[derive(Debug, Deserialize, Clone, Default)]
pub struct CsvOutput {
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub values: Vec<String>,
    /// Absent means `{PDFfilename}` is replaced with the PDF file name.
    #[serde(default = "csv_expand_filename_default")]
    pub expand_filename: bool,
}

fn csv_expand_filename_default() -> bool {
    true
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct ExtractedField {
    pub value: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct ReviewSidecar {
    pub template_id: Option<String>,
    pub status: String,
    pub ocr_preview: String,
    pub fields: BTreeMap<String, ExtractedField>,
    pub overall_confidence: f64,
    pub source_file: String,
    pub processed_at: String,
    pub extraction_method: String,
    #[serde(default)]
    pub ocr_boxes: Vec<crate::ocr::OcrBox>,
    /// Last FileHold send failure. The PDF stays in processed until a later poll succeeds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filehold_error: Option<String>,
    /// The upload was accepted. A later poll only retries the move into archive.
    #[serde(default, skip_serializing_if = "is_false")]
    pub filehold_sent: bool,
    /// Failed uploads since the file was created or a manual retry cleared the count.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub filehold_attempts: u32,
    /// Earliest UTC time the next upload may run. Absent when a retry can run now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub filehold_next_retry_at: Option<String>,
    /// Automatic retries are paused until a manual retry clears this flag.
    #[serde(default, skip_serializing_if = "is_false")]
    pub filehold_failed: bool,
    /// UTC time FileHold accepted the upload. The 10-day purge reads this
    /// instead of opening the archived file to change its modified time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

impl ReviewSidecar {
    pub fn unmatched(
        ocr_preview: String,
        source_file: &str,
        extraction_method: &str,
        ocr_boxes: Vec<crate::ocr::OcrBox>,
    ) -> Self {
        Self {
            template_id: None,
            status: "unmatched".to_string(),
            ocr_preview,
            fields: BTreeMap::new(),
            overall_confidence: 0.0,
            source_file: source_file.to_string(),
            processed_at: processed_at_now(),
            extraction_method: extraction_method.to_string(),
            ocr_boxes,
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        }
    }

    pub fn from_template(
        template: &Template,
        text: &str,
        ocr_preview: String,
        source_file: &str,
        extraction_method: &str,
        ocr_boxes: Vec<crate::ocr::OcrBox>,
    ) -> Self {
        let mut fields = extract_fields(template, text, &ocr_boxes);
        if let Some(token) = first_word_numbers(text, &ocr_boxes) {
            apply_word_numbers_fields(template, &mut fields, &token);
        }
        let incomplete = template.fields.iter().any(|field| {
            field.required
                && fields
                    .get(&field.name)
                    .map(field_is_missing)
                    .unwrap_or(true)
        });
        let overall_confidence = average_confidence(&fields);
        let sidecar = Self {
            template_id: Some(template.id.clone()),
            status: if incomplete {
                "matched_incomplete"
            } else {
                "matched"
            }
            .to_string(),
            ocr_preview,
            fields,
            overall_confidence,
            source_file: source_file.to_string(),
            processed_at: processed_at_now(),
            extraction_method: extraction_method.to_string(),
            ocr_boxes,
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        };
        sidecar
    }
}

fn processed_at_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_iso8601_utc(now.as_secs(), now.subsec_millis())
}

fn format_iso8601_utc(unix_secs: u64, millis: u32) -> String {
    let days = (unix_secs / 86_400) as i64;
    let tod = unix_secs % 86_400;
    let (year, month, day) = civil_from_days(days);
    let hour = tod / 3_600;
    let minute = (tod % 3_600) / 60;
    let second = tod % 60;
    let millis = millis.min(999);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub(crate) fn system_time_to_iso8601(time: SystemTime) -> String {
    let elapsed = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    format_iso8601_utc(elapsed.as_secs(), elapsed.subsec_millis())
}

/// `YYYY-MM-DDTHH:MM:SSZ` or the same form with 1–3 fractional digits.
/// A value this cannot read does not block the next upload.
pub(crate) fn parse_iso8601_utc(value: &str) -> Option<SystemTime> {
    let body = value.trim().strip_suffix('Z')?;
    let (date, time) = body.split_once('T')?;
    let mut dates = date.split('-');
    let year: i64 = dates.next()?.parse().ok()?;
    let month: u32 = dates.next()?.parse().ok()?;
    let day: u32 = dates.next()?.parse().ok()?;
    if dates.next().is_some() {
        return None;
    }
    let (clock, fraction) = match time.split_once('.') {
        Some((clock, fraction)) => (clock, Some(fraction)),
        None => (time, None),
    };
    let mut clocks = clock.split(':');
    let hour: u32 = clocks.next()?.parse().ok()?;
    let minute: u32 = clocks.next()?.parse().ok()?;
    let second: u32 = clocks.next()?.parse().ok()?;
    if clocks.next().is_some() || hour > 23 || minute > 59 || second > 59 {
        return None;
    }
    let millis = match fraction {
        None => 0,
        Some(raw) => {
            if raw.is_empty() || raw.len() > 3 || !raw.chars().all(|ch| ch.is_ascii_digit()) {
                return None;
            }
            let padded = format!("{raw:0<3}");
            padded.parse::<u32>().ok()?
        }
    };
    let days = days_from_civil(year, month, day)?;
    if days < 0 {
        return None;
    }
    let secs = (days as u64)
        .checked_mul(86_400)?
        .checked_add(u64::from(hour) * 3_600)?
        .checked_add(u64::from(minute) * 60)?
        .checked_add(u64::from(second))?;
    Some(UNIX_EPOCH + Duration::from_secs(secs) + Duration::from_millis(u64::from(millis)))
}

fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
            if leap {
                29
            } else {
                28
            }
        }
        _ => return None,
    };
    if day == 0 || day > max_day {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + u64::from(doy);
    Some(era * 146_097 + doe as i64 - 719_468)
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    (year, month as u32, day as u32)
}

fn today_parts() -> (i64, u32, u32) {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let days = (now.as_secs() / 86_400) as i64;
    civil_from_days(days)
}

fn today_ddmmyyyy() -> String {
    let (year, month, day) = today_parts();
    format!("{day:02}/{month:02}/{year:04}")
}

/// Today's UTC date as `yyyymmdd`. Stock Update List and Stock Cycle Count renames use this.
/// `{yyyymmdd}` on every other template is still the SWP sticker date.
fn today_yyyymmdd() -> String {
    let (year, month, day) = today_parts();
    format!("{year:04}{month:02}{day:02}")
}

/// Today's UTC date as `dd-MM-yyyy`. AccountsAP FileDate uses this, not the sticker.
fn today_dd_mm_yyyy() -> String {
    let (year, month, day) = today_parts();
    format!("{day:02}-{month:02}-{year:04}")
}

/// Today's UTC date as `ddmmyy`. The training plan rename uses this, not the sticker.
fn today_ddmmyy() -> String {
    let (year, month, day) = today_parts();
    format!("{day:02}{month:02}{:02}", year.rem_euclid(100))
}

pub fn extract_fields(
    template: &Template,
    text: &str,
    boxes: &[crate::ocr::OcrBox],
) -> BTreeMap<String, ExtractedField> {
    let mut fields = BTreeMap::new();
    for field in &template.fields {
        fields.insert(field.name.clone(), extract_field(field, text, boxes));
    }
    fields
}

fn extract_field(field: &Field, text: &str, boxes: &[crate::ocr::OcrBox]) -> ExtractedField {
    if field.extract == "employee_label" {
        return noted_value(extract_employee_label(field, text));
    }
    // The form prints the job number under a small label. Punctuation-glued
    // OCR ("Job'Number", "Jop;Number") still counts as that label.
    if field.name == "job_number" && field.extract == "numerals" {
        return noted_value(extract_job_number(field, text, boxes));
    }
    let value = extract_from_anchor(field, text, boxes, &field.anchor);
    if !value.is_empty() {
        return noted_value(value);
    }
    if let Some(fallback) = field
        .fallback
        .as_deref()
        .map(str::trim)
        .filter(|anchor| !anchor.is_empty())
    {
        let value = extract_from_anchor(field, text, boxes, fallback);
        if !value.is_empty() {
            return noted_value(value);
        }
    }
    noted_value(String::new())
}

fn extract_from_anchor(
    field: &Field,
    text: &str,
    boxes: &[crate::ocr::OcrBox],
    anchor: &str,
) -> String {
    let Some(after) = find_anchor_end(text, anchor) else {
        return String::new();
    };
    match field.extract.as_str() {
        "numerals" if is_doc_id_anchor(anchor) => {
            extract_doc_id_number(text, after, field.min_digits, field.max_digits)
        }
        "numerals" => extract_numerals(text, after, field.min_digits, field.max_digits),
        "numerals_next_line" => extract_staff_id(text, after, field.min_digits, field.max_digits),
        "label_vendor" => extract_label_vendor(text, after, boxes),
        "label_order" => extract_label_order(text, after, boxes),
        "next_line" => extract_next_line(text, after),
        "alphanumeric" => extract_alphanumeric_token(text, anchor),
        _ => extract_rest_of_line(text, after),
    }
}

/// The next letter, digit, hyphen, or underscore token after a whole-word anchor.
/// `Code:` does not match the end of `Barcode:`.
fn extract_alphanumeric_token(text: &str, anchor: &str) -> String {
    let Some(after) = find_anchor_end_at_boundary(text, anchor) else {
        return String::new();
    };
    let rest = text[after..].trim_start_matches(|ch: char| {
        ch.is_whitespace() || (ch.is_ascii_punctuation() && ch != '-' && ch != '_')
    });
    let token: String = rest.chars().take_while(|ch| is_part_char(*ch)).collect();
    if token.is_empty() || token.chars().count() > 40 {
        return String::new();
    }
    if token.chars().any(|ch| ch.is_ascii_alphanumeric()) {
        token
    } else {
        String::new()
    }
}

fn stock_rename_uses_today(sidecar: &ReviewSidecar) -> bool {
    matches!(
        sidecar.template_id.as_deref(),
        Some("Production_stockupdate") | Some("Production_stockcycle")
    )
}

fn noted_value(value: String) -> ExtractedField {
    let confidence = if value.trim().is_empty() { 0.0 } else { 1.0 };
    ExtractedField {
        value: if value.is_empty() { None } else { Some(value) },
        confidence,
    }
}

fn extract_label_vendor(text: &str, after: usize, boxes: &[crate::ocr::OcrBox]) -> String {
    find_label_token(text, after, boxes)
        .map(|tok| tok.split('-').next().unwrap_or("").to_string())
        .unwrap_or_default()
}

fn extract_label_order(text: &str, after: usize, boxes: &[crate::ocr::OcrBox]) -> String {
    find_label_token(text, after, boxes)
        .and_then(|tok| tok.split('-').nth(1).map(|s| s.to_string()))
        .unwrap_or_default()
}

/// Vendor and order come from the barcode even when the AccountsAP anchor
/// text was not read. Other extracts are left as they are.
fn apply_word_numbers_fields(
    template: &Template,
    fields: &mut BTreeMap<String, ExtractedField>,
    token: &str,
) {
    let vendor = token.split('-').next().unwrap_or("").to_string();
    let order = token.split('-').nth(1).unwrap_or("").to_string();
    for field in &template.fields {
        let value = match field.extract.as_str() {
            "label_vendor" => vendor.clone(),
            "label_order" => order.clone(),
            _ => continue,
        };
        let confidence = if value.is_empty() { 0.0 } else { 1.0 };
        fields.insert(
            field.name.clone(),
            ExtractedField {
                value: if value.is_empty() { None } else { Some(value) },
                confidence,
            },
        );
    }
}

fn find_label_token(text: &str, after: usize, boxes: &[crate::ocr::OcrBox]) -> Option<String> {
    for b in boxes {
        if let Some(token) = word_numbers_token(&b.text) {
            return Some(token);
        }
    }
    let rest = &text[after..];
    for word in rest.split_whitespace() {
        if let Some(token) = word_numbers_token(word) {
            return Some(token);
        }
    }
    None
}

/// First barcode in the OCR boxes, otherwise the first barcode token in the text.
pub fn first_word_numbers(text: &str, boxes: &[crate::ocr::OcrBox]) -> Option<String> {
    for b in boxes {
        if let Some(token) = word_numbers_token(&b.text) {
            return Some(token);
        }
    }
    for word in text.split_whitespace() {
        if let Some(token) = word_numbers_token(word) {
            return Some(token);
        }
    }
    None
}

/// `VENDOR-NUMBER`, ignoring punctuation glued to either end by OCR.
fn word_numbers_token(raw: &str) -> Option<String> {
    let core = raw
        .trim()
        .trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
    if is_word_numbers(core) {
        Some(core.to_string())
    } else {
        None
    }
}

fn is_word_numbers(s: &str) -> bool {
    if let Some((left, right)) = s.split_once('-') {
        !left.is_empty()
            && left.chars().all(|c| c.is_ascii_alphabetic())
            && !right.is_empty()
            && right.chars().all(|c| c.is_ascii_digit())
    } else {
        false
    }
}

/// Full-page OCR matched SWP but left staff_id or doc_id empty.
pub fn swp_needs_sticker(template: &Template, sidecar: &ReviewSidecar) -> bool {
    template.id == "swp"
        && sidecar.extraction_method == crate::ocr::METHOD_OCR
        && ["staff_id", "doc_id"]
            .into_iter()
            .any(|name| named_field_missing(&sidecar.fields, name))
}

fn named_field_missing(fields: &BTreeMap<String, ExtractedField>, name: &str) -> bool {
    fields.get(name).map(field_is_missing).unwrap_or(true)
}

/// Use sticker text for staff_id and doc_id only when the full page left them empty.
pub fn fill_missing_swp_fields(
    template: &Template,
    sidecar: &mut ReviewSidecar,
    sticker_text: &str,
) {
    if template.id != "swp" {
        return;
    }
    let mut filled = false;
    for name in ["staff_id", "doc_id"] {
        if !named_field_missing(&sidecar.fields, name) {
            continue;
        }
        let Some(field) = template.fields.iter().find(|field| field.name == name) else {
            continue;
        };
        let extracted = extract_field(field, sticker_text, &[]);
        if field_is_missing(&extracted) {
            continue;
        }
        sidecar.fields.insert(name.to_string(), extracted);
        filled = true;
    }
    if !filled {
        return;
    }
    let incomplete = template
        .fields
        .iter()
        .any(|field| field.required && named_field_missing(&sidecar.fields, &field.name));
    sidecar.status = if incomplete {
        "matched_incomplete"
    } else {
        "matched"
    }
    .to_string();
    sidecar.overall_confidence = average_confidence(&sidecar.fields);
}

/// True when a field asks for the bottom-right image barcode.
pub fn wants_bottom_right_barcode(template: &Template) -> bool {
    template.fields.iter().any(field_uses_bottom_right_barcode)
}

fn field_uses_bottom_right_barcode(field: &Field) -> bool {
    field
        .barcode
        .as_ref()
        .is_some_and(|barcode| barcode.region.trim().eq_ignore_ascii_case("bottom-right"))
}

/// Digits only, and inside the field's min and max length when those are set.
fn barcode_job_number(
    payload: &str,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> Option<String> {
    let text = payload.trim();
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let len = text.len();
    if min_digits.is_some_and(|min| len < min) || max_digits.is_some_and(|max| len > max) {
        return None;
    }
    Some(text.to_string())
}

/// Use the first bottom-right payload that looks like a job number.
/// Returns false when nothing qualifies, and the text extract stays as it was.
/// Call this before note fields such as part_code are added, so confidence
/// stays the average of the template fields.
pub fn apply_bottom_right_barcode(
    template: &Template,
    sidecar: &mut ReviewSidecar,
    payloads: &[String],
) -> bool {
    let mut applied = false;
    for field in &template.fields {
        if !field_uses_bottom_right_barcode(field) {
            continue;
        }
        let Some(value) = payloads
            .iter()
            .find_map(|payload| barcode_job_number(payload, field.min_digits, field.max_digits))
        else {
            continue;
        };
        sidecar
            .fields
            .insert(field.name.clone(), noted_value(value));
        applied = true;
    }
    if !applied {
        return false;
    }
    let incomplete = template
        .fields
        .iter()
        .any(|field| field.required && named_field_missing(&sidecar.fields, &field.name));
    sidecar.status = if incomplete {
        "matched_incomplete"
    } else {
        "matched"
    }
    .to_string();
    sidecar.overall_confidence = average_confidence(&sidecar.fields);
    true
}

/// Fill job_number from a rotated title block when the label extract and the
/// barcode both left it empty. The digits come from that strip only, so an
/// unrelated 8-digit number on the upright page is ignored. A 6–8 digit value
/// already taken from the label or the barcode stays.
pub fn fill_job_number_from_rotated_title(
    template: &Template,
    sidecar: &mut ReviewSidecar,
    rotated_text: &str,
) -> bool {
    if template.id != "Production_jobcard" {
        return false;
    }
    if !named_field_missing(&sidecar.fields, "job_number") {
        return false;
    }
    let Some(number) = first_eight_digit_run(rotated_text) else {
        return false;
    };
    sidecar
        .fields
        .insert("job_number".to_string(), noted_value(number));
    let incomplete = template
        .fields
        .iter()
        .any(|field| field.required && named_field_missing(&sidecar.fields, &field.name));
    sidecar.status = if incomplete {
        "matched_incomplete"
    } else {
        "matched"
    }
    .to_string();
    sidecar.overall_confidence = average_confidence(&sidecar.fields);
    true
}

/// Returns true if the document should auto-route to processed.
/// Returns false if require_review is set (human must approve first).
pub fn routes_to_processed(template: &Template, sidecar: &ReviewSidecar) -> bool {
    if template.require_review {
        return false;
    }
    sidecar.status == "matched" && sidecar.overall_confidence > template.confidence_threshold
}

/// `{today}` is today's UTC date as `dd/mm/yyyy`.
/// `{dd-Mm-yyyy}` is today's UTC date as `dd-MM-yyyy`. AccountsAP FileDate uses it.
/// `{ddmmyy}` is today's UTC date as six digits. The training plan rename uses it.
/// `{yyyymmdd}`, `{yyyy-mm-dd}`, `{ddmmyyyy}`, `{dd/mm/yyyy}`, and `{dd-mm-yyyy}` come from the SWP sticker (`swpd`).
/// Stock Update List and Stock Cycle Count use today's UTC date for `{yyyymmdd}`.
/// FileHold's date import reads a dashed day-month string as month-day, so SWP FileDate uses `{yyyy-mm-dd}`.
pub(crate) fn expand_output_value(value: &str, sidecar: &ReviewSidecar) -> String {
    let saved_pdf = "\u{1}PDFfilename\u{1}";
    let mut out = value.replace("{PDFfilename}", saved_pdf);
    if out.contains("{today}") {
        out = out.replace("{today}", &today_ddmmyyyy());
    }
    if out.contains("{dd-Mm-yyyy}") {
        out = out.replace("{dd-Mm-yyyy}", &today_dd_mm_yyyy());
    }
    if out.contains("{file_date}") {
        out = out.replace("{file_date}", &today_dd_mm_yyyy());
    }
    if out.contains("{ddmmyy}") {
        out = out.replace("{ddmmyy}", &today_ddmmyy());
    }
    if stock_rename_uses_today(sidecar) && out.contains("{yyyymmdd}") {
        out = out.replace("{yyyymmdd}", &today_yyyymmdd());
    }
    replace_swp_output_tokens(&mut out, sidecar);
    for (name, field) in &sidecar.fields {
        let placeholder = format!("{{{name}}}");
        if out.contains(&placeholder) {
            let val = field.value.as_deref().unwrap_or("");
            out = out.replace(&placeholder, val);
        }
    }
    out.replace(saved_pdf, "{PDFfilename}")
}

fn replace_swp_output_tokens(out: &mut String, sidecar: &ReviewSidecar) {
    let swpd = field_text(sidecar, "swpd");
    let dates = swpd.and_then(sticker_file_dates);
    if out.contains("{yyyymmdd}") {
        let iso = swpd.filter(|_| dates.is_some()).unwrap_or("");
        *out = out.replace("{yyyymmdd}", iso);
    }
    if out.contains("{ddmmyyyy}") {
        let compact = dates.as_ref().map(|pair| pair.0.as_str()).unwrap_or("");
        *out = out.replace("{ddmmyyyy}", compact);
    }
    if out.contains("{dd/mm/yyyy}") {
        let slashed = dates.as_ref().map(|pair| pair.1.as_str()).unwrap_or("");
        *out = out.replace("{dd/mm/yyyy}", slashed);
    }
    if out.contains("{dd-mm-yyyy}") {
        let dashed = dates.as_ref().map(|pair| pair.2.as_str()).unwrap_or("");
        *out = out.replace("{dd-mm-yyyy}", dashed);
    }
    if out.contains("{yyyy-mm-dd}") {
        let iso = swpd
            .filter(|_| dates.is_some())
            .map(|text| format!("{}-{}-{}", &text[0..4], &text[4..6], &text[6..8]))
            .unwrap_or_default();
        *out = out.replace("{yyyy-mm-dd}", &iso);
    }
    let stem = swp_filename_stem(sidecar);
    if out.contains("{filename}") {
        *out = out.replace("{filename}", stem.as_deref().unwrap_or(""));
    }
    if out.contains("{StaffID}") {
        let staff = field_text(sidecar, "StaffID")
            .or_else(|| field_text(sidecar, "staff_id"))
            .unwrap_or("");
        *out = out.replace("{StaffID}", staff);
    }
    for name in ["DocName", "EmployeeName", "WorkArea"] {
        let placeholder = format!("{{{name}}}");
        if out.contains(&placeholder) {
            let val = field_text(sidecar, name).unwrap_or("");
            *out = out.replace(&placeholder, val);
        }
    }
}

pub(crate) fn field_text<'a>(sidecar: &'a ReviewSidecar, name: &str) -> Option<&'a str> {
    sidecar
        .fields
        .get(name)
        .and_then(|field| field.value.as_deref())
        .map(str::trim)
        .filter(|value| !value.is_empty())
}

/// `swpd` is yyyymmdd from the sticker. The triple is `(ddmmyyyy, dd/mm/yyyy, dd-mm-yyyy)`.
pub(crate) fn sticker_file_dates(swpd: &str) -> Option<(String, String, String)> {
    let text = swpd.trim();
    if text.len() != 8 || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let year: i32 = text[0..4].parse().ok()?;
    let month: u32 = text[4..6].parse().ok()?;
    let day: u32 = text[6..8].parse().ok()?;
    if !is_calendar_date(year, month, day) {
        return None;
    }
    Some((
        format!("{day:02}{month:02}{year:04}"),
        format!("{day:02}/{month:02}/{year:04}"),
        format!("{day:02}-{month:02}-{year:04}"),
    ))
}

fn is_calendar_date(year: i32, month: u32, day: u32) -> bool {
    if !(1900..=2100).contains(&year) || day == 0 {
        return false;
    }
    let max = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => return false,
    };
    day <= max
}

fn is_leap_year(year: i32) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

pub(crate) fn is_swp_lookup_key(value: &str) -> bool {
    (1..=32).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// The review client rejects a PDF name that contains `..`.
pub(crate) fn sanitize_swp_doc_name(value: &str) -> Option<String> {
    let mut out = String::new();
    let mut prev_dot = false;
    for ch in value.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '{' | '}'
            )
        {
            prev_dot = false;
            continue;
        }
        if ch == '.' {
            if prev_dot {
                continue;
            }
            prev_dot = true;
        } else {
            prev_dot = false;
        }
        out.push(ch);
    }
    let out: String = out.chars().take(150).collect();
    let out = out.trim().trim_matches('.').trim().to_string();
    if out.is_empty() || out == "." || out == ".." {
        return None;
    }
    Some(out)
}

pub(crate) fn clean_swp_label(value: &str) -> Option<String> {
    let mut out = String::new();
    for ch in value.chars() {
        if ch.is_control() || ch == '{' || ch == '}' {
            continue;
        }
        out.push(ch);
    }
    let out: String = out.chars().take(200).collect();
    let out = out.trim().to_string();
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

pub(crate) fn swp_filename_stem(sidecar: &ReviewSidecar) -> Option<String> {
    let staff = field_text(sidecar, "StaffID").or_else(|| field_text(sidecar, "staff_id"))?;
    if !is_swp_lookup_key(staff) {
        return None;
    }
    let doc = sanitize_swp_doc_name(field_text(sidecar, "DocName")?)?;
    let swpd = field_text(sidecar, "swpd")?;
    if sticker_file_dates(swpd).is_none() {
        return None;
    }
    let stem = format!("{staff}-{doc}-{swpd}");
    if stem.len() > 236 || stem.contains("..") || stem.contains('/') || stem.contains('\\') {
        return None;
    }
    Some(stem)
}

pub(crate) fn swp_output_name_ready(sidecar: &ReviewSidecar) -> bool {
    swp_filename_stem(sidecar).is_some()
}

pub(crate) fn filehold_configured(template: &Template) -> bool {
    !template.filehold.folder_path.trim().is_empty()
        && !template.filehold.schema_name.trim().is_empty()
}

pub(crate) struct FileHoldParts {
    pub folder_path: String,
    pub schema_name: String,
    pub document_name: String,
    pub archive_name: String,
    pub metadata: Option<String>,
}

/// Expanded FileHold form values. `metadata` is only the template's
/// metadata fields, in that order, and is omitted when the list is empty.
/// A job card sends Jobcard Number and FileDate, plus Part Code when it has a
/// value. Stock Update List sends FileDate only. Stock Cycle Count sends Part
/// Code when it has a value, plus FileDate.
pub(crate) fn prepare_filehold(
    template: &Template,
    sidecar: &ReviewSidecar,
) -> Result<FileHoldParts, String> {
    if !filehold_configured(template) {
        return Err("FileHold upload is not configured".to_string());
    }
    let folder_path = expand_output_value(template.filehold.folder_path.trim(), sidecar);
    let schema_name = expand_output_value(template.filehold.schema_name.trim(), sidecar);
    if !usable_folder(&folder_path) {
        return Err("FileHold folder path is not ready".to_string());
    }
    if !usable_schema(&schema_name) {
        return Err("FileHold schema name is not ready".to_string());
    }
    let archive_name = planned_archive_name(template, sidecar)
        .ok_or_else(|| "FileHold document name is not ready".to_string())?;
    let document_name = strip_pdf_extension(&archive_name);
    if document_name.is_empty() {
        return Err("FileHold document name is not ready".to_string());
    }
    if template.id == "Production_jobcard" && field_text(sidecar, "part_code").is_none() {
        return Err("Part code is not ready".to_string());
    }
    let metadata = metadata_json(template, sidecar, &document_name);
    Ok(FileHoldParts {
        folder_path,
        schema_name,
        document_name,
        archive_name,
        metadata,
    })
}

pub(crate) fn planned_archive_name(template: &Template, sidecar: &ReviewSidecar) -> Option<String> {
    let pattern = template.output.rename.as_deref()?;
    if pattern.trim().is_empty() {
        return None;
    }
    if template.id == "swp" && !swp_output_name_ready(sidecar) {
        return None;
    }
    if pattern.contains("{StaffID}")
        && field_text(sidecar, "StaffID")
            .or_else(|| field_text(sidecar, "staff_id"))
            .is_none()
    {
        return None;
    }
    let new_name = expand_output_value(pattern, sidecar);
    if new_name.is_empty() || new_name == pattern || !usable_pdf_name(&new_name) {
        return None;
    }
    Some(new_name)
}

/// Header plus one data row. `{PDFfilename}` is the PDF's current file name
/// unless the template sets `expand_filename` to false.
/// Returns nothing when the template has no CSV, or the columns and values differ in length.
pub(crate) fn render_output_csv(
    template: &Template,
    sidecar: &ReviewSidecar,
    pdf_filename: &str,
) -> Option<String> {
    let csv = template.output.csv.as_ref()?;
    if csv.columns.is_empty() || csv.columns.len() != csv.values.len() {
        return None;
    }
    let mut lines = Vec::with_capacity(2);
    lines.push(
        csv.columns
            .iter()
            .map(|cell| csv_cell(cell))
            .collect::<Vec<_>>()
            .join(","),
    );
    let row = csv
        .values
        .iter()
        .map(|value| {
            csv_cell(&expand_csv_value(
                value,
                sidecar,
                pdf_filename,
                csv.expand_filename,
            ))
        })
        .collect::<Vec<_>>()
        .join(",");
    lines.push(row);
    Some(format!("{}\n", lines.join("\n")))
}

fn expand_csv_value(
    value: &str,
    sidecar: &ReviewSidecar,
    pdf_filename: &str,
    expand_filename: bool,
) -> String {
    if expand_filename {
        expand_output_value(&value.replace("{PDFfilename}", pdf_filename), sidecar)
    } else {
        expand_output_value(value, sidecar)
    }
}

fn csv_cell(value: &str) -> String {
    if value.contains('"') || value.contains(',') || value.contains('\n') || value.contains('\r') {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

fn strip_pdf_extension(name: &str) -> String {
    if name.len() > 4 && name[name.len() - 4..].eq_ignore_ascii_case(".pdf") {
        name[..name.len() - 4].to_string()
    } else {
        name.to_string()
    }
}

fn usable_pdf_name(name: &str) -> bool {
    name.len() <= 240
        && name.len() > 4
        && name.to_ascii_lowercase().ends_with(".pdf")
        && name.trim() == name
        && !name.contains('{')
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && !name.chars().any(|ch| ch.is_control())
}

fn usable_folder(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 300
        && value.trim() == value
        && !value.contains('{')
        && !value.contains('}')
        && !value.contains('\\')
        && !value.contains("..")
        && !value.chars().any(|ch| ch.is_control())
}

fn usable_schema(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value.trim() == value
        && !value.contains('/')
        && !value.contains('\\')
        && !value.contains('{')
        && !value.contains('}')
        && !value.chars().any(|ch| ch.is_control())
}

enum MetaJsonValue {
    Text(String),
    Number(u64),
}

/// Whole-digit staff ids become a JSON integer. Leading zeros are not kept.
fn employee_number(value: &str) -> Option<u64> {
    let text = value.trim();
    if text.is_empty() || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

fn is_production_template(template: &Template) -> bool {
    matches!(
        template.id.as_str(),
        "Production_jobcard" | "Production_stockupdate" | "Production_stockcycle"
    )
}

/// ScanProduction accepts Jobcard Number and FileDate, and Part Code when it
/// has a value. Document Name is not on the schema. BatchNo must be a number,
/// and an empty or unreplaced Part Code is rejected, so those are left out.
/// Stock Update List sends FileDate only. Stock Cycle Count sends Part Code
/// when it has a value, plus FileDate, and never a job card number.
fn production_metadata_pairs(
    template: &Template,
    sidecar: &ReviewSidecar,
) -> Vec<(String, MetaJsonValue)> {
    if template.id == "Production_stockupdate" {
        return vec![(
            "FileDate".to_string(),
            MetaJsonValue::Text(today_dd_mm_yyyy()),
        )];
    }
    if template.id == "Production_stockcycle" {
        let mut pairs = Vec::new();
        if let Some(part_code) = field_text(sidecar, "part_code") {
            pairs.push((
                "Part Code".to_string(),
                MetaJsonValue::Text(part_code.to_string()),
            ));
        }
        pairs.push((
            "FileDate".to_string(),
            MetaJsonValue::Text(today_dd_mm_yyyy()),
        ));
        return pairs;
    }
    let mut pairs = vec![(
        "Jobcard Number".to_string(),
        MetaJsonValue::Text(field_text(sidecar, "job_number").unwrap_or("").to_string()),
    )];
    if let Some(part_code) = field_text(sidecar, "part_code") {
        pairs.push((
            "Part Code".to_string(),
            MetaJsonValue::Text(part_code.to_string()),
        ));
    }
    pairs.push((
        "FileDate".to_string(),
        MetaJsonValue::Text(today_dd_mm_yyyy()),
    ));
    pairs
}

fn metadata_json(
    template: &Template,
    sidecar: &ReviewSidecar,
    document_name: &str,
) -> Option<String> {
    if is_production_template(template) {
        return encode_metadata(&production_metadata_pairs(template, sidecar));
    }
    let mut pairs: Vec<(String, MetaJsonValue)> = Vec::new();
    let mut seen: BTreeMap<String, ()> = BTreeMap::new();
    for field in &template.filehold.metadata_fields {
        let name = field.name.as_str();
        if !usable_meta_name(name) || seen.contains_key(name) {
            continue;
        }
        let value = if field.value.trim() == "{filename}" {
            document_name.to_string()
        } else {
            expand_output_value(&field.value, sidecar)
        };
        seen.insert(name.to_string(), ());
        if name == "Employee Number" {
            if let Some(number) = employee_number(&value) {
                pairs.push((name.to_string(), MetaJsonValue::Number(number)));
            }
            continue;
        }
        pairs.push((name.to_string(), MetaJsonValue::Text(value)));
    }
    encode_metadata(&pairs)
}

fn encode_metadata(pairs: &[(String, MetaJsonValue)]) -> Option<String> {
    if pairs.is_empty() {
        return None;
    }
    let mut body = String::from("{");
    for (index, (name, value)) in pairs.iter().enumerate() {
        if index > 0 {
            body.push(',');
        }
        body.push_str(&serde_json::to_string(name).ok()?);
        body.push(':');
        match value {
            MetaJsonValue::Text(text) => body.push_str(&serde_json::to_string(text).ok()?),
            MetaJsonValue::Number(number) => body.push_str(&number.to_string()),
        }
    }
    body.push('}');
    Some(body)
}

fn usable_meta_name(name: &str) -> bool {
    !name.trim().is_empty() && !name.chars().any(|ch| ch.is_control())
}

/// API values are notes. They must not change match status or confidence.
pub(crate) fn apply_swp_lookup(
    sidecar: &mut ReviewSidecar,
    doc_name: Option<&str>,
    employee_name: Option<&str>,
    work_area: Option<&str>,
) {
    let status = sidecar.status.clone();
    let confidence = sidecar.overall_confidence;
    if let Some(name) = doc_name.and_then(sanitize_swp_doc_name) {
        put_note_field(sidecar, "DocName", name);
    }
    if let Some(name) = employee_name.and_then(clean_swp_label) {
        put_note_field(sidecar, "EmployeeName", name);
    }
    if let Some(area) = work_area.and_then(clean_swp_label) {
        put_note_field(sidecar, "WorkArea", area);
    }
    sidecar.status = status;
    sidecar.overall_confidence = confidence;
}

fn is_part_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '-' || ch == '_'
}

/// Part description from GetBoltBagParts. It is a note: status and confidence stay put.
pub(crate) fn apply_part_description(sidecar: &mut ReviewSidecar, description: Option<&str>) {
    let status = sidecar.status.clone();
    let confidence = sidecar.overall_confidence;
    if let Some(text) = description.and_then(clean_part_description) {
        put_note_field(sidecar, "part_description", text);
    } else {
        sidecar.fields.remove("part_description");
    }
    sidecar.status = status;
    sidecar.overall_confidence = confidence;
}

fn clean_part_description(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().count() > 200 || text.chars().any(|ch| ch.is_control()) {
        return None;
    }
    Some(text.to_string())
}

/// Part code from GetBoltBagParts. The value is required on a job card, so a
/// missing code changes `matched` to `matched_incomplete`. Confidence stays put.
pub(crate) fn apply_part_code(sidecar: &mut ReviewSidecar, part_code: Option<&str>) {
    let confidence = sidecar.overall_confidence;
    let value = part_code
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let present = value.is_some();
    sidecar.fields.insert(
        "part_code".to_string(),
        ExtractedField {
            value,
            confidence: if present { 1.0 } else { 0.0 },
        },
    );
    if sidecar.template_id.as_deref() == Some("Production_jobcard")
        && (sidecar.status == "matched" || sidecar.status == "matched_incomplete")
    {
        let ready = present && field_text(sidecar, "job_number").is_some();
        sidecar.status = if ready {
            "matched"
        } else {
            "matched_incomplete"
        }
        .to_string();
    }
    sidecar.overall_confidence = confidence;
}

fn put_note_field(sidecar: &mut ReviewSidecar, name: &str, value: String) {
    sidecar.fields.insert(
        name.to_string(),
        ExtractedField {
            value: Some(value),
            confidence: 1.0,
        },
    );
}

fn average_confidence(fields: &BTreeMap<String, ExtractedField>) -> f64 {
    if fields.is_empty() {
        return 0.0;
    }
    let total: f64 = fields.values().map(|field| field.confidence).sum();
    total / fields.len() as f64
}

fn field_is_missing(field: &ExtractedField) -> bool {
    match &field.value {
        None => true,
        Some(value) => value.trim().is_empty(),
    }
}

fn find_anchor_end(text: &str, anchor: &str) -> Option<usize> {
    find_anchor_end_inner(text, anchor, false)
}

/// Like `find_anchor_end`, but the anchor must start at a non-letter boundary.
fn find_anchor_end_at_boundary(text: &str, anchor: &str) -> Option<usize> {
    find_anchor_end_inner(text, anchor, true)
}

fn find_anchor_end_inner(text: &str, anchor: &str, word_start: bool) -> Option<usize> {
    let swpd = is_swpd_anchor(anchor);
    let pattern = if swpd {
        // The template anchor is "SWPD:". The colon is optional on the page.
        vec!['S', 'W', 'P', 'D']
    } else {
        anchor_pattern(anchor)
    };
    if pattern.is_empty() {
        return None;
    }
    let doc_id = is_doc_id_anchor(anchor);
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    (0..chars.len()).find_map(|start| {
        if word_start && start > 0 && chars[start - 1].1.is_ascii_alphanumeric() {
            return None;
        }
        let end = match_anchor_at(&chars, start, &pattern, doc_id)?;
        if swpd && !swpd_ends_at_boundary(text, end) {
            return None;
        }
        if swpd {
            Some(skip_optional_colon(text, end))
        } else {
            Some(end)
        }
    })
}

/// Date and staff anchors are stored as "SWPD:". Some pages print "SWPD" with no colon.
fn is_swpd_anchor(anchor: &str) -> bool {
    let compact: String = anchor
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(|ch| ch.to_lowercase())
        .collect();
    compact == "swpd" || compact == "swpd:"
}

fn swpd_ends_at_boundary(text: &str, end: usize) -> bool {
    match text[end..].chars().next() {
        Some(ch) if ch.is_ascii_alphanumeric() => false,
        _ => true,
    }
}

fn skip_optional_colon(text: &str, end: usize) -> usize {
    if text[end..].starts_with(':') {
        end + ':'.len_utf8()
    } else {
        end
    }
}

/// DocID, DoclD, DociD, and DocId are the same label. OCR swaps I and l.
fn is_doc_id_anchor(anchor: &str) -> bool {
    let compact: String = anchor
        .chars()
        .filter(|ch| !ch.is_whitespace())
        .flat_map(|ch| ch.to_lowercase())
        .collect();
    let chars: Vec<char> = compact.chars().collect();
    chars.len() == 5
        && chars[0] == 'd'
        && chars[1] == 'o'
        && chars[2] == 'c'
        && (chars[3] == 'i' || chars[3] == 'l')
        && chars[4] == 'd'
}

fn anchor_pattern(anchor: &str) -> Vec<char> {
    let mut pattern = Vec::new();
    for ch in anchor.trim().chars() {
        if ch.is_whitespace() {
            if pattern.last().copied() != Some(' ') {
                pattern.push(' ');
            }
        } else {
            pattern.push(ch);
        }
    }
    pattern
}

fn match_anchor_at(
    text: &[(usize, char)],
    start: usize,
    anchor: &[char],
    doc_id: bool,
) -> Option<usize> {
    let mut text_index = start;
    let mut anchor_index = 0;
    while anchor_index < anchor.len() {
        if anchor[anchor_index] == ' ' {
            if text_index >= text.len() || !text[text_index].1.is_whitespace() {
                return None;
            }
            while text_index < text.len() && text[text_index].1.is_whitespace() {
                text_index += 1;
            }
            anchor_index += 1;
            continue;
        }
        if text_index >= text.len()
            || !chars_eq_for_anchor(text[text_index].1, anchor[anchor_index], doc_id)
        {
            return None;
        }
        text_index += 1;
        anchor_index += 1;
    }
    let (byte, ch) = text[text_index - 1];
    Some(byte + ch.len_utf8())
}

fn chars_eq_for_anchor(left: char, right: char, doc_id: bool) -> bool {
    if chars_eq_ignore_case(left, right) {
        return true;
    }
    doc_id && is_i_or_l(left) && is_i_or_l(right)
}

fn is_i_or_l(ch: char) -> bool {
    matches!(ch.to_ascii_lowercase(), 'i' | 'l')
}

fn chars_eq_ignore_case(left: char, right: char) -> bool {
    if left == right || left.eq_ignore_ascii_case(&right) {
        return true;
    }
    let left: String = left.to_lowercase().collect();
    let right: String = right.to_lowercase().collect();
    left == right
}

/// Next 1–5 digit DocID on the anchor line, or on the line immediately after it.
fn extract_doc_id_number(
    text: &str,
    after: usize,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> String {
    let mut lines = text[after..].lines();
    let same = lines.next().unwrap_or("");
    if let Some(number) = first_bounded_number(same, min_digits, max_digits) {
        return number;
    }
    if let Some(next) = lines.next() {
        if let Some(number) = first_bounded_number(next, min_digits, max_digits) {
            return number;
        }
    }
    String::new()
}

/// Staff id printed in the Employee Label box, or after the header number.
/// The label is preferred: the same line, the next line, then the line before it.
/// The header is used only when the label has no in-range number. Its anchor is the
/// last word of the fallback (NUMBER). Digit groups split by spaces, such as "41 82",
/// are joined and kept only when the result is still inside the digit limits.
fn extract_employee_label(field: &Field, text: &str) -> String {
    if let Some(number) = number_near_label(text, &field.anchor, field.min_digits, field.max_digits)
    {
        return number;
    }
    let Some(fallback) = field
        .fallback
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return String::new();
    };
    let anchor = fallback.split_whitespace().last().unwrap_or(fallback);
    number_after_header(text, anchor, field.min_digits, field.max_digits).unwrap_or_default()
}

/// A bounded digit run on the label line, the next line, or the line immediately before it.
/// The same line includes a number printed before the words.
fn number_near_label(
    text: &str,
    anchor: &str,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> Option<String> {
    let after = find_anchor_end(text, anchor)?;
    let line_start = text[..after]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    let mut lines = text[line_start..].lines();
    let same = lines.next().unwrap_or("");
    if let Some(number) = first_bounded_number(same, min_digits, max_digits) {
        return Some(number);
    }
    let next = lines.next().unwrap_or("");
    if let Some(number) = first_bounded_number(next, min_digits, max_digits) {
        return Some(number);
    }
    if line_start == 0 {
        return None;
    }
    let previous_end = line_start - 1;
    let previous_start = text[..previous_end]
        .rfind('\n')
        .map(|index| index + 1)
        .unwrap_or(0);
    first_bounded_number(&text[previous_start..previous_end], min_digits, max_digits)
}

/// Digits after a whole-word header anchor, on that line or the next line.
/// A run split by spaces is one number. A joined length outside the limits is rejected,
/// including each of its pieces.
fn number_after_header(
    text: &str,
    anchor: &str,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> Option<String> {
    let after = find_word_end(text, anchor)?;
    let mut lines = text[after..].lines();
    let same = lines.next().unwrap_or("");
    if let Some(number) = header_line_number(same, min_digits, max_digits) {
        return Some(number);
    }
    let next = lines.next().unwrap_or("");
    header_line_number(next, min_digits, max_digits)
}

fn find_word_end(text: &str, word: &str) -> Option<usize> {
    let pattern = anchor_pattern(word);
    if pattern.is_empty() || pattern.contains(&' ') {
        return None;
    }
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    (0..chars.len()).find_map(|start| {
        let end = match_anchor_at(&chars, start, &pattern, false)?;
        let starts_ok = start == 0 || !chars[start - 1].1.is_ascii_alphanumeric();
        let ends_ok = match text[end..].chars().next() {
            Some(ch) if ch.is_ascii_alphanumeric() => false,
            _ => true,
        };
        if starts_ok && ends_ok {
            Some(end)
        } else {
            None
        }
    })
}

/// The first in-range number on a header line. Space-separated digit groups are one number.
fn header_line_number(
    line: &str,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let mut joined = String::new();
        loop {
            while index < chars.len() && chars[index].is_ascii_digit() {
                joined.push(chars[index]);
                index += 1;
            }
            let mut look = index;
            while look < chars.len() && chars[look].is_whitespace() {
                look += 1;
            }
            if look > index && look < chars.len() && chars[look].is_ascii_digit() {
                index = look;
                continue;
            }
            break;
        }
        let len = joined.chars().count();
        let long_enough = min_digits.map(|min| len >= min).unwrap_or(true);
        let short_enough = max_digits.map(|max| len <= max).unwrap_or(true);
        if long_enough && short_enough {
            return Some(joined);
        }
    }
    None
}

/// After SWPD:, skip the 8-digit date line, then take the next 3–4 digit number.
/// An empty or non-matching line still leaves the two lines after that.
fn extract_staff_id(
    text: &str,
    after: usize,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> String {
    let lines: Vec<&str> = text[after..].lines().collect();
    let date_on_same = lines
        .first()
        .is_some_and(|line| contains_digit_run(line, 8));
    let date_on_next = lines.get(1).is_some_and(|line| contains_digit_run(line, 8));
    let start = if date_on_same {
        1
    } else if date_on_next {
        2
    } else {
        1
    };
    for line in lines.iter().skip(start).take(3) {
        if let Some(number) = first_bounded_number(line, min_digits, max_digits) {
            return number;
        }
    }
    String::new()
}

fn contains_digit_run(line: &str, len: usize) -> bool {
    first_bounded_number(line, Some(len), Some(len)).is_some()
}

/// First digit run whose length is inside the template bounds. Longer and shorter runs are skipped.
fn first_bounded_number(
    line: &str,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> Option<String> {
    let chars: Vec<char> = line.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if !chars[index].is_ascii_digit() {
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && chars[index].is_ascii_digit() {
            index += 1;
        }
        let len = index - start;
        let long_enough = min_digits.map(|min| len >= min).unwrap_or(true);
        let short_enough = max_digits.map(|max| len <= max).unwrap_or(true);
        if long_enough && short_enough {
            return Some(chars[start..index].iter().collect());
        }
    }
    None
}

/// Job number on a production card.
///
/// The first attempt is the digits immediately to the right of Job Number,
/// JobNo, or the same words with punctuation between them. When that run is
/// missing or the wrong length, an 8-digit number on the next line is used,
/// then an 8-digit word in the cell under the label.
fn extract_job_number(field: &Field, text: &str, boxes: &[crate::ocr::OcrBox]) -> String {
    let ends = flexible_job_label_ends(text);
    for end in &ends {
        let immediate = extract_numerals(text, *end, field.min_digits, field.max_digits);
        if !immediate.is_empty() {
            return immediate;
        }
    }
    for end in &ends {
        if let Some(number) = eight_digits_on_next_line(text, *end) {
            return number;
        }
    }
    eight_digits_in_cell_below(boxes).unwrap_or_default()
}

/// Byte offsets just after each Job/Jop + Number/No label. "JobCard" is not a
/// number label; the barcode caption only classifies the page.
fn flexible_job_label_ends(text: &str) -> Vec<usize> {
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut ends = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        if let Some(next) = flexible_job_label_at(&chars, index) {
            ends.push(label_end_byte(text, &chars, next));
            index = next;
        } else {
            index += 1;
        }
    }
    ends
}

/// Char index just after a job-number label starting at `index`.
fn flexible_job_label_at(chars: &[(usize, char)], index: usize) -> Option<usize> {
    if !label_word_start(chars, index) {
        return None;
    }
    let left = if ascii_word_at(chars, index, "job") {
        "job"
    } else if ascii_word_at(chars, index, "jop") {
        "jop"
    } else {
        return None;
    };
    let mut cursor = index + left.len();
    while cursor < chars.len() && !chars[cursor].1.is_ascii_alphanumeric() {
        cursor += 1;
    }
    let right = if ascii_word_at(chars, cursor, "number") {
        "number"
    } else if left == "job" && ascii_word_at(chars, cursor, "no") {
        "no"
    } else {
        return None;
    };
    let end = cursor + right.len();
    if !label_word_end(chars, end) {
        return None;
    }
    Some(end)
}

fn label_word_start(chars: &[(usize, char)], index: usize) -> bool {
    index == 0 || !chars[index - 1].1.is_ascii_alphanumeric()
}

fn label_word_end(chars: &[(usize, char)], index: usize) -> bool {
    index >= chars.len() || !chars[index].1.is_ascii_alphanumeric()
}

fn ascii_word_at(chars: &[(usize, char)], index: usize, word: &str) -> bool {
    let word: Vec<char> = word.chars().collect();
    if index + word.len() > chars.len() {
        return false;
    }
    chars[index..index + word.len()]
        .iter()
        .zip(word.iter())
        .all(|((_, ch), expected)| ch.eq_ignore_ascii_case(expected))
}

fn label_end_byte(text: &str, chars: &[(usize, char)], next: usize) -> usize {
    if next >= chars.len() {
        text.len()
    } else {
        chars[next].0
    }
}

/// First 8-digit run on the next non-empty line. Later lines stay unread.
fn eight_digits_on_next_line(text: &str, after: usize) -> Option<String> {
    let mut lines = text[after..].lines();
    let _current = lines.next()?;
    for line in lines {
        if line.trim().is_empty() {
            continue;
        }
        return first_bounded_number(line, Some(8), Some(8));
    }
    None
}

/// 8-digit word in the cell under a Job Number / JobNo label box.
fn eight_digits_in_cell_below(boxes: &[crate::ocr::OcrBox]) -> Option<String> {
    let mut best: Option<(u32, String)> = None;
    for label in job_label_rects(boxes) {
        let Some((gap, number)) = closest_eight_below(boxes, &label) else {
            continue;
        };
        if best
            .as_ref()
            .map(|(best_gap, _)| gap < *best_gap)
            .unwrap_or(true)
        {
            best = Some((gap, number));
        }
    }
    best.map(|(_, number)| number)
}

struct LabelRect {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

fn job_label_rects(boxes: &[crate::ocr::OcrBox]) -> Vec<LabelRect> {
    let mut rects = Vec::new();
    for label in boxes {
        if is_combined_job_label(&alnum_key(&label.text)) {
            rects.push(rect_of(label));
        }
    }
    for right in boxes {
        let key = alnum_key(&right.text);
        if key != "number" && key != "no" {
            continue;
        }
        let Some(left) = boxes.iter().find(|left| {
            same_text_line(left, right) && left.x <= right.x && is_job_word(&alnum_key(&left.text))
        }) else {
            continue;
        };
        rects.push(union_rect(left, right));
    }
    rects
}

fn is_combined_job_label(key: &str) -> bool {
    key == "jobnumber" || key == "jopnumber" || key == "jobno"
}

fn is_job_word(key: &str) -> bool {
    key == "job" || key == "jop"
}

fn alnum_key(text: &str) -> String {
    text.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect()
}

fn rect_of(label: &crate::ocr::OcrBox) -> LabelRect {
    LabelRect {
        x: label.x,
        y: label.y,
        w: label.w,
        h: label.h,
    }
}

fn union_rect(left: &crate::ocr::OcrBox, right: &crate::ocr::OcrBox) -> LabelRect {
    let x = left.x.min(right.x);
    let y = left.y.min(right.y);
    let right_edge = (left.x + left.w).max(right.x + right.w);
    let bottom = (left.y + left.h).max(right.y + right.h);
    LabelRect {
        x,
        y,
        w: right_edge - x,
        h: bottom - y,
    }
}

fn same_text_line(left: &crate::ocr::OcrBox, right: &crate::ocr::OcrBox) -> bool {
    let top = left.y.max(right.y);
    let bottom = (left.y + left.h).min(right.y + right.h);
    if bottom <= top {
        return false;
    }
    let overlap = bottom - top;
    overlap * 2 >= left.h.min(right.h).max(1)
}

fn closest_eight_below(boxes: &[crate::ocr::OcrBox], label: &LabelRect) -> Option<(u32, String)> {
    let label_bottom = label.y.saturating_add(label.h);
    let max_top = label_bottom.saturating_add(label.h.saturating_mul(4).max(160));
    let mut best: Option<(u32, String)> = None;
    for candidate in boxes {
        let Some(number) = first_bounded_number(&candidate.text, Some(8), Some(8)) else {
            continue;
        };
        let center = candidate.y.saturating_add(candidate.h / 2);
        if center <= label_bottom || candidate.y > max_top {
            continue;
        }
        if !horizontally_near(label, candidate) {
            continue;
        }
        let gap = candidate.y.saturating_sub(label_bottom);
        if best
            .as_ref()
            .map(|(best_gap, _)| gap < *best_gap)
            .unwrap_or(true)
        {
            best = Some((gap, number));
        }
    }
    best
}

fn horizontally_near(label: &LabelRect, candidate: &crate::ocr::OcrBox) -> bool {
    let label_right = label.x.saturating_add(label.w);
    let box_right = candidate.x.saturating_add(candidate.w);
    if label.x < box_right && candidate.x < label_right {
        return true;
    }
    let slack = label.w.max(80);
    candidate
        .x
        .saturating_add(candidate.w)
        .saturating_add(slack)
        > label.x
        && candidate.x < label_right.saturating_add(slack)
}

fn extract_numerals(
    text: &str,
    after: usize,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> String {
    let mut chars = text[after..].chars().peekable();
    while let Some(ch) = chars.peek().copied() {
        if ch.is_whitespace() || ch.is_ascii_punctuation() {
            chars.next();
            continue;
        }
        break;
    }
    let digits: String = chars.take_while(|ch| ch.is_ascii_digit()).collect();
    let len = digits.len();
    if let Some(min) = min_digits {
        if len < min {
            return String::new();
        }
    }
    if let Some(max) = max_digits {
        if len > max {
            return String::new();
        }
    }
    digits
}

fn extract_next_line(text: &str, after: usize) -> String {
    let mut lines = text[after..].lines();
    let _rest_of_anchor_line = lines.next();
    for line in lines {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    String::new()
}

fn extract_rest_of_line(text: &str, after: usize) -> String {
    text[after..]
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

pub fn load_templates(dir: &Path) -> Result<Vec<Template>> {
    let mut paths = Vec::new();
    let entries = std::fs::read_dir(dir)
        .with_context(|| format!("Failed to read templates from {}", dir.display()))?;
    for entry in entries {
        let entry = entry
            .with_context(|| format!("Failed to read a templates entry in {}", dir.display()))?;
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) == Some("json") && path.is_file() {
            paths.push(path);
        }
    }
    paths.sort();

    let mut templates = Vec::with_capacity(paths.len());
    for path in &paths {
        templates.push(read_template(path)?);
    }

    let noun = if templates.len() == 1 {
        "template"
    } else {
        "templates"
    };
    tracing::info!("Loaded {} {} from {}", templates.len(), noun, dir.display());
    Ok(templates)
}

/// One intake directory and the templates classified against it.
/// The first route is the share intake. Later routes are private intakes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IntakeRoute {
    pub intake: PathBuf,
    pub review: PathBuf,
    pub exceptions: PathBuf,
    pub outbound: PathBuf,
    pub template_indexes: Vec<usize>,
}

/// The share intake classifies templates with `enabled_fallback`.
/// A private intake classifies templates that name it and have `enabled`.
/// `processed` is the outbound folder for the share route and for a private
/// route whose template does not name an absolute outbound path.
pub fn intake_routes(
    templates: &[Template],
    intake: &Path,
    review: &Path,
    exceptions: &Path,
    processed: &Path,
) -> Vec<IntakeRoute> {
    let shared = templates
        .iter()
        .enumerate()
        .filter(|(_, template)| template.enabled_fallback)
        .map(|(index, _)| index)
        .collect();
    let mut routes = vec![IntakeRoute {
        intake: intake.to_path_buf(),
        review: review.to_path_buf(),
        exceptions: exceptions.to_path_buf(),
        outbound: processed.to_path_buf(),
        template_indexes: shared,
    }];
    let mut seen = std::collections::BTreeSet::new();
    for template in templates {
        if !template.enabled {
            continue;
        }
        let Some(dirs) = template.routed_dirs() else {
            continue;
        };
        if dirs.intake == intake || !seen.insert(dirs.intake.clone()) {
            continue;
        }
        let template_indexes = templates
            .iter()
            .enumerate()
            .filter(|(_, candidate)| {
                candidate.enabled
                    && candidate
                        .routed_dirs()
                        .is_some_and(|candidate_dirs| candidate_dirs.intake == dirs.intake)
            })
            .map(|(index, _)| index)
            .collect();
        routes.push(IntakeRoute {
            intake: dirs.intake,
            review: dirs.review,
            exceptions: dirs.exceptions,
            outbound: dirs.outbound.unwrap_or_else(|| processed.to_path_buf()),
            template_indexes,
        });
    }
    routes
}

pub fn select_templates(templates: &[Template], indexes: &[usize]) -> Vec<Template> {
    indexes
        .iter()
        .filter_map(|index| templates.get(*index).cloned())
        .collect()
}

fn read_template(path: &Path) -> Result<Template> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("Failed to read template {}", path.display()))?;
    serde_json::from_str(&text)
        .with_context(|| format!("Failed to parse template {}", path.display()))
}

/// How [`classify`] chose the template. `barcode` is the AccountsAP
/// `VENDOR-NUMBER` token. `text` is a listed keyword or the bare SWPD fallback.
pub const VIA_BARCODE: &str = "barcode";
pub const VIA_TEXT: &str = "text";

/// Listed keywords win after a barcode has been ruled out.
/// `keyword` is the barcode token, the listed keyword text, or `SWPD` for the bare fallback.
/// `via` is [`VIA_BARCODE`] or [`VIA_TEXT`].
#[derive(Debug)]
pub struct Classified<'a> {
    pub template: &'a Template,
    pub keyword: String,
    pub via: &'static str,
}

/// Classify from an image barcode before keywords.
/// Only an 8-digit payload selects Production_jobcard. Other lengths stay
/// with the text extract, which still accepts 6–8 digits to the right of the label.
pub fn classify_jobcard_barcode<'a>(
    templates: &'a [Template],
    payloads: &[String],
) -> Option<Classified<'a>> {
    let template = templates
        .iter()
        .find(|template| template.id == "Production_jobcard")?;
    let job = payloads
        .iter()
        .find_map(|payload| eight_digit_job_number(payload))?;
    Some(Classified {
        template,
        keyword: job,
        via: VIA_BARCODE,
    })
}

fn eight_digit_job_number(payload: &str) -> Option<String> {
    let text = payload.trim();
    if text.len() == 8 && text.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(text.to_string())
    } else {
        None
    }
}

/// Classify a right-edge title block after it has been rotated upright.
/// A Job Number / JobCard label wins. Otherwise the first bounded 8-digit run does.
/// The upright page and the bottom-right barcode are not consulted here.
pub fn classify_jobcard_rotated<'a>(
    templates: &'a [Template],
    text: &str,
) -> Option<Classified<'a>> {
    let template = templates
        .iter()
        .find(|template| template.id == "Production_jobcard")?;
    if jobcard_label_in(text) {
        return Some(Classified {
            template,
            keyword: "Job Number".to_string(),
            via: VIA_TEXT,
        });
    }
    let job = first_eight_digit_run(text)?;
    Some(Classified {
        template,
        keyword: job,
        via: VIA_TEXT,
    })
}

/// First run of exactly eight digits. A longer digit run is not a match.
fn first_eight_digit_run(text: &str) -> Option<String> {
    first_bounded_number(text, Some(8), Some(8))
}

pub fn classify<'a>(
    templates: &'a [Template],
    text: &str,
    boxes: &[crate::ocr::OcrBox],
) -> Option<Classified<'a>> {
    if let Some(hit) = barcode_hit(templates, text, boxes) {
        return Some(hit);
    }
    if let Some(template) = find_match(templates, text) {
        return Some(Classified {
            template,
            keyword: template.classification.keywords.join(" "),
            via: VIA_TEXT,
        });
    }
    let template = templates.iter().find(|template| template.id == "swp")?;
    if !has_bare_swpd_token(text) {
        return None;
    }
    Some(Classified {
        template,
        keyword: "SWPD".to_string(),
        via: VIA_TEXT,
    })
}

fn barcode_hit<'a>(
    templates: &'a [Template],
    text: &str,
    boxes: &[crate::ocr::OcrBox],
) -> Option<Classified<'a>> {
    let template = templates
        .iter()
        .find(|template| template.id == "AccountsAP")?;
    let token = first_word_numbers(text, boxes)?;
    Some(Classified {
        template,
        keyword: token,
        via: VIA_BARCODE,
    })
}

fn has_bare_swpd_token(text: &str) -> bool {
    text.split_whitespace().any(is_bare_swpd_token)
}

fn is_bare_swpd_token(token: &str) -> bool {
    let compact: String = token
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect();
    compact == "swpd"
}

/// Lines of page text treated as the top of page 1. pdftotext joins pages without a break.
const TOP_LINE_COUNT: usize = 20;

pub fn find_match<'a>(templates: &'a [Template], text: &str) -> Option<&'a Template> {
    let haystack = normalize(text);
    let top = normalize(
        &text
            .lines()
            .take(TOP_LINE_COUNT)
            .collect::<Vec<_>>()
            .join("\n"),
    );
    let mut best: Option<(i32, usize, &'a Template)> = None;
    for template in templates {
        let Some(hits) = keyword_hits(template, &haystack, &top) else {
            continue;
        };
        let priority = template.classification.priority;
        match best {
            Some((best_priority, best_hits, _))
                if priority < best_priority || (priority == best_priority && hits <= best_hits) => {
            }
            _ => best = Some((priority, hits, template)),
        }
    }
    best.map(|(_, _, template)| template)
}

fn keyword_hits(template: &Template, haystack: &str, top: &str) -> Option<usize> {
    let source = if matches_at_top(template) {
        top
    } else {
        haystack
    };
    // Shop cards OCR the footer as JobCard, and drawings glue the title
    // ("Job'Number", "Jop;Number"). Any one label is enough. Word boundaries
    // keep "JobNotes" from matching Job No.
    if template.id == "Production_jobcard" {
        return if jobcard_label_in(source) {
            Some(1)
        } else {
            None
        };
    }
    let keywords: Vec<String> = template
        .classification
        .keywords
        .iter()
        .map(|keyword| normalize(keyword))
        .filter(|keyword| !keyword.is_empty())
        .collect();
    if keywords.is_empty() {
        return None;
    }
    let hits = keywords
        .iter()
        .filter(|keyword| source.contains(keyword.as_str()))
        .count();
    if matches_any_keyword(template) {
        if hits == 0 {
            None
        } else {
            Some(hits)
        }
    } else if hits == keywords.len() {
        Some(keywords.len())
    } else {
        None
    }
}

fn matches_any_keyword(template: &Template) -> bool {
    template
        .classification
        .match_mode
        .as_deref()
        .map(str::trim)
        .is_some_and(|mode| mode.eq_ignore_ascii_case("any"))
}

fn matches_at_top(template: &Template) -> bool {
    template
        .classification
        .position
        .as_deref()
        .map(str::trim)
        .is_some_and(|position| position.eq_ignore_ascii_case("top"))
}

fn normalize(text: &str) -> String {
    text.split_whitespace()
        .map(|part| part.to_lowercase())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Job Number, JobNo, Job No, JobCard, Job Card, and Jop Number.
/// Punctuation or nothing may sit between the two words.
fn jobcard_label_in(text: &str) -> bool {
    let lower = text.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    (0..chars.len()).any(|index| jobcard_label_at(&chars, index))
}

fn jobcard_label_at(chars: &[char], index: usize) -> bool {
    if index > 0 && chars[index - 1].is_ascii_alphanumeric() {
        return false;
    }
    let left = if chars_at(chars, index, "job") {
        "job"
    } else if chars_at(chars, index, "jop") {
        "jop"
    } else {
        return false;
    };
    let mut cursor = index + left.len();
    while cursor < chars.len() && !chars[cursor].is_ascii_alphanumeric() {
        cursor += 1;
    }
    let right = if left == "job" && chars_at(chars, cursor, "number") {
        "number"
    } else if left == "job" && chars_at(chars, cursor, "card") {
        "card"
    } else if left == "job" && chars_at(chars, cursor, "no") {
        "no"
    } else if left == "jop" && chars_at(chars, cursor, "number") {
        "number"
    } else {
        return false;
    };
    let end = cursor + right.len();
    end >= chars.len() || !chars[end].is_ascii_alphanumeric()
}

fn chars_at(chars: &[char], index: usize, word: &str) -> bool {
    let word: Vec<char> = word.chars().collect();
    index + word.len() <= chars.len() && chars[index..index + word.len()] == word[..]
}

/// A page shorter than this, counting only non-whitespace characters, is blank.
const BLANK_PAGE_MIN_CHARS: usize = 20;

/// True when this route should delete the PDF instead of filing an exception.
/// A listed blank phrase deletes the page, including when other text on it matches.
/// Otherwise every template in the slice must opt in. A template match, or a staff
/// id or vendor read from those templates, keeps a short page.
pub fn blank_page_should_delete(
    templates: &[Template],
    text: &str,
    boxes: &[crate::ocr::OcrBox],
    matched: bool,
) -> bool {
    if templates.is_empty() {
        return false;
    }
    if blank_phrase_present(templates, text) {
        return true;
    }
    if matched || !templates.iter().all(|template| template.delete_blank_pages) {
        return false;
    }
    if text.chars().filter(|ch| !ch.is_whitespace()).count() >= BLANK_PAGE_MIN_CHARS {
        return false;
    }
    if classify(templates, text, boxes).is_some() {
        return false;
    }
    !page_has_valid_staff_or_vendor(templates, text, boxes)
}

fn blank_phrase_present(templates: &[Template], text: &str) -> bool {
    templates
        .iter()
        .any(|template| text_has_blank_phrase(&template.blank_phrases, text))
}

fn page_has_valid_staff_or_vendor(
    templates: &[Template],
    text: &str,
    boxes: &[crate::ocr::OcrBox],
) -> bool {
    let vendor = barcode_vendor(text, boxes);
    for template in templates {
        if vendor.is_some() && has_vendor_field(template) {
            return true;
        }
        for field in &template.fields {
            if !is_staff_field(field) {
                continue;
            }
            if extracted_present(&extract_field(field, text, boxes)) {
                return true;
            }
            if staff_digit_token(text, field.min_digits, field.max_digits) {
                return true;
            }
        }
    }
    false
}

fn extracted_present(field: &ExtractedField) -> bool {
    field
        .value
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
}

fn has_vendor_field(template: &Template) -> bool {
    template
        .fields
        .iter()
        .any(|field| field.extract == "label_vendor" || field.name.eq_ignore_ascii_case("vendor"))
}

fn is_staff_field(field: &Field) -> bool {
    let name = field.name.trim();
    name.eq_ignore_ascii_case("staff_id") || name.eq_ignore_ascii_case("staffid")
}

/// Left side of a `VENDOR-NUMBER` barcode. Empty when the page has no barcode.
fn barcode_vendor(text: &str, boxes: &[crate::ocr::OcrBox]) -> Option<String> {
    let token = first_word_numbers(text, boxes)?;
    let vendor = token.split('-').next().unwrap_or("").trim();
    if vendor.is_empty() {
        None
    } else {
        Some(vendor.to_string())
    }
}

/// A whitespace-delimited digit run inside the staff field's length limits.
/// The template anchor is not required, so a short read that kept only the id stays.
fn staff_digit_token(text: &str, min_digits: Option<usize>, max_digits: Option<usize>) -> bool {
    text.split_whitespace().any(|token| {
        let core = token.trim_matches(|ch: char| !ch.is_ascii_alphanumeric());
        if core.is_empty() || !core.chars().all(|ch| ch.is_ascii_digit()) {
            return false;
        }
        let len = core.chars().count();
        min_digits.map(|min| len >= min).unwrap_or(true)
            && max_digits.map(|max| len <= max).unwrap_or(true)
    })
}

pub async fn write_review_sidecar(pdf_path: &Path, sidecar: &ReviewSidecar) -> Result<PathBuf> {
    let path = pdf_path.with_extension("json");
    let mut body = serde_json::to_vec_pretty(sidecar).context("Failed to encode sidecar")?;
    body.push(b'\n');
    tokio::fs::write(&path, &body)
        .await
        .with_context(|| format!("Failed to write sidecar {}", path.display()))?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn label_extracts_vendor_and_order() {
        let text = "AccountsAP\nbarcode junk\nCOLES-284326056 invoice number";
        let after = text.find("AccountsAP").unwrap() + "AccountsAP".len();
        assert_eq!(extract_label_vendor(text, after, &[]), "COLES");
        assert_eq!(extract_label_order(text, after, &[]), "284326056");
    }

    fn ocr_box(text: &str) -> crate::ocr::OcrBox {
        crate::ocr::OcrBox {
            text: text.into(),
            x: 10,
            y: 20,
            w: 80,
            h: 12,
            page: 1,
        }
    }

    #[test]
    fn label_reads_the_barcode_from_an_ocr_box() {
        let text = "AccountsAP\ninvoice only";
        let after = text.find("AccountsAP").unwrap() + "AccountsAP".len();
        let boxes = vec![ocr_box("not-a-label"), ocr_box("(COLES-284326056)")];
        assert_eq!(extract_label_vendor(text, after, &boxes), "COLES");
        assert_eq!(extract_label_order(text, after, &boxes), "284326056");

        let earlier = "COLES-111 AccountsAP\ninvoice";
        let after_earlier = earlier.find("AccountsAP").unwrap() + "AccountsAP".len();
        assert_eq!(extract_label_vendor(earlier, after_earlier, &[]), "");
        assert_eq!(extract_label_order(earlier, after_earlier, &[]), "");

        let mixed = "AccountsAP\nBAYFORD-500560";
        let after_mixed = mixed.find("AccountsAP").unwrap() + "AccountsAP".len();
        assert_eq!(
            extract_label_vendor(mixed, after_mixed, &[ocr_box("TREEHO-20261210")]),
            "TREEHO"
        );
        assert_eq!(
            extract_label_order(mixed, after_mixed, &[ocr_box("TREEHO-20261210")]),
            "20261210"
        );

        let template = accounts_fields_template();
        let sidecar = ReviewSidecar::from_template(
            &template,
            "invoice body",
            String::new(),
            "invoice.pdf",
            "ocr",
            vec![ocr_box("BAYFORD-500560")],
        );
        assert_eq!(sidecar.fields["vendor"].value.as_deref(), Some("BAYFORD"));
        assert_eq!(sidecar.fields["order"].value.as_deref(), Some("500560"));
        assert_eq!(sidecar.status, "matched");
        assert!(routes_to_processed(&template, &sidecar));
    }

    #[test]
    fn is_word_numbers_matches_label() {
        assert!(is_word_numbers("COLES-284326056"));
        assert!(!is_word_numbers("coles for business"));
        assert!(!is_word_numbers("284326056"));
    }

    fn swp_field(name: &str, anchor: &str, extract: &str, min: usize, max: usize) -> Field {
        Field {
            name: name.into(),
            anchor: anchor.into(),
            extract: extract.into(),
            direction: "right".into(),
            required: true,
            min_digits: Some(min),
            max_digits: Some(max),
            fallback: None,
            barcode: None,
        }
    }

    fn field_value(text: &str, field: &Field) -> Option<String> {
        extract_field(field, text, &[]).value
    }

    #[test]
    fn doc_id_anchor_treats_i_and_l_as_the_same_letter() {
        let field = swp_field("doc_id", "DoclD", "numerals", 1, 5);
        for label in ["DocID", "DoclD", "DociD", "DocId"] {
            let text = format!("SWPD:               20261207\n4130 {label}              397");
            assert_eq!(
                field_value(&text, &field).as_deref(),
                Some("397"),
                "{label}"
            );
        }
    }

    #[test]
    fn doc_id_reads_the_same_line_or_the_following_line_only() {
        let field = swp_field("doc_id", "DocID", "numerals", 1, 5);
        assert_eq!(field_value("4130 DocID\n97", &field).as_deref(), Some("97"));
        assert_eq!(field_value("DocID\n\n97", &field), None);
        assert_eq!(
            field_value("DocID 20261207 32", &field).as_deref(),
            Some("32")
        );
    }

    #[test]
    fn other_anchors_do_not_treat_i_and_l_as_the_same_letter() {
        let field = swp_field("code", "Serial", "numerals", 1, 5);
        assert_eq!(field_value("SeriaI 12", &field), None);
        assert_eq!(field_value("Serial 12", &field).as_deref(), Some("12"));
    }

    #[test]
    fn staff_id_skips_the_swpd_date_and_reads_a_nearby_line() {
        let field = swp_field("staff_id", "SWPD:", "numerals_next_line", 3, 4);
        assert_eq!(
            field_value("SWPD: 20261012\n1426 DoclD 32", &field).as_deref(),
            Some("1426")
        );
        assert_eq!(
            field_value("SWPD:\n20260820\n4130 DocID 97", &field).as_deref(),
            Some("4130")
        );
        assert_eq!(
            field_value("SWPD:\n20260820\njunk\nName\n3598 DoclD 397", &field).as_deref(),
            Some("3598")
        );
        assert_eq!(
            field_value("SWPD:\n20260820\njunk\nName\nalso\n3598", &field),
            None
        );
        assert_eq!(
            field_value("SWPD:\n20260820 o)\n97 4130 DocID", &field).as_deref(),
            Some("4130")
        );
        assert_eq!(field_value("SWPD:\n20260820\n41 82", &field), None);
    }

    #[test]
    fn training_plan_staff_id_prefers_the_label_and_falls_back_to_the_header() {
        let mut field = swp_field("staff_id", "Employee Label", "employee_label", 3, 4);
        field.fallback = Some("EMPLOYEE NUMBER".into());
        assert_eq!(
            field_value("Employee Label 3710", &field).as_deref(),
            Some("3710")
        );
        assert_eq!(
            field_value("3710 Employee Label", &field).as_deref(),
            Some("3710")
        );
        assert_eq!(
            field_value("Employee Label\n4130", &field).as_deref(),
            Some("4130")
        );
        assert_eq!(
            field_value("Employee Label 123456\n3710", &field).as_deref(),
            Some("3710")
        );
        assert_eq!(field_value("Employee Label\n12345\n3710", &field), None);
        assert_eq!(
            field_value("EMPLOYEE NUMBER 2222\nEmployee Label 3710", &field).as_deref(),
            Some("3710")
        );
        assert_eq!(
            field_value("EMPLOYEE NUMBER: 0413\nEmployee Label\nName", &field).as_deref(),
            Some("0413")
        );
        assert_eq!(
            field_value("Date 2026\nEMPLOYEE NUMBER\n3598\nnotes", &field).as_deref(),
            Some("3598")
        );
        assert_eq!(
            field_value("employee number 12\nEmployee Label\n12345", &field),
            None
        );
        assert_eq!(
            field_value("4182\nEmployee Label\nName", &field).as_deref(),
            Some("4182")
        );
        assert_eq!(
            field_value("NAME Tyson Eve rett NUMBER 41 82\nEmployee Label", &field).as_deref(),
            Some("4182")
        );
        assert_eq!(
            field_value("NUMBER: 41 82", &field).as_deref(),
            Some("4182")
        );
        assert_eq!(
            field_value("NUMBER 41 82\nEmployee Label 3710", &field).as_deref(),
            Some("3710")
        );
        assert_eq!(field_value("NUMBER 12 3", &field).as_deref(), Some("123"));
        assert_eq!(field_value("NUMBER 4 1", &field), None);
        assert_eq!(field_value("NUMBER 123 45", &field), None);
        assert_eq!(field_value("NUMBER 41 82 7", &field), None);
        assert_eq!(field_value("NUMBERING 4182", &field), None);
        assert_eq!(
            field_value("Date 2026 NUMBER 41 82", &field).as_deref(),
            Some("4182")
        );
        let mut past_preview = "x\n".repeat(1500);
        past_preview.push_str("NUMBER 22 22\nEmployee Label\n3710\n");
        assert!(past_preview.chars().count() > 2000);
        assert_eq!(field_value(&past_preview, &field).as_deref(), Some("3710"));
    }

    #[test]
    fn swpd_numerals_still_read_the_eight_digit_date() {
        let field = swp_field("swpd", "SWPD:", "numerals", 8, 8);
        assert_eq!(
            field_value("SWPD:\n20260820\n4130 DocID 97", &field).as_deref(),
            Some("20260820")
        );
        assert_eq!(
            field_value("SWPD:               20261207\n4130 DocID 397", &field).as_deref(),
            Some("20261207")
        );
        assert_eq!(
            field_value("SWPD                 20261207\n4130 DocID 397", &field).as_deref(),
            Some("20261207")
        );
        assert_eq!(field_value("SWPDE 20261207", &field), None);
        assert_eq!(field_value("SWPD20261207", &field), None);
    }

    fn named_template(
        id: &str,
        keywords: &[&str],
        fields: Vec<Field>,
        require_review: bool,
    ) -> Template {
        Template {
            id: id.into(),
            name: id.into(),
            classification: Classification {
                keywords: keywords
                    .iter()
                    .map(|keyword| (*keyword).to_string())
                    .collect(),
                position: None,
                match_mode: None,
                priority: 0,
            },
            fields,
            output: Output {
                output_type: "csv".into(),
                path: String::new(),
                rename: None,
                csv: None,
            },
            confidence_threshold: 0.5,
            filehold: FileHold::default(),
            split: None,
            require_review,
            delete_blank_pages: false,
            blank_phrases: Vec::new(),
            paths: None,
            enabled: true,
            enabled_fallback: true,
            merge: None,
        }
    }

    fn swp_template() -> Template {
        named_template(
            "swp",
            &["SWPD:"],
            vec![
                swp_field("swpd", "SWPD:", "numerals", 8, 8),
                swp_field("doc_id", "DoclD", "numerals", 1, 5),
                swp_field("staff_id", "SWPD:", "numerals_next_line", 3, 4),
            ],
            true,
        )
    }

    fn accounts_template() -> Template {
        named_template("AccountsAP", &["AccountsAP"], vec![], false)
    }

    #[test]
    fn swpd_without_colon_classifies_as_swp_and_stays_in_review() {
        let templates = vec![accounts_template(), swp_template()];
        let bare = classify(&templates, "SWPD 20261207\n4157 DocID 469", &[]).unwrap();
        assert_eq!(bare.template.id, "swp");
        assert_eq!(bare.keyword, "SWPD");
        assert_eq!(bare.via, VIA_TEXT);
        let sidecar = ReviewSidecar {
            template_id: Some("swp".into()),
            status: "matched".into(),
            ocr_preview: String::new(),
            fields: BTreeMap::new(),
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
        };
        assert!(!routes_to_processed(bare.template, &sidecar));

        let colon = classify(&templates, "SWPD: 20261012\n1426 DocID 32", &[]).unwrap();
        assert_eq!(colon.template.id, "swp");
        assert_eq!(colon.keyword, "SWPD:");
        assert_eq!(colon.via, VIA_TEXT);

        let accounts = classify(&templates, "AccountsAP\nSWPD 20261207", &[]).unwrap();
        assert_eq!(accounts.template.id, "AccountsAP");
        assert_eq!(accounts.keyword, "AccountsAP");
        assert_eq!(accounts.via, VIA_TEXT);

        assert!(classify(&templates, "SWP-PRO SAHINLER", &[]).is_none());
        assert!(classify(&[accounts_template()], "SWPD 20261207", &[]).is_none());
    }

    #[test]
    fn more_keywords_win_and_a_tie_keeps_the_earlier_template() {
        let ranked_templates = [
            named_template("staff", &["staff form"], vec![], false),
            named_template("induction", &["staff form", "induction"], vec![], false),
        ];
        let ranked = classify(&ranked_templates, "Staff   FORM induction pack", &[]).unwrap();
        assert_eq!(ranked.template.id, "induction");
        assert_eq!(ranked.keyword, "staff form induction");
        assert_eq!(ranked.via, VIA_TEXT);

        let only_staff = classify(&ranked_templates, "Staff FORM", &[]).unwrap();
        assert_eq!(only_staff.template.id, "staff");

        let tied_templates = [
            named_template("first", &["invoice"], vec![], false),
            named_template("second", &["invoice"], vec![], false),
        ];
        let tied = classify(&tied_templates, "INVOICE 12", &[]).unwrap();
        assert_eq!(tied.template.id, "first");
        assert_eq!(tied.keyword, "invoice");
        assert_eq!(tied.via, VIA_TEXT);
    }

    fn label_field(name: &str, extract: &str) -> Field {
        Field {
            name: name.into(),
            anchor: "AccountsAP".into(),
            extract: extract.into(),
            direction: "below".into(),
            required: true,
            min_digits: None,
            max_digits: None,
            fallback: None,
            barcode: None,
        }
    }

    fn accounts_fields_template() -> Template {
        named_template(
            "AccountsAP",
            &["AccountsAP"],
            vec![
                label_field("vendor", "label_vendor"),
                label_field("order", "label_order"),
            ],
            false,
        )
    }

    #[test]
    fn barcode_classifies_accountsap_before_the_keyword() {
        let templates = vec![swp_template(), accounts_fields_template()];
        let text = "RecountsAP\nTHOWAR-4318251174";
        let hit = classify(&templates, text, &[]).unwrap();
        assert_eq!(hit.template.id, "AccountsAP");
        assert_eq!(hit.via, VIA_BARCODE);
        assert_eq!(hit.keyword, "THOWAR-4318251174");
        let sidecar = ReviewSidecar::from_template(
            hit.template,
            text,
            String::new(),
            "THOWAR-4318251174.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(sidecar.fields["vendor"].value.as_deref(), Some("THOWAR"));
        assert_eq!(sidecar.fields["order"].value.as_deref(), Some("4318251174"));
        assert_eq!(sidecar.status, "matched");
        assert!(routes_to_processed(hit.template, &sidecar));

        let wrapped = classify(&templates, "sticker -BAYFORD-500560 end", &[]).unwrap();
        assert_eq!(wrapped.via, VIA_BARCODE);
        assert_eq!(wrapped.keyword, "BAYFORD-500560");
        let bayford = ReviewSidecar::from_template(
            wrapped.template,
            "sticker -BAYFORD-500560 end",
            String::new(),
            "BAYFORD-500560.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(bayford.fields["vendor"].value.as_deref(), Some("BAYFORD"));
        assert_eq!(bayford.fields["order"].value.as_deref(), Some("500560"));
        assert!(routes_to_processed(wrapped.template, &bayford));

        let from_box = classify(
            &templates,
            "ACCOURISAT",
            &[crate::ocr::OcrBox {
                text: "TREEHO-20261210".into(),
                x: 875,
                y: 214,
                w: 400,
                h: 40,
                page: 1,
            }],
        )
        .unwrap();
        assert_eq!(from_box.via, VIA_BARCODE);
        assert_eq!(from_box.keyword, "TREEHO-20261210");

        let beats_swp = classify(&templates, "SWPD: 20261207\nTREEHO-20261210", &[]).unwrap();
        assert_eq!(beats_swp.template.id, "AccountsAP");
        assert_eq!(beats_swp.via, VIA_BARCODE);
        assert!(swp_template().require_review);

        assert!(classify(&templates, "ACCOURISAT «BAYFORD-500560s—i«w", &[]).is_none());
        assert_eq!(
            classify(&templates, "AccountsAP\ninvoice only", &[])
                .unwrap()
                .via,
            VIA_TEXT
        );
    }

    #[tokio::test]
    async fn bayford_top_right_retry_reads_the_barcode() {
        let path = Path::new("/mnt/k_drive/Temp/TM-Scan/exceptions/BAYFORD-500560.pdf");
        if !path.is_file() {
            return;
        }
        let attempts = crate::ocr::ocr_top_right_retries(path).await.unwrap();
        let templates = vec![accounts_fields_template(), swp_template()];
        for attempt in &attempts {
            let Some(hit) = classify(
                &templates,
                &attempt.extracted.text,
                &attempt.extracted.boxes,
            ) else {
                continue;
            };
            assert_eq!(hit.template.id, "AccountsAP");
            assert_eq!(hit.via, VIA_BARCODE);
            assert_eq!(hit.keyword, "BAYFORD-500560");
            let sidecar = ReviewSidecar::from_template(
                hit.template,
                &attempt.extracted.text,
                String::new(),
                "BAYFORD-500560.pdf",
                "ocr",
                attempt.extracted.boxes.clone(),
            );
            assert_eq!(sidecar.fields["vendor"].value.as_deref(), Some("BAYFORD"));
            assert_eq!(sidecar.fields["order"].value.as_deref(), Some("500560"));
            assert_eq!(sidecar.status, "matched");
            assert!(routes_to_processed(hit.template, &sidecar));
            assert!(!hit.template.require_review);
            return;
        }
        panic!("top-right retry did not classify {}", path.display());
    }

    #[test]
    fn sahinler_line_without_a_colon_extracts_date_staff_and_doc() {
        let text = "\
   SWPD                 20261207

       4157    DocID             469      WHSA Signature
";
        let fields = extract_fields(&swp_template(), text, &[]);
        assert_eq!(fields["swpd"].value.as_deref(), Some("20261207"));
        assert_eq!(fields["staff_id"].value.as_deref(), Some("4157"));
        assert_eq!(fields["doc_id"].value.as_deref(), Some("469"));
    }

    #[test]
    fn sticker_text_fills_only_empty_staff_and_doc() {
        let template = swp_template();
        let mut sidecar = ReviewSidecar::from_template(
            &template,
            "SWPD: 20260819\n",
            String::new(),
            "page.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(sidecar.status, "matched_incomplete");
        assert!(swp_needs_sticker(&template, &sidecar));

        let sticker = "SWPD: 20260819\n4144 DoclD 469 WHSA Signature\n";
        fill_missing_swp_fields(&template, &mut sidecar, sticker);
        assert_eq!(sidecar.fields["swpd"].value.as_deref(), Some("20260819"));
        assert_eq!(sidecar.fields["staff_id"].value.as_deref(), Some("4144"));
        assert_eq!(sidecar.fields["doc_id"].value.as_deref(), Some("469"));
        assert_eq!(sidecar.status, "matched");
        assert!((sidecar.overall_confidence - 1.0).abs() < f64::EPSILON);
        assert!(!routes_to_processed(&template, &sidecar));
        assert!(!swp_needs_sticker(&template, &sidecar));

        sidecar.fields.insert(
            "staff_id".into(),
            ExtractedField {
                value: Some("4130".into()),
                confidence: 1.0,
            },
        );
        sidecar.fields.insert(
            "doc_id".into(),
            ExtractedField {
                value: None,
                confidence: 0.0,
            },
        );
        sidecar.extraction_method = "text-layer".into();
        assert!(!swp_needs_sticker(&template, &sidecar));
        sidecar.extraction_method = "ocr".into();
        assert!(swp_needs_sticker(&template, &sidecar));
        assert!(!swp_needs_sticker(&accounts_template(), &sidecar));
        fill_missing_swp_fields(&template, &mut sidecar, "SWPD: 20260819\n9999 DoclD 111\n");
        assert_eq!(sidecar.fields["staff_id"].value.as_deref(), Some("4130"));
        assert_eq!(sidecar.fields["doc_id"].value.as_deref(), Some("111"));
        assert_eq!(sidecar.fields["swpd"].value.as_deref(), Some("20260819"));
    }

    #[test]
    fn require_review_blocks_auto_processed() {
        let template = Template {
            id: "swp".into(),
            name: "SWP".into(),
            classification: Classification {
                keywords: vec![],
                position: None,
                match_mode: None,
                priority: 0,
            },
            fields: vec![],
            output: Output {
                output_type: "csv".into(),
                path: "".into(),
                rename: None,
                csv: None,
            },
            confidence_threshold: 0.5,
            filehold: FileHold::default(),
            split: None,
            require_review: true,
            delete_blank_pages: false,
            blank_phrases: Vec::new(),
            paths: None,
            enabled: true,
            enabled_fallback: true,
            merge: None,
        };
        let sidecar = ReviewSidecar {
            template_id: Some("swp".into()),
            status: "matched".into(),
            ocr_preview: "".into(),
            fields: BTreeMap::new(),
            overall_confidence: 1.0,
            source_file: "test.pdf".into(),
            processed_at: "".into(),
            extraction_method: "ocr".into(),
            ocr_boxes: vec![],
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        };
        assert!(!routes_to_processed(&template, &sidecar));
    }

    fn route_sidecar(status: &str, confidence: f64) -> ReviewSidecar {
        ReviewSidecar {
            template_id: Some("AccountsAP".into()),
            status: status.into(),
            ocr_preview: String::new(),
            fields: BTreeMap::new(),
            overall_confidence: confidence,
            source_file: "invoice.pdf".into(),
            processed_at: String::new(),
            extraction_method: "ocr".into(),
            ocr_boxes: vec![],
            filehold_error: None,
            filehold_sent: false,
            filehold_attempts: 0,
            filehold_next_retry_at: None,
            filehold_failed: false,
            archived_at: None,
        }
    }

    #[test]
    fn auto_route_needs_a_full_match_above_the_threshold() {
        let template = accounts_template();
        assert!(!template.require_review);
        let threshold = template.confidence_threshold;
        assert!(routes_to_processed(
            &template,
            &route_sidecar("matched", threshold + 0.1)
        ));
        assert!(!routes_to_processed(
            &template,
            &route_sidecar("matched", threshold)
        ));
        assert!(!routes_to_processed(
            &template,
            &route_sidecar("matched", threshold - 0.1)
        ));
        assert!(!routes_to_processed(
            &template,
            &route_sidecar("matched_incomplete", 1.0)
        ));
        assert!(!routes_to_processed(
            &template,
            &route_sidecar("unmatched", 1.0)
        ));
    }

    fn note_sidecar(pairs: &[(&str, &str)]) -> ReviewSidecar {
        let mut fields = BTreeMap::new();
        for (name, value) in pairs {
            fields.insert(
                (*name).to_string(),
                ExtractedField {
                    value: Some((*value).to_string()),
                    confidence: 1.0,
                },
            );
        }
        ReviewSidecar {
            template_id: Some("swp".into()),
            status: "matched".into(),
            ocr_preview: String::new(),
            fields,
            overall_confidence: 0.75,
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

    #[test]
    fn sticker_date_formats_the_swp_file_date_and_name() {
        assert_eq!(
            sticker_file_dates("20261207"),
            Some(("07122026".into(), "07/12/2026".into(), "07-12-2026".into()))
        );
        assert_eq!(
            sticker_file_dates("20261212"),
            Some(("12122026".into(), "12/12/2026".into(), "12-12-2026".into()))
        );
        assert_eq!(
            sticker_file_dates("20240229"),
            Some(("29022024".into(), "29/02/2024".into(), "29-02-2024".into()))
        );
        assert_eq!(sticker_file_dates("20260229"), None);
        assert_eq!(sticker_file_dates("20261301"), None);
        assert_eq!(sticker_file_dates("20261200"), None);
        assert_eq!(sticker_file_dates("2026127"), None);
        assert_eq!(sticker_file_dates(""), None);
        assert_eq!(
            sticker_file_dates(" 20261207 "),
            Some(("07122026".into(), "07/12/2026".into(), "07-12-2026".into()))
        );
        assert_eq!(sticker_file_dates("18991231"), None);
        assert_eq!(sticker_file_dates("21010101"), None);
        assert_eq!(sticker_file_dates("20260431"), None);
        assert_eq!(sticker_file_dates("19000229"), None);
        assert_eq!(
            sticker_file_dates("20000229"),
            Some(("29022000".into(), "29/02/2000".into(), "29-02-2000".into()))
        );
    }

    #[test]
    fn swp_output_uses_the_sticker_date_not_today() {
        let path =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../templates/WHS_SWP.json");
        let template: Template =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(template.require_review);
        assert_eq!(
            template.output.rename.as_deref(),
            Some("{StaffID}-{DocName}-{yyyymmdd}.pdf")
        );
        assert!(template.output.csv.is_none());
        let sidecar = note_sidecar(&[
            ("swpd", "20261207"),
            ("staff_id", "4130"),
            ("doc_id", "469"),
            ("DocName", "SWP-PRO - Shuz Tung Mandrel Benders"),
            ("EmployeeName", "Alistar Tovio"),
            ("WorkArea", "Steel Proc (PRO)"),
        ]);
        assert!(!routes_to_processed(&template, &sidecar));
        assert!(render_output_csv(&template, &sidecar, "4130-SWP.pdf").is_none());
        assert!(swp_output_name_ready(&sidecar));
        assert_eq!(
            expand_output_value(template.output.rename.as_deref().unwrap(), &sidecar),
            "4130-SWP-PRO - Shuz Tung Mandrel Benders-20261207.pdf"
        );
        let stem = "4130-SWP-PRO - Shuz Tung Mandrel Benders-20261207";
        let parts = prepare_filehold(&template, &sidecar).unwrap();
        assert_eq!(parts.archive_name, format!("{stem}.pdf"));
        assert_eq!(parts.document_name, stem);
        assert_eq!(parts.schema_name, "HR-WHS");
        assert_eq!(
            parts.folder_path,
            "Human Resources/Scanned Personnel Records/4130"
        );
        let metadata = format!(
            "{{\"Document Description\":\"SWP-PRO - Shuz Tung Mandrel Benders\",\"Employee Number\":4130,\"Employee Name\":\"Alistar Tovio\",\"Work Area \":\"Steel Proc (PRO)\",\"Document Group\":\"WHS Training\",\"Key Word Search\":\"{stem}\",\"FileDate\":\"2026-12-07\"}}"
        );
        assert_eq!(parts.metadata.as_deref(), Some(metadata.as_str()));
        assert!(!metadata.contains("07-12-2026"));
        assert!(!metadata.contains("07/12/2026"));
        for key in [
            "DocName",
            "EmployeeName",
            "WorkArea",
            "doc_id",
            "staff_id",
            "swpd",
        ] {
            assert!(!metadata.contains(&format!("\"{key}\"")));
        }

        let dated = note_sidecar(&[("swpd", "19990131"), ("staff_id", "4130")]);
        assert_eq!(expand_output_value("{yyyymmdd}", &dated), "19990131");
        assert_eq!(expand_output_value("{dd/mm/yyyy}", &dated), "31/01/1999");
        assert_eq!(expand_output_value("{dd-mm-yyyy}", &dated), "31-01-1999");
        assert_eq!(expand_output_value("{yyyy-mm-dd}", &dated), "1999-01-31");
        assert_eq!(expand_output_value("{ddmmyyyy}", &dated), "31011999");
        assert_eq!(expand_output_value("{today}", &dated), today_ddmmyyyy());
        assert_eq!(expand_output_value("{filename}", &dated), "");
        assert!(!swp_output_name_ready(&dated));
    }

    #[test]
    fn accounts_ap_placeholders_ignore_the_swp_sticker() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../templates/Accounts_AccountsAP.json");
        let text = std::fs::read_to_string(path).unwrap();
        assert!(text.contains("\"rename\": \"{vendor}-{order}.PDF\""));
        assert!(text.contains("{dd-Mm-yyyy}"));
        assert!(!text.contains("HR-WHS"));
        assert!(!text.contains("ddmmyyyy"));
        let template: Template = serde_json::from_str(&text).unwrap();
        assert!(template.output.csv.is_none());
        let sidecar = note_sidecar(&[
            ("vendor", "BAYFORD"),
            ("order", "500560"),
            ("swpd", "20261207"),
            ("DocName", "SWP-PRO - Shuz Tung Mandrel Benders"),
        ]);
        assert_eq!(
            expand_output_value("{vendor}-{order}.PDF", &sidecar),
            "BAYFORD-500560.PDF"
        );
        assert!(render_output_csv(&template, &sidecar, "BAYFORD-500560.PDF").is_none());
        let parts = prepare_filehold(&template, &sidecar).unwrap();
        assert_eq!(parts.document_name, "BAYFORD-500560");
        assert_eq!(parts.archive_name, "BAYFORD-500560.PDF");
        assert_eq!(parts.schema_name, "ScanAccounts");
        assert_eq!(parts.folder_path, "a Triple M/Scanned Files/Accounts");
        let metadata = format!(
            "{{\"Key Word Search\":\"BAYFORD\",\"FileDate\":\"{}\"}}",
            today_dd_mm_yyyy()
        );
        assert_eq!(parts.metadata.as_deref(), Some(metadata.as_str()));
    }

    #[test]
    fn metadata_json_escapes_quotes_and_blanks_a_bad_sticker_date() {
        let mut template = accounts_template();
        template.filehold.folder_path = "a Triple M/Scanned Files/Accounts".into();
        template.filehold.schema_name = "ScanAccounts".into();
        template.output.rename = Some("{vendor}-{order}.PDF".into());
        template.filehold.metadata_fields = vec![
            FileHoldField {
                name: "Document Description".into(),
                value: "{DocName}".into(),
            },
            FileHoldField {
                name: "FileDate".into(),
                value: "{dd/mm/yyyy}".into(),
            },
            FileHoldField {
                name: "Import".into(),
                value: "keep {PDFfilename}".into(),
            },
        ];
        let sidecar = note_sidecar(&[
            ("vendor", "BAYFORD"),
            ("order", "500560"),
            ("swpd", "20260229"),
            ("DocName", "Bend, \"press\""),
        ]);
        let parts = prepare_filehold(&template, &sidecar).unwrap();
        assert_eq!(
            parts.metadata.as_deref(),
            Some("{\"Document Description\":\"Bend, \\\"press\\\"\",\"FileDate\":\"\",\"Import\":\"keep {PDFfilename}\"}")
        );
        assert_eq!(expand_output_value("{yyyymmdd}", &sidecar), "");
        assert_eq!(expand_output_value("{ddmmyyyy}", &sidecar), "");
        assert_eq!(expand_output_value("{dd-mm-yyyy}", &sidecar), "");
        assert_eq!(expand_output_value("{yyyy-mm-dd}", &sidecar), "");

        let padded = note_sidecar(&[("swpd", " 20261207 ")]);
        assert_eq!(expand_output_value("{yyyymmdd}", &padded), "20261207");
        assert_eq!(expand_output_value("{dd/mm/yyyy}", &padded), "07/12/2026");
        assert_eq!(expand_output_value("{dd-mm-yyyy}", &padded), "07-12-2026");
        assert_eq!(expand_output_value("{yyyy-mm-dd}", &padded), "2026-12-07");
        assert_eq!(expand_output_value("{ddmmyyyy}", &padded), "07122026");

        template.filehold.metadata_fields.insert(
            1,
            FileHoldField {
                name: "Employee Number".into(),
                value: "{staff_id}".into(),
            },
        );
        let numbered = note_sidecar(&[
            ("vendor", "BAYFORD"),
            ("order", "500560"),
            ("DocName", "Bend, \"press\""),
            ("staff_id", " 04130 "),
        ]);
        let parts = prepare_filehold(&template, &numbered).unwrap();
        assert_eq!(
            parts.metadata.as_deref(),
            Some("{\"Document Description\":\"Bend, \\\"press\\\"\",\"Employee Number\":4130,\"FileDate\":\"\",\"Import\":\"keep {PDFfilename}\"}")
        );
        template.filehold.metadata_fields[1].value = "41-30".into();
        let parts = prepare_filehold(&template, &numbered).unwrap();
        assert_eq!(
            parts.metadata.as_deref(),
            Some("{\"Document Description\":\"Bend, \\\"press\\\"\",\"FileDate\":\"\",\"Import\":\"keep {PDFfilename}\"}")
        );
    }

    #[test]
    fn swp_lookup_notes_do_not_change_the_match() {
        let template = swp_template();
        let mut sidecar = ReviewSidecar::from_template(
            &template,
            "SWPD: 20261207\n4130 DoclD 469\n",
            String::new(),
            "page.pdf",
            "text-layer",
            vec![],
        );
        let status = sidecar.status.clone();
        let confidence = sidecar.overall_confidence;
        apply_swp_lookup(
            &mut sidecar,
            Some("SWP/PRO .. Shuz"),
            Some("{Alistar Tovio}"),
            Some("Steel Proc (PRO)"),
        );
        assert_eq!(sidecar.status, status);
        assert_eq!(sidecar.overall_confidence, confidence);
        assert_eq!(
            sidecar.fields["DocName"].value.as_deref(),
            Some("SWPPRO . Shuz")
        );
        assert_eq!(
            sidecar.fields["EmployeeName"].value.as_deref(),
            Some("Alistar Tovio")
        );
        assert_eq!(
            sidecar.fields["WorkArea"].value.as_deref(),
            Some("Steel Proc (PRO)")
        );
        assert!(!routes_to_processed(&template, &sidecar));
        assert_eq!(sanitize_swp_doc_name("a..b").as_deref(), Some("a.b"));
        assert_eq!(sanitize_swp_doc_name("..."), None);
        assert_eq!(sanitize_swp_doc_name("A:B*C").as_deref(), Some("ABC"));
    }

    fn training_template() -> Template {
        let mut template = named_template(
            "hr-trainingplan",
            &["TRAINING PLAN"],
            vec![swp_field(
                "staff_id",
                "Employee Label",
                "employee_label",
                3,
                4,
            )],
            true,
        );
        template.fields[0].fallback = Some("NUMBER".into());
        template.classification.position = Some("top".into());
        template.output.rename = Some("{StaffID} - TP - {ddmmyy}.pdf".into());
        template.paths = Some(TemplatePaths {
            intake: "/mnt/fh/InPut/HR".into(),
            review: "/mnt/fh/InPut/HR/Review".into(),
            exceptions: "/mnt/fh/InPut/HR/Exceptions".into(),
            outbound: "/mnt/fh/OutPut/HR".into(),
        });
        template.filehold = FileHold {
            folder_path: "Human Resources/Scanned Personnel Records/{StaffID}".into(),
            schema_name: "HR".into(),
            metadata_fields: vec![
                FileHoldField {
                    name: "Document Description".into(),
                    value: "Training Plan".into(),
                },
                FileHoldField {
                    name: "Employee Number".into(),
                    value: "{StaffID}".into(),
                },
                FileHoldField {
                    name: "Employee Name".into(),
                    value: "{EmployeeName}".into(),
                },
                FileHoldField {
                    name: "Work Area".into(),
                    value: "{WorkArea}".into(),
                },
                FileHoldField {
                    name: "Key Word Search".into(),
                    value: "{filename}".into(),
                },
            ],
        };
        template
    }

    #[test]
    fn training_plan_matches_only_the_top_and_keeps_its_own_intake() {
        let training = training_template();
        let text = "TRAINING PLAN\nEmployee Label\n3710\n";
        let only = [training.clone()];
        let hit = classify(&only, text, &[]).unwrap();
        assert_eq!(hit.template.id, "hr-trainingplan");
        let sidecar = ReviewSidecar::from_template(
            &training,
            text,
            String::new(),
            "plan.pdf",
            "text-layer",
            vec![],
        );
        assert_eq!(sidecar.fields["staff_id"].value.as_deref(), Some("3710"));
        assert!(!routes_to_processed(&training, &sidecar));

        let mut later = vec!["body line".to_string(); TOP_LINE_COUNT];
        later.push("TRAINING PLAN".into());
        assert!(classify(&[training.clone()], &later.join("\n"), &[]).is_none());

        let share_intake = Path::new("/mnt/k_drive/Temp/TM-Scan/intake");
        let share_review = Path::new("/mnt/k_drive/Temp/TM-Scan/review");
        let share_exceptions = Path::new("/mnt/k_drive/Temp/TM-Scan/exceptions");
        let templates = vec![accounts_template(), training.clone(), swp_template()];
        let routes = intake_routes(
            &templates,
            share_intake,
            share_review,
            share_exceptions,
            Path::new("/mnt/k_drive/Temp/TM-Scan/processed"),
        );
        assert_eq!(routes[1].outbound, Path::new("/mnt/fh/OutPut/HR"));
        assert_eq!(routes.len(), 2);
        let shared = select_templates(&templates, &routes[0].template_indexes);
        assert_eq!(
            shared
                .iter()
                .map(|template| template.id.as_str())
                .collect::<Vec<_>>(),
            vec!["AccountsAP", "hr-trainingplan", "swp"]
        );
        assert_eq!(
            classify(&shared, text, &[]).unwrap().template.id,
            "hr-trainingplan"
        );
        assert_eq!(routes[0].review, share_review);

        let private_templates = select_templates(&templates, &routes[1].template_indexes);
        assert_eq!(private_templates.len(), 1);
        assert_eq!(private_templates[0].id, "hr-trainingplan");
        assert_eq!(routes[1].intake, Path::new("/mnt/fh/InPut/HR"));
        assert_eq!(routes[1].review, Path::new("/mnt/fh/InPut/HR/Review"));
        assert_eq!(
            routes[1].exceptions,
            Path::new("/mnt/fh/InPut/HR/Exceptions")
        );
        assert!(classify(&private_templates, "SWPD: 20261207\n3710 DocID 469", &[]).is_none());
        assert_eq!(
            classify(
                &private_templates,
                "training   plan\nEmployee Label\n4130",
                &[]
            )
            .unwrap()
            .template
            .id,
            "hr-trainingplan"
        );

        let mut named = note_sidecar(&[
            ("staff_id", "3710"),
            ("EmployeeName", "Ada Lovelace"),
            ("WorkArea", "Workshop"),
        ]);
        named.template_id = Some("hr-trainingplan".into());
        let day = today_ddmmyy();
        let slashed = today_ddmmyyyy();
        let parts: Vec<&str> = slashed.split('/').collect();
        assert_eq!(day, format!("{}{}{}", parts[0], parts[1], &parts[2][2..]));
        let stem = format!("3710 - TP - {day}");
        let parts = prepare_filehold(&training, &named).unwrap();
        assert_eq!(parts.schema_name, "HR");
        assert_eq!(
            parts.folder_path,
            "Human Resources/Scanned Personnel Records/3710"
        );
        assert_eq!(parts.document_name, stem);
        assert_eq!(parts.archive_name, format!("{stem}.pdf"));
        let metadata = format!(
            "{{\"Document Description\":\"Training Plan\",\"Employee Number\":3710,\"Employee Name\":\"Ada Lovelace\",\"Work Area\":\"Workshop\",\"Key Word Search\":\"{stem}\"}}"
        );
        assert_eq!(parts.metadata.as_deref(), Some(metadata.as_str()));
        assert!(!metadata.contains("\"Work Area \""));
        assert!(planned_archive_name(&training, &note_sidecar(&[])).is_none());
    }

    #[test]
    fn template_flags_choose_intake_and_fallback() {
        let share_intake = Path::new("/mnt/fh/InPut");
        let review = Path::new("/mnt/fh/InPut/Review");
        let exceptions = Path::new("/mnt/fh/InPut/Exceptions");
        let processed = Path::new("/mnt/fh/OutPut");
        let mut training = training_template();
        let mut accounts = accounts_template();
        assert!(training.enabled);
        assert!(training.enabled_fallback);
        assert!(accounts.enabled);
        assert!(accounts.enabled_fallback);

        let names = |templates: &[Template], routes: &[IntakeRoute], index: usize| {
            select_templates(templates, &routes[index].template_indexes)
                .into_iter()
                .map(|template| template.id)
                .collect::<Vec<_>>()
        };

        let open = vec![accounts.clone(), training.clone()];
        let both = intake_routes(&open, share_intake, review, exceptions, processed);
        assert_eq!(both.len(), 2);
        assert_eq!(
            names(&open, &both, 0),
            vec!["AccountsAP".to_string(), "hr-trainingplan".to_string()]
        );
        assert_eq!(names(&open, &both, 1), vec!["hr-trainingplan".to_string()]);

        training.enabled = false;
        let fallback_set = vec![accounts.clone(), training.clone()];
        let fallback_only =
            intake_routes(&fallback_set, share_intake, review, exceptions, processed);
        assert_eq!(fallback_only.len(), 1);
        assert_eq!(
            names(&fallback_set, &fallback_only, 0),
            vec!["AccountsAP".to_string(), "hr-trainingplan".to_string()]
        );

        training.enabled = true;
        training.enabled_fallback = false;
        let own_set = vec![accounts.clone(), training.clone()];
        let own_only = intake_routes(&own_set, share_intake, review, exceptions, processed);
        assert_eq!(own_only.len(), 2);
        assert_eq!(
            names(&own_set, &own_only, 0),
            vec!["AccountsAP".to_string()]
        );
        assert_eq!(
            names(&own_set, &own_only, 1),
            vec!["hr-trainingplan".to_string()]
        );

        training.enabled = false;
        accounts.enabled_fallback = false;
        let quiet_set = vec![accounts.clone(), training.clone()];
        let quiet = intake_routes(&quiet_set, share_intake, review, exceptions, processed);
        assert_eq!(quiet.len(), 1);
        assert!(quiet[0].template_indexes.is_empty());

        let omitted: Template = serde_json::from_str(
            r#"{"id":"x","name":"x","classification":{"keywords":[]},"fields":[],"output":{},"confidence_threshold":0.5}"#,
        )
        .unwrap();
        assert!(omitted.enabled);
        assert!(omitted.enabled_fallback);
        assert!(omitted.merge.is_none());
    }

    fn with_blank_delete(mut template: Template) -> Template {
        template.delete_blank_pages = true;
        template
    }

    #[test]
    fn blank_page_deletes_only_short_unmatched_pages_without_staff_or_vendor() {
        let swp = with_blank_delete(swp_template());
        let accounts = with_blank_delete(accounts_fields_template());
        let training = with_blank_delete(training_template());
        let off = swp_template();

        assert!(!blank_page_should_delete(&[off], "   \n", &[], false));
        assert!(blank_page_should_delete(
            &[swp.clone()],
            "   \n",
            &[],
            false
        ));
        assert!(blank_page_should_delete(
            &[swp.clone()],
            &"x".repeat(19),
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[swp.clone()],
            &"x".repeat(20),
            &[],
            false
        ));
        assert!(!blank_page_should_delete(&[], "x", &[], false));
        assert!(!blank_page_should_delete(
            &[swp.clone(), swp_template()],
            "noise",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(&[swp.clone()], "????", &[], true));

        assert!(!blank_page_should_delete(
            &[swp.clone()],
            "SWPD",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[accounts.clone()],
            "BAYFORD-500560",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[accounts.clone()],
            "",
            &[ocr_box("BAYFORD-500560")],
            false
        ));
        assert!(!blank_page_should_delete(
            &[training.clone()],
            "TRAINING PLAN",
            &[],
            false
        ));

        assert!(!blank_page_should_delete(
            &[swp.clone()],
            "4130",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[swp.clone()],
            "4130.",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[training.clone()],
            "4130",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(
            &[training.clone()],
            "Employee Label 3710extra",
            &[],
            false
        ));
        assert!(blank_page_should_delete(
            &[accounts.clone()],
            "4130",
            &[],
            false
        ));
        assert!(blank_page_should_delete(&[swp.clone()], "12", &[], false));
        assert!(blank_page_should_delete(
            &[swp.clone()],
            "12345",
            &[],
            false
        ));
        assert!(blank_page_should_delete(&[swp.clone()], "????", &[], false));
        assert!(blank_page_should_delete(
            &[swp.clone()],
            "BAYFORD-500560",
            &[],
            false
        ));

        let mut vendor_only = accounts_fields_template();
        vendor_only.id = "invoice".into();
        vendor_only.classification.keywords.clear();
        vendor_only.delete_blank_pages = true;
        assert!(!blank_page_should_delete(
            &[vendor_only],
            "BAYFORD-500560",
            &[],
            false
        ));
    }

    #[test]
    fn jobcard_blank_phrase_deletes_the_no_drawing_notice() {
        let job = load_repo_template("Production_jobcard.json");
        let stock = load_repo_template("Production_stockcycle.json");
        assert_eq!(
            job.blank_phrases,
            vec!["No Current Drawing linked to this Code".to_string()]
        );
        let notice = "No Current Drawing linked to this Code.\nPlease ensure you have a current drawing\nbefore you start any work on this jobcard.\n";
        assert!(classify(&[job.clone()], notice, &[]).is_some());
        assert!(blank_page_should_delete(
            &[job.clone(), stock.clone()],
            notice,
            &[],
            true
        ));
        assert!(blank_page_should_delete(
            &[job.clone()],
            "no   current\ndrawing linked to this code",
            &[],
            false
        ));
        assert!(!blank_page_should_delete(&[stock], notice, &[], false));
        assert!(!blank_page_should_delete(
            &[job.clone()],
            "Job Number: 17975654\nJob Qty 350",
            &[],
            true
        ));
        assert!(!blank_page_should_delete(
            &[job],
            "No Current Drawing linked to thisCode",
            &[],
            false
        ));
    }

    #[test]
    fn merge_flag_is_jobcard_sticker_or_absent() {
        let phrases = vec!["No Current Drawing linked to this Code".to_string()];
        let notice =
            "No Current Drawing linked to this Code.\nPlease ensure you have a current drawing\n";
        let form = "Job Number 17925237\nReceipted\nProcess(Machine)\nPieces/Length\n";
        let drawing = "Job Number 17925237\nDRAWING SYMBOLS LEGEND\n";

        let mut job = load_repo_template("Production_jobcard.json");
        let accounts = load_repo_template("Accounts_AccountsAP.json");
        let swp = load_repo_template("WHS_SWP.json");
        assert_eq!(merge_kind(&job), Some(MergeKind::Jobcard));
        assert_eq!(merge_kind(&accounts), Some(MergeKind::Sticker));
        assert_eq!(merge_kind(&swp), None);
        job.merge = Some("nope".into());
        assert_eq!(merge_kind(&job), None);
        job.merge = Some(" STICKER ".into());
        assert_eq!(merge_kind(&job), Some(MergeKind::Sticker));

        assert_eq!(sticker_action(true, true, true), StickerAction::Start);
        assert_eq!(sticker_action(false, false, true), StickerAction::Append);
        assert_eq!(sticker_action(false, false, false), StickerAction::Leave);
        assert_eq!(sticker_action(false, true, true), StickerAction::Leave);

        assert_eq!(
            plan_jobcard_merge(&phrases, form, drawing),
            JobcardPlan::Both {
                first_then_second: true
            }
        );
        assert_eq!(
            plan_jobcard_merge(&phrases, drawing, form),
            JobcardPlan::Both {
                first_then_second: false
            }
        );
        assert_eq!(
            plan_jobcard_merge(&phrases, form, notice),
            JobcardPlan::KeepFirst
        );
        assert_eq!(
            plan_jobcard_merge(&phrases, notice, form),
            JobcardPlan::KeepSecond
        );
        assert_eq!(
            plan_jobcard_merge(&phrases, notice, notice),
            JobcardPlan::KeepNone
        );
        assert_eq!(
            plan_jobcard_merge(&phrases, drawing, "Job Number 17925237\nborder only"),
            JobcardPlan::Both {
                first_then_second: true
            }
        );
    }

    #[test]
    fn shipped_templates_set_delete_blank_pages() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../templates");
        for name in [
            "WHS_SWP.json",
            "Accounts_AccountsAP.json",
            "HR_TrainingPlan.json",
        ] {
            let template: Template =
                serde_json::from_str(&std::fs::read_to_string(root.join(name)).unwrap()).unwrap();
            assert!(template.delete_blank_pages, "{name}");
        }
        let example: Template =
            serde_json::from_str(&std::fs::read_to_string(root.join("example.json")).unwrap())
                .unwrap();
        assert!(!example.delete_blank_pages);
    }

    #[test]
    fn job_card_matches_either_label_and_auto_processes() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../templates/Production_jobcard.json");
        let template: Template =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(template.id, "Production_jobcard");
        assert_eq!(template.name, "Production Job Card");
        assert!(!template.require_review);
        assert!(template.split.is_none());
        assert!((template.confidence_threshold - 0.5).abs() < f64::EPSILON);
        assert_eq!(
            template.filehold.folder_path,
            "a Triple M/Scanned Files/Production"
        );
        assert_eq!(template.filehold.schema_name, "ScanProduction");

        let number = "Job Number: 17975654\nJob Qty 350";
        let jobno = "JobNo 1234567";
        let short = "Job Number 12345";
        let long = "Job Number 123456789";
        assert_eq!(
            classify(&[template.clone()], number, &[])
                .unwrap()
                .template
                .id,
            "Production_jobcard"
        );
        assert!(classify(&[template.clone()], jobno, &[]).is_some());
        assert!(classify(&[template.clone()], "Safe Work Procedure", &[]).is_none());
        assert!(classify(&[swp_template(), template.clone()], "SWPD: 20261207", &[]).is_some());
        assert_eq!(
            classify(&[swp_template(), template.clone()], number, &[])
                .unwrap()
                .template
                .id,
            "Production_jobcard"
        );

        let sidecar =
            ReviewSidecar::from_template(&template, number, String::new(), "1.pdf", "ocr", vec![]);
        assert_eq!(
            sidecar.fields["job_number"].value.as_deref(),
            Some("17975654")
        );
        assert_eq!(sidecar.status, "matched");
        assert!(routes_to_processed(&template, &sidecar));
        let mut blank =
            ReviewSidecar::from_template(&template, number, String::new(), "1.pdf", "ocr", vec![]);
        apply_part_code(&mut blank, None);
        assert_eq!(blank.fields["part_code"].value, None);
        assert_eq!(blank.status, "matched_incomplete");
        assert_eq!(blank.overall_confidence, sidecar.overall_confidence);
        assert!(!routes_to_processed(&template, &blank));
        let mut coded =
            ReviewSidecar::from_template(&template, number, String::new(), "1.pdf", "ocr", vec![]);
        apply_part_code(&mut coded, Some("4AHTRA0980L"));
        assert_eq!(
            coded.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980L")
        );
        assert_eq!(coded.overall_confidence, sidecar.overall_confidence);
        let coded_status = coded.status.clone();
        apply_part_description(&mut coded, Some("  HB TR ang 980[1021.8]6.36 L  "));
        assert_eq!(
            coded.fields["part_description"].value.as_deref(),
            Some("HB TR ang 980[1021.8]6.36 L")
        );
        assert_eq!(coded.status, coded_status);
        assert_eq!(coded.overall_confidence, sidecar.overall_confidence);
        apply_part_description(&mut coded, Some(" \n "));
        assert!(!coded.fields.contains_key("part_description"));
        assert_eq!(coded.status, coded_status);
        assert_eq!(coded.overall_confidence, sidecar.overall_confidence);

        assert_eq!(
            ReviewSidecar::from_template(&template, jobno, String::new(), "1.pdf", "ocr", vec![])
                .fields["job_number"]
                .value
                .as_deref(),
            Some("1234567")
        );
        assert!(ReviewSidecar::from_template(
            &template,
            short,
            String::new(),
            "1.pdf",
            "ocr",
            vec![]
        )
        .fields["job_number"]
            .value
            .is_none());
        assert!(ReviewSidecar::from_template(
            &template,
            long,
            String::new(),
            "1.pdf",
            "ocr",
            vec![]
        )
        .fields["job_number"]
            .value
            .is_none());
        assert!(!routes_to_processed(
            &template,
            &ReviewSidecar::from_template(&template, short, String::new(), "1.pdf", "ocr", vec![])
        ));

        assert_eq!(
            planned_archive_name(&template, &coded).as_deref(),
            Some("17975654.pdf")
        );
        let parts = prepare_filehold(&template, &coded).unwrap();
        assert_eq!(parts.document_name, "17975654");
        assert_eq!(parts.archive_name, "17975654.pdf");
        let file_date = today_dd_mm_yyyy();
        let metadata = parts.metadata.unwrap();
        assert_eq!(
            metadata,
            format!(
                r#"{{"Jobcard Number":"17975654","Part Code":"4AHTRA0980L","FileDate":"{file_date}"}}"#
            )
        );
        assert!(template.output.csv.is_none());
        assert!(render_output_csv(&template, &blank, "17975654.pdf").is_none());
        assert!(matches!(
            prepare_filehold(&template, &blank),
            Err(ref message) if message == "Part code is not ready"
        ));
        blank.fields.remove("part_code");
        assert!(matches!(
            prepare_filehold(&template, &blank),
            Err(ref message) if message == "Part code is not ready"
        ));
        blank.fields.insert(
            "part_code".into(),
            ExtractedField {
                value: Some("   ".into()),
                confidence: 0.0,
            },
        );
        assert!(matches!(
            prepare_filehold(&template, &blank),
            Err(ref message) if message == "Part code is not ready"
        ));
        let mut dirty = template.clone();
        dirty.filehold.metadata_fields = vec![
            FileHoldField {
                name: "Document Name".into(),
                value: "{job_number}".into(),
            },
            FileHoldField {
                name: "BatchNo".into(),
                value: "".into(),
            },
            FileHoldField {
                name: "Part Code".into(),
                value: "WRONG".into(),
            },
            FileHoldField {
                name: "Jobcard Number".into(),
                value: "WRONG".into(),
            },
        ];
        let dirty_parts = prepare_filehold(&dirty, &coded).unwrap();
        assert_eq!(dirty_parts.metadata.as_deref(), Some(metadata.as_str()));
        assert!(render_output_csv(&template, &coded, "17975654.pdf").is_none());
    }

    #[test]
    fn job_card_labels_match_forms_and_glued_drawings() {
        let template = load_repo_template("Production_jobcard.json");
        let stock = load_repo_template("Production_stockupdate.json");
        for text in [
            "Job Number 17975654",
            "JobNo 1234567",
            "Job No 17975654",
            "Created by PRO JobCard",
            "Job Card",
            "Drawing Job'Number 17975510 legend",
            "Jop;Number 17975961",
            "JOB-NUMBER 17975654",
            "job.card",
            "Jop Number 17975654",
            "Job\u{2019}Number 17975510",
        ] {
            assert_eq!(
                classify(&[template.clone(), stock.clone()], text, &[])
                    .unwrap()
                    .template
                    .id,
                "Production_jobcard",
                "{text}"
            );
        }
        assert!(classify(&[template.clone()], "JobNotes for the team", &[]).is_none());
        assert!(classify(&[template.clone()], "Safe Work Procedure", &[]).is_none());
        assert!(classify(&[template.clone()], "numerical job", &[]).is_none());

        let glued = ReviewSidecar::from_template(
            &template,
            "Drawing Job'Number 17975510 legend",
            String::new(),
            "1_034.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            glued.fields["job_number"].value.as_deref(),
            Some("17975510")
        );
        assert_eq!(glued.status, "matched");

        let jop = ReviewSidecar::from_template(
            &template,
            "Jop;Number 17975961",
            String::new(),
            "1_042.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(jop.fields["job_number"].value.as_deref(), Some("17975961"));

        let below = ReviewSidecar::from_template(
            &template,
            "Job Number: + 5\n17992834\n",
            String::new(),
            "1_011.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            below.fields["job_number"].value.as_deref(),
            Some("17992834")
        );
        assert_eq!(below.status, "matched");

        let right_wins = ReviewSidecar::from_template(
            &template,
            "Job Number 11111111\n17992834\n",
            String::new(),
            "right.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            right_wins.fields["job_number"].value.as_deref(),
            Some("11111111")
        );

        let cell_text = "Job Gy\n. Job Number: + . ' : - 5 — ot\n. . junk line\n17999999 later\n";
        let boxes = vec![
            ocr_word("Job", 373, 389, 41, 36),
            ocr_word("Number:", 426, 389, 99, 36),
            ocr_word("17992834", 207, 457, 361, 92),
            ocr_word("17999999", 800, 900, 100, 30),
        ];
        let cell = ReviewSidecar::from_template(
            &template,
            cell_text,
            String::new(),
            "1_011.pdf",
            "ocr",
            boxes,
        );
        assert_eq!(cell.fields["job_number"].value.as_deref(), Some("17992834"));

        let footer = ReviewSidecar::from_template(
            &template,
            "Created by PRO 04/12/2026 JobCard",
            String::new(),
            "1_015.pdf",
            "ocr",
            vec![],
        );
        assert!(footer.fields["job_number"].value.is_none());
        assert_eq!(footer.status, "matched_incomplete");
        assert!(!routes_to_processed(&template, &footer));

        let seven_on_next = ReviewSidecar::from_template(
            &template,
            "Job Number: +\n1234567\n",
            String::new(),
            "seven.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            seven_on_next.fields["job_number"].value.as_deref(),
            Some("1234567")
        );
        let seven_blocked = ReviewSidecar::from_template(
            &template,
            "Job Number: x\n1234567\n",
            String::new(),
            "blocked.pdf",
            "ocr",
            vec![],
        );
        assert!(seven_blocked.fields["job_number"].value.is_none());
        assert_eq!(seven_blocked.status, "matched_incomplete");
        assert!(!routes_to_processed(&template, &seven_blocked));
    }

    #[test]
    fn eight_digit_barcode_classifies_a_job_card_before_keywords() {
        let job = load_repo_template("Production_jobcard.json");
        let stock = load_repo_template("Production_stockupdate.json");
        let templates = [stock.clone(), job.clone()];
        let hit =
            classify_jobcard_barcode(&templates, &["JobCard".into(), " 17975654 ".into()]).unwrap();
        assert_eq!(hit.template.id, "Production_jobcard");
        assert_eq!(hit.keyword, "17975654");
        assert_eq!(hit.via, VIA_BARCODE);
        assert!(
            classify_jobcard_barcode(&[stock.clone(), job.clone()], &["1234567".into()]).is_none()
        );
        assert!(
            classify_jobcard_barcode(&[stock.clone(), job.clone()], &["123456789".into()])
                .is_none()
        );
        assert!(classify_jobcard_barcode(&[stock], &["17975654".into()]).is_none());
    }

    fn ocr_word(text: &str, x: u32, y: u32, w: u32, h: u32) -> crate::ocr::OcrBox {
        crate::ocr::OcrBox {
            text: text.to_string(),
            x,
            y,
            w,
            h,
            page: 1,
        }
    }

    #[test]
    fn job_card_barcode_is_the_primary_job_number() {
        let template = load_repo_template("Production_jobcard.json");
        let stock = load_repo_template("Production_stockupdate.json");
        assert!(wants_bottom_right_barcode(&template));
        assert!(!wants_bottom_right_barcode(&stock));
        let job = template
            .fields
            .iter()
            .find(|field| field.name == "job_number")
            .unwrap();
        let barcode = job.barcode.as_ref().unwrap();
        assert_eq!(barcode.region, "bottom-right");
        assert_eq!(barcode.label.as_deref(), Some("JobCard"));
        assert!(stock.fields.iter().all(|field| field.barcode.is_none()));

        let text = "Job Number 11111111\nJob Qty 10";
        let mut sidecar = ReviewSidecar::from_template(
            &template,
            text,
            String::new(),
            "1.pdf",
            "text-layer",
            vec![],
        );
        assert_eq!(
            sidecar.fields["job_number"].value.as_deref(),
            Some("11111111")
        );
        assert!(!apply_bottom_right_barcode(&template, &mut sidecar, &[]));
        assert_eq!(
            sidecar.fields["job_number"].value.as_deref(),
            Some("11111111")
        );
        assert!(!apply_bottom_right_barcode(
            &template,
            &mut sidecar,
            &["JobCard".into(), "12345".into(), "123456789".into()]
        ));
        assert_eq!(
            sidecar.fields["job_number"].value.as_deref(),
            Some("11111111")
        );
        assert_eq!(sidecar.status, "matched");

        assert!(apply_bottom_right_barcode(
            &template,
            &mut sidecar,
            &["nope".into(), "17975654".into()]
        ));
        assert_eq!(
            sidecar.fields["job_number"].value.as_deref(),
            Some("17975654")
        );
        assert_eq!(sidecar.fields["job_number"].confidence, 1.0);
        assert_eq!(sidecar.status, "matched");
        assert!(routes_to_processed(&template, &sidecar));
        assert_eq!(
            planned_archive_name(&template, &sidecar).as_deref(),
            Some("17975654.pdf")
        );

        let mut missing = ReviewSidecar::from_template(
            &template,
            "Job Number",
            String::new(),
            "1.pdf",
            "ocr",
            vec![],
        );
        assert!(missing.fields["job_number"].value.is_none());
        assert_eq!(missing.status, "matched_incomplete");
        assert!(apply_bottom_right_barcode(
            &template,
            &mut missing,
            &[" 123456 ".into()]
        ));
        assert_eq!(
            missing.fields["job_number"].value.as_deref(),
            Some("123456")
        );
        assert_eq!(missing.status, "matched");
        assert!(routes_to_processed(&template, &missing));

        let mut stock_sidecar = ReviewSidecar::from_template(
            &stock,
            "Batch No: 12345678",
            String::new(),
            "2.pdf",
            "ocr",
            vec![],
        );
        let before = stock_sidecar.fields["batch_no"].value.clone();
        assert!(!apply_bottom_right_barcode(
            &stock,
            &mut stock_sidecar,
            &["17975654".into()]
        ));
        assert_eq!(stock_sidecar.fields["batch_no"].value, before);
        assert!(stock_sidecar.fields.get("job_number").is_none());
    }

    #[test]
    fn rotated_title_block_classifies_a_job_card() {
        let job = load_repo_template("Production_jobcard.json");
        let stock = load_repo_template("Production_stockupdate.json");
        let templates = [stock.clone(), job.clone()];

        let labeled = classify_jobcard_rotated(&templates, "Job Number 17997682").unwrap();
        assert_eq!(labeled.template.id, "Production_jobcard");
        assert_eq!(labeled.keyword, "Job Number");
        assert_eq!(labeled.via, VIA_TEXT);

        let glued = classify_jobcard_rotated(&templates, "Jop;Number 17975516").unwrap();
        assert_eq!(glued.template.id, "Production_jobcard");
        assert_eq!(glued.keyword, "Job Number");
        assert_eq!(glued.via, VIA_TEXT);

        let card = classify_jobcard_rotated(&templates, "notes JobCard footer").unwrap();
        assert_eq!(card.template.id, "Production_jobcard");
        assert_eq!(card.via, VIA_TEXT);

        let digits = classify_jobcard_rotated(&templates, "rev (17997682) sheet").unwrap();
        assert_eq!(digits.template.id, "Production_jobcard");
        assert_eq!(digits.keyword, "17997682");
        assert_eq!(digits.via, VIA_TEXT);

        assert!(classify_jobcard_rotated(&templates, "JobNotes").is_none());
        assert!(classify_jobcard_rotated(&templates, "1234567").is_none());
        assert!(classify_jobcard_rotated(&templates, "123456789").is_none());
        assert!(classify_jobcard_rotated(&[stock.clone()], "Job Number 17997682").is_none());
        assert!(classify_jobcard_rotated(&[stock], "17997682").is_none());
    }

    #[test]
    fn rotated_title_fills_an_empty_job_number_from_the_strip_only() {
        let template = load_repo_template("Production_jobcard.json");
        let merged = ReviewSidecar::from_template(
            &template,
            "DE-BURR\nJob Number 17997682",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            merged.fields["job_number"].value.as_deref(),
            Some("17997682")
        );
        assert_eq!(merged.status, "matched");

        let mut seven = ReviewSidecar::from_template(
            &template,
            "Job Number 1234567",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert!(!fill_job_number_from_rotated_title(
            &template,
            &mut seven,
            "Job Number 1234567\n99999999"
        ));
        assert_eq!(seven.fields["job_number"].value.as_deref(), Some("1234567"));

        let mut card_only = ReviewSidecar::from_template(
            &template,
            "DE-BURR\nJobCard 17997682",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert!(card_only.fields["job_number"].value.is_none());
        assert!(fill_job_number_from_rotated_title(
            &template,
            &mut card_only,
            "JobCard 17997682"
        ));
        assert_eq!(
            card_only.fields["job_number"].value.as_deref(),
            Some("17997682")
        );
        assert_eq!(card_only.status, "matched");

        let mut bare = ReviewSidecar::from_template(
            &template,
            "DE-BURR",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert!(bare.fields["job_number"].value.is_none());
        assert!(fill_job_number_from_rotated_title(
            &template,
            &mut bare,
            "border 17997682 drawn"
        ));
        assert_eq!(bare.fields["job_number"].value.as_deref(), Some("17997682"));
        assert_eq!(bare.status, "matched");
        assert!(!fill_job_number_from_rotated_title(
            &template, &mut bare, "11111111"
        ));
        assert_eq!(bare.fields["job_number"].value.as_deref(), Some("17997682"));

        let mut short = ReviewSidecar::from_template(
            &template,
            "drawing",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert!(!fill_job_number_from_rotated_title(
            &template,
            &mut short,
            "123456789 1234567"
        ));
        assert!(short.fields["job_number"].value.is_none());
        assert_eq!(short.status, "matched_incomplete");

        let mut barcoded = ReviewSidecar::from_template(
            &template,
            "drawing",
            String::new(),
            "drawing.pdf",
            "ocr",
            vec![],
        );
        assert!(apply_bottom_right_barcode(
            &template,
            &mut barcoded,
            &["17975654".into()]
        ));
        assert!(!fill_job_number_from_rotated_title(
            &template,
            &mut barcoded,
            "17997682"
        ));
        assert_eq!(
            barcoded.fields["job_number"].value.as_deref(),
            Some("17975654")
        );

        let stock = load_repo_template("Production_stockupdate.json");
        let mut stock_side = ReviewSidecar::from_template(
            &stock,
            "Batch No: 12345678",
            String::new(),
            "stock.pdf",
            "ocr",
            vec![],
        );
        assert!(!fill_job_number_from_rotated_title(
            &stock,
            &mut stock_side,
            "17997682"
        ));
        assert!(stock_side.fields.get("job_number").is_none());
    }

    fn load_repo_template(name: &str) -> Template {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../templates")
            .join(name);
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn stock_update_and_cycle_count_replace_the_combined_stock_template() {
        let update = load_repo_template("Production_stockupdate.json");
        let cycle = load_repo_template("Production_stockcycle.json");
        let job = load_repo_template("Production_jobcard.json");
        assert_eq!(update.id, "Production_stockupdate");
        assert_eq!(update.name, "Stock Update List");
        assert_eq!(cycle.id, "Production_stockcycle");
        assert_eq!(cycle.name, "Stock Cycle Count");
        assert!(!update.require_review);
        assert!(!cycle.require_review);
        assert!(update.split.is_none());
        assert!(cycle.split.is_none());
        assert_eq!(update.classification.priority, 1);
        assert_eq!(cycle.classification.priority, 1);
        assert_eq!(update.classification.position.as_deref(), Some("top"));
        assert_eq!(cycle.classification.position.as_deref(), Some("top"));
        assert!(update.classification.match_mode.as_deref() == Some("any"));
        assert!(cycle.classification.match_mode.as_deref() == Some("any"));
        assert!(update.output.csv.is_none());
        assert!(cycle.output.csv.is_none());
        assert_eq!(
            update.output.rename.as_deref(),
            Some("{yyyymmdd}-{batch_no}.pdf")
        );
        assert_eq!(
            cycle.output.rename.as_deref(),
            Some("{yyyymmdd}-{part_code}.pdf")
        );
        assert_eq!(
            update.filehold.folder_path,
            "a Triple M/Scanned Files/StockCounts"
        );
        assert_eq!(update.filehold.folder_path, cycle.filehold.folder_path);
        assert_eq!(update.filehold.schema_name, "ScanProduction");
        assert_eq!(update.filehold.schema_name, cycle.filehold.schema_name);
        assert_eq!(
            update.paths.as_ref().unwrap().intake,
            job.paths.as_ref().unwrap().intake
        );
        assert_eq!(
            cycle.paths.as_ref().unwrap().outbound,
            job.paths.as_ref().unwrap().outbound
        );
        assert_eq!(
            update
                .fields
                .iter()
                .map(|field| field.name.as_str())
                .collect::<Vec<_>>(),
            vec!["batch_no"]
        );
        assert_eq!(
            cycle
                .fields
                .iter()
                .map(|field| field.name.as_str())
                .collect::<Vec<_>>(),
            vec!["part_code"]
        );

        let loaded = load_templates(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../templates")
                .as_path(),
        )
        .unwrap();
        assert!(loaded
            .iter()
            .all(|template| template.id != "Production_stock"));
        let job_index = loaded
            .iter()
            .position(|template| template.id == "Production_jobcard")
            .unwrap();
        let cycle_index = loaded
            .iter()
            .position(|template| template.id == "Production_stockcycle")
            .unwrap();
        let update_index = loaded
            .iter()
            .position(|template| template.id == "Production_stockupdate")
            .unwrap();
        assert!(job_index < cycle_index);
        assert!(cycle_index < update_index);

        let templates = [job.clone(), cycle.clone(), update.clone()];
        let mixed = "\
Stock Update List
Job Number 17975654
JobNo 17975654
Batch No: 12345678
Part Code: 4AHTRA0980L
";
        assert_eq!(
            classify(&templates, mixed, &[]).unwrap().template.id,
            "Production_stockupdate"
        );
        assert_eq!(
            classify(&templates, "Job Number 17975654", &[])
                .unwrap()
                .template
                .id,
            "Production_jobcard"
        );
        assert_eq!(
            classify(&templates, "Stock Cycle Count\nCode: 4AHTRA0980L", &[])
                .unwrap()
                .template
                .id,
            "Production_stockcycle"
        );
        for label in [
            "Stock Adjustment List",
            "Stock Count Cycle Check",
            "Batch No:",
            "Code:",
            "Safe Work Procedure",
        ] {
            assert!(
                classify(&[update.clone(), cycle.clone()], label, &[]).is_none(),
                "{label}"
            );
        }
        let buried = format!(
            "{}Stock Update List\nBatch No: 12345678\n",
            "line\n".repeat(20)
        );
        assert!(classify(&[update.clone()], &buried, &[]).is_none());

        let sidecar =
            ReviewSidecar::from_template(&update, mixed, String::new(), "1.pdf", "ocr", vec![]);
        assert_eq!(
            sidecar.fields["batch_no"].value.as_deref(),
            Some("12345678")
        );
        assert!(sidecar.fields.get("part_code").is_none());
        assert!(sidecar.fields.get("job_number").is_none());
        assert!(sidecar.fields.get("document_name").is_none());
        assert_eq!(sidecar.status, "matched");
        assert!((sidecar.overall_confidence - 1.0).abs() < f64::EPSILON);
        assert!(routes_to_processed(&update, &sidecar));
        let update_name = format!("{}-12345678", today_yyyymmdd());
        assert_eq!(
            planned_archive_name(&update, &sidecar).as_deref(),
            Some(format!("{update_name}.pdf").as_str())
        );
        let parts = prepare_filehold(&update, &sidecar).unwrap();
        assert_eq!(parts.document_name, update_name);
        assert_eq!(parts.archive_name, format!("{update_name}.pdf"));
        assert_eq!(parts.folder_path, "a Triple M/Scanned Files/StockCounts");
        assert_eq!(parts.schema_name, "ScanProduction");
        let file_date = today_dd_mm_yyyy();
        assert_eq!(
            parts.metadata.as_deref(),
            Some(format!(r#"{{"FileDate":"{file_date}"}}"#).as_str())
        );
        assert!(render_output_csv(&update, &sidecar, "ignored.pdf").is_none());

        let mut stickered =
            ReviewSidecar::from_template(&update, mixed, String::new(), "1.pdf", "ocr", vec![]);
        stickered.fields.insert(
            "swpd".into(),
            ExtractedField {
                value: Some("19990131".into()),
                confidence: 1.0,
            },
        );
        assert_eq!(
            planned_archive_name(&update, &stickered).as_deref(),
            Some(format!("{update_name}.pdf").as_str())
        );

        let batch_only = "Stock Update List\nBatch No: 654321";
        let batch_sidecar = ReviewSidecar::from_template(
            &update,
            batch_only,
            String::new(),
            "2.pdf",
            "ocr",
            vec![],
        );
        assert!(batch_sidecar.fields.get("part_code").is_none());
        assert!(batch_sidecar.fields.get("job_number").is_none());
        let batch_parts = prepare_filehold(&update, &batch_sidecar).unwrap();
        assert_eq!(
            batch_parts.metadata.as_deref(),
            Some(format!(r#"{{"FileDate":"{file_date}"}}"#).as_str())
        );
        assert_eq!(
            batch_parts.archive_name,
            format!("{}-654321.pdf", today_yyyymmdd())
        );
        assert!(!batch_parts.metadata.unwrap().contains("Jobcard Number"));
        assert!(!batch_parts.document_name.contains("BatchNo"));
        assert_eq!(batch_sidecar.status, "matched");
        assert!(routes_to_processed(&update, &batch_sidecar));

        for text in [
            "Stock Update List\nBatch No: 12345",
            "Stock Update List\nBatch No: 123456789",
        ] {
            let sidecar =
                ReviewSidecar::from_template(&update, text, String::new(), "4.pdf", "ocr", vec![]);
            assert!(sidecar.fields["batch_no"].value.is_none(), "{text}");
            assert!(sidecar.fields.get("part_code").is_none(), "{text}");
            assert!(sidecar.fields.get("job_number").is_none(), "{text}");
            assert_eq!(sidecar.status, "matched_incomplete");
            assert!(!routes_to_processed(&update, &sidecar));
        }

        let cycle_text = "\
Stock Cycle Count
Code: 4AHTRA0980L
Job Number 17975654
Batch No: 12345678
";
        let cycle_sidecar = ReviewSidecar::from_template(
            &cycle,
            cycle_text,
            String::new(),
            "cycle.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            cycle_sidecar.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980L")
        );
        assert!(cycle_sidecar.fields.get("batch_no").is_none());
        assert!(cycle_sidecar.fields.get("job_number").is_none());
        assert_eq!(cycle_sidecar.status, "matched");
        assert!(routes_to_processed(&cycle, &cycle_sidecar));
        let cycle_name = format!("{}-4AHTRA0980L", today_yyyymmdd());
        let cycle_parts = prepare_filehold(&cycle, &cycle_sidecar).unwrap();
        assert_eq!(cycle_parts.archive_name, format!("{cycle_name}.pdf"));
        assert_eq!(
            cycle_parts.metadata.as_deref(),
            Some(format!(r#"{{"Part Code":"4AHTRA0980L","FileDate":"{file_date}"}}"#).as_str())
        );
        let cycle_meta = cycle_parts.metadata.unwrap();
        assert!(!cycle_meta.contains("Jobcard Number"));
        assert!(!cycle_meta.contains("BatchNo"));

        let hyphen = ReviewSidecar::from_template(
            &cycle,
            "Stock Cycle Count\nCode: ABC-12 leftover",
            String::new(),
            "hyphen.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(hyphen.fields["part_code"].value.as_deref(), Some("ABC-12"));

        let labelled = ReviewSidecar::from_template(
            &cycle,
            "Stock Cycle Count\nPart Code: 4AHTRA0980R",
            String::new(),
            "labelled.pdf",
            "ocr",
            vec![],
        );
        assert_eq!(
            labelled.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980R")
        );

        let barcode = ReviewSidecar::from_template(
            &cycle,
            "Stock Cycle Count\nBarcode: 4AHTRA0980L",
            String::new(),
            "barcode.pdf",
            "ocr",
            vec![],
        );
        assert!(barcode.fields["part_code"].value.is_none());
        assert_eq!(barcode.status, "matched_incomplete");
        assert!(!routes_to_processed(&cycle, &barcode));

        let mut described = ReviewSidecar::from_template(
            &cycle,
            cycle_text,
            String::new(),
            "cycle.pdf",
            "ocr",
            vec![],
        );
        apply_part_description(&mut described, Some("HB TR ang 980 L"));
        assert_eq!(described.status, "matched");
        assert_eq!(
            described.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980L")
        );
        assert_eq!(
            described.fields["part_description"].value.as_deref(),
            Some("HB TR ang 980 L")
        );
        assert!(routes_to_processed(&cycle, &described));
        apply_part_description(&mut described, None);
        assert!(described.fields.get("part_description").is_none());
        assert_eq!(
            described.fields["part_code"].value.as_deref(),
            Some("4AHTRA0980L")
        );
        assert_eq!(described.status, "matched");
        assert!(routes_to_processed(&cycle, &described));
    }
}
