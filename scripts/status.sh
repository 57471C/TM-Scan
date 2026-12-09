#!/usr/bin/env bash
set -euo pipefail
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$DIR/lib.sh"
server=$(server_pids | join_pids)
client=$(client_pids | join_pids)
if [[ -n "$server" ]]; then
  printf 'Rust server running (%s)\n' "$server"
else
  printf 'Rust server stopped\n'
fi
if [[ -n "$client" ]]; then
  printf 'Vite client running (%s)\n' "$client"
else
  printf 'Vite client stopped\n'
fi
