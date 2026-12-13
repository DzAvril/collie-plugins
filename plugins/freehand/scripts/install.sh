#!/usr/bin/env bash
set -euo pipefail

# Isolated installer for the Collie FreeHand ACP plugin.
# Installs `freehand-ai` into an isolated environment under the plugin's state directory
# and links a managed `collie-freehand-acp` launcher shim without touching global Python
# packages or ~/.freehand.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MANAGED_MARKER="# managed-by: collie-plugin-freehand"

STATE_DIR="${FREEHAND_PLUGIN_STATE_DIR:-}"
if [[ -z "${STATE_DIR}" ]]; then
  if [[ -n "${COLLIE_PLUGIN_DIR:-}" ]]; then
    STATE_DIR="${COLLIE_PLUGIN_DIR}/.state"
  else
    COLLIE_ROOT="${COLLIE_HOME:-${COLLIE_DIR:-${HOME}/.collie}}"
    STATE_DIR="${COLLIE_ROOT}/plugins/freehand/.state"
  fi
fi

BIN_DIR="${FREEHAND_PLUGIN_BIN_DIR:-${HOME}/.local/bin}"
INSTALLER="${FREEHAND_INSTALLER:-auto}"
PACKAGE_SPEC="${FREEHAND_INSTALL_SPEC:-freehand-ai}"
PYTHON_BIN="${FREEHAND_PYTHON:-}"
UPGRADE=0
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Install Microsoft FreeHand (`freehand-ai`) into an isolated plugin state directory
and create the `collie-freehand-acp` launcher shim.

Options:
  --state-dir DIR       Isolated state/venv directory (default: ~/.collie/plugins/freehand/.state)
  --bin-dir DIR         Directory for `collie-freehand-acp` shim (default: ~/.local/bin)
  --installer MODE      auto | uv | venv | pipx (default: auto)
  --package SPEC        PyPI package spec or local wheel/path (default: freehand-ai)
  --python BIN          Python >= 3.10 interpreter to use
  --upgrade             Upgrade an existing installation in place
  --dry-run             Print planned actions without writing files
  -h, --help            Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --state-dir) STATE_DIR="$2"; shift 2 ;;
    --bin-dir) BIN_DIR="$2"; shift 2 ;;
    --installer) INSTALLER="$2"; shift 2 ;;
    --package) PACKAGE_SPEC="$2"; shift 2 ;;
    --python) PYTHON_BIN="$2"; shift 2 ;;
    --upgrade) UPGRADE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

find_python() {
  if [[ -n "${PYTHON_BIN}" ]]; then
    if ! command -v "${PYTHON_BIN}" >/dev/null 2>&1; then
      echo "error: specified python not found: ${PYTHON_BIN}" >&2
      exit 1
    fi
    if ! "${PYTHON_BIN}" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'; then
      echo "error: Python >= 3.10 is required (${PYTHON_BIN} is older)" >&2
      exit 1
    fi
    echo "${PYTHON_BIN}"
    return 0
  fi

  local cand
  for cand in python3 python3.13 python3.12 python3.11 python3.10; do
    if command -v "${cand}" >/dev/null 2>&1; then
      if "${cand}" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
        command -v "${cand}"
        return 0
      fi
    fi
  done

  echo "error: Python >= 3.10 is required to install freehand-ai." >&2
  exit 1
}

choose_installer() {
  case "${INSTALLER}" in
    auto)
      if command -v uv >/dev/null 2>&1; then
        echo "uv"
      else
        echo "venv"
      fi
      ;;
    uv|venv|pipx)
      if [[ "${INSTALLER}" == "uv" ]] && ! command -v uv >/dev/null 2>&1; then
        echo "error: --installer uv requested but 'uv' is not on PATH" >&2
        exit 1
      fi
      if [[ "${INSTALLER}" == "pipx" ]] && ! command -v pipx >/dev/null 2>&1; then
        echo "error: --installer pipx requested but 'pipx' is not on PATH" >&2
        exit 1
      fi
      echo "${INSTALLER}"
      ;;
    *)
      echo "error: unsupported --installer ${INSTALLER} (expected auto, uv, venv, or pipx)" >&2
      exit 2
      ;;
  esac
}

RESOLVED_INSTALLER="$(choose_installer)"
RESOLVED_PYTHON="$(find_python)"
VENV_DIR="${STATE_DIR}/venv"
PIPX_DIR="${STATE_DIR}/pipx"
FREEHAND_HOME_DIR="${STATE_DIR}/home"
SHIM_PATH="${BIN_DIR}/collie-freehand-acp"

if [[ "${DRY_RUN}" -eq 1 ]]; then
  cat <<EOF
dry-run:
  plugin_dir:    ${PLUGIN_DIR}
  state_dir:     ${STATE_DIR}
  freehand_home: ${FREEHAND_HOME_DIR}
  installer:     ${RESOLVED_INSTALLER}
  python:        ${RESOLVED_PYTHON}
  package:       ${PACKAGE_SPEC}
  shim:          ${SHIM_PATH}
