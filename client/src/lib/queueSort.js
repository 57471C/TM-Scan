/** Columns the queue table can sort. Order matches the table headers. */
export const SORT_COLUMNS = ['filename', 'template', 'status', 'staff_id', 'doc_id', 'swpd', 'processed_at'];

/**
 * Next click for one header: ascending, then descending, then back to the list order.
 * Choosing a different column starts at ascending.
 * @param {{ column?: string, direction?: string } | null | undefined} current
 * @param {string} column
 */
export function nextSort(current, column) {
  if (!SORT_COLUMNS.includes(column)) return { column: '', direction: '' };
  if (current?.column !== column || (current?.direction !== 'asc' && current?.direction !== 'desc')) {
    return { column, direction: 'asc' };
  }
  if (current.direction === 'asc') return { column, direction: 'desc' };
  return { column: '', direction: '' };
}

/**
 * @param {unknown} stored
 * @returns {{ column: string, direction: string }}
 */
export function readQueueSort(stored) {
  if (!stored || typeof stored !== 'object') return { column: '', direction: '' };
  const column = /** @type {{ column?: unknown }} */ (stored).column;
  const direction = /** @type {{ direction?: unknown }} */ (stored).direction;
  if (typeof column !== 'string' || typeof direction !== 'string') return { column: '', direction: '' };
  if (!SORT_COLUMNS.includes(column) || (direction !== 'asc' && direction !== 'desc')) {
    return { column: '', direction: '' };
  }
  return { column, direction };
}

/**
 * Sort a copy of the queue. An empty sort returns the original order.
 * Blank cells stay at the bottom in both directions. Equal values keep their original order.
 * @param {Array<Record<string, unknown>>} documents
 * @param {{ column?: string, direction?: string } | null | undefined} sort
 * @param {(doc: Record<string, unknown>) => string} [statusText]
 */
export function sortDocuments(documents, sort, statusText = () => '') {
  const list = Array.isArray(documents) ? documents : [];
  const column = sort?.column || '';
  const direction = sort?.direction || '';
  if (!SORT_COLUMNS.includes(column) || (direction !== 'asc' && direction !== 'desc')) {
    return list.slice();
  }
  const factor = direction === 'desc' ? -1 : 1;
  return list
    .map((doc, index) => ({ doc, index, key: sortKey(doc, column, statusText) }))
    .sort((a, b) => {
      if (a.key.empty !== b.key.empty) return a.key.empty ? 1 : -1;
      if (!a.key.empty) {
        const compared = compareKeys(a.key.value, b.key.value);
        if (compared !== 0) return compared * factor;
      }
      return a.index - b.index;
    })
    .map((item) => item.doc);
}

/**
 * @param {Record<string, unknown>} doc
 * @param {string} column
 * @param {(doc: Record<string, unknown>) => string} statusText
 */
function sortKey(doc, column, statusText) {
  if (column === 'processed_at') {
    const time = Date.parse(typeof doc?.processed_at === 'string' ? doc.processed_at : '');
    if (!Number.isFinite(time)) return { empty: true, value: 0 };
    return { empty: false, value: time };
  }
  const raw = column === 'status' ? statusText(doc) : doc?.[column];
  const text = raw == null ? '' : String(raw).trim();
  if (!text) return { empty: true, value: '' };
  return { empty: false, value: text };
}

/**
 * @param {number | string} left
 * @param {number | string} right
 */
function compareKeys(left, right) {
  if (typeof left === 'number' && typeof right === 'number') return left - right;
  return String(left).localeCompare(String(right), 'en', { numeric: true, sensitivity: 'base' });
}
