use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::io::Write;
use std::path::{Path, PathBuf};

fn default_poll_interval_secs() -> u64 {
    5
}

fn default_max_concurrent() -> usize {
    4
}

fn default_filehold_api() -> bool {
    true
}

#[derive(Debug, Deserialize)]
pub struct Config {
    pub intake: PathBuf,
    pub review: PathBuf,
    pub processed: PathBuf,
    /// Sent FileHold documents land here. A flat FileHold base uses `{base}/archive`.
    /// A mounted share uses `{base}/OutPut/-Archive` when that directory exists.
    /// Omitted or empty, with no base, means `<processed parent>/archive`.
    #[serde(default)]
    pub archive: PathBuf,
    /// Unmatched PDFs land here. Omitted or empty means `<intake parent>/exceptions`.
    #[serde(default)]
    pub exceptions: PathBuf,
    #[serde(default = "default_poll_interval_secs")]
    pub poll_interval_secs: u64,
    /// Intake PDFs processed at the same time. Omitted means 4.
    /// Zero is raised to 1 so a poll cannot wait on an empty semaphore.
    #[serde(default = "default_max_concurrent")]
    pub max_concurrent: usize,
    /// Optional FileHold share. An absolute path replaces intake, review,
    /// exceptions, and processed when the share has either the flat folders
    /// `input`, `review`, `exceptions`, and `output`, or the mounted folders
    /// `InPut`, `InPut/Review`, `InPut/Exceptions`, and `OutPut`. Empty keeps
    /// the JSON paths. Templates stay in [`crate::template::TEMPLATE_DIR`].
    #[serde(default)]
    pub base_directory: String,
    /// When false, processed PDFs are not posted or moved. Omitted means on.
    #[serde(default = "default_filehold_api")]
    pub filehold_api: bool,
}

/// True unless config JSON sets `filehold_api` to false.
/// A missing file or a value other than false keeps FileHold posts on.
pub fn filehold_api_enabled() -> bool {
    let path = std::env::var("TM_SCAN_CONFIG").unwrap_or_else(|_| "config.json".to_string());
    match std::fs::read_to_string(&path) {
        Ok(text) => filehold_api_from_config_text(&text),
        Err(_) => true,
    }
}

pub fn filehold_api_from_config_text(text: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(text) else {
        return true;
    };
    value.get("filehold_api") != Some(&serde_json::Value::Bool(false))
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
    /// A set FileHold base replaces those folders only when its subfolders exist.
    fn apply_defaults(&mut self) {
        if self.max_concurrent == 0 {
            tracing::warn!("max_concurrent 0 is not usable; processing 1 PDF at a time");
            self.max_concurrent = 1;
        }
        if self.exceptions.as_os_str().is_empty() {
            self.exceptions = default_exceptions_dir(&self.intake);
        }
        self.apply_base_directory();
        if self.archive.as_os_str().is_empty() {
            self.archive = default_archive_dir(&self.processed);
        }
    }

    fn apply_base_directory(&mut self) {
        let Some(base) = filehold_base(&self.base_directory) else {
            return;
        };
        if self.apply_flat_filehold_base(&base) || self.apply_mounted_filehold_base(&base) {
            return;
        }
        tracing::warn!(
            "FileHold base directory {} is set but its intake folders are missing; keeping configured paths",
            base.display()
        );
    }

    /// `input`, `review`, `exceptions`, and `output` under the base.
    /// Sent documents then use `{base}/archive`.
    fn apply_flat_filehold_base(&mut self, base: &Path) -> bool {
        let intake = base.join("input");
        let review = base.join("review");
        let exceptions = base.join("exceptions");
        let processed = base.join("output");
        if !is_directory(&intake)
            || !is_directory(&review)
            || !is_directory(&exceptions)
            || !is_directory(&processed)
        {
            return false;
        }
        self.intake = intake;
        self.review = review;
        self.exceptions = exceptions;
        self.processed = processed;
        self.archive = base.join("archive");
        if let Err(err) = std::fs::create_dir_all(&self.archive) {
            tracing::error!(
                "Could not create FileHold archive {}: {}",
                self.archive.display(),
                err
            );
        }
        true
    }

    /// The mounted share: `InPut`, department folders, and `OutPut/-Archive`.
    /// Review and exceptions for a document that has no department folder are
    /// `InPut/Review` and `InPut/Exceptions`. The archive directory is not created.
    fn apply_mounted_filehold_base(&mut self, base: &Path) -> bool {
        let Some(input) = child_dir(base, &["InPut", "input"]) else {
            return false;
        };
        let Some(output) = child_dir(base, &["OutPut", "output"]) else {
            return false;
        };
        let Some(archive) = child_dir(&output, &["-Archive"]) else {
            return false;
        };
        let Some(review) = ensure_child_dir(&input, "Review") else {
            return false;
        };
        let Some(exceptions) = ensure_child_dir(&input, "Exceptions") else {
            return false;
        };
        self.intake = input;
        self.review = review;
        self.exceptions = exceptions;
        self.processed = output;
        self.archive = archive;
        true
    }

    fn validate(&self) -> Result<()> {
        for (name, path) in [
            ("intake", &self.intake),
            ("review", &self.review),
            ("processed", &self.processed),
            ("archive", &self.archive),
            ("exceptions", &self.exceptions),
        ] {
            ensure_dir_writable(name, path)?;
        }
        Ok(())
    }
}

