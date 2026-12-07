use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};

fn default_poll_interval_secs() -> u64 {
    30
}

#[derive(Debug, Deserialize)]
pub struct Config {
    pub intake: PathBuf,
    pub review: PathBuf,
    pub processed: PathBuf,
    pub templates: PathBuf,
    /// Unmatched PDFs land here. Omitted or empty means `<intake parent>/exceptions`.
    #[serde(default)]
    pub exceptions: PathBuf,
    #[serde(default = "default_poll_interval_secs")]
    pub poll_interval_secs: u64,
}

impl Config {
    pub fn load() -> Result<Self> {
        let path = std::env::var("TM_SCAN_CONFIG").unwrap_or_else(|_| "config.json".to_string());

        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("Failed to read config from {}", path))?;

        let mut cfg: Config =
            serde_json::from_str(&text).with_context(|| format!("Failed to parse {}", path))?;
        cfg.apply_defaults();

        tracing::info!("Loaded config from {}:\n{:#?}", path, cfg);

        cfg.validate()
            .with_context(|| format!("Invalid config in {}", path))?;

        Ok(cfg)
    }

    /// Fill paths that the JSON left out. An empty `exceptions` value uses the
    /// same parent directory as intake, so the default stays on that share.
    fn apply_defaults(&mut self) {
        if self.exceptions.as_os_str().is_empty() {
            self.exceptions = default_exceptions_dir(&self.intake);
        }
    }

    fn validate(&self) -> Result<()> {
        for (name, path) in [
            ("intake", &self.intake),
            ("review", &self.review),
            ("processed", &self.processed),
            ("exceptions", &self.exceptions),
            ("templates", &self.templates),
        ] {
            ensure_dir_writable(name, path)?;
        }
        Ok(())
    }
}

fn default_exceptions_dir(intake: &Path) -> PathBuf {
    match intake.parent() {
        Some(parent) => parent.join("exceptions"),
        None => PathBuf::from("exceptions"),
    }
}

/// Startup must stop, with a specific path and reason, when a configured
/// directory is missing or cannot accept new files.
fn ensure_dir_writable(name: &str, path: &Path) -> Result<()> {
    match std::fs::metadata(path) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => {
            bail!("{} path is not a directory: {}", name, path.display());
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            bail!(
                "{} path is missing: {} (expected an existing writable directory)",
                name,
                path.display()
            );
        }
        Err(e) => {
            bail!("{} path is not writable: {} ({})", name, path.display(), e);
        }
    }

    let probe = path.join(format!(".tm-scan-writecheck-{}", std::process::id()));
    let write_result = match std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&probe)
    {
        Ok(mut file) => file.write_all(b"ok"),
        Err(e) => Err(e),
    };
    let remove_result = std::fs::remove_file(&probe);

    match write_result {
        Ok(()) => {
            if let Err(e) = remove_result {
                tracing::warn!(
                    "Could not remove write-check file {}: {}",
                    probe.display(),
                    e
                );
            }
            Ok(())
        }
        Err(e) => {
            bail!("{} path is not writable: {} ({})", name, path.display(), e);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir() -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let n = N.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "tm-scan-cfg-{}-{}-{}",
            std::process::id(),
            nanos,
            n
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn poll_interval_defaults_to_30_when_omitted() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed",
                "templates": "/templates"
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.poll_interval_secs, 30);
    }

    #[test]
    fn poll_interval_reads_explicit_value() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed",
                "templates": "/templates",
                "poll_interval_secs": 12
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.poll_interval_secs, 12);
    }

    #[test]
    fn exceptions_defaults_to_the_intake_share() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
                "templates": "/mnt/k_drive/Temp/TM-Scan/templates"
            }"#,
        )
        .unwrap();
        assert!(cfg.exceptions.as_os_str().is_empty());
        cfg.apply_defaults();
        assert_eq!(
            cfg.exceptions,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/exceptions")
        );
    }

    #[test]
    fn exceptions_keeps_an_explicit_path() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
                "templates": "/mnt/k_drive/Temp/TM-Scan/templates",
                "exceptions": "/custom/exceptions"
            }"#,
        )
        .unwrap();
        cfg.apply_defaults();
        assert_eq!(cfg.exceptions, PathBuf::from("/custom/exceptions"));
    }

    #[test]
    fn rejects_missing_directory() {
        let path = std::env::temp_dir().join(format!(
            "tm-scan-missing-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = fs::remove_dir_all(&path);
        let err = ensure_dir_writable("intake", &path).unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("intake"), "{msg}");
        assert!(msg.contains("missing"), "{msg}");
        assert!(msg.contains(&path.display().to_string()), "{msg}");
    }

    #[test]
    fn rejects_path_that_is_not_a_directory() {
        let dir = scratch_dir();
        let file = dir.join("not-a-dir");
        fs::write(&file, b"x").unwrap();
        let err = ensure_dir_writable("templates", &file).unwrap_err();
        let msg = format!("{:#}", err);
        assert!(msg.contains("templates"), "{msg}");
        assert!(msg.contains("not a directory"), "{msg}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn accepts_writable_directory() {
        let dir = scratch_dir();
        ensure_dir_writable("processed", &dir).unwrap();
        assert!(!dir
            .join(format!(".tm-scan-writecheck-{}", std::process::id()))
            .exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_unwritable_directory() {
        use std::os::unix::fs::PermissionsExt;

        let dir = scratch_dir();
        let mut perms = fs::metadata(&dir).unwrap().permissions();
        perms.set_mode(0o555);
        fs::set_permissions(&dir, perms).unwrap();

        let result = ensure_dir_writable("review", &dir);

        let mut perms = fs::metadata(&dir).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&dir, perms).unwrap();
        let _ = fs::remove_dir_all(&dir);

        match result {
            Err(err) => {
                let msg = format!("{:#}", err);
                assert!(msg.contains("review"), "{msg}");
                assert!(msg.contains("not writable"), "{msg}");
            }
            // Root and some capability sets ignore directory mode bits.
            Ok(()) => {}
        }
    }
}
