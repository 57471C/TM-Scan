# Shared helpers for the TM-Scan service scripts. Source this file; do not execute it.
shopt -s nullglob

if [[ -z "${TM_SCAN_ROOT:-}" ]]; then
  TM_SCAN_ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
fi

LOG_DIR=${TM_SCAN_LOG_DIR:-"$TM_SCAN_ROOT/scripts/logs"}
CLIENT_DIR="$TM_SCAN_ROOT/client"
SERVER_DIR="$TM_SCAN_ROOT/server"
SERVER_BIN="$SERVER_DIR/target/release/tm-scan"
FORBIDDEN_PORT=8080
PREFERRED_PORT=5173

dry_run() {
  [[ "${TM_SCAN_DRY_RUN:-}" == "1" ]]
}

log_line() {
  local line
  line="$(date -Iseconds) $*"
  mkdir -p "$LOG_DIR"
  printf '%s\n' "$line" >> "$LOG_DIR/admin.log"
  printf '%s\n' "$line"
}

refuse_forbidden_port() {
  if [[ "$1" == "$FORBIDDEN_PORT" ]]; then
    echo "Refusing port ${FORBIDDEN_PORT}." >&2
    exit 1
  fi
}

port_listening() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
}

# Prefer 5173. If it is busy, use the next free port in 5173-5199. Never 8080.
choose_client_port() {
  local requested=${1:-$PREFERRED_PORT}
  local port
  refuse_forbidden_port "$requested"
  if ! port_listening "$requested"; then
    printf '%s\n' "$requested"
    return 0
  fi
  for port in $(seq 5173 5199); do
    if [[ "$port" == "$FORBIDDEN_PORT" ]]; then
      continue
    fi
    if ! port_listening "$port"; then
      printf '%s\n' "$port"
      return 0
    fi
  done
  echo "No free port for the Vite client." >&2
  return 1
}

# A process can exit between the listing and this read. Redirecting tr
# does not hide the shell's own "No such file" message, so the group does.
read_cmdline() {
  { tr '\0' ' ' <"$1" || true; } 2>/dev/null
}

