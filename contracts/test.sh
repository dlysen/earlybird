#!/usr/bin/env bash
# Sync contracts/ (source of truth) into the shared chain/ workspace and run the earlybird Foundry suite.
#   contracts/src/*.sol   -> chain/src/earlybird/        (verbatim; same-folder "./X.sol" imports still resolve)
#   contracts/test/*.sol  -> chain/test/earlybird/       ("../src/X.sol" rewritten to "../../src/earlybird/X.sol")
#   contracts/script/*.sol -> chain/script/earlybird/    (same rewrite)
# Fork tests read BSC_FORK_URL; it defaults to NODE_HTTP_URL from ../.env (never printed).
# Usage: contracts/test.sh [extra forge test args, e.g. --match-test v2 -vvv | --gas-report]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../.." && pwd)"   # /volume2/ClaudeOs (or /Volumes/ClaudeOs on the Mac)
chain="$root/chain"

mkdir -p "$chain/src/earlybird" "$chain/test/earlybird" "$chain/script/earlybird"
cp "$here"/src/*.sol "$chain/src/earlybird/"
for d in test script; do
  for f in "$here"/$d/*.sol; do
    sed -E '/^import/ s#"\.\./src/([A-Za-z0-9_]+\.sol)"#"../../src/earlybird/\1"#' "$f" > "$chain/$d/earlybird/$(basename "$f")"
  done
done

if [ -z "${BSC_FORK_URL:-}" ] && [ -f "$here/../.env" ]; then
  BSC_FORK_URL="$(grep -E '^NODE_HTTP_URL=' "$here/../.env" | head -1 | cut -d= -f2-)"
fi
export BSC_FORK_URL="${BSC_FORK_URL:-}"
[ -z "$BSC_FORK_URL" ] && echo "BSC_FORK_URL not set: fork tests will be skipped" >&2

export PATH="$HOME/.foundry/bin:$PATH"
cd "$chain"
forge test --match-path 'test/earlybird/*' "$@" 2>&1 | sed "s#${BSC_FORK_URL:-__none__}#<rpc>#g"
