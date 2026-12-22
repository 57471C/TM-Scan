<script>
  import { enhance } from '$app/forms';
  import { afterNavigate, beforeNavigate, goto, invalidateAll } from '$app/navigation';
  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import { HR_API_FIELDS, INTAKE_MOVE_FOLDERS, SWP_API_FIELDS, fieldLabel, fileholdRetryStatus, nextViewAfterDelete, reviewFormFields, showForceFileHold, templateFlowHref, visibleFolders, workspaceHref } from '$lib/access.js';
  import { applyForceResult, beginForceSend, forceProgressLabel } from '$lib/forceSelection.js';
  import { applyLookupNames, isPartLookupReview, isStaffLookupReview, isSwpReview, lookupPlan, partLookupPlan } from '$lib/swpApi.js';
  import { reviewFileHoldError } from '$lib/filehold.js';
  import { validateReviewFields } from '$lib/validation.js';
  import FlowChart from '$lib/FlowChart.svelte';
  import { clearFlagOverride, setFlagOverride, shownFlag } from '$lib/templateFlags.js';
  import { cleanCapturedText } from '$lib/fieldCapture.js';
  import { fieldStyle } from '$lib/highlight.js';
  import { documentArrow } from '$lib/documentArrow.js';
  import { filterDocuments, queueRowText } from '$lib/queueFilter.js';
  import {
    captureScrollTop,
    filenamesIn,
    queueSelections,
    rememberSelection,
    restoreScrollTop,
    retainFilenames,
    targetRowScrollTop
  } from '$lib/queueSelection.js';
  import { nextSort, readQueueSort, sortDocuments } from '$lib/queueSort.js';
  import { SERVER_STATUS_POLL_MS, WORKSPACE_POLL_MS, workspacePollPaused } from '$lib/workspacePoll.js';
  import LoginForm from '$lib/LoginForm.svelte';
  import PdfPreview from '$lib/PdfPreview.svelte';
  import {
    COLUMNS,
    COLUMN_DEFAULTS,
    COLUMN_MAX,
    COLUMN_MIN,
    FIELDS_DEFAULT,
    FIELDS_MIN,
    PANEL_DEFAULT,
    PANEL_MAX,
    PANEL_MIN,
    QUEUE_DEFAULT,
    QUEUE_MIN,
    QUEUE_ROW_HEIGHT,
    SELECT_COLUMN,
    STORAGE,
    columnWidthsFrom,
    fieldsLimit,
    panelLimit,
    queueLimit,
    readSize,
    resizeColumn,
    resizeFields,
    resizeFromBottom,
    resizePanel,
    snapQueueHeight,
    tableWidth
  } from '$lib/panes.js';

  /** @type {import('./$types').PageData} */
  export let data;
  /** @type {import('./$types').ActionData} */
  export let form = null;

  let workspaceNavigating = false;
  beforeNavigate(() => {
    workspaceNavigating = true;
  });
  afterNavigate(() => {
    workspaceNavigating = false;
  });

  const COLUMN_LABELS = {
    filename: 'Filename',
    template: 'Template',
    status: 'Status',
    staff_id: 'Staff ID',
    doc_id: 'Doc ID',
    swpd: 'File Date',
    processed_at: 'Processed'
  };

  const STATUS_CLASS = {
    matched:
      'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-800',
    approved: 'bg-sky-100 text-sky-800 ring-1 ring-sky-300 dark:bg-sky-950 dark:text-sky-300 dark:ring-sky-800',
    matched_incomplete:
      'bg-amber-100 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800',
    lookup_failed:
      'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    unmatched: 'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    'no sidecar': 'bg-zinc-200 text-zinc-600 ring-1 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-400 dark:ring-zinc-700',
    'invalid sidecar':
      'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    'unreadable sidecar':
      'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    unknown: 'bg-zinc-200 text-zinc-700 ring-1 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700'
  };

  const STATUS_LABELS = {
    matched: 'Matched',
    approved: 'Approved',
    matched_incomplete: 'Needs fields',
    lookup_failed: 'Lookup failed',
    unmatched: 'Unmatched',
    'no sidecar': 'No sidecar',
    'invalid sidecar': 'Invalid sidecar',
    'unreadable sidecar': 'Unreadable'
  };

  const TIME_FORMAT = new Intl.DateTimeFormat('en-AU', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });

  const COUNT_FORMAT = new Intl.NumberFormat('en-AU');
  const COMPACT_COUNT_FORMAT = new Intl.NumberFormat('en-AU', {
    notation: 'compact',
    maximumFractionDigits: 1
  });
  const PAGE_SIZE = 100;
  const QUEUE_SORT_KEY = 'tm-scan-queue-sort';
  const RIGHT_ALIGN_COLUMNS = new Set(['staff_id', 'doc_id', 'swpd', 'processed_at']);

  let submitting = false;
  let assigning = false;
  let selectedAssignTemplate = '';
  let moving = false;
  let retrying = false;
  let detecting = false;
  let redetecting = '';
  let sendingIntake = false;
  let forcingFileHold = false;
  let templateFlagError = '';
  /** @type {Record<string, { enabled?: boolean, enabledFallback?: boolean }>} */
  let templateFlagOverrides = {};
  /** @type {Record<string, Promise<void>>} */
  let templateFlagChain = {};
  /** Filenames whose FileHold send is in flight. The checkbox is already clear. */
  /** @type {string[]} */
  let forceSending = [];
  /** Filename to the error from a force send that did not leave Processed. */
  /** @type {Record<string, string>} */
  let forceIssue = {};
  let moveError = '';
  let theme = 'dark';
  let layoutReady = false;
  let dragging = false;
  let viewportWidth = 1440;
  let columnWidths = { ...COLUMN_DEFAULTS };
  let preferredPanel = PANEL_DEFAULT;
  let preferredQueue = QUEUE_DEFAULT;
  let preferredFields = FIELDS_DEFAULT;
  let panelWidth = PANEL_DEFAULT;
  let queueHeight = QUEUE_DEFAULT;
  /** Preview hidden at the bottom. The queue height from before the hide is kept. */
  let previewCollapsed = false;
  let fieldsWidth = FIELDS_DEFAULT;
  let previewRender = 0;
  let previewWidth = 0;
  let activeField = '';
  let hoveredField = '';
  let lastSelectedDoc = '';
  /** Edited values for the open document. Reset when the selection changes. SWP names stay empty until the id changes. */
  /** @type {Record<string, string>} */
  let fieldDraft = {};
  /** Value in the input when it received focus, so an unchanged blur does not call the API. */
  /** @type {Record<string, string>} */
  let focusSnapshot = {};
  /** @type {Record<string, string>} */
  let lookupError = {};
  /** Quiet note for a Production job-number lookup. It does not block approve. */
  let partLookupNote = '';
  /** @type {Record<string, boolean>} */
  let lookupBusy = {};
  /** @type {Record<string, number>} */
  let lookupSeq = {};
  let selectionEpoch = 0;
  /** Epoch captured when a field is focused, so a blur caused by opening another document does not look up. */
  let focusEpoch = 0;
  let pageIndex = 0;
  let sortColumn = '';
  let sortDirection = '';
  let queueFilter = '';
  let appliedFilter = '';
  let captureField = '';
  let captureError = '';
  let captureBusy = false;
  let captureSeq = 0;
  let lastListKey = '';
  let visibleNotice = '';
  let lastNoticeValue = '';
  /** @type {ReturnType<typeof setTimeout> | null} */
  let noticeTimer = null;
  let serverRunning = data.serverState?.running === true;
  let serverDetail = data.serverState?.detail || 'Rust server status unknown';
  /** @type {HTMLElement | null} */
  let workspaceEl = null;
  /** @type {HTMLElement | null} */
  let queueHeaderEl = null;
  /** @type {HTMLElement | null} */
  let queueScrollEl = null;
  /** @type {HTMLElement | null} */
  let queueTheadEl = null;
  let queueTheadHeight = 32;
  /** @type {HTMLElement | null} */
  let fieldsPanelEl = null;
  /** @type {HTMLFormElement | null} */
  let approveFormEl = null;
  /** @type {HTMLDialogElement | null} */
  let shortcutsDialog = null;
  /** @type {null | { kind: 'column' | 'panel' | 'queue' | 'fields', column?: string, origin: number, start: number }} */
  let drag = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let redrawTimer = null;

  function statusClass(status) {
    return STATUS_CLASS[status] || STATUS_CLASS.unknown;
  }

  function statusLabel(status) {
    return STATUS_LABELS[status] || status || 'Unknown';
  }

  function rowStatus(doc) {
    if (doc?.lookup_failed && doc?.status === 'matched') return 'lookup_failed';
    return doc?.status;
  }

  function formatTimestamp(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value;
    return TIME_FORMAT.format(date);
  }

  function blank(value) {
    return value ? value : '—';
  }

  function formatCount(value) {
    const n = Number(value);
    return Number.isFinite(n) ? COUNT_FORMAT.format(n) : '—';
  }

  function formatBadgeCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n >= 10000 ? COMPACT_COUNT_FORMAT.format(n) : COUNT_FORMAT.format(n);
  }

  /** @param {string | null | undefined} text @param {number} [max] */
  function truncateMiddle(text, max = 38) {
    if (!text) return '';
    if (text.length <= max) return text;
    const head = Math.ceil(max * 0.55);
    const tail = Math.floor(max * 0.4);
    return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
  }

  function confidence(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return '—';
    return value.toFixed(2);
  }

  function confidenceClass(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return 'text-zinc-600 dark:text-zinc-400';
    if (value < 0.5) return 'text-amber-700 dark:text-amber-400';
    if (value >= 0.8) return 'text-emerald-700 dark:text-emerald-400';
    return 'text-zinc-700 dark:text-zinc-300';
  }

  function fieldInputClass(field, currentValue, flag) {
    if (flag?.kind === 'lookup') {
      return 'border-rose-400 bg-rose-50/60 text-rose-950 dark:border-rose-600 dark:bg-rose-950/30 dark:text-rose-100';
    }
    const emptyRequired = field?.required && !String(currentValue ?? '').trim();
    const score = field?.confidence;
    if (emptyRequired || (typeof score === 'number' && !Number.isNaN(score) && score < 0.5)) {
      return 'border-amber-400 bg-amber-50/60 text-amber-950 dark:border-amber-600 dark:bg-amber-950/30 dark:text-amber-100';
    }
    if (typeof score === 'number' && !Number.isNaN(score) && score >= 0.8) {
      return 'border-emerald-400/70 bg-white text-zinc-900 dark:border-emerald-700 dark:bg-zinc-950 dark:text-zinc-100';
    }
    return 'border-zinc-300 bg-white text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100';
  }

  function folderCountClass(folder, active) {
    if (active) return 'text-sky-700 dark:text-sky-300';
    if (!folder.missing && folder.count > 0) {
      if (folder.id === 'exceptions') return 'text-rose-700 dark:text-rose-400';
      if (folder.id === 'review') return 'text-amber-700 dark:text-amber-400';
    }
    return 'text-zinc-600 dark:text-zinc-400';
  }

  function fieldValue(field) {
    if (Object.hasOwn(fieldDraft, field.name)) return fieldDraft[field.name];
    if (
      form?.action === 'approve' &&
      form.filename === data.selected?.filename &&
      form.values &&
      Object.hasOwn(form.values, field.name)
    ) {
      return form.values[field.name];
    }
    return field.value ?? '';
  }

  /** @param {string} name */
  function apiReadOnly(name) {
    const templateId = data.selected?.template_id;
    if (isSwpReview(data.folder, templateId)) return SWP_API_FIELDS.includes(name);
    if (isPartLookupReview(data.folder, templateId)) return name === 'part_description';
    if (isStaffLookupReview(data.folder, templateId)) return HR_API_FIELDS.includes(name);
    return false;
  }

  /**
   * Draft, failed-approve form value, then the sidecar.
   * @param {string} name
   * @param {Record<string, string>} [draft]
   * @param {{ filename?: string, fields?: { name?: string, value?: unknown }[] } | null | undefined} [selected]
   * @param {{ action?: string, filename?: string, values?: Record<string, unknown> } | null | undefined} [actionForm]
   */
  function liveField(name, draft = fieldDraft, selected = data.selected, actionForm = form) {
    if (draft && Object.hasOwn(draft, name)) return draft[name];
    if (
      actionForm?.action === 'approve' &&
      actionForm.filename === selected?.filename &&
      actionForm.values &&
      Object.hasOwn(actionForm.values, name)
    ) {
      return actionForm.values[name];
    }
    return (selected?.fields || []).find((field) => field?.name === name)?.value;
  }

  /** @param {string} name @param {string} value */
  function rememberDraft(name, value) {
    fieldDraft = { ...fieldDraft, [name]: value };
    if (!lookupError[name]) return;
    const next = { ...lookupError };
    delete next[name];
    lookupError = next;
  }

  function cancelCapture() {
    captureField = '';
    captureError = '';
    captureSeq += 1;
    captureBusy = false;
  }

  /** @param {string} name */
  function toggleCapture(name) {
    captureError = '';
    if (captureField === name) {
      cancelCapture();
      return;
    }
    captureSeq += 1;
    captureBusy = false;
    captureField = name;
    activeField = name;
  }

  /**
   * Keep a captured value in the draft and leave capture mode.
   * An empty read stays in capture mode so the user can drag again.
   * @param {string} name
   * @param {unknown} text
   */
  function acceptCapture(name, text) {
    const value = cleanCapturedText(text);
    if (!value) {
      captureError = 'No text in that area';
      return;
    }
    const field = reviewFields.find((item) => item.name === name);
    const previous = Object.hasOwn(focusSnapshot, name)
      ? focusSnapshot[name]
      : field
        ? String(fieldValue(field) ?? '')
        : '';
    if (!Object.hasOwn(focusSnapshot, name)) focusSnapshot[name] = previous;
    rememberDraft(name, value);
    captureField = '';
    captureError = '';
    activeField = name;
    tick().then(() => {
      focusFieldInput(name);
      // Focusing snapshots the captured value. Keep the previous one so leaving job_number still requests.
      if (name === 'job_number') focusSnapshot.job_number = previous;
    });
    if (name === 'doc_id' || name === 'staff_id') void lookupEditedField(name, value);
  }

  /** @param {CustomEvent<{ text?: string }>} event */
  function onCapture(event) {
    const name = captureField;
    if (!name) return;
    acceptCapture(name, event.detail?.text);
  }

  /** @param {CustomEvent<{ page?: number, x?: number, y?: number, w?: number, h?: number }>} event */
  async function onRegion(event) {
    const name = captureField;
    if (!name || !data.selected) return;
    const seq = captureSeq;
    captureBusy = true;
    captureError = '';
    try {
      const response = await fetch('/api/capture-region', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          folder: data.folder,
          filename: data.selected.filename,
          page: event.detail?.page,
          x: event.detail?.x,
          y: event.detail?.y,
          w: event.detail?.w,
          h: event.detail?.h
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (seq !== captureSeq || captureField !== name) return;
      if (!response.ok) {
        captureError = typeof payload?.message === 'string' ? payload.message : 'Could not read that area';
        return;
      }
      acceptCapture(name, payload.text);
    } catch {
      if (seq === captureSeq && captureField === name) captureError = 'Could not read that area';
    } finally {
      if (seq === captureSeq) captureBusy = false;
    }
  }

  /**
   * Look up a changed doc id or staff id. The page does not call this on load.
   * @param {string} name
   * @param {string} value
   */
  async function lookupEditedField(name, value) {
    const templateId = data.selected?.template_id;
    if (name === 'doc_id' && !isSwpReview(data.folder, templateId)) return;
    if (name === 'staff_id' && !isStaffLookupReview(data.folder, templateId)) return;
    if (name !== 'doc_id' && name !== 'staff_id') return;
    const before = Object.hasOwn(focusSnapshot, name) ? focusSnapshot[name] : '';
    const plan = lookupPlan(name, before, value);
    const changed = String(before).trim() !== String(value ?? '').trim();
    if (!plan.call) {
      if (plan.invalid) lookupError = { ...lookupError, [name]: 'Lookup failed' };
      else if (changed && lookupError[name]) {
        const next = { ...lookupError };
        delete next[name];
        lookupError = next;
      }
      return;
    }
    const epoch = selectionEpoch;
    const seq = (lookupSeq[name] || 0) + 1;
    lookupSeq = { ...lookupSeq, [name]: seq };
    const pendingError = { ...lookupError };
    delete pendingError[name];
    lookupError = pendingError;
    lookupBusy = { ...lookupBusy, [name]: true };
    const stillCurrent = () => epoch === selectionEpoch && lookupSeq[name] === seq;
    try {
      const response = await fetch('/api/swp-lookup', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ field: name, value: plan.value })
      });
      if (!stillCurrent()) return;
      /** @type {unknown} */
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!stillCurrent()) return;
      if (!response.ok || !payload || typeof payload !== 'object' || payload.ok !== true) {
        lookupError = { ...lookupError, [name]: 'Lookup failed' };
        return;
      }
      fieldDraft = applyLookupNames(fieldDraft, name, payload);
    } catch {
      if (stillCurrent()) lookupError = { ...lookupError, [name]: 'Lookup failed' };
    } finally {
      if (stillCurrent()) {
        const busy = { ...lookupBusy };
        delete busy[name];
        lookupBusy = busy;
      }
    }
  }

  /**
   * Fill the part code and the display description from the job number.
   * An empty job number clears the description and leaves a typed part code.
   * A failed lookup leaves both fields as they are.
   * @param {unknown} jobNumber
   */
  async function lookupJobNumber(jobNumber) {
    const templateId = data.selected?.template_id;
    if (!isPartLookupReview(data.folder, templateId)) return;
    const epoch = selectionEpoch;
    const plan = partLookupPlan(jobNumber);
    if (!plan.call) {
      if (!String(jobNumber ?? '').trim()) {
        partLookupNote = '';
        fieldDraft = { ...fieldDraft, part_description: '' };
        return;
      }
      if (plan.invalid) partLookupNote = 'Lookup failed';
      return;
    }
    const seq = (lookupSeq.job_number || 0) + 1;
    lookupSeq = { ...lookupSeq, job_number: seq };
    partLookupNote = '';
    lookupBusy = { ...lookupBusy, job_number: true };
    const stillCurrent = () => epoch === selectionEpoch && lookupSeq.job_number === seq;
    try {
      const response = await fetch('/api/part-lookup', {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ job_number: plan.jobNumber })
      });
      if (!stillCurrent()) return;
      /** @type {unknown} */
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!stillCurrent()) return;
      const record =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? /** @type {Record<string, unknown>} */ (payload)
          : null;
      const partCode = typeof record?.part_code === 'string' ? record.part_code.trim() : '';
      const description = typeof record?.part_description === 'string' ? record.part_description.trim() : '';
      if (!response.ok || !record || record.ok !== true || !partCode) {
        partLookupNote = 'Lookup failed';
        return;
      }
      fieldDraft = { ...fieldDraft, part_code: partCode, part_description: description };
      partLookupNote = '';
    } catch {
      if (stillCurrent()) partLookupNote = 'Lookup failed';
    } finally {
      if (stillCurrent()) {
        const busy = { ...lookupBusy };
        delete busy.job_number;
        lookupBusy = busy;
      }
    }
  }

  function openRow(href, event) {
    const target = event.target;
    if (target instanceof Element && target.closest('a, button, input, select, textarea')) return;
    goto(href, { noScroll: true });
  }

  /** Checked filenames for this folder. The store survives a document-list reload. */
  $: checked = filenamesIn($queueSelections, data.folder);

  /** @param {string[]} names */
  function setChecked(names) {
    const folder = data.folder;
    queueSelections.update((current) => rememberSelection(current, folder, names));
  }

  function liveChecked() {
    return filenamesIn(get(queueSelections), data.folder);
  }

  /** @param {string} filename @param {boolean} on */
  function toggleFilename(filename, on) {
    if (!filename) return;
    if (on) {
      if (!checked.includes(filename)) setChecked([...checked, filename]);
      return;
    }
    if (checked.includes(filename)) setChecked(checked.filter((name) => name !== filename));
  }
  /** @type {string[]} */
  let pendingNames = [];
  /** @type {HTMLDialogElement | null} */
  let deleteDialog = null;
  /** @type {HTMLInputElement | null} */
  let selectAllEl = null;

  $: visibleNames = pagedDocuments.map((doc) => doc.filename);
  $: selectedCount = visibleNames.filter((name) => checked.includes(name)).length;
  $: retryableNames = (data.documents || []).filter((doc) => fileholdRetryStatus(doc).state).map((doc) => doc.filename);
  $: selectedRetryNames = visibleNames.filter((name) => checked.includes(name) && retryableNames.includes(name));
  $: allChecked = visibleNames.length > 0 && selectedCount === visibleNames.length;
  $: someChecked = selectedCount > 0 && !allChecked;
  $: if (selectAllEl) selectAllEl.indeterminate = someChecked;
  $: {
    const present = (data.documents || []).map((doc) => doc.filename);
    const kept = retainFilenames(checked, present);
    if (kept.length !== checked.length) setChecked(kept);
  }

  function syncSelectAll() {
    if (!selectAllEl) return;
    selectAllEl.checked = allChecked;
    selectAllEl.indeterminate = someChecked;
  }

  function toggleVisible() {
    if (allChecked) {
      const visible = new Set(visibleNames);
      setChecked(checked.filter((name) => !visible.has(name)));
    } else {
      const next = checked.slice();
      for (const name of visibleNames) {
        if (!next.includes(name)) next.push(name);
      }
      setChecked(next);
    }
    // Chromium restores the clicked checkbox after click listeners run.
    // The row boxes update from state; the header box has to be set again after that.
    requestAnimationFrame(syncSelectAll);
  }

  /** @param {string} filename */
  function askDelete(filename) {
    pendingNames = [filename];
    deleteDialog?.showModal();
  }

  function askDeleteSelected() {
    pendingNames = visibleNames.filter((name) => checked.includes(name));
    if (pendingNames.length > 0) deleteDialog?.showModal();
  }

  async function logout() {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/';
  }

  async function moveSelected() {
    const files = visibleNames.filter((name) => checked.includes(name));
    if (files.length === 0 || data.folder !== 'review' || moving) return;
    moving = true;
    moveError = '';
    try {
      const response = await fetch('/api/move', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ files, from: 'review', to: 'processed' })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        moveError = typeof body?.message === 'string' && body.message ? body.message : 'Could not move these documents';
        return;
      }
      const moved = Array.isArray(body.moved) ? body.moved.filter((name) => typeof name === 'string') : [];
      const failed = Array.isArray(body.failed) ? body.failed : [];
      if (moved.length === 0) {
        moveError = 'Could not move these documents';
        return;
      }
      const params = new URLSearchParams({ folder: 'review' });
      if (moved.length === 1) params.set('relocated', moved[0]);
      else if (moved.length > 1) params.set('relocatedCount', String(moved.length));
      if (failed.length > 0) params.set('moveFailed', String(failed.length));
      const open = data.selected?.filename || '';
      if (open && !moved.includes(open)) params.set('doc', open);
      setChecked(checked.filter((name) => !moved.includes(name)));
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
    } catch {
      moveError = 'Could not move these documents';
    } finally {
      moving = false;
    }
  }

  /** @param {string[]} files */
  async function retryFiles(files) {
    const names = (files || []).filter((name) => typeof name === 'string' && name);
    if (names.length === 0 || data.folder !== 'processed' || retrying) return;
    retrying = true;
    moveError = '';
    try {
      const response = await fetch('/api/retry', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ files: names })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        moveError = typeof body?.message === 'string' && body.message ? body.message : 'Could not queue these documents';
        return;
      }
      const retried = Array.isArray(body.retried) ? body.retried.filter((name) => typeof name === 'string') : [];
      const failed = Array.isArray(body.failed) ? body.failed : [];
      if (retried.length === 0) {
        moveError = 'Could not queue these documents';
        return;
      }
      const params = new URLSearchParams({ folder: 'processed' });
      if (retried.length === 1) params.set('retried', retried[0]);
      else params.set('retriedCount', String(retried.length));
      if (failed.length > 0) params.set('retryFailed', String(failed.length));
      const open = data.selected?.filename || '';
      if (open) params.set('doc', open);
      setChecked(checked.filter((name) => !retried.includes(name)));
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
    } catch {
      moveError = 'Could not queue these documents';
    } finally {
      retrying = false;
    }
  }

  async function retryDetectSelected() {
    const files = visibleNames.filter((name) => checked.includes(name));
    if (files.length === 0 || data.folder !== 'exceptions' || detecting) return;
    detecting = true;
    moveError = '';
    try {
      const response = await fetch('/api/retry-detect', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ files })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        moveError = typeof body?.message === 'string' && body.message ? body.message : 'Could not return these documents to intake';
        return;
      }
      const returned = Array.isArray(body.retried) ? body.retried.filter((name) => typeof name === 'string') : [];
      const failed = Array.isArray(body.failed) ? body.failed : [];
      if (returned.length === 0) {
        moveError = 'Could not return these documents to intake';
        return;
      }
      const params = new URLSearchParams({ folder: 'exceptions' });
      if (returned.length === 1) params.set('detected', returned[0]);
      else params.set('detectedCount', String(returned.length));
      if (failed.length > 0) params.set('detectFailed', String(failed.length));
      const open = data.selected?.filename || '';
      if (open && !returned.includes(open)) params.set('doc', open);
      setChecked(checked.filter((name) => !returned.includes(name)));
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
    } catch {
      moveError = 'Could not return these documents to intake';
    } finally {
      detecting = false;
    }
  }

  /**
   * @param {{ filename: string, template_id?: string }} doc
   * @param {HTMLSelectElement} select
   */
  async function redetectRow(doc, select) {
    const templateId = select.value;
    const previous = doc.template_id || '';
    if (!data.user?.admin || !templateId || templateId === previous || redetecting) {
      select.value = previous;
      return;
    }
    if (data.folder !== 'review' && data.folder !== 'exceptions') {
      select.value = previous;
      return;
    }
    const template = assignableTemplates.find((item) => item.id === templateId);
    redetecting = doc.filename;
    moveError = '';
    try {
      const response = await fetch('/api/redetect', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ folder: data.folder, file: doc.filename, templateId })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        select.value = previous;
        moveError = typeof body?.message === 'string' && body.message ? body.message : 'Could not redetect this document';
        return;
      }
      const params = new URLSearchParams({ folder: data.folder, redetect: doc.filename });
      const label = typeof body?.templateName === 'string' && body.templateName ? body.templateName : template?.name || '';
      if (label) params.set('redetectTemplate', label);
      const open = data.selected?.filename || '';
      if (open && open !== doc.filename) params.set('doc', open);
      setChecked(checked.filter((name) => name !== doc.filename));
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true, noScroll: true });
    } catch {
      select.value = previous;
      moveError = 'Could not redetect this document';
    } finally {
      redetecting = '';
    }
  }

  async function sendSelectedToIntake() {
    const files = visibleNames.filter((name) => checked.includes(name));
    if (!data.user?.admin || sendingIntake) return;
    if (!INTAKE_MOVE_FOLDERS.includes(data.folder) || files.length === 0) return;
    sendingIntake = true;
    moveError = '';
    try {
      const response = await fetch('/api/send-to-intake', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ folder: data.folder, files })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        moveError = typeof body?.message === 'string' && body.message ? body.message : 'Could not send these documents to intake';
        return;
      }
      const sent = Array.isArray(body.sent) ? body.sent.filter((name) => typeof name === 'string') : [];
      const stayed = Array.isArray(body.stayed) ? body.stayed.filter((name) => typeof name === 'string') : [];
      const failed = Array.isArray(body.failed) ? body.failed : [];
      if (sent.length === 0 && stayed.length === 0) {
        moveError = 'Could not send these documents to intake';
        return;
      }
      const params = new URLSearchParams({ folder: data.folder });
      if (sent.length === 1) params.set('sentIntake', sent[0]);
      else if (sent.length > 1) params.set('sentIntakeCount', String(sent.length));
      if (stayed.length === 1 && sent.length === 0) params.set('sentIntakeKeptName', stayed[0]);
      else if (stayed.length > 0) params.set('sentIntakeKept', String(stayed.length));
      if (failed.length > 0) params.set('sentIntakeFailed', String(failed.length));
      const open = data.selected?.filename || '';
      if (open && !sent.includes(open)) params.set('doc', open);
      setChecked([]);
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
    } catch {
      moveError = 'Could not send these documents to intake';
    } finally {
      sendingIntake = false;
    }
  }

  /**
   * @param {unknown} failed
   * @returns {{ file: string, error: string }[]}
   */
  function forceFailures(failed) {
    if (!Array.isArray(failed)) return [];
    return failed
      .map((item) => {
        if (!item || typeof item !== 'object') return null;
        const file = typeof item.file === 'string' ? item.file : '';
        if (!file) return null;
        const error = typeof item.error === 'string' && item.error ? item.error : 'Could not send this document to FileHold';
        return { file, error };
      })
      .filter((item) => item !== null);
  }

  /** @param {{ file: string, error: string }[]} failed */
  function rememberForceIssues(failed) {
    const next = { ...forceIssue };
    for (const item of failed) next[item.file] = item.error;
    forceIssue = next;
  }

  /** @param {string[]} names */
  function forgetForceIssues(names) {
    if (names.length === 0) return;
    const drop = new Set(names);
    const next = {};
    for (const [name, error] of Object.entries(forceIssue)) {
      if (!drop.has(name)) next[name] = error;
    }
    forceIssue = next;
  }

  /** @param {{ file: string, error: string }[]} failed */
  function forceIssueText(failed) {
    if (failed.length === 0) return 'Could not send these documents to FileHold';
    if (failed.length === 1) return `${failed[0].file}: ${failed[0].error}`;
    return `${failed.length} documents could not be sent. ${failed[0].error}`;
  }

  /** Latest paint for one checkbox. An older frame must not overwrite a newer click. */
  const templateFlagPaint = {};

  /**
   * @param {string} id
   * @param {'enabled' | 'enabledFallback'} key
   * @param {boolean} value
   * @param {HTMLInputElement | null} input
   */
  function holdTemplateFlag(id, key, value, input) {
    const slot = `${id}\0${key}`;
    const token = {};
    templateFlagPaint[slot] = token;
    const paint = () => {
      if (templateFlagPaint[slot] !== token) return;
      const box =
        input && input.isConnected
          ? input
          : typeof document === 'undefined'
            ? null
            : document.querySelector(
                `input[${key === 'enabled' ? 'data-enabled-intake' : 'data-enabled-fallback'}="${CSS.escape(id)}"]`
              );
      if (box instanceof HTMLInputElement && box.isConnected) box.checked = value;
    };
    paint();
    queueMicrotask(paint);
    requestAnimationFrame(() => {
      paint();
      requestAnimationFrame(paint);
    });
  }

  /**
   * The click is cancelled, so the box does not toggle on its own.
   * `checked` has to mention `templateFlagOverrides` or Svelte leaves the old tick in place.
   * Chromium then restores the pre-click value, so the tick is written again on the next frame.
   * @param {{ id: string }} flow
   * @param {'enabled' | 'enabledFallback'} key
   * @param {boolean} value
   * @param {HTMLInputElement} input
   */
  function commitTemplateFlag(flow, key, value, input) {
    const id = flow.id;
    templateFlagOverrides = setFlagOverride(templateFlagOverrides, id, key, value);
    templateFlagError = '';
    holdTemplateFlag(id, key, value, input);
    const previous = templateFlagChain[id] || Promise.resolve();
    const run = previous.then(
      () => persistTemplateFlag(id, key, value),
      () => persistTemplateFlag(id, key, value)
    );
    templateFlagChain[id] = run;
  }

  /** @param {string} id @param {'enabled' | 'enabledFallback'} key */
  function flagNow(id, key) {
    const flow = (data.flows || []).find((item) => item.id === id);
    return shownFlag(flow, templateFlagOverrides, key);
  }

  /** @param {string} id @param {'enabled' | 'enabledFallback'} key @param {boolean} value */
  async function persistTemplateFlag(id, key, value) {
    if (templateFlagOverrides[id]?.[key] !== value) return;
    try {
      const response = await fetch('/api/template-flags', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, [key]: value })
      });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        templateFlagError = body.message || 'Could not update the template';
        templateFlagOverrides = clearFlagOverride(templateFlagOverrides, id, key, value);
        holdTemplateFlag(id, key, flagNow(id, key), null);
        return;
      }
      await invalidateAll();
      if (templateFlagOverrides[id]?.[key] !== value) return;
      templateFlagOverrides = clearFlagOverride(templateFlagOverrides, id, key, value);
      holdTemplateFlag(id, key, flagNow(id, key), null);
    } catch {
      templateFlagError = 'Could not update the template';
      templateFlagOverrides = clearFlagOverride(templateFlagOverrides, id, key, value);
      holdTemplateFlag(id, key, flagNow(id, key), null);
    }
  }

  async function forceSelectedToFileHold() {
    const files = visibleNames.filter((name) => checked.includes(name));
    if (!showForceFileHold(data.user, data.folder, data.fileholdApiOff) || forcingFileHold) return;
    const started = beginForceSend(checked, files);
    if (started.sending.length === 0) return;
    forcingFileHold = true;
    moveError = '';
    setChecked(started.checked);
    forgetForceIssues(started.sending);
    forceSending = [...new Set([...forceSending, ...started.sending])];
    await tick();
    let finished = false;
    try {
      const response = await fetch('/api/force-filehold', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ folder: 'processed', files: started.sending })
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) {
        const undone = applyForceResult(liveChecked(), forceSending, [], started.sending);
        setChecked(undone.checked);
        forceSending = undone.sending;
        moveError =
          typeof body?.message === 'string' && body.message
            ? body.message
            : 'Could not send these documents to FileHold';
        return;
      }
      const sent = Array.isArray(body.sent) ? body.sent.filter((name) => typeof name === 'string') : [];
      const failed = forceFailures(body.failed);
      if (sent.length === 0) {
        const undone = applyForceResult(liveChecked(), forceSending, [], started.sending);
        setChecked(undone.checked);
        forceSending = undone.sending;
        rememberForceIssues(failed);
        moveError = forceIssueText(failed);
        await invalidateAll();
        forgetForceIssues(started.sending);
        return;
      }
      const failedNames = failed.map((item) => item.file);
      const settled = applyForceResult(liveChecked(), forceSending, [], failedNames);
      setChecked(settled.checked);
      forceSending = forceSending.filter((name) => !failedNames.includes(name));
      rememberForceIssues(failed);
      if (failed.length > 0) moveError = forceIssueText(failed);
      const params = new URLSearchParams({ folder: 'processed' });
      if (sent.length === 1) params.set('forcedFileHold', sent[0]);
      else params.set('forcedFileHoldCount', String(sent.length));
      if (failed.length > 0) params.set('forcedFileHoldFailed', String(failed.length));
      const open = data.selected?.filename || '';
      if (open && !sent.includes(open)) params.set('doc', open);
      finished = true;
      try {
        await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
      } finally {
        forceSending = forceSending.filter((name) => !sent.includes(name));
        forgetForceIssues([...sent, ...failedNames]);
      }
    } catch {
      if (!finished) {
        const undone = applyForceResult(liveChecked(), forceSending, [], started.sending);
        setChecked(undone.checked);
        forceSending = undone.sending;
        moveError = 'Could not send these documents to FileHold';
      }
    } finally {
      forcingFileHold = false;
    }
  }

  function closeDelete() {
    pendingNames = [];
    if (deleteDialog?.open) deleteDialog.close();
  }

  function startNoticeTimer() {
    if (noticeTimer) clearTimeout(noticeTimer);
    if (!visibleNotice) return;
    noticeTimer = setTimeout(() => {
      visibleNotice = '';
      noticeTimer = null;
    }, 4500);
  }

  function pauseNoticeTimer() {
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
  }

  function dismissNotice() {
    pauseNoticeTimer();
    visibleNotice = '';
  }

  /** @param {string} fieldName */
  function focusFieldInput(fieldName) {
    const scope = fieldsPanelEl || approveFormEl;
    if (!scope || !fieldName) return;
    const safe = typeof CSS !== 'undefined' ? CSS.escape(fieldName) : fieldName;
    const input = scope.querySelector(`[name="field__${safe}"]`);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
      return;
    }
    const btn = scope.querySelector(`[data-readonly-field="${safe}"]`);
    if (btn instanceof HTMLElement) btn.focus();
  }

  /** @param {string} filename */
  function fileStem(filename) {
    return filename.replace(/\.pdf$/i, '');
  }

  function cycleSort(column) {
    const next = nextSort({ column: sortColumn, direction: sortDirection }, column);
    sortColumn = next.column;
    sortDirection = next.direction;
    writeSession(QUEUE_SORT_KEY, sortColumn ? { column: sortColumn, direction: sortDirection } : null);
    pageIndex = 0;
  }

  function sortTitle(column) {
    const label = COLUMN_LABELS[column] || column;
    if (sortColumn !== column) return `Sort by ${label}`;
    return sortDirection === 'asc' ? `${label}, sorted ascending` : `${label}, sorted descending`;
  }

  function readSession(key) {
    try {
      return JSON.parse(sessionStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  }

  function writeSession(key, value) {
    try {
      if (!value) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* Storage can be blocked. The sort still applies for this visit. */
    }
  }

  function readStored(key) {
    try {
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  }

  function writeStored(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      /* Storage can be blocked in private mode. The layout still works for this visit. */
    }
  }

  function queueMetrics() {
    const header = queueHeaderEl?.offsetHeight || 37;
    const thead = queueTheadEl?.offsetHeight || 32;
    const hScroll = queueScrollEl ? Math.max(0, queueScrollEl.offsetHeight - queueScrollEl.clientHeight) : 0;
    const firstRow = queueScrollEl?.querySelector('tbody tr[data-doc]');
    const row = firstRow ? Math.round(firstRow.getBoundingClientRect().height) : QUEUE_ROW_HEIGHT;
    if (thead !== queueTheadHeight) queueTheadHeight = thead;
    return {
      chrome: header + thead + hScroll,
      row: row > 0 ? row : QUEUE_ROW_HEIGHT
    };
  }

  function fitQueueHeight(target) {
    const { chrome, row } = queueMetrics();
    return snapQueueHeight(target, QUEUE_MIN, queueLimit(workspaceEl?.clientHeight || 0), chrome, row);
  }

  function applyFit() {
    const nextPanel = readSize(preferredPanel, PANEL_DEFAULT, PANEL_MIN, panelLimit(viewportWidth));
    const wsHeight = workspaceEl?.clientHeight || 0;
    const wsWidth = workspaceEl?.clientWidth || viewportWidth;
    const nextQueue = fitQueueHeight(readSize(preferredQueue, QUEUE_DEFAULT, QUEUE_MIN, queueLimit(wsHeight)));
    const nextFields = readSize(preferredFields, FIELDS_DEFAULT, FIELDS_MIN, fieldsLimit(wsWidth));
    if (nextPanel !== panelWidth) panelWidth = nextPanel;
    if (nextQueue !== queueHeight) queueHeight = nextQueue;
    if (nextFields !== fieldsWidth) fieldsWidth = nextFields;
  }

  function previewPaneWidth() {
    return document.querySelector('[data-preview-pane]')?.clientWidth || 0;
  }

  function redrawPreview() {
    previewRender += 1;
    tick().then(() => {
      const next = previewPaneWidth();
      if (next) previewWidth = next;
    });
  }

  function schedulePreviewRedraw() {
    if (redrawTimer) clearTimeout(redrawTimer);
    redrawTimer = setTimeout(() => {
      const next = previewPaneWidth();
      if (!next || next === previewWidth) return;
      previewWidth = next;
      redrawPreview();
    }, 180);
  }

  async function refreshServer() {
    if (!data.user?.admin) return;
    try {
      const response = await fetch('/server-status', { headers: { accept: 'application/json' } });
      if (!response.ok) throw new Error('status failed');
      const body = await response.json();
      serverRunning = body?.running === true;
      serverDetail = typeof body?.detail === 'string' && body.detail ? body.detail : 'Rust server status unknown';
    } catch {
      serverRunning = false;
      serverDetail = 'Rust server status unknown';
    }
  }

  function setTheme(next) {
    theme = next === 'light' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', theme === 'dark');
    try {
      localStorage.setItem(STORAGE.theme, theme);
    } catch {
      /* The class on the page still switches for this visit. */
    }
  }

  /**
   * @param {PointerEvent} event
   * @param {{ kind: 'column' | 'panel' | 'queue' | 'fields', column?: string, origin: number, start: number }} next
   */
  function armDrag(event, next) {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    if (handle instanceof HTMLElement) {
      handle.focus({ preventScroll: true });
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        /* Pointer capture is optional. Window listeners still follow the drag. */
      }
    }
    drag = next;
    dragging = true;
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
  }

  function onPointerMove(event) {
    if (!drag) return;
    const delta =
      (drag.kind === 'column' || drag.kind === 'panel' || drag.kind === 'fields' ? event.clientX : event.clientY) -
      drag.origin;
    if (drag.kind === 'column' && drag.column) {
      columnWidths = { ...columnWidths, [drag.column]: resizeColumn(drag.start, delta) };
    } else if (drag.kind === 'panel') {
      panelWidth = resizePanel(drag.start, delta, viewportWidth);
      preferredPanel = panelWidth;
    } else if (drag.kind === 'queue') {
      queueHeight = fitQueueHeight(resizeFromBottom(drag.start, delta, QUEUE_MIN, queueLimit(workspaceEl?.clientHeight || 0)));
      preferredQueue = queueHeight;
    } else if (drag.kind === 'fields') {
      fieldsWidth = resizeFields(drag.start, delta, workspaceEl?.clientWidth || viewportWidth);
      preferredFields = fieldsWidth;
    }
  }

  function finishDrag() {
    if (!drag) return;
    const kind = drag.kind;
    drag = null;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', finishDrag);
    window.removeEventListener('pointercancel', finishDrag);
    if (kind === 'column') writeStored(STORAGE.columns, columnWidths);
    if (kind === 'panel') {
      preferredPanel = panelWidth;
      writeStored(STORAGE.panel, panelWidth);
      redrawPreview();
    }
    if (kind === 'queue') {
      preferredQueue = queueHeight;
      writeStored(STORAGE.queue, queueHeight);
    }
    if (kind === 'fields') {
      preferredFields = fieldsWidth;
      writeStored(STORAGE.fields, fieldsWidth);
      redrawPreview();
    }
    dragging = false;
  }

  function setColumnWidth(column, width) {
    columnWidths = { ...columnWidths, [column]: resizeColumn(width, 0) };
    writeStored(STORAGE.columns, columnWidths);
  }

  /**
   * @param {string} column
   * @param {KeyboardEvent} event
   */
  function onColumnKey(column, event) {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setColumnWidth(column, columnWidths[column] - 16);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setColumnWidth(column, columnWidths[column] + 16);
    } else if (event.key === 'Home') {
      event.preventDefault();
      setColumnWidth(column, COLUMN_MIN);
    } else if (event.key === 'End') {
      event.preventDefault();
      setColumnWidth(column, COLUMN_MAX);
    }
  }

  function nudgePane(kind, delta) {
    if (kind === 'panel') {
      panelWidth = resizePanel(panelWidth, delta, viewportWidth);
      preferredPanel = panelWidth;
      writeStored(STORAGE.panel, panelWidth);
      redrawPreview();
    } else if (kind === 'queue') {
      if (previewCollapsed) return;
      const step = delta > 0 ? queueMetrics().row : -queueMetrics().row;
      queueHeight = fitQueueHeight(queueHeight + step);
      preferredQueue = queueHeight;
      writeStored(STORAGE.queue, queueHeight);
    } else if (kind === 'fields') {
      fieldsWidth = resizeFields(fieldsWidth, delta, workspaceEl?.clientWidth || viewportWidth);
      preferredFields = fieldsWidth;
      writeStored(STORAGE.fields, fieldsWidth);
      redrawPreview();
    }
  }

  /**
   * @param {'panel' | 'queue' | 'fields'} kind
   * @param {KeyboardEvent} event
   */
  function onPaneKey(kind, event) {
    const horizontal = kind === 'panel' || kind === 'fields';
    const goLeft = event.key === 'ArrowLeft';
    const goRight = event.key === 'ArrowRight';
    const goDown = event.key === 'ArrowDown';
    const goUp = event.key === 'ArrowUp';
    if (horizontal && (goLeft || goRight)) {
      event.preventDefault();
      nudgePane(kind, goLeft ? -16 : 16);
    } else if (!horizontal && (goDown || goUp)) {
      event.preventDefault();
      nudgePane(kind, goDown ? 16 : -16);
    }
  }

  function togglePreviewCollapsed() {
    previewCollapsed = !previewCollapsed;
    if (!previewCollapsed) redrawPreview();
  }

  function resetPane(kind) {
    if (kind === 'panel') {
      preferredPanel = PANEL_DEFAULT;
      writeStored(STORAGE.panel, preferredPanel);
      applyFit();
      redrawPreview();
    } else if (kind === 'queue') {
      preferredQueue = QUEUE_DEFAULT;
      writeStored(STORAGE.queue, preferredQueue);
      applyFit();
    } else if (kind === 'fields') {
      preferredFields = FIELDS_DEFAULT;
      writeStored(STORAGE.fields, preferredFields);
      applyFit();
      redrawPreview();
    }
  }

  /** @param {KeyboardEvent} event */
  function onWorkspaceKey(event) {
    if (!data.authenticated || deleteDialog?.open) return;
    if (event.key === 'Escape' && captureField && !shortcutsDialog?.open) {
      event.preventDefault();
      cancelCapture();
      return;
    }
    if (event.key === 'Escape' && event.target instanceof HTMLElement && event.target.dataset.queueFilterInput != null && queueFilter) {
      event.preventDefault();
      queueFilter = '';
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      if (data.folder === 'review' && data.selected && !submitting && !validation.blocking && !lookupInFlight && !shortcutsDialog?.open) {
        event.preventDefault();
        approveFormEl?.requestSubmit();
      }
      return;
    }
    if (event.key === 'Delete' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
      if (data.folder !== 'exceptions' || shortcutsDialog?.open || selectedCount < 1) return;
      const active = document.activeElement;
      const fieldType = active instanceof HTMLInputElement ? (active.type || 'text').toLowerCase() : '';
      const typing =
        active instanceof HTMLElement &&
        (active.isContentEditable ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          (active.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(fieldType)));
      if (typing) return;
      event.preventDefault();
      askDeleteSelected();
      return;
    }
    const rowStep = documentArrow(event, {
      selected: Boolean(data.selected),
      folder: data.folder,
      shortcutsOpen: Boolean(shortcutsDialog?.open)
    });
    if (rowStep) {
      const target = rowStep === 'prev' ? prevDoc : nextDoc;
      event.preventDefault();
      if (target) goto(workspaceHref(data.folder, target.filename), { noScroll: true });
      return;
    }
    if (event.key === '?' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const active = document.activeElement;
      const editing =
        active instanceof HTMLElement &&
        (active.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName));
      if (!editing) {
        event.preventDefault();
        if (shortcutsDialog?.open) shortcutsDialog.close();
        else shortcutsDialog?.showModal();
      }
    }
  }

  $: activeFolder = (data.folders || []).find((folder) => folder.id === data.folder);
  $: exceptionsFolder = (data.folders || []).find((folder) => folder.id === 'exceptions');
  $: navFolders = visibleFolders(data.folders, data.user?.admin);
  $: serverRunning = data.serverState?.running === true;
  $: serverDetail = data.serverState?.detail || 'Rust server status unknown';
  $: approveError = form?.action === 'approve' && form.filename === data.selected?.filename ? form.error : '';
  $: storedFileHoldError =
    (data.folder === 'review' || data.folder === 'processed') &&
    typeof data.selected?.filehold_error === 'string'
      ? data.selected.filehold_error
      : '';
  $: partCodeShown = liveField('part_code', fieldDraft, data.selected, form);
  $: fileholdError = reviewFileHoldError(approveError || storedFileHoldError, partCodeShown);
  $: selectedRetry = data.folder === 'processed' ? fileholdRetryStatus(data.selected) : { state: '', label: '', attempts: 0, cap: 5 };
  $: filteredDocuments = filterDocuments(data.documents || [], queueFilter, (doc) =>
    queueRowText(doc, {
      statusText: (item) => statusLabel(rowStatus(item)),
      processedText: (item) => {
        const shown = formatTimestamp(item?.processed_at);
        return shown === '—' ? '' : shown;
      },
      extraText: (item) => (data.folder === 'processed' ? fileholdRetryStatus(item).label : '')
    })
  );
  $: sortedDocuments = sortDocuments(
    filteredDocuments,
    { column: sortColumn, direction: sortDirection },
    (doc) => statusLabel(rowStatus(doc))
  );
  $: selectedIndex = data.selected
    ? sortedDocuments.findIndex((doc) => doc.filename === data.selected?.filename)
    : -1;
  $: normalizedFilter = queueFilter.trim();
  $: if (normalizedFilter !== appliedFilter) {
    appliedFilter = normalizedFilter;
    pageIndex = selectedIndex >= 0 ? Math.floor(selectedIndex / PAGE_SIZE) : 0;
  }
  $: prevDoc = selectedIndex > 0 ? sortedDocuments[selectedIndex - 1] : null;
  $: nextDoc =
    selectedIndex >= 0 && selectedIndex < sortedDocuments.length - 1
      ? sortedDocuments[selectedIndex + 1]
      : null;
  $: currentSelectedKey = data.selected ? `${data.folder}:${data.selected.filename}` : '';

  /**
   * Measure after the queue pane has shrunk to the open document, then scroll
   * the selected row under the sticky header. Scroll-snap is disabled while
   * the position is written.
   * @param {string} filename
   */
  async function scrollSelectedIntoView(filename) {
    if (!filename || typeof CSS === 'undefined') return;
    const epoch = selectionEpoch;
    await tick();
    if (selectionEpoch !== epoch) return;
    if (!dragging) applyFit();
    await tick();
    if (selectionEpoch !== epoch || !queueScrollEl) return;
    const row = queueScrollEl.querySelector(`tr[data-doc="${CSS.escape(filename)}"]`);
    if (!row) return;
    const theadHeight = queueTheadEl?.offsetHeight || queueTheadHeight || 0;
    const top = targetRowScrollTop(queueScrollEl, row, theadHeight);
    if (top == null) return;
    restoreScrollTop(queueScrollEl, top);
  }
  $: reviewFields = reviewFormFields(data.selected?.template_id, data.selected?.fields);
  $: validation =
    data.folder === 'review' && data.selected
      ? validateReviewFields({
          templateId: data.selected.template_id,
          fields: reviewFields,
          values: fieldDraft,
          lookupErrors: lookupError
        })
      : { issues: [], fieldFlags: {}, blocking: false };
  $: lookupInFlight = Object.values(lookupBusy).some(Boolean);
  $: selectedStatus =
    data.folder === 'review' && data.selected?.status === 'matched' && validation.issues.some((issue) => issue.kind === 'lookup')
      ? 'lookup_failed'
      : rowStatus(data.selected);
  $: assignableTemplates = data.assignableTemplates || [];
  $: if (
    assignableTemplates.length > 0 &&
    !assignableTemplates.some((template) => template.id === selectedAssignTemplate)
  ) {
    selectedAssignTemplate = assignableTemplates[0].id;
  }
  $: assignError = form?.action === 'assignTemplate' && form.filename === data.selected?.filename ? form.error : '';
  $: listKey = data.folder;
  $: totalPages = Math.max(1, Math.ceil(sortedDocuments.length / PAGE_SIZE));
  $: if (listKey !== lastListKey) {
    lastListKey = listKey;
    pageIndex = 0;
    queueFilter = '';
  }
  $: if (currentSelectedKey !== lastSelectedDoc) {
    lastSelectedDoc = currentSelectedKey;
    activeField = '';
    hoveredField = '';
    captureField = '';
    captureError = '';
    captureBusy = false;
    captureSeq += 1;
    fieldDraft = {};
    focusSnapshot = {};
    lookupError = {};
    partLookupNote = '';
    lookupBusy = {};
    lookupSeq = {};
    selectionEpoch += 1;
    if (selectedIndex >= 0) pageIndex = Math.floor(selectedIndex / PAGE_SIZE);
    if (layoutReady && data.selected?.filename) scrollSelectedIntoView(data.selected.filename);
  }
  $: if (pageIndex >= totalPages) pageIndex = totalPages - 1;
  $: pagedDocuments = sortedDocuments.slice(pageIndex * PAGE_SIZE, (pageIndex + 1) * PAGE_SIZE);
  let queueScrollTop = 0;
  /** @type {typeof data.documents | null} */
  let trackedDocuments = null;
  let trackedFolder = '';
  let trackedPage = 0;
  let trackedSelection = '';

  function rememberQueueScroll() {
    queueScrollTop = captureScrollTop(queueScrollEl);
  }

  // Read the scroll position before Svelte patches the rows, then put it back
  // once the updated rows are in the document. Opening a different PDF still
  // scrolls that row into view.
  $: if ((data.documents || null) !== trackedDocuments) {
    const folder = data.folder;
    const page = pageIndex;
    const selection = currentSelectedKey;
    const preserve =
      trackedDocuments !== null &&
      folder === trackedFolder &&
      page === trackedPage &&
      selection === trackedSelection;
    const top = queueScrollEl ? captureScrollTop(queueScrollEl) : queueScrollTop;
    queueScrollTop = top;
    trackedDocuments = data.documents || null;
    trackedFolder = folder;
    trackedPage = page;
    trackedSelection = selection;
    if (preserve) {
      tick().then(() => {
        if (data.folder === folder && pageIndex === page && currentSelectedKey === selection) {
          restoreScrollTop(queueScrollEl, top);
        }
      });
    }
  } else if (data.folder !== trackedFolder || pageIndex !== trackedPage || currentSelectedKey !== trackedSelection) {
    trackedFolder = data.folder;
    trackedPage = pageIndex;
    trackedSelection = currentSelectedKey;
  }
  $: if ((data.notice || '') !== lastNoticeValue) {
    lastNoticeValue = data.notice || '';
    visibleNotice = lastNoticeValue;
    if (layoutReady && visibleNotice) startNoticeTimer();
  }
  $: if (layoutReady && !dragging) {
    void workspaceEl;
    void data.selected;
    void viewportWidth;
    void pagedDocuments.length;
    void (selectedCount > 0);
    void columnWidths;
    tick().then(() => {
      if (!dragging) applyFit();
    });
  }

  onMount(() => {
    viewportWidth = window.innerWidth;
    theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    columnWidths = columnWidthsFrom(readStored(STORAGE.columns));
    preferredPanel = readSize(readStored(STORAGE.panel), PANEL_DEFAULT, PANEL_MIN, PANEL_MAX);
    preferredQueue = readSize(readStored(STORAGE.queue), QUEUE_DEFAULT, QUEUE_MIN, 4000);
    preferredFields = readSize(readStored(STORAGE.fields), FIELDS_DEFAULT, FIELDS_MIN, 4000);
    const savedSort = readQueueSort(readSession(QUEUE_SORT_KEY));
    sortColumn = savedSort.column;
    sortDirection = savedSort.direction;
    layoutReady = true;
    applyFit();
    tick().then(() => {
      previewWidth = previewPaneWidth();
      if (sortColumn && selectedIndex >= 0) pageIndex = Math.floor(selectedIndex / PAGE_SIZE);
      if (data.selected?.filename) scrollSelectedIntoView(data.selected.filename);
    });
    if (visibleNotice) startNoticeTimer();

    const onResize = () => {
      viewportWidth = window.innerWidth;
      schedulePreviewRedraw();
    };
    window.addEventListener('resize', onResize);
    const onFocus = () => {
      refreshServer();
    };
      let serverTimer = 0;
    if (data.user?.admin) {
      serverTimer = setInterval(refreshServer, SERVER_STATUS_POLL_MS);
      window.addEventListener('focus', onFocus);
    }
    let workspaceTimer = 0;
    let workspacePollBusy = false;
    async function refreshWorkspace() {
      if (
        workspacePollPaused({
          authenticated: data.authenticated,
          folder: data.folder,
          navigating: workspaceNavigating,
          busy: workspacePollBusy,
          submitting,
          dragging
        })
      ) {
        return;
      }
      workspacePollBusy = true;
      try {
        await invalidateAll();
      } catch {
        /* The next interval tries again. */
      } finally {
        workspacePollBusy = false;
      }
    }
    if (data.authenticated) workspaceTimer = setInterval(refreshWorkspace, WORKSPACE_POLL_MS);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('focus', onFocus);
      if (serverTimer) clearInterval(serverTimer);
      if (workspaceTimer) clearInterval(workspaceTimer);
      if (redrawTimer) clearTimeout(redrawTimer);
      if (noticeTimer) clearTimeout(noticeTimer);
      finishDrag();
    };
  });
