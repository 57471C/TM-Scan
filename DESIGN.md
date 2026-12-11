---
name: "TM-Scan"
description: "Dense, dark-first operational review workbench for Triple M document intake and verification."
colors:
  action-sky: "#0284c7"
  hover-sky: "#0ea5e9"
  link-sky: "#38bdf8"
  selected-sky-dark: "#082f49"
  selected-sky-light: "#e0f2fe"
  approve-emerald: "#059669"
  hover-emerald: "#10b981"
  incomplete-amber: "#f59e0b"
  danger-rose: "#be123c"
  hover-rose: "#e11d48"
  deep-zinc: "#09090b"
  surface-zinc: "#18181b"
  border-zinc: "#27272a"
  control-border-zinc: "#3f3f46"
  muted-zinc: "#71717a"
  secondary-zinc: "#d4d4d8"
  ink-zinc: "#f4f4f5"
  light-canvas: "#f4f4f5"
  light-surface: "#ffffff"
  light-border: "#e4e4e7"
  light-ink: "#18181b"
typography:
  headline:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.015em"
  title:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  body:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  label:
    fontFamily: "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.12em"
  mono:
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.4
    letterSpacing: "normal"
rounded:
  xs: "2px"
  sm: "6px"
  md: "12px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "12px"
  lg: "16px"
  xl: "20px"
components:
  button-primary:
    backgroundColor: "{colors.action-sky}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "6px 12px"
  button-primary-hover:
    backgroundColor: "{colors.hover-sky}"
    textColor: "#ffffff"
  button-approve:
    backgroundColor: "{colors.approve-emerald}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "8px 12px"
  button-approve-hover:
    backgroundColor: "{colors.hover-emerald}"
    textColor: "#ffffff"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.secondary-zinc}"
    rounded: "{rounded.sm}"
    padding: "4px 10px"
  button-danger:
    backgroundColor: "{colors.danger-rose}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "6px 12px"
  button-danger-hover:
    backgroundColor: "{colors.hover-rose}"
    textColor: "#ffffff"
  chip-matched:
    backgroundColor: "#022c22"
    textColor: "#6ee7b7"
    rounded: "{rounded.full}"
    padding: "2px 8px"
  input-field:
    backgroundColor: "{colors.deep-zinc}"
    textColor: "{colors.ink-zinc}"
    rounded: "{rounded.sm}"
    padding: "6px 8px"
  nav-item-active:
    backgroundColor: "{colors.selected-sky-dark}"
    textColor: "#e0f2fe"
    rounded: "{rounded.sm}"
    padding: "6px 10px"
  card-flowchart:
    backgroundColor: "{colors.surface-zinc}"
    textColor: "{colors.ink-zinc}"
    rounded: "{rounded.md}"
    padding: "16px"
---

# Design System: TM-Scan

## Overview

**Creative North Star: "The Control Room Bench"**

TM-Scan is built as a dense, dark-first operational workbench where Triple M staff inspect scanned PDFs, verify extracted fields against anchor highlights, and route documents with confidence. Every surface favors immediate scanability, calm restraint, and high-signal feedback so reviewers spot missing fields, server state, and document status in one glance.

The interface stays utilitarian and direct. It rejects consumer marketing fluff, heavy gradients, decorative drop shadows, and ornamental whitespace in favor of crisp 1px borders, neutral Zinc framing, and deliberate semantic color reserved strictly for active selections, decisive actions, and pipeline states.

**Key Characteristics:**
- Dark-first Zinc workbench paired with a full Light mode toggle persisted per browser.
- High-density ABBYY-style verification workbench: persistent folder rail on the left, resizable top queue table above a two-column bottom verification stage (inline fields + collapsible OCR on the left, auto-focused zoomable PDF preview on the right), while Templates retains its card-grid + flowchart split.
- Monospace tabular alignment for extracted field values, staff and document identifiers, confidence scores, and logs.
- Flat, hairline-layered surfaces where shadows appear only on physical PDF pages, standalone cards, and modal scrims.
- Tactile, firm controls pairing solid high-contrast primary actions with structured bordered inputs and dense table rows.

