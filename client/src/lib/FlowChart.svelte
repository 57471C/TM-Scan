<script>
  /** @type {{ kind: string, title: string, field?: string, lines: { label: string, value: string }[], columns?: { header: string, value: string }[] }[]} */
  export let nodes = [];
  /** @type {string} */
  export let label = 'Template flow';
</script>

<div class="mx-auto flex w-full max-w-xl flex-col items-center" role="list" aria-label={label} data-flow-nodes>
  {#each nodes as node, index}
    <article
      class="w-full rounded-lg border border-sky-300 bg-sky-100 p-4 text-zinc-900 shadow-sm dark:border-sky-700 dark:bg-sky-950 dark:text-zinc-100"
      role="listitem"
      data-node={node.kind}
      data-node-title={node.title}
      data-field={node.field}
    >
      <p class="text-[11px] font-medium uppercase tracking-[0.14em] text-sky-700 dark:text-sky-400">{node.kind}</p>
      <h2 class="mt-1 text-sm font-semibold">{node.title}</h2>
      <dl class="mt-3 space-y-1.5">
        {#each node.lines as line}
          <div class="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-2 text-sm" data-line={line.label}>
            <dt class="text-zinc-600 dark:text-zinc-400">{line.label}</dt>
            <dd class="break-all font-mono text-xs leading-5 text-zinc-800 dark:text-zinc-200">{line.value}</dd>
          </div>
        {/each}
      </dl>
      {#if node.columns && node.columns.length}
        <table class="mt-3 w-full border-collapse text-xs" data-csv-columns>
          <thead>
            <tr class="text-left text-zinc-600 dark:text-zinc-400">
              <th class="border-b border-sky-200 py-1 pr-2 font-medium dark:border-sky-800" scope="col">Header</th>
              <th class="border-b border-sky-200 py-1 font-medium dark:border-sky-800" scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {#each node.columns as column}
              <tr data-csv-column={column.header}>
                <th class="py-1 pr-2 text-left font-medium text-zinc-800 dark:text-zinc-200" scope="row">{column.header}</th>
                <td class="break-all py-1 font-mono text-zinc-700 dark:text-zinc-300">{column.value}</td>
              </tr>
            {/each}
          </tbody>
        </table>
      {/if}
    </article>
    {#if index < nodes.length - 1}
      <div class="flex flex-col items-center" aria-hidden="true" data-arrow>
        <div class="h-5 w-px bg-zinc-400 dark:bg-zinc-500"></div>
        <div class="h-0 w-0 border-x-[7px] border-t-8 border-x-transparent border-t-zinc-400 dark:border-t-zinc-500"></div>
      </div>
    {/if}
  {/each}
</div>
