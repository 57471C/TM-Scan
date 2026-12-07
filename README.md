# TM-Scan

Document intake pipeline for Triple M.

Watches a network folder for scanned PDFs, classifies them with explicit templates, extracts fields via OCR (anchor-based rules), and routes results to CSV or MSSQL. Low-confidence documents are moved to a `review/` folder for human correction.

## Layout

**Code** lives on the Linux Mint box (anywhere, e.g. `~/TM-Scan` or `/opt/tm-scan`).

**Data folders** live on the SMB share and are configured in `server/config.json`:

```
/mnt/k_drive/Temp/TM-Scan/
  intake/          ← drop scanned PDFs here (watched)
  review/          ← low-confidence items land here
  processed/       ← successfully handled documents
  templates/       ← JSON template definitions
```

## Server (Linux Mint)

```bash
git clone https://github.com/57471C/TM-Scan.git
cd TM-Scan/server
cargo build --release

# edit config.json if the SMB path differs
./target/release/tm-scan
```

Override the config file location with `TM_SCAN_CONFIG` if needed.

Templates are JSON files describing classification rules and field extractors (anchor text + extraction type such as "numerals").

Client (Tauri or web) is planned for template administration and the review queue.
