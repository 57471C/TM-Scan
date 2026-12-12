<script>
  import { enhance } from '$app/forms';

  /** @type {import('./$types').PageData} */
  export let data;
  /** @type {import('./$types').ActionData} */
  export let form = null;

  const services = [
    {
      label: 'Rust server',
      detail: 'Scan watcher. Build runs cargo build --release.',
      ops: [
        { id: 'stop-server', label: 'Stop' },
        { id: 'build-server', label: 'Build' },
        { id: 'restart-server', label: 'Restart' }
      ]
    },
    {
      label: 'Vite client',
      detail: 'Review app. Restart runs npm run dev -- --host on port 5173.',
      ops: [
        { id: 'stop-client', label: 'Stop' },
        { id: 'build-client', label: 'Build' },
        { id: 'restart-client', label: 'Restart' }
      ]
    }
  ];

  let pending = '';
  let saving = false;

  $: unlockError = form?.action === 'unlockAdmin' ? form.error : '';
  $: actionResult = form?.action === 'adminControl' ? form : null;
  $: swpMessage = form?.action === 'saveSwp' ? (form.ok ? 'Saved SWP API settings.' : form.error || 'Could not save') : '';
  $: swpMessageBad = form?.action === 'saveSwp' && !form.ok;
  $: baseUrl = form?.action === 'saveSwp' && form.ok !== true && typeof form.baseUrl === 'string' ? form.baseUrl : data.swp?.baseUrl || '';
  $: docEndpoint =
    form?.action === 'saveSwp' && form.ok !== true && typeof form.docEndpoint === 'string'
      ? form.docEndpoint
      : data.swp?.docEndpoint || '';
  $: staffEndpoint =
    form?.action === 'saveSwp' && form.ok !== true && typeof form.staffEndpoint === 'string'
      ? form.staffEndpoint
      : data.swp?.staffEndpoint || '';

  function track(op) {
    pending = op;
    return async ({ update }) => {
      await update();
      pending = '';
    };
  }
</script>

<svelte:head>
  <title>TM-Scan · Settings</title>
</svelte:head>

