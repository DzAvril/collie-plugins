"""Shared Python 3 stdlib helpers for the Collie `freefall` plugin.

Keeps configuration validation, isolated venv/uv Python brain management,
binary and desktop-client detection, read-only local brain/control-channel
probing, managed shim/skill installation, and safe MCP launch planning in a
single lightweight module with zero third-party dependencies.

Design guarantees:
- Never mutates global agent configs (~/.claude/settings.json, ~/.codex/config.toml)
  or global Python environments.
- Respects Freefall's own safety gate: explicitly enforces FREEFALL_CONFIRMATIONS=true
  and FREEFALL_RISK_CHECK=mutating, never passes bypass flags, and never exposes or
  persists API keys or FREEFALL_MCP_TOKEN values.
- Guards against installing the unrelated PyPI `freefall` physics package by requiring
  the official GitHub repository (`walidboulanouar/freefall`) or an explicit local path.
"""
from __future__ import annotations

import json
import os
import platform
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

PLUGIN_ID = "freefall"
PLUGIN_VERSION = "0.1.0"

UPSTREAM_REPO_URL = "https://github.com/walidboulanouar/freefall"
UPSTREAM_RELEASES_URL = "https://github.com/walidboulanouar/freefall/releases"
UPSTREAM_INSTALL_SCRIPT_URL = "https://walidboulanouar.github.io/freefall/install.sh"
DEFAULT_PACKAGE_SPEC = "git+https://github.com/walidboulanouar/freefall.git"
HOMEBREW_CASK_CMD = "brew install --cask walidboulanouar/freefall/freefall"

MANAGED_SHIM_MARKER = "# managed-by: collie-plugin-freefall"
MANAGED_SKILL_MARKER = "<!-- managed-by: collie-plugin-freefall -->"
MANAGED_STATE_MARKER_FILE = ".collie-freefall-managed"
SHIM_NAME = "collie-freefall-mcp"

VALID_TRANSPORTS = ("stdio", "http")
DEFAULT_TRANSPORT = "stdio"

VALID_MODES = ("dry-run", "background", "guide", "drive")
DEFAULT_MODE = "background"

DEFAULT_BRAIN_PORT = 8765
DEFAULT_HTTP_PORT = 8766
MIN_BRAIN_PYTHON = (3, 11)
VALID_INSTALLERS = ("auto", "uv", "venv")
VALID_EXTRAS = ("voice", "local-stt")

DEFAULT_CONFIG: dict[str, Any] = {
    "transport": DEFAULT_TRANSPORT,
    "default_mode": DEFAULT_MODE,
    "brain_port": str(DEFAULT_BRAIN_PORT),
    "http_port": str(DEFAULT_HTTP_PORT),
    "provider": "",
    "decider": "",
    "binary_path": "",
}

FORBIDDEN_PASSTHROUGH_FLAGS = frozenset({
    "--http",
    "--no-confirm",
    "--live",
    "--yes-live",
    "--no-tap",
    "--provider",
    "--decider",
    "--binary",
    "--binary-path",
    "--allow-cleartext",
})

# Provider API key env var names checked by upstream Freefall (names only; values never read/printed).
PROVIDER_KEY_ENVS: dict[str, tuple[str, ...]] = {
    "openai": ("OPENAI_API_KEY",),
    "anthropic": ("ANTHROPIC_API_KEY", "CLAUDE_API_KEY"),
    "gemini": ("GEMINI_API_KEY", "GOOGLE_API_KEY"),
    "openrouter": ("OPENROUTER_API_KEY",),
    "deepseek": ("DEEPSEEK_API_KEY",),
    "vercel": ("AI_GATEWAY_API_KEY",),
    "openai-compatible": ("OPENAI_COMPATIBLE_API_KEY",),
    "typesafe": ("TYPESAFE_API_KEY",),
    "deepgram": ("DEEPGRAM_API_KEY",),
    "dashscope": ("DASHSCOPE_API_KEY",),
}

# Verified 9 MCP tools exposed by upstream `src/freefall/mcp/__init__.py`.
UPSTREAM_MCP_TOOLS: tuple[str, ...] = (
    "freefall_observe",
    "freefall_run_task",
    "freefall_task_status",
    "freefall_tasks",
    "freefall_act",
    "freefall_point",
    "freefall_decide",
    "freefall_stop",
    "freefall_set_mode",
)

PLUGIN_DIR = Path(__file__).resolve().parent


class ConfigError(ValueError):
    """Raised when plugin configuration is malformed or violates safety constraints."""


class SecurityError(ValueError):
    """Raised when an operation attempts an unsafe or prohibited action."""


@dataclass(frozen=True)
class PluginConfig:
    transport: str = DEFAULT_TRANSPORT
    default_mode: str = DEFAULT_MODE
    brain_port: int = DEFAULT_BRAIN_PORT
    http_port: int = DEFAULT_HTTP_PORT
    provider: str = ""
    decider: str = ""
    binary_path: str = ""
    config_path: Path | None = None
    exists: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "transport": self.transport,
            "default_mode": self.default_mode,
            "brain_port": str(self.brain_port),
            "http_port": str(self.http_port),
            "provider": self.provider,
            "decider": self.decider,
            "binary_path": self.binary_path,
        }


@dataclass(frozen=True)
class BinaryInfo:
    name: str
    installed: bool
    path: str | None = None
    version: str | None = None
    source: str = "auto"
    is_freefall_agent: bool | None = None
    error: str | None = None


@dataclass(frozen=True)
class PlatformStatus:
    os_name: str
    arch: str
    has_gui_session: bool
    headless: bool
    session_type: str
    support_tier: str
    gui_guidance: str | None = None
    platform_notes: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "os": self.os_name,
            "arch": self.arch,
            "has_gui_session": self.has_gui_session,
            "headless": self.headless,
            "session_type": self.session_type,
            "support_tier": self.support_tier,
            "gui_guidance": self.gui_guidance,
            "platform_notes": list(self.platform_notes),
        }


