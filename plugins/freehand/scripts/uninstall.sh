#!/usr/bin/env bash
set -euo pipefail

# Traceless uninstaller for the Collie FreeHand ACP plugin.
# Removes ONLY the plugin's isolated runtime/state directory and the managed
# `collie-freehand-acp` launcher shim. Never touches global Python packages,
# global ~/.freehand, or any unmanaged binary.

MANAGED_MARKER="# managed-by: collie-plugin-freehand"

COLLIE_ROOT="${COLLIE_HOME:-${COLLIE_DIR:-${HOME}/.collie}}"
STATE_DIR="${FREEHAND_PLUGIN_STATE_DIR:-}"
if [[ -z "${STATE_DIR}" ]]; then
  if [[ -n "${COLLIE_PLUGIN_DIR:-}" ]]; then
    STATE_DIR="${COLLIE_PLUGIN_DIR}/.state"
  else
    STATE_DIR="${COLLIE_ROOT}/plugins/freehand/.state"
  fi
fi

BIN_DIR="${FREEHAND_PLUGIN_BIN_DIR:-${HOME}/.local/bin}"
CONFIG_FILE="${FREEHAND_CONFIG_FILE:-${COLLIE_CONFIG_FILE:-${COLLIE_ROOT}/freehand/config.json}}"
KEEP_STATE=0
PURGE_CONFIG=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: uninstall.sh [options]

Remove the isolated FreeHand runtime, plugin state directory, and managed
`collie-freehand-acp` launcher shim without touching global ~/.freehand.

Options:
  --state-dir DIR   Isolated state/venv directory (default: ~/.collie/plugins/freehand/.state)
  --bin-dir DIR     Directory containing `collie-freehand-acp` shim (default: ~/.local/bin)
  --keep-state      Keep isolated FREEHAND_HOME sessions/config, removing only runtime and shim
  --purge           Also remove ~/.collie/freehand/config.json (and empty parent dir)
  --dry-run         Print planned removals without deleting files
  -h, --help        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --keep-state) KEEP_STATE=1; shift ;;
    --purge) PURGE_CONFIG=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SHIM_CANDIDATES=("${BIN_DIR}/collie-freehand-acp")
SHIM_META="${STATE_DIR}/install.shim"
if [[ -f "${SHIM_META}" ]]; then
  IFS= read -r RECORDED_SHIM < "${SHIM_META}" || true
  if [[ -n "${RECORDED_SHIM}" && "${RECORDED_SHIM}" != "${BIN_DIR}/collie-freehand-acp" ]]; then
    SHIM_CANDIDATES+=("${RECORDED_SHIM}")
  fi
fi

remove_managed_shim() {
  local target="$1"
  if [[ ! -e "${target}" && ! -L "${target}" ]]; then
    return 0
  fi
  if ! grep -Fq "${MANAGED_MARKER}" "${target}" 2>/dev/null; then
    echo "skip: ${target} does not carry managed marker; leaving untouched" >&2
    return 0
  fi
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "dry-run: remove managed shim ${target}"
  else
    rm -f "${target}"
    echo "Removed managed shim: ${target}"
  fi
}

for shim in "${SHIM_CANDIDATES[@]}"; do
  remove_managed_shim "${shim}"
done

if [[ -d "${STATE_DIR}" ]]; then
  if [[ "${KEEP_STATE}" -eq 1 ]]; then
    for sub in venv pipx install.shim; do
      if [[ -e "${STATE_DIR}/${sub}" ]]; then
        if [[ "${DRY_RUN}" -eq 1 ]]; then
          echo "dry-run: remove ${STATE_DIR}/${sub}"
        else
          rm -rf "${STATE_DIR}/${sub}"
        fi
      fi
    done
    echo "Removed FreeHand runtime under ${STATE_DIR} (kept isolated state in ${STATE_DIR}/home)."
  else
    if [[ "${DRY_RUN}" -eq 1 ]]; then
      echo "dry-run: remove ${STATE_DIR}"
    else
      rm -rf "${STATE_DIR}"
      echo "Removed isolated FreeHand state directory: ${STATE_DIR}"
    fi
  fi
else
  echo "No isolated state directory found at ${STATE_DIR}."
fi

if [[ "${PURGE_CONFIG}" -eq 1 && -f "${CONFIG_FILE}" ]]; then
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "dry-run: remove ${CONFIG_FILE}"
  else
    rm -f "${CONFIG_FILE}"
    echo "Removed plugin config file: ${CONFIG_FILE}"
    CFG_PARENT="$(dirname "${CONFIG_FILE}")"
    if [[ "$(basename "${CFG_PARENT}")" == "freehand" ]]; then
      rmdir "${CFG_PARENT}" 2>/dev/null || true
    fi
  fi
fi
