# TM-Scan Agent Notes

## Architecture

- **Server** (Rust): runs on the Linux Mint box at `/home/terry/TM-Scan/server`. Watches the SMB share for PDFs, extracts text, matches templates, and writes sidecars. Accounts AP auto-route posts the PDF to FileHold.
- **Client** (SvelteKit): in `client/`. Review UI. Dev server must be reachable over VPN via hostname `marker`.
- **Data**: lives on the SMB share mounted at `/mnt/k_drive/Temp/TM-Scan/` (`intake/`, `review/`, `exceptions/`, `processed/`, `templates/`).

## Hard constraints

- **Never bind to port 8080.** Another service owns it. Vite and any other web process must use a different port (default 5173 is fine).
- Client Vite config must keep `server.host: true` and `allowedHosts: ['marker', 'localhost']` so it works over VPN.
- Templates are JSON files on the share. Classification is by sticker tag (e.g. `SWPD:`).
- OCR fallback is currently disabled. Only the PDF text layer is used.
- Low-confidence or incomplete matches go to `review/`. Unmatched go to `exceptions/`. Full matches go to `processed/`. A configured FileHold template is posted first; a failed upload stays in `review/` with the error. SWP always requires review, and approve posts it.

## Settings

Admin accounts (`templates: ["*"]`) open `/settings` from the header. That session is the only admin gate. The page can:

- Stop / build / restart the Rust server
- Stop / build / restart the Vite client (with hostname support)
- Save the SWP API base URL, endpoint names, and write-only token

The token lives in `server/swp-api.json` (mode 0600, gitignored) or `TM_SCAN_SWP_API_TOKEN`. It is not returned to the browser and is not logged. Do not hard-code port 8080 anywhere.
