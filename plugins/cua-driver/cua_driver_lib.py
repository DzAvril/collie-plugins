"""Shared Python 3 stdlib helpers for the Collie `cua-driver` plugin.

Keeps configuration loading, strict validation, binary detection, desktop/headless
session detection, managed shim/skill installation, and safe MCP launch planning
in a single lightweight module with zero third-party dependencies.

Design guarantees:
- Never mutates global agent configs (~/.claude/settings.json, ~/.codex/config.toml).
- Fails closed on invalid permission modes, missing bounded capability manifests,
  or unauthorized CLI privilege-escalation arguments.
- Explicitly rejects and warns against the deprecated, vulnerable `cuabot` package.
"""
from __future__ import annotations

import json
import os
import platform
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib import error as urlerror, request as urlrequest

PLUGIN_ID = "cua-driver"
PLUGIN_VERSION = "0.1.0"
OFFICIAL_INSTALL_SCRIPT_URL = "https://cua.ai/driver/install.sh"
OFFICIAL_WINDOWS_INSTALL_URL = "https://cua.ai/driver/install.ps1"

MANAGED_SHIM_MARKER = "# managed-by: collie-plugin-cua-driver"
MANAGED_SKILL_MARKER = "<!-- managed-by: collie-plugin-cua-driver -->"
SHIM_NAME = "collie-cua-mcp"

VALID_PERMISSION_MODES = ("standard", "bounded", "unrestricted")
DEFAULT_PERMISSION_MODE = "standard"

DEFAULT_CONFIG: dict[str, Any] = {
    "permission_mode": DEFAULT_PERMISSION_MODE,
    "text_only": False,
    "allow_existing_profile": False,
    "capability_manifest_file": "",
    "binary_path": "",
}

MANAGED_ENV_VARS = (
    "CUA_DRIVER_PERMISSION_MODE",
    "CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS",
    "CUA_DRIVER_CAPABILITY_MANIFEST_FILE",
    "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED",
    "CUA_DRIVER_SESSION_POLICY_FILE",
    "CUA_DRIVER_SESSION_POLICY_APPROVED",
)

FORBIDDEN_PASSTHROUGH_FLAGS = frozenset({
    "--grant",
    "--permission-mode",
    "--dangerously-bypass-approvals",
    "--capability-manifest",
    "--approve-capability-manifest",
    "--unrestricted",
    "--allow-existing-profile",
    "--text-only",
    "--binary",
    "--binary-path",
})

CUABOT_WARNING = (
    "Deprecated package 'cuabot' detected. Upstream trycua/cua deprecated 'cuabot' "
    "due to known security vulnerabilities — uninstall 'cuabot' and use 'cua-driver' "
    "(and modern 'cua' / 'lume') instead."
)

PLUGIN_DIR = Path(__file__).resolve().parent


class ConfigError(ValueError):
    """Raised when plugin configuration is malformed or violates safety constraints."""


class SecurityError(ValueError):
    """Raised when an operation attempts an unsafe or prohibited action."""


@dataclass(frozen=True)
class PluginConfig:
    permission_mode: str = DEFAULT_PERMISSION_MODE
    text_only: bool = False
    allow_existing_profile: bool = False
    capability_manifest_file: str = ""
    binary_path: str = ""
    config_path: Path | None = None
    exists: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "permission_mode": self.permission_mode,
            "text_only": self.text_only,
            "allow_existing_profile": self.allow_existing_profile,
            "capability_manifest_file": self.capability_manifest_file,
            "binary_path": self.binary_path,
        }


@dataclass(frozen=True)
class BinaryInfo:
    name: str
    installed: bool
    path: str | None = None
    version: str | None = None
    source: str = "auto"
    error: str | None = None


@dataclass(frozen=True)
class PlatformStatus:
    os_name: str
    arch: str
    has_gui_session: bool
    headless: bool
    session_type: str
    gui_guidance: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "os": self.os_name,
            "arch": self.arch,
            "has_gui_session": self.has_gui_session,
            "headless": self.headless,
            "session_type": self.session_type,
            "gui_guidance": self.gui_guidance,
        }


