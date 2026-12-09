<script>
  import { enhance } from '$app/forms';

  /** @type {boolean} */
  export let unlocked = false;
  /** @type {string} */
  export let log = '';
  /** @type {string} */
  export let status = '';
  /** @type {null | { action?: string, error?: string, output?: string, unlocked?: boolean }} */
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

  let passwordDialog;
  let adminDialog;
  let sessionUnlocked = false;
  let pending = '';

  $: isUnlocked = unlocked || sessionUnlocked;
  $: unlockError = form?.action === 'unlockAdmin' ? form.error : '';
  $: actionResult = form?.action === 'adminControl' ? form : null;

  function openAdmin() {
    if (isUnlocked) adminDialog?.showModal();
    else passwordDialog?.showModal();
  }

  function track(op) {
    pending = op;
    return async ({ update }) => {
      await update();
      pending = '';
    };
  }
</script>

<button
  class="rounded border border-zinc-300 p-1.5 text-zinc-600 hover:border-zinc-500 hover:text-zinc-900 dark:border-zinc-700 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:text-white"
  type="button"
  aria-label="Admin settings"
  title="Admin settings"
  data-admin-cog
  on:click={openAdmin}
>
  <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
    <path
      stroke-linecap="round"
      stroke-linejoin="round"
      d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065Z"
    />
    <path stroke-linecap="round" stroke-linejoin="round" d="M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z" />
  </svg>
</button>

<dialog
  bind:this={passwordDialog}
  class="admin-dialog w-[min(22rem,calc(100%-2rem))] rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
  aria-labelledby="admin-password-title"
>
  <form
    method="POST"
    action="?/unlockAdmin"
    use:enhance={() => {
      return async ({ result, update }) => {
        await update();
        if (result.type === 'success' && result.data?.unlocked) {
          sessionUnlocked = true;
          passwordDialog?.close();
          adminDialog?.showModal();
        }
      };
    }}
  >
    <h2 id="admin-password-title" class="text-sm font-semibold">Admin password</h2>
    <label class="mt-3 block text-xs text-zinc-500" for="admin-password">Password</label>
    <input
      id="admin-password"
      class="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
      name="password"
      type="password"
      autocomplete="current-password"
      required
    />
    {#if unlockError}
      <p class="mt-2 text-sm text-rose-700 dark:text-rose-300" role="alert">{unlockError}</p>
    {/if}
    <div class="mt-4 flex justify-end gap-2">
      <button
        class="rounded border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 dark:border-zinc-700 dark:text-zinc-300"
        type="button"
        on:click={() => passwordDialog?.close()}
      >
        Cancel
      </button>
      <button class="rounded bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500" type="submit">
        Unlock
      </button>
    </div>
  </form>
</dialog>

<dialog
  bind:this={adminDialog}
  class="admin-dialog w-[min(40rem,calc(100%-2rem))] rounded-lg border border-zinc-200 bg-white p-4 text-zinc-900 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
  aria-labelledby="admin-panel-title"
  data-admin-panel
>
  <div class="flex items-start justify-between gap-3">
    <div>
      <h2 id="admin-panel-title" class="text-sm font-semibold">Admin</h2>
      <p class="mt-1 text-xs text-zinc-500" data-admin-status>{status || 'Status unavailable'}</p>
    </div>
    <button
      class="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-600 dark:border-zinc-700 dark:text-zinc-300"
      type="button"
      on:click={() => adminDialog?.close()}
    >
      Close
    </button>
  </div>

  <div class="mt-4 space-y-4">
    {#each services as service}
      <section class="rounded border border-zinc-200 p-3 dark:border-zinc-800">
        <h3 class="text-sm font-medium">{service.label}</h3>
        <p class="mt-1 text-xs text-zinc-500">{service.detail}</p>
        <div class="mt-3 flex flex-wrap gap-2">
          {#each service.ops as op}
            <form method="POST" action="?/adminControl" use:enhance={() => track(op.id)}>
              <input type="hidden" name="op" value={op.id} />
              <button
                class="rounded border border-zinc-300 px-2.5 py-1.5 text-xs font-medium text-zinc-800 hover:border-sky-500 disabled:opacity-60 dark:border-zinc-700 dark:text-zinc-100"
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

  <p class="mt-3 text-xs text-zinc-500">
    Stopping or restarting the Vite client disconnects this page until it is back. Port 8080 is never used.
  </p>

  <h3 class="mt-4 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Result</h3>
  <pre
    class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-zinc-200 bg-zinc-50 p-2 font-mono text-[11px] leading-4 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300"
    data-admin-result>{actionResult ? actionResult.output || actionResult.error || '' : 'No action yet.'}</pre>

  <h3 class="mt-3 text-[11px] font-medium uppercase tracking-[0.14em] text-zinc-500">Log</h3>
  <pre
    class="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-zinc-200 bg-zinc-50 p-2 font-mono text-[11px] leading-4 text-zinc-700 dark:border-zinc-800 dark:bg-zinc-950 dark:text-zinc-300"
    data-admin-log>{log || 'Empty'}</pre>

  <form
    class="mt-4"
    method="POST"
    action="?/lockAdmin"
    use:enhance={() => {
      return async ({ result, update }) => {
        await update();
        if (result.type === 'success') {
          sessionUnlocked = false;
          adminDialog?.close();
        }
      };
    }}
  >
    <button class="text-xs text-zinc-500 underline" type="submit">Lock admin</button>
  </form>
</dialog>