@dataclass(frozen=True)
class LaunchPlan:
    argv: tuple[str, ...]
    env_set: dict[str, str]
    env_unset: tuple[str, ...]
    warnings: tuple[str, ...]
    binary_path: str
    config_path: str
    transport: str
    brain_port: int
    http_endpoint: str | None = None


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
    for key in ("FREEFALL_PLUGIN_CONFIG_FILE", "COLLIE_CONFIG_FILE"):
        val = _env_str(source, key)
        if val:
            return expand_path(val, source)
    return resolve_collie_dir(source) / PLUGIN_ID / "config.json"


def resolve_state_dir(
    env: Mapping[str, str] | None = None,
    explicit: str | Path | None = None,
) -> Path:
    """Resolve the plugin's isolated state/venv directory."""
    source = env if env is not None else os.environ
    if explicit is not None and str(explicit).strip():
        return expand_path(str(explicit), source)
    val = _env_str(source, "FREEFALL_PLUGIN_STATE_DIR")
    if val:
        return expand_path(val, source)
    return resolve_collie_dir(source) / PLUGIN_ID / ".state"


def resolve_venv_dir(
    env: Mapping[str, str] | None = None,
    explicit_state_dir: str | Path | None = None,
) -> Path:
    return resolve_state_dir(env, explicit=explicit_state_dir) / "venv"


def resolve_bin_dir(
    env: Mapping[str, str] | None = None,
    explicit: str | Path | None = None,
) -> Path:
    source = env if env is not None else os.environ
    if explicit is not None and str(explicit).strip():
        return expand_path(str(explicit), source)
    val = _env_str(source, "FREEFALL_PLUGIN_BIN_DIR")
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
    val = _env_str(source, "FREEFALL_PLUGIN_SKILL_DIR")
    if val:
        return expand_path(val, source)
    return resolve_collie_dir(source) / "skills" / PLUGIN_ID


def _validate_str(raw: Any, key: str, default: str = "") -> str:
    if raw is None:
        return default
    if not isinstance(raw, str):
        raise ConfigError(f"Config field '{key}' must be a string, got {type(raw).__name__}.")
    if "\x00" in raw:
        raise ConfigError(f"Config field '{key}' must not contain NUL bytes.")
    return raw.strip()


def _validate_port(raw: Any, key: str, default: int) -> int:
    if raw is None or raw == "":
        return default
    if isinstance(raw, bool):
        raise ConfigError(f"Config field '{key}' must be a TCP port (1-65535), got bool.")
    if isinstance(raw, int):
        port = raw
    elif isinstance(raw, str):
        cleaned = raw.strip()
        if not cleaned.isdigit():
            raise ConfigError(f"Config field '{key}' must be a numeric TCP port (1-65535), got {raw!r}.")
        port = int(cleaned)
    else:
        raise ConfigError(f"Config field '{key}' must be a TCP port (1-65535), got {type(raw).__name__}.")
    if not 1 <= port <= 65535:
        raise ConfigError(f"Config field '{key}' must be between 1 and 65535, got {port}.")
    return port


def _validate_spec_no_secret(raw: str, key: str) -> str:
    """Reject control chars, whitespace, or accidental credential-like strings in provider/decider."""
    if not raw:
        return ""
    if any(ch.isspace() for ch in raw):
        raise ConfigError(f"Config field '{key}' must not contain whitespace: {raw!r}.")
    if "://" in raw or "@" in raw:
        raise ConfigError(
            f"Config field '{key}' expects a Freefall spec (e.g. 'openrouter:<model>' or 'local'), not a URL."
        )
    if raw.startswith(("sk-", "AIza", "ghp_", "gho_")):
        raise SecurityError(
            f"Refusing credential-like value in config field '{key}'. "
            "Export provider API keys via environment variables; never store secrets in config.json."
        )
    return raw


