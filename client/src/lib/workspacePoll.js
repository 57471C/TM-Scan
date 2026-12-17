/** Reload intake, review, and exceptions so a drop shows up within a few seconds. */
export const WORKSPACE_POLL_MS = 2000;

/**
 * Server Live/Off indicator. This does not reload the document list.
 * The scanner's own processing poll stays in server config.
 */
export const SERVER_STATUS_POLL_MS = 15000;

/** Folders the review client reloads on its own. Processed follows the scanner. */
export const WORKSPACE_POLL_FOLDERS = ['intake', 'review', 'exceptions'];

/** @param {string} folder */
export function pollsWorkspace(folder) {
  return WORKSPACE_POLL_FOLDERS.includes(folder);
}
