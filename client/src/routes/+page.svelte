<script>
  /** @type {import('./$types').PageData} */
  export let data;
</script>

<h1>TM-Scan Review</h1>

{#if data.items.length === 0}
  <p>No documents in review.</p>
{:else}
  <ul>
    {#each data.items as item}
      <li>
        <a href="/review/{item.name}">{item.name}</a>
        <span> — {item.status}</span>
      </li>
    {/each}
  </ul>
{/if}
