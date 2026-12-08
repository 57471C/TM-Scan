<script>
  import { enhance } from '$app/forms';
  import { goto } from '$app/navigation';
  import { workspaceHref } from '$lib/access.js';
  import PdfPreview from '$lib/PdfPreview.svelte';

  /** @type {import('./$types').PageData} */
  export let data;
  /** @type {import('./$types').ActionData} */
  export let form = null;

  const COLUMNS = ['filename', 'template', 'status', 'staff_id', 'doc_id', 'swpd', 'processed_at'];

  const STATUS_CLASS = {
    matched: 'bg-emerald-950 text-emerald-300 ring-1 ring-emerald-800',
    approved: 'bg-sky-950 text-sky-300 ring-1 ring-sky-800',
    matched_incomplete: 'bg-amber-950 text-amber-200 ring-1 ring-amber-800',
    unmatched: 'bg-rose-950 text-rose-300 ring-1 ring-rose-800',
    'no sidecar': 'bg-zinc-800 text-zinc-400 ring-1 ring-zinc-700',
    'invalid sidecar': 'bg-rose-950 text-rose-300 ring-1 ring-rose-800',
    'unreadable sidecar': 'bg-rose-950 text-rose-300 ring-1 ring-rose-800',
    unknown: 'bg-zinc-800 text-zinc-300 ring-1 ring-zinc-700'
  };

  let submitting = false;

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

  $: activeFolder = data.folders.find((folder) => folder.id === data.folder);
  $: approveError =
    form?.action === 'approve' && form.filename === data.selected?.filename ? form.error : '';
</script>

<svelte:head>
  <title>TM-Scan · {data.folder}</title>
</svelte:head>