@dataclass(frozen=True)
class LaunchPlan:
    argv: tuple[str, ...]
    env_set: dict[str, str]
    env_unset: tuple[str, ...]
    warnings: tuple[str, ...]
    binary_path: str
    config_path: str


def _env_str(env: Mapping[str, str], key: str) -> str:
    return str(env.get(key, "") or "").strip()


def expand_path(raw: str, env: Mapping[str, str] | None = None) -> Path:
    """Expand ~ using HOME from env when provided, returning an expanded Path."""
    text = str(raw).strip()
    if "\x00" in text:
        raise ConfigError("Path must not contain NUL bytes.")
    home = _env_str(env, "HOME") if env is not None else ""
    if text == "~":
        return Path(home) if home else Path.home()
    if text.startswith("~/") and home:
        return Path(home) / text[2:]
    return Path(text).expanduser()


def resolve_home_dir(env: Mapping[str, str] | None = None) -> Path:
    source = env if env is not None else os.environ
    home = _env_str(source, "HOME")
    return Path(home) if home else Path.home()


def resolve_collie_dir(env: Mapping[str, str] | None = None) -> Path:
    source = env if env is not None else os.environ
    for key in ("COLLIE_HOME", "COLLIE_DIR"):
        val = _env_str(source, key)
        if val:
            return expand_path(val, source)
    return resolve_home_dir(source) / ".collie"


def resolve_config_path(
    env: Mapping[str, str] | None = None,
    explicit: str | Path | None = None,
) -> Path:
    source = env if env is not None else os.environ
    if explicit is not None and str(explicit).strip():
        return expand_path(str(explicit), source)
    for key in ("CUA_DRIVER_PLUGIN_CONFIG_FILE", "COLLIE_CONFIG_FILE"):
        val = _env_str(source, key)
        if val:
            return expand_path(val, source)
    return resolve_collie_dir(source) / PLUGIN_ID / "config.json"


def resolve_bin_dir(
    env: Mapping[str, str] | None = None,
    explicit: str | Path | None = None,
) -> Path:
    source = env if env is not None else os.environ
    if explicit is not None and str(explicit).strip():
        return expand_path(str(explicit), source)
    val = _env_str(source, "CUA_DRIVER_PLUGIN_BIN_DIR")
    if val:
        return expand_path(val, source)
    return resolve_home_dir(source) / ".local" / "bin"


def resolve_skill_dir(
    env: Mapping[str, str] | None = None,
    explicit: str | Path | None = None,
) -> Path:
    source = env if env is not None else os.environ
    if explicit is not None and str(explicit).strip():
        return expand_path(str(explicit), source)
    val = _env_str(source, "CUA_DRIVER_PLUGIN_SKILL_DIR")
    if val:
        return expand_path(val, source)
    return resolve_collie_dir(source) / "skills" / PLUGIN_ID


def is_cuabot_reference(value: str) -> bool:
    """Return True if a binary name/path references deprecated `cuabot`."""
    cleaned = value.strip()
    if not cleaned:
        return False
    base = Path(cleaned).name.lower()
    return base == "cuabot" or base.startswith("cuabot.") or base.startswith("cuabot-")


def _validate_bool(raw: Any, key: str, default: bool) -> bool:
    if raw is None:
        return default
    if not isinstance(raw, bool):
        raise ConfigError(f"Config field '{key}' must be a boolean (true/false), got {type(raw).__name__}.")
    return raw


def _validate_str(raw: Any, key: str, default: str = "") -> str:
    if raw is None:
        return default
    if not isinstance(raw, str):
        raise ConfigError(f"Config field '{key}' must be a string, got {type(raw).__name__}.")
    if "\x00" in raw:
        raise ConfigError(f"Config field '{key}' must not contain NUL bytes.")
    return raw.strip()


