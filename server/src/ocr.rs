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
//!
//! [`read_bottom_right_barcode`] decodes the JobCard barcode in the bottom-right
//! corner. On Production intake that read runs before keyword classification,
//! and again on the sticker-crop retries when the first read failed. A matched
//! job card still uses the payload as `job_number`.
//!
//! [`ocr_rotated_right_strip`] crops the right-hand strip and rotates it 90
//! degrees counter-clockwise so a sideways title block reads left to right.
//! `process_pdf` uses it only after the upright extract missed Production_jobcard,
//! and again on the sticker-crop retries when that read failed.
//!
//! [`ocr_top_margin`] reads the band above the drawing border. On a landscape
//! sheet the job number is already upright there.
//! [`ocr_rotated_left_strip`] crops the left-hand strip and rotates it 90
//! degrees clockwise. The job number runs up that edge, so the clockwise turn
//! reads it left to right. `process_pdf` uses both only after the right-edge
//! strip also missed, and again on the sticker-crop retries when that read failed.
//!
//! Those three crops, and any later crop read only for the job number, try a
//! digit pass before the usual read. The raster is already grayscale. A mild
//! contrast boost and an adaptive threshold are written to a second image
//! used only by that pass:
//! `tesseract <cleaned> stdout --psm 7 -c tessedit_char_whitelist=0123456789`
//! (plus `--dpi 300`, because the crop is rendered at [`RENDER_DPI`]). The
//! text is kept only when it is exactly eight digits. Any other result,
//! including a failed pass, keeps the raw-crop Tesseract read.
//!
//! [`render_orientation_page`] renders page 1 so Tesseract OSD (`--psm 0`) can
//! name one clockwise quarter-turn. The same raster is rotated and read again.
//! A weak or failed OSD report leaves the caller to try 90, 180, and 270.

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use std::ffi::{CStr, CString};
use std::io::ErrorKind;
use std::os::raw::{c_char, c_int, c_uint, c_ulong, c_void};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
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
/// JobCard barcode on a landscape job card. 70% across and 72% down keeps the
/// quiet zone and the word JobCard. 78% across clips the bars.
const BOTTOM_RIGHT_X_PERCENT: u32 = 70;
const BOTTOM_RIGHT_Y_PERCENT: u32 = 72;
/// Portrait drawings print the title block down the right edge. The strip
/// starts at 80% of the page width and runs the full height.
const RIGHT_STRIP_X_PERCENT: u32 = 80;
/// Landscape drawings print the job number above the border. The border
/// starts about 13% down an A4 sheet. 12% keeps that line and leaves the
/// legend out. At 14% Tesseract reads the legend and drops the job number.
const TOP_MARGIN_H_PERCENT: u32 = 12;
/// The job number runs up the left edge, outside the border. The border
/// starts about 13% across. 15% keeps the line and leaves the drawing body out.
const LEFT_STRIP_W_PERCENT: u32 = 15;
/// zbar grayscale fourcc `Y800`.
const ZBAR_Y800: c_ulong = 0x3030_3859;
const FALLBACK_PAGE_PX: (u32, u32) = (2480, 3506);
/// Whitespace does not count. `pdftotext -layout` pads short pages with spaces.
const MIN_TEXT_LAYER_CHARS: usize = 50;
/// OSD confidence below this is treated as a miss. A noise page scored under 1;
/// readable pages scored above 4 even at 72 DPI, and higher at 300 DPI.
const OSD_MIN_CONFIDENCE: f32 = 2.0;
/// Pull gray values this far from the crop mean before the job-number threshold.
/// 1.25 is a mild boost: black stays black, and a faint stroke moves a little
/// further from the paper.
const JOB_NUMBER_CONTRAST: f32 = 1.25;
/// Local window, in 300 DPI pixels, for the job-number threshold. Odd.
const JOB_NUMBER_WINDOW: u32 = 35;
/// A pixel this far below its local mean becomes black. The rest stays white.
const JOB_NUMBER_THRESHOLD_C: i32 = 10;

pub const METHOD_TEXT_LAYER: &str = "text-layer";
pub const METHOD_OCR: &str = "ocr";

static WORK_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

/// One Tesseract word, in pixels of the 300 DPI page image. Origin is the top left.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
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

/// Clockwise quarter-turn from Tesseract OSD (`Rotate:` and its confidence).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageOrientation {
    pub degrees: u16,
    pub confidence: f32,
}

/// Page 1 as an 8-bit raster. OSD and the rotated OCR passes share it.
#[derive(Clone)]
pub struct RenderedPage {
    image: std::sync::Arc<GrayImage>,
}

/// True when OSD names a quarter-turn firmly enough to trust that one angle.
pub fn osd_is_confident(page: &PageOrientation) -> bool {
    page.confidence >= OSD_MIN_CONFIDENCE && matches!(page.degrees, 0 | 90 | 180 | 270)
}

/// What to do with one OSD report. A confident angle is used once.
/// A miss or a weak report leaves the caller to try 90, 180, and 270.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OsdPlan {
    KeepUpright,
    RotateOnce(u16),
    TryRemaining,
}

pub fn osd_plan(report: Option<PageOrientation>) -> OsdPlan {
    match report.filter(osd_is_confident) {
        Some(page) if page.degrees == 0 => OsdPlan::KeepUpright,
        Some(page) => OsdPlan::RotateOnce(page.degrees),
        None => OsdPlan::TryRemaining,
    }
}

/// `Rotate:` is the clockwise correction. `Orientation in degrees` is not.
pub fn parse_osd_report(text: &str) -> Option<PageOrientation> {
    let mut degrees = None;
    let mut confidence = None;
    for line in text.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("Rotate:") {
            degrees = rest.trim().parse::<u16>().ok();
        } else if let Some(rest) = line.strip_prefix("Orientation confidence:") {
            confidence = rest.trim().parse::<f32>().ok();
        }
    }
    let degrees = degrees?;
    let confidence = confidence?;
    if !matches!(degrees, 0 | 90 | 180 | 270) || !confidence.is_finite() || confidence < 0.0 {
        return None;
    }
    Some(PageOrientation {
        degrees,
        confidence,
    })
}

