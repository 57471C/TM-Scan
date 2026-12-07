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
        "numerals" => extract_numerals(text, after),
        "next_line" => extract_next_line(text, after),
        _ => extract_rest_of_line(text, after),
    };
    // A required field with nothing after the anchor is missing, same as a
    // missing anchor: confidence 0.0 and the document is incomplete.
    let confidence = if field.required && value.trim().is_empty() {
        0.0
    } else {
        1.0
    };
    ExtractedField {
        value: Some(value),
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
fn extract_numerals(text: &str, after: usize) -> String {
    let mut chars = text[after..].chars().peekable();
    while let Some(ch) = chars.peek().copied() {
        if ch.is_whitespace() || ch.is_ascii_punctuation() {
            chars.next();
            continue;
        }
        break;
    }
    chars.take_while(|ch| ch.is_ascii_digit()).collect()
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
    fn loads_only_json_files_in_sorted_order() {
        let dir = scratch_dir();
        fs::write(
            dir.join("b.json"),
            example_json().replace("staff-form", "b"),
        )
        .unwrap();
        fs::write(
            dir.join("a.json"),
            example_json().replace("staff-form", "a"),
        )
        .unwrap();
        fs::write(dir.join("notes.txt"), "ignore me").unwrap();
        fs::create_dir(dir.join("nested")).unwrap();
        fs::write(dir.join("nested").join("c.json"), example_json()).unwrap();

        let templates = load_templates(&dir).unwrap();
        let ids: Vec<_> = templates.iter().map(|t| t.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b"]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn invalid_template_names_the_file() {
        let dir = scratch_dir();
        fs::write(dir.join("broken.json"), "{").unwrap();
        let err = load_templates(&dir).unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("broken.json"), "{msg}");
        assert!(msg.contains("parse"), "{msg}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn matches_when_every_keyword_is_present() {
        let template: Template = serde_json::from_str(&example_json()).unwrap();
        let templates = vec![template];
        let text = "Header\nStaff   Number: 42\nEmployee\nDetails\nName\nAda";
        let matched = find_match(&templates, text).unwrap();
        assert_eq!(matched.id, "staff-form");
        assert!(find_match(&templates, "Staff Number only").is_none());
        assert!(find_match(&templates, "nothing useful").is_none());
    }

    #[test]
    fn prefers_the_template_with_more_keywords() {
        let specific: Template = serde_json::from_str(&example_json()).unwrap();
        let mut generic: Template = serde_json::from_str(&example_json()).unwrap();
        generic.id = "generic".to_string();
        generic.classification.keywords = vec!["Staff Number".to_string()];
        let templates = vec![generic, specific];
        let matched = find_match(&templates, "Staff Number and Employee Details").unwrap();
        assert_eq!(matched.id, "staff-form");
    }

    #[test]
    fn empty_keywords_do_not_match() {
        let mut template: Template = serde_json::from_str(&example_json()).unwrap();
        template.classification.keywords = vec!["  ".to_string()];
        assert!(find_match(&[template], "Staff Number").is_none());
    }

    #[test]
    fn extracts_numerals_next_line_and_rest_of_line() {
        let template: Template = serde_json::from_str(&example_json()).unwrap();
        let text = "\
staff   number: 0042
Employee Details
Department: Payroll

Name

  Ada Lovelace  ";
        let sidecar = ReviewSidecar::from_template(
            &template,
            text,
            "preview".to_string(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(sidecar.status, "matched");
        assert_eq!(sidecar.overall_confidence, 1.0);
        assert_eq!(
            sidecar.fields["staff_number"],
            ExtractedField {
                value: Some("0042".to_string()),
                confidence: 1.0,
            }
        );
        assert_eq!(
            sidecar.fields["full_name"],
            ExtractedField {
                value: Some("Ada Lovelace".to_string()),
                confidence: 1.0,
            }
        );

        let mut with_note = template;
        with_note.fields.push(Field {
            name: "department".to_string(),
            anchor: "Department:".to_string(),
            extract: "line".to_string(),
            direction: "right".to_string(),
            required: false,
        });
        let sidecar = ReviewSidecar::from_template(
            &with_note,
            text,
            "preview".to_string(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(
            sidecar.fields["department"].value.as_deref(),
            Some("Payroll")
        );
        assert_eq!(sidecar.fields["department"].confidence, 1.0);
    }

    #[test]
    fn numerals_skip_punctuation_then_stop_at_the_first_gap() {
        let mut template: Template = serde_json::from_str(&example_json()).unwrap();
        template.fields.truncate(1);
        let sidecar = ReviewSidecar::from_template(
            &template,
            "Staff Number ... 12 99",
            String::new(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(sidecar.fields["staff_number"].value.as_deref(), Some("12"));
        assert_eq!(sidecar.fields["staff_number"].confidence, 1.0);
    }

    #[test]
    fn missing_anchor_has_zero_confidence_and_incomplete_status() {
        let template: Template = serde_json::from_str(&example_json()).unwrap();
        let text = "Staff Number\nEmployee Details\n";
        let sidecar = ReviewSidecar::from_template(
            &template,
            text,
            "preview".to_string(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(sidecar.status, "matched_incomplete");
        assert_eq!(sidecar.template_id.as_deref(), Some("staff-form"));
        assert_eq!(
            sidecar.fields["staff_number"],
            ExtractedField {
                value: Some(String::new()),
                confidence: 0.0,
            }
        );
        assert_eq!(
            sidecar.fields["full_name"],
            ExtractedField {
                value: None,
                confidence: 0.0,
            }
        );

        let json = serde_json::to_value(&sidecar).unwrap();
        assert!(json["fields"]["full_name"]["value"].is_null());
        assert_eq!(json["fields"]["full_name"]["confidence"], 0.0);
        assert_eq!(json["fields"]["staff_number"]["confidence"], 0.0);
        assert_eq!(json["status"], "matched_incomplete");
        assert_eq!(json["overall_confidence"], 0.0);
    }

    #[test]
    fn optional_missing_field_stays_matched() {
        let mut template: Template = serde_json::from_str(&example_json()).unwrap();
        template.fields[1].required = false;
        let sidecar = ReviewSidecar::from_template(
            &template,
            "Staff Number: 7\nEmployee Details\n",
            String::new(),
            "form.pdf",
            "ocr",
        );
        assert_eq!(sidecar.status, "matched");
        assert_eq!(sidecar.fields["staff_number"].value.as_deref(), Some("7"));
        assert_eq!(sidecar.fields["full_name"].confidence, 0.0);
        assert_eq!(sidecar.overall_confidence, 0.5);
    }

    #[test]
    fn sidecar_status_follows_template_id() {
        let unmatched = ReviewSidecar::unmatched(String::new(), "scan.pdf", "ocr");
        let json = serde_json::to_value(&unmatched).unwrap();
        assert!(json["template_id"].is_null());
        assert_eq!(json["status"], "unmatched");
        assert_eq!(json["ocr_preview"], "");
        assert!(json["fields"].as_object().unwrap().is_empty());
        assert_eq!(json["overall_confidence"], 0.0);
        assert_eq!(json["source_file"], "scan.pdf");
        assert_eq!(json["extraction_method"], "ocr");
        assert!(is_iso8601_utc(json["processed_at"].as_str().unwrap()));
    }

    #[tokio::test]
    async fn writes_sidecar_beside_the_pdf() {
        let dir = scratch_dir();
        let pdf = dir.join("scan.pdf");
        fs::write(&pdf, b"pdf").unwrap();
        let sidecar = ReviewSidecar::unmatched("first page".to_string(), "scan.pdf", "ocr");
        let written = write_review_sidecar(&pdf, &sidecar).await.unwrap();
        assert_eq!(written, dir.join("scan.json"));
        let body = fs::read_to_string(&written).unwrap();
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(json["template_id"].is_null());
        assert_eq!(json["status"], "unmatched");
        assert_eq!(json["ocr_preview"], "first page");
        assert!(json["fields"].as_object().unwrap().is_empty());
        assert_eq!(json["overall_confidence"], 0.0);
        assert_eq!(json["source_file"], "scan.pdf");
        assert_eq!(json["extraction_method"], "ocr");
        assert!(is_iso8601_utc(json["processed_at"].as_str().unwrap()));
        let _ = fs::remove_dir_all(&dir);
    }

    fn matched_sidecar(template: &Template) -> ReviewSidecar {
        ReviewSidecar::from_template(
            template,
            "Staff Number: 0042\nEmployee Details\nName\nAda Lovelace\n",
            String::new(),
            "form.pdf",
            "text-layer",
        )
    }

    #[test]
    fn routes_to_processed_only_when_complete_and_above_threshold() {
        let template: Template = serde_json::from_str(&example_json()).unwrap();
        let sidecar = matched_sidecar(&template);
        assert_eq!(sidecar.status, "matched");
        assert!(sidecar.overall_confidence > template.confidence_threshold);
        assert!(routes_to_processed(&template, &sidecar));

        let mut at_threshold = template;
        at_threshold.confidence_threshold = sidecar.overall_confidence;
        assert!(!routes_to_processed(&at_threshold, &sidecar));

        let incomplete = ReviewSidecar::from_template(
            &at_threshold,
            "Staff Number\nEmployee Details\n",
            String::new(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(incomplete.status, "matched_incomplete");
        at_threshold.confidence_threshold = -1.0;
        assert!(!routes_to_processed(&at_threshold, &incomplete));
        assert!(!routes_to_processed(
            &at_threshold,
            &ReviewSidecar::unmatched(String::new(), "form.pdf", "ocr")
        ));
    }

    #[tokio::test]
    async fn appends_csv_rows_under_the_templates_directory() {
        let root = scratch_dir();
        let templates_dir = root.join("templates");
        fs::create_dir(&templates_dir).unwrap();
        let mut template: Template = serde_json::from_str(&example_json()).unwrap();
        template.output.path = "../processed/staff.csv".to_string();

        let mut sidecar = matched_sidecar(&template);
        sidecar.fields.get_mut("full_name").unwrap().value = Some("Ada, \"Lovelace\"".to_string());

        let csv_path = append_output_csv(&template, &templates_dir, &sidecar)
            .await
            .unwrap();
        assert_eq!(csv_path, root.join("processed").join("staff.csv"));
        append_output_csv(&template, &templates_dir, &sidecar)
            .await
            .unwrap();

        let body = fs::read_to_string(&csv_path).unwrap();
        assert_eq!(
            body,
            "staff_number,full_name\n0042,\"Ada, \"\"Lovelace\"\"\"\n0042,\"Ada, \"\"Lovelace\"\"\"\n"
        );

        template.output.output_type = "mssql".to_string();
        let err = append_output_csv(&template, &templates_dir, &sidecar)
            .await
            .unwrap_err();
        assert!(format!("{err:#}").contains("not csv"), "{err:#}");

        fs::write(&csv_path, b"").unwrap();
        template.output.output_type = "csv".to_string();
        append_output_csv(&template, &templates_dir, &sidecar)
            .await
            .unwrap();
        let rewritten = fs::read_to_string(&csv_path).unwrap();
        assert_eq!(
            rewritten,
            "staff_number,full_name\n0042,\"Ada, \"\"Lovelace\"\"\"\n"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn csv_cell_escapes_commas_quotes_and_newlines() {
        assert_eq!(csv_cell("plain"), "plain");
        assert_eq!(csv_cell("a,b"), "\"a,b\"");
        assert_eq!(csv_cell("say \"hi\""), "\"say \"\"hi\"\"\"");
        assert_eq!(csv_cell("line\nbreak\r"), "\"line\nbreak\r\"");
    }

    #[tokio::test]
    async fn csv_append_refuses_incomplete_and_threshold_matches() {
        let root = scratch_dir();
        let templates_dir = root.join("templates");
        fs::create_dir(&templates_dir).unwrap();
        let mut template: Template = serde_json::from_str(&example_json()).unwrap();
        template.output.path = "../processed/staff.csv".to_string();
        let csv_path = root.join("processed").join("staff.csv");

        let mut at_threshold = matched_sidecar(&template);
        at_threshold.overall_confidence = template.confidence_threshold;
        let err = append_output_csv(&template, &templates_dir, &at_threshold)
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("confidence threshold"),
            "{err:#}"
        );
        assert!(!csv_path.exists());

        let incomplete = ReviewSidecar::from_template(
            &template,
            "Staff Number\nEmployee Details\n",
            String::new(),
            "form.pdf",
            "text-layer",
        );
        assert_eq!(incomplete.status, "matched_incomplete");
        let err = append_output_csv(&template, &templates_dir, &incomplete)
            .await
            .unwrap_err();
        assert!(
            format!("{err:#}").contains("confidence threshold"),
            "{err:#}"
        );
        assert!(!csv_path.exists());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn iso8601_utc_matches_known_unix_times() {
        assert_eq!(format_iso8601_utc(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_iso8601_utc(1_700_000_000, 42),
            "2023-11-14T22:13:20.042Z"
        );
        assert!(is_iso8601_utc(&processed_at_now()));
    }

    fn is_iso8601_utc(value: &str) -> bool {
        let bytes = value.as_bytes();
        if bytes.len() != 24 {
            return false;
        }
        let digit = |index: usize| bytes[index].is_ascii_digit();
        bytes[4] == b'-'
            && bytes[7] == b'-'
            && bytes[10] == b'T'
            && bytes[13] == b':'
            && bytes[16] == b':'
            && bytes[19] == b'.'
            && bytes[23] == b'Z'
            && (0..4).all(digit)
            && (5..7).all(digit)
            && (8..10).all(digit)
            && (11..13).all(digit)
            && (14..16).all(digit)
            && (17..19).all(digit)
            && (20..23).all(digit)
    }
}
