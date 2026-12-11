<script>
  import { createEventDispatcher, onMount, tick } from 'svelte';
  import { matchBoxes, matchOcrBoxes, placeholderBox, whenTextLayerRendered } from '$lib/highlight.js';
  import { initialPreviewZoom } from '$lib/pdfZoom.js';

  const dispatch = createEventDispatcher();
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 2.5;
  const ZOOM_STEP = 0.25;
  const STAGGER_MS = [0, 25, 45, 60];

  /** @type {string} */
  export let src;
  /** @type {Array<{ name?: string, anchor?: string, value?: unknown }>} */
  export let marks = [];
  /** @type {string} */
  export let extractionMethod = '';
  /** @type {Array<{ text?: string, x?: number, y?: number, w?: number, h?: number, page?: number }>} */
  export let ocrBoxes = [];
  /** @type {string} */
  export let activeField = '';
  /** @type {string} */
  export let hoveredField = '';

  let host;
  let viewportEl;
  let status = 'loading';
  let message = '';
  let zoom = 1;
  let hasMatches = false;
  let pagePortrait = false;

  function clampZoom(next) {
    return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 100) / 100));
  }

  function stepZoom(delta) {
    zoom = clampZoom(zoom + delta);
  }

  function resetZoom() {
    zoom = 1;
    if (viewportEl) {
      viewportEl.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    }
  }

  function prefersReducedMotion() {
    return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }

  /** @param {'auto' | 'smooth'} behavior */
  function focusMatchCluster(behavior = 'auto') {
    if (!viewportEl || !host) return;
    const boxes = [...host.querySelectorAll('[data-match-box][data-match-placeholder="false"]')];
    if (boxes.length === 0) return;
    const vpRect = viewportEl.getBoundingClientRect();
    if (!vpRect.width || !vpRect.height) return;
    let minLeft = Infinity;
    let minTop = Infinity;
    let maxRight = -Infinity;
    let maxBottom = -Infinity;
    for (const el of boxes) {
      const r = el.getBoundingClientRect();
      minLeft = Math.min(minLeft, r.left);
      minTop = Math.min(minTop, r.top);
      maxRight = Math.max(maxRight, r.right);
      maxBottom = Math.max(maxBottom, r.bottom);
    }
    const centerX = (minLeft + maxRight) / 2;
    const centerY = (minTop + maxBottom) / 2;
    const targetLeft = Math.max(0, viewportEl.scrollLeft + (centerX - (vpRect.left + vpRect.width / 2)));
    const targetTop = Math.max(0, viewportEl.scrollTop + (centerY - (vpRect.top + vpRect.height / 2)));
    viewportEl.scrollTo({
      left: targetLeft,
      top: targetTop,
      behavior: prefersReducedMotion() ? 'auto' : behavior
    });
  }

  function syncActiveField(fieldName) {
    if (!host) return;
    const wanted = String(fieldName || '').trim().toLowerCase();
    const els = [...host.querySelectorAll('[data-match-field]')];
    /** @type {Element | null} */
    let activeEl = null;
    for (const el of els) {
      const f = (el.getAttribute('data-match-field') || '').trim().toLowerCase();
      const hit = Boolean(wanted) && f === wanted;
      el.classList.toggle('is-active-match', hit);
      if (hit && !activeEl) activeEl = el;
    }
    if (activeEl) {
      activeEl.scrollIntoView({
        block: 'center',
        inline: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth'
      });
    }
  }

  function syncHoveredField(fieldName) {
    if (!host) return;
    const wanted = String(fieldName || '').trim().toLowerCase();
    for (const el of host.querySelectorAll('[data-match-field]')) {
      const f = (el.getAttribute('data-match-field') || '').trim().toLowerCase();
      el.classList.toggle('is-hovered-match', Boolean(wanted) && f === wanted);
    }
  }

  function onWheel(event) {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    stepZoom(event.deltaY < 0 ? 0.15 : -0.15);
  }

  $: if (status === 'ready') {
    syncActiveField(activeField);
  }

  $: if (status === 'ready') {
    syncHoveredField(hoveredField);
  }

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
          if (pageNumber === 1) pagePortrait = unscaled.height > unscaled.width;
          const cssWidth = Math.max((viewportEl?.clientWidth || host.clientWidth || 480) - 24, 240);
          const viewport = page.getViewport({ scale: cssWidth / unscaled.width });
          const outputScale = Math.max((window.devicePixelRatio || 1) * 1.5, 2);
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
            caption.className = 'mt-1 text-center text-xs tabular-nums text-zinc-600 dark:text-zinc-400';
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
        const realFound = drawn.some((page) => page.boxes.some((box) => !box.placeholder));
        if (extractionMethod !== 'ocr' && !found && drawn.length > 0) {
          drawn[drawn.length - 1].boxes = [placeholderBox()];
        }
        for (const page of drawn) paintMatches(page.frame, page.boxes);
        if (!alive) return;
        hasMatches = realFound;
        zoom = initialPreviewZoom(pagePortrait, realFound);
        status = 'ready';
        await tick();
        if (!alive) return;
        if (realFound) {
          requestAnimationFrame(() => {
            if (!alive) return;
            focusMatchCluster('auto');
            syncActiveField(activeField);
            syncHoveredField(hoveredField);
          });
        }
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
    boxes.forEach((box, index) => {
      const mark = document.createElement('div');
      const interactive = !box.placeholder && Boolean(box.field);
      mark.className = interactive
        ? 'motion-anchor pointer-events-auto absolute cursor-pointer rounded-sm'
        : 'motion-anchor pointer-events-none absolute rounded-sm';
      mark.style.left = `${box.left}%`;
      mark.style.top = `${box.top}%`;
      mark.style.width = `${box.width}%`;
      mark.style.height = `${box.height}%`;
      mark.style.backgroundColor = box.fill;
      mark.style.outline = `1px solid ${box.border}`;
      mark.style.outlineOffset = '-1px';
      mark.style.animationDelay = `${STAGGER_MS[Math.min(index, STAGGER_MS.length - 1)]}ms`;
      mark.dataset.matchBox = box.label;
      mark.dataset.matchField = box.field || '';
      mark.dataset.matchPlaceholder = box.placeholder ? 'true' : 'false';
      mark.title = box.placeholder ? 'Sticker highlight' : `${box.label} — click to edit field`;
      if (interactive) {
        mark.addEventListener('click', (event) => {
          event.stopPropagation();
          dispatch('selectfield', { field: box.field });
        });
      }
      frame.appendChild(mark);
    });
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