def validate_config_data(
    data: Mapping[str, Any],
    *,
    config_path: Path | None = None,
    exists: bool = True,
) -> PluginConfig:
    if not isinstance(data, Mapping):
        raise ConfigError("Plugin config root must be a JSON object.")

    raw_transport = data.get("transport", DEFAULT_TRANSPORT)
    if raw_transport is None or raw_transport == "":
        transport = DEFAULT_TRANSPORT
    elif isinstance(raw_transport, str):
        transport = raw_transport.strip().lower()
        if transport not in VALID_TRANSPORTS:
            allowed = ", ".join(VALID_TRANSPORTS)
            raise ConfigError(f"Invalid transport '{transport}'. Allowed values: {allowed}.")
    else:
        raise ConfigError(f"Config field 'transport' must be a string, got {type(raw_transport).__name__}.")

    raw_mode = data.get("default_mode", DEFAULT_MODE)
    if raw_mode is None or raw_mode == "":
        default_mode = DEFAULT_MODE
    elif isinstance(raw_mode, str):
        default_mode = raw_mode.strip().lower()
        if default_mode not in VALID_MODES:
            allowed = ", ".join(VALID_MODES)
            raise ConfigError(f"Invalid default_mode '{default_mode}'. Allowed values: {allowed}.")
    else:
        raise ConfigError(f"Config field 'default_mode' must be a string, got {type(raw_mode).__name__}.")

    brain_port = _validate_port(data.get("brain_port"), "brain_port", DEFAULT_BRAIN_PORT)
    http_port = _validate_port(data.get("http_port"), "http_port", DEFAULT_HTTP_PORT)
    if transport == "http" and brain_port == http_port:
        raise ConfigError(
            f"brain_port and http_port must differ when transport='http' (both set to {brain_port})."
        )

    provider = _validate_spec_no_secret(_validate_str(data.get("provider"), "provider", ""), "provider")
    decider = _validate_spec_no_secret(_validate_str(data.get("decider"), "decider", ""), "decider")
    binary_path = _validate_str(data.get("binary_path"), "binary_path", "")

    return PluginConfig(
        transport=transport,
        default_mode=default_mode,
        brain_port=brain_port,
        http_port=http_port,
        provider=provider,
        decider=decider,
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


def validate_mcp_http_token(token: str) -> tuple[bool, str | None]:
    """Check FREEFALL_MCP_TOKEN against upstream LocalHTTP rules without echoing its value."""
    if not token:
        return False, "FREEFALL_MCP_TOKEN is not set (required for HTTP MCP transport)."
    if len(token) < 32 or not token.isascii() or not token.isprintable() or " " in token:
        return (
            False,
            "FREEFALL_MCP_TOKEN must be at least 32 printable ASCII characters with no spaces "
            "(generate with: openssl rand -hex 32).",
        )
    return True, None


def validate_package_spec(spec: str) -> str:
    """Reject bare PyPI `freefall` (an unrelated physics package) and unsafe specs."""
    cleaned = spec.strip()
    if not cleaned:
        raise ConfigError("Package spec must not be empty.")
    if "\x00" in cleaned or any(ch in cleaned for ch in ("\n", "\r")):
        raise ConfigError("Package spec must not contain control characters.")

    lowered = cleaned.lower()
    if " @ " in lowered:
        url_part = cleaned.split(" @ ", 1)[1].strip()
        if url_part.lower().startswith(("http://", "git+http://")):
            raise SecurityError(f"Refusing insecure non-HTTPS package URL: {cleaned}")
        if url_part.lower().startswith(("git+https://", "https://", "file://")):
            return cleaned

    base_pkg = lowered.split("[", 1)[0].split("==", 1)[0].split(">=", 1)[0].split("<=", 1)[0].strip()
    if base_pkg == "freefall" and not (
        cleaned.startswith(("git+", "https://", "file://", "/", "./", "../", "~"))
        or Path(cleaned.split("[", 1)[0]).exists()
    ):
        raise SecurityError(
            "Refusing bare package spec 'freefall': on PyPI, 'freefall' is an unrelated physics package, "
            f"not walidboulanouar/freefall. Use '{DEFAULT_PACKAGE_SPEC}' or a local source checkout path."
        )
    if lowered.startswith("http://") or lowered.startswith("git+http://"):
        raise SecurityError(f"Refusing insecure non-HTTPS package URL: {cleaned}")
    return cleaned


def _python_version_tuple(python_bin: str, env: Mapping[str, str] | None = None) -> tuple[int, int, int] | None:
    proc_env = dict(env) if env is not None else dict(os.environ)
    try:
        res = subprocess.run(
            [python_bin, "-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')"],
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=4.0,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    parts = (res.stdout or "").strip().split(".")
    if len(parts) < 2:
        return None
    try:
        major = int(parts[0])
        minor = int(parts[1])
        patch = int(parts[2]) if len(parts) > 2 else 0
        return (major, minor, patch)
    except ValueError:
        return None


def find_compatible_python(
    *,
    explicit: str | None = None,
    env: Mapping[str, str] | None = None,
    min_version: tuple[int, int] = MIN_BRAIN_PYTHON,
) -> tuple[str | None, str | None]:
    """Find a Python >= 3.11 interpreter suitable for the isolated Freefall brain venv."""
    source_env = env if env is not None else os.environ
    path_env = source_env.get("PATH", "")

    candidates: list[str] = []
    if explicit:
        expanded = str(expand_path(explicit, source_env))
        if Path(expanded).is_file():
            candidates.append(expanded)
        else:
            found = shutil.which(explicit, path=path_env) if path_env else None
            if found:
                candidates.append(found)
    else:
        for name in ("python3.13", "python3.12", "python3.11", "python3"):
            found = shutil.which(name, path=path_env) if path_env else None
            if found and found not in candidates:
                candidates.append(found)
        if sys.executable and sys.executable not in candidates:
            candidates.append(sys.executable)

    for cand in candidates:
        ver = _python_version_tuple(cand, source_env)
        if ver is not None and ver[:2] >= min_version:
            return cand, f"{ver[0]}.{ver[1]}.{ver[2]}"
    return None, None


def probe_version(binary_path: str, env: Mapping[str, str] | None = None, timeout: float = 4.0) -> str | None:
    """Best-effort read-only `--version` probe (never raises)."""
    proc_env = dict(env) if env is not None else dict(os.environ)
    try:
        res = subprocess.run(
            [binary_path, "--version"],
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


def verify_freefall_agent_cli(
    binary_path: str,
    env: Mapping[str, str] | None = None,
    timeout: float = 4.0,
) -> bool:
    """Verify the candidate binary exposes upstream Freefall's `mcp` subcommand (`--http`)."""
    proc_env = dict(env) if env is not None else dict(os.environ)
    try:
        res = subprocess.run(
            [binary_path, "mcp", "--help"],
            env=proc_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    combined = ((res.stdout or "") + "\n" + (res.stderr or "")).lower()
    return res.returncode == 0 and ("--http" in combined or "mcp" in combined)


def _brain_json_candidates(env: Mapping[str, str]) -> list[tuple[Path, str]]:
    """Return macOS Freefall.app brain.json / bundled runtime candidate executables."""
    home = resolve_home_dir(env)
    results: list[tuple[Path, str]] = []

    brain_json = home / "Library" / "Application Support" / "Freefall" / "brain.json"
    if brain_json.is_file():
        try:
            parsed = json.loads(brain_json.read_text(encoding="utf-8"))
            py_path = parsed.get("python") if isinstance(parsed, dict) else None
            if isinstance(py_path, str) and py_path.strip():
                cand = Path(py_path).parent / "freefall"
                results.append((cand, "brain_json"))
        except (OSError, json.JSONDecodeError):
            pass

    for app_root in (Path("/Applications/Freefall.app"), home / "Applications" / "Freefall.app"):
        cand = app_root / "Contents" / "Resources" / "brain" / "python" / "bin" / "freefall"
        results.append((cand, "app_bundle"))
    return results


def _default_extra_bin_dirs(env: Mapping[str, str]) -> list[Path]:
    home = resolve_home_dir(env)
    return [
        home / ".local" / "bin",
        Path("/opt/homebrew/bin"),
        Path("/usr/local/bin"),
    ]


def _venv_freefall_path(venv_dir: Path) -> Path:
    if os.name == "nt":
        return venv_dir / "Scripts" / "freefall.exe"
    return venv_dir / "bin" / "freefall"


def detect_freefall_binary(
    *,
    explicit_path: str = "",
    env: Mapping[str, str] | None = None,
    state_dir: Path | None = None,
    include_version: bool = True,
    verify_cli: bool = True,
    extra_dirs: Sequence[Path] | None = None,
) -> BinaryInfo:
    """Locate the `freefall` CLI binary safely (config -> managed venv -> PATH -> app/brain.json)."""
    source_env = env if env is not None else os.environ

    def _finalize(path_str: str, source: str) -> BinaryInfo:
        version = probe_version(path_str, source_env) if include_version else None
        is_agent = verify_freefall_agent_cli(path_str, source_env) if verify_cli else None
        err = None
        if is_agent is False:
            err = (
                f"Executable at {path_str} does not appear to be walidboulanouar/freefall "
                "(`freefall mcp --help` failed)."
            )
        return BinaryInfo(
            name="freefall",
            installed=True,
            path=path_str,
            version=version,
            source=source,
            is_freefall_agent=is_agent,
            error=err,
        )

    if explicit_path:
        candidate = expand_path(explicit_path, source_env)
        if not candidate.exists():
            return BinaryInfo(
                name="freefall",
                installed=False,
                path=str(candidate),
                source="config.binary_path",
                error=f"Configured binary_path does not exist: {candidate}",
            )
        if candidate.is_dir() or not os.access(candidate, os.X_OK):
            return BinaryInfo(
                name="freefall",
                installed=False,
                path=str(candidate),
                source="config.binary_path",
                error=f"Configured binary_path is not an executable file: {candidate}",
            )
        return _finalize(str(candidate), "config.binary_path")

    # 1. Plugin-managed isolated venv
    venv_dir = (state_dir / "venv") if state_dir is not None else resolve_venv_dir(source_env)
    venv_bin = _venv_freefall_path(venv_dir)
    if venv_bin.is_file() and os.access(venv_bin, os.X_OK):
        return _finalize(str(venv_bin), "managed_venv")

    # 2. PATH lookup
    path_env = source_env.get("PATH", "")
    found = shutil.which("freefall", path=path_env) if path_env else None
    if found:
        return _finalize(found, "path")

    # 3. Standard user bin directories
    dirs = list(extra_dirs) if extra_dirs is not None else _default_extra_bin_dirs(source_env)
    for directory in dirs:
        cand = directory / "freefall"
        if cand.is_file() and os.access(cand, os.X_OK):
            return _finalize(str(cand), "extra_dir")

    # 4. macOS Freefall.app brain.json / bundled runtime
    for cand, src in _brain_json_candidates(source_env):
        if cand.is_file() and os.access(cand, os.X_OK):
            return _finalize(str(cand), src)

    return BinaryInfo(name="freefall", installed=False, path=None, version=None, source="auto")


def detect_desktop_app(
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
) -> dict[str, Any]:
    """Detect installed desktop client artifacts on macOS / Linux / Windows."""
    source_env = env if env is not None else os.environ
    raw_os = (platform_name or sys.platform).lower()
    home = resolve_home_dir(source_env)

    if raw_os.startswith("darwin"):
        for cand in (Path("/Applications/Freefall.app"), home / "Applications" / "Freefall.app"):
            if cand.is_dir():
                return {"installed": True, "path": str(cand), "kind": "macos_app_bundle"}
        return {"installed": False, "path": None, "kind": "macos_app_bundle"}

    if raw_os.startswith("linux"):
        appimage = home / ".local" / "bin" / "freefall"
        if appimage.is_file() and os.access(appimage, os.X_OK):
            return {"installed": True, "path": str(appimage), "kind": "linux_preview_appimage"}
        return {"installed": False, "path": None, "kind": "linux_preview_appimage"}

    if raw_os.startswith("win"):
        return {"installed": False, "path": None, "kind": "windows_preview_msi"}

    return {"installed": False, "path": None, "kind": "unknown"}


def detect_platform_environment(
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
    arch_name: str | None = None,
) -> PlatformStatus:
    """Detect OS, desktop GUI availability, and upstream Freefall platform support notes."""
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
        notes = (
            "macOS 14+ is Freefall's primary desktop platform. Required macOS permissions: "
            "Screen Recording, Accessibility, and Input Monitoring (plus Microphone for push-to-talk).",
            "Unsigned DMG note: Freefall-macOS.dmg is not Apple Developer ID signed yet. On first open, "
            "approve it via System Settings > Privacy & Security > Open Anyway (or install via the "
            f"SHA-256-verified one-liner: curl -fsSL {UPSTREAM_INSTALL_SCRIPT_URL} | sh).",
        )
        if is_ssh and not has_aqua_hint:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=False,
                headless=True,
                session_type="ssh-headless",
                support_tier="primary",
                gui_guidance=(
                    "macOS SSH session detected without an active Aqua GUI session hint. "
                    "Ensure a desktop user is logged in locally with Freefall.app running and "
                    "Screen Recording / Accessibility permissions granted."
                ),
                platform_notes=notes,
            )
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=True,
            headless=False,
            session_type="aqua",
            support_tier="primary",
            gui_guidance=None,
            platform_notes=notes,
        )

    if os_name == "linux":
        wayland = _env_str(source_env, "WAYLAND_DISPLAY")
        x11 = _env_str(source_env, "DISPLAY")
        preview_notes = (
            "Linux desktop support in Freefall v0.2.0 is in PREVIEW (Freefall-linux-x86_64.AppImage "
            "for X11/Wayland portals + AT-SPI; on-screen drawing is macOS-only).",
        )
        if wayland:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=True,
                headless=False,
                session_type="wayland",
                support_tier="preview",
                gui_guidance=None,
                platform_notes=preview_notes,
            )
        if x11:
            return PlatformStatus(
                os_name=os_name,
                arch=arch,
                has_gui_session=True,
                headless=False,
                session_type="x11",
                support_tier="preview",
                gui_guidance=None,
                platform_notes=preview_notes,
            )
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=False,
            headless=True,
            session_type="headless",
            support_tier="preview",
            gui_guidance=(
                "Headless Linux environment detected (no DISPLAY or WAYLAND_DISPLAY). "
                "Freefall requires a desktop display session (macOS 14+ primary, or Linux/Windows preview desktop). "
                "Deploy this plugin on a Mac Node or desktop node for live screen/voice workflows."
            ),
            platform_notes=preview_notes,
        )

    if os_name == "windows":
        return PlatformStatus(
            os_name=os_name,
            arch=arch,
            has_gui_session=True,
            headless=False,
            session_type="windows-desktop",
            support_tier="preview",
            gui_guidance=None,
            platform_notes=(
                "Windows support in Freefall v0.2.0 is in PREVIEW (Freefall-windows-x64.msi). "
                "The MSI is not signed yet (Windows SmartScreen may warn on first run), and on-screen drawing is macOS-only.",
            ),
        )

    return PlatformStatus(
        os_name=os_name,
        arch=arch,
        has_gui_session=False,
        headless=True,
        session_type="unknown",
        support_tier="unsupported",
        gui_guidance=f"Unsupported or headless platform '{os_name}'. Use a macOS 14+ (or preview Linux/Windows) desktop node.",
        platform_notes=(),
    )


