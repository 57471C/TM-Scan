#!/usr/bin/env bash
set -euo pipefail
DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
source "$DIR/lib.sh"
# The review app calls this detached. The delay lets that HTTP response finish
# before this script stops the Vite process that served it.
sleep "${TM_SCAN_RESTART_DELAY:-1}"
"$DIR/stop-client.sh"
"$DIR/start-client.sh"