def validate_config_data(
    data: Mapping[str, Any],
    *,
    config_path: Path | None = None,
    exists: bool = True,
) -> PluginConfig:
    if not isinstance(data, Mapping):
        raise ConfigError("Plugin config root must be a JSON object.")

    raw_mode = data.get("permission_mode", DEFAULT_PERMISSION_MODE)
    if raw_mode is None or raw_mode == "":
        permission_mode = DEFAULT_PERMISSION_MODE
    elif isinstance(raw_mode, str):
        permission_mode = raw_mode.strip()
        if permission_mode not in VALID_PERMISSION_MODES:
            allowed = ", ".join(VALID_PERMISSION_MODES)
            raise ConfigError(
                f"Invalid permission_mode '{permission_mode}'. Allowed values: {allowed}."
            )
    else:
        raise ConfigError(
            f"Config field 'permission_mode' must be a string, got {type(raw_mode).__name__}."
        )

    text_only = _validate_bool(data.get("text_only"), "text_only", False)
    allow_existing_profile = _validate_bool(
        data.get("allow_existing_profile"), "allow_existing_profile", False
    )
    capability_manifest_file = _validate_str(
        data.get("capability_manifest_file"), "capability_manifest_file", ""
    )
    binary_path = _validate_str(data.get("binary_path"), "binary_path", "")

    if is_cuabot_reference(binary_path):
        raise SecurityError(
            "Refusing to configure deprecated/vulnerable 'cuabot' as binary_path. "
            "Use 'cua-driver' from trycua/cua instead."
        )

    return PluginConfig(
        permission_mode=permission_mode,
        text_only=text_only,
        allow_existing_profile=allow_existing_profile,
        capability_manifest_file=capability_manifest_file,
        binary_path=binary_path,
        config_path=config_path,
        exists=exists,
    )


def load_config(config_path: Path) -> PluginConfig:
    """Load and validate plugin config; returns safe defaults if file does not exist."""
    if not config_path.exists():
        return PluginConfig(config_path=config_path, exists=False)
    if config_path.is_dir():
        raise ConfigError(f"Config path is a directory, expected a JSON file: {config_path}")
    try:
        raw_text = config_path.read_text(encoding="utf-8")
    except OSError as exc:
        raise ConfigError(f"Unable to read config file {config_path}: {exc}") from exc
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ConfigError(f"Invalid JSON in config file {config_path}: {exc}") from exc
    return validate_config_data(parsed, config_path=config_path, exists=True)


def write_secure_file(path: Path, content: str, *, mode: int = 0o600, dir_mode: int = 0o700) -> None:
    """Atomically write a file with restrictive permissions from creation time."""
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path.parent, dir_mode)
    except OSError:
        pass
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def ensure_default_config(config_path: Path, *, dry_run: bool = False) -> tuple[bool, str]:
    """Initialize 0600 config.json with safe defaults if missing; preserve existing config."""
    if config_path.exists():
        if not dry_run:
            try:
                current_mode = stat.S_IMODE(config_path.stat().st_mode)
                if current_mode & 0o077:
                    os.chmod(config_path, 0o600)
            except OSError:
                pass
        return False, "preserved"

    payload = json.dumps(DEFAULT_CONFIG, indent=2) + "\n"
    if dry_run:
        return True, "would_create"
    write_secure_file(config_path, payload, mode=0o600, dir_mode=0o700)
    return True, "created"


def file_mode_octal(path: Path) -> str | None:
    try:
        return f"0{stat.S_IMODE(path.stat().st_mode):03o}"
    except OSError:
        return None


def _default_extra_bin_dirs(env: Mapping[str, str]) -> list[Path]:
    home = resolve_home_dir(env)
    return [
        home / ".local" / "bin",
        home / ".cua-driver" / "packages" / "current",
        home / ".cua" / "bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
    ]