def probe_tcp_loopback(port: int, *, timeout: float = 0.3) -> bool:
    """Non-intrusive read-only check whether 127.0.0.1:<port> accepts TCP connections."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            return sock.connect_ex(("127.0.0.1", port)) == 0
    except OSError:
        return False


def control_channel_path(
    port: int,
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
) -> Path:
    """Return upstream Freefall's owner-only control channel path under ~/.freefall."""
    home = resolve_home_dir(env)
    raw_os = (platform_name or sys.platform).lower()
    if raw_os.startswith("win"):
        return home / ".freefall" / f"control-{port}.json"
    return home / ".freefall" / f"control-{port}.sock"


def probe_brain_control_channel(
    port: int,
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
    timeout: float = 0.5,
) -> dict[str, Any]:
    """Read-only probe of Freefall's local brain control channel (zero capture or side effects).

    Sends `{"op": "tasks"}\\n` to the running brain's control socket:
    - `{"offline": true}` -> brain is listening, but NO desktop client is connected (dry-run only).
    - `{"value": [...]}` -> brain is listening and a desktop client IS connected.
    - `{"error": "connect only one app for MCP control"}` -> multiple clients connected.
    """
    raw_os = (platform_name or sys.platform).lower()
    path = control_channel_path(port, env, platform_name=platform_name)
    exists = path.exists()

    if not exists:
        return {
            "path": str(path),
            "exists": False,
            "reachable": False,
            "desktop_client_connected": False,
            "state": "absent",
            "detail": None,
        }

    if raw_os.startswith("win"):
        try:
            endpoint = json.loads(path.read_text(encoding="utf-8"))
            ctrl_port = int(endpoint["port"])
            token = endpoint["token"]
            if not isinstance(token, str):
                return {
                    "path": str(path),
                    "exists": True,
                    "reachable": False,
                    "desktop_client_connected": False,
                    "state": "malformed",
                    "detail": "Control endpoint file has non-string token.",
                }
            req_bytes = (json.dumps({"op": "tasks", "token": token}) + "\n").encode("utf-8")
            with socket.create_connection(("127.0.0.1", ctrl_port), timeout=timeout) as sock:
                sock.settimeout(timeout)
                sock.sendall(req_bytes)
                raw = _recv_line(sock)
        except (OSError, ValueError, KeyError, TypeError) as exc:
            return {
                "path": str(path),
                "exists": True,
                "reachable": False,
                "desktop_client_connected": False,
                "state": "unreachable",
                "detail": str(exc),
            }
    else:
        af_unix = getattr(socket, "AF_UNIX", None)
        if af_unix is None:
            return {
                "path": str(path),
                "exists": True,
                "reachable": False,
                "desktop_client_connected": False,
                "state": "unsupported",
                "detail": "AF_UNIX sockets unavailable on this Python runtime.",
            }
        try:
            with socket.socket(af_unix, socket.SOCK_STREAM) as sock:
                sock.settimeout(timeout)
                sock.connect(str(path))
                sock.sendall(b'{"op": "tasks"}\n')
                raw = _recv_line(sock)
        except OSError as exc:
            return {
                "path": str(path),
                "exists": True,
                "reachable": False,
                "desktop_client_connected": False,
                "state": "stale_or_unreachable",
                "detail": str(exc),
            }

    try:
        parsed = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        return {
            "path": str(path),
            "exists": True,
            "reachable": True,
            "desktop_client_connected": False,
            "state": "invalid_response",
            "detail": "Brain control channel returned non-JSON response.",
        }

    if not isinstance(parsed, dict):
        return {
            "path": str(path),
            "exists": True,
            "reachable": True,
            "desktop_client_connected": False,
            "state": "invalid_response",
            "detail": "Unexpected control channel payload.",
        }

    if parsed.get("offline") is True:
        return {
            "path": str(path),
            "exists": True,
            "reachable": True,
            "desktop_client_connected": False,
            "state": "brain_running_no_client",
            "detail": "Brain is running, but no Freefall desktop client is connected (MCP falls back to dry-run only).",
        }

    if "value" in parsed:
        tasks_list = parsed["value"] if isinstance(parsed["value"], list) else []
        return {
            "path": str(path),
            "exists": True,
            "reachable": True,
            "desktop_client_connected": True,
            "state": "desktop_client_connected",
            "active_task_count": len(tasks_list),
            "detail": "Desktop client connected to local brain.",
        }

    if "error" in parsed:
        return {
            "path": str(path),
            "exists": True,
            "reachable": True,
            "desktop_client_connected": False,
            "state": "error",
            "detail": str(parsed["error"]),
        }

    return {
        "path": str(path),
        "exists": True,
        "reachable": True,
        "desktop_client_connected": False,
        "state": "unknown",
        "detail": None,
    }


