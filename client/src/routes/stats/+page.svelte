<script>
  export let data;

  function rateText(rate) {
    if (rate == null) return '—';
    return `${Math.round(rate * 100)}%`;
  }
</script>

<svelte:head>
  <title>TM-Scan · Stats</title>
</svelte:head>

<div class="border-t-2 border-t-sky-500">
  <div class="mx-auto min-h-screen max-w-5xl space-y-6 px-4 py-6" data-stats-page>
    <header class="flex items-center justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-zinc-800">
      <div>
        <p class="type-eyebrow text-sky-700 dark:text-sky-400">TM-Scan</p>
        <h1 class="type-page-title text-zinc-900 dark:text-zinc-50">Stats</h1>
      </div>
      <a class="inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300" href="/">
        <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M10 3.5L5.5 8L10 12.5" />
        </svg>
        <span>Back to review</span>
      </a>
    </header>

    {#if data.unavailable}
      <p class="type-prose text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-stats-unavailable>
        {data.message}
      </p>
    {:else}
      {#if data.noGrants}
        <p class="text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-stats-no-grants>
          No templates are assigned to this account.
        </p>
      {/if}

      <section class="space-y-3" data-stats-processed>
        <h2 class="type-section-title">Processed</h2>
        <div class="grid gap-3 sm:grid-cols-3">
          {#each data.processed as item}
            <article class="rounded-lg border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900" data-stats-count={item.id}>
              <p class="text-xs text-zinc-500 dark:text-zinc-400">{item.label}</p>
              <p class="mt-1 text-2xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-50">{item.count}</p>
            </article>
          {/each}
        </div>
      </section>

      <section class="space-y-3" data-stats-queues>
        <h2 class="type-section-title">Queues</h2>
        <div class="grid gap-3 sm:grid-cols-4">
          {#each data.queues as item}
            <article class="rounded-lg border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900" data-stats-queue={item.id}>
              <p class="text-xs text-zinc-500 dark:text-zinc-400">{item.label}</p>
              <p class="mt-1 text-2xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-50">{item.count}</p>
            </article>
          {/each}
        </div>
      </section>

      <section class="space-y-3" data-stats-mix>
        <div>
          <h2 class="type-section-title">Template mix</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">Documents with a processed time in the last 30 days.</p>
        </div>
        {#if data.pie.length === 0}
          <p class="text-sm text-zinc-600 dark:text-zinc-300" data-stats-mix-empty>No processed documents in the last 30 days.</p>
        {:else}
          <div class="flex flex-col gap-4 rounded-lg border border-zinc-200 bg-white p-3 shadow-sm sm:flex-row sm:items-center dark:border-zinc-800 dark:bg-zinc-900">
            <svg viewBox="0 0 100 100" class="h-40 w-40 shrink-0" role="img" aria-label="Template mix for the last 30 days">
              {#each data.pie as slice}
                {#if slice.circle}
                  <circle cx="50" cy="50" r="42" fill={slice.color} />
                {:else}
                  <path d={slice.d} fill={slice.color} />
                {/if}
              {/each}
            </svg>
            <ul class="min-w-0 flex-1 space-y-2">
              {#each data.pie as slice}
                <li class="flex items-center justify-between gap-3 text-sm text-zinc-800 dark:text-zinc-100">
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="h-2.5 w-2.5 shrink-0 rounded-full" style={`background:${slice.color}`}></span>
                    <span class="truncate">{slice.label}</span>
                  </span>
                  <span class="shrink-0 tabular-nums text-zinc-600 dark:text-zinc-300">{slice.count} · {Math.round(slice.fraction * 100)}%</span>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </section>

      <section class="space-y-3" data-stats-duration>
        <div>
          <h2 class="type-section-title">Processing time</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">From intake to processed, for documents processed in the last 30 days.</p>
        </div>
        <div class="space-y-2 rounded-lg border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          {#each data.durations as bucket}
            <div class="grid grid-cols-[7.5rem_1fr_2.5rem] items-center gap-3 text-xs" data-stats-bucket={bucket.id}>
              <span class="text-zinc-600 dark:text-zinc-300">{bucket.label}</span>
              <span class="h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
                <span class="block h-full rounded-full bg-sky-600" style={`width:${bucket.percent}%`}></span>
              </span>
              <span class="text-right tabular-nums text-zinc-800 dark:text-zinc-100">{bucket.count}</span>
            </div>
          {/each}
        </div>
      </section>

      <section class="space-y-3" data-stats-templates>
        <div>
          <h2 class="type-section-title">By template</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">Success counts processed and archived documents. A dash means nothing has finished or failed yet.</p>
        </div>
        <div class="overflow-x-auto rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <table class="w-full min-w-[36rem] text-left text-sm">
            <thead class="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              <tr>
                <th class="px-3 py-2 font-medium">Template</th>
                <th class="px-3 py-2 font-medium">Success</th>
                <th class="px-3 py-2 font-medium">Exceptions</th>
                <th class="px-3 py-2 font-medium">Success rate</th>
                <th class="px-3 py-2 font-medium">Exception rate</th>
              </tr>
            </thead>
            <tbody>
              {#if data.templates.length === 0}
                <tr>
                  <td class="px-3 py-3 text-zinc-500 dark:text-zinc-400" colspan="5">No documents yet.</td>
                </tr>
              {:else}
                {#each data.templates as item}
                  <tr class="border-b border-zinc-100 last:border-0 dark:border-zinc-800" data-stats-template={item.label}>
                    <td class="px-3 py-2 text-zinc-900 dark:text-zinc-50">{item.label}</td>
                    <td class="px-3 py-2 tabular-nums">{item.success}</td>
                    <td class="px-3 py-2 tabular-nums">{item.exceptions}</td>
                    <td class="px-3 py-2 tabular-nums">{rateText(item.successRate)}</td>
                    <td class="px-3 py-2 tabular-nums">{rateText(item.exceptionRate)}</td>
                  </tr>
                {/each}
              {/if}
            </tbody>
          </table>
        </div>
      </section>
    {/if}
  </div>
</div>
