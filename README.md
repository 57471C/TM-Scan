# TM-Scan

Document intake pipeline for Triple M.

Watches a network folder for scanned PDFs, classifies them with explicit templates, extracts fields via OCR (anchor-based rules), and routes results to CSV or MSSQL. Low-confidence documents are moved to a `review/` folder for human correction.

## Layout

```
intake/          ← drop scanned PDFs here (watched)
review/          ← low-confidence items land here
processed/       ← successfully handled documents
templates/       ← JSON template definitions
server/          ← Linux Rust processing service
```

## Server (Linux Mint)

```bash
cd server
cargo build --release
# configure paths, then run
./target/release/tm-scan
```

Templates are JSON files describing classification rules and field extractors (anchor text + extraction type such as "numerals").

Client (Tauri or web) is planned for template administration and the review queue.
