//! Read the text of a PDF, preferring an embedded text layer.
//!
//! `pdftotext` pulls the existing text. When that text is empty or shorter
//! than [`MIN_TEXT_LAYER_CHARS`] non-whitespace characters, the first page is
//! rendered with `pdftoppm` and read with the `tesseract` CLI.

use anyhow::{bail, Context, Result};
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

/// Text from a PDF and the method that produced it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedText {
    pub text: String,
    pub method: &'static str,
}

pub async fn ocr_pdf(path: &Path) -> Result<ExtractedText> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || extract_text(&path))
        .await
        .context("Text extraction task panicked")?
}

fn extract_text(path: &Path) -> Result<ExtractedText> {
    ensure_pdf_file(path)?;
    match text_layer(path) {
        Ok(text) if text_layer_is_usable(&text) => {
            tracing::info!("Extraction method for {:?}: {}", path, METHOD_TEXT_LAYER);
            Ok(ExtractedText {
                text,
                method: METHOD_TEXT_LAYER,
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
    let text = ocr_first_page(path)?;
    tracing::info!("Extraction method for {:?}: {}", path, METHOD_OCR);
    Ok(ExtractedText {
        text,
        method: METHOD_OCR,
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

fn ocr_first_page(path: &Path) -> Result<String> {
    let work = temp_work_dir()?;
    let _cleanup = RemoveDir(work.clone());
    let image = render_first_page(path, &work)?;

    let ocr = Command::new("tesseract")
        .arg(&image)
        .arg("stdout")
        .arg("--dpi")
        .arg(RENDER_DPI)
        // One text block. The engine default splits a sparse document page badly.
        .arg("--psm")
        .arg("6")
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

    Ok(String::from_utf8_lossy(&ocr.stdout).into_owned())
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
        assert!(msg.contains(&missing.display().to_string()), "{msg}");
    }

    #[tokio::test]
    async fn invalid_pdf_reports_pdftoppm_failure() {
        let dir = scratch_dir();
        let pdf = dir.join("not-a-pdf.pdf");
        fs::write(&pdf, b"this is not a pdf").unwrap();
        let err = ocr_pdf(&pdf).await.unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("pdftoppm"), "{msg}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn text_layer_shorter_than_50_characters_is_not_usable() {
        assert!(!text_layer_is_usable(""));
        assert!(!text_layer_is_usable(" \n\t"));
        assert!(!text_layer_is_usable("INVOICE 48291"));
        assert!(!text_layer_is_usable(&"a".repeat(49)));
        assert!(text_layer_is_usable(&"a".repeat(50)));
        assert!(text_layer_is_usable(&format!(
            "{}{}",
            " ".repeat(80),
            "b".repeat(50)
        )));
    }

    #[tokio::test]
    async fn uses_text_layer_when_it_has_enough_characters() {
        let dir = scratch_dir();
        let pdf = dir.join("form.pdf");
        write_form_pdf(&pdf);

        let embedded = text_layer(&pdf).expect("pdftotext");
        assert!(
            text_layer_is_usable(&embedded),
            "fixture text layer was too short: {embedded:?}"
        );
        let extracted = ocr_pdf(&pdf).await.expect("extract");
        assert_eq!(extracted.method, METHOD_TEXT_LAYER);
        assert_eq!(extracted.text, embedded);
        assert!(
            extracted.text.contains("ZXQ-TEXTLAYER-7741"),
            "{:?}",
            extracted.text
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn ocr_reads_text_from_first_page_when_tesseract_is_installed() {
        if !tesseract_available() {
            eprintln!("skipping OCR integration test: tesseract is not on PATH");
            return;
        }
        let dir = scratch_dir();
        let pdf = dir.join("invoice.pdf");
        write_text_pdf(&pdf, "INVOICE 48291");
        let embedded = text_layer(&pdf).expect("pdftotext");
        assert!(
            !text_layer_is_usable(&embedded),
            "short fixture should fall back to ocr: {embedded:?}"
        );

        let extracted = ocr_pdf(&pdf).await.expect("ocr");
        assert_eq!(extracted.method, METHOD_OCR);
        let upper = extracted.text.to_uppercase();
        assert!(
            upper.contains("INVOICE") && upper.contains("48291"),
            "unexpected OCR text: {:?}",
            extracted.text
        );
        let _ = fs::remove_dir_all(&dir);
    }

    fn tesseract_available() -> bool {
        Command::new("tesseract")
            .arg("--version")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false)
    }

    fn write_form_pdf(path: &Path) {
        let script = "\
/Courier findfont 12 scalefont setfont
72 720 moveto (Staff Number: 0042) show
72 700 moveto (Employee Details) show
72 680 moveto (Name) show
72 660 moveto (Ada Lovelace) show
72 640 moveto (ZXQ-TEXTLAYER-7741 the embedded text layer is long enough to skip OCR.) show
showpage";
        let status = Command::new("gs")
            .args(["-q", "-o"])
            .arg(path)
            .args(["-sDEVICE=pdfwrite", "-sPAPERSIZE=letter", "-c"])
            .arg(script)
            .stdin(Stdio::null())
            .status()
            .expect("ghostscript (gs) is required to build the text-layer fixture");
        assert!(status.success(), "gs failed: {status}");
    }

    fn write_text_pdf(path: &Path, text: &str) {
        let status = Command::new("gs")
            .args(["-q", "-o"])
            .arg(path)
            .args(["-sDEVICE=pdfwrite", "-sPAPERSIZE=letter", "-c"])
            .arg(format!(
                "/Courier findfont 48 scalefont setfont 72 400 moveto ({text}) show showpage"
            ))
            .stdin(Stdio::null())
            .status()
            .expect("ghostscript (gs) is required to build the OCR fixture");
        assert!(status.success(), "gs failed: {status}");
    }
}
