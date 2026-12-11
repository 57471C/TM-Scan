//! Read the text of a PDF, preferring an embedded text layer.
//!
//! `pdftotext` pulls the existing text. When that text is empty or shorter
//! than [`MIN_TEXT_LAYER_CHARS`] non-whitespace characters, the first page is
//! rendered with `pdftoppm` and read with the `tesseract` CLI.
//!
//! [`ocr_pdf_force_ocr`] skips the text layer and always runs that render.
//! `process_pdf` uses it when a usable text layer matches no template, so a
//! sticker keyword that is not in the embedded text can still classify the PDF.
//!
//! [`ocr_sticker_region`] reads only the acknowledgement sticker. On these SWP
//! pages that block is at the bottom, around the `SWPD` line. The top-right of
//! the page is the `SWP-PRO` header and does not contain the staff number or DocID.
//!
//! [`ocr_top_right_retries`] reads the upper-right AccountsAP barcode sticker.
//! `process_pdf` uses it only after the full page matched no template.

use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const RENDER_DPI: &str = "300";
/// Pixels above the SWPD word included in the sticker crop. The printed
/// DocID line sits just below that word; this padding keeps the SWPD line in frame.
const STICKER_PAD_ABOVE: u32 = 60;
const STICKER_WIDTH: u32 = 1600;
const STICKER_HEIGHT: u32 = 360;
/// Used only when full-page OCR never saw an SWPD word. 77% down the page
/// still covers the low sticker and leaves out the acknowledgement paragraph.
const STICKER_FALLBACK_TOP_PERCENT: u32 = 77;
const STICKER_FALLBACK_WIDTH: u32 = 1700;
/// AccountsAP barcode label on the invoices that missed full-page OCR.
/// It sits in the upper right, inset from the corner. A crop flush with the
/// top edge misreads this sticker; these fractions keep the label and leave
/// out most of the invoice body. Tuned on BAYFORD-500560 (849 x 597 pt).
const TOP_RIGHT_X_PERCENT: u32 = 65;
const TOP_RIGHT_Y_PERCENT: u32 = 12;
const TOP_RIGHT_H_PERCENT: u32 = 25;
const FALLBACK_PAGE_PX: (u32, u32) = (2480, 3506);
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

/// One Tesseract pass over the top-right sticker crop.
/// `label` is the match-path name (`sticker-retry` or `sticker-retry-psm11`).
/// Box coordinates are page pixels, not crop pixels.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OcrAttempt {
    pub label: &'static str,
    pub extracted: ExtractedText,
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
    tesseract_image(&image, &work, "6")
}

fn tesseract_image(image: &Path, work: &Path, psm: &str) -> Result<(String, Vec<OcrBox>)> {
    let base = work.join(format!("ocr-{psm}"));
    let ocr = Command::new("tesseract")
        .arg(image)
        .arg(&base)
        .arg("--dpi")
        .arg(RENDER_DPI)
        .arg("--psm")
        .arg(psm)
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

    let text_path = work.join(format!("ocr-{psm}.txt"));
    let tsv_path = work.join(format!("ocr-{psm}.tsv"));
    let text = std::fs::read_to_string(&text_path)
        .with_context(|| format!("Failed to read tesseract text {}", text_path.display()))?;
    let tsv = std::fs::read_to_string(&tsv_path)
        .with_context(|| format!("Failed to read tesseract TSV {}", tsv_path.display()))?;
    Ok((text, parse_tsv(&tsv)))
}

/// Re-read the upper-right sticker. Page-segmentation 6 runs first; psm 11
/// is the second attempt. Callers stop when one attempt classifies.
pub async fn ocr_top_right_retries(path: &Path) -> Result<Vec<OcrAttempt>> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || top_right_retries(&path))
        .await
        .context("Top-right sticker OCR task panicked")?
}

