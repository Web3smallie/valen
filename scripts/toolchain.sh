# Valen toolchain guard — sourced, never executed directly.
# Selects a WORKING Node.js or fails LOUDLY. A corrupted Node binary
# (e.g. a zeroed nvm install) exits 0 printing nothing, which makes
# `npm run ...` die with zero output; the checks below turn that into
# an explicit error, then fall back to scanning nvm installs newest-first.
# Sets: VALEN_NODE (absolute path), and prepends its bin dir to PATH.

valen_pick_node() {
  # 1. Trust PATH node only if it is a real WSL binary that prints a version.
  _vnode="$(command -v node 2>/dev/null || true)"
  if [ -n "$_vnode" ]; then
    case "$_vnode" in
      /mnt/*) echo "[valen] PATH node is a Windows binary ($_vnode) — ignoring" >&2 ;;
      *)
        _vout="$("$_vnode" --version 2>/dev/null || true)"
        if [ -z "$_vout" ]; then
          echo "[valen] PATH node ($_vnode) prints nothing — broken install, ignoring" >&2
        else
          _vmajor="$(printf '%s' "$_vout" | sed 's/^v//' | cut -d. -f1)"
          case "$_vmajor" in
            ''|*[!0-9]*)
              echo "[valen] cannot parse node version from: $_vout — ignoring" >&2
              ;;
            *)
              if [ "$_vmajor" -lt 20 ]; then
                echo "[valen] PATH node $_vout too old (need 20+) — ignoring" >&2
              else
                VALEN_NODE="$_vnode"
                export PATH="$(dirname "$_vnode"):$PATH"
                echo "[valen] using node $_vout ($_vnode)"
                return 0
              fi
              ;;
          esac
        fi
        ;;
    esac
  else
    echo "[valen] no 'node' on PATH" >&2
  fi

  # 2. PATH node missing/broken/foreign: scan nvm installs newest-first.
  echo "[valen] PATH node unusable — scanning nvm installs..." >&2
  _nvm_home="${NVM_DIR:-$HOME/.nvm}/versions/node"
  if [ ! -d "$_nvm_home" ]; then
    echo "[valen] ERROR: no working node found and no nvm directory at $_nvm_home" >&2
    echo "[valen] Open a fresh terminal (nvm default must resolve) or install Node 20+." >&2
    return 1
  fi
  # shellcheck disable=SC2012
  for _dir in $(ls -d "$_nvm_home"/v* 2>/dev/null | sort -Vr); do
    _cand="$_dir/bin/node"
    [ -x "$_cand" ] || continue
    _vout="$("$_cand" --version 2>/dev/null || true)"
    [ -n "$_vout" ] || { echo "[valen] skipping dead node at $_cand (prints nothing)" >&2; continue; }
    _vmajor="$(printf '%s' "$_vout" | sed 's/^v//' | cut -d. -f1)"
    case "$_vmajor" in ''|*[!0-9]*) continue ;; esac
    [ "$_vmajor" -ge 20 ] || continue
    VALEN_NODE="$_cand"
    export PATH="$(dirname "$_cand"):$PATH"
    echo "[valen] healed: using node $_vout ($_cand); consider 'nvm alias default $(basename "$_dir")'"
    return 0
  done
  echo "[valen] ERROR: no working Node 20+ found (PATH broken, nvm scan empty)." >&2
  echo "[valen] Open a fresh terminal or run: nvm install 22 && nvm alias default 22" >&2
  return 1
}
