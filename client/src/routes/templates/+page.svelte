<script>
  /** @type {import('./$types').PageData} */
  export let data;
</script>

<svelte:head>
  <title>TM-Scan · Templates</title>
</svelte:head>

<div class="mx-auto min-h-screen max-w-5xl px-4 py-6">
  <header class="flex items-center justify-between gap-3">
    <div>
      <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Templates</h1>
    </div>
    <a class="text-sm text-sky-700 hover:text-sky-600 dark:text-sky-400" href="/">Back to review</a>
  </header>

  {#if data.forbidden}
    <p class="mt-8 text-sm text-zinc-600 dark:text-zinc-300" data-templates-forbidden>
      Template flows are only available to accounts with all templates.
    </p>
  {:else if data.flows.length === 0}
    <p class="mt-8 text-sm text-zinc-500" data-templates-empty>No templates found.</p>
  {:else}
    <ul class="mt-6 grid gap-3 sm:grid-cols-2" data-template-list>
      {#each data.flows as flow}
        <li>
          <a
            class="block h-full rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 hover:border-sky-500 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
            href="/templates/{encodeURIComponent(flow.id)}"
            data-template-card={flow.id}
          >
            <h2 class="text-sm font-semibold">{flow.name}</h2>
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
</div>