# State character from /proc/pid/stat. Empty when the process has already gone.
proc_state() {
  local stat rest
  [[ -r "/proc/$1/stat" ]] || return 0
  stat=$(<"/proc/$1/stat") || return 0
  rest=${stat#*)}
  [[ "$rest" == "$stat" ]] && return 0
  printf '%s' "${rest:1:1}"
}

# Parent pid. The comm field can contain spaces, so this cuts at the closing paren.
ppid_of() {
  local stat rest
  [[ -r "/proc/$1/stat" ]] || return 0
  stat=$(<"/proc/$1/stat") || return 0
  rest=${stat#*)}
  [[ "$rest" == "$stat" ]] && return 0
  set -- $rest
  printf '%s' "${2:-}"
}

# pgrep -f treats the pattern as a regex. Keep a filesystem path literal.
escape_pgrep() {
  local raw=$1
  raw=${raw//\\/\\\\}
  raw=${raw//./\\.}
  raw=${raw//[/\\[}
  raw=${raw//]/\\]}
  raw=${raw//^/\\^}
  raw=${raw//\$/\\$}
  raw=${raw//\*/\\*}
  raw=${raw//+/\\+}
  raw=${raw//\?/\\?}
  raw=${raw//(/\\(}
  raw=${raw//)/\\)}
  raw=${raw//\{/\\\{}
  raw=${raw//\|/\\|}
  printf '%s' "$raw"
}

# True when this process is the tm-scan server, whoever started it.
# A replaced binary stays matched: readlink appends " (deleted)".
# argv0 is the server binary even when /proc/pid/exe cannot be read.
is_server_process() {
  local exe=$1
  local cmd=$2
  local base argv0
  base=${exe% (deleted)}
  base=${base##*/}
  if [[ "$base" == "tm-scan" ]]; then
    return 0
  fi
  [[ -z "$cmd" ]] && return 1
  argv0=${cmd%% *}
  argv0=${argv0##*/}
  [[ "$argv0" == "tm-scan" ]]
}

# One pgrep for the tm-scan comm name, then the same exe/argv0 check as before.
# Walking every /proc entry from the shell forks awk, tr, and readlink per process.
server_pids() {
  local pid state exe cmd
  local -a found=()
  while read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    [[ "$pid" == "$$" || "$pid" == "$PPID" ]] && continue
    state=$(proc_state "$pid")
    [[ "$state" == "Z" || -z "$state" ]] && continue
    exe=$(readlink "/proc/$pid/exe" 2>/dev/null || true)
    cmd=$(read_cmdline "/proc/$pid/cmdline")
    if is_server_process "$exe" "$cmd"; then
      found+=("$pid")
    fi
  done < <(pgrep -x tm-scan || true)
  if ((${#found[@]})); then
    printf '%s\n' "${found[@]}" | sort -n
  fi
}

# True when this process is the Vite dev server for this client, whoever started it.
# The dev tree is `npm run dev`, `sh -c vite dev`, and `node …/vite`.
# Another project's Vite, and port 8080, are left alone.
is_client_process() {
  local exe=$1
  local cmd=$2
  local cwd=$3
  local base
  if [[ "$cmd" == *"--port 8080"* || "$cmd" == *"--port=8080"* || "$cmd" == *":8080"* ]]; then
    return 1
  fi
  if [[ "$cmd" == *"/LS-Marker/"* || "$cmd" == *"/LS-Marker "* || "$cwd" == *"/LS-Marker"* || "$exe" == *"/LS-Marker/"* ]]; then
    return 1
  fi
  local here=0
  if [[ "$cwd" == "$CLIENT_DIR" || "$cwd" == "$CLIENT_DIR"/* ]]; then
    here=1
  elif [[ "$cmd" == *"$CLIENT_DIR/"* || "$cmd" == *"$CLIENT_DIR "* || "$cmd" == *"$CLIENT_DIR" ]]; then
    here=1
  elif [[ "$exe" == "$CLIENT_DIR/"* || "$exe" == "$CLIENT_DIR "* ]]; then
    here=1
  fi
  [[ "$here" == 0 ]] && return 1
  if [[ "$cmd" == *"npm run dev"* ]]; then
    return 0
  fi
  base=${exe% (deleted)}
  base=${base##*/}
  if [[ "$base" == "vite" || "$base" == "vite.js" ]]; then
    return 0
  fi
  if [[ "$cmd" == *"/vite.js"* || "$cmd" == *"/vite/bin/vite"* || "$cmd" == *"/.bin/vite"* || "$cmd" == *"/node_modules/vite/"* ]]; then
    return 0
  fi
  base=${cmd%% *}
  base=${base##*/}
  if [[ "$base" == "vite" || "$base" == "vite.js" ]]; then
    return 0
  fi
  if [[ "$base" == "sh" || "$base" == "bash" || "$base" == "dash" ]]; then
    if [[ "$cmd" == *"vite dev"* || "$cmd" == *" vite "* || "$cmd" == *" vite" ]]; then
      return 0
    fi
  fi
  return 1
}

# Remember a Vite dev process and the npm/sh parents above it.
# Those parents omit the client path from their command line, so pgrep cannot see them.
append_client_chain() {
  local pid=$1 exe cmd cwd state
  while [[ "$pid" =~ ^[0-9]+$ && "$pid" -gt 1 ]]; do
    [[ -n "${seen[$pid]:-}" ]] && return 0
    seen[$pid]=1
    [[ "$pid" == "$$" || "$pid" == "$PPID" ]] && return 0
    state=$(proc_state "$pid")
    [[ -z "$state" ]] && return 0
    exe=$(readlink "/proc/$pid/exe" 2>/dev/null || true)
    cmd=$(read_cmdline "/proc/$pid/cmdline")
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    if [[ "$state" != "Z" ]] && is_client_process "$exe" "$cmd" "$cwd"; then
      found+=("$pid")
    fi
    pid=$(ppid_of "$pid")
  done
}

# One pgrep for command lines that name this client directory, then the parent chain.
# esbuild matches the path and is dropped by is_client_process. Another project's Vite does not match.
client_pids() {
  local pid pattern
  local -a found=()
  declare -A seen=()
  pattern=$(escape_pgrep "${CLIENT_DIR}/")
  while read -r pid; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    append_client_chain "$pid"
  done < <(pgrep -f -- "$pattern" || true)
  if ((${#found[@]})); then
    printf '%s\n' "${found[@]}" | sort -n | awk 'NF && !seen[$1]++'
  fi
}

join_pids() {
  awk 'NF && !seen[$1]++ { if (out) out = out "," $1; else out = $1 } END { printf "%s", out }'
}

kill_pids() {
  local signal=$1
  local pid
  shift
  while read -r pid; do
    [[ -z "$pid" ]] && continue
    kill "$signal" "$pid" 2>/dev/null || true
  done
}

# Ask every tm-scan process to finish the PDF it is on, then exit.
# SIGTERM is that request. SIGKILL is only after the grace period, so a stuck
# process cannot block the next Start. The lock is released when the holder exits.
stop_server() {
  local pids left i tries grace
  pids=$(server_pids | join_pids)
  if [[ -z "$pids" ]]; then
    log_line "stop-server: not running"
    return 0
  fi
  if dry_run; then
    log_line "stop-server: dry-run pids=$pids"
    return 0
  fi
  log_line "stop-server: stopping pids=$pids"
  server_pids | kill_pids -TERM
  grace=${TM_SCAN_STOP_GRACE_SECS:-180}
  case "$grace" in
    ''|*[!0-9]*) grace=180 ;;
  esac
  tries=$((grace * 4))
  if [[ "$tries" -lt 1 ]]; then
    tries=1
  fi
  left=$(server_pids | join_pids)
  if [[ -n "$left" ]]; then
    for i in $(seq 1 "$tries"); do
      sleep 0.25
      left=$(server_pids | join_pids)
      [[ -z "$left" ]] && break
    done
  fi
  if [[ -n "$left" ]]; then
    server_pids | kill_pids -KILL
    sleep 0.2
    left=$(server_pids | join_pids)
  fi
  if [[ -n "$left" ]]; then
    log_line "stop-server: killed pids=$pids still running pids=$left"
    return 1
  fi
  log_line "stop-server: stopped pids=$pids"
}

start_server() {
  local pids
  pids=$(server_pids | join_pids)
  if [[ -n "$pids" ]]; then
    log_line "start-server: already running pids=$pids"
    return 0
  fi
  if [[ ! -x "$SERVER_BIN" ]]; then
    log_line "start-server: missing $SERVER_BIN"
    echo "Release binary missing. Build the Rust server first." >&2
    return 1
  fi
  if dry_run; then
    log_line "start-server: dry-run command=$SERVER_BIN"
    return 0
  fi
  mkdir -p "$LOG_DIR"
  (
    cd "$SERVER_DIR"
    setsid nohup "$SERVER_BIN" >> "$LOG_DIR/server.log" 2>&1 < /dev/null &
    printf '%s\n' "$!" > "$LOG_DIR/server.pid"
    log_line "start-server: started pid=$!"
  )
}

# Vite's environment does not source a login shell, so rustup's cargo is
# often missing from PATH. The toolchain still lives in ~/.cargo/bin.
cargo_path() {
  if command -v cargo >/dev/null 2>&1; then
    printf '%s' "$PATH"
    return 0
  fi
  local bin=${CARGO_HOME:-${HOME:-}/.cargo}/bin
  if [[ -x "$bin/cargo" ]]; then
    printf '%s' "$bin:$PATH"
    return 0
  fi
  return 1
}

build_server() {
  if dry_run; then
    log_line "build-server: dry-run cargo build --release"
    return 0
  fi
  local found
  if ! found=$(cargo_path); then
    log_line "build-server: cargo was not found"
    echo "cargo was not found." >&2
    return 1
  fi
  (cd "$SERVER_DIR" && PATH="$found" cargo build --release)
  log_line "build-server: built $SERVER_BIN"
}

stop_client() {
  local pids left i
  pids=$(client_pids | join_pids)
  if [[ -z "$pids" ]]; then
    log_line "stop-client: not running"
    return 0
  fi
  if dry_run; then
    log_line "stop-client: dry-run pids=$pids"
    return 0
  fi
  client_pids | kill_pids -TERM
  for i in $(seq 1 20); do
    left=$(client_pids | join_pids)
    [[ -z "$left" ]] && break
    sleep 0.2
  done
  if [[ -n "${left:-}" ]]; then
    client_pids | kill_pids -KILL
    sleep 0.2
    left=$(client_pids | join_pids)
  fi
  if [[ -n "${left:-}" ]]; then
    log_line "stop-client: killed pids=$pids still running pids=$left"
    return 1
  fi
  log_line "stop-client: killed pids=$pids"
}

start_client() {
  local pids port
  pids=$(client_pids | join_pids)
  if [[ -n "$pids" ]]; then
    if dry_run; then
      log_line "start-client: dry-run already running pids=$pids command=npm run dev -- --host --port ${PREFERRED_PORT} --strictPort"
      return 0
    fi
    log_line "start-client: already running pids=$pids"
    return 0
  fi
  port=$(choose_client_port "${1:-$PREFERRED_PORT}")
  refuse_forbidden_port "$port"
  if dry_run; then
    log_line "start-client: dry-run command=npm run dev -- --host --port ${port} --strictPort"
    return 0
  fi
  mkdir -p "$LOG_DIR"
  (
    cd "$CLIENT_DIR"
    setsid nohup npm run dev -- --host --port "$port" --strictPort >> "$LOG_DIR/client.log" 2>&1 < /dev/null &
    printf '%s\n' "$!" > "$LOG_DIR/client.pid"
    log_line "start-client: started pid=$! port=$port command=npm run dev -- --host --port ${port} --strictPort"
  )
}

build_client() {
  if dry_run; then
    log_line "build-client: dry-run npm run build"
    return 0
  fi
  (cd "$CLIENT_DIR" && npm run build)
  log_line "build-client: built"
}
