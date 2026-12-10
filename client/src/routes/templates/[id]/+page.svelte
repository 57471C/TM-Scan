<script>
  import FlowChart from '$lib/FlowChart.svelte';

  /** @type {import('./$types').PageData} */
  export let data;
</script>

<svelte:head>
  <title>TM-Scan · {data.flow ? data.flow.name : 'Template'}</title>
</svelte:head>

<div class="mx-auto min-h-screen max-w-3xl px-4 py-6">
  <header class="flex items-center justify-between gap-3">
    <div class="min-w-0">
      <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="truncate text-lg font-semibold text-zinc-900 dark:text-zinc-50">
        {data.flow ? data.flow.name : 'Template'}
      </h1>
      {#if data.flow}
        <p class="mt-1 font-mono text-xs text-zinc-500">{data.flow.id}</p>
      {/if}
    </div>
    <a class="shrink-0 text-sm text-sky-700 hover:text-sky-600 dark:text-sky-400" href="/templates">All templates</a>
  </header>

  {#if data.forbidden}
    <p class="mt-8 text-sm text-zinc-600 dark:text-zinc-300" data-templates-forbidden>
      Template flows are only available to accounts with all templates.
    </p>
  {:else if data.flow}
    <div class="mt-8" data-flow={data.flow.id}>
      <FlowChart nodes={data.flow.nodes} label="Flow for {data.flow.name}" />
    </div>
  {/if}
</div>
