//! OCR the first page of a scanned PDF with the system `tesseract` CLI.
//!
//! Tesseract reads images, not PDFs, so the page is rendered with `pdftoppm`
//! (poppler-utils) and that image is passed to `tesseract`.

use anyhow::{bail, Context, Result};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

const RENDER_DPI: &str = "300";

static WORK_DIR_SEQ: AtomicU64 = AtomicU64::new(0);

pub async fn ocr_pdf(path: &Path) -> Result<String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || ocr_pdf_sync(&path))
        .await
        .context("OCR task panicked")?
}

fn ocr_pdf_sync(path: &Path) -> Result<String> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => bail!("PDF path is not a file: {}", path.display()),
        Err(e) if e.kind() == ErrorKind::NotFound => {
            bail!("PDF not found: {}", path.display());
        }
        Err(e) => bail!("Cannot read PDF {}: {}", path.display(), e),
    }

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

    #[tokio::test]
    async fn ocr_reads_text_from_first_page_when_tesseract_is_installed() {
        if !tesseract_available() {
            eprintln!("skipping OCR integration test: tesseract is not on PATH");
            return;
        }
        let dir = scratch_dir();
        let pdf = dir.join("invoice.pdf");
        write_text_pdf(&pdf, "INVOICE 48291");

        let text = ocr_pdf(&pdf).await.expect("ocr");
        let upper = text.to_uppercase();
        assert!(
            upper.contains("INVOICE") && upper.contains("48291"),
            "unexpected OCR text: {text:?}"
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
