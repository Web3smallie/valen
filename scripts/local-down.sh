#!/usr/bin/env bash
# Valen local shutdown with the same loud toolchain guard as local-up.sh.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=toolchain.sh
. "$ROOT/scripts/toolchain.sh"
valen_pick_node || exit 1
exec "$VALEN_NODE" "$ROOT/scripts/local-down.mjs" "$@"
