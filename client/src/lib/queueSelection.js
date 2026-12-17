import { writable } from 'svelte/store';

/**
 * Checked filenames by workspace folder. The module store outlives a document
 * list reload, including a page update that rebuilds the queue props.
 * @type {import('svelte/store').Writable<Record<string, string[]>>}
 */
export const queueSelections = writable({});

/**
 * @param {Record<string, string[]> | null | undefined} selections
 * @param {string} folder
 * @returns {string[]}
 */
export function filenamesIn(selections, folder) {
  const names = selections && typeof selections === 'object' ? selections[folder] : null;
  return Array.isArray(names) ? names.slice() : [];
}

/**
 * @param {Record<string, string[]> | null | undefined} selections
 * @param {string} folder
 * @param {string[]} names
 * @returns {Record<string, string[]>}
 */
export function rememberSelection(selections, folder, names) {
  return {
    ...(selections || {}),
    [folder]: Array.isArray(names) ? names.slice() : []
  };
}

/**
 * Keep ticks whose filename is still in the reloaded document list.
 * Names that left the folder are dropped. Order follows the previous selection.
 * @param {string[] | null | undefined} selected
 * @param {string[] | null | undefined} present
 * @returns {string[]}
 */
export function retainFilenames(selected, present) {
  const live = new Set(Array.isArray(present) ? present : []);
  return (Array.isArray(selected) ? selected : []).filter((name) => live.has(name));
}

/**
 * @param {HTMLElement | { scrollTop?: number } | null | undefined} element
 * @returns {number}
 */
export function captureScrollTop(element) {
  const top = element && typeof element.scrollTop === 'number' ? element.scrollTop : 0;
  return top > 0 ? top : 0;
}

/**
 * Put the queue back where it was. Scroll-snap is turned off for the write so
 * a mandatory snap does not pull the table to the first row.
 * @param {HTMLElement | { scrollTop?: number, style?: { scrollSnapType?: string } } | null | undefined} element
 * @param {number} scrollTop
 */
export function restoreScrollTop(element, scrollTop) {
  if (!element || typeof element.scrollTop !== 'number' || !Number.isFinite(scrollTop)) return;
  const top = Math.max(0, scrollTop);
  const style = element.style;
  const previous = style ? style.scrollSnapType : '';
  if (style) style.scrollSnapType = 'none';
  element.scrollTop = top;
  if (typeof requestAnimationFrame !== 'function') {
    if (style) style.scrollSnapType = previous || '';
    return;
  }
  requestAnimationFrame(() => {
    if (typeof element.scrollTop === 'number') element.scrollTop = top;
    if (style) style.scrollSnapType = previous || '';
  });
}
