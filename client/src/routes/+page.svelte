<script>
  import { enhance } from '$app/forms';
  import { goto } from '$app/navigation';
  import { onMount } from 'svelte';
  import { templateFlowHref, visibleFolders, workspaceHref } from '$lib/access.js';
  import AdminGate from '$lib/AdminGate.svelte';
  import FlowChart from '$lib/FlowChart.svelte';
  import LoginForm from '$lib/LoginForm.svelte';
  import PdfPreview from '$lib/PdfPreview.svelte';
  import {
    COLUMNS,
    COLUMN_DEFAULTS,
    COLUMN_MAX,
    COLUMN_MIN,
    OCR_DEFAULT,
    OCR_MIN,
    ACTION_COLUMN,
    PANEL_DEFAULT,
    PANEL_MAX,
    PANEL_MIN,
    PREVIEW_DEFAULT,
    PREVIEW_MIN,
    SELECT_COLUMN,
    STORAGE,
    columnWidthsFrom,
    ocrLimit,
    panelLimit,
    previewLimit,
    readSize,
    resizeColumn,
    resizeFromBottom,
    resizeFromTop,
    resizePanel,
    tableWidth
  } from '$lib/panes.js';

  /** @type {import('./$types').PageData} */
  export let data;
  /** @type {import('./$types').ActionData} */
  export let form = null;

  const STATUS_CLASS = {
    matched:
      'bg-emerald-100 text-emerald-800 ring-1 ring-emerald-300 dark:bg-emerald-950 dark:text-emerald-300 dark:ring-emerald-800',
    approved: 'bg-sky-100 text-sky-800 ring-1 ring-sky-300 dark:bg-sky-950 dark:text-sky-300 dark:ring-sky-800',
    matched_incomplete:
      'bg-amber-100 text-amber-900 ring-1 ring-amber-300 dark:bg-amber-950 dark:text-amber-200 dark:ring-amber-800',
    unmatched: 'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    'no sidecar': 'bg-zinc-200 text-zinc-600 ring-1 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-400 dark:ring-zinc-700',
    'invalid sidecar':
      'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    'unreadable sidecar':
      'bg-rose-100 text-rose-800 ring-1 ring-rose-300 dark:bg-rose-950 dark:text-rose-300 dark:ring-rose-800',
    unknown: 'bg-zinc-200 text-zinc-700 ring-1 ring-zinc-300 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700'
  };

  let submitting = false;
  let moving = false;
  let moveError = '';
  let theme = 'dark';
  let layoutReady = false;
  let dragging = false;
  let viewportWidth = 1440;
  let columnWidths = { ...COLUMN_DEFAULTS };
  let preferredPanel = PANEL_DEFAULT;
  let preferredPreview = PREVIEW_DEFAULT;
  let preferredOcr = OCR_DEFAULT;
  let panelWidth = PANEL_DEFAULT;
  let previewHeight = PREVIEW_DEFAULT;
  let ocrHeight = OCR_DEFAULT;
  let previewRender = 0;
  let serverRunning = data.serverState?.running === true;
  let serverDetail = data.serverState?.detail || 'Rust server status unknown';
  /** @type {HTMLElement | null} */
  let asideEl = null;
  /** @type {null | { kind: 'column' | 'panel' | 'preview' | 'ocr', column?: string, origin: number, start: number }} */
  let drag = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let redrawTimer = null;

  function statusClass(status) {
    return STATUS_CLASS[status] || STATUS_CLASS.unknown;
  }

  function blank(value) {
    return value ? value : '—';
  }

  function confidence(value) {
    if (typeof value !== 'number' || Number.isNaN(value)) return '—';
    return value.toFixed(2);
  }

  function fieldValue(field) {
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

  function openRow(href, event) {
    const target = event.target;
    if (target instanceof Element && target.closest('a, button, input, select, textarea')) return;
    goto(href);
  }

  /** @type {string[]} */
  let checked = [];
  /** @type {string[]} */
  let pendingNames = [];
  /** @type {HTMLDialogElement | null} */
  let deleteDialog = null;
  /** @type {HTMLInputElement | null} */
  let selectAllEl = null;

  $: visibleNames = (data.documents || []).map((doc) => doc.filename);
  $: selectedCount = visibleNames.filter((name) => checked.includes(name)).length;
  $: allChecked = visibleNames.length > 0 && selectedCount === visibleNames.length;
  $: someChecked = selectedCount > 0 && !allChecked;
  $: if (selectAllEl) selectAllEl.indeterminate = someChecked;
  $: if (checked.some((name) => !visibleNames.includes(name))) {
    checked = checked.filter((name) => visibleNames.includes(name));
  }

  function toggleVisible() {
    checked = allChecked ? [] : [...visibleNames];
  }

  /** @param {string} filename */
  function toggleOne(filename) {
    checked = checked.includes(filename)
      ? checked.filter((name) => name !== filename)
      : [...checked, filename];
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
      checked = checked.filter((name) => !moved.includes(name));
      await goto(`/?${params.toString()}`, { invalidateAll: true, keepFocus: true });
    } catch {
      moveError = 'Could not move these documents';
    } finally {
      moving = false;
    }
  }

  function closeDelete() {
    pendingNames = [];
    if (deleteDialog?.open) deleteDialog.close();
  }

  /** @param {string} filename */
  function fileStem(filename) {
    return filename.replace(/\.pdf$/i, '');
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

  function applyFit() {
    const nextPanel = readSize(preferredPanel, PANEL_DEFAULT, PANEL_MIN, panelLimit(viewportWidth));
    const height = asideEl?.clientHeight || 0;
    const nextPreview = Math.min(preferredPreview, previewLimit(height, preferredOcr));
    const nextOcr = Math.min(preferredOcr, ocrLimit(height, nextPreview));
    if (nextPanel !== panelWidth) panelWidth = nextPanel;
    if (nextPreview !== previewHeight) previewHeight = nextPreview;
    if (nextOcr !== ocrHeight) ocrHeight = nextOcr;
  }

  function schedulePreviewRedraw() {
    if (redrawTimer) clearTimeout(redrawTimer);
    redrawTimer = setTimeout(() => {
      previewRender += 1;
    }, 180);
  }

  async function refreshServer() {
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
   * @param {{ kind: 'column' | 'panel' | 'preview' | 'ocr', column?: string, origin: number, start: number }} next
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
    const delta = (drag.kind === 'column' || drag.kind === 'panel' ? event.clientX : event.clientY) - drag.origin;
    if (drag.kind === 'column' && drag.column) {
      columnWidths = { ...columnWidths, [drag.column]: resizeColumn(drag.start, delta) };
    } else if (drag.kind === 'panel') {
      panelWidth = resizePanel(drag.start, delta, viewportWidth);
      preferredPanel = panelWidth;
    } else if (drag.kind === 'preview') {
      previewHeight = resizeFromBottom(drag.start, delta, PREVIEW_MIN, previewLimit(asideEl?.clientHeight || 0, ocrHeight));
      preferredPreview = previewHeight;
    } else if (drag.kind === 'ocr') {
      ocrHeight = resizeFromTop(drag.start, delta, OCR_MIN, ocrLimit(asideEl?.clientHeight || 0, previewHeight));
      preferredOcr = ocrHeight;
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
      previewRender += 1;
    }
    if (kind === 'preview') {
      preferredPreview = previewHeight;
      writeStored(STORAGE.preview, previewHeight);
    }
    if (kind === 'ocr') {
      preferredOcr = ocrHeight;
      writeStored(STORAGE.ocr, ocrHeight);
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
      previewRender += 1;
    } else if (kind === 'preview') {
      previewHeight = resizeFromBottom(previewHeight, delta, PREVIEW_MIN, previewLimit(asideEl?.clientHeight || 0, ocrHeight));
      preferredPreview = previewHeight;
      writeStored(STORAGE.preview, previewHeight);
    } else if (kind === 'ocr') {
      ocrHeight = resizeFromTop(ocrHeight, delta, OCR_MIN, ocrLimit(asideEl?.clientHeight || 0, previewHeight));
      preferredOcr = ocrHeight;
      writeStored(STORAGE.ocr, ocrHeight);
    }
  }

  /**
   * @param {'panel' | 'preview' | 'ocr'} kind
   * @param {KeyboardEvent} event
   */
  function onPaneKey(kind, event) {
    const horizontal = kind === 'panel';
    const growLeft = event.key === 'ArrowLeft';
    const shrinkLeft = event.key === 'ArrowRight';
    const growDown = event.key === 'ArrowDown';
    const shrinkDown = event.key === 'ArrowUp';
    if (horizontal && (growLeft || shrinkLeft)) {
      event.preventDefault();
      nudgePane('panel', growLeft ? -16 : 16);
    } else if (!horizontal && (growDown || shrinkDown)) {
      event.preventDefault();
      nudgePane(kind, growDown ? 16 : -16);
    }
  }

  function resetPane(kind) {
    if (kind === 'panel') {
      preferredPanel = PANEL_DEFAULT;
      writeStored(STORAGE.panel, preferredPanel);
      applyFit();
      previewRender += 1;
    } else if (kind === 'preview') {
      preferredPreview = PREVIEW_DEFAULT;
      writeStored(STORAGE.preview, preferredPreview);
      applyFit();
    } else if (kind === 'ocr') {
      preferredOcr = OCR_DEFAULT;
      writeStored(STORAGE.ocr, preferredOcr);
      applyFit();
    }
  }

  $: activeFolder = (data.folders || []).find((folder) => folder.id === data.folder);
  $: navFolders = visibleFolders(data.folders, data.user?.admin);
  $: serverRunning = data.serverState?.running === true;
  $: serverDetail = data.serverState?.detail || 'Rust server status unknown';
  $: approveError = form?.action === 'approve' && form.filename === data.selected?.filename ? form.error : '';
  $: if (layoutReady && !dragging) {
    void asideEl;
    void data.selected;
    void viewportWidth;
    applyFit();
  }

  onMount(() => {
    viewportWidth = window.innerWidth;
    theme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    columnWidths = columnWidthsFrom(readStored(STORAGE.columns));
    preferredPanel = readSize(readStored(STORAGE.panel), PANEL_DEFAULT, PANEL_MIN, PANEL_MAX);
    preferredPreview = readSize(readStored(STORAGE.preview), PREVIEW_DEFAULT, PREVIEW_MIN, 4000);
    preferredOcr = readSize(readStored(STORAGE.ocr), OCR_DEFAULT, OCR_MIN, 4000);
    layoutReady = true;
    applyFit();

    const onResize = () => {
      viewportWidth = window.innerWidth;
      schedulePreviewRedraw();
    };
    window.addEventListener('resize', onResize);
    const serverTimer = setInterval(refreshServer, 15000);
    const onFocus = () => {
      refreshServer();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('focus', onFocus);
      clearInterval(serverTimer);
      if (redrawTimer) clearTimeout(redrawTimer);
      finishDrag();
    };
  });
</script>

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
  style={dragging ? `cursor: ${drag?.kind === 'preview' || drag?.kind === 'ocr' ? 'row-resize' : 'col-resize'}` : ''}
>
  <header
    class="flex shrink-0 items-center justify-between gap-4 border-b border-t-2 border-zinc-200 border-t-sky-500 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900"
  >
    <div class="min-w-0">
      <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="truncate text-lg font-semibold text-zinc-900 dark:text-zinc-50">Review</h1>
    </div>
    <div class="flex items-center gap-3">
      <p class="hidden max-w-md truncate text-xs text-zinc-500 sm:block" title={data.root}>{data.root}</p>
      {#if data.user.admin}
        <a
          href="/users"
          class="rounded border border-zinc-300 px-2.5 py-1 text-xs font-medium text-zinc-700 hover:border-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:text-white"
          data-users-link
        >
          Users
        </a>
      {/if}
      <AdminGate unlocked={data.adminUnlocked} log={data.adminLog} status={data.adminStatus} {form} />
      <button
        class="rounded px-2.5 py-1 text-xs font-medium text-white {serverRunning
          ? 'bg-emerald-600 hover:bg-emerald-500'
          : 'bg-rose-700 hover:bg-rose-600'}"
        type="button"
        data-server-indicator={serverRunning ? 'running' : 'stopped'}
        title="{serverDetail}. Click to check again."
        aria-label="{serverDetail}. Click to check again."
        on:click={refreshServer}
      >
        Server
      </button>
      <div class="flex overflow-hidden rounded border border-zinc-300 dark:border-zinc-700" role="group" aria-label="Color theme">
        <button class="theme-choice" type="button" data-theme="light" aria-pressed={theme === 'light'} on:click={() => setTheme('light')}>
          Light
        </button>
        <button class="theme-choice" type="button" data-theme="dark" aria-pressed={theme === 'dark'} on:click={() => setTheme('dark')}>
          Dark
        </button>
      </div>
    </div>
  </header>

  {#if data.shareMissing}
    <p class="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200">
      Share folder was not found at {data.root}.
    </p>
  {/if}
  {#if data.notice}
    <p
      class="shrink-0 border-b border-emerald-200 bg-emerald-50 px-4 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
      role="status"
    >
      {data.notice}
    </p>
  {/if}
  {#if moveError}
    <p
      class="shrink-0 border-b border-rose-200 bg-rose-50 px-4 py-2 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200"
      role="alert"
      data-move-error
    >
      {moveError}
    </p>
  {/if}

  <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
    <nav
      class="flex shrink-0 flex-col border-b border-zinc-200 bg-white lg:w-56 lg:overflow-auto lg:border-b-0 lg:border-r dark:border-zinc-800 dark:bg-zinc-900"
      aria-label="Folders"
    >
      <div class="px-3 py-3">
        <p class="px-2 pb-2 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Folders</p>
        <ul class="space-y-0.5">
          {#each navFolders as folder}
            <li>
              <a
                href={workspaceHref(folder.id)}
                data-folder={folder.id}
                data-active={folder.id === data.folder ? 'true' : 'false'}
                class="flex items-center justify-between rounded px-2 py-1.5 text-sm {folder.id === data.folder
                  ? 'bg-zinc-200 text-zinc-900 dark:bg-zinc-800 dark:text-white'
                  : 'text-zinc-700 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800/70 dark:hover:text-white'}"
                aria-current={folder.id === data.folder ? 'page' : undefined}
              >
                <span>{folder.id}</span>
                <span class="tabular-nums text-xs text-zinc-500">
                  {#if folder.id === 'templates'}
                    {(data.flows || []).length}
                  {:else}
                    {folder.missing ? '—' : folder.count}
                  {/if}
                </span>
              </a>
            </li>
          {/each}
        </ul>
      </div>

      <div class="mt-auto border-t border-zinc-200 px-3 py-3 dark:border-zinc-800">
        <p class="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Signed in</p>
        <p class="mt-2 text-sm text-zinc-900 dark:text-zinc-100" data-user={data.user.username}>{data.user.username}</p>
        <p class="mt-1 text-xs leading-5 text-zinc-500">{data.user.accessLabel}</p>
        <button
          class="mt-3 rounded border border-zinc-300 px-2.5 py-1 text-xs text-zinc-700 hover:border-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:text-white"
          type="button"
          data-logout
          on:click={logout}
        >
          Log out
        </button>
      </div>
    </nav>

    <main class="min-h-[16rem] min-w-0 flex-1 overflow-auto">
      {#if data.folder === 'templates'}
        <div class="border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
          <h2 class="text-sm font-medium text-zinc-800 dark:text-zinc-200">templates</h2>
        </div>
        {#if (data.flows || []).length === 0}
          <p class="px-4 py-8 text-sm text-zinc-500" data-templates-empty>No templates found.</p>
        {:else}
          <ul class="grid gap-3 p-4 sm:grid-cols-2" data-template-list>
            {#each data.flows as flow}
              <li>
                <a
                  class="block h-full rounded-lg border p-4 {flow.id === data.selectedFlow?.id
                    ? 'border-sky-500 bg-sky-50 dark:border-sky-500 dark:bg-sky-950/40'
                    : 'border-zinc-200 bg-white hover:border-sky-500 dark:border-zinc-700 dark:bg-zinc-900'}"
                  href={templateFlowHref(flow.id)}
                  data-template-card={flow.id}
                  data-selected={flow.id === data.selectedFlow?.id ? 'true' : 'false'}
                  aria-current={flow.id === data.selectedFlow?.id ? 'true' : undefined}
                >
                  <h2 class="text-sm font-semibold text-zinc-900 dark:text-zinc-50">{flow.name}</h2>
                  <p class="mt-1 font-mono text-xs text-zinc-500">{flow.id}</p>
                  <p class="mt-3 text-sm text-zinc-600 dark:text-zinc-300">
                    {flow.keywords.length ? flow.keywords.join(', ') : 'No keywords'}
                  </p>
                  <p class="mt-2 text-xs text-zinc-500">
                    {flow.fieldCount}
                    {flow.fieldCount === 1 ? 'field' : 'fields'}
                    · {flow.destination}
                  </p>
                </a>
              </li>
            {/each}
          </ul>
        {/if}
      {:else}
      <div class="flex items-baseline justify-between gap-3 border-b border-zinc-200 px-4 py-2 dark:border-zinc-800">
        <h2 class="text-sm font-medium text-zinc-800 dark:text-zinc-200">{data.folder}</h2>
        <div class="flex items-center gap-3">
          {#if data.folder === 'review' && selectedCount > 0}
            <button
              class="rounded border border-emerald-300 px-2.5 py-1 text-xs font-medium text-emerald-800 hover:bg-emerald-50 disabled:cursor-wait disabled:opacity-60 dark:border-emerald-900 dark:text-emerald-300 dark:hover:bg-emerald-950"
              type="button"
              data-move-selected
              disabled={moving}
              on:click={moveSelected}
            >
              {moving ? 'Moving…' : 'Move to processed'}
            </button>
          {/if}
          {#if selectedCount > 0}
            <button
              class="rounded border border-rose-300 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950"
              type="button"
              data-delete-selected
              on:click={askDeleteSelected}
            >
              Delete selected
            </button>
          {/if}
          <p class="text-xs tabular-nums text-zinc-500">
          {data.documents.length}
          {data.documents.length === 1 ? 'PDF' : 'PDFs'}
          <span data-selected-count={selectedCount}>
            {#if selectedCount > 0}
              · {selectedCount} selected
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

      <table class="border-collapse text-sm" style="width: {tableWidth(columnWidths)}px; table-layout: fixed">
        <caption class="sr-only">PDFs in {data.folder}</caption>
        <colgroup>
          <col style="width: {SELECT_COLUMN}px" />
          {#each COLUMNS as column}
            <col style="width: {columnWidths[column]}px" />
          {/each}
          <col style="width: {ACTION_COLUMN}px" />
        </colgroup>
        <thead class="sticky top-0 z-10 bg-zinc-200 text-xs text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
          <tr>
            <th class="border border-zinc-300 px-1 py-1.5 text-center font-medium dark:border-zinc-700" scope="col">
              <input
                bind:this={selectAllEl}
                class="h-3.5 w-3.5 accent-sky-600"
                type="checkbox"
                aria-label="Select all visible PDFs"
                data-select-all
                checked={allChecked}
                disabled={data.documents.length === 0}
                on:click|preventDefault={toggleVisible}
              />
            </th>
            {#each COLUMNS as column}
              <th
                class="relative border border-zinc-300 px-2 py-1.5 text-left font-medium dark:border-zinc-700"
                scope="col"
                data-column={column}
                data-col-width={columnWidths[column]}
              >
                <span class="block truncate pr-2">{column}</span>
                <div
                  class="absolute inset-y-0 right-0 z-20 w-2 translate-x-1/2 cursor-col-resize touch-none hover:bg-sky-500 focus-visible:bg-sky-500"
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
            <th class="border border-zinc-300 px-2 py-1.5 text-left font-medium dark:border-zinc-700" scope="col">
              actions
            </th>
          </tr>
        </thead>
        <tbody>
          {#if data.documents.length === 0}
            <tr>
              <td class="border border-zinc-200 px-3 py-8 text-center text-zinc-500 dark:border-zinc-800" colspan={COLUMNS.length + 2}>
                {#if activeFolder?.missing}
                  The {data.folder} folder is not on the share.
                {:else}
                  No PDFs in {data.folder} for {data.user.username}.
                {/if}
              </td>
            </tr>
          {:else}
            {#each data.documents as doc}
              {@const href = workspaceHref(data.folder, doc.filename)}
              {@const selected = data.selected?.filename === doc.filename}
              <tr
                data-doc={doc.filename}
                data-checked={checked.includes(doc.filename) ? 'true' : 'false'}
                aria-selected={selected}
                class="cursor-pointer {selected
                  ? 'bg-sky-100 dark:bg-sky-950/80'
                  : 'odd:bg-white even:bg-zinc-50 hover:bg-zinc-100 dark:odd:bg-zinc-950 dark:even:bg-zinc-900/60 dark:hover:bg-zinc-800/80'}"
                on:click={(event) => openRow(href, event)}
              >
                <td class="border border-zinc-200 px-1 py-1 text-center dark:border-zinc-800" on:click|stopPropagation>
                  <input
                    class="h-3.5 w-3.5 accent-sky-600"
                    type="checkbox"
                    aria-label="Select {doc.filename}"
                    data-select={doc.filename}
                    checked={checked.includes(doc.filename)}
                    on:click|preventDefault={() => toggleOne(doc.filename)}
                  />
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-medium dark:border-zinc-800" title={doc.filename}>
                  <a
                    href={href}
                    class="block truncate text-zinc-900 hover:text-sky-700 dark:text-zinc-100 dark:hover:text-sky-300"
                    on:click|stopPropagation
                  >
                    {doc.filename}
                  </a>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-mono text-xs text-zinc-700 dark:border-zinc-800 dark:text-zinc-300" title={doc.template || ''}>
                  <span class="block truncate">{blank(doc.template)}</span>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 dark:border-zinc-800">
                  <span class="inline-flex max-w-full truncate rounded px-1.5 py-0.5 text-[11px] {statusClass(doc.status)}">{doc.status}</span>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-mono text-xs tabular-nums text-zinc-800 dark:border-zinc-800 dark:text-zinc-200">
                  <span class="block truncate">{blank(doc.staff_id)}</span>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-mono text-xs tabular-nums text-zinc-800 dark:border-zinc-800 dark:text-zinc-200">
                  <span class="block truncate">{blank(doc.doc_id)}</span>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-mono text-xs tabular-nums text-zinc-800 dark:border-zinc-800 dark:text-zinc-200">
                  <span class="block truncate">{blank(doc.swpd)}</span>
                </td>
                <td class="overflow-hidden border border-zinc-200 px-2 py-1 font-mono text-[11px] text-zinc-600 dark:border-zinc-800 dark:text-zinc-400" title={doc.processed_at || ''}>
                  <span class="block truncate">{blank(doc.processed_at)}</span>
                </td>
                <td class="border border-zinc-200 px-2 py-1 text-center dark:border-zinc-800" on:click|stopPropagation>
                  <button
                    class="rounded border border-rose-300 px-2 py-1 text-[11px] font-medium text-rose-700 hover:bg-rose-50 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950"
                    type="button"
                    data-delete={doc.filename}
                    on:click={() => askDelete(doc.filename)}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
      {/if}
    </main>

    <aside
      bind:this={asideEl}
      class="preview-panel relative flex w-full shrink-0 flex-col border-t border-zinc-200 bg-white lg:min-h-0 lg:overflow-auto lg:border-l lg:border-t-0 dark:border-zinc-800 dark:bg-zinc-900"
      style="--panel-w: {panelWidth}px"
      data-panel-width={panelWidth}
    >
      <div
        class="absolute bottom-0 left-0 top-0 z-30 hidden w-1.5 -translate-x-1/2 cursor-col-resize touch-none hover:bg-sky-500 focus-visible:bg-sky-500 lg:block"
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

      {#if data.folder === 'templates'}
        <div class="min-h-0 flex-1 overflow-auto px-4 py-4" data-template-flow>
          {#if data.selectedFlow}
            <h2 class="text-sm font-semibold text-zinc-900 dark:text-zinc-50">{data.selectedFlow.name}</h2>
            <p class="mt-1 font-mono text-xs text-zinc-500">{data.selectedFlow.id}</p>
            <div class="mt-4" data-flow={data.selectedFlow.id}>
              <FlowChart nodes={data.selectedFlow.nodes} label="Flow for {data.selectedFlow.name}" />
            </div>
          {:else}
            <p class="text-sm text-zinc-500">Select a template to see its flow.</p>
          {/if}
        </div>
      {:else if data.selected}
        <div class="shrink-0 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
          <h2 class="truncate text-sm font-semibold text-zinc-900 dark:text-zinc-50" title={data.selected.filename}>{data.selected.filename}</h2>
          <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
            <span class="font-mono text-zinc-700 dark:text-zinc-300">
              {data.selected.template || 'no template'}
              {#if data.selected.template_name}
                · {data.selected.template_name}
              {/if}
            </span>
            <span class="inline-flex rounded px-1.5 py-0.5 text-[11px] {statusClass(data.selected.status)}">{data.selected.status}</span>
          </div>
          <p class="mt-2 text-[11px] leading-5 text-zinc-500">
            {data.selected.source_file}
            {#if data.selected.extraction_method}
              · {data.selected.extraction_method}
            {/if}
            {#if typeof data.selected.overall_confidence === 'number'}
              · confidence {confidence(data.selected.overall_confidence)}
            {/if}
          </p>
        </div>

        <div
          class="flex shrink-0 flex-col overflow-hidden border-b border-zinc-200 dark:border-zinc-800"
          style="height: {previewHeight}px"
          data-preview-pane
          data-preview-height={previewHeight}
        >
          <div class="flex shrink-0 items-center justify-between px-4 pt-3">
            <h3 class="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Preview</h3>
            <a class="text-xs text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300" href={data.selected.pdfUrl} target="_blank" rel="noopener">
              Open PDF
            </a>
          </div>
          <div class="min-h-0 flex-1 overflow-auto px-4 pb-3 pt-2">
            {#if layoutReady}
              {#key `${data.folder}:${data.selected.filename}:${previewRender}`}
                <PdfPreview
                  src={data.selected.pdfUrl}
                  marks={data.selected.fields}
                  extractionMethod={data.selected.extraction_method}
                  ocrBoxes={data.selected.ocr_boxes}
                />
              {/key}
            {:else}
              <p class="px-2 py-6 text-center text-sm text-zinc-500">Rendering PDF…</p>
            {/if}
          </div>
        </div>

        <div
          class="h-2 w-full shrink-0 cursor-row-resize touch-none bg-zinc-200 hover:bg-sky-500 focus-visible:bg-sky-500 dark:bg-zinc-800"
          tabindex="0"
          role="slider"
          aria-orientation="horizontal"
          aria-label="Resize preview window"
          title="Drag to resize. Double-click to reset."
          data-resize="preview"
          aria-valuemin={PREVIEW_MIN}
          aria-valuemax={previewLimit(asideEl?.clientHeight || 0, ocrHeight)}
          aria-valuenow={previewHeight}
          on:pointerdown={(event) => armDrag(event, { kind: 'preview', origin: event.clientY, start: previewHeight })}
          on:dblclick={() => resetPane('preview')}
          on:keydown={(event) => onPaneKey('preview', event)}
        ></div>

        <form
          method="POST"
          action="?/approve"
          class="flex min-h-[9rem] flex-1 flex-col gap-3 overflow-auto px-4 py-3"
          use:enhance={() => {
            submitting = true;
            return async ({ update }) => {
              await update();
              submitting = false;
            };
          }}
        >
          <input type="hidden" name="filename" value={data.selected.filename} />
          <h3 class="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Fields</h3>
          {#if data.selected.fields.length === 0}
            <p class="text-sm text-zinc-500">No sidecar fields.</p>
          {:else}
            {#each data.selected.fields as field}
              <label class="block">
                <span class="mb-1 flex items-center justify-between text-xs text-zinc-500 dark:text-zinc-400">
                  <span>
                    {field.name}
                    {#if field.required}
                      <span class="text-rose-600 dark:text-rose-400" title="Required">*</span>
                    {/if}
                  </span>
                  <span class="font-mono tabular-nums text-zinc-500">{confidence(field.confidence)}</span>
                </span>
                {#if data.folder === 'review'}
                  <input
                    class="w-full rounded border border-zinc-300 bg-white px-2 py-1.5 font-mono text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
                    name="field__{field.name}"
                    value={fieldValue(field)}
                    autocomplete="off"
                    spellcheck="false"
                  />
                {:else}
                  <span class="block truncate rounded border border-zinc-200 bg-zinc-50 px-2 py-1.5 font-mono text-sm text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300">{blank(field.value)}</span>
                {/if}
              </label>
            {/each}
          {/if}

          {#if approveError}
            <p class="rounded border border-rose-200 bg-rose-50 px-2 py-1.5 text-sm text-rose-800 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-200" role="alert">
              {approveError}
            </p>
          {/if}

          {#if data.folder === 'review'}
            <button
              class="rounded bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:cursor-wait disabled:opacity-60"
              type="submit"
              disabled={submitting}
            >
              {submitting ? 'Approving…' : 'Approve'}
            </button>
            <p class="text-xs leading-5 text-zinc-500">
              Saves the edited fields, moves this PDF and its sidecar to processed, and appends the template CSV.
            </p>
          {:else}
            <p class="text-xs leading-5 text-zinc-500">Approve is available for documents in the review folder.</p>
          {/if}
        </form>

        <div
          class="h-2 w-full shrink-0 cursor-row-resize touch-none bg-zinc-200 hover:bg-sky-500 focus-visible:bg-sky-500 dark:bg-zinc-800"
          tabindex="0"
          role="slider"
          aria-orientation="horizontal"
          aria-label="Resize OCR window"
          title="Drag to resize. Double-click to reset."
          data-resize="ocr"
          aria-valuemin={OCR_MIN}
          aria-valuemax={ocrLimit(asideEl?.clientHeight || 0, previewHeight)}
          aria-valuenow={ocrHeight}
          on:pointerdown={(event) => armDrag(event, { kind: 'ocr', origin: event.clientY, start: ocrHeight })}
          on:dblclick={() => resetPane('ocr')}
          on:keydown={(event) => onPaneKey('ocr', event)}
        ></div>

        <div
          class="flex shrink-0 flex-col overflow-hidden"
          style="height: {ocrHeight}px"
          data-ocr-pane
          data-ocr-height={ocrHeight}
        >
          <h3 class="shrink-0 px-4 pt-2 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">OCR</h3>
          <pre class="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-4 pb-3 pt-2 font-mono text-[11px] leading-4 text-zinc-700 dark:text-zinc-300">{data.selected.ocr_preview || 'No OCR text for this document.'}</pre>
        </div>
      {:else}
        <div class="px-4 py-10 text-sm text-zinc-500">
          <p>Select a row to preview the PDF and its sidecar fields.</p>
        </div>
      {/if}
    </aside>
  </div>

  <dialog
    bind:this={deleteDialog}
    class="admin-dialog w-[min(24rem,calc(100%-2rem))] rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
    aria-labelledby="delete-title"
    data-delete-dialog
    on:close={() => (pendingNames = [])}
  >
    <form
      method="POST"
      action="?/deleteDocument"
      use:enhance={() => {
        const many = pendingNames.length > 1;
        return async ({ result, update }) => {
          if (result.type !== 'failure') {
            if (many) checked = [];
            closeDelete();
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
      <h2 id="delete-title" class="text-sm font-semibold">
        {#if pendingNames.length > 1}
          Delete {pendingNames.length} selected PDFs?
        {:else}
          Delete {pendingNames[0] || 'this PDF'}?
        {/if}
      </h2>
      <p class="mt-2 text-sm text-zinc-600 dark:text-zinc-300">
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
          class="rounded border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
          type="button"
          data-delete-cancel
          on:click={closeDelete}
        >
          Cancel
        </button>
        <button
          class="rounded bg-rose-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-600 disabled:opacity-60"
          type="submit"
          data-delete-confirm
          disabled={pendingNames.length === 0}
        >
          Delete
        </button>
      </div>
    </form>
  </dialog>
</div>
{/if}
