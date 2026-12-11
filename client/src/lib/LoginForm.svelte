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
  class="w-full max-w-sm space-y-4 rounded-xl border border-zinc-200 bg-white p-5 text-zinc-900 shadow-sm dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100"
  data-login-form
  on:submit|preventDefault={submit}
>
  <div>
    <p class="type-eyebrow text-sky-700 dark:text-sky-400">TM-Scan</p>
    <h1 class="type-page-title mt-1">Sign in</h1>
  </div>
  <div class="space-y-3">
    <div class="space-y-1.5">
      <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="login-username">Username</label>
      <input
        id="login-username"
        class="motion-surface w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
        name="username"
        autocomplete="username"
        bind:value={username}
        required
      />
    </div>
    <div class="space-y-1.5">
      <label class="block text-xs font-medium text-zinc-700 dark:text-zinc-300" for="login-password">Password</label>
      <input
        id="login-password"
        class="motion-surface w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 outline-none focus:border-sky-500 dark:border-zinc-700 dark:bg-zinc-950 dark:text-zinc-100"
        name="password"
        type="password"
        autocomplete="current-password"
        bind:value={password}
        required
      />
    </div>
  </div>
  {#if errorMessage}
    <p class="motion-banner text-sm text-rose-700 dark:text-rose-300" role="alert" data-login-error>{errorMessage}</p>
  {/if}
  <button
    class="motion-btn btn-tactile w-full rounded-md bg-sky-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-sky-500 disabled:opacity-60"
    type="submit"
    disabled={pending}
  >
    {pending ? 'Signing in…' : 'Sign in'}
  </button>
</form>
