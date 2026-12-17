# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Primary users are Triple M department staff (Accounts AP, Safety/SWP) and internal admins on desktop monitors over VPN. Department staff log in with template-scoped access (`templates` list) to review and approve their department's documents; admins (`["*"]`) see all folders (including unmatched/exceptions), manage users, and operate server/client controls.

## Product Purpose

Internal document intake and review pipeline for Triple M. A Rust server watches an SMB share for scanned PDFs, extracts text from the PDF text layer, classifies documents using JSON templates, extracts structured fields, and writes sidecars. Accepted PDFs wait in `processed/` until a poll posts them to FileHold and moves them to `archive/`. The SvelteKit review client lets staff inspect flagged or review-required PDFs, verify or edit extracted fields alongside PDF anchor highlights and OCR text, and approve or move documents to `processed/`. Success is fast, accurate field verification and approval with zero missed required fields.

## Positioning

Purpose-built internal operational tool coupled directly to Triple M's SMB share folder pipeline (`intake/`, `review/`, `exceptions/`, `processed/`, `templates/`), explicit JSON template rules (sticker/anchor classification, mandatory review flags such as SWP), and direct Linux Mint server/client management.

## Operating Context

- Desktop-first web workspace accessed over VPN via hostname `marker` (or `localhost:5173`).
- Split layout: folder sidebar, resizable PDF queue table with bulk select/move/delete, resizable right-hand PDF preview (`pdfjs-dist` with template anchor highlights), editable sidecar fields, and OCR text pane; dark mode default with light mode toggle persisted in `localStorage`.
- Data resides on SMB share mounted at `/mnt/k_drive/Temp/TM-Scan/` (`TM_SCAN_ROOT` override); Rust server and Vite/SvelteKit client run on Linux Mint (`/home/terry/TM-Scan/`).
- Active templates: `AccountsAP` (Accounts AP Invoice: `vendor`, `order`, renamed PDF queued for FileHold) and `swp` (Safe Work Procedure: `SWPD:`, `doc_id`, `staff_id`, page-split, `require_review: true`, queued for FileHold on approve).

## Capabilities and Constraints

- Never bind to port 8080 (owned by another service; Vite uses 5173).
- Vite must preserve `server.host: true` and `allowedHosts: ['marker', 'localhost']` for VPN access.
- OCR fallback is disabled; only the PDF text layer is used.
- Routing: full matches go to `processed/`; low-confidence, incomplete, or `require_review: true` (SWP always requires human review) go to `review/`; unmatched go to `exceptions/`. A poll posts configured FileHold documents from `processed/`, with that template's metadata fields only, and moves the PDF and sidecar JSON to `{base}/archive`. A failed upload stays in `processed/` and is retried. Archive files older than 10 days are deleted on each poll.
- Local auth (`POST /api/login`, `tm_scan_session` cookie, bcrypt hashes in the PostgreSQL `users` table) with per-template access; `is_admin` or `["*"]` required for `/users` and unmatched/exceptions; last admin cannot be deleted.
- Admin Settings page (accounts with `["*"]`) runs `scripts/` to stop/build/restart the Rust server and Vite client, and stores the SWP API token server-side; live server status indicator in header; template flowcharts in `templates` view and `/templates`. `GET /server-status` requires that same admin session.
- Preserve existing Triple M / TM-Scan terminology (`intake`, `review`, `exceptions`, `processed`, `templates`, `sidecar`, `SWPD`, `AccountsAP`).

## Brand Commitments

Internal Triple M application named TM-Scan; no extra corporate brand guidelines beyond keeping existing Triple M / TM-Scan terminology.

## Evidence on Hand

Working SvelteKit client (`client/`, with unit tests via `npm test`), Rust server (`server/`), and live template JSONs (`templates/AccountsAP.json`, `templates/swp.json`). Internal tool with no public marketing claims, testimonials, or press assets—do not fabricate any.

## Product Principles

1. Accuracy over guesswork — keep PDF anchor highlights, extracted fields, and raw text visible together so reviewers verify before approving.
2. Template-scoped focus — show each user only the templates and queues they own; keep admin and exception noise separated.
3. Desktop operational density — favor scannable tables, resizable panes, and bulk actions built for desktop review sessions.
4. Explicit pipeline visibility — surface server health, folder counts, and template routing flows clearly.
5. Operational safety — honor host constraints (no port 8080, VPN `marker`, mandatory SWP review, delete confirmations).