def _recv_line(sock: socket.socket, limit: int = 65536) -> str:
    chunks: list[bytes] = []
    total = 0
    while total < limit:
        data = sock.recv(4096)
        if not data:
            break
        chunks.append(data)
        total += len(data)
        if b"\n" in data:
            break
    return b"".join(chunks).decode("utf-8", errors="replace").splitlines()[0] if chunks else ""


def detect_configured_key_envs(env: Mapping[str, str] | None = None) -> list[str]:
    """Return ONLY the names of present provider API key env vars (never values)."""
    source = env if env is not None else os.environ
    present: list[str] = []
    for var_names in PROVIDER_KEY_ENVS.values():
        for name in var_names:
            if _env_str(source, name) and name not in present:
                present.append(name)
    return present


def run_freefall_doctor(
    binary_path: str,
    env: Mapping[str, str] | None = None,
    *,
    timeout: float = 8.0,
) -> dict[str, Any]:
    """Run read-only `freefall doctor` (never `--ping`) and return a structured summary."""
    proc_env = dict(env) if env is not None else dict(os.environ)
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
            "summary": f"freefall doctor timed out after {timeout:.0f}s",
            "missing_permissions": [],
            "fix_count": None,
            "lines": [],
        }
    except OSError as exc:
        return {
            "ran": False,
            "ok": False,
            "exit_code": None,
            "summary": f"Failed to execute freefall doctor: {exc}",
            "missing_permissions": [],
            "fix_count": None,
            "lines": [],
        }

    stdout_lines = [line.rstrip() for line in (res.stdout or "").splitlines() if line.strip()]
    stderr_lines = [line.rstrip() for line in (res.stderr or "").splitlines() if line.strip()]
    all_lines = stdout_lines + stderr_lines

    missing_perms: list[str] = []
    fix_count: int | None = None
    all_good = False
    for line in stdout_lines:
        stripped = line.strip()
        if stripped.startswith("All good"):
            all_good = True
            fix_count = 0
        elif stripped.startswith("To fix (") and "):" in stripped:
            num_str = stripped[len("To fix (") :].split(")", 1)[0]
            if num_str.isdigit():
                fix_count = int(num_str)
        for perm_name in ("Screen Recording", "Accessibility", "Input Monitoring", "Post events", "Microphone"):
            if stripped.startswith(perm_name) and ("MISSING" in stripped or "DENIED" in stripped):
                missing_perms.append(perm_name)

    if res.returncode != 0:
        doctor_ok = False
    elif all_good:
        doctor_ok = True
    elif fix_count is not None:
        doctor_ok = fix_count == 0
    else:
        doctor_ok = not missing_perms

    if res.returncode != 0:
        summary = (stderr_lines[0] if stderr_lines else f"exited with status {res.returncode}")
    elif all_good:
        summary = "All good"
    elif fix_count is not None and fix_count > 0:
        perm_part = f"; missing permissions: {', '.join(missing_perms)}" if missing_perms else ""
        summary = f"{fix_count} item(s) to fix{perm_part}"
    elif missing_perms:
        summary = f"missing permissions: {', '.join(missing_perms)}"
    else:
        summary = stdout_lines[0] if stdout_lines else "ok"

    return {
        "ran": True,
        "ok": doctor_ok,
        "exit_code": res.returncode,
        "summary": summary[:200],
        "missing_permissions": missing_perms,
        "fix_count": fix_count,
        "lines": all_lines[:30],
    }


