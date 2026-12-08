//! Document templates loaded from the configured templates directory.
//!
//! A template matches when the OCR text contains every classification
//! keyword. Whitespace and case are ignored. If several templates match,
//! the one with the most keywords wins.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

// Deserialized with each template. Classification uses `id` and `classification`.
#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct Template {
    pub id: String,
    pub name: String,
    pub classification: Classification,
    pub fields: Vec<Field>,
    pub output: Output,
    pub confidence_threshold: f64,
}

#[derive(Debug, Deserialize)]
pub struct Classification {
    pub keywords: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct Field {
    pub name: String,
    pub anchor: String,
    pub extract: String,
    /// Present on templates. Extraction follows `extract`, not direction.
    #[allow(dead_code)]
    pub direction: String,
    pub required: bool,
    /// Optional digit-length constraints for `extract: "numerals"`.
    #[serde(default)]
    pub min_digits: Option<usize>,
    #[serde(default)]
    pub max_digits: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct Output {
    #[serde(rename = "type")]
    pub output_type: String,
    pub path: String,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ExtractedField {
    pub value: Option<String>,
    pub confidence: f64,
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ReviewSidecar {
    pub template_id: Option<String>,
    pub status: String,
    pub ocr_preview: String,
    pub fields: BTreeMap<String, ExtractedField>,
    pub overall_confidence: f64,
    /// Original PDF filename, not the directory it was found in.
    pub source_file: String,
    /// UTC time the sidecar was built, `YYYY-MM-DDTHH:MM:SS.mmmZ`.
    pub processed_at: String,
    /// `text-layer` or `ocr`. A failed extraction is recorded as `ocr`.
    pub extraction_method: String,
}

impl ReviewSidecar {
    pub fn unmatched(ocr_preview: String, source_file: &str, extraction_method: &str) -> Self {
        Self {
            template_id: None,
            status: "unmatched".to_string(),
            ocr_preview,
            fields: BTreeMap::new(),
            overall_confidence: 0.0,
            source_file: source_file.to_string(),
            processed_at: processed_at_now(),
            extraction_method: extraction_method.to_string(),
        }
    }

    pub fn from_template(
        template: &Template,
        text: &str,
        ocr_preview: String,
        source_file: &str,
        extraction_method: &str,
    ) -> Self {
        let fields = extract_fields(template, text);
        let incomplete = template.fields.iter().any(|field| {
            field.required
                && fields
                    .get(&field.name)
                    .map(field_is_missing)
                    .unwrap_or(true)
        });
        let overall_confidence = average_confidence(&fields);
        Self {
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
        }
    }
}

fn processed_at_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format_iso8601_utc(now.as_secs(), now.subsec_millis())
}

/// UTC timestamp with millisecond precision. `Z` is the ISO-8601 UTC designator.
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

/// Howard Hinnant's `civil_from_days`. `days` counts from the Unix epoch.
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

pub fn extract_fields(template: &Template, text: &str) -> BTreeMap<String, ExtractedField> {
    let mut fields = BTreeMap::new();
    for field in &template.fields {
        fields.insert(field.name.clone(), extract_field(field, text));
    }
    fields
}

fn extract_field(field: &Field, text: &str) -> ExtractedField {
    let Some(after) = find_anchor_end(text, &field.anchor) else {
        return ExtractedField {
            value: None,
            confidence: 0.0,
        };
    };
    let value = match field.extract.as_str() {
        "numerals" => extract_numerals(text, after, field.min_digits, field.max_digits),
        "next_line" => extract_next_line(text, after),
        _ => extract_rest_of_line(text, after),
    };
    // A required field with nothing after the anchor is missing, same as a
    // missing anchor: confidence 0.0 and the document is incomplete.
    let confidence = if field.required && value.trim().is_empty() {
        0.0
    } else if value.trim().is_empty() {
        0.0
    } else {
        1.0
    };
    ExtractedField {
        value: if value.is_empty() { None } else { Some(value) },
        confidence,
    }
}

/// Fully matched, and the average field confidence is strictly above the
/// template threshold. Equal to the threshold stays in review.
pub fn routes_to_processed(template: &Template, sidecar: &ReviewSidecar) -> bool {
    sidecar.status == "matched" && sidecar.overall_confidence > template.confidence_threshold
}

/// Append one CSV row for this document. Relative output paths are resolved
/// from the templates directory. The header is written only when the file is
/// created or empty.
pub async fn append_output_csv(
    template: &Template,
    templates_dir: &Path,
    sidecar: &ReviewSidecar,
) -> Result<PathBuf> {
    // Callers route on this too. The check lives here so a partial match,
    // or a match that only meets the threshold, cannot append a row.
    if !routes_to_processed(template, sidecar) {
        anyhow::bail!(
            "template {} is not a full match above the confidence threshold (status {}, confidence {})",
            template.id,
            sidecar.status,
            sidecar.overall_confidence
        );
    }
    if !template.output.output_type.eq_ignore_ascii_case("csv") {
        anyhow::bail!(
            "template {} output type {:?} is not csv",
            template.id,
            template.output.output_type
        );
    }
    if template.output.path.trim().is_empty() {
        anyhow::bail!("template {} has an empty CSV path", template.id);
    }

    let path = resolve_output_path(Path::new(&template.output.path), templates_dir);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            tokio::fs::create_dir_all(parent)
                .await
                .with_context(|| format!("Failed to create CSV directory {}", parent.display()))?;
        }
    }

    let write_header = match tokio::fs::metadata(&path).await {
        Ok(meta) => meta.len() == 0,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => true,
        Err(err) => {
            return Err(err).with_context(|| format!("Failed to stat CSV {}", path.display()));
        }
    };

    let mut body = String::new();
    if write_header {
        let header = template
            .fields
            .iter()
            .map(|field| csv_cell(&field.name))
            .collect::<Vec<_>>()
            .join(",");
        body.push_str(&header);
        body.push('\n');
    }
    let row = template
        .fields
        .iter()
        .map(|field| {
            let value = sidecar
                .fields
                .get(&field.name)
                .and_then(|extracted| extracted.value.as_deref())
                .unwrap_or("");
            csv_cell(value)
        })
        .collect::<Vec<_>>()
        .join(",");
    body.push_str(&row);
    body.push('\n');

    // std::fs completes the write before returning. tokio::fs::File can drop
    // the handle before the bytes are visible to the next append.
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .with_context(|| format!("Failed to open CSV {}", path.display()))?;
    use std::io::Write;
    file.write_all(body.as_bytes())
        .with_context(|| format!("Failed to append CSV row to {}", path.display()))?;
    Ok(path)
}

fn resolve_output_path(path: &Path, templates_dir: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        templates_dir.join(path)
    };
    normalize_path(&joined)
}

