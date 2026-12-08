<script>
  import { onMount } from 'svelte';

  /** @type {string} */
  export let src;

  let host;
  let status = 'loading';
  let message = '';

  onMount(() => {
    let alive = true;
    /** @type {{ destroy: () => void, promise: Promise<any> } | null} */
    let task = null;

    (async () => {
      try {
        const pdfjs = (await import('$lib/pdfjs.js')).default;
        if (!alive) return;
        task = pdfjs.getDocument({
          url: src,
          disableRange: true,
          disableStream: true,
          withCredentials: true
        });
        const pdf = await task.promise;
        if (!alive) return;
        host.replaceChildren();
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
          const page = await pdf.getPage(pageNumber);
          if (!alive) return;
          const unscaled = page.getViewport({ scale: 1 });
          const cssWidth = Math.max((host.clientWidth || 480) - 4, 200);
          const viewport = page.getViewport({ scale: cssWidth / unscaled.width });
          const outputScale = window.devicePixelRatio || 1;
          const canvas = document.createElement('canvas');
          canvas.width = Math.floor(viewport.width * outputScale);
          canvas.height = Math.floor(viewport.height * outputScale);
          canvas.className = 'h-auto w-full bg-white shadow-lg';
          canvas.dataset.pdfPage = String(pageNumber);
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Could not draw the PDF page');
          const figure = document.createElement('figure');
          figure.className = 'm-0';
          figure.appendChild(canvas);
          if (pdf.numPages > 1) {
            const caption = document.createElement('figcaption');
            caption.className = 'mt-1 text-center text-[11px] text-zinc-500';
            caption.textContent = `Page ${pageNumber} of ${pdf.numPages}`;
            figure.appendChild(caption);
          }
          host.appendChild(figure);
          context.setTransform(outputScale, 0, 0, outputScale, 0, 0);
          await page.render({ canvasContext: context, viewport }).promise;
        }
        if (!alive) return;
        status = 'ready';
      } catch (error) {
        if (!alive) return;
        status = 'error';
        const text = error?.message || 'Could not render this PDF';
        message = String(text).slice(0, 200);
      }
    })();

    return () => {
      alive = false;
      task?.destroy();
    };
  });
</script>

<div class="rounded border border-zinc-300 bg-zinc-100 p-2 dark:border-zinc-800 dark:bg-zinc-950" data-pdf-status={status} aria-busy={status === 'loading'}>
  {#if status === 'loading'}
    <p class="px-2 py-6 text-center text-sm text-zinc-500 dark:text-zinc-400">Rendering PDF…</p>
  {/if}
  {#if status === 'error'}
    <p class="px-2 py-4 text-sm text-rose-700 dark:text-rose-300">{message}</p>
  {/if}
  <div bind:this={host} class="space-y-3"></div>
</div>
