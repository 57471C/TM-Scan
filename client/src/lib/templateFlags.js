/**
 * Per-card template flag state. Each flag toggles on its own.
 * A finished save clears only the value it wrote, so another flag on the
 * same card, or a newer click, stays put.
 */

/** @param {{ id?: string, enabled?: boolean, enabledFallback?: boolean } | null | undefined} flow @param {Record<string, { enabled?: boolean, enabledFallback?: boolean }> | null | undefined} overrides @param {'enabled' | 'enabledFallback'} key */
export function shownFlag(flow, overrides, key) {
  const id = flow && typeof flow.id === 'string' ? flow.id : '';
  const over = id && overrides ? overrides[id] : undefined;
  if (over && Object.prototype.hasOwnProperty.call(over, key)) return over[key] === true;
  return !flow || flow[key] !== false;
}

/** @param {Record<string, { enabled?: boolean, enabledFallback?: boolean }>} overrides @param {string} id @param {'enabled' | 'enabledFallback'} key @param {boolean} value */
export function setFlagOverride(overrides, id, key, value) {
  return {
    ...overrides,
    [id]: { ...overrides[id], [key]: value }
  };
}

/**
 * Remove one saved flag when the card still shows that value.
 * A newer click, or a different flag, is left alone.
 * @param {Record<string, { enabled?: boolean, enabledFallback?: boolean }>} overrides
 * @param {string} id
 * @param {'enabled' | 'enabledFallback'} key
 * @param {boolean} value
 */
export function clearFlagOverride(overrides, id, key, value) {
  const current = overrides[id];
  if (!current || current[key] !== value) return overrides;
  const rest = { ...current };
  delete rest[key];
  const next = { ...overrides };
  if (Object.keys(rest).length === 0) delete next[id];
  else next[id] = rest;
  return next;
}
