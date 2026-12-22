/**
 * Up and Down move the highlighted queue row. The table must not scroll instead.
 * Plain arrows still edit a focused field or resize handle. Alt+Up and Alt+Down
 * keep moving the document from those controls.
 * @param {{ key?: string, altKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, shiftKey?: boolean, target?: { tagName?: string, type?: string, isContentEditable?: boolean, dataset?: { resize?: string }, getAttribute?: (name: string) => string | null } | null }} event
 * @param {{ selected?: boolean, folder?: string, shortcutsOpen?: boolean }} state
 * @returns {'prev' | 'next' | ''}
 */
export function documentArrow(event, state) {
  if (state.folder === 'templates' || !state.selected || state.shortcutsOpen) return '';
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return '';
  if (event.ctrlKey || event.metaKey || event.shiftKey) return '';
  if (!event.altKey && arrowEditsControl(event.target)) return '';
  return event.key === 'ArrowUp' ? 'prev' : 'next';
}

/**
 * @param {{ tagName?: string, type?: string, isContentEditable?: boolean, dataset?: { resize?: string }, getAttribute?: (name: string) => string | null } | null | undefined} target
 */
function arrowEditsControl(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.isContentEditable) return true;
  const role = typeof target.getAttribute === 'function' ? target.getAttribute('role') : '';
  if (role === 'slider' || target.dataset?.resize != null) return true;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag !== 'INPUT') return false;
  const type = String(
    (typeof target.getAttribute === 'function' ? target.getAttribute('type') : target.type) || 'text'
  ).toLowerCase();
  return !['checkbox', 'radio', 'button', 'submit', 'reset', 'file'].includes(type);
}