## Colors

The palette anchors neutral Zinc workspace chrome with Action Sky accents and three semantic status signals so operational state stands out immediately.

### Primary
- **Action Sky** (#0284c7): Primary action fill for sign-in, user saves, and active theme toggle pills, plus the 2px top header accent stripe.
- **Hover Sky** (#0ea5e9): Hover state for primary buttons and active focus borders across text inputs, interactive resize handles, and card selections.
- **Link Sky** (#38bdf8): Dark-mode text accent for brand eyebrow labels, external PDF links, and template flowchart headings.
- **Selected Sky Dark** (#082f49): Tinted selection background for active queue rows and selected template cards in dark mode.
- **Selected Sky Light** (#e0f2fe): Tinted selection background for active queue rows and selected template cards in light mode.

### Secondary
- **Approve Emerald** (#059669): Live running server badge, document approval button fill, and matched-status indicator.
- **Hover Emerald** (#10b981): Hover state for running server indicator and document approval action.
- **Incomplete Amber** (#f59e0b): Warning tint for `matched_incomplete` status badges requiring human field entry.
- **Danger Rose** (#be123c): Stopped server indicator, destructive delete confirmation buttons, and validation or error alerts.
- **Hover Rose** (#e11d48): Hover state for destructive actions and stopped server re-check button.

### Neutral
- **Deep Zinc** (#09090b): Primary dark-mode application canvas, alternating table rows, editable input wells, and OCR or log preformatted surfaces.
- **Surface Zinc** (#18181b): Elevated dark-mode header, folder sidebar, inspector aside, dialogs, and login or template cards.
- **Border Zinc** (#27272a): Dark-mode hairline dividers between panes, table cells, dialog sections, and active sidebar row fill.
- **Control Border Zinc** (#3f3f46): Dark-mode border for interactive buttons, form inputs, and theme toggle frames.
- **Muted Zinc** (#71717a): Secondary metadata, uppercase section labels, folder counts, and placeholder hints.
- **Secondary Zinc** (#d4d4d8): Secondary button labels, inactive dark-mode controls, and readable code or OCR text.
- **Ink Zinc** (#f4f4f5): Primary dark-mode headings, document filenames, and active input text.
- **Light Canvas** (#f4f4f5): Light-mode application background, table header fill, and read-only field well.
- **Light Surface** (#ffffff): Light-mode header, sidebar, inspector panel, dialogs, and editable inputs.
- **Light Border** (#e4e4e7): Light-mode hairline dividers for table rows, panes, and cards.
- **Light Ink** (#18181b): Primary light-mode headings, filenames, and body copy.

### Named Rules
**The Signal-Only Color Rule.** Saturated hues appear only on active selections, live status indicators, and decisive actions; workspace chrome stays neutral Zinc.
**The Dark-Default Rule.** Dark mode is the primary authoring target; every light-mode surface must preserve equal contrast and hairline separation.
**The Tinted-Ink Rule.** On colored surfaces (selected template cards, selected rows, active folder items), tint primary and secondary text from the surface hue rather than neutral gray.

## Typography

**Display Font:** System UI Sans (`ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`)
**Body Font:** System UI Sans (`ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif`)
**Label/Mono Font:** System Monospace (`ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace`)

**Character:** Zero-latency native system sans keeps chrome familiar and scannable on desktop monitors, while system monospace with tabular numerals keeps extracted codes, timestamps, and OCR text vertically aligned.

### Hierarchy
- **Headline** (600 weight, 22px, 1.25 line-height, -0.015em tracking): Page title in the top header bar, login card heading, and Users page heading.
- **Title** (600 weight, 16px, 1.35 line-height, -0.01em tracking; 15px on cards): Folder and section headings, selected document filename, template card titles, and dialog headings.
- **Body** (400 weight, 14px, 1.5 line-height, max 65ch prose measure): Sidebar folder items, queue table filenames, form labels, and alert or helper messages.
- **Label** (600 weight, 11px, 1.3 line-height, 0.12em tracking, uppercase; 0.08em on table headers): Eyebrow brand tag (`TM-SCAN`), sidebar section headers, inspector pane headings (`PREVIEW`, `FIELDS`, `OCR`), table headers, and admin log labels.
- **Mono** (400 weight, 13px, 1.4 line-height, tabular numerals; 12px / 1.6 line-height for OCR and logs): Template IDs, staff and document IDs, `SWPD` codes, confidence scores, timestamps, editable field values, OCR text, and admin command output.

Dark mode applies subtle positive tracking compensation (`0.005em`) on body copy and elevates secondary/metadata text to `#a1a1aa` (`zinc-400`) to preserve contrast on dark Zinc surfaces.

### Named Rules
**The Mono-for-Data Rule.** Extracted fields, IDs, confidence scores, timestamps, OCR text, and logs always render in monospace with tabular numerals so columns align vertically.

## Layout

Desktop viewports at `1024px` (`lg`) and above lock to the full viewport height (`100vh`) with a fixed `224px` folder sidebar on the left and a fluid main workbench. On document folders (`intake`, `review`, `exceptions`, `processed`), when a document is selected, the main workbench splits vertically into a resizable full-bleed top queue table (`max(100%, tableWidth)`, `220px` default height with a compact `36px` utility toolbar and `100`-row pagination) and a bottom verification station separated by an `8px` horizontal hairline splitter. The verification station places a slim header bar (`Prev` / `Next` navigation with queue progress counter, middle-truncated filename, template, status pill, confidence, `?` shortcuts trigger, `Open PDF`) above a two-column split: a resizable left **Fields** column (`380px` default) displaying compact ABBYY-style inline rows (color-linked dot + label / input / confidence) above a pinned tactile `Approve` button (`Ctrl+Enter`) and a collapsed-by-default **OCR / Raw text** drawer, paired beside a full-height zoomable PDF preview on the right. When no document is selected, the queue expands to fill the main pane (displaying a calm `"Review queue clear"` completion state when `review` is empty); on `templates`, the right-hand resizable inspector displays `FlowChart` instead. Below `1024px`, folders collapse into a horizontal scrollable strip and panes stack vertically.

The top header groups pipeline telemetry (share path and tinted server status pill) separately from utility controls (Users link, Admin cog, and recessed theme toggle) using a `16px` hairline divider. All column widths and pane dimensions (`queue`, `fields`, template `panel`) persist in `localStorage` and support keyboard arrow nudging plus double-click reset. Spacing follows a compact `4px` base rhythm (`4px`, `8px`, `12px`, `16px`, `20px`) scaled via `--p-density` (`1` default) in `app.css`.

## Elevation & Depth

TM-Scan uses a flat, border-layered depth model rather than stacked drop shadows. Workspace panes, table cells, and form sections sit on a single visual plane separated by 1px hairline borders and subtle tonal Zinc steps (`#09090b` canvas vs. `#18181b` surface). Shadows are reserved strictly for physical document metaphors, standalone cards, and modal focus.

### Shadow Vocabulary
- **Paper Canvas** (`0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)`): Lifts rendered white PDF pages inside the dark preview well to feel like physical paper on a bench.
- **Card Subtle** (`0 1px 2px 0 rgb(0 0 0 / 0.05)`): Minimal grounding on the centered login form and template flowchart step nodes.
- **Modal Scrim** (`rgb(0 0 0 / 0.5)` with `2px` backdrop blur): Native `<dialog>::backdrop` dimming and subtle blur behind admin password, admin control, and delete confirmation modals.

### Named Rules
**The Hairline-First Rule.** Separate workspace panes, table cells, and controls with 1px borders and tonal Zinc steps; never add drop shadows to toolbar buttons, table rows, or split panels.

## Shapes

The system uses crisp, layered geometry with optical radius stepping. Interactive buttons, inputs, and sidebar navigation rows take a `6px` corner radius (`sm`), status badges and telemetry indicators use pill corners (`full`), and larger containers—including modal dialogs, the login card, template grid cards, user tables/forms, and flowchart nodes—step up to `12px` (`md`). PDF anchor highlight overlays inside the canvas frame use a minimal `2px` radius (`xs`) to sit tightly around extracted text bounds.

Table rows use clean horizontal hairline dividers without vertical cell walls, keeping queue scanning lightweight while reserving full borders for input wells, panel edges, and cards. The top workspace header carries a continuous 2px top accent border in Action Sky (`#0284c7`) as the sole structural signature line.

## Components

Components feel tactile and firm: solid high-contrast primary actions pair with structured 1px-bordered inputs and dense tabular rows that respond immediately on hover and focus.

### Buttons
- **Shape:** Crisp rectangle (`6px` radius) with a tactile `scale(0.97)` press detent (`160ms cubic-bezier(0.23, 1, 0.32, 1)`).
- **Primary:** Solid Action Sky (`#0284c7`) fill with white `500`-weight text (`6px 12px` padding); shifts to Hover Sky (`#0ea5e9`) on hover.
- **Approve:** Full-width Approve Emerald (`#059669`) fill with white `500`-weight text (`8px 12px` padding) for committing verified review documents; shifts to Hover Emerald (`#10b981`) on hover.
- **Secondary / Outline:** Transparent fill with 1px Control Border Zinc (`#3f3f46`) in dark mode or `#d4d4d8` in light mode (`4px 10px` padding); brightens border and text on hover.
- **Destructive:** Solid Danger Rose (`#be123c`) fill with white text (`6px 12px` padding) in delete confirmation dialogs; quiet muted ghost triggers per table row that shift to Rose on hover or focus.

### Chips
- **Style:** Compact `12px` inline pill (`full` radius, `2px 8px` padding) with a 1px inset ring and high-contrast tinted fill.
- **State:** Distinct semantic pairs for `matched` (emerald), `approved` (sky), `matched_incomplete` (amber), `unmatched` / invalid sidecar (rose), and `no sidecar` / `unknown` (neutral zinc).

### Cards / Containers
- **Corner Style:** `12px` radius on standalone cards, template cards, flowchart nodes, and modal dialogs; `8px` radius on nested admin service sections and PDF preview frame.
- **Background:** Surface Zinc (`#18181b`) in dark mode, `#ffffff` in light mode; Selected Sky Dark (`#082f49`) or Light (`#e0f2fe`) on selected template cards.
- **Shadow Strategy:** `card-subtle` shadow on login, template, and flowchart cards; `shadow-lg` on modal dialogs.
- **Border:** 1px Border Zinc (`#27272a`) or Light Border (`#e4e4e7`), shifting to Hover Sky (`#0ea5e9`) on active selection or hover.
- **Internal Padding:** `16px` (`lg`) on template cards, flowchart nodes, and modals; `20px` (`xl`) on the login form.

### Inputs / Fields
- **Style:** 1px bordered well (`6px` radius, `6px 10px` padding) on Deep Zinc (`#09090b`) in dark mode or `#ffffff` in light mode; editable extracted fields use monospace font with `tabular-nums`. High-confidence inputs (`>= 0.8`) tint their border subtle Emerald; low-confidence (`< 0.5`) or missing required review inputs take an Incomplete Amber border (`#f59e0b` / dark `#d97706`) with subtle Amber well tint and Amber-tinted ink.
- **Focus:** Border shifts cleanly to Hover Sky (`#0ea5e9`) with native outline suppressed, while focused or hovered field rows take a soft Action Sky row wash (`1px` inset Sky ring when focused) with Sky-tinted field labels to mirror PDF highlight selection.
- **Read-only / Disabled:** Read-only folder fields render as static Deep Zinc (`#09090b`) or Light Canvas (`#f4f4f5`) bordered wells without focus states; disabled controls drop to 40%–60% opacity.

### Navigation
- **Folder Sidebar:** Vertical list of `6px`-rounded rows (`6px 10px` padding) pairing capitalized folder names on the left with `12px` tabular-numeral counts on the right; active folder fills with tinted Action Sky (`#e0f2fe` light / `#082f49` dark) and a 1px sky inset ring. Non-empty `review` and `exceptions` counts tint Amber and Rose when inactive.
- **Server Indicator:** Tinted header pill (`Server · Live` / `Server · Off`) pairs subtle Approve Emerald or Danger Rose tint (`10%–15%` fill + `25%` ring) with a 6px status dot and explicit state label so status never relies on color alone without competing with primary buttons.
- **Theme Switcher:** Recessed two-option segmented control (`Light` / `Dark`, `4px 10px` padding per segment) where the active choice elevates as a neutral thumb with subtle shadow. Browser surfaces (`::selection`, `caret-color`, `:focus-visible`) inherit the Action Sky accent.

### Signature Components
- **Verification Workbench & Auto-Focused PDF Preview:** Full-bleed queue grid assigns user-resizable fixed widths to every data column including filename (`14px` document icon + middle truncation) while the trailing right-aligned Actions column absorbs extra viewport width, keeping tabular IDs, dates, and a quiet per-row trash icon aligned. Top queue and bottom fields/preview splitters (`8px` horizontal hairline bars and vertical `6px` drag bars) highlight Hover Sky (`#0ea5e9`) on pointer hover or keyboard focus. Inside the preview well, `pdfjs-dist` renders scaled high-DPI white PDF canvases with a bottom-right floating translucent zoom pill (`−`, `%`, `+`, `Fit`, `Focus match`) plus `Ctrl + wheel` zoom. Portrait pages open fitted to the preview width. Landscape pages with matched anchors or OCR boxes still open at `125%` and scroll to the match cluster. Fit, the zoom pill, and `Ctrl + wheel` stay available. Hovering or focusing fields syncs highlights bidirectionally, and clicking any PDF match box jumps straight to its field input. Confirmations appear in a non-shifting bottom-left floating toast, and pressing `?` opens the keyboard shortcuts dialog. Anchor overlays lock in with tight `[0, 25, 45, 60]ms` non-uniform stagger.
- **Template Flowchart Node:** Centered vertical flow of `12px`-rounded neutral elevated cards (`16px` padding) displaying a sky-tinted kind pill (`label` typography), bold title, two-column key/value metadata in monospace, optional CSV mapping table, and 1px vertical connector arrows.

## Do's and Don'ts

### Do:
- **Do** keep extracted fields, document IDs, confidence scores, OCR text, and admin logs in monospace with `tabular-nums` so data aligns across rows.
- **Do** use 1px hairline borders and tonal Zinc steps (`#09090b` and `#18181b`) to separate workbench panes rather than drop shadows.
- **Do** test every new UI surface, status badge, and border in both dark mode (default) and light mode.
- **Do** preserve keyboard accessibility (`tabindex`, arrow key nudging, `focus-visible` Sky highlights) on every resizable splitter and table control.
- **Do** reserve saturated Emerald, Amber, Rose, and Sky fills strictly for status signals, active selections, and primary actions.

### Don't:
- **Don't** add decorative gradients, glassmorphism, or drop shadows to toolbar buttons, table rows, or split panels.
- **Don't** replace structured `6px`/`12px` corners on controls and cards with oversized bubbly containers that reduce data density.
- **Don't** hide the PDF preview, extracted fields, or OCR text behind tabs or extra clicks when reviewing a document.
- **Don't** hard-code or reference port `8080` in client UI, admin descriptions, or script links.
- **Don't** invent placeholder marketing copy, fake metrics, or non-existent template fields in the review interface.