</script>

<svelte:window on:keydown={onWorkspaceKey} />

<svelte:head>
  <title>{data.authenticated ? `TM-Scan · ${data.folder}` : 'TM-Scan · Sign in'}</title>
</svelte:head>

{#if !data.authenticated}
  <div class="flex min-h-screen items-center justify-center px-4">
    <LoginForm />
  </div>
{:else}
<div
  class="flex min-h-screen flex-col lg:h-screen lg:overflow-hidden"
  class:select-none={dragging}
  data-layout-ready={layoutReady ? 'true' : 'false'}
  style={dragging ? `cursor: ${drag?.kind === 'queue' ? 'row-resize' : 'col-resize'}` : ''}
>
  <header
    class="flex shrink-0 items-center justify-between gap-4 border-b border-t-2 border-zinc-200 border-t-sky-500 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"
  >
    <div class="min-w-0">
      <p class="type-eyebrow text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="type-page-title truncate text-zinc-900 dark:text-zinc-50">Review</h1>
    </div>
    <div class="flex flex-wrap items-center gap-3">
      <div class="flex items-center gap-2.5">
        <p class="type-meta hidden max-w-xs truncate font-mono text-zinc-600 sm:block dark:text-zinc-400" title={data.root}>{truncateMiddle(data.root, 40)}</p>
        <button
          class="motion-btn inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset {serverRunning
            ? 'bg-emerald-500/10 text-emerald-700 ring-emerald-500/25 hover:bg-emerald-500/15 dark:bg-emerald-500/15 dark:text-emerald-300 dark:ring-emerald-400/25 dark:hover:bg-emerald-500/20'
            : 'bg-rose-500/10 text-rose-700 ring-rose-500/25 hover:bg-rose-500/15 dark:bg-rose-500/15 dark:text-rose-300 dark:ring-rose-400/25 dark:hover:bg-rose-500/20'}"
          type="button"
          data-server-indicator={serverRunning ? 'running' : 'stopped'}
          title={data.user?.admin ? `${serverDetail}. Click to check again.` : serverDetail}
          aria-label={data.user?.admin ? `${serverDetail}. Click to check again.` : serverDetail}
          on:click={refreshServer}
        >
          <span
            class="h-1.5 w-1.5 rounded-full {serverRunning ? 'bg-emerald-500 dark:bg-emerald-400 motion-live-dot' : 'bg-rose-500 dark:bg-rose-400'}"
            aria-hidden="true"
          ></span>
          <span>Server · {serverRunning ? 'Live' : 'Off'}</span>
        </button>
      </div>
      <div class="hidden h-4 w-px bg-zinc-300 sm:block dark:bg-zinc-700" aria-hidden="true"></div>
      <div class="flex items-center gap-2">
        <a
          href="/stats"
          class="motion-btn rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
          data-stats-link
        >
          Stats
        </a>
        {#if data.user.admin}
          <a
            href="/users"
            class="motion-btn rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
            data-users-link
          >
            Users
          </a>
          <a
            href="/settings"
            class="motion-btn rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
            data-settings-link
          >
            Settings
          </a>
        {/if}
        <div class="flex gap-0.5 rounded-md bg-zinc-100 p-0.5 ring-1 ring-inset ring-zinc-200 dark:bg-zinc-800/80 dark:ring-zinc-700/80" role="group" aria-label="Color theme">
          <button class="theme-choice" type="button" data-theme="light" aria-pressed={theme === 'light'} on:click={() => setTheme('light')}>
            Light
          </button>
          <button class="theme-choice" type="button" data-theme="dark" aria-pressed={theme === 'dark'} on:click={() => setTheme('dark')}>
            Dark
          </button>
        </div>
      </div>
    </div>
  </header>

  {#if data.shareMissing}
    <div class="motion-banner shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm leading-relaxed text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200">
      <p class="type-prose">Share folder was not found at {data.root}.</p>
    </div>
  {/if}
  {#if forceSending.length > 0}
    <div
      class="motion-banner shrink-0 border-b border-violet-200 bg-violet-50 px-4 py-2 text-sm leading-relaxed text-violet-950 dark:border-violet-900 dark:bg-violet-950 dark:text-violet-100"
      role="status"
      data-force-progress
    >
      <p class="type-prose">{forceProgressLabel(forceSending.length)}</p>
    </div>
  {/if}
  {#if moveError}
    <div
      class="motion-banner shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm leading-relaxed text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200"
      role="alert"
      data-move-error
    >
      <p class="type-prose">{moveError}</p>
    </div>
  {/if}

  <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
    <nav
      class="flex shrink-0 flex-col border-b border-zinc-200 bg-zinc-50 lg:w-56 lg:overflow-auto lg:border-b-0 lg:border-r dark:border-zinc-800 dark:bg-zinc-950/70"
      aria-label="Folders"
    >
      <div class="px-3 py-2.5 lg:py-3">
        <p class="type-eyebrow hidden px-2 pb-2 text-zinc-600 lg:block dark:text-zinc-400">Folders</p>
        <ul class="flex gap-1 overflow-x-auto lg:block lg:space-y-1">
          {#each navFolders as folder}
            <li class="shrink-0">
              <a
                href={workspaceHref(folder.id)}
                data-folder={folder.id}
                data-active={folder.id === data.folder ? 'true' : 'false'}
                class="motion-surface flex items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-sm {folder.id === data.folder
                  ? 'bg-sky-100 text-sky-950 ring-1 ring-inset ring-sky-300 dark:bg-sky-950/70 dark:text-sky-100 dark:ring-sky-800'
                  : 'text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800/70 dark:hover:text-white'}"
                aria-current={folder.id === data.folder ? 'page' : undefined}
              >
                <span class="flex items-center gap-2 font-medium capitalize">
                  {#if folder.id === 'intake'}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M2.5 9.5V12.5H13.5V9.5M8 2.5V9.5M5.25 6.75L8 9.5L10.75 6.75" />
                    </svg>
                  {:else if folder.id === 'review'}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 2.5H10L13 5.5V13.5H4.5V2.5ZM6.5 8.5H11M6.5 11H9.5" />
                    </svg>
                  {:else if folder.id === 'exceptions'}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M8 2.5L14 13H2L8 2.5ZM8 6.5V9.25M8 11.25V11.3" />
                    </svg>
                  {:else if folder.id === 'processed'}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M13 8A5 5 0 1 1 3 8A5 5 0 0 1 13 8ZM5.75 8.25L7.25 9.75L10.5 6.25" />
                    </svg>
                  {:else if folder.id === 'archive'}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M2.5 3.5H13.5V5.5H2.5V3.5ZM3.5 5.5V12.5H12.5V5.5M6.5 8H9.5" />
                    </svg>
                  {:else}
                    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-75" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M2.5 3.5H6.5V6.5H2.5V3.5ZM9.5 3.5H13.5V6.5H9.5V3.5ZM6 9.5H10V12.5H6V9.5ZM6.5 5H9.5M8 6.5V9.5" />
                    </svg>
                  {/if}
                  <span>{folder.id}</span>
                </span>
                <span
                  class="tabular-nums text-xs font-medium {folderCountClass(folder, folder.id === data.folder)}"
                  title={folder.id === 'templates' ? formatCount((data.flows || []).length) : folder.missing ? undefined : formatCount(folder.count)}
                >
                  {#if folder.id === 'templates'}
                    {formatBadgeCount((data.flows || []).length)}
                  {:else}
                    {folder.missing ? '—' : formatBadgeCount(folder.count)}
                  {/if}
                </span>
              </a>
            </li>
          {/each}
        </ul>
      </div>

      <div class="flex items-center justify-between gap-3 border-t border-zinc-200 px-3 py-2.5 lg:mt-auto lg:block lg:py-3 dark:border-zinc-800">
        <div class="min-w-0">
          <p class="type-eyebrow hidden text-zinc-600 lg:block dark:text-zinc-400">Signed in</p>
          <p class="truncate text-sm font-medium text-zinc-900 lg:mt-2 dark:text-zinc-100" data-user={data.user.username}>{data.user.username}</p>
          <p class="type-meta mt-0.5 truncate text-zinc-600 lg:mt-1 dark:text-zinc-400">{data.user.accessLabel}</p>
        </div>
        <button
          class="motion-btn shrink-0 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-xs text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 lg:mt-3 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
          type="button"
          data-logout
          on:click={logout}
        >
          Log out
        </button>
      </div>
    </nav>

    <main bind:this={workspaceEl} class="flex min-h-[16rem] min-w-0 flex-1 flex-col overflow-hidden">
      {#if data.folder === 'templates'}
        <div class="pane-header pane-header-compact shrink-0 border-b border-zinc-200 dark:border-zinc-800">
          <h2 class="type-section-title capitalize text-zinc-900 dark:text-zinc-100">templates</h2>
          <p class="type-meta tabular-nums text-zinc-600 dark:text-zinc-400">
            {(data.flows || []).length}
            {(data.flows || []).length === 1 ? 'template' : 'templates'}
          </p>
        </div>
        <div class="min-h-0 flex-1 overflow-auto">
          {#if templateFlagError}
            <p class="mx-4 mt-4 rounded-md border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200" data-template-flag-error>{templateFlagError}</p>
          {/if}
          {#if (data.flows || []).length === 0}
            <p class="px-4 py-8 text-sm text-zinc-600 dark:text-zinc-400" data-templates-empty>No templates found.</p>
          {:else}
            <ul class="grid gap-3 p-4 sm:grid-cols-2" data-template-list>
              {#each data.flows as flow (flow.id)}
                {@const selectedTemplate = flow.id === data.selectedFlow?.id}
                <li
                  class="motion-surface flex h-full flex-col rounded-xl border {selectedTemplate
                    ? 'border-sky-500 bg-sky-50 text-sky-950 shadow-sm dark:border-sky-500 dark:bg-sky-950/40 dark:text-sky-50'
                    : 'border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900'}"
                  data-template-card={flow.id}
                >
                  <a
                    class="flex flex-1 flex-col p-4 {selectedTemplate ? '' : 'hover:text-sky-800 dark:hover:text-sky-200'}"
                    href={templateFlowHref(flow.id)}
                    data-selected={selectedTemplate ? 'true' : 'false'}
                    aria-current={selectedTemplate ? 'true' : undefined}
                  >
                    <h2 class="type-card-title {selectedTemplate ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-900 dark:text-zinc-50'}">{flow.name}</h2>
                    <p class="type-data mt-1 {selectedTemplate ? 'text-sky-800 dark:text-sky-300' : 'text-zinc-600 dark:text-zinc-400'}">{flow.label && flow.label !== flow.name ? flow.label : flow.id}</p>
                    <p class="mt-3 text-sm leading-relaxed {selectedTemplate ? 'text-sky-900 dark:text-sky-100' : 'text-zinc-700 dark:text-zinc-300'}">
                      {flow.keywords.length ? flow.keywords.join(', ') : 'No keywords'}
                    </p>
                    <p class="type-meta mt-auto pt-3 {selectedTemplate ? 'text-sky-800 dark:text-sky-300' : 'text-zinc-600 dark:text-zinc-400'}">
                      {flow.fieldCount}
                      {flow.fieldCount === 1 ? 'field' : 'fields'}
                      · {flow.destination}
                    </p>
                  </a>
                  {#if data.user?.admin}
                    <div
                      class="relative z-10 mt-auto flex flex-col gap-2 border-t px-4 py-3 {selectedTemplate ? 'border-sky-200 dark:border-sky-900' : 'border-zinc-200 dark:border-zinc-800'}"
                      data-template-flags={flow.id}
                    >
                      <label class="flex items-center gap-2 text-sm {selectedTemplate ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-800 dark:text-zinc-200'}">
                        <input
                          class="h-4 w-4 accent-sky-600"
                          type="checkbox"
                          name="template-enabled-{flow.id}"
                          autocomplete="off"
                          data-enabled-intake={flow.id}
                          checked={shownFlag(flow, templateFlagOverrides, 'enabled')}
                          on:click|preventDefault={(event) =>
                            commitTemplateFlag(flow, 'enabled', !shownFlag(flow, templateFlagOverrides, 'enabled'), event.currentTarget)}
                        />
                        Enabled for intake
                      </label>
                      <label class="flex items-center gap-2 text-sm {selectedTemplate ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-800 dark:text-zinc-200'}">
                        <input
                          class="h-4 w-4 accent-sky-600"
                          type="checkbox"
                          name="template-fallback-{flow.id}"
                          autocomplete="off"
                          data-enabled-fallback={flow.id}
                          checked={shownFlag(flow, templateFlagOverrides, 'enabledFallback')}
                          on:click|preventDefault={(event) =>
                            commitTemplateFlag(
                              flow,
                              'enabledFallback',
                              !shownFlag(flow, templateFlagOverrides, 'enabledFallback'),
                              event.currentTarget
                            )}
                        />
                        Enabled for fallback
                      </label>
                    </div>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </div>
      {:else}
      <div
        class="{data.selected
          ? previewCollapsed
            ? 'queue-panel queue-fill'
            : 'queue-panel shrink-0'
          : 'min-h-0 flex-1'} flex flex-col overflow-hidden bg-white dark:bg-zinc-900/50"
        style={data.selected && !previewCollapsed ? `--queue-h: ${queueHeight}px` : undefined}
        data-queue-pane
        data-queue-height={data.selected && !previewCollapsed ? queueHeight : undefined}
        data-preview-collapsed={previewCollapsed ? 'true' : 'false'}
      >
      <div
        bind:this={queueHeaderEl}
        class="pane-header pane-header-compact shrink-0 border-b border-zinc-200 dark:border-zinc-800"
      >
        <h2 class="type-section-title capitalize text-zinc-900 dark:text-zinc-100">{data.folder}</h2>
        <div class="flex flex-wrap items-center gap-3">
          {#if data.folder === 'processed' && retryableNames.length > 0}
            <button
              class="motion-btn rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-50 disabled:cursor-wait disabled:opacity-60 dark:border-amber-900 dark:text-amber-200 dark:hover:bg-amber-950"
              type="button"
              data-retry-failed
              disabled={retrying}
              on:click={() => retryFiles(retryableNames)}
            >
              {retrying ? 'Queuing…' : 'Retry failed'}
            </button>
          {/if}
          {#if selectedCount > 0 || (data.user?.admin && INTAKE_MOVE_FOLDERS.includes(data.folder))}
            <div class="motion-banner flex items-center gap-2">
              {#if selectedCount > 0 && data.folder === 'review'}
                <button
                  class="motion-btn rounded-md border border-emerald-300 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:cursor-wait disabled:opacity-60 dark:border-emerald-900 dark:text-emerald-300 dark:hover:bg-emerald-950"
                  type="button"
                  data-move-selected
                  disabled={moving}
                  on:click={moveSelected}
                >
                  {moving ? 'Moving…' : 'Move to processed'}
                </button>
              {/if}
              {#if selectedCount > 0 && data.folder === 'processed' && selectedRetryNames.length > 0}
                <button
                  class="motion-btn rounded-md border border-amber-300 px-2.5 py-1 text-xs font-medium text-amber-900 hover:bg-amber-50 disabled:cursor-wait disabled:opacity-60 dark:border-amber-900 dark:text-amber-200 dark:hover:bg-amber-950"
                  type="button"
                  data-retry-selected
                  disabled={retrying}
                  on:click={() => retryFiles(selectedRetryNames)}
                >
                  {retrying ? 'Queuing…' : 'Retry selected'}
                </button>
              {/if}
              {#if selectedCount > 0 && data.folder === 'exceptions'}
                <button
                  class="motion-btn rounded-md border border-sky-300 px-2.5 py-1 text-xs font-medium text-sky-800 hover:bg-sky-50 disabled:cursor-wait disabled:opacity-60 dark:border-sky-900 dark:text-sky-300 dark:hover:bg-sky-950"
                  type="button"
                  data-retry-detect
                  disabled={detecting}
                  title="Moves the PDF back to its template intake and deletes the sidecar. The scanner detects it on the next poll."
                  on:click={retryDetectSelected}
                >
                  {detecting ? 'Returning…' : 'Retry detect'}
                </button>
              {/if}
              {#if data.user?.admin && INTAKE_MOVE_FOLDERS.includes(data.folder)}
                <button
                  class="motion-btn rounded-md border border-sky-300 px-2.5 py-1 text-xs font-medium text-sky-800 hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-sky-900 dark:text-sky-300 dark:hover:bg-sky-950"
                  type="button"
                  data-send-intake
                  title="Moves the checked PDFs into intake and deletes their JSON and CSV files"
                  disabled={selectedCount === 0 || sendingIntake}
                  on:click={sendSelectedToIntake}
                >
                  {sendingIntake ? 'Sending…' : 'Send to Intake'}
                </button>
              {/if}
              {#if showForceFileHold(data.user, data.folder, data.fileholdApiOff)}
                <button
                  class="motion-btn rounded-md border border-violet-300 px-2.5 py-1 text-xs font-medium text-violet-900 hover:bg-violet-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-violet-900 dark:text-violet-200 dark:hover:bg-violet-950"
                  type="button"
                  data-force-filehold
                  title="Uploads the checked PDFs to FileHold and moves them to archive. The FileHold API stays off."
                  disabled={selectedCount === 0 || forcingFileHold}
                  on:click={forceSelectedToFileHold}
                >
                  Force to FileHold
                </button>
              {/if}
              {#if selectedCount > 0}
                <button
                  class="motion-btn rounded-md border border-rose-300 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950"
                  type="button"
                  data-delete-selected
                  title={data.folder === 'exceptions' ? 'Delete the checked PDFs (Del)' : 'Delete the checked PDFs'}
                  on:click={askDeleteSelected}
                >
                  Delete selected
                  {#if data.folder === 'exceptions'}
                    <kbd class="ml-1.5 rounded border border-rose-200 bg-rose-50 px-1 py-px font-mono text-[10px] font-normal text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200">Del</kbd>
                  {/if}
                </button>
              {/if}
            </div>
          {/if}
          {#if sortedDocuments.length > PAGE_SIZE}
            <div class="flex items-center gap-1.5 text-xs text-zinc-600 dark:text-zinc-400" data-queue-pagination>
              <span class="tabular-nums">
                {formatCount(pageIndex * PAGE_SIZE + 1)}–{formatCount(Math.min((pageIndex + 1) * PAGE_SIZE, sortedDocuments.length))} of {formatCount(sortedDocuments.length)}
              </span>
              <button
                class="motion-btn rounded-md border border-zinc-300 bg-white px-2 py-0.5 font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:bg-zinc-800"
                type="button"
                data-page-prev
                disabled={pageIndex === 0}
                on:click={() => (pageIndex = Math.max(0, pageIndex - 1))}
              >
                Prev
              </button>
              <button
                class="motion-btn rounded-md border border-zinc-300 bg-white px-2 py-0.5 font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:bg-zinc-800"
                type="button"
                data-page-next
                disabled={pageIndex >= totalPages - 1}
                on:click={() => (pageIndex = Math.min(totalPages - 1, pageIndex + 1))}
              >
                Next
              </button>
            </div>
          {/if}
          <p class="type-meta tabular-nums text-zinc-600 dark:text-zinc-400">
          {formatCount(queueFilter.trim() ? sortedDocuments.length : data.documents.length)}
          {#if queueFilter.trim()}
            of {formatCount(data.documents.length)}
          {/if}
          {(queueFilter.trim() ? sortedDocuments.length : data.documents.length) === 1 ? 'PDF' : 'PDFs'}
          <span data-selected-count={selectedCount}>
            {#if selectedCount > 0}
              · {formatCount(selectedCount)} selected
            {/if}
          </span>
          {#if activeFolder?.missing}
            · folder missing
          {:else if activeFolder?.error}
            · {activeFolder.error}
          {/if}
          </p>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-2 border-b border-zinc-200 px-3 py-1.5 dark:border-zinc-800" data-queue-filter>
        <label class="relative min-w-0 flex-1">
          <span class="sr-only">Filter {data.folder} by filename or field</span>
          <input
            class="motion-surface w-full rounded-md border border-zinc-300 bg-white py-1 pl-2.5 pr-8 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            type="text"
            placeholder="Filter by filename or field"
            autocomplete="off"
            spellcheck="false"
            data-queue-filter-input
            bind:value={queueFilter}
          />
          {#if queueFilter}
            <button
              class="motion-btn absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-sm text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              type="button"
              aria-label="Clear filter"
              data-queue-filter-clear
              on:click={() => (queueFilter = '')}
            >
              ×
            </button>
          {/if}
        </label>
      </div>

      <div
        bind:this={queueScrollEl}
        class="queue-scroll min-h-0 flex-1 overflow-auto"
        style="--queue-thead-h: {queueTheadHeight}px"
        on:scroll={rememberQueueScroll}
      >
        <table class="w-full border-collapse text-sm" style="width: max(100%, {tableWidth(columnWidths)}px); table-layout: fixed">
          <caption class="sr-only">PDFs in {data.folder}</caption>
          <colgroup>
            <col style="width: {SELECT_COLUMN}px" />
            {#each COLUMNS as column}
              <col style="width: {columnWidths[column]}px" />
            {/each}
            <col />
          </colgroup>
          <thead
            bind:this={queueTheadEl}
            class="type-table-head sticky top-0 z-10 border-b border-zinc-200 bg-zinc-50/95 text-zinc-600 backdrop-blur-sm dark:border-zinc-800 dark:bg-zinc-900/95 dark:text-zinc-400"
          >
            <tr class="h-8">
              <th class="px-1 py-1.5 text-center font-semibold" scope="col">
                <input
                  bind:this={selectAllEl}
                  class="h-3.5 w-3.5 accent-sky-600"
                  type="checkbox"
                  aria-label="Select all visible PDFs"
                  data-select-all
                  checked={allChecked}
                  disabled={pagedDocuments.length === 0}
                  on:click|preventDefault={toggleVisible}
                />
              </th>
              {#each COLUMNS as column}
                {@const alignRight = RIGHT_ALIGN_COLUMNS.has(column)}
                <th
                  class="relative px-2 py-1.5 font-semibold {alignRight ? 'pr-3 text-right' : 'text-left'}"
                  scope="col"
                  data-column={column}
                  data-col-width={columnWidths[column]}
                  aria-sort={sortColumn === column ? (sortDirection === 'asc' ? 'ascending' : 'descending') : 'none'}
                >
                  <button
                    class="flex w-full min-w-0 items-center gap-1 bg-transparent p-0 text-inherit {alignRight ? 'justify-end' : 'text-left'}"
                    type="button"
                    data-sort={column}
                    data-sort-direction={sortColumn === column ? sortDirection : 'none'}
                    title={sortTitle(column)}
                    on:click={() => cycleSort(column)}
                  >
                    {#if alignRight && sortColumn === column}
                      <span class="shrink-0 text-[10px] leading-none" data-sort-indicator={sortDirection} aria-hidden="true">{sortDirection === 'asc' ? '▲' : '▼'}</span>
                    {/if}
                    <span class="truncate">{COLUMN_LABELS[column] || column}</span>
                    {#if !alignRight && sortColumn === column}
                      <span class="shrink-0 text-[10px] leading-none" data-sort-indicator={sortDirection} aria-hidden="true">{sortDirection === 'asc' ? '▲' : '▼'}</span>
                    {/if}
                  </button>
                  <div
                    class="motion-surface absolute inset-y-0 right-0 z-20 w-2 translate-x-1/2 cursor-col-resize touch-none hover:bg-sky-500/70 focus-visible:bg-sky-500/70"
                    tabindex="0"
                    role="slider"
                    aria-orientation="vertical"
                    aria-label="Resize {column} column"
                    title="Drag to resize. Double-click to reset."
                    data-resize="column"
                    data-column={column}
                    aria-valuemin={COLUMN_MIN}
                    aria-valuemax={COLUMN_MAX}
                    aria-valuenow={columnWidths[column]}
                    on:pointerdown={(event) => armDrag(event, { kind: 'column', column, origin: event.clientX, start: columnWidths[column] })}
                    on:dblclick={() => setColumnWidth(column, COLUMN_DEFAULTS[column])}
                    on:keydown={(event) => onColumnKey(column, event)}
                  ></div>
                </th>
              {/each}
              <th class="px-2 py-1.5 pr-3 text-right font-semibold" scope="col">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {#if pagedDocuments.length === 0}
              <tr>
                <td class="border-b border-zinc-200/70 px-3 py-8 text-center text-sm text-zinc-600 dark:border-zinc-800/80 dark:text-zinc-400" colspan={COLUMNS.length + 2}>
                  {#if data.documents.length === 0 && activeFolder?.missing}
                    The {data.folder} folder is not on the share.
                  {:else if data.documents.length === 0 && data.folder === 'review'}
                    <div class="mx-auto flex max-w-sm flex-col items-center gap-2 py-2">
                      <svg viewBox="0 0 20 20" class="h-5 w-5 text-emerald-600 dark:text-emerald-400" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M16.5 10A6.5 6.5 0 1 1 3.5 10A6.5 6.5 0 0 1 16.5 10ZM7.25 10.25L9.25 12.25L13 8.25" />
                      </svg>
                      <p class="font-medium text-zinc-900 dark:text-zinc-100">Review queue clear</p>
                      <div class="flex items-center gap-3 text-xs">
                        <a class="font-medium text-sky-700 hover:underline dark:text-sky-400" href={workspaceHref('processed')}>
                          View processed
                        </a>
                        {#if exceptionsFolder && !exceptionsFolder.missing && exceptionsFolder.count > 0}
                          <a class="font-medium text-rose-700 hover:underline dark:text-rose-400" href={workspaceHref('exceptions')}>
                            {exceptionsFolder.count} {exceptionsFolder.count === 1 ? 'exception' : 'exceptions'}
                          </a>
                        {/if}
                      </div>
                    </div>
                  {:else if data.documents.length === 0}
                    No PDFs in {data.folder} for {data.user.username}.
                  {:else}
                    No PDFs match this filter.
                  {/if}
                </td>
              </tr>
            {/if}
              {#each pagedDocuments as doc (doc.filename)}
                {@const href = workspaceHref(data.folder, doc.filename)}
                {@const selected = data.selected?.filename === doc.filename}
                {@const docStatus = rowStatus(doc)}
                {@const sendingToFileHold = forceSending.includes(doc.filename)}
                {@const forceRowIssue = forceIssue[doc.filename] || ''}
                {@const retry = data.folder === 'processed' && !sendingToFileHold && !forceRowIssue ? fileholdRetryStatus(doc) : { state: '', label: '' }}
                <tr
                  data-doc={doc.filename}
                  data-checked={checked.includes(doc.filename) ? 'true' : 'false'}
                  aria-selected={selected}
                  class="group motion-surface h-9 cursor-pointer border-b border-zinc-200/70 dark:border-zinc-800/80 {selected
                    ? 'bg-sky-50/90 row-selected dark:bg-sky-950/60'
                    : 'hover:bg-zinc-100/70 dark:hover:bg-zinc-800/60'}"
                  on:click={(event) => openRow(href, event)}
                >
                  <td class="px-1 py-1 text-center" on:click|stopPropagation>
                    <input
                      class="h-3.5 w-3.5 accent-sky-600"
                      type="checkbox"
                      aria-label="Select {doc.filename}"
                      data-select={doc.filename}
                      checked={checked.includes(doc.filename)}
                      on:change={(event) => toggleFilename(doc.filename, event.currentTarget.checked)}
                    />
                  </td>
                  <td class="overflow-hidden px-2 py-1 font-medium" title={doc.filename}>
                    <a
                      href={href}
                      dir="auto"
                      class="flex items-center gap-2 {selected
                        ? 'text-sky-950 hover:text-sky-700 dark:text-sky-50 dark:hover:text-sky-200'
                        : 'text-zinc-900 hover:text-sky-700 dark:text-zinc-100 dark:hover:text-sky-300'}"
                      data-sveltekit-noscroll
                      data-sveltekit-preload-data="tap"
                    >
                      <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0 opacity-55" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M4.5 2.5H10L13 5.5V13.5H4.5V2.5ZM6.5 8.5H11M6.5 11H9.5" />
                      </svg>
                      <span class="min-w-0 truncate leading-6">{truncateMiddle(doc.filename, 56)}</span>
                    </a>
                  </td>
                  <td class="type-data overflow-hidden px-2 py-1 {selected ? 'text-sky-900 dark:text-sky-100' : 'text-zinc-700 dark:text-zinc-300'}" title={doc.template_name || doc.template || ''} on:click|stopPropagation>
                    {#if data.user?.admin && (data.folder === 'review' || data.folder === 'exceptions') && assignableTemplates.length > 0}
                      <select
                        class="block w-full max-w-full truncate rounded border border-zinc-300 bg-white px-1 py-0.5 text-xs leading-5 text-zinc-800 disabled:cursor-wait disabled:opacity-60 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
                        data-template-select={doc.filename}
                        aria-label="Template for {doc.filename}"
                        title="Detect again with this template"
                        disabled={redetecting === doc.filename}
                        value={doc.template_id || ''}
                        on:change={(event) => redetectRow(doc, event.currentTarget)}
                      >
                        {#if !doc.template_id || !assignableTemplates.some((item) => item.id === doc.template_id)}
                          <option value={doc.template_id || ''}>{doc.template_id ? (doc.template || doc.template_id) : 'Select template'}</option>
                        {/if}
                        {#each assignableTemplates as tpl}
                          <option value={tpl.id}>{tpl.name}</option>
                        {/each}
                      </select>
                    {:else}
                      <span class="block truncate leading-6" dir="auto">{blank(doc.template)}</span>
                    {/if}
                  </td>
                  <td class="overflow-hidden px-2 py-1">
                    <span class="flex items-center gap-1 overflow-hidden">
                      <span
                        class="type-chip inline-flex max-w-full truncate rounded-full px-2 py-0.5 {statusClass(docStatus)}"
                        data-status={docStatus}
                        title={docStatus}
                      >{statusLabel(docStatus)}</span>
                      {#if data.folder === 'exceptions' && doc.possibly_blank}
                        <span
                          class="type-chip inline-flex max-w-full shrink-0 truncate rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800"
                          data-possibly-blank
                        >Possibly blank</span>
                      {/if}
                      {#if sendingToFileHold}
                        <span
                          class="type-chip inline-flex max-w-full shrink-0 truncate rounded-full bg-violet-100 px-2 py-0.5 text-violet-900 ring-1 ring-violet-300 dark:bg-violet-950 dark:text-violet-200 dark:ring-violet-800"
                          data-filehold-sending
                        >Sending to FileHold</span>
                      {:else if forceRowIssue}
                        <span
                          class="type-chip inline-flex max-w-full shrink-0 truncate rounded-full bg-rose-100 px-2 py-0.5 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800"
                          data-filehold-force-issue
                          title={forceRowIssue}
                        >Could not send</span>
                      {:else if retry.state}
                        <span
                          class="type-chip inline-flex max-w-full shrink-0 truncate rounded-full px-2 py-0.5 {retry.state === 'paused'
                            ? 'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800'
                            : 'bg-amber-100 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800'}"
                          data-filehold-retry={retry.state}
                          title={retry.label}
                        >{retry.label}</span>
                      {/if}
                    </span>
                  </td>
                  <td class="type-data overflow-hidden px-2 py-1 pr-3 text-right {selected ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-800 dark:text-zinc-200'}" title={doc.staff_id || ''}>
                    <span class="block truncate leading-6" dir="auto">{blank(doc.staff_id)}</span>
                  </td>
                  <td class="type-data overflow-hidden px-2 py-1 pr-3 text-right {selected ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-800 dark:text-zinc-200'}" title={doc.doc_id || ''}>
                    <span class="block truncate leading-6" dir="auto">{blank(doc.doc_id)}</span>
                  </td>
                  <td class="type-data overflow-hidden px-2 py-1 pr-3 text-right {selected ? 'text-sky-950 dark:text-sky-50' : 'text-zinc-800 dark:text-zinc-200'}" title={doc.swpd || ''}>
                    <span class="block truncate leading-6" dir="auto">{blank(doc.swpd)}</span>
                  </td>
                  <td class="type-data overflow-hidden px-2 py-1 pr-3 text-right text-xs {selected ? 'text-sky-800 dark:text-sky-200' : 'text-zinc-600 dark:text-zinc-400'}" title={doc.processed_at || ''}>
                    <span class="block truncate leading-6">{formatTimestamp(doc.processed_at)}</span>
                  </td>
                  <td class="px-2 py-1 pr-3 text-right" on:click|stopPropagation>
                    <div class="inline-flex items-center justify-end gap-1">
                    <button
                      class="row-delete-btn motion-btn inline-flex items-center justify-center rounded-md p-1 text-zinc-500 group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-700 focus-visible:opacity-100 dark:text-zinc-400 dark:hover:bg-rose-500/15 dark:hover:text-rose-300"
                      type="button"
                      aria-label="Delete {doc.filename}"
                      title="Delete {doc.filename}"
                      data-delete={doc.filename}
                      on:click={() => askDelete(doc.filename)}
                    >
                      <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                        <path stroke-linecap="round" stroke-linejoin="round" d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5V12.5H11V4.5" />
                      </svg>
                    </button>
                    </div>
                  </td>
                </tr>
              {/each}
          </tbody>
        </table>
      </div>

      </div>

      {#if data.selected}
        <div
          class="splitter-h motion-surface z-20 hidden h-5 w-full shrink-0 cursor-row-resize touch-none bg-transparent hover:bg-sky-500/15 focus-visible:bg-sky-500/15 lg:flex"
          tabindex="0"
          role="slider"
          aria-orientation="horizontal"
          aria-label="Resize queue table"
          title="Drag to resize. Double-click to reset."
          data-resize="queue"
          aria-valuemin={QUEUE_MIN}
          aria-valuemax={queueLimit(workspaceEl?.clientHeight || 0)}
          aria-valuenow={queueHeight}
          aria-disabled={previewCollapsed}
          on:pointerdown={(event) => {
            if (previewCollapsed) return;
            armDrag(event, { kind: 'queue', origin: event.clientY, start: queueHeight });
          }}
          on:dblclick={() => (previewCollapsed ? togglePreviewCollapsed() : resetPane('queue'))}
          on:keydown={(event) => onPaneKey('queue', event)}
        >
          <button
            class="absolute left-1/2 top-1/2 z-10 inline-flex h-4 w-7 -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-zinc-300 bg-white text-zinc-600 shadow-sm hover:border-sky-500 hover:text-sky-700 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:border-sky-500 dark:hover:text-sky-300"
            type="button"
            data-preview-collapse
            aria-expanded={!previewCollapsed}
            aria-controls="verification-workbench"
            aria-label={previewCollapsed ? 'Restore the preview panel' : 'Hide the preview panel'}
            title={previewCollapsed ? 'Restore preview' : 'Hide preview'}
            on:pointerdown|stopPropagation
            on:dblclick|stopPropagation
            on:click|stopPropagation={togglePreviewCollapsed}
          >
            <svg viewBox="0 0 16 16" class="h-3 w-3" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
              {#if previewCollapsed}
                <path stroke-linecap="round" stroke-linejoin="round" d="M3.5 10.5L8 6L12.5 10.5" />
              {:else}
                <path stroke-linecap="round" stroke-linejoin="round" d="M3.5 5.5L8 10L12.5 5.5" />
              {/if}
            </svg>
          </button>
        </div>

        <section
          id="verification-workbench"
          class="flex min-h-0 flex-1 flex-col overflow-hidden bg-white dark:bg-zinc-900 {previewCollapsed ? 'is-collapsed' : ''}"
          aria-label="Document verification"
          data-verification-workbench
          data-preview-collapsed={previewCollapsed ? 'true' : 'false'}
        >
          <div class="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
            <div class="flex min-w-0 flex-wrap items-center gap-2.5">
              <div class="flex items-center gap-1" role="group" aria-label="Document navigation">
                <button
                  class="motion-btn inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
                  type="button"
                  title="Previous document (Up)"
                  data-prev-doc
                  disabled={!prevDoc}
                  on:click={() => prevDoc && goto(workspaceHref(data.folder, prevDoc.filename), { noScroll: true })}
                >
                  <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M10 3.5L5.5 8L10 12.5" />
                  </svg>
                  <span>Prev</span>
                </button>
                <button
                  class="motion-btn inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
                  type="button"
                  title="Next document (Down)"
                  data-next-doc
                  disabled={!nextDoc}
                  on:click={() => nextDoc && goto(workspaceHref(data.folder, nextDoc.filename), { noScroll: true })}
                >
                  <span>Next</span>
                  <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M6 3.5L10.5 8L6 12.5" />
                  </svg>
                </button>
                {#if selectedIndex >= 0}
                  <span class="type-data px-1 text-xs text-zinc-600 dark:text-zinc-400" data-doc-position>
                    {formatCount(selectedIndex + 1)} / {formatCount(sortedDocuments.length)}
                  </span>
                {/if}
              </div>
              <h3 class="type-section-title max-w-[26rem] min-w-0 truncate text-zinc-900 dark:text-zinc-50" dir="auto" title={data.selected.filename}>
                {truncateMiddle(data.selected.filename, 44)}
              </h3>
              <span class="type-data text-zinc-600 dark:text-zinc-400">
                {data.selected.template || 'no template'}
                {#if data.selected.template_name}
                  · {data.selected.template_name}
                {/if}
              </span>
              <span
                class="type-chip inline-flex rounded-full px-2 py-0.5 {statusClass(selectedStatus)}"
                data-status={selectedStatus}
                title={selectedStatus}
              >
                {statusLabel(selectedStatus)}
              </span>
              {#if data.folder === 'exceptions' && data.selected.possibly_blank}
                <span
                  class="type-chip inline-flex shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800"
                  data-possibly-blank
                >Possibly blank</span>
              {/if}
              {#if typeof data.selected.overall_confidence === 'number'}
                <span class="type-data text-xs {confidenceClass(data.selected.overall_confidence)}">
                  conf {confidence(data.selected.overall_confidence)}
                </span>
              {/if}
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button
                class="motion-btn rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-xs font-medium text-zinc-600 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/40 dark:text-zinc-400 dark:hover:border-zinc-500 dark:hover:bg-zinc-800 dark:hover:text-white"
                type="button"
                aria-label="Keyboard shortcuts"
                title="Keyboard shortcuts (?)"
                data-shortcuts-trigger
                on:click={() => shortcutsDialog?.showModal()}
              >
                ?
              </button>
              <a
                class="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300"
                href={data.selected.pdfUrl}
                target="_blank"
                rel="noopener"
              >
                <span>Open PDF</span>
                <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M9.5 3H13V6.5M13 3L7 9M11.5 9V13H3V4.5H7" />
                </svg>
              </a>
            </div>
          </div>

          <div class="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
            <div
              bind:this={fieldsPanelEl}
              class="fields-panel relative flex w-full shrink-0 flex-col overflow-hidden border-b border-zinc-200 lg:border-b-0 lg:border-r dark:border-zinc-800"
              style="--fields-w: {fieldsWidth}px"
              data-fields-panel
              data-fields-width={fieldsWidth}
            >
              <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
                <div class="min-h-0 flex-1 space-y-1 overflow-auto px-4 py-3">
                  {#if captureField}
                    <p class="text-xs text-sky-800 dark:text-sky-200" data-capture-mode>
                      Drag on the page to fill {fieldLabel(data.selected?.template_id, captureField)}. Esc cancels.
                    </p>
                  {/if}
                  {#if reviewFields.length === 0}
                    <p class="type-meta type-prose text-zinc-600 dark:text-zinc-400">No sidecar fields.</p>
                  {:else}
                    {#each reviewFields as field (field.name)}
                      {@const currentValue = Object.hasOwn(fieldDraft, field.name) ? fieldDraft[field.name] : fieldValue(field)}
                      {@const readOnlyApi = apiReadOnly(field.name)}
                      {@const isFocused = activeField === field.name}
                      {@const isHovered = hoveredField === field.name}
                      {@const flag = data.folder === 'review' ? validation.fieldFlags[field.name] : null}
                      <label
                        class="-mx-2 grid grid-cols-[minmax(5.5rem,7.25rem)_minmax(0,1fr)] items-start gap-2 rounded-md px-2 py-1 transition-colors {isFocused
                          ? 'bg-sky-50/80 ring-1 ring-inset ring-sky-500/25 dark:bg-sky-950/45 dark:ring-sky-400/25'
                          : isHovered
                            ? 'bg-sky-50/40 dark:bg-sky-950/25'
                            : ''}"
                        on:mouseenter={() => (hoveredField = field.name)}
                        on:mouseleave={() => {
                          if (hoveredField === field.name) hoveredField = '';
                        }}
                      >
                        <span
                          class="flex items-start gap-1.5 pt-1.5 text-xs font-medium leading-tight {isFocused || isHovered
                            ? 'text-sky-900 dark:text-sky-100'
                            : 'text-zinc-700 dark:text-zinc-300'}"
                          title={flag ? `${fieldLabel(data.selected?.template_id, field.name)} — ${flag.message}` : fieldLabel(data.selected?.template_id, field.name)}
                        >
                          <span
                            class="mt-1 h-2 w-2 shrink-0 rounded-full"
                            style="background: {fieldStyle(field.name).border}"
                            aria-hidden="true"
                          ></span>
                          <span class="line-clamp-2 break-words">
                            {fieldLabel(data.selected?.template_id, field.name)}{#if field.required}<span class="text-rose-600 dark:text-rose-400" title="Required">*</span>{/if}
                          </span>
                          {#if flag}
                            <svg
                              viewBox="0 0 16 16"
                              class="mt-0.5 h-3.5 w-3.5 shrink-0 {flag.kind === 'lookup' ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'}"
                              fill="currentColor"
                              aria-label={flag.message}
                              data-field-flag={field.name}
                            >
                              <path d="M3 2.25a.75.75 0 0 1 .75.75v.25h7.9a.6.6 0 0 1 .48.96L10.4 6.5l1.73 2.29a.6.6 0 0 1-.48.96H3.75v3.5a.75.75 0 0 1-1.5 0V3A.75.75 0 0 1 3 2.25Z" />
                            </svg>
                          {/if}
                        </span>
                        <div class="min-w-0">
                          <div class="flex min-w-0 items-start gap-2">
                            {#if data.folder === 'review' && readOnlyApi}
                              <input
                                readonly
                                tabindex="-1"
                                form="approve-form"
                                dir="auto"
                                maxlength="255"
                                aria-readonly="true"
                                data-part-description={field.name === 'part_description' ? currentValue : undefined}
                                class="motion-surface min-w-0 flex-1 cursor-default rounded-md border px-2.5 py-1 font-mono text-sm leading-6 tabular-nums outline-none {flag?.kind === 'lookup'
                                  ? 'border-rose-400/80 bg-rose-50/40 text-zinc-700 dark:border-rose-700/80 dark:bg-rose-950/20 dark:text-zinc-300'
                                  : 'border-zinc-200 bg-zinc-50 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-300'}"
                                name="field__{field.name}"
                                value={currentValue}
                                autocomplete="off"
                                spellcheck="false"
                                on:focus={() => (activeField = field.name)}
                                on:blur={() => {
                                  if (activeField === field.name) activeField = '';
                                }}
                              />
                            {:else if data.folder === 'review'}
                              <input
                                form="approve-form"
                                dir="auto"
                                maxlength="255"
                                class="motion-surface min-w-0 flex-1 rounded-md border px-2.5 py-1 font-mono text-sm leading-6 tabular-nums outline-none focus:border-sky-500 {fieldInputClass(field, currentValue, flag)}"
                                name="field__{field.name}"
                                value={currentValue}
                                autocomplete="off"
                                spellcheck="false"
                                on:focus={(event) => {
                                  activeField = field.name;
                                  focusEpoch = selectionEpoch;
                                  focusSnapshot[field.name] = event.currentTarget.value;
                                }}
                                on:input={(event) => rememberDraft(field.name, event.currentTarget.value)}
                                on:blur={(event) => {
                                  if (selectionEpoch !== focusEpoch) return;
                                  const value = event.currentTarget.value;
                                  rememberDraft(field.name, value);
                                  if (activeField === field.name) activeField = '';
                                  if (field.name === 'doc_id' || field.name === 'staff_id') {
                                    void lookupEditedField(field.name, value);
                                  }
                                  if (field.name === 'job_number') {
                                    const before = Object.hasOwn(focusSnapshot, 'job_number') ? focusSnapshot.job_number : '';
                                    if (String(before).trim() !== String(value ?? '').trim()) {
                                      void lookupJobNumber(value);
                                    }
                                  }
                                }}
                              />
                              <button
                                class="motion-btn mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border {captureField === field.name
                                  ? 'border-sky-500 bg-sky-100 text-sky-800 dark:border-sky-500 dark:bg-sky-950 dark:text-sky-200'
                                  : 'border-zinc-300 bg-white text-zinc-600 hover:border-sky-500 hover:text-sky-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300 dark:hover:text-sky-200'}"
                                type="button"
                                aria-pressed={captureField === field.name}
                                aria-label={captureField === field.name
                                  ? `Cancel capture for ${fieldLabel(data.selected?.template_id, field.name)}`
                                  : `Capture ${fieldLabel(data.selected?.template_id, field.name)} from the PDF`}
                                title={captureField === field.name ? 'Cancel capture (Esc)' : 'Capture text from the PDF'}
                                data-capture-field={field.name}
                                on:mousedown|preventDefault
                                on:click|stopPropagation={() => toggleCapture(field.name)}
                              >
                                <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                                  <circle cx="8" cy="8" r="3.25" />
                                  <path stroke-linecap="round" d="M8 1.75v2.1M8 12.15v2.1M1.75 8h2.1M12.15 8h2.1" />
                                </svg>
                              </button>
                            {:else}
                              <button
                                type="button"
                                dir="auto"
                                data-readonly-field={field.name}
                                class="motion-surface min-w-0 flex-1 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 py-1 text-left font-mono text-sm leading-6 tabular-nums text-zinc-800 outline-none [overflow-wrap:anywhere] focus:border-sky-500 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-300"
                                on:click={() => (activeField = field.name)}
                                on:focus={() => (activeField = field.name)}
                                on:blur={() => {
                                  if (activeField === field.name) activeField = '';
                                }}
                              >
                                {blank(field.value)}
                              </button>
                            {/if}
                            <span class="w-9 shrink-0 pt-1.5 text-right font-mono text-xs tabular-nums {confidenceClass(field.confidence)}">
                              {confidence(field.confidence)}
                            </span>
                          </div>
                          {#if lookupBusy[field.name]}
                            <span class="mt-1 flex items-center gap-1.5 text-xs text-zinc-500 dark:text-zinc-400" aria-live="polite">
                              <span
                                class="inline-block h-3 w-3 animate-spin rounded-full border border-zinc-300 border-t-zinc-500 dark:border-zinc-600 dark:border-t-zinc-300"
                                aria-hidden="true"
                              ></span>
                              looking up…
                            </span>
                          {:else if lookupError[field.name]}
                            <span class="mt-1 block text-xs text-rose-700 dark:text-rose-300" role="status">{lookupError[field.name]}</span>
                          {:else if field.name === 'job_number' && partLookupNote}
                            <span class="mt-1 block text-xs text-rose-700 dark:text-rose-300" role="status" data-part-lookup>{partLookupNote}</span>
                          {/if}
                          {#if captureError && captureField === field.name}
                            <span class="mt-1 block text-xs text-amber-800 dark:text-amber-200" role="status" data-capture-error>{captureError}</span>
                          {/if}
                        </div>
                      </label>
                    {/each}
                  {/if}

                  {#if data.selected && forceSending.includes(data.selected.filename)}
                    <p class="motion-banner rounded-md border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-sm leading-relaxed text-violet-950 dark:border-violet-900 dark:bg-violet-950 dark:text-violet-100" role="status" data-filehold-sending>
                      Sending to FileHold…
                    </p>
                  {:else if data.selected && forceIssue[data.selected.filename]}
                    <p class="motion-banner rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-sm leading-relaxed text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200" role="alert" data-filehold-force-issue>
                      {forceIssue[data.selected.filename]}
                    </p>
                  {:else if fileholdError || selectedRetry.label}
                    <p class="motion-banner rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1.5 text-sm leading-relaxed text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200" role="alert" data-filehold-error>
                      {#if selectedRetry.label}
                        <span class="block font-medium" data-filehold-retry={selectedRetry.state}>{selectedRetry.label}</span>
                      {/if}
                      {#if selectedRetry.state === 'retrying' && data.selected?.filehold_next_retry_at}
                        <span class="mt-0.5 block text-xs">Next attempt {formatTimestamp(data.selected.filehold_next_retry_at)}.</span>
                      {/if}
                      {#if fileholdError}
                        <span class="mt-0.5 block">{fileholdError}</span>
                      {/if}
                    </p>
                  {/if}
                </div>

                {#if data.folder === 'review' && validation.issues.length > 0}
                  <div
                    class="max-h-36 shrink-0 overflow-auto border-t border-zinc-200 bg-rose-50/50 px-4 py-2 dark:border-zinc-800 dark:bg-rose-950/20"
                    data-validation-log
                  >
                    <p class="type-eyebrow text-rose-800 dark:text-rose-300">
                      {validation.issues.length} {validation.issues.length === 1 ? 'check failed' : 'checks failed'}
                    </p>
                    <ul class="mt-1.5 space-y-1">
                      {#each validation.issues as issue}
                        <li>
                          <button
                            type="button"
                            class="flex w-full items-start gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors hover:bg-rose-100/70 dark:hover:bg-rose-950/50"
                            on:click={() => focusFieldInput(issue.field)}
                          >
                            <svg
                              viewBox="0 0 16 16"
                              class="mt-0.5 h-3.5 w-3.5 shrink-0 {issue.kind === 'lookup' ? 'text-rose-600 dark:text-rose-400' : 'text-amber-600 dark:text-amber-400'}"
                              fill="currentColor"
                              aria-hidden="true"
                            >
                              <path d="M3 2.25a.75.75 0 0 1 .75.75v.25h7.9a.6.6 0 0 1 .48.96L10.4 6.5l1.73 2.29a.6.6 0 0 1-.48.96H3.75v3.5a.75.75 0 0 1-1.5 0V3A.75.75 0 0 1 3 2.25Z" />
                            </svg>
                            <span class="min-w-0">
                              <span class="font-medium text-zinc-900 dark:text-zinc-100">
                                {issue.fields.map((name) => fieldLabel(data.selected?.template_id, name)).join(', ')}
                              </span>
                              <span class="block text-zinc-700 dark:text-zinc-300">{issue.message}</span>
                            </span>
                          </button>
                        </li>
                      {/each}
                    </ul>
                  </div>
                {/if}

                <div class="shrink-0 border-t border-zinc-200 bg-zinc-50/70 px-4 py-2.5 dark:border-zinc-800 dark:bg-zinc-900/80">
                  {#if data.folder === 'exceptions' && data.selected?.possibly_blank}
                    <button
                      class="motion-btn btn-tactile mb-2 flex w-full items-center justify-center rounded-md bg-rose-700 px-3 py-2 text-sm font-medium text-white hover:bg-rose-600"
                      type="button"
                      data-delete-blank
                      title="Removes this PDF and its sidecar from Exceptions."
                      on:click={() => askDelete(data.selected.filename)}
                    >
                      Delete blank
                    </button>
                  {/if}
                  {#if data.folder === 'review'}
                    <form
                      id="approve-form"
                      bind:this={approveFormEl}
                      method="POST"
                      action="?/approve"
                      use:enhance={() => {
                        submitting = true;
                        return async ({ result, update }) => {
                          try {
                            if (result.type === 'redirect') {
                              await goto(result.location, { invalidateAll: true, noScroll: true, keepFocus: false });
                              return;
                            }
                            await update();
                          } finally {
                            submitting = false;
                          }
                        };
                      }}
                    >
                      <input type="hidden" name="filename" value={data.selected.filename} />
                      <input type="hidden" name="next" value={nextDoc?.filename || ''} />
                      <button
                        class="motion-btn btn-tactile flex w-full items-center justify-center rounded-md bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-60 {submitting ? 'disabled:cursor-wait' : 'disabled:cursor-not-allowed'}"
                        type="submit"
                        title={validation.blocking
                          ? 'Resolve flagged fields before approving.'
                          : 'Saves the edited fields and moves the PDF and sidecar to processed. FileHold sends it from there. (Ctrl+Enter)'}
                        disabled={submitting || validation.blocking || lookupInFlight}
                      >
                        <span>{submitting ? 'Approving…' : 'Approve'}</span>
                        {#if !submitting}
                          <kbd class="ml-2 rounded bg-white/15 px-1.5 py-0.5 font-mono text-xs font-normal text-emerald-50">Ctrl↵</kbd>
                        {/if}
                      </button>
                      {#if validation.blocking}
                        <p class="mt-1.5 text-center text-xs text-rose-700 dark:text-rose-300">Resolve flagged checks above to approve.</p>
                      {/if}
                    </form>
                  {:else if data.folder === 'exceptions' && assignableTemplates.length > 0}
                    <form
                      method="POST"
                      action="?/assignTemplate"
                      class="space-y-2"
                      data-assign-form
                      use:enhance={() => {
                        assigning = true;
                        return async ({ result, update }) => {
                          try {
                            if (result.type === 'redirect') {
                              await goto(result.location, { invalidateAll: true, noScroll: true, keepFocus: false });
                              return;
                            }
                            await update();
                          } finally {
                            assigning = false;
                          }
                        };
                      }}
                    >
                      <input type="hidden" name="filename" value={data.selected.filename} />
                      <input type="hidden" name="next" value={nextDoc?.filename || ''} />
                      <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="assign-template-select">
                        Match document template
                        <select
                          id="assign-template-select"
                          name="templateId"
                          data-assign-template
                          bind:value={selectedAssignTemplate}
                          class="motion-surface mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                        >
                          {#each assignableTemplates as tpl}
                            <option value={tpl.id}>{tpl.name} ({tpl.id})</option>
                          {/each}
                        </select>
                      </label>
                      {#if assignError}
                        <p class="text-xs text-rose-700 dark:text-rose-300" role="alert">{assignError}</p>
                      {/if}
                      <button
                        class="motion-btn btn-tactile flex w-full items-center justify-center rounded-md bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500 disabled:cursor-wait disabled:opacity-60"
                        type="submit"
                        data-assign-submit
                        disabled={assigning || !selectedAssignTemplate}
                      >
                        {assigning ? 'Moving to review…' : 'Assign & move to review'}
                      </button>
                    </form>
                  {:else if data.folder === 'processed' && selectedRetry.state}
                    <button
                      class="motion-btn btn-tactile flex w-full items-center justify-center rounded-md bg-amber-600 px-3 py-2 text-sm font-medium text-white hover:bg-amber-500 disabled:cursor-wait disabled:opacity-60"
                      type="button"
                      data-retry-upload
                      disabled={retrying}
                      title="Clears the wait. The scanner uploads this PDF on its next poll."
                      on:click={() => retryFiles([data.selected.filename])}
                    >
                      {retrying ? 'Queuing…' : 'Retry upload'}
                    </button>
                    <p class="mt-1.5 text-center text-xs text-zinc-600 dark:text-zinc-400">Queues the next scanner poll. This page does not call FileHold.</p>
                  {:else}
                    <p class="type-meta type-prose text-zinc-600 dark:text-zinc-400">Approve is available for documents in the review folder.</p>
                  {/if}
                </div>
              </div>

              <details class="group shrink-0 border-t border-zinc-200 dark:border-zinc-800" data-ocr-drawer>
                <summary class="flex cursor-pointer select-none items-center justify-between px-4 py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200">
                  <span class="type-eyebrow">OCR / Raw text</span>
                  <span class="text-xs text-zinc-600 group-open:hidden dark:text-zinc-400">Show</span>
                  <span class="hidden text-xs text-zinc-600 group-open:inline dark:text-zinc-400">Hide</span>
                </summary>
                <pre class="type-ocr max-h-40 overflow-auto whitespace-pre-wrap border-t border-zinc-200 bg-zinc-50 px-4 py-2 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200" dir="auto">{data.selected.ocr_preview || 'No OCR text for this document.'}</pre>
              </details>
            </div>

            <div
              class="motion-surface hidden w-1.5 shrink-0 cursor-col-resize touch-none bg-zinc-200/70 hover:bg-sky-500 focus-visible:bg-sky-500 lg:block dark:bg-zinc-800/80"
              tabindex="0"
              role="slider"
              aria-orientation="vertical"
              aria-label="Resize fields panel"
              title="Drag to resize. Double-click to reset."
              data-resize="fields"
              aria-valuemin={FIELDS_MIN}
              aria-valuemax={fieldsLimit(workspaceEl?.clientWidth || viewportWidth)}
              aria-valuenow={fieldsWidth}
              on:pointerdown={(event) => armDrag(event, { kind: 'fields', origin: event.clientX, start: fieldsWidth })}
              on:dblclick={() => resetPane('fields')}
              on:keydown={(event) => onPaneKey('fields', event)}
            ></div>

            <div class="min-h-[22rem] min-w-0 flex-1 overflow-hidden bg-zinc-100 lg:min-h-0 dark:bg-zinc-950" data-preview-pane>
              {#if layoutReady}
                {#key `${data.folder}:${data.selected.filename}:${previewRender}`}
                  <PdfPreview
                    src={data.selected.pdfUrl}
                    marks={data.selected.fields}
                    extractionMethod={data.selected.extraction_method}
                    ocrBoxes={data.selected.ocr_boxes}
                    {activeField}
                    {hoveredField}
                    captureActive={Boolean(captureField)}
                    {captureBusy}
                    on:selectfield={(event) => focusFieldInput(event.detail.field)}
                    on:capture={onCapture}
                    on:region={onRegion}
                  />
                {/key}
              {:else}
                <p class="px-2 py-6 text-center text-sm text-zinc-600 dark:text-zinc-400">Rendering PDF…</p>
              {/if}
            </div>
          </div>
        </section>
      {/if}
      {/if}
    </main>

    {#if data.folder === 'templates'}
    <aside
      class="preview-panel relative flex w-full shrink-0 flex-col border-t border-zinc-200 bg-zinc-100 lg:min-h-0 lg:overflow-auto lg:border-l lg:border-t-0 dark:border-zinc-800 dark:bg-zinc-950"
      style="--panel-w: {panelWidth}px"
      data-panel-width={panelWidth}
    >
      <div
        class="motion-surface absolute bottom-0 left-0 top-0 z-30 hidden w-1.5 -translate-x-1/2 cursor-col-resize touch-none hover:bg-sky-500 focus-visible:bg-sky-500 lg:block"
        tabindex="0"
        role="slider"
        aria-orientation="vertical"
        aria-label="Resize preview panel"
        title="Drag to resize. Double-click to reset."
        data-resize="panel"
        aria-valuemin={PANEL_MIN}
        aria-valuemax={panelLimit(viewportWidth)}
        aria-valuenow={panelWidth}
        on:pointerdown={(event) => armDrag(event, { kind: 'panel', origin: event.clientX, start: panelWidth })}
        on:dblclick={() => resetPane('panel')}
        on:keydown={(event) => onPaneKey('panel', event)}
      ></div>

      <div class="min-h-0 flex-1 overflow-auto px-4 py-4" data-template-flow>
        {#if data.selectedFlow}
          {#key data.selectedFlow.id}
            <div class="motion-settle">
              <h2 class="type-section-title text-zinc-900 dark:text-zinc-50">{data.selectedFlow.name}</h2>
              <p class="type-data mt-1 text-zinc-600 dark:text-zinc-400">{data.selectedFlow.id}</p>
              <div class="mt-4" data-flow={data.selectedFlow.id}>
                <FlowChart nodes={data.selectedFlow.nodes} label="Flow for {data.selectedFlow.name}" />
              </div>
            </div>
          {/key}
        {:else}
          <p class="text-sm text-zinc-600 dark:text-zinc-400">Select a template to see its flow.</p>
        {/if}
      </div>
    </aside>
    {/if}
  </div>

  <dialog
    bind:this={deleteDialog}
    class="admin-dialog w-[min(24rem,calc(100%-2rem))] rounded-xl border border-zinc-200 bg-white p-4 text-zinc-900 shadow-2xl dark:border-zinc-600/80 dark:bg-zinc-800 dark:text-zinc-100"
    aria-labelledby="delete-title"
    data-delete-dialog
    on:close={() => (pendingNames = [])}
  >
    <form
      method="POST"
      action="?/deleteDocument"
      use:enhance={() => {
        const names = pendingNames.slice();
        return async ({ result, update }) => {
          if (result.type === 'redirect') {
            setChecked(checked.filter((name) => !names.includes(name)));
            closeDelete();
            await goto(result.location, { invalidateAll: true, noScroll: true, keepFocus: false });
            return;
          }
          await update();
        };
      }}
    >
      <input type="hidden" name="folder" value={data.folder} />
      {#each pendingNames as name}
        <input type="hidden" name="filename" value={name} />
      {/each}
      <input type="hidden" name="open" value={data.selected?.filename || ''} />
      <input
        type="hidden"
        name="next"
        value={data.folder === 'exceptions' ? nextViewAfterDelete(sortedDocuments, pendingNames, data.selected?.filename || '') : ''}
      />
      <h2 id="delete-title" class="type-section-title">
        {#if pendingNames.length > 1}
          Delete {pendingNames.length} selected PDFs?
        {:else}
          Delete {pendingNames[0] || 'this PDF'}?
        {/if}
      </h2>
      <p class="mt-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
        {#if pendingNames.length > 1}
          This removes the PDF, JSON, and CSV for each selected file from {data.folder}.
        {:else}
          This removes {fileStem(pendingNames[0] || 'file')}.pdf, {fileStem(pendingNames[0] || 'file')}.json, and
          {fileStem(pendingNames[0] || 'file')}.csv from {data.folder}.
        {/if}
      </p>
      {#if form?.action === 'deleteDocument' && form.error}
        <p class="mt-2 text-sm text-rose-700 dark:text-rose-300" role="alert">{form.error}</p>
      {/if}
      <div class="mt-4 flex justify-end gap-2">
        <button
          class="motion-btn rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-700/50 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-white"
          type="button"
          data-delete-cancel
          on:click={closeDelete}
        >
          Cancel
        </button>
        <button
          class="motion-btn rounded-md bg-rose-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-600 disabled:opacity-60"
          type="submit"
          data-delete-confirm
          disabled={pendingNames.length === 0}
        >
          Delete
        </button>
      </div>
    </form>
  </dialog>

  <dialog
    bind:this={shortcutsDialog}
    class="admin-dialog w-[min(24rem,calc(100%-2rem))] rounded-xl border border-zinc-200 bg-white p-4 text-zinc-900 shadow-2xl dark:border-zinc-600/80 dark:bg-zinc-800 dark:text-zinc-100"
    aria-labelledby="shortcuts-title"
    data-shortcuts-dialog
  >
    <div class="flex items-center justify-between gap-3 border-b border-zinc-200 pb-2.5 dark:border-zinc-700">
      <h2 id="shortcuts-title" class="type-section-title">Keyboard shortcuts</h2>
      <button
        class="motion-btn rounded-md border border-zinc-300 bg-white px-2 py-0.5 text-xs text-zinc-600 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-700/50 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-white"
        type="button"
        on:click={() => shortcutsDialog?.close()}
      >
        Close
      </button>
    </div>
    <dl class="mt-3 space-y-2 text-sm">
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Approve document</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Ctrl + Enter</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Delete selected exceptions</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Del</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Hide or restore preview</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Divider chevron</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Previous / Next document</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">↑ / ↓</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Zoom PDF preview</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Ctrl + Scroll</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Pan PDF preview</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Left-drag</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Cancel field capture</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Esc</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Jump to field input</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Click highlight</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Reset pane size</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">Double-click divider</kbd></dd>
      </div>
      <div class="flex items-center justify-between gap-4">
        <dt class="text-zinc-700 dark:text-zinc-300">Toggle shortcuts</dt>
        <dd><kbd class="rounded border border-zinc-300 bg-zinc-50 px-1.5 py-0.5 font-mono text-xs text-zinc-800 shadow-[0_1px_0_rgb(212_212_216)] dark:border-zinc-600 dark:bg-zinc-700/80 dark:text-zinc-100 dark:shadow-[0_1px_0_rgb(9_9_11/0.6)]">?</kbd></dd>
      </div>
    </dl>
  </dialog>

  {#if visibleNotice}
    <div
      class="floating-pill motion-banner fixed bottom-4 left-4 z-40 flex max-w-md items-center gap-2.5 rounded-lg border border-emerald-200/90 bg-white/95 px-3.5 py-2.5 text-sm text-emerald-900 shadow-lg dark:border-emerald-700/75 dark:bg-zinc-800/95 dark:text-emerald-200"
      role="status"
      data-notice-toast
      on:mouseenter={pauseNoticeTimer}
      on:mouseleave={startNoticeTimer}
    >
      <svg viewBox="0 0 16 16" class="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" d="M13 8A5 5 0 1 1 3 8A5 5 0 0 1 13 8ZM5.75 8.25L7.25 9.75L10.5 6.25" />
      </svg>
      <p class="type-prose flex-1">{visibleNotice}</p>
      <button
        class="motion-btn shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300 dark:hover:bg-emerald-400/15"
        type="button"
        aria-label="Dismiss notification"
        on:click={dismissNotice}
      >
        ×
      </button>
    </div>
  {/if}

</div>
{/if}
