<script>
  import { onMount } from 'svelte';
  import { matchBoxes, matchOcrBoxes, placeholderBox, whenTextLayerRendered } from '$lib/highlight.js';

  /** @type {string} */
  export let src;
  /** @type {Array<{ name?: string, anchor?: string, value?: unknown }>} */
  export let marks = [];
  /** @type {string} */
  export let extractionMethod = '';
  /** @type {Array<{ text?: string, x?: number, y?: number, w?: number, h?: number, page?: number }>} */
  export let ocrBoxes = [];

  let host;
  let status = 'loading';
  let message = '';

  onMount(() => {
    let alive = true;
    /** @type {{ destroy: () => void, promise: Promise<any> } | null} */
    let task = null;
    /** @type {Array<{ cancel: () => void } | null>} */
    const textLayers = [];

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
        /** @type {{ frame: HTMLElement, boxes: ReturnType<typeof matchBoxes> }[]} */
        const drawn = [];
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
          const frame = document.createElement('div');
          frame.className = 'relative';
          frame.style.setProperty('--scale-factor', String(viewport.scale));
          frame.appendChild(canvas);
          const textLayerDiv = document.createElement('div');
          textLayerDiv.className = 'pdf-text-layer';
          textLayerDiv.setAttribute('aria-hidden', 'true');
          frame.appendChild(textLayerDiv);
          figure.appendChild(frame);
          if (pdf.numPages > 1) {
            const caption = document.createElement('figcaption');
            caption.className = 'mt-1 text-center text-[11px] text-zinc-500';
            caption.textContent = `Page ${pageNumber} of ${pdf.numPages}`;
            figure.appendChild(caption);
          }
          host.appendChild(figure);
          context.setTransform(outputScale, 0, 0, outputScale, 0, 0);
          await page.render({ canvasContext: context, viewport }).promise;
          if (!alive) return;
          /** @type {ReturnType<typeof matchBoxes>} */
          let boxes = [];
          if (extractionMethod === 'ocr') {
            boxes = matchOcrBoxes(ocrBoxes, viewport, marks, pageNumber);
          } else {
            const content = await page.getTextContent();
            if (!alive) return;
            let textLayer = null;
            try {
              textLayer = new pdfjs.TextLayer({
                textContentSource: content,
                container: textLayerDiv,
                viewport
              });
              textLayers.push(textLayer);
              await whenTextLayerRendered(textLayerDiv, textLayer.render());
            } catch {
              // The bitmap is already painted. Item coordinates still place the boxes.
            }
            if (!alive) return;
            boxes = matchBoxes(content.items, viewport, marks);
          }
          drawn.push({ frame, boxes });
        }
        const found = drawn.some((page) => page.boxes.length > 0);
        if (extractionMethod !== 'ocr' && !found && drawn.length > 0) {
          drawn[drawn.length - 1].boxes = [placeholderBox()];
        }
        for (const page of drawn) paintMatches(page.frame, page.boxes);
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
      for (const layer of textLayers) layer?.cancel();
      task?.destroy();
    };
  });

  /**
   * @param {HTMLElement} frame
   * @param {Array<{ left: number, top: number, width: number, height: number, label: string, field?: string, fill: string, border: string, placeholder: boolean }>} boxes
   */
  function paintMatches(frame, boxes) {
    for (const box of boxes) {
      const mark = document.createElement('div');
      mark.className = 'pointer-events-none absolute rounded-sm';
      mark.style.left = `${box.left}%`;
      mark.style.top = `${box.top}%`;
      mark.style.width = `${box.width}%`;
      mark.style.height = `${box.height}%`;
      mark.style.backgroundColor = box.fill;
      mark.style.outline = `1px solid ${box.border}`;
      mark.style.outlineOffset = '-1px';
      mark.dataset.matchBox = box.label;
      mark.dataset.matchField = box.field || '';
      mark.dataset.matchPlaceholder = box.placeholder ? 'true' : 'false';
      mark.title = box.placeholder ? 'Sticker highlight' : box.label;
      frame.appendChild(mark);
    }
  }
</script>

<style>
  :global(.pdf-text-layer) {
    position: absolute;
    inset: 0;
    overflow: hidden;
    line-height: 1;
    pointer-events: none;
    color: transparent;
  }

  :global(.pdf-text-layer span) {
    position: absolute;
    white-space: pre;
    color: transparent;
    transform-origin: 0 0;
  }

  :global(.hiddenCanvasElement) {
    position: absolute;
    top: 0;
    left: 0;
    width: 0;
    height: 0;
    display: none;
  }
</style>

<div class="rounded border border-zinc-300 bg-zinc-100 p-2 dark:border-zinc-800 dark:bg-zinc-950" data-pdf-status={status} aria-busy={status === 'loading'}>
  {#if status === 'loading'}
    <p class="px-2 py-6 text-center text-sm text-zinc-500 dark:text-zinc-400">Rendering PDF…</p>
  {/if}
  {#if status === 'error'}
    <p class="px-2 py-4 text-sm text-rose-700 dark:text-rose-300">{message}</p>
  {/if}
  <div bind:this={host} class="space-y-3"></div>
</div>
