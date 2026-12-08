//! Read the text of a PDF, preferring an embedded text layer.
//!
//! OCR fallback is currently disabled (scanner OCR quality is poor).
//! Only the embedded text layer from `pdftotext` is used.

use anyhow::{bail, Context, Result};
use std::io::ErrorKind;
use std::path::Path;
use std::process::{Command, Output, Stdio};

/// Whitespace does not count. `pdftotext -layout` pads short pages with spaces.
const MIN_TEXT_LAYER_CHARS: usize = 50;

pub const METHOD_TEXT_LAYER: &str = "text-layer";
pub const METHOD_OCR: &str = "ocr"; // kept for compatibility, not currently used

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

    // OCR fallback is disabled for now — scanner OCR quality is poor.
    // We only use the embedded text layer.
    match text_layer(path) {
        Ok(text) => {
            let chars = meaningful_chars(&text);
            if chars < MIN_TEXT_LAYER_CHARS {
                tracing::warn!(
                    "Text layer for {:?} is short ({} non-whitespace chars). OCR fallback is disabled.",
                    path,
                    chars
                );
            } else {
                tracing::info!("Extraction method for {:?}: {}", path, METHOD_TEXT_LAYER);
            }
            Ok(ExtractedText {
                text,
                method: METHOD_TEXT_LAYER,
            })
        }
        Err(err) => {
            tracing::error!(
                "pdftotext failed for {:?}: {:#}. OCR fallback is disabled.",
                path,
                err
            );
            Err(err)
        }
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(0);

    fn scratch_dir() -> PathBuf {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("tm-scan-ocr-test-{}-{}", std::process::id(), seq));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn missing_pdf_is_an_error() {
        let missing = std::env::temp_dir().join(format!(
            "tm-scan-ocr-missing-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let err = ocr_pdf(&missing).await.unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("PDF not found"), "{msg}");
    }

    #[tokio::test]
    async fn uses_text_layer_even_when_short() {
        let dir = scratch_dir();
        let pdf = dir.join("short.pdf");
        // Minimal PDF with very little text — should still succeed (no OCR fallback)
        let status = std::process::Command::new("gs")
            .args(["-q", "-o"])
            .arg(&pdf)
            .args(["-sDEVICE=pdfwrite", "-sPAPERSIZE=letter", "-c"])
            .arg("/Courier findfont 12 scalefont setfont 72 720 moveto (Hi) show showpage")
            .stdin(Stdio::null())
            .status();
        if status.map(|s| s.success()).unwrap_or(false) {
            let extracted = ocr_pdf(&pdf).await.expect("should use text layer");
            assert_eq!(extracted.method, METHOD_TEXT_LAYER);
        }
        let _ = fs::remove_dir_all(&dir);
    }
}