/// Render page 1 in grayscale for OSD and for a later quarter-turn OCR.
pub async fn render_orientation_page(path: &Path) -> Result<RenderedPage> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        ensure_pdf_file(&path)?;
        let work = temp_work_dir()?;
        let _cleanup = RemoveDir(work.clone());
        let image = render_first_page_gray(&path, &work)?;
        let image = read_pgm(&image)?;
        Ok(RenderedPage {
            image: std::sync::Arc::new(image),
        })
    })
    .await
    .context("Orientation render task panicked")?
}

impl RenderedPage {
    /// `Ok(None)` when Tesseract has no quarter-turn to report.
    pub async fn orientation(&self) -> Result<Option<PageOrientation>> {
        let image = std::sync::Arc::clone(&self.image);
        tokio::task::spawn_blocking(move || read_orientation(&image))
            .await
            .context("OSD task panicked")?
    }

    /// OCR the page after a clockwise quarter-turn. `0` reads the raster as rendered.
    pub async fn extract_rotated(&self, degrees: u16) -> Result<ExtractedText> {
        let image = std::sync::Arc::clone(&self.image);
        tokio::task::spawn_blocking(move || extract_rotated(&image, degrees))
            .await
            .context("Rotated page OCR task panicked")?
    }
}

fn read_orientation(image: &GrayImage) -> Result<Option<PageOrientation>> {
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let path = work.join("page.pgm");
    write_pgm(&path, image)?;
    let report = match tesseract_osd(&path) {
        Ok(report) => report,
        Err(err) => {
            tracing::info!("OSD did not report a rotation: {err:#}");
            return Ok(None);
        }
    };
    Ok(parse_osd_report(&report))
}

fn tesseract_osd(image: &Path) -> Result<String> {
    let output = Command::new("tesseract")
        .arg(image)
        .arg("stdout")
        .arg("--dpi")
        .arg(RENDER_DPI)
        .arg("--psm")
        .arg("0")
        .arg("-l")
        .arg("osd")
        .stdin(Stdio::null())
        .output()
        .context("Failed to run tesseract OSD (install tesseract-ocr and osd traineddata)")?;
    if !output.status.success() {
        bail!(
            "tesseract OSD failed ({}): {}",
            output.status,
            command_output(&output)
        );
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stdout = stdout.trim();
    if !stdout.is_empty() {
        return Ok(stdout.to_string());
    }
    Ok(String::from_utf8_lossy(&output.stderr).into_owned())
}

fn extract_rotated(image: &GrayImage, degrees: u16) -> Result<ExtractedText> {
    let rotated = rotate_gray(image, degrees)?;
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let path = work.join("page.pgm");
    write_pgm(&path, &rotated)?;
    let (text, boxes) = tesseract_image(&path, &work, "6")?;
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
        boxes,
    })
}