def probe_version(binary_path: str, env: Mapping[str, str] | None = None, timeout: float = 4.0) -> str | None:
    """Best-effort read-only `--version` probe (never raises)."""
    proc_env = dict(env) if env is not None else dict(os.environ)
    for flag in ("--version", "-V", "version"):
        try:
            res = subprocess.run(
                [binary_path, flag],
                env=proc_env,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        combined = (res.stdout or res.stderr or "").strip()
        if res.returncode == 0 and combined:
            first_line = combined.splitlines()[0].strip()
            if first_line:
                return first_line[:160]
    return None


def detect_binary(
    name: str,
    *,
    explicit_path: str = "",
    env: Mapping[str, str] | None = None,
    include_version: bool = True,
    extra_dirs: Sequence[Path] | None = None,
) -> BinaryInfo:
    """Locate an executable binary safely without shell evaluation."""
    source_env = env if env is not None else os.environ

    if explicit_path:
        if is_cuabot_reference(explicit_path):
            return BinaryInfo(
                name=name,
                installed=False,
                path=explicit_path,
                source="config.binary_path",
                error="Refusing deprecated/vulnerable 'cuabot' binary.",
            )
        candidate = expand_path(explicit_path, source_env)
        if not candidate.exists():
            return BinaryInfo(
                name=name,
                installed=False,
                path=str(candidate),
                source="config.binary_path",
                error=f"Configured binary_path does not exist: {candidate}",
            )
        if candidate.is_dir() or not os.access(candidate, os.X_OK):
            return BinaryInfo(
                name=name,
                installed=False,
                path=str(candidate),
                source="config.binary_path",
                error=f"Configured binary_path is not an executable file: {candidate}",
            )
        version = probe_version(str(candidate), source_env) if include_version else None
        return BinaryInfo(
            name=name,
            installed=True,
            path=str(candidate),
            version=version,
            source="config.binary_path",
        )

    path_env = source_env.get("PATH", "")
    found = shutil.which(name, path=path_env) if path_env else None
    if not found:
        dirs = list(extra_dirs) if extra_dirs is not None else _default_extra_bin_dirs(source_env)
        for directory in dirs:
            cand = directory / name
            if cand.is_file() and os.access(cand, os.X_OK):
                found = str(cand)
                break

    if not found:
        return BinaryInfo(name=name, installed=False, path=None, version=None, source="auto")

    version = probe_version(found, source_env) if include_version else None
    return BinaryInfo(name=name, installed=True, path=found, version=version, source="auto")


def detect_deprecated_cuabot(env: Mapping[str, str] | None = None) -> BinaryInfo:
    """Check whether the deprecated/vulnerable `cuabot` CLI is present on PATH."""
    source_env = env if env is not None else os.environ
    path_env = source_env.get("PATH", "")
    found = shutil.which("cuabot", path=path_env) if path_env else None
    if not found:
        return BinaryInfo(name="cuabot", installed=False, path=None, source="auto")
    return BinaryInfo(name="cuabot", installed=True, path=found, source="auto")


def detect_platform_environment(
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
    arch_name: str | None = None,
) -> PlatformStatus:
    """Detect OS and desktop GUI availability without crashing on headless Linux."""
    source_env = env if env is not None else os.environ
    raw_os = (platform_name or sys.platform).lower()
    if raw_os.startswith("darwin"):
        os_name = "darwin"
    elif raw_os.startswith("linux"):
        os_name = "linux"
    elif raw_os.startswith("win"):
        os_name = "windows"
    else:
        os_name = raw_os

    arch = arch_name or platform.machine() or "unknown"

    if os_name == "darwin":
        is_ssh = bool(_env_str(source_env, "SSH_CONNECTION") or _env_str(source_env, "SSH_TTY"))
        has_aqua_hint = bool(
            _env_str(source_env, "SECURITYSESSIONID")
            or _env_str(source_env, "LaunchInstanceID")
            or _env_str(source_env, "TERM_PROGRAM")
            or _env_str(source_env, "DISPLAY")
        )
        if is_ssh and not has_aqua_hint:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=False,
                headless=True,
                session_type="ssh-headless",
                gui_guidance=(
                    "macOS SSH session detected without an active Aqua GUI session hint. "
                    "Ensure a desktop user is logged in locally and run "
                    "`cua-driver permissions grant` on the Mac desktop."
                ),
            )
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=True,
            headless=False,
            session_type="aqua",
            gui_guidance=None,
        )

    if os_name == "linux":
        wayland = _env_str(source_env, "WAYLAND_DISPLAY")
        x11 = _env_str(source_env, "DISPLAY")
        if wayland:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=True,
                headless=False,
                session_type="wayland",
                gui_guidance=None,
            )
        if x11:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=True,
                headless=False,
                session_type="x11",
                gui_guidance=None,
            )
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=False,
            headless=True,
            session_type="headless",
            gui_guidance=(
                "Headless Linux environment detected (no DISPLAY or WAYLAND_DISPLAY). "
                "Deploy and run `cua-driver` on a Mac Node or a Linux desktop node with an active "
                "GUI session, or run isolated GUI sandboxes via `cua` / `lume` / Linux gVisor."
            ),
        )

    if os_name == "windows":
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=True,
            headless=False,
            session_type="windows-desktop",
            gui_guidance=(
                f"Windows detected; install cua-driver via PowerShell ({OFFICIAL_WINDOWS_INSTALL_URL})."
            ),
        )

    return PlatformStatus(
        os_name=os_name,
        arch=arch,
        has_gui_session=False,
        headless=True,
        session_type="unknown",
        gui_guidance=f"Unsupported or headless platform '{os_name}'. Use a macOS or desktop Linux node.",
    )


