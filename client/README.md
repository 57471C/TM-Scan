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

The sidebar lists intake, review, exceptions, processed, and templates. The table columns are a checkbox, filename, template, status, staff_id, doc_id, swpd, processed_at, and actions. The header checkbox selects or clears every visible row. Select a row to open the PDF, its sidecar fields, and the OCR text. When rows are checked, Delete selected removes each of those PDFs plus the `.json` and `.csv` with the same name, after a confirmation. The row Delete button still does that for one file. The preview draws a light box over template anchor text such as `SWPD:` when the PDF text layer has a position for it, and uses a bottom-left placeholder when it does not.

Drag the right edge of a column header to resize that column. Double-click the edge to reset it. With the edge focused, the left and right arrow keys nudge the width.

Drag the left edge of the preview panel to change its width. The PDF redraws when you release. Drag the bar under the preview to change its height, and the bar above the OCR text to change that pane. Drag that OCR bar up to make the pane taller. The preview and OCR panes stop before they cover the fields. Double-click a bar to reset it.

The header Light and Dark buttons switch the theme. The browser remembers the theme and the pane sizes.

## Settings

Accounts with every template (`["*"]`) open Settings from the header. Other accounts do not see the link. That session is the only admin gate. The page can stop, build, and restart the Rust scan server and this Vite client.

The SWP API section stores the base URL, the doc endpoint (`GetSWPDocName`), the staff endpoint (`ListEmployeeDetail`), and a token. The token is write-only. Save keeps it in `server/swp-api.json` (mode 0600, not in git) or uses `TM_SCAN_SWP_API_TOKEN` when that variable is set. The token is not returned to the browser and is not written to logs. When an SWP is open in review, a Doc ID looks up `SWPName` and a staff ID looks up `EmployeeName` and `WorkArea`. Those values sit beside the fields. A failed lookup is a quiet note and does not block the review.

The buttons call the scripts in `scripts/`:

- `stop-server.sh`, `start-server.sh`, `build-server.sh`, `restart-server.sh`
- `stop-client.sh`, `start-client.sh`, `build-client.sh`, `restart-client.sh`

Restarting the client runs `npm run dev -- --host` so the `marker` hostname keeps working. Vite stays on port 5173 unless that port is already taken, and the scripts refuse port 8080. The page shows the script output and a short log. Stopping or restarting the Vite client disconnects the page until it comes back.

## Users

Sign in on the review page. `POST /api/login` checks the password and sets the `tm_scan_session` cookie. Review, processed, and exceptions listings, file downloads, and moves require that session.

Accounts live in the `users` table on the TM-Scan database: `username`, bcrypt `password_hash`, `templates`, and `is_admin`. `["*"]` grants every template, including unmatched and exception documents, and is the only grant that can open the Users and Settings pages. Other accounts see only documents covered by their templates.

The first start copies `server/users.json` when that file exists and the table is empty. A missing file seeds username `admin`, password `admin`, and `templates: ["*"]`. The password is stored only as a hash. An admin can add, edit, and delete users from the Users page. The last admin cannot be deleted.

## Approve

Approving a document in `review` writes the edited field values into the sidecar and moves the PDF and sidecar to `processed`. It does not call FileHold. The scan server posts processed PDFs on its poll, sending only that template's metadata fields, and moves the accepted PDF and sidecar JSON to `{base}/archive` (or the configured `archive/` folder). A failed upload stays in `processed` and is retried. Archive files older than 10 days are deleted on each poll. Required template fields must be filled in. A FileHold template also needs a usable document name before approve will move it. Approve is not offered for the other folders.

## Tests

```bash
npm test
```
