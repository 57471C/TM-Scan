<script>
  import { enhance } from '$app/forms';
  import { invalidateAll } from '$app/navigation';
  import { adminButtonEnabled, adminButtonTitle, rustServerState, viteClientState } from '$lib/serverStatus.js';

  /** @type {import('./$types').PageData} */
  export let data;
  /** @type {import('./$types').ActionData} */
  export let form = null;

  const services = [
    {
      label: 'Rust server',
      detail: 'Scan watcher. Stop finishes the current PDF, then exits. Build runs cargo build --release.',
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
  let savingShare = false;
  let savingFileHold = false;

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
  $: shareMessage =
    form?.action === 'saveShare' ? (form.ok ? 'Saved the base directory.' : form.error || 'Could not save') : '';
  $: shareMessageBad = form?.action === 'saveShare' && !form.ok;
  $: savedShare = form?.action === 'saveShare' && form.ok === true && form.share ? form.share : data.share;
  $: baseDirectory =
    form?.action === 'saveShare' && form.ok !== true && typeof form.baseDirectory === 'string'
      ? form.baseDirectory
      : savedShare?.baseDirectory || '';
  $: shareState = describeShare(savedShare);
  $: fileholdApi =
    form?.action === 'saveFileHoldApi' && form.ok === true ? form.enabled === true : data.fileholdApi !== false;
  $: fileholdMessage = form?.action === 'saveFileHoldApi' && form.ok !== true ? form.error || 'Could not save' : '';
  $: serverRunning = rustServerState(data.status || '').running;
  $: clientState = viteClientState(data.status || '');
  $: buttonState = {
    pending,
    serverRunning,
    clientRunning: clientState.running,
    clientKnown: clientState.known
  };

  function describeShare(share) {
    if (!share) return '';
    if (share.error) return share.error;
    if (!share.baseDirectory) return 'Blank, so the paths in config.json stay in use.';
    if (share.baseAbsolute === false) {
      return 'Base directory must be an absolute path, so the config.json paths stay in use.';
    }
    if (share.usingBase) {
      return 'FileHold folders are in use. Templates stay in /mnt/fh/InPut/-Template.';
    }
    return 'Saved, but input, review, exceptions, or output is missing, so the config.json paths stay in use.';
  }

  function track(op) {
    pending = op;
    return async ({ update }) => {
      await update();
      pending = '';
      if (op === 'stop-client' || op === 'stop-server') {
        setTimeout(() => invalidateAll(), 1200);
      }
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
    {:else}
      <section class="space-y-4" data-admin-panel>
        <div>
          <h2 class="type-section-title">Services</h2>
          <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400" data-admin-status>{data.status || 'Status unavailable'}</p>
        </div>
        <div class="grid gap-3 sm:grid-cols-2">
          {#each services as service}
            <section class="flex flex-col rounded-lg border border-zinc-200 bg-white p-3 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
              <h3 class="type-card-title">{service.label}</h3>
              <p class="mt-1 text-xs leading-5 text-zinc-600 dark:text-zinc-400">{service.detail}</p>
              <div class="mt-auto flex flex-wrap items-center gap-2 pt-3">
                {#each service.ops as op}
                  <form method="POST" action="?/adminControl" use:enhance={() => track(op.id)}>
                    <input type="hidden" name="op" value={op.id} />
                    <button
                      class="motion-btn rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:border-sky-500 hover:bg-zinc-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-zinc-700 dark:bg-zinc-800/50 dark:text-zinc-100 dark:hover:bg-zinc-800"
                      type="submit"
                      data-admin-op={op.id}
                      disabled={!adminButtonEnabled({ ...buttonState, id: op.id })}
                      title={adminButtonTitle({ ...buttonState, id: op.id })}
                    >
                      {pending === op.id ? 'Working…' : op.label}
                    </button>
                  </form>
                {/each}
                {#if service.label === 'Rust server'}
                  <form
                    method="POST"
                    action="?/saveFileHoldApi"
                    use:enhance={() => {
                      savingFileHold = true;
                      return async ({ update }) => {
                        await update();
                        savingFileHold = false;
                      };
                    }}
                  >
                    <input type="hidden" name="enabled" value={fileholdApi ? 'false' : 'true'} />
                    <button
                      class="motion-btn inline-flex items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium disabled:opacity-60 {fileholdApi
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-900 hover:bg-emerald-100 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-200'
                        : 'border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200'}"
                      type="submit"
                      role="switch"
                      aria-checked={fileholdApi}
                      aria-label="Enable FH API"
                      data-fh-api-toggle
                      data-fh-api-state={fileholdApi ? 'on' : 'off'}
                      disabled={savingFileHold}
                    >
                      <span>Enable FH API</span>
                      <span class="rounded-full px-1.5 py-px font-semibold {fileholdApi ? 'bg-emerald-600 text-white' : 'bg-amber-600 text-white'}" data-fh-api-label>
                        {savingFileHold ? 'Saving…' : fileholdApi ? 'On' : 'Off'}
                      </span>
                    </button>
                  </form>
                {/if}
              </div>
              {#if service.label === 'Rust server' && fileholdMessage}
                <p class="mt-2 text-xs text-rose-700 dark:text-rose-300" role="status" data-fh-api-error>{fileholdMessage}</p>
              {/if}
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
        class="space-y-4 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
        method="POST"
        action="?/saveShare"
        data-share-base
        use:enhance={() => {
          savingShare = true;
          return async ({ update }) => {
            await update();
            savingShare = false;
          };
        }}
      >
        <div>
          <h2 class="type-section-title">FileHold</h2>
          <p class="mt-1 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
            Base directory for the FileHold share. Leave this blank to keep the intake, review, exceptions, processed, and archive paths in config.json. Templates are always read from /mnt/fh/InPut/-Template.
          </p>
        </div>
        {#if shareMessage}
          <p class="motion-banner text-sm {shareMessageBad ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-800 dark:text-emerald-300'}" role="status" data-share-save>
            {shareMessage}
          </p>
        {/if}
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="share-base-directory">
          Base directory
          <input
            id="share-base-directory"
            class="motion-surface mt-1 block w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="baseDirectory"
            autocomplete="off"
            spellcheck="false"
            value={baseDirectory}
            placeholder="Leave blank to keep config.json paths"
            data-share-base-directory
          />
        </label>
        <p class="text-xs leading-5 text-zinc-600 dark:text-zinc-400">
          When this directory is set and input, review, exceptions, and output exist inside it, intake uses input and processed uses output. Templates stay in /mnt/fh/InPut/-Template. The review app picks this up on refresh. The scanner uses the base directory after the next release build and restart.
        </p>
        <p class="text-xs leading-5 text-zinc-600 dark:text-zinc-400" data-share-base-state>{shareState}</p>
        <button
          class="motion-btn btn-tactile rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
          type="submit"
          data-share-save-button
          disabled={savingShare}
        >
          {savingShare ? 'Saving…' : 'Save'}
        </button>
      </form>

      <form
        class="space-y-4 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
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
            When doc id or staff id changes in review, the server looks up the SWP name and the employee. A failed lookup leaves the previous value and does not block approval.
          </p>
        </div>
        {#if data.swpError}
          <p class="text-sm text-zinc-600 dark:text-zinc-400" data-swp-config-error>{data.swpError}</p>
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
        <p class="text-xs leading-5 text-zinc-600 dark:text-zinc-400" data-swp-token-state>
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
            <span class="mt-1 block font-normal leading-5 text-zinc-600 dark:text-zinc-400">
              POST this name with DocID. Expects status ok and data.SWPName.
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
            <span class="mt-1 block font-normal leading-5 text-zinc-600 dark:text-zinc-400">
              POST this name with EmployeeNumber. Expects status ok and data.EmployeeName and data.WorkArea.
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
    {/if}
  </div>
</div>