EOF
  exit 0
fi

# Never overwrite an unmanaged file in BIN_DIR.
if [[ -e "${SHIM_PATH}" || -L "${SHIM_PATH}" ]]; then
  if ! grep -Fq "${MANAGED_MARKER}" "${SHIM_PATH}" 2>/dev/null; then
    echo "error: refusing to overwrite unmanaged file at ${SHIM_PATH}" >&2
    exit 1
  fi
fi

mkdir -p "${STATE_DIR}" "${FREEHAND_HOME_DIR}" "${BIN_DIR}"
chmod 700 "${FREEHAND_HOME_DIR}"

install_freehand() {
  case "${RESOLVED_INSTALLER}" in
    uv)
      if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
        uv venv --python "${RESOLVED_PYTHON}" "${VENV_DIR}"
      fi
      if [[ "${UPGRADE}" -eq 1 ]]; then
        uv pip install --python "${VENV_DIR}/bin/python" --upgrade "${PACKAGE_SPEC}"
      else
        uv pip install --python "${VENV_DIR}/bin/python" "${PACKAGE_SPEC}"
      fi
      FREEHAND_EXEC="${VENV_DIR}/bin/freehand"
      ;;
    venv)
      if [[ ! -x "${VENV_DIR}/bin/python" ]]; then
        if ! "${RESOLVED_PYTHON}" -m venv "${VENV_DIR}" 2>/dev/null; then
          rm -rf "${VENV_DIR}"
          "${RESOLVED_PYTHON}" -m venv --without-pip "${VENV_DIR}"
        fi
      fi
      local pip_args=(install --disable-pip-version-check)
      if [[ "${UPGRADE}" -eq 1 ]]; then
        pip_args+=(--upgrade)
      fi
      if "${VENV_DIR}/bin/python" -m pip --version >/dev/null 2>&1; then
        "${VENV_DIR}/bin/python" -m pip "${pip_args[@]}" "${PACKAGE_SPEC}"
      elif "${RESOLVED_PYTHON}" -m pip --help 2>/dev/null | grep -Eq '(^|[[:space:]])--python([[:space:]]|$)'; then
        "${RESOLVED_PYTHON}" -m pip --python "${VENV_DIR}/bin/python" "${pip_args[@]}" "${PACKAGE_SPEC}"
      else
        echo "error: venv created without pip and host pip lacks --python; install uv or python3-venv." >&2
        exit 1
      fi
      FREEHAND_EXEC="${VENV_DIR}/bin/freehand"
      ;;
    pipx)
      mkdir -p "${PIPX_DIR}/bin"
      if [[ "${UPGRADE}" -eq 1 ]]; then
        PIPX_HOME="${PIPX_DIR}" PIPX_BIN_DIR="${PIPX_DIR}/bin" \
          pipx install --force --python "${RESOLVED_PYTHON}" "${PACKAGE_SPEC}"
      else
        PIPX_HOME="${PIPX_DIR}" PIPX_BIN_DIR="${PIPX_DIR}/bin" \
          pipx install --python "${RESOLVED_PYTHON}" "${PACKAGE_SPEC}"
      fi
      FREEHAND_EXEC="${PIPX_DIR}/bin/freehand"
      ;;
  esac
}

FREEHAND_EXEC=""
install_freehand

if [[ ! -x "${FREEHAND_EXEC}" ]]; then
  echo "error: installation succeeded but 'freehand' binary was not found at ${FREEHAND_EXEC}" >&2
  exit 1
fi

# Write managed launcher shim atomically (chmod 0755, no group/other write).
TMP_SHIM="${SHIM_PATH}.tmp.$$"
cat > "${TMP_SHIM}" <<EOF
#!/usr/bin/env bash
${MANAGED_MARKER}
set -euo pipefail
export FREEHAND_PLUGIN_DIR=$(printf '%q' "${PLUGIN_DIR}")
export FREEHAND_PLUGIN_STATE_DIR=$(printf '%q' "${STATE_DIR}")
exec $(printf '%q' "${RESOLVED_PYTHON}") $(printf '%q' "${PLUGIN_DIR}/bin/freehand-acp") "\$@"
EOF
chmod 755 "${TMP_SHIM}"
mv -f "${TMP_SHIM}" "${SHIM_PATH}"

# Record managed shim path verbatim (no shell eval on uninstall).
SHIM_META="${STATE_DIR}/install.shim"
TMP_META="${SHIM_META}.tmp.$$"
printf '%s\n' "${SHIM_PATH}" > "${TMP_META}"
chmod 600 "${TMP_META}"
mv -f "${TMP_META}" "${SHIM_META}"

VERSION_OUT="$("${FREEHAND_EXEC}" --version 2>&1 || true)"
"${SHIM_PATH}" --models --json >/dev/null

echo "Installed FreeHand plugin (${VERSION_OUT:-freehand}) in isolated state dir: ${STATE_DIR}"
echo "Launcher shim: ${SHIM_PATH}"
echo "Isolated FREEHAND_HOME: ${FREEHAND_HOME_DIR}"
