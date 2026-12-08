#!/usr/bin/env bash
# Valen local startup that cannot die silently. Validates the toolchain
# LOUDLY (a corrupted node binary otherwise makes `npm run ...` exit 0
# with zero output), heals to a working nvm Node when needed, then runs
# the orchestrator directly — no dependency on npm itself working.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=toolchain.sh
. "$ROOT/scripts/toolchain.sh"
valen_pick_node || exit 1
exec "$VALEN_NODE" "$ROOT/scripts/local-up.mjs" "$@"
