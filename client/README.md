# TM-Scan Review Client

SvelteKit review workspace for the TM-Scan share. The page is rendered on the server: folder counts, the PDF table, and sidecar fields come from the share. pdf.js draws the selected PDF in the browser. The workspace is dark by default and can switch to light.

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

## Workspace

The sidebar lists intake, review, exceptions, processed, and templates. The table columns are filename, template, status, staff_id, doc_id, swpd, and processed_at. Select a row to open the PDF, its sidecar fields, and the OCR text.

Drag the right edge of a column header to resize that column. Double-click the edge to reset it. With the edge focused, the left and right arrow keys nudge the width.

Drag the left edge of the preview panel to change its width. The PDF redraws when you release. Drag the bar under the preview to change its height, and the bar above the OCR text to change that pane. Drag that OCR bar up to make the pane taller. The preview and OCR panes stop before they cover the fields. Double-click a bar to reset it.

The header Light and Dark buttons switch the theme. The browser remembers the theme and the pane sizes.

## Users

`users.json` maps a username to the template ids that person can see. The `admin` user sees every document, including unmatched PDFs and PDFs with no template. Everyone else only sees documents whose `template_id` is in their list.

The user picker stores the choice in the `tm_scan_user` cookie. Until a cookie is set, the app uses `TM_SCAN_USER` or `admin`.

## Approve

Approving a document in `review` writes the edited field values into the sidecar, moves the PDF and sidecar to `processed`, and appends a row to the template CSV. The CSV columns follow the template field order, the same order the scan server uses. Required template fields must be filled in. Approve is not offered for the other folders.

## Tests

```bash
npm test
```
