# TM-Scan

Document intake pipeline for Triple M.

Watches a network folder for scanned PDFs, classifies them with explicit templates, extracts fields via OCR (anchor-based rules), and routes results to CSV or MSSQL. Low-confidence documents are moved to a `review/` folder for human correction.

## Layout

On the Linux Mint box the working directories live on the SMB share:

```
/mnt/k_drive/Temp/TM-Scan/
  intake/          ← drop scanned PDFs here (watched)
  review/          ← low-confidence items land here
  processed/       ← successfully handled documents
  templates/       ← JSON template definitions
```

The server binary can live anywhere; it reads the root path from the `TM_SCAN_ROOT` environment variable (defaults to `/mnt/k_drive/Temp/TM-Scan`).

## Server (Linux Mint)

```bash
cd server
cargo build --release

# default path is already the SMB mount
./target/release/tm-scan

# or override
TM_SCAN_ROOT=/mnt/k_drive/Temp/TM-Scan ./target/release/tm-scan
```

Templates are JSON files describing classification rules and field extractors (anchor text + extraction type such as "numerals").

Client (Tauri or web) is planned for template administration and the review queue.
