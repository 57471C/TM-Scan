<script>
  import { invalidateAll } from '$app/navigation';

  /** @type {import('./$types').PageData} */
  export let data;

  let drafts = {};
  let seen = '';
  let adding = false;
  let message = '';
  let messageBad = false;
  let newUsername = '';
  let newPassword = '';
  let newAll = false;
  /** @type {string[]} */
  let newIds = [];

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
  async function remove(user) {
    if (user.templates.includes('*') && adminCount <= 1) return;
    if (!confirm(`Delete user ${user.username}?`)) return;
    message = '';
    try {
      await api(`/api/users/${encodeURIComponent(user.username)}`, 'DELETE');
      if (user.username === data.current) {
        window.location.href = '/';
        return;
      }
      message = `Deleted ${user.username}`;
      messageBad = false;
      await invalidateAll();
    } catch (cause) {
      message = cause instanceof Error ? cause.message : 'Could not delete';
      messageBad = true;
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

<div class="mx-auto min-h-screen max-w-5xl px-4 py-6">
  <header class="flex items-center justify-between gap-3">
    <div>
      <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-700 dark:text-sky-400">TM-Scan</p>
      <h1 class="text-lg font-semibold text-zinc-900 dark:text-zinc-50">Users</h1>
    </div>
    <a class="text-sm text-sky-700 hover:text-sky-600 dark:text-sky-400" href="/">Back to review</a>
  </header>

  {#if data.forbidden}
    <p class="mt-8 text-sm text-zinc-600 dark:text-zinc-300" data-users-forbidden>
      User management is only available to accounts with all templates.
    </p>
  {:else}
    {#if message}
      <p
        class="mt-4 text-sm {messageBad ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-800 dark:text-emerald-300'}"
        role="status"
        data-users-message
      >
        {message}
      </p>
    {/if}

    <div class="mt-4 overflow-auto rounded border border-zinc-200 dark:border-zinc-800">
      <table class="w-full min-w-[40rem] border-collapse text-sm" data-users-table>
        <thead class="bg-zinc-100 text-left text-xs text-zinc-500 dark:bg-zinc-900">
          <tr>
            <th class="px-3 py-2 font-medium" scope="col">Username</th>
            <th class="px-3 py-2 font-medium" scope="col">Templates</th>
            <th class="px-3 py-2 font-medium" scope="col">New password</th>
            <th class="px-3 py-2 font-medium" scope="col"><span class="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each data.users as user}
            {@const draft = drafts[user.username]}
            <tr class="border-t border-zinc-200 align-top dark:border-zinc-800" data-user-row={user.username}>
              <td class="px-3 py-3 font-medium text-zinc-900 dark:text-zinc-100">{user.username}</td>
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
                    class="w-36 rounded border border-zinc-300 bg-white px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    type="password"
                    autocomplete="new-password"
                    placeholder="Leave blank to keep"
                    value={draft.password}
                    on:input={(event) => updateDraft(user.username, { password: event.currentTarget.value })}
                  />
                {/if}
              </td>
              <td class="px-3 py-3">
                <div class="flex gap-2">
                  <button
                    class="rounded bg-sky-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-sky-500"
                    type="button"
                    data-save-user={user.username}
                    on:click={() => save(user)}
                  >
                    Save
                  </button>
                  <button
                    class="rounded border border-rose-300 px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-40 dark:border-rose-900 dark:text-rose-300 dark:hover:bg-rose-950"
                    type="button"
                    data-delete-user={user.username}
                    disabled={user.templates.includes('*') && adminCount <= 1}
                    on:click={() => remove(user)}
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
      class="mt-6 rounded border border-zinc-200 p-4 dark:border-zinc-800"
      data-add-user
      on:submit|preventDefault={addUser}
    >
      <h2 class="text-sm font-semibold">Add user</h2>
      <div class="mt-3 flex flex-wrap gap-3">
        <label class="block text-xs text-zinc-500">
          Username
          <input
            class="mt-1 block w-44 rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="username"
            autocomplete="off"
            bind:value={newUsername}
            required
          />
        </label>
        <label class="block text-xs text-zinc-500">
          Password
          <input
            class="mt-1 block w-44 rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
            name="password"
            type="password"
            autocomplete="new-password"
            bind:value={newPassword}
            required
          />
        </label>
      </div>
      <div class="mt-3">
        <label class="mr-3 inline-flex items-center gap-1.5 text-xs">
          <input type="checkbox" data-new-template="*" bind:checked={newAll} />
          All
        </label>
        {#each data.templates as id}
          <label class="mr-3 inline-flex items-center gap-1.5 text-xs">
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
      <button
        class="mt-4 rounded bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
        type="submit"
        disabled={adding}
      >
        {adding ? 'Adding…' : 'Add user'}
      </button>
    </form>
  {/if}
</div>
