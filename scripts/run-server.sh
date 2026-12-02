#!/bin/zsh
# Dev launcher: pins Node 22 (better-sqlite3 is built against it).
export PATH="$HOME/.nvm/versions/node/v22.14.0/bin:$PATH"
# The copilot's Anthropic SDK reads ANTHROPIC_API_KEY. A tmux-launched non-interactive shell skips
# ~/.zshrc, so take it from an interactive zsh when the caller didn't pass it (AI settings key wins anyway).
if [[ -z "$ANTHROPIC_API_KEY" ]]; then
  key="$(zsh -ic 'print -rn -- $ANTHROPIC_API_KEY' 2>/dev/null </dev/null)"
  [[ -n "$key" ]] && export ANTHROPIC_API_KEY="$key"
  unset key
fi
cd "$(dirname "$0")/.."
exec pnpm --filter server start
