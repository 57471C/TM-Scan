mod config;

use anyhow::Result;
use std::collections::HashSet;
use std::path::PathBuf;
use tokio::time::{sleep, Duration};

async fn process_pdf(path: &PathBuf, review: &PathBuf) {
    tracing::info!("Processing PDF: {:?}", path);
    if let Some(name) = path.file_name() {
        let dest = review.join(name);
        match tokio::fs::rename(path, &dest).await {
            Ok(_) => tracing::info!("Moved to review: {:?}", dest),
            Err(e) => tracing::error!("Move failed for {:?}: {}", path, e),
        }
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let cfg = config::Config::load()?;

    // Process anything already sitting in intake at startup
    tracing::info!("Checking for existing PDFs in intake...");
    if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let path = entry.path();
            if path.extension().map(|e| e == "pdf").unwrap_or(false) {
                process_pdf(&path, &cfg.review).await;
            }
        }
    }

    // Track files we've already seen so we only process new ones going forward
    let mut seen: HashSet<PathBuf> = HashSet::new();

    tracing::info!("Polling {:?} every {}s", cfg.intake, cfg.poll_interval_secs);

    loop {
        sleep(Duration::from_secs(cfg.poll_interval_secs)).await;

        let mut current = HashSet::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
                current.insert(path.clone());

                if path.extension().map(|e| e == "pdf").unwrap_or(false) && !seen.contains(&path) {
                    process_pdf(&path, &cfg.review).await;
                }
            }
        }

        seen = current;
    }
}