fn render_first_page_gray(pdf: &Path, work: &Path) -> Result<PathBuf> {
    let prefix = work.join("orient");
    let rendered = Command::new("pdftoppm")
        .arg("-gray")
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
    let image = work.join("orient.pgm");
    if !image.is_file() {
        bail!(
            "pdftoppm did not write a grayscale page at {}",
            image.display()
        );
    }
    Ok(image)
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

/// Read a crop that is used only for the job number.
///
/// `raw` is the unprocessed crop and stays the fallback input. The cleaned
/// image is a different file, passed only to the digit command. An exact
/// eight-digit stdout is the result. Otherwise the raw crop is read with the
/// usual page-segmentation pass.
fn ocr_job_number_crop(
    image: &GrayImage,
    raw: &Path,
    work: &Path,
) -> Result<(String, Vec<OcrBox>)> {
    match digit_job_number(image, work) {
        Ok(Some(job)) => {
            tracing::info!("Digit OCR accepted job number {job}");
            return Ok((format!("{job}\n"), Vec::new()));
        }
        Ok(None) => {}
        Err(err) => {
            tracing::info!("Digit OCR failed ({err:#}); using the raw job-number crop");
        }
    }
    tesseract_image(raw, work, "6")
}

/// Grayscale, contrast, and threshold, then one single-line digit read.
/// `Ok(None)` means the text was not exactly eight digits.
fn digit_job_number(image: &GrayImage, work: &Path) -> Result<Option<String>> {
    let cleaned = clean_job_number_image(image)?;
    let path = work.join("job-digits.pgm");
    write_pgm(&path, &cleaned)?;
    let text = tesseract_digits(&path)?;
    if let Some(job) = accept_eight_digits(&text) {
        return Ok(Some(job));
    }
    let shown: String = text.trim().chars().take(40).collect();
    tracing::info!("Digit OCR {shown:?} is not 8 digits; using the raw job-number crop");
    Ok(None)
}

/// `tesseract <cleaned> stdout --dpi 300 --psm 7 -c tessedit_char_whitelist=0123456789`
fn tesseract_digits(image: &Path) -> Result<String> {
    let output = Command::new("tesseract")
        .arg(image)
        .arg("stdout")
        .arg("--dpi")
        .arg(RENDER_DPI)
        .arg("--psm")
        .arg("7")
        .arg("-c")
        .arg("tessedit_char_whitelist=0123456789")
        .stdin(Stdio::null())
        .output()
        .context("Failed to run tesseract (install the tesseract-ocr system package)")?;
    if !output.status.success() {
        bail!(
            "tesseract failed ({}): {}",
            output.status,
            command_output(&output)
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Eight ASCII digits, ignoring whitespace. A longer run, a shorter run, or
/// any other character is not a job number from this pass.
fn accept_eight_digits(text: &str) -> Option<String> {
    let digits: String = text.chars().filter(|ch| !ch.is_whitespace()).collect();
    if digits.len() == 8 && digits.bytes().all(|byte| byte.is_ascii_digit()) {
        Some(digits)
    } else {
        None
    }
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

/// Crop the right-hand strip of page 1, rotate it 90 degrees counter-clockwise,
/// and read it with Tesseract. The title block on a portrait drawing runs down
/// that edge; after the rotation it reads left to right.
///
/// A cleaned digit-only pass runs first. An exact eight-digit read is the
/// text. Otherwise the raw rotated strip is read as before.
///
/// The word boxes are in the rotated image, not the page. Callers keep the text
/// and leave those boxes out of page-coordinate extracts. The digit pass has
/// no word boxes.
pub async fn ocr_rotated_right_strip(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || rotated_right_strip(&path))
        .await
        .context("Rotated title-block OCR task panicked")?
}

/// Symbols from the bottom-right of page 1. An empty list means no barcode.
/// A render or decoder failure is an error so the caller can keep the text extract.
pub async fn read_bottom_right_barcode(path: &Path) -> Result<Vec<String>> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || bottom_right_barcodes(&path))
        .await
        .context("Bottom-right barcode task panicked")?
}

fn bottom_right_barcodes(path: &Path) -> Result<Vec<String>> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = bottom_right_window(page_w, page_h);
    tracing::info!(
        "Bottom-right barcode crop for {:?}: x={} y={} w={} h={} (page {}x{})",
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
    let image = render_region_gray(path, &work, x, y, w, h)?;
    let gray = read_pgm(&image)?;
    decode_y800(&gray.bytes, gray.width, gray.height)
}

/// Crop rectangle in 300 DPI pixels: `(x, y, w, h)` from the bottom-right corner.
fn bottom_right_window(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut x = page_w.saturating_mul(BOTTOM_RIGHT_X_PERCENT) / 100;
    if x >= page_w {
        x = page_w - 1;
    }
    let mut y = page_h.saturating_mul(BOTTOM_RIGHT_Y_PERCENT) / 100;
    if y >= page_h {
        y = page_h - 1;
    }
    (x, y, (page_w - x).max(1), (page_h - y).max(1))
}

struct GrayImage {
    width: u32,
    height: u32,
    bytes: Vec<u8>,
}

fn read_pgm(path: &Path) -> Result<GrayImage> {
    let raw = std::fs::read(path)
        .with_context(|| format!("Failed to read grayscale crop {}", path.display()))?;
    parse_pgm(&raw).with_context(|| format!("Unreadable grayscale crop {}", path.display()))
}

fn parse_pgm(raw: &[u8]) -> Result<GrayImage> {
    if raw.len() < 3 || &raw[..2] != b"P5" {
        bail!("not a P5 grayscale image");
    }
    let mut index = 2;
    let mut tokens = Vec::new();
    while tokens.len() < 3 && index < raw.len() {
        while index < raw.len() && raw[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < raw.len() && raw[index] == b'#' {
            while index < raw.len() && raw[index] != b'\n' {
                index += 1;
            }
            continue;
        }
        let start = index;
        while index < raw.len() && !raw[index].is_ascii_whitespace() {
            index += 1;
        }
        if start == index {
            break;
        }
        tokens.push(
            std::str::from_utf8(&raw[start..index])
                .context("PGM header is not text")?
                .to_string(),
        );
    }
    if tokens.len() != 3 {
        bail!("PGM header is short");
    }
    let width: u32 = tokens[0].parse().context("PGM width")?;
    let height: u32 = tokens[1].parse().context("PGM height")?;
    let maxval: u32 = tokens[2].parse().context("PGM maxval")?;
    if maxval != 255 {
        bail!("PGM maxval {maxval} is not 8-bit");
    }
    if index >= raw.len() || !raw[index].is_ascii_whitespace() {
        bail!("PGM raster is missing");
    }
    index += 1;
    let need = (width as usize)
        .checked_mul(height as usize)
        .context("PGM size overflow")?;
    if raw.len() - index < need {
        bail!("PGM raster is short");
    }
    Ok(GrayImage {
        width,
        height,
        bytes: raw[index..index + need].to_vec(),
    })
}

fn render_region_gray(pdf: &Path, work: &Path, x: u32, y: u32, w: u32, h: u32) -> Result<PathBuf> {
    let prefix = work.join("barcode");
    let rendered = Command::new("pdftoppm")
        .arg("-gray")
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
    let image = work.join("barcode.pgm");
    if !image.is_file() {
        bail!(
            "pdftoppm did not write a grayscale crop at {}",
            image.display()
        );
    }
    Ok(image)
}

fn rotated_right_strip(path: &Path) -> Result<ExtractedText> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = right_hand_window(page_w, page_h);
    tracing::info!(
        "Rotated title strip for {:?}: x={} y={} w={} h={} (page {}x{})",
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
    let image = render_region_gray(path, &work, x, y, w, h)?;
    let gray = read_pgm(&image)?;
    let rotated = rotate_gray_ccw(&gray)?;
    let rotated_path = work.join("title.pgm");
    write_pgm(&rotated_path, &rotated)?;
    let (text, boxes) = ocr_job_number_crop(&rotated, &rotated_path, &work)?;
    tracing::info!(
        "Rotated title OCR for {:?}: {} chars, {} word boxes",
        path,
        text.len(),
        boxes.len()
    );
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
        boxes,
    })
}

/// Rightmost 20% of the page, full height. `(x, y, w, h)` at 300 DPI.
fn right_hand_window(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut x = page_w.saturating_mul(RIGHT_STRIP_X_PERCENT) / 100;
    if x >= page_w {
        x = page_w - 1;
    }
    (x, 0, (page_w - x).max(1), page_h)
}

/// Crop the band above the drawing border and read it upright.
///
/// A cleaned digit-only pass runs first. An exact eight-digit read is the
/// text. Otherwise the raw margin is read as before.
///
/// The word boxes are in the crop, not the page. Callers keep the text and
/// leave those boxes out of page-coordinate extracts. The digit pass has
/// no word boxes.
pub async fn ocr_top_margin(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || top_margin(&path))
        .await
        .context("Top-margin OCR task panicked")?
}