fn top_right_retries(path: &Path) -> Result<Vec<OcrAttempt>> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = top_right_window(page_w, page_h);
    tracing::info!(
        "Top-right sticker crop for {:?}: x={} y={} w={} h={} (page {}x{})",
        path,
        x,
        y,
        w,
        h,
        page_w,
        page_h
    );
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let image = render_region(path, &work, x, y, w, h)?;
    let mut attempts = Vec::new();
    for (label, psm) in [("sticker-retry", "6"), ("sticker-retry-psm11", "11")] {
        match tesseract_image(&image, &work, psm) {
            Ok((text, mut boxes)) => {
                for word in &mut boxes {
                    word.x = word.x.saturating_add(x);
                    word.y = word.y.saturating_add(y);
                }
                tracing::info!(
                    "Top-right sticker OCR {} for {:?}: {} chars, {} words",
                    label,
                    path,
                    text.len(),
                    boxes.len()
                );
                attempts.push(OcrAttempt {
                    label,
                    extracted: ExtractedText {
                        text,
                        method: METHOD_OCR,
                        boxes,
                    },
                });
            }
            Err(err) => {
                tracing::error!(
                    "Top-right sticker OCR {} failed for {:?}: {:#}",
                    label,
                    path,
                    err
                );
            }
        }
    }
    if attempts.is_empty() {
        bail!("top-right sticker OCR produced no text for {:?}", path);
    }
    Ok(attempts)
}

/// Crop rectangle in 300 DPI pixels: `(x, y, w, h)`.
fn top_right_window(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut x = page_w.saturating_mul(TOP_RIGHT_X_PERCENT) / 100;
    if x >= page_w {
        x = page_w - 1;
    }
    let mut y = page_h.saturating_mul(TOP_RIGHT_Y_PERCENT) / 100;
    if y >= page_h {
        y = page_h - 1;
    }
    let w = (page_w - x).max(1);
    let mut h = page_h.saturating_mul(TOP_RIGHT_H_PERCENT) / 100;
    if h == 0 {
        h = 1;
    }
    if y.saturating_add(h) > page_h {
        h = page_h - y;
    }
    (x, y, w, h.max(1))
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

/// Second pass for the acknowledgement sticker. Text only; word boxes stay from the full page.
///
/// The crop is the band around the lowest `SWPD` word. That word is at the bottom of the
/// page, left of the signature. A top-right crop only sees the `SWP-PRO` header.
pub async fn ocr_sticker_region(path: &Path, boxes: &[OcrBox]) -> Result<String> {
    let path = path.to_path_buf();
    let boxes = boxes.to_vec();
    tokio::task::spawn_blocking(move || sticker_text(&path, &boxes))
        .await
        .context("Sticker OCR task panicked")?
}

fn sticker_text(path: &Path, boxes: &[OcrBox]) -> Result<String> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = sticker_window(boxes, page_w, page_h);
    tracing::info!(
        "Sticker crop for {:?}: x={} y={} w={} h={} (page {}x{})",
        path,
        x,
        y,
        w,
        h,
        page_w,
        page_h
    );
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let image = render_region(path, &work, x, y, w, h)?;
    let base = work.join("ocr");
    let ocr = Command::new("tesseract")
        .arg(&image)
        .arg(&base)
        .arg("--dpi")
        .arg(RENDER_DPI)
        .arg("--psm")
        .arg("6")
        .arg("txt")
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
    std::fs::read_to_string(&text_path)
        .with_context(|| format!("Failed to read tesseract text {}", text_path.display()))
}

