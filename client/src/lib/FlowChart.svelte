<script>
  /** @type {{ kind: string, title: string, field?: string, lines: { label: string, value: string }[], columns?: { header: string, value: string }[] }[]} */
  export let nodes = [];
  /** @type {string} */
  export let label = 'Template flow';
</script>

<div class="mx-auto flex w-full max-w-xl flex-col items-center" role="list" aria-label={label} data-flow-nodes>
  {#each nodes as node, index}
    <article
      class="w-full rounded-xl border border-zinc-200 bg-white p-4 text-zinc-900 shadow-sm dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-100"
      role="listitem"
      data-node={node.kind}
      data-node-title={node.title}
      data-field={node.field}
    >
      <p class="type-eyebrow inline-block rounded-full bg-sky-500/10 px-2 py-0.5 text-sky-700 dark:bg-sky-400/10 dark:text-sky-300">{node.kind}</p>
      <h2 class="type-card-title mt-1">{node.title}</h2>
      <dl class="mt-3 space-y-1.5">
        {#each node.lines as line}
          <div class="grid grid-cols-1 gap-0.5 text-sm sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-2" data-line={line.label}>
            <dt class="text-xs font-medium text-zinc-600 dark:text-zinc-400">{line.label}</dt>
            <dd class="type-data break-all text-zinc-900 dark:text-zinc-100">{line.value}</dd>
          </div>
        {/each}
      </dl>
      {#if node.columns && node.columns.length}
        <table class="mt-3 w-full border-collapse text-xs" data-metadata-fields>
          <thead>
            <tr class="type-table-head text-left text-zinc-600 dark:text-zinc-400">
              <th class="border-b border-zinc-200 py-1 pr-2 font-semibold dark:border-zinc-800" scope="col">Field</th>
              <th class="border-b border-zinc-200 py-1 font-semibold dark:border-zinc-800" scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {#each node.columns as column}
              <tr data-metadata-field={column.header}>
                <th class="py-1 pr-2 text-left font-medium text-zinc-900 dark:text-zinc-100" scope="row">{column.header}</th>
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
