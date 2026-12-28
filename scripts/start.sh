#!/bin/sh
# Production start for the controller server (launchd, systemd, or by hand). POSIX sh, so it runs on
# macOS and Linux alike.
#
#  - Reads settings from $SPINDLEMATE_ENV_FILE (default ~/.config/spindlemate/env; see
#    scripts/env.example), else from the old name's ~/.config/makera-controller/env. Variables
#    already set in the environment win over the file.
#  - Uses $NODE_BIN, else `node` on PATH, and refuses to start on a Node major other than the one in
#    .nvmrc (better-sqlite3 is a native module built for one Node version).
#  - With $LOG_FILE set, appends output there, and first moves a log over 50 MB to <file>.1.
#  - Serves the web app from packages/web/dist: run `pnpm build` after an update.
set -eu

repo="$(cd "$(dirname "$0")/.." && pwd)"
env_file="${SPINDLEMATE_ENV_FILE:-${MC_ENV_FILE:-$HOME/.config/spindlemate/env}}"
# Settings from before the rename, until install-service.sh --load moves them.
old_env="$HOME/.config/makera-controller/env"
if [ -z "${SPINDLEMATE_ENV_FILE:-}${MC_ENV_FILE:-}" ] && [ ! -f "$env_file" ] && [ -f "$old_env" ]; then env_file="$old_env"; fi

if [ -f "$env_file" ]; then
  # Load the file without overriding variables the caller set.
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    case "$key" in *[!A-Za-z0-9_]* | '') echo "start.sh: ignoring bad line in $env_file: $key" >&2; continue ;; esac
    eval "isset=\${$key+x}"
    [ -n "$isset" ] && continue
    value="${line#*=}"
    export "$key=$value"
  done < "$env_file"
fi

node="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$node" ] || [ ! -x "$node" ]; then
  echo "start.sh: node not found. Set NODE_BIN in $env_file or put node on PATH." >&2
  exit 78
fi
want="$(cut -d. -f1 < "$repo/.nvmrc" | tr -d 'v \n')"
have="$("$node" -p 'process.versions.node.split(".")[0]')"
if [ "$have" != "$want" ]; then
  echo "start.sh: $node is Node $have; this server needs Node $want (see .nvmrc)." >&2
  exit 78
fi

if [ ! -f "$repo/packages/web/dist/index.html" ]; then
  echo "start.sh: the web app isn't built. Run: (cd $repo && pnpm install && pnpm build)" >&2
  exit 78
fi

if [ -n "${LOG_FILE:-}" ]; then
  mkdir -p "$(dirname "$LOG_FILE")"
  if [ -f "$LOG_FILE" ] && [ "$(wc -c < "$LOG_FILE")" -gt 52428800 ]; then mv -f "$LOG_FILE" "$LOG_FILE.1"; fi
  exec >> "$LOG_FILE" 2>&1
fi

cd "$repo"
exec "$node" --import tsx packages/server/src/main.ts
