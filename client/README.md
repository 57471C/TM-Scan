# TM-Scan Review Client

SvelteKit review workspace for the TM-Scan share. The page is rendered on the server: folder counts, the PDF table, and sidecar fields come from the share. pdf.js draws the selected PDF in the browser.

## Dev

```bash
cd client
npm install
npm run dev -- --host
```

Open http://localhost:5173

The share root defaults to `/mnt/k_drive/Temp/TM-Scan` (intake, review, exceptions, processed, templates). Override it with `TM_SCAN_ROOT`. If `TM_SCAN_REVIEW` is set and `TM_SCAN_ROOT` is not, the parent of that review folder is used.

```bash
TM_SCAN_ROOT=/mnt/k_drive/Temp/TM-Scan npm run dev -- --host
```

## Users

`users.json` maps a username to the template ids that person can see. The `admin` user sees every document, including unmatched PDFs and PDFs with no template. Everyone else only sees documents whose `template_id` is in their list.

The user picker stores the choice in the `tm_scan_user` cookie. Until a cookie is set, the app uses `TM_SCAN_USER` or `admin`.

## Approve

Approving a document in `review` writes the edited field values into the sidecar, moves the PDF and sidecar to `processed`, and appends a row to the template CSV. The CSV columns follow the template field order, the same order the scan server uses. Required template fields must be filled in. Approve is not offered for the other folders.
