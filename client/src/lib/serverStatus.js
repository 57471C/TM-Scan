/**
 * The Rust scan watcher line from scripts/status.sh.
 * @param {string} statusText
 * @returns {{ running: boolean, detail: string }}
 */
export function rustServerState(statusText) {
  const line = String(statusText || '')
    .split('\n')
    .map((row) => row.trim())
    .find((row) => row.toLowerCase().startsWith('rust server'));
  if (!line) {
    return { running: false, detail: 'Rust server status unknown' };
  }
  return {
    running: /^rust server running\b/i.test(line),
    detail: line
  };
}
