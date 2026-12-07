use anyhow::Result;
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use std::path::Path;
use tokio::sync::mpsc;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let intake = Path::new("../intake");
    let review = Path::new("../review");
    let processed = Path::new("../processed");

    // Ensure directories exist
    for dir in [intake, review, processed] {
        tokio::fs::create_dir_all(dir).await.ok();
    }

    tracing::info!("Watching {:?}", intake);

    let (tx, mut rx) = mpsc::channel(32);

    let mut watcher = RecommendedWatcher::new(
        move |res: Result<Event, notify::Error>| {
            if let Ok(event) = res {
                let _ = tx.blocking_send(event);
            }
        },
        Config::default(),
    )?;

    watcher.watch(intake, RecursiveMode::NonRecursive)?;

    while let Some(event) = rx.recv().await {
        for path in event.paths {
            if path.extension().map(|e| e == "pdf").unwrap_or(false) {
                tracing::info!("New PDF: {:?}", path);
                // TODO: classify, extract, route
                // For now just move to review as a placeholder
                if let Some(name) = path.file_name() {
                    let dest = review.join(name);
                    if let Err(e) = tokio::fs::rename(&path, &dest).await {
                        tracing::error!("Move failed: {}", e);
                    } else {
                        tracing::info!("Moved to review: {:?}", dest);
                    }
                }
            }
        }
    }

    Ok(())
}
