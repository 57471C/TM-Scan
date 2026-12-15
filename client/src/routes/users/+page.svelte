<script>
  import { invalidateAll } from '$app/navigation';

  /** @type {import('./$types').PageData} */
  export let data;

  let drafts = {};
  let seen = '';
  let adding = false;
  let deleting = false;
  let message = '';
  let messageBad = false;
  let newUsername = '';
  let newPassword = '';
  let newAll = false;
  /** @type {string[]} */
  let newIds = [];
  /** @type {HTMLDialogElement | null} */
  let deleteUserDialog = null;
  /** @type {{ username: string, templates: string[] } | null} */
  let pendingDeleteUser = null;

  $: adminCount = data.users.filter((user) => user.templates.includes('*')).length;
  $: {
    const key = data.users.map((user) => `${user.username}:${user.templates.join(',')}`).join('|');
    if (key !== seen) {
      seen = key;
      /** @type {Record<string, { all: boolean, ids: string[], password: string }>} */
      const next = {};
      for (const user of data.users) {
        next[user.username] = {
          all: user.templates.includes('*'),
          ids: user.templates.includes('*') ? [] : [...user.templates],
          password: ''
        };
      }
      drafts = next;
    }
  }

  function updateDraft(username, patch) {
    drafts = { ...drafts, [username]: { ...drafts[username], ...patch } };
  }

  function toggleId(username, id, checked) {
    const ids = new Set(drafts[username].ids);
    if (checked) ids.add(id);
    else ids.delete(id);
    updateDraft(username, { ids: [...ids] });
  }

  function toggleNewId(id, checked) {
    const ids = new Set(newIds);
    if (checked) ids.add(id);
    else ids.delete(id);
    newIds = [...ids];
  }

  /**
   * @param {string} path
   * @param {string} method
   * @param {Record<string, unknown>} [body]
   */
  async function api(path, method, body) {
    const response = await fetch(path, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const text = typeof payload?.error === 'string' ? payload.error : 'Request failed';
      throw new Error(text);
    }
    return payload;
  }

  function templatesOf(draft) {
    return draft.all ? ['*'] : [...draft.ids];
  }

  /** @param {{ username: string }} user */
  async function save(user) {
    message = '';
    const draft = drafts[user.username];
    /** @type {Record<string, unknown>} */
    const body = { templates: templatesOf(draft) };
    if (draft.password) body.password = draft.password;
    try {
      await api(`/api/users/${encodeURIComponent(user.username)}`, 'PATCH', body);
      message = `Saved ${user.username}`;
      messageBad = false;
      await invalidateAll();
    } catch (cause) {
      message = cause instanceof Error ? cause.message : 'Could not save';
      messageBad = true;
    }
  }

  /** @param {{ username: string, templates: string[] }} user */
  function askRemove(user) {
    if (user.templates.includes('*') && adminCount <= 1) return;
    pendingDeleteUser = user;
    deleteUserDialog?.showModal();
  }

  function closeRemove() {
    pendingDeleteUser = null;
    if (deleteUserDialog?.open) deleteUserDialog.close();
  }

  async function confirmRemove() {
    const user = pendingDeleteUser;
    if (!user || deleting) return;
    if (user.templates.includes('*') && adminCount <= 1) return;
    deleting = true;
    message = '';
    try {
      await api(`/api/users/${encodeURIComponent(user.username)}`, 'DELETE');
      closeRemove();
      if (user.username === data.current) {
        window.location.href = '/';
        return;
      }
      message = `Deleted ${user.username}`;
      messageBad = false;
      await invalidateAll();
    } catch (cause) {
      closeRemove();
      message = cause instanceof Error ? cause.message : 'Could not delete';
      messageBad = true;
    } finally {
      deleting = false;
    }
  }

  async function addUser() {
    message = '';
    adding = true;
    try {
      await api('/api/users', 'POST', {
        username: newUsername,
        password: newPassword,
        templates: newAll ? ['*'] : [...newIds]
      });
      newUsername = '';
      newPassword = '';
      newAll = false;
      newIds = [];
      message = 'User added';
      messageBad = false;
      await invalidateAll();
    } catch (cause) {
      message = cause instanceof Error ? cause.message : 'Could not add user';
      messageBad = true;
    } finally {
      adding = false;
    }
  }
</script>

<svelte:head>
  <title>TM-Scan · Users</title>
</svelte:head>

