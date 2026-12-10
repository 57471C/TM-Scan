<script>
  let username = '';
  let password = '';
  let errorMessage = '';
  let pending = false;

  async function submit() {
    errorMessage = '';
    pending = true;
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ username, password })
      });
      if (!response.ok) {
        errorMessage = 'Invalid username or password';
        return;
      }
      window.location.href = '/';
    } catch {
      errorMessage = 'Could not sign in';
    } finally {
      pending = false;
    }
  }
</script>

<form
  class="w-full max-w-sm rounded-lg border border-zinc-200 bg-white p-5 text-zinc-900 shadow-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
  data-login-form
  on:submit|preventDefault={submit}
>
  <p class="text-[11px] font-medium uppercase tracking-[0.16em] text-sky-700 dark:text-sky-400">TM-Scan</p>
  <h1 class="mt-1 text-lg font-semibold">Sign in</h1>
  <label class="mt-4 block text-xs text-zinc-500" for="login-username">Username</label>
  <input
    id="login-username"
    class="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
    name="username"
    autocomplete="username"
    bind:value={username}
    required
  />
  <label class="mt-3 block text-xs text-zinc-500" for="login-password">Password</label>
  <input
    id="login-password"
    class="mt-1 w-full rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
    name="password"
    type="password"
    autocomplete="current-password"
    bind:value={password}
    required
  />
  {#if errorMessage}
    <p class="mt-3 text-sm text-rose-700 dark:text-rose-300" role="alert" data-login-error>{errorMessage}</p>
  {/if}
  <button
    class="mt-4 w-full rounded bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
    type="submit"
    disabled={pending}
  >
    {pending ? 'Signing in…' : 'Sign in'}
  </button>
</form>
