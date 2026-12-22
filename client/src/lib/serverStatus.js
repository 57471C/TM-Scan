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

/**
 * The Vite dev server line from scripts/status.sh.
 * @param {string} statusText
 * @returns {{ running: boolean, known: boolean, detail: string }}
 */
export function viteClientState(statusText) {
  const line = String(statusText || '')
    .split('\n')
    .map((row) => row.trim())
    .find((row) => row.toLowerCase().startsWith('vite client'));
  if (!line) {
    return { running: false, known: false, detail: 'Vite client status unknown' };
  }
  return {
    running: /^vite client running\b/i.test(line),
    known: true,
    detail: line
  };
}

/**
 * Settings service buttons. A busy action locks every button. Vite Build stays
 * off while the dev server is up, because that build rewrites the files it is using.
 * @param {{ id: string, pending?: string, serverRunning: boolean, clientRunning: boolean, clientKnown: boolean }} state
 */
export function adminButtonEnabled(state) {
  if (state.pending) return false;
  if (state.id === 'stop-server') return state.serverRunning;
  if (state.id === 'stop-client') return state.clientRunning;
  if (state.id === 'build-client') return state.clientKnown && !state.clientRunning;
  return true;
}

/**
 * @param {{ id: string, pending?: string, serverRunning: boolean, clientRunning: boolean, clientKnown: boolean }} state
 */
export function adminButtonTitle(state) {
  if (adminButtonEnabled(state)) return '';
  if (state.pending) return 'Wait for the current action to finish';
  if (state.id === 'stop-server' || state.id === 'stop-client') return 'Already stopped';
  if (state.id === 'build-client') return 'Stop the Vite client before building';
  return '';
}