<div class="border-t-2 border-t-sky-500">
<div class="mx-auto min-h-screen max-w-5xl space-y-6 px-4 py-6">
  <header class="flex items-center justify-between gap-3 border-b border-zinc-200 pb-4 dark:border-zinc-800">
    <div>
      <p class="type-eyebrow text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="type-page-title text-zinc-900 dark:text-zinc-50">Users</h1>
    </div>
    <a class="inline-flex items-center gap-1 text-sm font-medium text-sky-700 hover:text-sky-600 dark:text-sky-400 dark:hover:text-sky-300" href="/">
      <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 shrink-0" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true">
        <path stroke-linecap="round" stroke-linejoin="round" d="M10 3.5L5.5 8L10 12.5" />
      </svg>
      <span>Back to review</span>
    </a>
  </header>

  {#if data.forbidden}
    <p class="type-prose mt-8 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300" data-users-forbidden>
      User management is only available to accounts with all templates.
    </p>
  {:else}
    {#if message}
      <p
        class="motion-banner mt-4 text-sm {messageBad ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-800 dark:text-emerald-300'}"
        role="status"
        data-users-message
      >
        {message}
      </p>
    {/if}

    <div class="overflow-auto rounded-xl border border-zinc-200 bg-white shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <table class="w-full min-w-[40rem] border-collapse text-sm" data-users-table>
        <thead class="type-table-head border-b border-zinc-200 bg-zinc-50/95 text-left text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900/95 dark:text-zinc-400">
          <tr>
            <th class="px-3 py-2 font-semibold" scope="col">Username</th>
            <th class="px-3 py-2 font-semibold" scope="col">Templates</th>
            <th class="px-3 py-2 font-semibold" scope="col">New password</th>
            <th class="px-3 py-2 font-semibold" scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each data.users as user}
            {@const draft = drafts[user.username]}
            <tr class="motion-surface border-t border-zinc-200 align-top hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-800/60" data-user-row={user.username}>
              <td class="px-3 py-3 font-medium text-zinc-900 dark:text-zinc-100" dir="auto">{user.username}</td>
              <td class="px-3 py-3">
                {#if draft}
                  <label class="mr-3 inline-flex items-center gap-1.5 text-xs">
                    <input
                      type="checkbox"
                      data-template="*"
                      checked={draft.all}
                      on:change={(event) => updateDraft(user.username, { all: event.currentTarget.checked })}
                    />
                    All
                  </label>
                  {#each data.templates as id}
                    <label class="mr-3 inline-flex items-center gap-1.5 text-xs">
                      <input
                        type="checkbox"
                        data-template={id}
                        checked={!draft.all && draft.ids.includes(id)}
                        disabled={draft.all}
                        on:change={(event) => toggleId(user.username, id, event.currentTarget.checked)}
                      />
                      {id}
                    </label>
                  {/each}
                {/if}
              </td>
              <td class="px-3 py-3">
                {#if draft}
                  <input
                    class="motion-surface w-36 rounded-md border border-zinc-300 bg-white px-2.5 py-1 text-sm outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950"
                    type="password"
                    autocomplete="new-password"
                    maxlength="128"
                    placeholder="Leave blank to keep"
                    value={draft.password}
                    on:input={(event) => updateDraft(user.username, { password: event.currentTarget.value })}
                  />
                {/if}
              </td>
              <td class="px-3 py-3">
                <div class="flex gap-2">
                  <button
                    class="motion-btn btn-tactile rounded-md bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500"
                    type="button"
                    data-save-user={user.username}
                    on:click={() => save(user)}
                  >
                    Save
                  </button>
                  <button
                    class="motion-btn rounded-md border border-rose-300 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950"
                    type="button"
                    data-delete-user={user.username}
                    disabled={user.templates.includes('*') && adminCount <= 1}
                    on:click={() => askRemove(user)}
                  >
                    Delete
                  </button>
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>

    <form
      class="space-y-4 rounded-xl border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900"
      data-add-user
      on:submit|preventDefault={addUser}
    >
      <h2 class="type-section-title">Add user</h2>
      <div class="flex flex-wrap gap-3">
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
          Username
          <input
            class="motion-surface mt-1 block w-44 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="username"
            autocomplete="off"
            maxlength="64"
            bind:value={newUsername}
            required
          />
        </label>
        <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300">
          Password
          <input
            class="motion-surface mt-1 block w-44 rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm font-normal text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="password"
            type="password"
            autocomplete="new-password"
            maxlength="128"
            bind:value={newPassword}
            required
          />
        </label>
      </div>
      <div>
        <p class="mb-2 text-xs font-medium text-zinc-700 dark:text-zinc-300">Templates</p>
        <div class="flex flex-wrap gap-x-4 gap-y-2">
          <label class="inline-flex items-center gap-1.5 text-xs">
            <input type="checkbox" data-new-template="*" bind:checked={newAll} />
            All
          </label>
          {#each data.templates as id}
            <label class="inline-flex items-center gap-1.5 text-xs">
              <input
                type="checkbox"
                data-new-template={id}
                checked={!newAll && newIds.includes(id)}
                disabled={newAll}
                on:change={(event) => toggleNewId(id, event.currentTarget.checked)}
              />
              {id}
            </label>
          {/each}
        </div>
      </div>
      <button
        class="motion-btn btn-tactile rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
        type="submit"
        disabled={adding}
      >
        {adding ? 'Adding…' : 'Add user'}
      </button>
    </form>

    <dialog
      bind:this={deleteUserDialog}
      class="admin-dialog w-[min(22rem,calc(100%-2rem))] rounded-xl border border-zinc-200 bg-white p-4 text-zinc-900 shadow-2xl dark:border-zinc-600/80 dark:bg-zinc-800 dark:text-zinc-100"
      aria-labelledby="delete-user-title"
      data-delete-user-dialog
      on:close={() => (pendingDeleteUser = null)}
    >
      <h2 id="delete-user-title" class="type-section-title">
        Delete {pendingDeleteUser?.username || 'this user'}?
      </h2>
      <p class="mt-2 text-sm leading-relaxed text-zinc-600 dark:text-zinc-300">
        This removes the account and revokes access to TM-Scan.
      </p>
      <div class="mt-4 flex justify-end gap-2">
        <button
          class="motion-btn rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-700 hover:border-zinc-500 hover:bg-zinc-50 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-700/50 dark:text-zinc-300 dark:hover:border-zinc-500 dark:hover:bg-zinc-700 dark:hover:text-white"
          type="button"
          data-delete-user-cancel
          on:click={closeRemove}
        >
          Cancel
        </button>
        <button
          class="motion-btn rounded-md bg-rose-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-600 disabled:opacity-60"
          type="button"
          data-delete-user-confirm
          disabled={deleting || !pendingDeleteUser}
          on:click={confirmRemove}
        >
          {deleting ? 'Deleting…' : 'Delete'}
        </button>
      </div>
    </dialog>
  {/if}
</div>
</div>