def build_mcp_launch_plan(
    config: PluginConfig,
    env: Mapping[str, str] | None = None,
    *,
    state_dir: Path | None = None,
    require_binary: bool = True,
    require_http_token: bool = True,
) -> LaunchPlan:
    """Construct validated argv and safe env diff for `freefall mcp`.

    Enforces Freefall's safety boundaries:
    - Always forces FREEFALL_CONFIRMATIONS=true and FREEFALL_RISK_CHECK=mutating so
      ambient environment variables cannot weaken Freefall's safety gate.
    - Sets FREEFALL_PORT explicitly from config.brain_port (default 8765).
    - Passes FREEFALL_PROVIDER / FREEFALL_DECIDER only when configured.
    - For HTTP transport, binds strictly to 127.0.0.1:<http_port> and validates
      FREEFALL_MCP_TOKEN without echoing or writing the secret.
    """
    source_env = env if env is not None else os.environ
    validated = validate_config_data(
        config.to_dict(), config_path=config.config_path, exists=config.exists
    )

    binary_info = detect_freefall_binary(
        explicit_path=validated.binary_path,
        env=source_env,
        state_dir=state_dir,
        include_version=False,
        verify_cli=require_binary,
    )
    if not binary_info.installed or not binary_info.path:
        if require_binary:
            detail = binary_info.error or (
                "freefall CLI binary not found. Install the isolated Python brain via "
                "`install.py --install-brain` (requires Python >= 3.11) or set binary_path in config.json."
            )
            raise ConfigError(detail)
        resolved_bin = validated.binary_path or "freefall"
    else:
        if require_binary and binary_info.is_freefall_agent is False:
            raise ConfigError(binary_info.error or f"Invalid freefall binary at {binary_info.path}.")
        resolved_bin = binary_info.path

    argv: list[str] = [resolved_bin, "mcp"]
    http_endpoint: str | None = None
    warnings: list[str] = []

    if validated.transport == "http":
        bind_addr = f"127.0.0.1:{validated.http_port}"
        argv.extend(["--http", bind_addr])
        http_endpoint = f"http://{bind_addr}/mcp"
        if require_http_token:
            token_ok, token_err = validate_mcp_http_token(source_env.get("FREEFALL_MCP_TOKEN", ""))
            if not token_ok:
                raise ConfigError(token_err or "Invalid FREEFALL_MCP_TOKEN.")

    env_set: dict[str, str] = {
        "FREEFALL_PORT": str(validated.brain_port),
        # Explicitly keep Freefall's safety gate active; never disable confirmations or risk checks.
        "FREEFALL_CONFIRMATIONS": "true",
        "FREEFALL_RISK_CHECK": "mutating",
    }
    if validated.provider:
        env_set["FREEFALL_PROVIDER"] = validated.provider
    if validated.decider:
        env_set["FREEFALL_DECIDER"] = validated.decider

    env_unset: tuple[str, ...] = ()

    if validated.default_mode == "drive":
        warnings.append(
            "NOTE: default_mode is 'drive' (real mouse/keyboard). Freefall still requires explicit "
            "Drive opt-in inside Freefall.app and enforces Esc x2 stop + safety confirmations."
        )

    return LaunchPlan(
        argv=tuple(argv),
        env_set=env_set,
        env_unset=env_unset,
        warnings=tuple(warnings),
        binary_path=resolved_bin,
        config_path=str(validated.config_path) if validated.config_path else "",
        transport=validated.transport,
        brain_port=validated.brain_port,
        http_endpoint=http_endpoint,
    )