/// A relative base is ignored so the client and the server do not resolve it
/// against different working directories.
fn filehold_base(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        tracing::warn!(
            "FileHold base directory {} is not absolute; keeping configured paths",
            trimmed
        );
        return None;
    }
    Some(path)
}

fn is_directory(path: &Path) -> bool {
    std::fs::metadata(path)
        .map(|meta| meta.is_dir())
        .unwrap_or(false)
}

fn child_dir(parent: &Path, names: &[&str]) -> Option<PathBuf> {
    names
        .iter()
        .map(|name| parent.join(name))
        .find(|path| is_directory(path))
}

fn ensure_child_dir(parent: &Path, name: &str) -> Option<PathBuf> {
    let path = parent.join(name);
    if is_directory(&path) {
        return Some(path);
    }
    match std::fs::create_dir(&path) {
        Ok(()) => {
            tracing::info!("Created FileHold directory {}", path.display());
            Some(path)
        }
        Err(_) if is_directory(&path) => Some(path),
        Err(err) => {
            tracing::error!("Could not create {}: {}", path.display(), err);
            None
        }
    }
}

fn default_exceptions_dir(intake: &Path) -> PathBuf {
    match intake.parent() {
        Some(parent) => parent.join("exceptions"),
        None => PathBuf::from("exceptions"),
    }
}