<div
  class="relative flex h-full min-h-0 flex-col overflow-hidden"
  data-pdf-status={status}
  data-page-orientation={pagePortrait ? 'portrait' : 'landscape'}
  data-zoom={zoom}
  aria-busy={status === 'loading'}
>
  <div
    bind:this={viewportEl}
    class="min-h-0 flex-1 overflow-auto p-3 pb-14"
    on:wheel={onWheel}
  >
    {#if status === 'loading'}
      <p class="px-2 py-6 text-center text-sm text-zinc-600 dark:text-zinc-400">Rendering PDF…</p>
    {/if}
    {#if status === 'error'}
      <p class="px-2 py-4 text-sm text-rose-700 dark:text-rose-300">{message}</p>
    {/if}
    <div
      bind:this={host}
      class="mx-auto space-y-3"
      style="width: {Math.round(zoom * 100)}%; min-width: 100%;"
    ></div>
  </div>

  <div class="pointer-events-none absolute inset-x-3 bottom-3 flex justify-end">
    <div
      class="floating-pill pointer-events-auto inline-flex items-center gap-1 rounded-lg border border-zinc-200/80 bg-white/85 px-1.5 py-1 text-xs shadow-sm dark:border-zinc-700/80 dark:bg-zinc-900/85"
      role="group"
      aria-label="PDF zoom controls"
    >
      <button
        class="motion-btn rounded-md px-2 py-0.5 font-medium text-zinc-700 hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
        type="button"
        aria-label="Zoom out"
        data-zoom-out
        disabled={zoom <= ZOOM_MIN}
        on:click={() => stepZoom(-ZOOM_STEP)}
      >
        −
      </button>
      <button
        class="motion-btn min-w-[3.25rem] rounded-md px-1.5 py-0.5 text-center font-mono tabular-nums text-zinc-700 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-zinc-800"
        type="button"
        title="Reset zoom to fit width"
        data-zoom-reset
        on:click={resetZoom}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button
        class="motion-btn rounded-md px-2 py-0.5 font-medium text-zinc-700 hover:bg-zinc-200/70 hover:text-zinc-900 disabled:opacity-40 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
        type="button"
        aria-label="Zoom in"
        data-zoom-in
        disabled={zoom >= ZOOM_MAX}
        on:click={() => stepZoom(ZOOM_STEP)}
      >
        +
      </button>
      <button
        class="motion-btn rounded-md px-2 py-0.5 font-medium text-zinc-700 hover:bg-zinc-200/70 hover:text-zinc-900 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
        type="button"
        data-zoom-fit
        on:click={resetZoom}
      >
        Fit
      </button>
      <span class="mx-0.5 h-3.5 w-px bg-zinc-200 dark:bg-zinc-700" aria-hidden="true"></span>
      <button
        class="motion-btn rounded-md px-2 py-0.5 font-medium text-sky-700 hover:bg-sky-500/10 disabled:cursor-not-allowed disabled:opacity-40 dark:text-sky-300 dark:hover:bg-sky-500/15"
        type="button"
        data-focus-match
        disabled={!hasMatches}
        on:click={() => focusMatchCluster('smooth')}
      >
        Focus match
      </button>
    </div>
  </div>
</div>