def build_mcp_config_payload(
    launcher_command: str,
    *,
    config: PluginConfig,
    config_path: Path | None = None,
    explicit_config: bool = False,
    server_name: str = "freefall",
) -> dict[str, Any]:
    """Build single-session MCP config JSON for `claude --mcp-config <tmp.json>`.

    Never embeds raw secrets into the emitted JSON.
    """
    if config.transport == "http":
        return {
            "mcpServers": {
                server_name: {
                    "type": "http",
                    "url": f"http://127.0.0.1:{config.http_port}/mcp",
                    "headers": {
                        "Authorization": "Bearer ${FREEFALL_MCP_TOKEN}",
                    },
                }
            }
        }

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
    """Reject unknown or safety-weakening CLI flags passed to collie-freefall-mcp."""
    if not unknown_args:
        return
    for raw in unknown_args:
        token = raw.strip()
        flag_name = token.split("=", 1)[0]
        if flag_name in FORBIDDEN_PASSTHROUGH_FLAGS:
            raise SecurityError(
                f"Refusing unauthorized CLI argument '{token}'. "
                "Transport, ports, provider, decider, and binary path are controlled exclusively "
                "by ~/.collie/freefall/config.json, and safety bypass flags are never allowed."
            )
    joined = " ".join(unknown_args)
    raise SecurityError(
        f"Refusing unexpected CLI argument(s): {joined}. "
        "collie-freefall-mcp does not allow arbitrary passthrough flags; configure options in "
        "~/.collie/freefall/config.json."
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
    state_dir: Path | None = None,
    python_bin: str | None = None,
    dry_run: bool = False,
) -> tuple[Path, str]:
    """Install `~/.local/bin/collie-freefall-mcp` atomically without overwriting unmanaged files."""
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
    state_line = (
        f"if [ -z \"${{FREEFALL_PLUGIN_STATE_DIR:-}}\" ]; then export FREEFALL_PLUGIN_STATE_DIR={shlex.quote(str(state_dir))}; fi\n"
        if state_dir is not None
        else ""
    )
    shim_content = (
        "#!/usr/bin/env bash\n"
        f"{MANAGED_SHIM_MARKER}\n"
        "set -euo pipefail\n"
        f"export FREEFALL_PLUGIN_DIR={shlex.quote(str(plugin_dir))}\n"
        f"if [ -z \"${{FREEFALL_PLUGIN_BIN_DIR:-}}\" ]; then export FREEFALL_PLUGIN_BIN_DIR={shlex.quote(str(bin_dir))}; fi\n"
        f"{state_line}"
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


def remove_managed_state_dir(state_dir: Path, *, dry_run: bool = False) -> str:
    """Remove the plugin's isolated venv/state directory only if marked as managed."""
    if not state_dir.exists():
        return "absent"
    marker_file = state_dir / MANAGED_STATE_MARKER_FILE
    if not marker_file.is_file():
        return "skipped_unmanaged"
    if dry_run:
        return "would_remove"
    shutil.rmtree(state_dir)
    return "removed"


def _choose_installer(requested: str, env: Mapping[str, str]) -> tuple[str, str | None]:
    mode = requested.strip().lower()
    if mode not in VALID_INSTALLERS:
        raise ConfigError(f"Unsupported installer '{requested}'. Expected one of: {', '.join(VALID_INSTALLERS)}.")
    path_env = env.get("PATH", "")
    uv_bin = shutil.which("uv", path=path_env) if path_env else None
    if mode == "uv":
        if not uv_bin:
            raise ConfigError("Installer 'uv' requested, but 'uv' was not found on PATH.")
        return "uv", uv_bin
    if mode == "venv":
        return "venv", None
    if uv_bin:
        return "uv", uv_bin
    return "venv", None


def _compose_package_target(package_spec: str, extras: Sequence[str] = ()) -> str:
    """Append validated optional extras (`voice`, `local-stt`) to a local or git package spec."""
    validated_spec = validate_package_spec(package_spec)
    cleaned_extras: list[str] = []
    for extra in extras:
        name = extra.strip().lower()
        if not name:
            continue
        if name not in VALID_EXTRAS:
            raise ConfigError(f"Unsupported extra '{extra}'. Allowed extras: {', '.join(VALID_EXTRAS)}.")
        if name not in cleaned_extras:
            cleaned_extras.append(name)
    if not cleaned_extras:
        return validated_spec

    extras_suffix = f"[{','.join(cleaned_extras)}]"
    if validated_spec.startswith("git+"):
        return f"freefall{extras_suffix} @ {validated_spec}"
    return f"{validated_spec}{extras_suffix}"


def install_isolated_brain(
    *,
    state_dir: Path,
    env: Mapping[str, str] | None = None,
    installer: str = "auto",
    package_spec: str = DEFAULT_PACKAGE_SPEC,
    extras: Sequence[str] = (),
    python_bin: str | None = None,
    upgrade: bool = False,
    dry_run: bool = False,
    timeout: float = 300.0,
) -> dict[str, Any]:
    """Install or upgrade the upstream Freefall Python brain inside an isolated venv.

    Uses `uv` (preferred) or `python3 -m venv` + `pip` strictly inside `<state_dir>/venv`.
    Never modifies global Python site-packages, ~/.claude/settings.json, or ~/.codex/config.toml.
    """
    source_env = dict(env) if env is not None else dict(os.environ)
    target = _compose_package_target(package_spec, extras)
    chosen_installer, uv_bin = _choose_installer(installer, source_env)
    venv_dir = state_dir / "venv"
    venv_python = (venv_dir / "Scripts" / "python.exe") if os.name == "nt" else (venv_dir / "bin" / "python")
    venv_freefall = _venv_freefall_path(venv_dir)

    resolved_py, py_ver = find_compatible_python(explicit=python_bin, env=source_env)
    if chosen_installer == "venv" and not resolved_py:
        raise ConfigError(
            "Python >= 3.11 is required to install the Freefall Python brain "
            "(install Python 3.11+ or install `uv` from https://docs.astral.sh/uv/)."
        )

    planned_cmds: list[list[str]] = []
    if chosen_installer == "uv":
        assert uv_bin is not None
        venv_cmd = [uv_bin, "venv", "--python", resolved_py or ">=3.11", str(venv_dir)]
        pip_cmd = [uv_bin, "pip", "install", "--python", str(venv_python)]
        if upgrade:
            pip_cmd.append("--upgrade")
        pip_cmd.append(target)
        planned_cmds = [venv_cmd, pip_cmd]
    else:
        assert resolved_py is not None
        venv_cmd = [resolved_py, "-m", "venv", str(venv_dir)]
        pip_cmd = [str(venv_python), "-m", "pip", "install", "--disable-pip-version-check"]
        if upgrade:
            pip_cmd.append("--upgrade")
        pip_cmd.append(target)
        planned_cmds = [venv_cmd, pip_cmd]

    if dry_run:
        return {
            "executed": False,
            "dry_run": True,
            "installer": chosen_installer,
            "python": resolved_py,
            "python_version": py_ver,
            "state_dir": str(state_dir),
            "venv_dir": str(venv_dir),
            "target": target,
            "upgrade": upgrade,
            "commands": [" ".join(shlex.quote(tok) for tok in cmd) for cmd in planned_cmds],
        }

    state_dir.mkdir(parents=True, exist_ok=True)
    write_secure_file(
        state_dir / MANAGED_STATE_MARKER_FILE,
        f"{MANAGED_SHIM_MARKER}\nplugin={PLUGIN_ID}\n",
        mode=0o600,
        dir_mode=0o700,
    )

    if not venv_python.exists():
        res_venv = subprocess.run(
            planned_cmds[0],
            env=source_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if res_venv.returncode != 0:
            return {
                "executed": True,
                "dry_run": False,
                "ok": False,
                "step": "create_venv",
                "installer": chosen_installer,
                "venv_dir": str(venv_dir),
                "target": target,
                "exit_code": res_venv.returncode,
                "stdout": (res_venv.stdout or "").strip()[-1000:],
                "stderr": (res_venv.stderr or "").strip()[-1000:],
            }

    res_pip = subprocess.run(
        planned_cmds[1],
        env=source_env,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if res_pip.returncode != 0:
        return {
            "executed": True,
            "dry_run": False,
            "ok": False,
            "step": "install_package",
            "installer": chosen_installer,
            "venv_dir": str(venv_dir),
            "target": target,
            "exit_code": res_pip.returncode,
            "stdout": (res_pip.stdout or "").strip()[-1000:],
            "stderr": (res_pip.stderr or "").strip()[-1000:],
        }

    if not venv_freefall.is_file() or not os.access(venv_freefall, os.X_OK):
        return {
            "executed": True,
            "dry_run": False,
            "ok": False,
            "step": "verify_binary",
            "installer": chosen_installer,
            "venv_dir": str(venv_dir),
            "target": target,
            "exit_code": 1,
            "stdout": "",
            "stderr": f"Package installed but 'freefall' executable was not found at {venv_freefall}.",
        }

    return {
        "executed": True,
        "dry_run": False,
        "ok": True,
        "installer": chosen_installer,
        "python": resolved_py,
        "python_version": py_ver,
        "state_dir": str(state_dir),
        "venv_dir": str(venv_dir),
        "binary_path": str(venv_freefall),
        "target": target,
        "upgrade": upgrade,
        "exit_code": 0,
        "stdout": (res_pip.stdout or "").strip()[-1000:],
        "stderr": (res_pip.stderr or "").strip()[-1000:],
    }
