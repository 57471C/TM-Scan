//! Read the text of a PDF, preferring an embedded text layer.
//!
//! `pdftotext` pulls the existing text. When that text is empty or shorter
//! than [`MIN_TEXT_LAYER_CHARS`] non-whitespace characters, the first page is
//! rendered with `pdftoppm` and read with the `tesseract` CLI.
//!
//! [`ocr_pdf_force_ocr`] skips the text layer and always runs that render.
//! `process_pdf` uses it when a usable text layer matches no template, so a
//! sticker keyword that is not in the embedded text can still classify the PDF.

use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const RENDER_DPI: &str = "300";
/// Whitespace does not count. `pdftotext -layout` pads short pages with spaces.
const MIN_TEXT_LAYER_CHARS: usize = 50;

pub const METHOD_TEXT_LAYER: &str = "text-layer";
pub const METHOD_OCR: &str = "ocr";

static WORK_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

/// One Tesseract word, in pixels of the 300 DPI page image. Origin is the top left.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OcrBox {
    pub text: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    pub page: u32,
}

/// Text from a PDF and the method that produced it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedText {
    pub text: String,
    pub method: &'static str,
    /// Word boxes from the OCR pass. Empty when the text layer was used.
    pub boxes: Vec<OcrBox>,
}

pub async fn ocr_pdf(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || extract_text(&path))
        .await
        .context("Text extraction task panicked")?
}

/// Render the first page and read it with Tesseract, even when a text layer exists.
///
/// The returned method is [`METHOD_OCR`] and `boxes` are the Tesseract word boxes.
pub async fn ocr_pdf_force_ocr(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        ensure_pdf_file(&path)?;
        ocr_and_log(&path)
    })
    .await
    .context("Forced OCR task panicked")?
}

fn extract_text(path: &Path) -> Result<ExtractedText> {
    ensure_pdf_file(path)?;
    match text_layer(path) {
        Ok(text) if text_layer_is_usable(&text) => {
            tracing::info!("Extraction method for {:?}: {}", path, METHOD_TEXT_LAYER);
            Ok(ExtractedText {
                text,
                method: METHOD_TEXT_LAYER,
                boxes: Vec::new(),
            })
        }
        Ok(text) => {
            tracing::info!(
                "Text layer for {:?} has {} non-whitespace characters; falling back to ocr",
                path,
                meaningful_chars(&text)
            );
            ocr_and_log(path)
        }
        Err(err) => {
            tracing::warn!(
                "pdftotext failed for {:?}: {:#}; falling back to ocr",
                path,
                err
            );
            ocr_and_log(path)
        }
    }
}

fn ocr_and_log(path: &Path) -> Result<ExtractedText> {
    let (text, boxes) = ocr_first_page(path)?;
    tracing::info!(
        "Extraction method for {:?}: {} ({} word boxes)",
        path,
        METHOD_OCR,
        boxes.len()
    );
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
        boxes,
    })
}

fn text_layer_is_usable(text: &str) -> bool {
    meaningful_chars(text) >= MIN_TEXT_LAYER_CHARS
}

fn meaningful_chars(text: &str) -> usize {
    text.chars().filter(|ch| !ch.is_whitespace()).count()
}

