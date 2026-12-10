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

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct Template {
    pub id: String,
    pub name: String,
    pub classification: Classification,
    pub fields: Vec<Field>,
    pub output: Output,
    pub confidence_threshold: f64,
    #[serde(default)]
    pub split: Option<String>,
    /// When true, always route to review even if confidence is high.
    /// Human verification is required before the document can be processed.
    #[serde(default)]
    pub require_review: bool,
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
    #[allow(dead_code)]
    pub direction: String,
    pub required: bool,
    #[serde(default)]
    pub min_digits: Option<usize>,
    #[serde(default)]
    pub max_digits: Option<usize>,
}

#[derive(Debug, Deserialize)]
pub struct CsvColumn {
    pub header: String,
    pub value: String,
}

#[derive(Debug, Deserialize)]
pub struct Output {
    #[serde(rename = "type")]
    pub output_type: String,
    pub path: String,
    #[serde(default)]
    pub rename: Option<String>,
    #[serde(default)]
    pub csv_columns: Vec<CsvColumn>,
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
    pub source_file: String,
    pub processed_at: String,
    pub extraction_method: String,
    #[serde(default)]
    pub ocr_boxes: Vec<crate::ocr::OcrBox>,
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
        let fields = extract_fields(template, text, &ocr_boxes);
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
            ocr_boxes,
        }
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

fn today_ddmmyyyy() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let days = (now.as_secs() / 86_400) as i64;
    let (year, month, day) = civil_from_days(days);
    format!("{day:02}/{month:02}/{year:04}")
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
    let Some(after) = find_anchor_end(text, &field.anchor) else {
        return ExtractedField {
            value: None,
            confidence: 0.0,
        };
    };
    let value = match field.extract.as_str() {
        "numerals" if is_doc_id_anchor(&field.anchor) => {
            extract_doc_id_number(text, after, field.min_digits, field.max_digits)
        }
        "numerals" => extract_numerals(text, after, field.min_digits, field.max_digits),
        "numerals_next_line" => {
            extract_staff_id(text, after, field.min_digits, field.max_digits)
        }
        "label_vendor" => extract_label_vendor(text, after, boxes),
        "label_order" => extract_label_order(text, after, boxes),
        "next_line" => extract_next_line(text, after),
        _ => extract_rest_of_line(text, after),
    };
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

fn find_label_token(text: &str, after: usize, boxes: &[crate::ocr::OcrBox]) -> Option<String> {
    for b in boxes {
        let t = b.text.trim();
        if is_word_numbers(t) {
            return Some(t.to_string());
        }
    }
    let rest = &text[after..];
    for word in rest.split_whitespace() {
        if is_word_numbers(word) {
            return Some(word.to_string());
        }
    }
    None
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

/// Returns true if the document should auto-route to processed.
/// Returns false if require_review is set (human must approve first).
pub fn routes_to_processed(template: &Template, sidecar: &ReviewSidecar) -> bool {
    if template.require_review {
        return false;
    }
    sidecar.status == "matched" && sidecar.overall_confidence > template.confidence_threshold
}

pub async fn append_output_csv(
    template: &Template,
    templates_dir: &Path,
    sidecar: &ReviewSidecar,
) -> Result<PathBuf> {
    if template.output.path.trim().is_empty() {
        return Ok(PathBuf::new());
    }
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

pub async fn write_per_file_csv(
    pdf_path: &Path,
    sidecar: &ReviewSidecar,
    template: Option<&Template>,
) -> Result<PathBuf> {
    let path = pdf_path.with_extension("csv");

    let body = if let Some(tpl) = template {
        if !tpl.output.csv_columns.is_empty() {
            build_custom_csv(tpl, sidecar)
        } else {
            build_simple_csv(sidecar)
        }
    } else {
        build_simple_csv(sidecar)
    };

    tokio::fs::write(&path, body)
        .await
        .with_context(|| format!("Failed to write per-file CSV {}", path.display()))?;
    Ok(path)
}

fn build_custom_csv(template: &Template, sidecar: &ReviewSidecar) -> String {
    let header = template
        .output
        .csv_columns
        .iter()
        .map(|col| csv_cell(&col.header))
        .collect::<Vec<_>>()
        .join(",");
    let row = template
        .output
        .csv_columns
        .iter()
        .map(|col| {
            let expanded = expand_placeholders(&col.value, sidecar);
            csv_cell(&expanded)
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("{header}\n{row}\n")
}

fn expand_placeholders(value: &str, sidecar: &ReviewSidecar) -> String {
    let mut out = value.to_string();
    if out.contains("{today}") {
        out = out.replace("{today}", &today_ddmmyyyy());
    }
    for (name, field) in &sidecar.fields {
        let placeholder = format!("{{{name}}}");
        if out.contains(&placeholder) {
            let val = field.value.as_deref().unwrap_or("");
            out = out.replace(&placeholder, val);
        }
    }
    out
}

fn build_simple_csv(sidecar: &ReviewSidecar) -> String {
    let mut keys: Vec<&String> = sidecar.fields.keys().collect();
    keys.sort();
    let header = keys.iter().map(|k| csv_cell(k)).collect::<Vec<_>>().join(",");
    let row = keys
        .iter()
        .map(|k| {
            let val = sidecar
                .fields
                .get(*k)
                .and_then(|f| f.value.as_deref())
                .unwrap_or("");
            csv_cell(val)
        })
        .collect::<Vec<_>>()
        .join(",");
    format!("{header}\n{row}\n")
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

fn find_anchor_end(text: &str, anchor: &str) -> Option<usize> {
    let pattern = anchor_pattern(anchor);
    if pattern.is_empty() {
        return None;
    }
    let doc_id = is_doc_id_anchor(anchor);
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    (0..chars.len()).find_map(|start| match_anchor_at(&chars, start, &pattern, doc_id))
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

/// After SWPD:, skip the 8-digit date line, then take the next 3–4 digit number.
/// An empty or non-matching line still leaves the two lines after that.
fn extract_staff_id(
    text: &str,
    after: usize,
    min_digits: Option<usize>,
    max_digits: Option<usize>,
) -> String {
    let lines: Vec<&str> = text[after..].lines().collect();
    let date_on_same = lines.first().is_some_and(|line| contains_digit_run(line, 8));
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

    #[test]
    fn label_extracts_vendor_and_order() {
        let text = "AccountsAP\nbarcode junk\nCOLES-284326056 invoice number";
        let after = text.find("AccountsAP").unwrap() + "AccountsAP".len();
        assert_eq!(extract_label_vendor(text, after, &[]), "COLES");
        assert_eq!(extract_label_order(text, after, &[]), "284326056");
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
        assert_eq!(
            field_value("4130 DocID\n97", &field).as_deref(),
            Some("97")
        );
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
    }

    #[test]
    fn require_review_blocks_auto_processed() {
        let template = Template {
            id: "swp".into(),
            name: "SWP".into(),
            classification: Classification { keywords: vec![] },
            fields: vec![],
            output: Output {
                output_type: "csv".into(),
                path: "".into(),
                rename: None,
                csv_columns: vec![],
            },
            confidence_threshold: 0.5,
            split: None,
            require_review: true,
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
        };
        assert!(!routes_to_processed(&template, &sidecar));
    }
}
