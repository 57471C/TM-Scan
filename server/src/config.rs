use anyhow::{Context, Result};
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
pub struct Config {
    pub intake: PathBuf,
    pub review: PathBuf,
    pub processed: PathBuf,
    pub templates: PathBuf,
}

impl Config {
    pub fn load() -> Result<Self> {
        let path = std::env::var("TM_SCAN_CONFIG")
            .unwrap_or_else(|_| "config.json".to_string());

        let text = std::fs::read_to_string(&path)
            .with_context(|| format!("Failed to read config from {}", path))?;

        let cfg: Config = serde_json::from_str(&text)
            .with_context(|| format!("Failed to parse {}", path))?;

        Ok(cfg)
    }
}