fn top_margin(path: &Path) -> Result<ExtractedText> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = top_margin_window(page_w, page_h);
    tracing::info!(
        "Top margin crop for {:?}: x={} y={} w={} h={} (page {}x{})",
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
    let image = render_region_gray(path, &work, x, y, w, h)?;
    let gray = read_pgm(&image)?;
    let (text, boxes) = ocr_job_number_crop(&gray, &image, &work)?;
    tracing::info!(
        "Top margin OCR for {:?}: {} chars, {} word boxes",
        path,
        text.len(),
        boxes.len()
    );
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
        boxes,
    })
}

/// Top 12% of the page, full width. `(x, y, w, h)` at 300 DPI.
fn top_margin_window(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut h = page_h.saturating_mul(TOP_MARGIN_H_PERCENT) / 100;
    if h == 0 {
        h = 1;
    }
    if h > page_h {
        h = page_h;
    }
    (0, 0, page_w, h)
}

/// Crop the left-hand strip of page 1 and rotate it 90 degrees clockwise.
/// The job number runs up that edge, so a clockwise turn reads it left to
/// right. The right-edge title is printed downward and stays counter-clockwise.
///
/// A cleaned digit-only pass runs first. An exact eight-digit read is the
/// text. Otherwise the raw rotated strip is read as before.
///
/// The word boxes are in the rotated image, not the page. Callers keep the text
/// and leave those boxes out of page-coordinate extracts. The digit pass has
/// no word boxes.
pub async fn ocr_rotated_left_strip(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || rotated_left_strip(&path))
        .await
        .context("Rotated left-edge OCR task panicked")?
}

fn rotated_left_strip(path: &Path) -> Result<ExtractedText> {
    ensure_pdf_file(path)?;
    let (page_w, page_h) = page_size_px(path);
    let (x, y, w, h) = left_hand_window(page_w, page_h);
    tracing::info!(
        "Rotated left strip for {:?}: x={} y={} w={} h={} (page {}x{})",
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
    let image = render_region_gray(path, &work, x, y, w, h)?;
    let gray = read_pgm(&image)?;
    let rotated = rotate_gray(&gray, 90)?;
    let rotated_path = work.join("left.pgm");
    write_pgm(&rotated_path, &rotated)?;
    let (text, boxes) = ocr_job_number_crop(&rotated, &rotated_path, &work)?;
    tracing::info!(
        "Rotated left OCR for {:?}: {} chars, {} word boxes",
        path,
        text.len(),
        boxes.len()
    );
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
        boxes,
    })
}

/// Leftmost 15% of the page, full height. `(x, y, w, h)` at 300 DPI.
fn left_hand_window(page_w: u32, page_h: u32) -> (u32, u32, u32, u32) {
    let page_w = page_w.max(1);
    let page_h = page_h.max(1);
    let mut w = page_w.saturating_mul(LEFT_STRIP_W_PERCENT) / 100;
    if w == 0 {
        w = 1;
    }
    if w > page_w {
        w = page_w;
    }
    (0, 0, w, page_h)
}

/// Clockwise quarter-turn. `0` copies the raster. `270` is one counter-clockwise turn.
fn rotate_gray(image: &GrayImage, degrees: u16) -> Result<GrayImage> {
    match degrees {
        0 => Ok(GrayImage {
            width: image.width,
            height: image.height,
            bytes: image.bytes.clone(),
        }),
        90 => rotate_gray_cw(image),
        180 => rotate_gray_cw(&rotate_gray_cw(image)?),
        270 => rotate_gray_ccw(image),
        _ => bail!("rotation {degrees} is not a quarter turn"),
    }
}

/// 90 degrees clockwise. Pixel `(x, y)` moves to `(height - 1 - y, x)`.
fn rotate_gray_cw(image: &GrayImage) -> Result<GrayImage> {
    let width = image.width as usize;
    let height = image.height as usize;
    if width == 0 || height == 0 {
        bail!("empty grayscale image");
    }
    let need = width
        .checked_mul(height)
        .context("grayscale size overflow")?;
    if image.bytes.len() < need {
        bail!("grayscale raster is short");
    }
    let mut bytes = vec![0u8; need];
    for y in 0..height {
        for x in 0..width {
            let src = y * width + x;
            let nx = height - 1 - y;
            let ny = x;
            let dst = ny * height + nx;
            bytes[dst] = image.bytes[src];
        }
    }
    Ok(GrayImage {
        width: image.height,
        height: image.width,
        bytes,
    })
}

/// 90 degrees counter-clockwise. Pixel `(x, y)` moves to `(y, width - 1 - x)`.
/// A title printed downward along the right edge then reads left to right.
fn rotate_gray_ccw(image: &GrayImage) -> Result<GrayImage> {
    let width = image.width as usize;
    let height = image.height as usize;
    if width == 0 || height == 0 {
        bail!("empty grayscale image");
    }
    let need = width
        .checked_mul(height)
        .context("grayscale size overflow")?;
    if image.bytes.len() < need {
        bail!("grayscale raster is short");
    }
    let mut bytes = vec![0u8; need];
    for y in 0..height {
        for x in 0..width {
            let src = y * width + x;
            let nx = y;
            let ny = width - 1 - x;
            let dst = ny * height + nx;
            bytes[dst] = image.bytes[src];
        }
    }
    Ok(GrayImage {
        width: image.height,
        height: image.width,
        bytes,
    })
}