fn text_layer(path: &Path) -> Result<String> {
    let output = Command::new("pdftotext")
        .args(["-layout", "-enc", "UTF-8", "-eol", "unix", "-nopgbrk"])
        .arg(path)
        .arg("-")
        .stdin(Stdio::null())
        .output()
        .context("Failed to run pdftotext (install poppler-utils)")?;
    if !output.status.success() {
        bail!(
            "pdftotext failed ({}): {}",
            output.status,
            command_output(&output)
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn ensure_pdf_file(path: &Path) -> Result<()> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => Ok(()),
        Ok(_) => bail!("PDF path is not a file: {}", path.display()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            bail!("PDF not found: {}", path.display());
        }
        Err(e) => bail!("Cannot read PDF {}: {}", path.display(), e),
    }
}

fn ocr_first_page(path: &Path) -> Result<(String, Vec<OcrBox>)> {
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let image = render_first_page(path, &work)?;
    let base = work.join("ocr");

    // One pass writes the plain text used for matching and a TSV of word boxes.
    let ocr = Command::new("tesseract")
        .arg(&image)
        .arg(&base)
        .arg("--dpi")
        .arg(RENDER_DPI)
        .arg("--psm")
        .arg("6")
        .arg("txt")
        .arg("tsv")
        .stdin(Stdio::null())
        .output()
        .context("Failed to run tesseract (install the tesseract-ocr system package)")?;

    if !ocr.status.success() {
        bail!(
            "tesseract failed ({}): {}",
            ocr.status,
            command_output(&ocr)
        );
    }

    let text_path = work.join("ocr.txt");
    let tsv_path = work.join("ocr.tsv");
    let text = std::fs::read_to_string(&text_path)
        .with_context(|| format!("Failed to read tesseract text {}", text_path.display()))?;
    let tsv = std::fs::read_to_string(&tsv_path)
        .with_context(|| format!("Failed to read tesseract TSV {}", tsv_path.display()))?;
    Ok((text, parse_tsv(&tsv)))
}

/// Word rows (level 5) from a Tesseract TSV. Blank words are dropped.
pub fn parse_tsv(tsv: &str) -> Vec<OcrBox> {
    let mut boxes = Vec::new();
    for (index, line) in tsv.lines().enumerate() {
        if index == 0 || line.is_empty() {
            continue;
        }
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() < 12 || cols[0] != "5" {
            continue;
        }
        let text = cols[11..].join("\t").trim().to_string();
        if text.is_empty() {
            continue;
        }
        let Some(page) = parse_u32(cols[1]) else {
            continue;
        };
        let Some(x) = parse_u32(cols[6]) else {
            continue;
        };
        let Some(y) = parse_u32(cols[7]) else {
            continue;
        };
        let Some(w) = parse_u32(cols[8]) else {
            continue;
        };
        let Some(h) = parse_u32(cols[9]) else {
            continue;
        };
        if page == 0 || w == 0 || h == 0 {
            continue;
        }
        boxes.push(OcrBox {
            text,
            x,
            y,
            w,
            h,
            page,
        });
    }
    boxes
}

fn parse_u32(value: &str) -> Option<u32> {
    value.trim().parse().ok()
}

fn render_first_page(pdf: &Path, work: &Path) -> Result<PathBuf> {
    let prefix = work.join("page");
    let rendered = Command::new("pdftoppm")
        .arg("-png")
        .arg("-f")
        .arg("1")
        .arg("-l")
        .arg("1")
        .arg("-r")
        .arg(RENDER_DPI)
        .arg("-singlefile")
        .arg(pdf)
        .arg(&prefix)
        .stdin(Stdio::null())
        .output()
        .context("Failed to run pdftoppm (install poppler-utils)")?;

    if !rendered.status.success() {
        bail!(
            "pdftoppm failed ({}): {}",
            rendered.status,
            command_output(&rendered)
        );
    }

    let image = work.join("page.png");
    if !image.is_file() {
        bail!("pdftoppm did not write a page image at {}", image.display());
    }
    Ok(image)
}

fn temp_work_dir() -> Result<PathBuf> {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = WORK_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "tm-scan-ocr-{}-{}-{}",
        std::process::id(),
        nanos,
        seq
    ));
    std::fs::create_dir(&dir)
        .with_context(|| format!("Failed to create OCR temp dir {}", dir.display()))?;
    Ok(dir)
}

fn command_output(output: &Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    if !stderr.is_empty() {
        return stderr.to_string();
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stdout = stdout.trim();
    if stdout.is_empty() {
        "no error output".to_string()
    } else {
        stdout.to_string()
    }
}

struct RemoveDir(PathBuf);

impl Drop for RemoveDir {
    fn drop(&mut self) {
        if let Err(e) = std::fs::remove_dir_all(&self.0) {
            tracing::warn!("Could not remove OCR temp dir {}: {}", self.0.display(), e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn scratch_dir() -> PathBuf {
        let seq = WORK_DIR_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("tm-scan-ocr-test-{}-{}", std::process::id(), seq));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn missing_pdf_is_an_error() {
        let missing = std::env::temp_dir().join(format!(
            "tm-scan-ocr-missing-{}-{}",
            std::process::id(),
            WORK_DIR_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let err = ocr_pdf(&missing).await.unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("PDF not found"), "{msg}");
        let err = ocr_pdf_force_ocr(&missing).await.unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("PDF not found"), "{msg}");
    }

    #[test]
    fn tsv_keeps_word_boxes_and_drops_blank_rows() {
        let tsv = "\
level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext
1\t1\t0\t0\t0\t0\t0\t0\t2480\t3506\t-1\t
5\t1\t1\t1\t33\t1\t309\t2520\t183\t67\t89.2\tSWPD:
5\t1\t1\t1\t33\t2\t738\t2523\t292\t48\t96.3\t20260820
5\t1\t1\t1\t35\t1\t354\t2616\t146\t49\t92.3\t4130
5\t1\t1\t1\t9\t1\t10\t10\t20\t10\t-1\t
4\t1\t1\t1\t33\t0\t300\t2500\t800\t80\t-1\t
";
        let boxes = parse_tsv(tsv);
        assert_eq!(
            boxes,
            vec![
                OcrBox {
                    text: "SWPD:".into(),
                    x: 309,
                    y: 2520,
                    w: 183,
                    h: 67,
                    page: 1
                },
                OcrBox {
                    text: "20260820".into(),
                    x: 738,
                    y: 2523,
                    w: 292,
                    h: 48,
                    page: 1
                },
                OcrBox {
                    text: "4130".into(),
                    x: 354,
                    y: 2616,
                    w: 146,
                    h: 49,
                    page: 1
                },
            ]
        );
    }

    #[tokio::test]
    async fn scanned_page_keeps_the_text_and_a_tight_date_box() {
        let path = Path::new("/mnt/k_drive/Temp/TM-Scan/review/MultiPage-1.pdf");
        if !path.is_file() {
            return;
        }
        let extracted = ocr_pdf(path).await.unwrap();
        assert_eq!(extracted.method, METHOD_OCR);
        assert!(
            extracted.text.contains("20260820"),
            "plain text kept for matching: {}",
            extracted.text
        );
        let date = extracted
            .boxes
            .iter()
            .find(|word| word.text == "20260820")
            .expect("date word box");
        assert_eq!(date.page, 1);
        assert!(
            date.w < 500 && date.h < 120,
            "word box, not the page: {date:?}"
        );
        assert!(date.y > 1500, "{date:?}");
    }
}