def _parse_doctor_json(raw_stdout: str, exit_code: int) -> dict[str, Any] | None:
    """Parse structured JSON emitted by `cua-driver doctor --json` when available."""
    text = raw_stdout.strip()
    if not text or not text.startswith("{"):
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get("probes"), list):
        return None

    probes_out: list[dict[str, str]] = []
    lines: list[str] = []
    ok_count = 0
    warn_labels: list[str] = []
    error_labels: list[str] = []

    for item in parsed["probes"]:
        if not isinstance(item, dict):
            continue
        status = str(item.get("status", "")).strip().lower() or "unknown"
        label = str(item.get("label", "")).strip() or "probe"
        message = str(item.get("message", "")).strip()
        detail = str(item.get("detail", "")).strip()
        probes_out.append({
            "status": status,
            "label": label,
            "message": message,
            "detail": detail,
        })
        if status == "ok":
            ok_count += 1
        elif status == "warn":
            warn_labels.append(label)
        elif status in ("error", "fail"):
            error_labels.append(label)
        tag = f"[{status:<4}]"
        lines.append(f"{tag} {label}: {message}" if message else f"{tag} {label}")

    doctor_ok = bool(parsed.get("ok", exit_code == 0)) and exit_code == 0 and not error_labels
    parts = [f"{ok_count} ok"]
    if warn_labels:
        parts.append(f"{len(warn_labels)} warn ({', '.join(warn_labels[:4])})")
    if error_labels:
        parts.append(f"{len(error_labels)} error ({', '.join(error_labels[:4])})")
    prefix = "ok" if doctor_ok else "issues detected"
    summary = f"{prefix}: {'; '.join(parts)}"

    return {
        "ran": True,
        "ok": doctor_ok,
        "exit_code": exit_code,
        "summary": summary[:200],
        "lines": lines[:20],
        "probes": probes_out,
        "warn_count": len(warn_labels),
        "error_count": len(error_labels),
    }


