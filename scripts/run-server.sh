#!/bin/zsh
# Dev launcher: pins Node 22 (better-sqlite3 is built against it).
export PATH="$HOME/.nvm/versions/node/v22.14.0/bin:$PATH"
cd "$(dirname "$0")/.."
exec pnpm --filter server start
