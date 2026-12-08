<script>
  /** @type {import('./$types').PageData} */
  export let data;

  let fields = data.sidecar?.fields || {};
</script>

<h1>{data.name}</h1>
<p>Status: {data.sidecar?.status || 'unknown'}</p>
<p>Template: {data.sidecar?.template_id || 'none'}</p>

{#if data.sidecar}
  <h2>Fields</h2>
  {#each Object.entries(fields) as [key, field]}
    <div>
      <label>{key}</label>
      <input bind:value={field.value} />
      <small>conf: {field.confidence}</small>
    </div>
  {/each}

  <button disabled>Approve (not wired yet)</button>
{:else}
  <p>No sidecar found.</p>
{/if}

<p><a href="/">← Back</a></p>
