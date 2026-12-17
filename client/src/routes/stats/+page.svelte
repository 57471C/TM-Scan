<script>
  import { onMount } from 'svelte';
  import { DURATION_BUCKETS, durationPlot } from '$lib/metrics.js';
  import { STATS_REFRESH_MS, statsRefreshDelay, statsUpdatedLabel } from '$lib/statsRefresh.js';

  export let data;

  let view = data;
  let refreshOk = !data.unavailable;
  let updatedAt = 0;
  let shownAt = 0;
  let mounted = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let clock;
  let refreshing = false;
  let shownRate = data.perMinute || 0;
  let rateTarget = shownRate;
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let rateTimer;

  $: plot = durationPlot(view.points || [], Date.parse(view.generatedAt) || 0);
  $: followRate(view.perMinute || 0);
  $: ageLabel = statsUpdatedLabel(updatedAt, shownAt);
  $: colors = Object.fromEntries(DURATION_BUCKETS.map((bucket) => [bucket.id, bucket.color]));

  function followRate(next) {
    const value = Number.isFinite(next) ? next : 0;
    rateTarget = value;
    clearInterval(rateTimer);
    if (typeof window === 'undefined' || shownRate >= value) {
      shownRate = value;
      return;
    }
    rateTimer = setInterval(() => {
      shownRate += 1;
      if (shownRate >= rateTarget) {
        shownRate = rateTarget;
        clearInterval(rateTimer);
      }
    }, 45);
  }

  function rateText(rate) {
    if (rate == null) return '—';
    return `${Math.round(rate * 100)}%`;
  }

  function arm() {
    clearTimeout(timer);
    const delay = statsRefreshDelay({
      ok: refreshOk && !view.unavailable,
      visible: document.visibilityState !== 'hidden',
      updatedAt,
      now: Date.now(),
      interval: STATS_REFRESH_MS
    });
    if (delay == null) return;
    timer = setTimeout(refresh, delay);
  }

  async function refresh() {
    if (refreshing || !refreshOk || document.visibilityState === 'hidden') return;
    refreshing = true;
    try {
      const response = await fetch('/api/stats', { headers: { accept: 'application/json' }, cache: 'no-store' });
      if (!response.ok) {
        refreshOk = false;
        return;
      }
      const next = await response.json();
      if (!next || next.unavailable || !Array.isArray(next.processed) || !Array.isArray(next.points)) {
        if (next?.unavailable) view = next;
        refreshOk = false;
        return;
      }
      view = next;
      updatedAt = Date.now();
      arm();
    } catch {
      refreshOk = false;
    } finally {
      refreshing = false;
    }
  }

  onMount(() => {
    mounted = true;
    updatedAt = Date.now();
    shownAt = updatedAt;
    refreshOk = !view.unavailable;
    clock = setInterval(() => {
      shownAt = Date.now();
    }, 1000);
    document.addEventListener('visibilitychange', arm);
    arm();
    return () => {
      clearTimeout(timer);
      clearInterval(clock);
      clearInterval(rateTimer);
      document.removeEventListener('visibilitychange', arm);
    };
  });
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
        {#if mounted && !view.unavailable}
          <p class="mt-1 text-xs tabular-nums text-zinc-500 dark:text-zinc-400" data-stats-updated>{ageLabel}</p>
        {/if}
      </div>
      <a class="inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300" href="/">
        <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M10 3.5L5.5 8L10 12.5" />
        </svg>
        <span>Back to review</span>
      </a>
    </header>

    {#if view.unavailable}
      <p class="type-prose text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-stats-unavailable>
        {view.message}
      </p>
    {:else}
      {#if view.noGrants}
        <p class="text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-stats-no-grants>
          No templates are assigned to this account.
        </p>
      {/if}

      <section class="space-y-3" data-stats-processed>
        <h2 class="type-section-title">Processed</h2>
        <div class="grid gap-3 sm:grid-cols-3">
          {#each view.processed as item}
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
          {#each view.queues as item}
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
        {#if view.pie.length === 0}
          <p class="text-sm text-zinc-600 dark:text-zinc-300" data-stats-mix-empty>No processed documents in the last 30 days.</p>
        {:else}
          <div class="flex flex-col gap-4 rounded-lg border border-zinc-200 bg-white p-3 shadow-sm sm:flex-row sm:items-center dark:border-zinc-800 dark:bg-zinc-900">
            <svg viewBox="0 0 100 100" class="h-40 w-40 shrink-0" role="img" aria-label="Template mix for the last 30 days">
              {#each view.pie as slice}
                {#if slice.circle}
                  <circle cx="50" cy="50" r="42" fill={slice.color} />
                {:else}
                  <path d={slice.d} fill={slice.color} />
                {/if}
              {/each}
            </svg>
            <ul class="min-w-0 flex-1 space-y-2">
              {#each view.pie as slice}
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
          <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 class="type-section-title">Processing time</h2>
            <p class="text-sm font-semibold tabular-nums text-zinc-900 dark:text-zinc-50" data-stats-rate>{shownRate} docs/min</p>
          </div>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">From intake to processed, for documents processed in the last 30 days.</p>
        </div>
        <div class="rounded-lg border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          {#if plot.dots.length === 0}
            <p class="text-sm text-zinc-600 dark:text-zinc-300" data-stats-duration-empty>No processing times in the last 30 days.</p>
          {:else}
            <svg
              viewBox={`0 0 ${plot.width} ${plot.height}`}
              class="h-auto w-full"
              role="img"
              aria-label="Processing time for the last 30 days"
              data-stats-duration-plot
            >
              {#each plot.yTicks as tick}
                <line
                  x1={plot.left}
                  x2={plot.left + plot.plotWidth}
                  y1={tick.y}
                  y2={tick.y}
                  stroke="currentColor"
                  class="text-zinc-200 dark:text-zinc-700"
                />
                <text
                  x={plot.left - 8}
                  y={tick.y + 3}
                  text-anchor="end"
                  class="fill-zinc-500 text-[11px] dark:fill-zinc-400"
                >{tick.label}</text>
              {/each}
              {#each plot.dots as dot}
                <circle cx={dot.x} cy={dot.y} r="2.24" fill={dot.color} fill-opacity="0.9">
                  <title>{dot.title}</title>
                </circle>
              {/each}
              {#each plot.xTicks as tick}
                <text
                  x={tick.x}
                  y={plot.height - 8}
                  text-anchor={tick.anchor}
                  class="fill-zinc-500 text-[11px] dark:fill-zinc-400"
                >{tick.label}</text>
              {/each}
            </svg>
          {/if}
          <ul class="mt-3 flex flex-wrap gap-x-4 gap-y-2">
            {#each view.durations as bucket}
              <li class="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-200" data-stats-bucket={bucket.id}>
                <span class="h-2.5 w-2.5 shrink-0 rounded-full" style={`background:${colors[bucket.id]}`}></span>
                <span>{bucket.label}</span>
                <span class="tabular-nums text-zinc-500 dark:text-zinc-400">{bucket.count}</span>
              </li>
            {/each}
          </ul>
        </div>
      </section>

      <section class="space-y-3" data-stats-templates>
        <div>
          <h2 class="type-section-title">By template</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">Success counts processed and archived documents. Review counts partial matches sent to review, including ones later approved. A dash means nothing has finished or failed yet.</p>
        </div>
        <div class="overflow-x-auto rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <table class="w-full min-w-[42rem] text-left text-sm">
            <thead class="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
              <tr>
                <th class="px-3 py-2 font-medium">Template</th>
                <th class="px-3 py-2 font-medium">Success</th>
                <th class="px-3 py-2 font-medium">Review</th>
                <th class="px-3 py-2 font-medium">Exceptions</th>
                <th class="px-3 py-2 font-medium">Success rate</th>
                <th class="px-3 py-2 font-medium">Exception rate</th>
              </tr>
            </thead>
            <tbody>
              {#if view.templates.length === 0}
                <tr>
                  <td class="px-3 py-3 text-zinc-500 dark:text-zinc-400" colspan="6">No documents yet.</td>
                </tr>
              {:else}
                {#each view.templates as item}
                  <tr class="border-b border-zinc-100 last:border-0 dark:border-zinc-800" data-stats-template={item.label}>
                    <td class="px-3 py-2 text-zinc-900 dark:text-zinc-50">{item.label}</td>
                    <td class="px-3 py-2 tabular-nums">{item.success}</td>
                    <td class="px-3 py-2 tabular-nums" data-stats-review>{item.review}</td>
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