fn render_region(pdf: &Path, work: &Path, x: u32, y: u32, w: u32, h: u32) -> Result<PathBuf> {
    let prefix = work.join("page");
    let rendered = Command::new("pdftoppm")
        .arg("-png")
        .arg("-f")
        .arg("1")
        .arg("-l")
        .arg("1")
        .arg("-r")
        .arg(RENDER_DPI)
        .arg("-x")
        .arg(x.to_string())
        .arg("-y")
        .arg(y.to_string())
        .arg("-W")
        .arg(w.to_string())
        .arg("-H")
        .arg(h.to_string())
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

/// Crop rectangle in 300 DPI pixels: `(x, y, w, h)`.
fn sticker_window(boxes: &[OcrBox], page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    if page_w > 0 && page_h > 0 {
        if let Some(swpd) = lowest_swpd_box(boxes) {
            let y = swpd.y.saturating_sub(STICKER_PAD_ABOVE);
            if y < page_h {
                let w = STICKER_WIDTH.min(page_w);
                let h = STICKER_HEIGHT.min(page_h - y).max(1);
                return (0, y, w, h);
            }
        }
    }
    bottom_sticker_band(page_w, page_h)
}

fn lowest_swpd_box(boxes: &[OcrBox]) -> Option<&OcrBox> {
    boxes
        .iter()
        .filter(|word| is_swpd_word(&word.text))
        .max_by_key(|word| word.y)
}

fn is_swpd_word(text: &str) -> bool {
    let compact: String = text
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .flat_map(|ch| ch.to_lowercase())
        .collect();
    compact == "swpd"
}

fn bottom_sticker_band(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut y = page_h.saturating_mul(STICKER_FALLBACK_TOP_PERCENT) / 100;
    if y >= page_h {
        y = page_h - 1;
    }
    let h = page_h - y;
    let w = STICKER_FALLBACK_WIDTH.min(page_w);
    (0, y, w, h)
}

fn page_size_px(path: &Path) -> (u32, u32) {
    let output = Command::new("pdfinfo")
        .arg(path)
        .stdin(Stdio::null())
        .output();
    let Ok(out) = output else {
        return FALLBACK_PAGE_PX;
    };
    if !out.status.success() {
        return FALLBACK_PAGE_PX;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    page_size_px_from_pdfinfo(&text).unwrap_or(FALLBACK_PAGE_PX)
}

fn page_size_px_from_pdfinfo(text: &str) -> Option<(u32, u32)> {
    for line in text.lines() {
        let Some(rest) = line.trim().strip_prefix("Page size:") else {
            continue;
        };
        let mut parts = rest.split_whitespace();
        let width: f64 = parts.next()?.parse().ok()?;
        if parts.next()? != "x" {
            return None;
        }
        let height: f64 = parts.next()?.parse().ok()?;
        return Some((pts_to_px(width), pts_to_px(height)));
    }
    None
}

fn pts_to_px(pts: f64) -> u32 {
    (pts * 300.0 / 72.0).round().max(1.0) as u32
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

    #[test]
    fn top_right_window_covers_the_bayford_sticker() {
        let (x, y, w, h) = top_right_window(3538, 2488);
        assert_eq!((x, y, w, h), (2299, 298, 1239, 622));
        let (sticker_x, sticker_y) = (2860, 713);
        assert!(sticker_x >= x && sticker_x < x + w);
        assert!(sticker_y >= y && sticker_y < y + h);
        let (x, _y, w, h) = top_right_window(1, 1);
        assert!(w >= 1 && h >= 1);
        assert!(x < 1);
    }

    #[test]
    fn sticker_window_follows_the_lowest_swpd_word() {
        let boxes = vec![
            OcrBox {
                text: "SWP-PRO".into(),
                x: 1800,
                y: 80,
                w: 220,
                h: 40,
                page: 1,
            },
            OcrBox {
                text: "SWPD:".into(),
                x: 141,
                y: 3092,
                w: 183,
                h: 68,
                page: 1,
            },
        ];
        assert_eq!(sticker_window(&boxes, 2480, 3506), (0, 3032, 1600, 360));
        assert_eq!(
            sticker_window(&[], 2480, 3506),
            (0, 3506 * 77 / 100, 1700, 3506 - 3506 * 77 / 100)
        );
        let low = vec![OcrBox {
            text: "SWPD".into(),
            x: 100,
            y: 3400,
            w: 180,
            h: 60,
            page: 1,
        }];
        let (_x, y, _w, h) = sticker_window(&low, 2480, 3506);
        assert_eq!(y, 3340);
        assert_eq!(h, 3506 - 3340);
    }

    #[test]
    fn page_size_uses_pdfinfo_points() {
        let text = "Title:           1757_001\nPage size:       595.2 x 841.44 pts (A4)\n";
        assert_eq!(page_size_px_from_pdfinfo(text), Some((2480, 3506)));
    }

    #[tokio::test]
    async fn sticker_region_reads_the_printed_staff_and_doc_line() {
        let path = Path::new("/mnt/k_drive/Temp/TM-Scan/review/MultiPageSigned-4.pdf");
        if !path.is_file() {
            return;
        }
        let boxes = vec![OcrBox {
            text: "SWPD:".into(),
            x: 141,
            y: 3092,
            w: 183,
            h: 68,
            page: 1,
        }];
        let text = ocr_sticker_region(path, &boxes).await.unwrap();
        let swpd_at = text
            .lines()
            .position(|line| line.contains("SWPD"))
            .unwrap_or_else(|| panic!("sticker text had no SWPD line: {text}"));
        let staff_line = text
            .lines()
            .skip(swpd_at + 1)
            .take(3)
            .find(|line| line.contains("4144"));
        assert!(staff_line.is_some(), "{text}");
        assert!(text.contains("469"), "{text}");
    }
}
