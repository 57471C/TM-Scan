//! Document templates loaded from the configured templates directory.
//!
//! A template matches when the OCR text contains every classification
//! keyword. Whitespace and case are ignored. If several templates match,
//! the one with the most keywords wins.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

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
#[allow(dead_code)]
pub struct Field {
    pub name: String,
    pub anchor: String,
    pub extract: String,
    pub direction: String,
    pub required: bool,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
pub struct Output {
    #[serde(rename = "type")]
    pub output_type: String,
    pub path: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct ReviewSidecar {
    pub template_id: Option<String>,
    pub status: String,
    pub ocr_preview: String,
}

impl ReviewSidecar {
    pub fn new(template_id: Option<String>, ocr_preview: String) -> Self {
        let status = if template_id.is_some() {
            "matched"
        } else {
            "unmatched"
        };
        Self {
            template_id,
            status: status.to_string(),
            ocr_preview,
        }
    }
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
    let mut body = serde_json::to_vec_pretty(sidecar).context("Failed to encode review sidecar")?;
    body.push(b'\n');
    tokio::fs::write(&path, &body)
        .await
        .with_context(|| format!("Failed to write review sidecar {}", path.display()))?;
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
    fn sidecar_status_follows_template_id() {
        let matched = ReviewSidecar::new(Some("staff-form".to_string()), "preview".to_string());
        let json = serde_json::to_value(&matched).unwrap();
        assert_eq!(json["template_id"], "staff-form");
        assert_eq!(json["status"], "matched");
        assert_eq!(json["ocr_preview"], "preview");

        let unmatched = ReviewSidecar::new(None, String::new());
        let json = serde_json::to_value(&unmatched).unwrap();
        assert!(json["template_id"].is_null());
        assert_eq!(json["status"], "unmatched");
        assert_eq!(json["ocr_preview"], "");
    }

    #[tokio::test]
    async fn writes_sidecar_beside_the_pdf() {
        let dir = scratch_dir();
        let pdf = dir.join("scan.pdf");
        fs::write(&pdf, b"pdf").unwrap();
        let sidecar = ReviewSidecar::new(None, "first page".to_string());
        let written = write_review_sidecar(&pdf, &sidecar).await.unwrap();
        assert_eq!(written, dir.join("scan.json"));
        let body = fs::read_to_string(&written).unwrap();
        let json: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert!(json["template_id"].is_null());
        assert_eq!(json["status"], "unmatched");
        assert_eq!(json["ocr_preview"], "first page");
        let _ = fs::remove_dir_all(&dir);
    }
}