<div class="border-t-2 border-t-sky-500">
  <div class="mx-auto min-h-screen max-w-5xl space-y-6 px-4 py-6" data-settings-page>
    <header class="flex items-center justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-zinc-800">
      <div>
        <p class="type-eyebrow text-sky-700 dark:text-sky-400">TM-Scan</p>
        <h1 class="type-page-title text-zinc-900 dark:text-zinc-50">Settings</h1>
      </div>
      <a class="inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300" href="/">
        <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
          <path stroke-linecap="round" stroke-linejoin="round" d="M10 3.5L5.5 8L10 12.5" />
        </svg>
        <span>Back to review</span>
      </a>
    </header>

    {#if data.forbidden}
      <p class="type-prose mt-8 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-settings-forbidden>
        Settings are only available to accounts with all templates.
      </p>
    {:else if !data.unlocked}
      <form
        class="max-w-md space-y-4 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
        method="POST"
        action="?/unlockAdmin"
        data-settings-unlock
        use:enhance
      >
        <h2 class="type-section-title">Admin password</h2>
        <p class="text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
          Unlock settings to manage the server and the SWP API.
        </p>
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="admin-password">Password</label>
        <input
          id="admin-password"
          class="motion-surface w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
          name="password"
          type="password"
          autocomplete="current-password"
          required
        />
        {#if unlockError}
          <p class="motion-banner text-sm text-rose-700 dark:text-rose-300" role="alert">{unlockError}</p>
        {/if}
        <button class="motion-btn btn-tactile rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500" type="submit">
          Unlock
        </button>
      </form>
    {:else}
      <section class="space-y-4" data-admin-panel>
        <div>
          <h2 class="type-section-title">Services</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400" data-admin-status>{data.status || 'Status unavailable'}</p>
        </div>
        <div class="grid gap-3 sm:grid-cols-2">
          {#each services as service}
            <section class="flex flex-col rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
              <h3 class="type-card-title">{service.label}</h3>
              <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">{service.detail}</p>
              <div class="mt-auto flex flex-wrap gap-2 pt-3">
                {#each service.ops as op}
                  <form method="POST" action="?/adminControl" use:enhance={() => track(op.id)}>
                    <input type="hidden" name="op" value={op.id} />
                    <button
                      class="motion-btn rounded-md border border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:border-sky-500 disabled:opacity-60 dark:border-zinc-700 dark:text-zinc-100"
                      type="submit"
                      data-admin-op={op.id}
                      disabled={pending === op.id}
                    >
                      {pending === op.id ? 'Working…' : op.label}
                    </button>
                  </form>
                {/each}
              </div>
            </section>
          {/each}
        </div>
        <p class="type-prose text-xs leading-5 text-zinc-600 dark:text-zinc-400">
          Stopping or restarting the Vite client disconnects this page until it is back. Port 8080 is never used.
        </p>
        <div class="grid gap-3 sm:grid-cols-2">
          <div>
            <h3 class="type-eyebrow text-zinc-600 dark:text-zinc-400">Result</h3>
            <pre
              class="type-ocr mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-zinc-200 bg-zinc-50 p-2 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200"
              data-admin-result>{actionResult ? actionResult.output || actionResult.error || '' : 'No action yet.'}</pre>
          </div>
          <div>
            <h3 class="type-eyebrow text-zinc-600 dark:text-zinc-400">Log</h3>
            <pre
              class="type-ocr mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-zinc-200 bg-zinc-50 p-2 text-zinc-800 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-200"
              data-admin-log>{data.log || 'Empty'}</pre>
          </div>
        </div>
      </section>

      <form
        class="space-y-4 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800"
        method="POST"
        action="?/saveSwp"
        data-swp-api
        use:enhance={() => {
          saving = true;
          return async ({ update }) => {
            await update();
            saving = false;
          };
        }}
      >
        <div>
          <h2 class="type-section-title">SWP API</h2>
          <p class="mt-1 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            When an SWP is open in review, Doc ID and staff ID are looked up and shown beside those fields. A failed lookup does not block approval.
          </p>
        </div>
        {#if data.swpError}
          <p class="text-sm text-zinc-500" data-swp-config-error>{data.swpError}</p>
        {/if}
        {#if swpMessage}
          <p class="motion-banner text-sm {swpMessageBad ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-800 dark:text-emerald-300'}" role="status" data-swp-save>
            {swpMessage}
          </p>
        {/if}
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="swp-base-url">
          Base URL
          <input
            id="swp-base-url"
            class="motion-surface mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="baseUrl"
            type="url"
            autocomplete="off"
            spellcheck="false"
            required
            value={baseUrl}
          />
        </label>
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="swp-token">
          Token
          <input
            id="swp-token"
            class="motion-surface mt-1 block w-full max-w-md rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="token"
            type="password"
            autocomplete="new-password"
            spellcheck="false"
            maxlength="500"
            placeholder="Leave blank to keep the saved token"
          />
        </label>
        <p class="text-xs leading-5 text-zinc-500" data-swp-token-state>
          {#if data.swp?.tokenSource === 'env'}
            TM_SCAN_SWP_API_TOKEN is set on the server and is used for lookups. It is not shown. A token saved here is kept but not used while that variable is set.
          {:else if data.swp?.tokenSet}
            A token is saved on the server. It is not shown again.
          {:else}
            No token saved yet. Lookups stay quiet until one is saved.
          {/if}
        </p>
        <div class="grid gap-4 sm:grid-cols-2">
          <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="swp-doc-endpoint">
            Doc endpoint
            <input
              id="swp-doc-endpoint"
              class="motion-surface mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              name="docEndpoint"
              autocomplete="off"
              spellcheck="false"
              required
              value={docEndpoint}
            />
            <span class="mt-1 block font-normal leading-5 text-zinc-500">
              GET this name with DocID. Expects status ok and data.SWPName.
            </span>
          </label>
          <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="swp-staff-endpoint">
            Staff endpoint
            <input
              id="swp-staff-endpoint"
              class="motion-surface mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
              name="staffEndpoint"
              autocomplete="off"
              spellcheck="false"
              required
              value={staffEndpoint}
            />
            <span class="mt-1 block font-normal leading-5 text-zinc-500">
              GET this name with EmployeeNumber. Expects status ok and data.EmployeeName and data.WorkArea.
            </span>
          </label>
        </div>
        <button
          class="motion-btn btn-tactile rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
          type="submit"
          data-swp-save-button
          disabled={saving}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </form>

      <form method="POST" action="?/lockAdmin" use:enhance>
        <button class="motion-btn text-xs font-medium text-zinc-600 underline hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-200" type="submit">
          Lock settings
        </button>
      </form>
    {/if}
  </div>
</div>