fn write_pgm(path: &Path, image: &GrayImage) -> Result<()> {
    let mut raw = Vec::with_capacity(image.bytes.len() + 32);
    raw.extend_from_slice(format!("P5\n{} {}\n255\n", image.width, image.height).as_bytes());
    raw.extend_from_slice(&image.bytes);
    std::fs::write(path, raw)
        .with_context(|| format!("Failed to write rotated title {}", path.display()))?;
    Ok(())
}

/// Clean a job-number crop for the digit pass.
///
/// The render is already one grayscale channel. Values are pulled slightly
/// away from the sample mean, then each pixel is compared with its local mean.
/// Dark strokes stay black and the paper stays white. The returned raster is
/// a new buffer; the raw crop is not changed.
fn clean_job_number_image(image: &GrayImage) -> Result<GrayImage> {
    let width = image.width as usize;
    let height = image.height as usize;
    if width == 0 || height == 0 {
        bail!("empty job-number crop");
    }
    let need = width
        .checked_mul(height)
        .context("grayscale size overflow")?;
    if image.bytes.len() < need {
        bail!("grayscale raster is short");
    }
    let gray = GrayImage {
        width: image.width,
        height: image.height,
        bytes: image.bytes[..need].to_vec(),
    };
    let boosted = boost_contrast(&gray, JOB_NUMBER_CONTRAST);
    adaptive_threshold(&boosted, JOB_NUMBER_WINDOW, JOB_NUMBER_THRESHOLD_C)
}

fn boost_contrast(image: &GrayImage, factor: f32) -> GrayImage {
    let count = image.bytes.len().max(1) as f32;
    let mean = image
        .bytes
        .iter()
        .map(|pixel| f32::from(*pixel))
        .sum::<f32>()
        / count;
    let bytes = image
        .bytes
        .iter()
        .map(|pixel| {
            let value = mean + (f32::from(*pixel) - mean) * factor;
            value.round().clamp(0.0, 255.0) as u8
        })
        .collect();
    GrayImage {
        width: image.width,
        height: image.height,
        bytes,
    }
}

/// Local-mean threshold. `window` is forced to an odd size of at least 3.
/// A pixel strictly darker than `local mean - c` becomes black.
fn adaptive_threshold(image: &GrayImage, window: u32, c: i32) -> Result<GrayImage> {
    let width = image.width as usize;
    let height = image.height as usize;
    if width == 0 || height == 0 {
        bail!("empty grayscale image");
    }
    let need = width
        .checked_mul(height)
        .context("grayscale size overflow")?;
    if image.bytes.len() < need {
        bail!("grayscale raster is short");
    }
    let window = odd_window(window);
    let half = window / 2;
    let integral = integral_image(image, width, height);
    let stride = width + 1;
    let mut bytes = vec![0u8; need];
    for y in 0..height {
        for x in 0..width {
            let x0 = x.saturating_sub(half);
            let y0 = y.saturating_sub(half);
            let x1 = (x + half + 1).min(width);
            let y1 = (y + half + 1).min(height);
            let area = ((x1 - x0) * (y1 - y0)) as i64;
            let sum = rect_sum(&integral, stride, x0, y0, x1, y1) as i64;
            let mean = sum / area;
            let pixel = i64::from(image.bytes[y * width + x]);
            bytes[y * width + x] = if pixel > mean - i64::from(c) { 255 } else { 0 };
        }
    }
    Ok(GrayImage {
        width: image.width,
        height: image.height,
        bytes,
    })
}

fn odd_window(window: u32) -> usize {
    let mut window = window.max(3) as usize;
    if window % 2 == 0 {
        window += 1;
    }
    window
}

fn integral_image(image: &GrayImage, width: usize, height: usize) -> Vec<u64> {
    let stride = width + 1;
    let mut integral = vec![0u64; stride * (height + 1)];
    for y in 0..height {
        let mut row_sum = 0u64;
        for x in 0..width {
            row_sum += u64::from(image.bytes[y * width + x]);
            integral[(y + 1) * stride + (x + 1)] = integral[y * stride + (x + 1)] + row_sum;
        }
    }
    integral
}

fn rect_sum(integral: &[u64], stride: usize, x0: usize, y0: usize, x1: usize, y1: usize) -> u64 {
    let at = |x, y| integral[y * stride + x];
    at(x1, y1) + at(x0, y0) - at(x0, y1) - at(x1, y0)
}

#[link(name = "dl")]
extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    fn dlerror() -> *mut c_char;
}

const RTLD_NOW: c_int = 2;

type ScannerCreate = unsafe extern "C" fn() -> *mut c_void;
type ScannerDestroy = unsafe extern "C" fn(*mut c_void);
type ImageCreate = unsafe extern "C" fn() -> *mut c_void;
type ImageDestroy = unsafe extern "C" fn(*mut c_void);
type ImageSetFormat = unsafe extern "C" fn(*mut c_void, c_ulong);
type ImageSetSize = unsafe extern "C" fn(*mut c_void, c_uint, c_uint);
type ImageSetData = unsafe extern "C" fn(*mut c_void, *const c_void, c_ulong, *mut c_void);
type ScanImage = unsafe extern "C" fn(*mut c_void, *mut c_void) -> c_int;
type FirstSymbol = unsafe extern "C" fn(*const c_void) -> *const c_void;
type SymbolNext = unsafe extern "C" fn(*const c_void) -> *const c_void;
type SymbolData = unsafe extern "C" fn(*const c_void) -> *const c_char;
type SymbolDataLen = unsafe extern "C" fn(*const c_void) -> c_uint;
type SetVerbosity = unsafe extern "C" fn(c_int);

