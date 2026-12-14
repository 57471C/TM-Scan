# TM-Scan

Document intake pipeline for Triple M.

Watches a network folder for scanned PDFs, classifies them with explicit templates, extracts fields via OCR (anchor-based rules), and queues accepted PDFs in `processed/`. A poll posts those PDFs to FileHold and moves the accepted ones to `archive/`. Low-confidence documents are moved to a `review/` folder for human correction.

## Layout

**Code** lives on the Linux Mint box at:

```
/home/terry/TM-Scan/
```

**Data folders** live on the SMB share and are configured in `server/config.json`:

```
/mnt/k_drive/Temp/TM-Scan/
  intake/          ← drop scanned PDFs here (watched)
  review/          ← low-confidence items land here
  exceptions/      ← unmatched PDFs land here
  processed/       ← accepted documents waiting to be sent
  archive/         ← documents FileHold has accepted (kept 10 days; `{base}/archive` when a base is set)
  templates/       ← JSON template definitions
```

## Server (Linux Mint)

```bash
cd /home/terry/TM-Scan/server
cargo build --release

# edit config.json if the SMB path differs
./target/release/tm-scan
```

Override the config file location with `TM_SCAN_CONFIG` if needed.

Templates are JSON files describing classification rules and field extractors (anchor text + extraction type such as "numerals").

The review queue is the SvelteKit app in `client/`. It lists those folders, shows each PDF in a table, and previews the selected file. Column widths, the preview panel, and the OCR pane can be resized. The workspace is dark by default, with a light mode in the header. An admin Settings page can stop, build, and restart the Rust server and the Vite client through `scripts/`, and stores the SWP API token on the server. See `client/README.md`.