fn normalize_path(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn csv_cell(value: &str) -> String {
    if value.contains(['"', ',', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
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

/// Byte index just after the first anchor match. The search ignores case,
/// and whitespace inside the anchor matches any whitespace in the OCR text.
fn find_anchor_end(text: &str, anchor: &str) -> Option<usize> {
    let anchor = anchor_pattern(anchor);
    if anchor.is_empty() {
        return None;
    }
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    (0..chars.len()).find_map(|start| match_anchor_at(&chars, start, &anchor))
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

fn match_anchor_at(text: &[(usize, char)], start: usize, anchor: &[char]) -> Option<usize> {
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
            || !chars_eq_ignore_case(text[text_index].1, anchor[anchor_index])
        {
            return None;
        }
        text_index += 1;
        anchor_index += 1;
    }
    let (byte, ch) = text[text_index - 1];
    Some(byte + ch.len_utf8())
}

fn chars_eq_ignore_case(left: char, right: char) -> bool {
    if left == right || left.eq_ignore_ascii_case(&right) {
        return true;
    }
    let left: String = left.to_lowercase().collect();
    let right: String = right.to_lowercase().collect();
    left == right
}

/// Skip spaces and punctuation after the anchor, then take the following digits.
/// If min_digits / max_digits are set and the result doesn't fit, return empty.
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

fn read_template(path: &Path) -> Result<Template> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("Failed to read template {}", path.display()))?;
    serde_json::from_str(&text)
        .with_context(|| format!("Failed to parse template {}", path.display()))
}

pub fn find_match<'a>(templates: &'a [Template], text: &str) -> Option<&'a Template> {
    let haystack = normalize(text);
    let mut best: Option<(usize, &'a Template)> = None;
    for template in templates {
        let Some(hits) = keyword_hits(template, &haystack) else {
            continue;
        };
        match best {
            Some((best_hits, _)) if hits <= best_hits => {}
            _ => best = Some((hits, template)),
        }
    }
    best.map(|(_, template)| template)
}

fn keyword_hits(template: &Template, haystack: &str) -> Option<usize> {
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
    if keywords.iter().all(|keyword| haystack.contains(keyword)) {
        Some(keywords.len())
    } else {
        None
    }
}

fn normalize(text: &str) -> String {
    text.split_whitespace()
        .map(|part| part.to_lowercase())
        .collect::<Vec<_>>()
        .join(" ")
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
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn scratch_dir() -> PathBuf {
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("tm-scan-tpl-{}-{}", std::process::id(), n));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn example_json() -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../templates/example.json");
        fs::read_to_string(path).unwrap()
    }

    #[test]
    fn example_template_matches_the_schema() {
        let template: Template = serde_json::from_str(&example_json()).unwrap();
        assert_eq!(template.id, "staff-form");
        assert_eq!(template.name, "Staff Form Example");
        assert_eq!(
            template.classification.keywords,
            vec!["Staff Number", "Employee Details"]
        );
        assert_eq!(template.fields.len(), 2);
        assert_eq!(template.fields[0].name, "staff_number");
        assert_eq!(template.fields[0].anchor, "Staff Number");
        assert_eq!(template.fields[0].extract, "numerals");
        assert_eq!(template.fields[0].direction, "right");
        assert!(template.fields[0].required);
        assert_eq!(template.fields[1].name, "full_name");
        assert_eq!(template.fields[1].anchor, "Name");
        assert_eq!(template.fields[1].extract, "next_line");
        assert_eq!(template.fields[1].direction, "below");
        assert!(template.fields[1].required);
        assert_eq!(template.output.output_type, "csv");
        assert_eq!(template.output.path, "../processed/staff.csv");
        assert!((template.confidence_threshold - 0.8).abs() < 1e-9);
    }

    #[test]
    fn numerals_respect_min_max_digits() {
        let text = "SWPD: 20261012 DocID 32 Employee Number 1426";
        // exactly 8
        assert_eq!(extract_numerals(text, 6, Some(8), Some(8)), "20261012");
        // too short rejected
        assert_eq!(extract_numerals(text, 6, Some(9), Some(9)), "");
        // DocID 1-5
        let after_doc = text.find("DocID").unwrap() + 5;
        assert_eq!(extract_numerals(text, after_doc, Some(1), Some(5)), "32");
        // employee 3-4
        let after_emp = text.find("Employee Number").unwrap() + 15;
        assert_eq!(extract_numerals(text, after_emp, Some(3), Some(4)), "1426");
    }
}