struct Zbar {
    create_scanner: ScannerCreate,
    destroy_scanner: ScannerDestroy,
    create_image: ImageCreate,
    destroy_image: ImageDestroy,
    set_format: ImageSetFormat,
    set_size: ImageSetSize,
    set_data: ImageSetData,
    scan: ScanImage,
    first: FirstSymbol,
    next: SymbolNext,
    data: SymbolData,
    data_len: SymbolDataLen,
}

fn zbar_api() -> Result<&'static Zbar> {
    static API: OnceLock<Zbar> = OnceLock::new();
    if let Some(api) = API.get() {
        return Ok(api);
    }
    let loaded = load_zbar()?;
    Ok(API.get_or_init(|| loaded))
}

fn load_zbar() -> Result<Zbar> {
    let library = CString::new("libzbar.so.0").unwrap();
    let handle = unsafe {
        dlerror();
        dlopen(library.as_ptr(), RTLD_NOW)
    };
    if handle.is_null() {
        let detail = unsafe { dl_error_text() };
        bail!("libzbar.so.0 is not available: {detail}");
    }
    unsafe {
        let set_verbosity: SetVerbosity = zbar_symbol(handle, "zbar_set_verbosity")?;
        set_verbosity(0);
        Ok(Zbar {
            create_scanner: zbar_symbol(handle, "zbar_image_scanner_create")?,
            destroy_scanner: zbar_symbol(handle, "zbar_image_scanner_destroy")?,
            create_image: zbar_symbol(handle, "zbar_image_create")?,
            destroy_image: zbar_symbol(handle, "zbar_image_destroy")?,
            set_format: zbar_symbol(handle, "zbar_image_set_format")?,
            set_size: zbar_symbol(handle, "zbar_image_set_size")?,
            set_data: zbar_symbol(handle, "zbar_image_set_data")?,
            scan: zbar_symbol(handle, "zbar_scan_image")?,
            first: zbar_symbol(handle, "zbar_image_first_symbol")?,
            next: zbar_symbol(handle, "zbar_symbol_next")?,
            data: zbar_symbol(handle, "zbar_symbol_get_data")?,
            data_len: zbar_symbol(handle, "zbar_symbol_get_data_length")?,
        })
    }
}

unsafe fn zbar_symbol<T>(handle: *mut c_void, name: &str) -> Result<T> {
    let c_name = CString::new(name).with_context(|| format!("symbol {name}"))?;
    dlerror();
    let ptr = dlsym(handle, c_name.as_ptr());
    if ptr.is_null() {
        bail!("libzbar symbol {name}: {}", dl_error_text());
    }
    assert_eq!(std::mem::size_of::<T>(), std::mem::size_of::<*mut c_void>());
    Ok(std::mem::transmute_copy(&ptr))
}

unsafe fn dl_error_text() -> String {
    let err = dlerror();
    if err.is_null() {
        "unknown error".to_string()
    } else {
        CStr::from_ptr(err).to_string_lossy().into_owned()
    }
}

