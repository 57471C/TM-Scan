/** How often the Stats page asks for a new summary while it is visible. */
export const STATS_REFRESH_MS = 30_000;

/**
 * Milliseconds until the next stats fetch.
 * Hidden tabs and a failed previous fetch wait.
 * @param {{ ok?: boolean, visible?: boolean, updatedAt?: number, now?: number, interval?: number }} state
 * @returns {number | null}
 */
export function statsRefreshDelay(state) {
  if (!state?.ok || !state.visible) return null;
  const updatedAt = state.updatedAt;
  const now = state.now;
  if (!Number.isFinite(updatedAt) || !Number.isFinite(now)) return null;
  const interval = Number.isFinite(state.interval) ? state.interval : STATS_REFRESH_MS;
  return Math.max(0, interval - (now - updatedAt));
}

/**
 * @param {number} updatedAt
 * @param {number} now
 */
export function statsUpdatedLabel(updatedAt, now) {
  const elapsed = Number.isFinite(updatedAt) && Number.isFinite(now) ? now - updatedAt : 0;
  const seconds = Math.max(0, Math.floor(elapsed / 1000));
  return `updated ${seconds}s ago`;
}