def run_driver_doctor(
    binary_path: str,
    env: Mapping[str, str] | None = None,
    *,
    timeout: float = 6.0,
) -> dict[str, Any]:
    """Run read-only `cua-driver doctor` (preferring `--json`) and return a structured summary."""
    proc_env = dict(env) if env is not None else dict(os.environ)

    # Prefer structured `cua-driver doctor --json` (supported by modern cua-driver-rs).
    try:
        json_res = subprocess.run(
            [binary_path, "doctor", "--json"],
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {
            "ran": True,
            "ok": False,
            "exit_code": None,
            "summary": f"cua-driver doctor timed out after {timeout:.0f}s",
            "lines": [],
        }
    except OSError as exc:
        return {
            "ran": False,
            "ok": False,
            "exit_code": None,
            "summary": f"Failed to execute cua-driver doctor: {exc}",
            "lines": [],
        }

    parsed_json = _parse_doctor_json(json_res.stdout or "", json_res.returncode)
    if parsed_json is not None:
        return parsed_json

    # Fallback for older binaries or minimal mocks that only accept `cua-driver doctor`.
    try:
        res = subprocess.run(
            [binary_path, "doctor"],
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {
            "ran": True,
            "ok": False,
            "exit_code": None,
            "summary": f"cua-driver doctor timed out after {timeout:.0f}s",
            "lines": [],
        }
    except OSError as exc:
        return {
            "ran": False,
            "ok": False,
            "exit_code": None,
            "summary": f"Failed to execute cua-driver doctor: {exc}",
            "lines": [],
        }

    stdout_lines = [line.rstrip() for line in (res.stdout or "").splitlines() if line.strip()]
    stderr_lines = [line.rstrip() for line in (res.stderr or "").splitlines() if line.strip()]
    lines = (stdout_lines + stderr_lines)[:20]
    summary_source = stdout_lines[0] if stdout_lines else (stderr_lines[0] if stderr_lines else "")
    summary = summary_source or ("ok" if res.returncode == 0 else f"exited with status {res.returncode}")
    return {
        "ran": True,
        "ok": res.returncode == 0,
        "exit_code": res.returncode,
        "summary": summary[:200],
        "lines": lines,
    }


def validate_capability_manifest(
    manifest_raw: str,
    env: Mapping[str, str] | None = None,
) -> Path:
    """Validate that a bounded capability manifest path points to a readable regular file."""
    cleaned = manifest_raw.strip()
    if not cleaned:
        raise ConfigError(
            "permission_mode='bounded' requires 'capability_manifest_file' to point to an existing YAML file."
        )
    path = expand_path(cleaned, env)
    if not path.exists():
        raise ConfigError(f"Capability manifest file does not exist: {path}")
    if path.is_dir():
        raise ConfigError(f"Capability manifest path is a directory, expected a file: {path}")
    if not os.access(path, os.R_OK):
        raise ConfigError(f"Capability manifest file is not readable: {path}")
    return path.resolve()


def build_mcp_launch_plan(
    config: PluginConfig,
    env: Mapping[str, str] | None = None,
    *,
    require_binary: bool = True,
) -> LaunchPlan:
    """Construct validated argv and env diff for `cua-driver mcp`.

    Enforces safe defaults:
    - Always sets CUA_DRIVER_PERMISSION_MODE explicitly (overriding ambient env).
    - Requires a valid readable capability manifest in `bounded` mode.
    - Strips capability manifest env vars outside `bounded` mode.
    - Only passes `--grant existing-profile` when allow_existing_profile is True.
    - Only passes `--text-only` when text_only is True.
    """
    source_env = env if env is not None else os.environ
    validated = validate_config_data(
        config.to_dict(), config_path=config.config_path, exists=config.exists
    )

    binary_info = detect_binary(
        "cua-driver",
        explicit_path=validated.binary_path,
        env=source_env,
        include_version=False,
    )
    if not binary_info.installed or not binary_info.path:
        if require_binary:
            detail = binary_info.error or (
                "cua-driver binary not found on PATH or standard user bin directories. "
                "Install it via `install.py --install-driver` or "
                f"`curl -fsSL {OFFICIAL_INSTALL_SCRIPT_URL} | bash -s -- --no-connect`, "
                "or set binary_path in config.json."
            )
            raise ConfigError(detail)
        resolved_bin = validated.binary_path or "cua-driver"
    else:
        resolved_bin = binary_info.path

    argv: list[str] = [resolved_bin, "mcp"]
    if validated.text_only:
        argv.append("--text-only")
    if validated.allow_existing_profile:
        argv.extend(["--grant", "existing-profile"])

    env_set: dict[str, str] = {
        "CUA_DRIVER_PERMISSION_MODE": validated.permission_mode,
    }
    env_unset: list[str] = [
        "CUA_DRIVER_SESSION_POLICY_FILE",
        "CUA_DRIVER_SESSION_POLICY_APPROVED",
    ]
    warnings: list[str] = []

    if validated.permission_mode == "bounded":
        manifest_path = validate_capability_manifest(validated.capability_manifest_file, source_env)
        env_set["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"] = str(manifest_path)
        env_set["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"] = "1"
        env_unset.append("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS")
    elif validated.permission_mode == "unrestricted":
        # Upstream cua-driver-rs requires explicit bypass acknowledgement alongside unrestricted mode.
        env_set["CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS"] = "1"
        env_unset.extend([
            "CUA_DRIVER_CAPABILITY_MANIFEST_FILE",
            "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED",
        ])
    else:
        env_unset.extend([
            "CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS",
            "CUA_DRIVER_CAPABILITY_MANIFEST_FILE",
            "CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED",
        ])

    if validated.permission_mode == "unrestricted":
        warnings.append(
            "WARNING: permission_mode is 'unrestricted' — host desktop guardrails are disabled."
        )
    if validated.allow_existing_profile:
        warnings.append(
            "WARNING: allow_existing_profile is enabled (--grant existing-profile); "
            "the agent may access existing logged-in browser sessions."
        )

    return LaunchPlan(
        argv=tuple(argv),
        env_set=env_set,
        env_unset=tuple(env_unset),
        warnings=tuple(warnings),
        binary_path=resolved_bin,
        config_path=str(validated.config_path) if validated.config_path else "",
    )


def build_mcp_config_payload(
    launcher_command: str,
    *,
    config_path: Path | None = None,
    explicit_config: bool = False,
    server_name: str = "cua-driver",
) -> dict[str, Any]:
    """Build single-session MCP config JSON for `claude --mcp-config <tmp.json>`."""
    args: list[str] = []
    if explicit_config and config_path is not None:
        args = ["--config", str(config_path)]
    return {
        "mcpServers": {
            server_name: {
                "command": launcher_command,
                "args": args,
            }
        }
    }


def reject_unauthorized_cli_args(unknown_args: Sequence[str]) -> None:
    """Reject unknown or privilege-escalating CLI flags passed to collie-cua-mcp."""
    if not unknown_args:
        return
    for raw in unknown_args:
        token = raw.strip()
        flag_name = token.split("=", 1)[0]
        if flag_name in FORBIDDEN_PASSTHROUGH_FLAGS or token == "existing-profile":
            raise SecurityError(
                f"Refusing unauthorized CLI argument '{token}'. "
                "Permission mode, browser profile grants (--grant existing-profile), "
                "capability manifests, text-only mode, and binary path are controlled "
                "exclusively by ~/.collie/cua-driver/config.json."
            )
    joined = " ".join(unknown_args)
    raise SecurityError(
        f"Refusing unexpected CLI argument(s): {joined}. "
        "collie-cua-mcp does not allow arbitrary passthrough flags; configure options in "
        "~/.collie/cua-driver/config.json."
    )


def _file_has_marker(path: Path, marker: str) -> bool:
    try:
        return marker in path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False


def install_managed_shim(
    bin_dir: Path,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    python_bin: str | None = None,
    dry_run: bool = False,
) -> tuple[Path, str]:
    """Install `~/.local/bin/collie-cua-mcp` atomically without overwriting unmanaged files."""
    shim_path = bin_dir / SHIM_NAME
    if shim_path.exists() or shim_path.is_symlink():
        if not _file_has_marker(shim_path, MANAGED_SHIM_MARKER):
            raise SecurityError(
                f"Refusing to overwrite unmanaged file at {shim_path} "
                f"(missing '{MANAGED_SHIM_MARKER}' marker)."
            )

    if dry_run:
        return shim_path, "would_install"

    resolved_python = python_bin or sys.executable or "python3"
    entrypoint = plugin_dir / "bin" / SHIM_NAME
    shim_content = (
        "#!/usr/bin/env bash\n"
        f"{MANAGED_SHIM_MARKER}\n"
        "set -euo pipefail\n"
        f"export CUA_DRIVER_PLUGIN_DIR={shlex.quote(str(plugin_dir))}\n"
        f"if [ -z \"${{CUA_DRIVER_PLUGIN_BIN_DIR:-}}\" ]; then export CUA_DRIVER_PLUGIN_BIN_DIR={shlex.quote(str(bin_dir))}; fi\n"
        f"exec {shlex.quote(str(resolved_python))} {shlex.quote(str(entrypoint))} \"$@\"\n"
    )
    write_secure_file(shim_path, shim_content, mode=0o755, dir_mode=0o755)
    return shim_path, "installed"


def install_managed_skill(
    skill_dir: Path,
    *,
    plugin_dir: Path = PLUGIN_DIR,
    dry_run: bool = False,
) -> tuple[Path, str]:
    """Install the companion SKILL.md into Collie's skill directory without touching global configs."""
    src_skill = plugin_dir / "skills" / PLUGIN_ID / "SKILL.md"
    if not src_skill.is_file():
        raise ConfigError(f"Bundled skill template missing: {src_skill}")

    dst_skill = skill_dir / "SKILL.md"
    if dst_skill.exists() or dst_skill.is_symlink():
        if not _file_has_marker(dst_skill, MANAGED_SKILL_MARKER):
            raise SecurityError(
                f"Refusing to overwrite unmanaged skill file at {dst_skill} "
                f"(missing '{MANAGED_SKILL_MARKER}' marker)."
            )

    if dry_run:
        return dst_skill, "would_install"

    body = src_skill.read_text(encoding="utf-8")
    if MANAGED_SKILL_MARKER not in body:
        body = f"{body.rstrip()}\n\n{MANAGED_SKILL_MARKER}\n"
    write_secure_file(dst_skill, body, mode=0o644, dir_mode=0o755)
    return dst_skill, "installed"


def remove_managed_file(path: Path, marker: str, *, dry_run: bool = False) -> str:
    """Remove a managed file only if it contains the expected ownership marker."""
    if not path.exists() and not path.is_symlink():
        return "absent"
    if not _file_has_marker(path, marker):
        return "skipped_unmanaged"
    if dry_run:
        return "would_remove"
    path.unlink()
    return "removed"


def run_official_driver_installer(
    *,
    env: Mapping[str, str] | None = None,
    bin_dir: Path | None = None,
    installer_url: str = OFFICIAL_INSTALL_SCRIPT_URL,
    dry_run: bool = False,
    timeout: float = 120.0,
) -> dict[str, Any]:
    """Download and execute the official trycua/cua driver install script safely.

    Downloads to a temporary file before invoking `bash <file>` (avoids blind
    shell piping and checks HTTP/content validity). Always passes
    `--no-connect --no-modify-path --no-test` so upstream auto-connect never
    mutates ~/.claude/settings.json, ~/.codex/config.toml, or shell rc files.
    Strictly opt-in via CLI flag.
    """
    if not installer_url.startswith("https://"):
        raise SecurityError(f"Refusing non-HTTPS installer URL: {installer_url}")

    installer_args = ["--no-connect", "--no-modify-path", "--no-test"]
    if bin_dir is not None:
        installer_args.extend(["--bin-dir", str(bin_dir)])

    args_str = " ".join(shlex.quote(arg) for arg in installer_args)
    if dry_run:
        return {
            "executed": False,
            "dry_run": True,
            "url": installer_url,
            "args": installer_args,
            "command": f"curl -fsSL {installer_url} | bash -s -- {args_str}",
        }

    req = urlrequest.Request(
        installer_url,
        headers={"User-Agent": f"collie-plugin-{PLUGIN_ID}/{PLUGIN_VERSION}"},
    )
    try:
        with urlrequest.urlopen(req, timeout=30.0) as resp:
            script_bytes = resp.read()
    except (urlerror.URLError, OSError) as exc:
        raise RuntimeError(f"Failed to download official installer from {installer_url}: {exc}") from exc

    if not script_bytes.strip():
        raise RuntimeError(f"Downloaded empty installer script from {installer_url}")

    fd, tmp_script = tempfile.mkstemp(prefix="cua-driver-install-", suffix=".sh")
    try:
        os.fchmod(fd, 0o700)
        with os.fdopen(fd, "wb") as fh:
            fh.write(script_bytes)
        proc_env = dict(env) if env is not None else dict(os.environ)
        # Belt-and-suspenders: also set env flags so neither install.sh nor _install-rust.sh
        # mutates global Claude/Codex/Cursor configs or shell rc files.
        proc_env["CUA_DRIVER_NO_CONNECT"] = "1"
        proc_env["CUA_DRIVER_NO_MODIFY_PATH"] = "1"
        proc_env["CUA_DRIVER_RS_NO_MODIFY_PATH"] = "1"
        proc_env["CUA_DRIVER_NO_TEST"] = "1"
        if bin_dir is not None:
            proc_env["CUA_DRIVER_BIN_DIR"] = str(bin_dir)
            proc_env["CUA_DRIVER_RS_INSTALL_DIR"] = str(bin_dir)
        res = subprocess.run(
            ["/bin/bash", tmp_script, *installer_args],
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        return {
            "executed": True,
            "dry_run": False,
            "url": installer_url,
            "args": installer_args,
            "ok": res.returncode == 0,
            "exit_code": res.returncode,
            "stdout": (res.stdout or "").strip()[-1000:],
            "stderr": (res.stderr or "").strip()[-1000:],
        }
    finally:
        try:
            os.unlink(tmp_script)
        except OSError:
            pass