fn default_archive_dir(processed: &Path) -> PathBuf {
    match processed.parent() {
        Some(parent) => parent.join("archive"),
        None => PathBuf::from("archive"),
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
    fn poll_interval_defaults_to_5_when_omitted() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed"
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.poll_interval_secs, 5);
    }

    #[test]
    fn poll_interval_reads_explicit_value() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed",
                "poll_interval_secs": 12
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.poll_interval_secs, 12);
    }

    #[test]
    fn max_concurrent_defaults_to_4_when_omitted() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed"
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.max_concurrent, 4);
    }

    #[test]
    fn max_concurrent_reads_an_explicit_value() {
        let cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed",
                "max_concurrent": 2
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.max_concurrent, 2);
    }

    #[test]
    fn max_concurrent_zero_becomes_one() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/intake",
                "review": "/review",
                "processed": "/processed",
                "max_concurrent": 0
            }"#,
        )
        .unwrap();
        assert_eq!(cfg.max_concurrent, 0);
        cfg.apply_defaults();
        assert_eq!(cfg.max_concurrent, 1);
    }

    #[test]
    fn exceptions_defaults_to_the_intake_share() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed"
            }"#,
        )
        .unwrap();
        assert!(cfg.exceptions.as_os_str().is_empty());
        cfg.apply_defaults();
        assert_eq!(
            cfg.exceptions,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/exceptions")
        );
        assert_eq!(
            cfg.archive,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/archive")
        );
    }

    #[test]
    fn exceptions_keeps_an_explicit_path() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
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

    fn config_with_base(base: &Path) -> Config {
        serde_json::from_value(serde_json::json!({
            "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
            "review": "/mnt/k_drive/Temp/TM-Scan/review",
            "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
            "exceptions": "/mnt/k_drive/Temp/TM-Scan/exceptions",
            "base_directory": base.display().to_string()
        }))
        .unwrap()
    }

    #[test]
    fn omitted_base_directory_keeps_configured_paths() {
        let mut cfg: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed"
            }"#,
        )
        .unwrap();
        assert!(cfg.base_directory.is_empty());
        assert!(cfg.filehold_api);
        cfg.apply_defaults();
        assert_eq!(
            cfg.intake,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/intake")
        );
        assert_eq!(
            cfg.processed,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/processed")
        );
    }

    #[test]
    fn filehold_api_defaults_on_and_only_false_disables_it() {
        assert!(filehold_api_from_config_text("{}"));
        assert!(filehold_api_from_config_text(r#"{"filehold_api":true}"#));
        assert!(filehold_api_from_config_text(r#"{"filehold_api":"off"}"#));
        assert!(filehold_api_from_config_text("not json"));
        assert!(!filehold_api_from_config_text(r#"{"filehold_api":false}"#));
        let disabled: Config = serde_json::from_str(
            r#"{
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
                "filehold_api": false
            }"#,
        )
        .unwrap();
        assert!(!disabled.filehold_api);
    }

    #[test]
    fn blank_or_relative_base_directory_keeps_configured_paths() {
        for base in ["  ", "filehold"] {
            let mut cfg: Config = serde_json::from_value(serde_json::json!({
                "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
                "review": "/mnt/k_drive/Temp/TM-Scan/review",
                "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
                "base_directory": base
            }))
            .unwrap();
            cfg.apply_defaults();
            assert_eq!(
                cfg.intake,
                PathBuf::from("/mnt/k_drive/Temp/TM-Scan/intake")
            );
            assert_eq!(
                cfg.exceptions,
                PathBuf::from("/mnt/k_drive/Temp/TM-Scan/exceptions")
            );
            assert_eq!(
                cfg.processed,
                PathBuf::from("/mnt/k_drive/Temp/TM-Scan/processed")
            );
        }
    }

    #[test]
    fn base_directory_is_ignored_when_a_subfolder_is_not_a_directory() {
        let base = scratch_dir();
        for name in ["input", "review", "exceptions"] {
            fs::create_dir(base.join(name)).unwrap();
        }
        fs::write(base.join("output"), b"not a directory").unwrap();
        let mut cfg = config_with_base(&base);
        cfg.apply_defaults();
        assert_eq!(
            cfg.intake,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/intake")
        );
        assert_eq!(
            cfg.review,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/review")
        );
        assert_eq!(
            cfg.processed,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/processed")
        );
        assert_eq!(
            cfg.exceptions,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/exceptions")
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn base_directory_maps_input_and_output() {
        let base = scratch_dir();
        for name in ["input", "review", "exceptions", "output"] {
            fs::create_dir(base.join(name)).unwrap();
        }
        let mut cfg = config_with_base(&base);
        cfg.apply_defaults();
        assert_eq!(cfg.intake, base.join("input"));
        assert_eq!(cfg.review, base.join("review"));
        assert_eq!(cfg.exceptions, base.join("exceptions"));
        assert_eq!(cfg.processed, base.join("output"));
        assert_eq!(cfg.archive, base.join("archive"));
        assert!(cfg.archive.is_dir());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn base_directory_archive_replaces_an_explicit_archive_path() {
        let base = scratch_dir();
        for name in ["input", "review", "exceptions", "output"] {
            fs::create_dir(base.join(name)).unwrap();
        }
        let mut cfg: Config = serde_json::from_value(serde_json::json!({
            "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
            "review": "/mnt/k_drive/Temp/TM-Scan/review",
            "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
            "archive": "/custom/archive",
            "exceptions": "/mnt/k_drive/Temp/TM-Scan/exceptions",
            "base_directory": base.display().to_string()
        }))
        .unwrap();
        cfg.apply_defaults();
        assert_eq!(cfg.processed, base.join("output"));
        assert_eq!(cfg.archive, base.join("archive"));
        assert!(cfg.archive.is_dir());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_mounted_filehold_share_uses_input_output_and_keeps_its_archive() {
        let base = scratch_dir();
        let input = base.join("InPut");
        let output = base.join("OutPut");
        fs::create_dir(&input).unwrap();
        fs::create_dir(&output).unwrap();
        fs::create_dir(output.join("-Archive")).unwrap();
        let mut cfg: Config = serde_json::from_value(serde_json::json!({
            "intake": "/mnt/k_drive/Temp/TM-Scan/intake",
            "review": "/mnt/k_drive/Temp/TM-Scan/review",
            "processed": "/mnt/k_drive/Temp/TM-Scan/processed",
            "archive": "/custom/archive",
            "exceptions": "/mnt/k_drive/Temp/TM-Scan/exceptions",
            "base_directory": base.display().to_string()
        }))
        .unwrap();
        cfg.apply_defaults();
        assert_eq!(cfg.intake, input);
        assert_eq!(cfg.review, input.join("Review"));
        assert_eq!(cfg.exceptions, input.join("Exceptions"));
        assert_eq!(cfg.processed, output);
        assert_eq!(cfg.archive, output.join("-Archive"));
        assert!(cfg.review.is_dir());
        assert!(cfg.exceptions.is_dir());
        assert!(!base.join("archive").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn a_mounted_share_without_an_archive_keeps_configured_paths() {
        let base = scratch_dir();
        fs::create_dir(base.join("InPut")).unwrap();
        fs::create_dir(base.join("OutPut")).unwrap();
        let mut cfg = config_with_base(&base);
        cfg.apply_defaults();
        assert_eq!(
            cfg.intake,
            PathBuf::from("/mnt/k_drive/Temp/TM-Scan/intake")
        );
        assert!(!base.join("InPut").join("Review").exists());
        assert!(!base.join("archive").exists());
        let _ = fs::remove_dir_all(&base);
    }
}