fn decode_y800(bytes: &[u8], width: u32, height: u32) -> Result<Vec<String>> {
    let need = (width as usize)
        .checked_mul(height as usize)
        .context("barcode crop is too large")?;
    if width == 0 || height == 0 || bytes.len() < need {
        bail!("barcode crop is empty");
    }
    let zbar = zbar_api()?;
    unsafe {
        let scanner = (zbar.create_scanner)();
        if scanner.is_null() {
            bail!("zbar could not create a scanner");
        }
        let image = (zbar.create_image)();
        if image.is_null() {
            (zbar.destroy_scanner)(scanner);
            bail!("zbar could not create an image");
        }
        (zbar.set_format)(image, ZBAR_Y800);
        (zbar.set_size)(image, width, height);
        (zbar.set_data)(
            image,
            bytes.as_ptr().cast(),
            need as c_ulong,
            std::ptr::null_mut(),
        );
        let count = (zbar.scan)(scanner, image);
        let mut values = Vec::new();
        if count > 0 {
            let mut symbol = (zbar.first)(image);
            while !symbol.is_null() {
                let data = (zbar.data)(symbol);
                let len = (zbar.data_len)(symbol) as usize;
                if !data.is_null() && len > 0 {
                    let slice = std::slice::from_raw_parts(data.cast::<u8>(), len);
                    if let Ok(text) = std::str::from_utf8(slice) {
                        let text = text.trim();
                        if !text.is_empty() {
                            values.push(text.to_string());
                        }
                    }
                }
                symbol = (zbar.next)(symbol);
            }
        }
        (zbar.destroy_image)(image);
        (zbar.destroy_scanner)(scanner);
        if count < 0 {
            bail!("zbar could not scan the barcode crop");
        }
        Ok(values)
    }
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
    fn bottom_right_window_covers_the_job_card_barcode() {
        // 857.15 x 595.05 pt landscape job card at 300 DPI.
        assert_eq!(bottom_right_window(3571, 2479), (2499, 1784, 1072, 695));
        assert_eq!(bottom_right_window(1, 1), (0, 0, 1, 1));
    }

    #[test]
    fn right_hand_window_is_the_full_height_edge() {
        let (x, y, w, h) = right_hand_window(2480, 3508);
        assert_eq!(x, 2480 * 80 / 100);
        assert_eq!(y, 0);
        assert_eq!(w, 2480 - x);
        assert_eq!(h, 3508);
        assert_eq!(right_hand_window(1, 1), (0, 0, 1, 1));
    }

    #[test]
    fn top_margin_window_is_the_band_above_the_border() {
        let (x, y, w, h) = top_margin_window(3555, 2485);
        assert_eq!(x, 0);
        assert_eq!(y, 0);
        assert_eq!(w, 3555);
        assert_eq!(h, 2485 * 12 / 100);
        assert_eq!(top_margin_window(1, 1), (0, 0, 1, 1));
    }

    #[test]
    fn left_hand_window_is_the_margin_outside_the_border() {
        let (x, y, w, h) = left_hand_window(2479, 3538);
        assert_eq!(x, 0);
        assert_eq!(y, 0);
        assert_eq!(w, 2479 * 15 / 100);
        assert_eq!(h, 3538);
        assert_eq!(left_hand_window(1, 1), (0, 0, 1, 1));
    }

    #[test]
    fn rotate_gray_ccw_turns_the_right_edge_upright() {
        let square = GrayImage {
            width: 2,
            height: 2,
            bytes: vec![1, 2, 3, 4],
        };
        let rotated = rotate_gray_ccw(&square).unwrap();
        assert_eq!(rotated.width, 2);
        assert_eq!(rotated.height, 2);
        assert_eq!(rotated.bytes, vec![2, 4, 1, 3]);

        let wide = GrayImage {
            width: 3,
            height: 2,
            bytes: vec![1, 2, 3, 4, 5, 6],
        };
        let rotated = rotate_gray_ccw(&wide).unwrap();
        assert_eq!(rotated.width, 2);
        assert_eq!(rotated.height, 3);
        assert_eq!(rotated.bytes, vec![3, 6, 2, 5, 1, 4]);

        let empty = GrayImage {
            width: 0,
            height: 1,
            bytes: vec![],
        };
        assert!(rotate_gray_ccw(&empty).is_err());
    }

    #[test]
    fn parse_osd_report_reads_the_clockwise_correction() {
        let report = "\
Page number: 0
Orientation in degrees: 90
Rotate: 270
Orientation confidence: 9.17
Script: Latin
Script confidence: 2.40
";
        let page = parse_osd_report(report).unwrap();
        assert_eq!(page.degrees, 270);
        assert!(page.confidence > 9.0);
        assert!(osd_is_confident(&page));
        assert_eq!(osd_plan(Some(page)), OsdPlan::RotateOnce(270));
    }

    #[test]
    fn parse_osd_report_rejects_a_weak_or_unusable_angle() {
        assert!(parse_osd_report("Rotate: 270\n").is_none());
        assert!(parse_osd_report("Orientation confidence: 5\n").is_none());
        assert!(parse_osd_report("Rotate: 45\nOrientation confidence: 9\n").is_none());
        assert!(parse_osd_report("Rotate: 90\nOrientation confidence: -1\n").is_none());
        assert!(parse_osd_report("Rotate: 90\nOrientation confidence: nan\n").is_none());
        let low = parse_osd_report("Rotate: 180\nOrientation confidence: 1.5\n").unwrap();
        assert!(!osd_is_confident(&low));
        assert_eq!(osd_plan(Some(low)), OsdPlan::TryRemaining);
        let upright = parse_osd_report("Rotate: 0\nOrientation confidence: 2.0\n").unwrap();
        assert!(osd_is_confident(&upright));
        assert_eq!(osd_plan(Some(upright)), OsdPlan::KeepUpright);
        assert_eq!(osd_plan(None), OsdPlan::TryRemaining);
    }

    #[test]
    fn rotate_gray_turns_by_quarter() {
        let square = GrayImage {
            width: 2,
            height: 2,
            bytes: vec![1, 2, 3, 4],
        };
        assert_eq!(rotate_gray(&square, 0).unwrap().bytes, vec![1, 2, 3, 4]);
        assert_eq!(rotate_gray(&square, 90).unwrap().bytes, vec![3, 1, 4, 2]);
        assert_eq!(rotate_gray(&square, 180).unwrap().bytes, vec![4, 3, 2, 1]);
        assert_eq!(rotate_gray(&square, 270).unwrap().bytes, vec![2, 4, 1, 3]);
        let turned = rotate_gray(&square, 90).unwrap();
        assert_eq!(rotate_gray(&turned, 270).unwrap().bytes, square.bytes);

        let wide = GrayImage {
            width: 3,
            height: 2,
            bytes: vec![1, 2, 3, 4, 5, 6],
        };
        let clockwise = rotate_gray(&wide, 90).unwrap();
        assert_eq!(clockwise.width, 2);
        assert_eq!(clockwise.height, 3);
        assert_eq!(clockwise.bytes, vec![4, 1, 5, 2, 6, 3]);
        let half = rotate_gray(&wide, 180).unwrap();
        assert_eq!(half.width, 3);
        assert_eq!(half.height, 2);
        assert_eq!(half.bytes, vec![6, 5, 4, 3, 2, 1]);
        assert_eq!(
            rotate_gray(&wide, 270).unwrap().bytes,
            rotate_gray_ccw(&wide).unwrap().bytes
        );

        assert!(rotate_gray(&square, 45).is_err());
        let empty = GrayImage {
            width: 0,
            height: 1,
            bytes: vec![],
        };
        assert!(rotate_gray(&empty, 90).is_err());
    }

    #[test]
    fn write_pgm_round_trips_the_rotated_raster() {
        let image = GrayImage {
            width: 2,
            height: 2,
            bytes: vec![1, 2, 3, 4],
        };
        let rotated = rotate_gray_ccw(&image).unwrap();
        let dir = temp_work_dir().unwrap();
        let _cleanup = RemoveDir(dir.clone());
        let path = dir.join("title.pgm");
        write_pgm(&path, &rotated).unwrap();
        let parsed = read_pgm(&path).unwrap();
        assert_eq!(parsed.width, rotated.width);
        assert_eq!(parsed.height, rotated.height);
        assert_eq!(parsed.bytes, rotated.bytes);
    }

    #[tokio::test]
    async fn rotated_right_strip_reads_the_sideways_job_number() {
        let card = Path::new("/mnt/fh/InPut/Production/Exceptions/1_016.pdf");
        if !card.is_file() {
            return;
        }
        let extracted = ocr_rotated_right_strip(card).await.unwrap();
        assert!(extracted.text.contains("17997682"), "{}", extracted.text);
    }

    #[tokio::test]
    async fn top_margin_reads_the_job_number_above_the_border() {
        let card = Path::new("/mnt/fh/InPut/Production/Exceptions/1_879.pdf");
        if !card.is_file() {
            return;
        }
        let extracted = ocr_top_margin(card).await.unwrap();
        assert!(extracted.text.contains("17943949"), "{}", extracted.text);
    }

    #[tokio::test]
    async fn rotated_left_strip_reads_the_upward_job_number() {
        let card = Path::new("/mnt/fh/InPut/Production/Exceptions/1_875.pdf");
        if !card.is_file() {
            return;
        }
        let extracted = ocr_rotated_left_strip(card).await.unwrap();
        assert!(extracted.text.contains("17967997"), "{}", extracted.text);
    }

    #[test]
    fn pgm_parser_reads_an_8_bit_raster() {
        let mut raw = b"P5\n# comment\n2 2\n255\n".to_vec();
        raw.extend_from_slice(&[0, 255, 128, 64]);
        let image = parse_pgm(&raw).unwrap();
        assert_eq!(image.width, 2);
        assert_eq!(image.height, 2);
        assert_eq!(image.bytes, vec![0, 255, 128, 64]);
        assert!(parse_pgm(b"P5\n1 1\n65535\n\x00\x00").is_err());
        assert!(parse_pgm(b"P5\n2 2\n255\n\x00").is_err());
    }

    #[test]
    fn eight_digit_read_keeps_only_a_job_number() {
        assert_eq!(
            accept_eight_digits("17975679\n").as_deref(),
            Some("17975679")
        );
        assert_eq!(
            accept_eight_digits(" 1797 5679 \r\n").as_deref(),
            Some("17975679")
        );
        assert!(accept_eight_digits("1797567").is_none());
        assert!(accept_eight_digits("179756791").is_none());
        assert!(accept_eight_digits("17975679\n14975679").is_none());
        assert!(accept_eight_digits("14975679x").is_none());
        assert!(accept_eight_digits("").is_none());
    }

    #[test]
    fn contrast_boost_is_mild_and_flat_gray_stays_put() {
        let image = GrayImage {
            width: 2,
            height: 1,
            bytes: vec![100, 180],
        };
        assert_eq!(boost_contrast(&image, 1.25).bytes, vec![90, 190]);
        let flat = GrayImage {
            width: 1,
            height: 1,
            bytes: vec![140],
        };
        assert_eq!(boost_contrast(&flat, JOB_NUMBER_CONTRAST).bytes, vec![140]);
    }

    #[test]
    fn adaptive_threshold_keeps_a_dark_pixel_on_white() {
        let mut bytes = vec![255u8; 9];
        bytes[4] = 0;
        let image = GrayImage {
            width: 3,
            height: 3,
            bytes,
        };
        let out = adaptive_threshold(&image, 3, 10).unwrap();
        assert_eq!(out.bytes, vec![255, 255, 255, 255, 0, 255, 255, 255, 255]);
    }

    #[test]
    fn job_number_clean_thresholds_a_stroke_and_leaves_the_raw_crop() {
        let mut bytes = vec![200u8; 49];
        for y in 0..7 {
            bytes[y * 7 + 3] = 40;
        }
        let image = GrayImage {
            width: 7,
            height: 7,
            bytes: bytes.clone(),
        };
        let cleaned = clean_job_number_image(&image).unwrap();
        assert_eq!(image.bytes, bytes);
        assert_eq!(cleaned.width, 7);
        assert_eq!(cleaned.height, 7);
        assert_eq!(cleaned.bytes[3], 0);
        assert_eq!(cleaned.bytes[0], 255);
        let flat = GrayImage {
            width: 5,
            height: 5,
            bytes: vec![180; 25],
        };
        let cleaned = clean_job_number_image(&flat).unwrap();
        assert!(cleaned.bytes.iter().all(|pixel| *pixel == 255));
        assert!(clean_job_number_image(&GrayImage {
            width: 0,
            height: 1,
            bytes: vec![],
        })
        .is_err());
        assert!(clean_job_number_image(&GrayImage {
            width: 2,
            height: 2,
            bytes: vec![1, 2],
        })
        .is_err());
    }

    #[test]
    fn digit_pass_writes_a_cleaned_file_and_blank_paper_is_not_a_job_number() {
        let work = temp_work_dir().unwrap();
        let _cleanup = RemoveDir(work.clone());
        let image = GrayImage {
            width: 200,
            height: 80,
            bytes: vec![255; 200 * 80],
        };
        let raw = work.join("raw.pgm");
        write_pgm(&raw, &image).unwrap();
        let (text, _boxes) = ocr_job_number_crop(&image, &raw, &work).unwrap();
        assert!(work.join("job-digits.pgm").is_file());
        assert_eq!(read_pgm(&raw).unwrap().bytes, image.bytes);
        assert!(accept_eight_digits(&text).is_none(), "{text:?}");
        let cleaned = read_pgm(&work.join("job-digits.pgm")).unwrap();
        assert_eq!(cleaned.width, image.width);
        assert_eq!(cleaned.height, image.height);
        assert_ne!(raw, work.join("job-digits.pgm"));
    }

    #[tokio::test]
    async fn bottom_right_barcode_reads_the_job_card_corner() {
        let card = Path::new("/mnt/fh/InPut/Production/Exceptions/1.pdf");
        if card.is_file() {
            let values = read_bottom_right_barcode(card).await.unwrap();
            assert_eq!(values, vec!["17975654".to_string()]);
        }
        let drawing = Path::new("/mnt/fh/OutPut/Production/17997912.pdf");
        if drawing.is_file() {
            let values = read_bottom_right_barcode(drawing).await.unwrap();
            assert!(
                values.iter().all(|value| {
                    let digits = value.bytes().all(|byte| byte.is_ascii_digit());
                    !digits || !(6..=8).contains(&value.len())
                }),
                "{values:?}"
            );
        }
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