<div class="flex min-h-screen flex-col lg:h-screen lg:overflow-hidden">
  <header class="flex shrink-0 items-center justify-between gap-4 border-b border-t-2 border-zinc-800 border-t-sky-500 bg-zinc-900 px-4 py-3">
    <div class="min-w-0">
      <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-400">TM-Scan</p>
      <h1 class="truncate text-lg font-semibold text-zinc-50">Review</h1>
    </div>
    <p class="hidden max-w-md truncate text-xs text-zinc-500 sm:block" title={data.root}>{data.root}</p>
  </header>

  {#if data.shareMissing}
    <p class="shrink-0 border-b border-rose-900 bg-rose-950 px-4 py-2 text-sm text-rose-200">
      Share folder was not found at {data.root}.
    </p>
  {/if}
  {#if data.notice}
    <p class="shrink-0 border-b border-emerald-900 bg-emerald-950 px-4 py-2 text-sm text-emerald-200" role="status">
      {data.notice}
    </p>
  {/if}

  <div class="flex min-h-0 flex-1 flex-col lg:flex-row">
    <nav class="flex shrink-0 flex-col border-b border-zinc-800 bg-zinc-900 lg:w-56 lg:overflow-auto lg:border-b-0 lg:border-r" aria-label="Folders">
      <div class="px-3 py-3">
        <p class="px-2 pb-2 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Folders</p>
        <ul class="space-y-0.5">
          {#each data.folders as folder}
            <li>
              <a
                href={workspaceHref(folder.id)}
                data-folder={folder.id}
                data-active={folder.id === data.folder ? 'true' : 'false'}
                class="flex items-center justify-between rounded px-2 py-1.5 text-sm {folder.id === data.folder
                  ? 'bg-zinc-800 text-white'
                  : 'text-zinc-300 hover:bg-zinc-800/70 hover:text-white'}"
                aria-current={folder.id === data.folder ? 'page' : undefined}
              >
                <span>{folder.id}</span>
                <span class="tabular-nums text-xs text-zinc-500">{folder.missing ? '—' : folder.count}</span>
              </a>
            </li>
          {/each}
        </ul>
      </div>

      <form method="POST" action="?/switchUser" class="mt-auto border-t border-zinc-800 px-3 py-3">
        <input type="hidden" name="folder" value={data.folder} />
        <input type="hidden" name="doc" value={data.selected?.filename || ''} />
        <label class="block text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500" for="user">User</label>
        <div class="mt-2 flex gap-2">
          <select
            id="user"
            name="username"
            class="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 text-sm text-zinc-100 outline-none focus:border-sky-500"
            on:change={(event) => event.currentTarget.form?.requestSubmit()}
          >
            {#each data.usernames as name}
              <option value={name} selected={name === data.user.username}>{name}</option>
            {/each}
          </select>
          <button
            class="rounded border border-zinc-700 px-2 py-1.5 text-xs text-zinc-300 hover:border-zinc-500 hover:text-white"
            type="submit"
          >
            Apply
          </button>
        </div>
        <p class="mt-2 text-xs leading-5 text-zinc-500" data-user={data.user.username}>{data.user.accessLabel}</p>
        {#if form?.action === 'switchUser' && form.error}
          <p class="mt-2 text-xs text-rose-300">{form.error}</p>
        {/if}
      </form>
    </nav>

    <main class="min-h-[16rem] min-w-0 flex-1 overflow-auto">
      <div class="flex items-baseline justify-between gap-3 border-b border-zinc-800 px-4 py-2">
        <h2 class="text-sm font-medium text-zinc-200">{data.folder}</h2>
        <p class="text-xs tabular-nums text-zinc-500">
          {data.documents.length}
          {data.documents.length === 1 ? 'PDF' : 'PDFs'}
          {#if activeFolder?.missing}
            · folder missing
          {:else if activeFolder?.error}
            · {activeFolder.error}
          {/if}
        </p>
      </div>

      <table class="w-full border-collapse text-sm">
        <caption class="sr-only">PDFs in {data.folder}</caption>
        <thead class="sticky top-0 z-10 bg-zinc-800 text-xs text-zinc-400">
          <tr>
            {#each COLUMNS as column}
              <th class="border border-zinc-700 px-2 py-1.5 text-left font-medium" scope="col">{column}</th>
            {/each}
          </tr>
        </thead>
        <tbody>
          {#if data.documents.length === 0}
            <tr>
              <td class="border border-zinc-800 px-3 py-8 text-center text-zinc-500" colspan={COLUMNS.length}>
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
                aria-selected={selected}
                class="cursor-pointer {selected ? 'bg-sky-950/80' : 'odd:bg-zinc-950 even:bg-zinc-900/60 hover:bg-zinc-800/80'}"
                on:click={(event) => openRow(href, event)}
              >
                <td class="max-w-[18rem] border border-zinc-800 px-2 py-1 font-medium" title={doc.filename}>
                  <a href={href} class="block truncate text-zinc-100 hover:text-sky-300" on:click|stopPropagation>
                    {doc.filename}
                  </a>
                </td>
                <td class="border border-zinc-800 px-2 py-1 font-mono text-xs text-zinc-300">{blank(doc.template)}</td>
                <td class="border border-zinc-800 px-2 py-1">
                  <span class="inline-flex rounded px-1.5 py-0.5 text-[11px] {statusClass(doc.status)}">{doc.status}</span>
                </td>
                <td class="border border-zinc-800 px-2 py-1 font-mono text-xs tabular-nums text-zinc-200">{blank(doc.staff_id)}</td>
                <td class="border border-zinc-800 px-2 py-1 font-mono text-xs tabular-nums text-zinc-200">{blank(doc.doc_id)}</td>
                <td class="border border-zinc-800 px-2 py-1 font-mono text-xs tabular-nums text-zinc-200">{blank(doc.swpd)}</td>
                <td class="whitespace-nowrap border border-zinc-800 px-2 py-1 font-mono text-[11px] text-zinc-400">{blank(doc.processed_at)}</td>
              </tr>
            {/each}
          {/if}
        </tbody>
      </table>
    </main>

    <aside class="flex w-full shrink-0 flex-col border-t border-zinc-800 bg-zinc-900 lg:min-h-0 lg:w-[30rem] lg:overflow-hidden lg:border-l lg:border-t-0">
      {#if data.selected}
        <div class="shrink-0 border-b border-zinc-800 px-4 py-3">
          <h2 class="truncate text-sm font-semibold text-zinc-50" title={data.selected.filename}>{data.selected.filename}</h2>
          <div class="mt-2 flex flex-wrap items-center gap-2 text-xs text-zinc-400">
            <span class="font-mono text-zinc-300">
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

        <div class="min-h-0 flex-1 overflow-auto border-b border-zinc-800 px-4 py-3">
          <div class="mb-2 flex items-center justify-between">
            <h3 class="text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Preview</h3>
            <a class="text-xs text-sky-400 hover:text-sky-300" href={data.selected.pdfUrl} target="_blank" rel="noopener">
              Open PDF
            </a>
          </div>
          {#key data.folder + data.selected.filename}
            <PdfPreview src={data.selected.pdfUrl} />
          {/key}
        </div>

        <form
          method="POST"
          action="?/approve"
          class="flex max-h-[50vh] shrink-0 flex-col gap-3 overflow-auto px-4 py-3 lg:max-h-[48%]"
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
                <span class="mb-1 flex items-center justify-between text-xs text-zinc-400">
                  <span>
                    {field.name}
                    {#if field.required}
                      <span class="text-rose-400" title="Required">*</span>
                    {/if}
                  </span>
                  <span class="font-mono tabular-nums text-zinc-500">{confidence(field.confidence)}</span>
                </span>
                {#if data.folder === 'review'}
                  <input
                    class="w-full rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 font-mono text-sm text-zinc-100 outline-none focus:border-sky-500"
                    name="field__{field.name}"
                    value={fieldValue(field)}
                    autocomplete="off"
                    spellcheck="false"
                  />
                {:else}
                  <span class="block rounded border border-zinc-800 bg-zinc-950 px-2 py-1.5 font-mono text-sm text-zinc-300">{blank(field.value)}</span>
                {/if}
              </label>
            {/each}
          {/if}

          {#if data.selected.ocr_preview}
            <details class="rounded border border-zinc-800 px-2 py-1.5">
              <summary class="cursor-pointer text-xs text-zinc-400">OCR preview</summary>
              <pre class="mt-2 max-h-40 overflow-auto whitespace-pre-wrap font-mono text-[11px] leading-4 text-zinc-400">{data.selected.ocr_preview}</pre>
            </details>
          {/if}

          {#if approveError}
            <p class="rounded border border-rose-900 bg-rose-950 px-2 py-1.5 text-sm text-rose-200" role="alert">{approveError}</p>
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
      {:else}
        <div class="px-4 py-10 text-sm text-zinc-500">
          <p>Select a row to preview the PDF and its sidecar fields.</p>
        </div>
      {/if}
    </aside>
  </div>
</div>
