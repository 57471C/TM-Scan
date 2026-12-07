mod config;

use anyhow::Result;
use std::collections::HashSet;
use std::path::PathBuf;
use tokio::time::{sleep, Duration};

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let cfg = config::Config::load()?;

    // Ensure directories exist
    for dir in [&cfg.intake, &cfg.review, &cfg.processed, &cfg.templates] {
        tokio::fs::create_dir_all(dir).await.ok();
    }

    tracing::info!("Intake: {:?}", cfg.intake);
    tracing::info!("Review: {:?}", cfg.review);
    tracing::info!("Processed: {:?}", cfg.processed);
    tracing::info!("Templates: {:?}", cfg.templates);

    // Track files we've already seen so we only process new ones
    let mut seen: HashSet<PathBuf> = HashSet::new();

    // Seed with anything already present
    if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            seen.insert(entry.path());
        }
    }

    tracing::info!("Polling {:?} every 5s", cfg.intake);

    loop {
        sleep(Duration::from_secs(5)).await;

        let mut current = HashSet::new();
        if let Ok(mut entries) = tokio::fs::read_dir(&cfg.intake).await {
            while let Ok(Some(entry)) = entries.next_entry().await {
                let path = entry.path();
                current.insert(path.clone());

                if path.extension().map(|e| e == "pdf").unwrap_or(false)
                    && !seen.contains(&path)
                {
                    tracing::info!("New PDF: {:?}", path);
                    // TODO: classify, extract, route
                    // For now just move to review as a placeholder
                    if let Some(name) = path.file_name() {
                        let dest = cfg.review.join(name);
                        if let Err(e) = tokio::fs::rename(&path, &dest).await {
                            tracing::error!("Move failed: {}", e);
                        } else {
                            tracing::info!("Moved to review: {:?}", dest);
                        }
                    }
                }
            }
        }

        seen = current;
    }
}
