"""Collie ACP bridge wrapper for Microsoft FreeHand (`freehand-ai`).

Stdlib-only wrapper providing `--models [--json]` discovery, Web UI plugin
config (`~/.collie/freehand/config.json`) + `0600` secret lookup
(`~/.collie/secrets.json`), model-family native protocol routing (preserving
Anthropic KV prefix caches), non-git aggregation workspace guardrails with
`--no-undo` detection, isolated `FREEHAND_HOME`, and secret-free `--doctor`
diagnostics.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib import error as urlerror, parse as urlparse, request as urlrequest

ALL_EFFORTS = ("none", "low", "medium", "high", "xhigh", "max")
FAMILY_EFFORTS = {
    "anthropic": ("none", "low", "medium", "high", "max"),
    "openai": ("low", "medium", "high", "xhigh"),
    "chat": ("none", "low", "medium", "high", "max"),
}
OPENROUTER_API_BASE = "https://openrouter.ai/api/v1"
DEFAULT_EFFORT = "high"
PLUGIN_SECRET_NAMESPACE = "plugin:freehand"
PLUGIN_SECRET_KEY = "api_key"
PLUGIN_SECRET_ENV = "FREEHAND_API_KEY"
USER_AGENT = "collie-freehand-acp/0.2"
SNAPSHOT_IGNORED = frozenset({
    "node_modules", ".venv", "venv", "__pycache__",
    ".mypy_cache", ".pytest_cache", ".ruff_cache", ".tox", ".DS_Store",
})
TRUTHY, FALSY = frozenset({"1", "true", "yes", "on"}), frozenset({"0", "false", "no", "off"})

PROVIDER_ALIASES = {
    "": "auto", "auto": "auto", "gateway": "gateway",
    "anthropic": "anthropic", "anthropic-messages": "anthropic", "messages": "anthropic",
    "openai": "openai-responses", "responses": "openai-responses", "openai-responses": "openai-responses",
    "chat": "openai-chat", "openai-chat": "openai-chat", "openai-compatible": "openai-chat", "compatible": "openai-chat",
    "openrouter": "openrouter",
}

CATALOGS: dict[str, tuple[tuple[str, str, int], ...]] = {
    "anthropic": (
        ("claude-opus-5-5", "Claude Opus 5.5", 1000000),
        ("claude-sonnet-5-5", "Claude Sonnet 5.5", 1000000),
        ("claude-opus-4-6", "Claude Opus 4.6", 1000000),
        ("claude-sonnet-4-6", "Claude Sonnet 4.6", 1000000),
    ),
    "openai": (
        ("gpt-6.1-sol", "GPT-6.1 Sol", 500000),
        ("gpt-6-astra", "GPT-6 Astra", 272000),
        ("gpt-6.2-astra", "GPT-6.2 Astra", 1050000),
    ),
    "openrouter": (
        ("anthropic/claude-opus-5.5", "Claude Opus 5.5 (OpenRouter)", 1000000),
        ("openai/gpt-6-astra", "GPT-6 Astra (OpenRouter)", 272000),
        ("google/gemini-4-neon", "Gemini 4 Neon (OpenRouter)", 1048576),
        ("deepseek/deepseek-v4-pro", "DeepSeek V4 Pro (OpenRouter)", 1048576),
    ),
}
KNOWN_MODELS = {mid: (label, ctx) for rows in CATALOGS.values() for mid, label, ctx in rows}

_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9._:/@\[\]=,-]{1,120}$")
_ENV_VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,63}$")
_VERSION_PATH_RE = re.compile(r"/v\d+(?:[A-Za-z0-9._-]*)?(?:/|$)")
_OPENAI_FAMILY_RE = re.compile(r"(?:^|[-_/])(gpt-\d|gpt\d|chatgpt-|codex-)")
_OPENAI_O_RE = re.compile(r"^(?:[a-z0-9]+-)?o[134](?:$|[-.])")
_NO_UNDO_RE = re.compile(r"(?:^|\s)--no-undo(?:\s|,|=|$)")


@dataclass(frozen=True)
class PluginSettings:
    config_path: Path | None
    config_status: str  # "loaded" | "not found" | "invalid" | "unconfigured"
    secrets_path: Path | None
    secrets_status: str  # "present" | "not configured" | "invalid" | "unconfigured"
    api_base: str = ""
    default_model: str = ""
    provider: str = ""
    default_effort: str = ""
    api_key_env: str = ""
    discover_models: bool | None = None
    workspace_guard: str = ""
    has_secret_api_key: bool = False
    has_plaintext_config_secret: bool = False


@dataclass(frozen=True)
class RouteSpec:
    provider: str | None
    api_base: str | None
    api_key_env: str | None
    model: str | None
    protocol_label: str
    reason: str


@dataclass(frozen=True)
class GuardDecision:
    allow: bool
    no_undo_placement: str | None  # "global" | "acp" | None
    message: str | None


def _env(env: Mapping[str, str], key: str) -> str:
    return str(env.get(key, "") or "").strip()


def _int_env(env: Mapping[str, str], key: str, default: int) -> int:
    try:
        return max(1, int(_env(env, key)))
    except ValueError:
        return default


def _str_field(data: Mapping[str, Any], key: str) -> str:
    val = data.get(key)
    return val.strip() if isinstance(val, str) else ""


def _bool_field(data: Mapping[str, Any], key: str) -> bool | None:
    val = data.get(key)
    if isinstance(val, bool):
        return val
    if isinstance(val, str):
        low = val.strip().lower()
        if low in TRUTHY:
            return True
        if low in FALSY:
            return False
    return None


def _normalize_base(url: str, suffixes: tuple[str, ...]) -> str:
    raw = url.strip()
    if not raw:
        return ""
    parts = urlparse.urlsplit(raw)
    if parts.scheme and parts.netloc:
        path = parts.path.rstrip("/")
        for suffix in suffixes:
            if path.endswith(suffix):
                path = path[: -len(suffix)].rstrip("/")
                break
        return urlparse.urlunsplit((parts.scheme, parts.netloc, path, "", ""))
    cleaned = raw.rstrip("/")
    for suffix in suffixes:
        if cleaned.endswith(suffix):
            return cleaned[: -len(suffix)].rstrip("/")
    return cleaned


def _normalize_anthropic_base(url: str) -> str:
    """Strip endpoint suffixes and trailing `/v1` because the Anthropic SDK appends `/v1/messages`."""
    cleaned = _normalize_base(
        url,
        ("/v1/messages", "/v1/chat/completions", "/v1/responses", "/messages", "/chat/completions", "/responses"),
    )
    return _normalize_base(cleaned, ("/v1",))


def _normalize_openai_base(url: str) -> str:
    """Strip endpoint suffixes and ensure a versioned base path (defaulting to `/v1`)."""
    cleaned = _normalize_base(url, ("/chat/completions", "/responses", "/messages"))
    if not cleaned:
        return ""
    parsed = urlparse.urlsplit(cleaned)
    if parsed.scheme and parsed.netloc and not _VERSION_PATH_RE.search(parsed.path or ""):
        return f"{cleaned}/v1"
    return cleaned


def _sanitize_url_for_display(url: str) -> str:
    """Strip any embedded credentials, query params, or fragments before display."""
    raw = url.strip()
    if not raw:
        return ""
    parts = urlparse.urlsplit(raw)
    if not parts.scheme or not parts.netloc:
        return raw.split("?", 1)[0]
    host = parts.hostname or ""
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = f"{host}:{parts.port}" if parts.port else host
    return urlparse.urlunsplit((parts.scheme, netloc, parts.path, "", ""))


def _validate_env_var_name(raw: str, source_label: str) -> str:
    name = raw.strip()
    if not name:
        return ""
    if not _ENV_VAR_NAME_RE.match(name):
        raise ValueError(
            f"Invalid {source_label} environment variable name "
            "(expected ^[A-Za-z_][A-Za-z0-9_]{0,63}$, e.g. GATEWAY_API_KEY; store raw API keys in secrets.json via api_key)."
        )
    return name


def _is_openrouter(url: str) -> bool:
    host = (urlparse.urlsplit(url.strip()).hostname or "").lower()
    return host == "openrouter.ai" or host.endswith(".openrouter.ai")


def _model_family(model: str) -> str:
    raw = model.strip().lower()
    if not raw:
        return "openai"
    leaf = raw.rsplit("/", 1)[-1]
    if raw.startswith("anthropic/") or "claude-" in leaf or "claude_" in leaf or leaf.startswith("claude"):
        return "anthropic"
    if "gpt-oss" in leaf:
        return "chat"
    if raw.startswith("openai/") or _OPENAI_FAMILY_RE.search(leaf) or _OPENAI_O_RE.match(leaf):
        return "openai"
    return "chat"


def _normalize_effort(raw: str | None) -> str | None:
    val = (raw or "").strip().lower()
    if not val:
        return None
    val = "none" if val == "off" else val
    if val not in ALL_EFFORTS:
        raise ValueError(f"Unsupported reasoning effort {raw!r} (expected: {', '.join(ALL_EFFORTS)}).")
    return val


def resolve_collie_dir(env: Mapping[str, str]) -> Path | None:
    if explicit := (_env(env, "COLLIE_HOME") or _env(env, "COLLIE_DIR")):
        return Path(explicit).expanduser().resolve()
    if cfg_file := (_env(env, "FREEHAND_CONFIG_FILE") or _env(env, "COLLIE_CONFIG_FILE")):
        p = Path(cfg_file).expanduser().resolve()
        if p.parent.name == "freehand":
            return p.parent.parent
    for key in ("COLLIE_PLUGIN_DIR", "FREEHAND_PLUGIN_DIR"):
        if raw_dir := _env(env, key):
            p = Path(raw_dir).expanduser().resolve()
            if p.name == "freehand" and p.parent.name == "plugins":
                root = p.parent.parent
                if not (root / "collie-plugins.json").exists() and (
                    (p / ".meta.json").exists()
                    or (root / "secrets.json").exists()
                    or (root / "freehand" / "config.json").exists()
                ):
                    return root
    if home := _env(env, "HOME"):
        return (Path(home).expanduser() / ".collie").resolve()
    return None


def resolve_plugin_config_path(env: Mapping[str, str]) -> Path | None:
    if explicit := (_env(env, "FREEHAND_CONFIG_FILE") or _env(env, "COLLIE_CONFIG_FILE")):
        return Path(explicit).expanduser().resolve()
    if collie_dir := resolve_collie_dir(env):
        return collie_dir / "freehand" / "config.json"
    return None


def resolve_secrets_path(env: Mapping[str, str]) -> Path | None:
    if collie_dir := resolve_collie_dir(env):
        return collie_dir / "secrets.json"
    return None


def _read_secrets_entry(secrets_path: Path | None) -> tuple[str | None, str]:
    """Read `plugin:freehand.api_key` from `secrets.json`. Never logs or echoes values."""
    if secrets_path is None:
        return None, "unconfigured"
    if not secrets_path.is_file():
        return None, "not configured"
    try:
        raw = json.loads(secrets_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "invalid"
    if not isinstance(raw, dict):
        return None, "invalid"
    ns = raw.get(PLUGIN_SECRET_NAMESPACE)
    if not isinstance(ns, dict):
        return None, "not configured"
    val = ns.get(PLUGIN_SECRET_KEY)
    if isinstance(val, str) and val.strip():
        return val.strip(), "present"
    return None, "not configured"


def load_plugin_secret_key(env: Mapping[str, str]) -> str | None:
    """Return the stored `plugin:freehand` API key from `secrets.json`, or None."""
    val, _ = _read_secrets_entry(resolve_secrets_path(env))
    return val


def load_plugin_settings(env: Mapping[str, str]) -> PluginSettings:
    """Load non-secret settings from `~/.collie/freehand/config.json` and check secret presence."""
    cfg_path = resolve_plugin_config_path(env)
    sec_path = resolve_secrets_path(env)
    secret_val, sec_status = _read_secrets_entry(sec_path)
    has_secret = bool(secret_val)

    if cfg_path is None:
        return PluginSettings(None, "unconfigured", sec_path, sec_status, has_secret_api_key=has_secret)
    if not cfg_path.is_file():
        return PluginSettings(cfg_path, "not found", sec_path, sec_status, has_secret_api_key=has_secret)
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return PluginSettings(cfg_path, "invalid", sec_path, sec_status, has_secret_api_key=has_secret)
    if not isinstance(raw, dict):
        return PluginSettings(cfg_path, "invalid", sec_path, sec_status, has_secret_api_key=has_secret)

    return PluginSettings(
        config_path=cfg_path,
        config_status="loaded",
        secrets_path=sec_path,
        secrets_status=sec_status,
        api_base=_str_field(raw, "api_base"),
        default_model=_str_field(raw, "default_model"),
        provider=_str_field(raw, "provider"),
        default_effort=_str_field(raw, "default_effort"),
        api_key_env=_str_field(raw, "api_key_env"),
        discover_models=_bool_field(raw, "discover_models"),
        workspace_guard=_str_field(raw, "workspace_guard"),
        has_secret_api_key=has_secret,
        has_plaintext_config_secret=bool(_str_field(raw, PLUGIN_SECRET_KEY)),
    )


def resolve_state_dir(env: Mapping[str, str]) -> Path:
    if explicit := _env(env, "FREEHAND_PLUGIN_STATE_DIR"):
        return Path(explicit).expanduser().resolve()
    if plugin_dir := _env(env, "COLLIE_PLUGIN_DIR"):
        return Path(plugin_dir).expanduser().resolve() / ".state"
    if collie_dir := resolve_collie_dir(env):
        return collie_dir / "plugins" / "freehand" / ".state"
    return (Path.home() / ".collie") / "plugins" / "freehand" / ".state"


def resolve_freehand_home(env: Mapping[str, str]) -> Path:
    explicit = _env(env, "FREEHAND_HOME")
    return Path(explicit).expanduser() if explicit else (resolve_state_dir(env) / "home")


def resolve_freehand_bin(env: Mapping[str, str]) -> str | None:
    if explicit := _env(env, "FREEHAND_BIN"):
        p = Path(explicit).expanduser()
        return str(p) if p.is_file() and os.access(p, os.X_OK) else shutil.which(explicit, path=env.get("PATH"))
    state_dir = resolve_state_dir(env)
    for cand in (state_dir / "venv" / "bin" / "freehand", state_dir / "pipx" / "bin" / "freehand"):
        if cand.is_file() and os.access(cand, os.X_OK):
            return str(cand)
    return shutil.which("freehand", path=env.get("PATH"))


def _resolve_preferred_key_env(env: Mapping[str, str], cfg: PluginSettings) -> str | None:
    """Resolve explicit/plugin API key env var name.

    Precedence:
      1. Explicit env `FREEHAND_API_KEY_ENV`
      2. Explicit env `FREEHAND_API_KEY` or `secrets.json` (`plugin:freehand.api_key`)
      3. `config.json` `api_key_env` fallback
      4. None (fall back to standard provider env vars)
    """
    if env_key_env := _validate_env_var_name(_env(env, "FREEHAND_API_KEY_ENV"), "FREEHAND_API_KEY_ENV"):
        return env_key_env
    if _env(env, PLUGIN_SECRET_ENV) or cfg.has_secret_api_key:
        return PLUGIN_SECRET_ENV
    if cfg_key_env := _validate_env_var_name(cfg.api_key_env, "config.json api_key_env"):
        return cfg_key_env
    return None


def resolve_route(
    model: str | None,
    env: Mapping[str, str],
    *,
    settings: PluginSettings | None = None,
) -> RouteSpec:
    """Resolve FreeHand provider, api_base, and api_key_env for a target model."""
    cfg = load_plugin_settings(env) if settings is None else settings
    raw_provider = (_env(env, "FREEHAND_PROVIDER") or cfg.provider).lower()
    if raw_provider not in PROVIDER_ALIASES:
        raise ValueError(
            f"Unsupported provider {raw_provider!r} "
            "(expected: auto, anthropic, openai-responses, openai-chat, openrouter, gateway)."
        )
    mode = PROVIDER_ALIASES[raw_provider]
    api_base = _env(env, "FREEHAND_API_BASE") or cfg.api_base
    oai_base = _env(env, "OPENAI_BASE_URL")
    ant_base = _env(env, "FREEHAND_ANTHROPIC_API_BASE") or ("" if api_base else _env(env, "ANTHROPIC_BASE_URL"))
    key_env = _resolve_preferred_key_env(env, cfg)
    eff_model = ((model or "").strip() or _env(env, "FREEHAND_MODEL") or cfg.default_model) or None
    has_ant, has_oai, has_or = (
        bool(_env(env, "ANTHROPIC_API_KEY")),
        bool(_env(env, "OPENAI_API_KEY")),
        bool(_env(env, "OPENROUTER_API_KEY")),
    )

    def build(proto: str, reason: str) -> RouteSpec:
        if proto == "anthropic":
            raw = ant_base or api_base
            base = _normalize_anthropic_base(raw) if raw else None
            key = key_env or ("ANTHROPIC_API_KEY" if (has_ant or not base or not has_oai) else "OPENAI_API_KEY")
            return RouteSpec("anthropic", base, key, eff_model, "Anthropic Messages", reason)
        if proto == "openai-responses":
            raw = api_base or oai_base
            base = _normalize_openai_base(raw) if raw else None
            return RouteSpec("openai-responses", base, key_env or "OPENAI_API_KEY", eff_model, "OpenAI Responses", reason)
        raw = (api_base or OPENROUTER_API_BASE) if proto == "openrouter" else (api_base or oai_base or (OPENROUTER_API_BASE if has_or else ""))
        if not raw:
            raise ValueError(
                "provider=openai-chat requires api_base / FREEHAND_API_BASE "
                "(e.g. https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1)."
            )
        base = _normalize_openai_base(raw)
        is_or = proto == "openrouter" or _is_openrouter(base)
        key = key_env or ("OPENROUTER_API_KEY" if is_or else ("OPENAI_API_KEY" if has_oai else ("OPENROUTER_API_KEY" if has_or else None)))
        return RouteSpec("openai-chat", base, key, eff_model, "OpenRouter (Chat Completions)" if is_or else "OpenAI-Compatible Chat", reason)

    if mode in ("anthropic", "openai-responses", "openai-chat", "openrouter"):
        return build(mode, f"Explicit provider={mode}")
    if (api_base and _is_openrouter(api_base)) or (mode == "auto" and has_or and not any((has_ant, has_oai, api_base, ant_base, oai_base, key_env))):
        return build("openrouter", "Detected OpenRouter configuration")
    if eff_model:
        fam = _model_family(eff_model)
        if fam in ("anthropic", "openai"):
            return build(
                "anthropic" if fam == "anthropic" else "openai-responses",
                "Claude routed to native Anthropic Messages to preserve KV prefix cache"
                if fam == "anthropic"
                else "OpenAI model routed to native OpenAI Responses API",
            )
        if api_base or oai_base or has_or:
            return build("openai-chat", "Third-party/custom model routed to OpenAI-compatible Chat Completions")
        if has_oai != has_ant:
            return build("openai-responses" if has_oai else "anthropic", "Custom model routed via configured API key")
        return RouteSpec(None, None, key_env, eff_model, "FreeHand Default", "Using FreeHand defaults")
    if mode == "gateway" and api_base:
        key = key_env or ("OPENAI_API_KEY" if has_oai else ("ANTHROPIC_API_KEY" if has_ant else None))
        return RouteSpec("openai-responses", _normalize_openai_base(api_base), key, None, "Gateway Default (OpenAI Responses)", "Gateway base configured")
    if api_base:
        return build("openai-chat", "Detected custom API base URL")
    if has_ant and not has_oai:
        return build("anthropic", "Detected ANTHROPIC_API_KEY")
    if has_oai:
        return build("openai-responses", "Detected OPENAI_API_KEY")
    return RouteSpec(None, None, key_env, None, "FreeHand Default", "Using FreeHand local config / login")


def _resolve_token_for_route(route: RouteSpec, env: Mapping[str, str]) -> str:
    if not route.api_key_env:
        return ""
    if val := _env(env, route.api_key_env):
        return val
    if route.api_key_env == PLUGIN_SECRET_ENV:
        return load_plugin_secret_key(env) or ""
    return ""


def _probe_remote_models(route: RouteSpec, env: Mapping[str, str], timeout_s: float = 3.0) -> list[str]:
    base = route.api_base or {
        "anthropic": "https://api.anthropic.com",
        "openai-responses": "https://api.openai.com/v1",
    }.get(route.provider or "", "")
    if not base:
        return []
    is_ant = route.provider == "anthropic"
    url = (_normalize_anthropic_base(base) + "/v1/models") if is_ant else (_normalize_openai_base(base) + "/models")
    token = _resolve_token_for_route(route, env)

    base_headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
    if token:
        ant_headers = {**base_headers, "x-api-key": token, "anthropic-version": "2023-06-01"}
        bearer_headers = {**base_headers, "Authorization": f"Bearer {token}"}
        header_attempts = [ant_headers, bearer_headers] if is_ant else [bearer_headers, ant_headers]
    else:
        header_attempts = [base_headers]

    deadline = time.monotonic() + max(0.1, timeout_s)
    data: Any = None
    for idx, headers in enumerate(header_attempts):
        remaining = deadline - time.monotonic()
        if remaining <= 0.05:
            return []
        try:
            with urlrequest.urlopen(urlrequest.Request(url, headers=headers), timeout=remaining) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            break
        except urlerror.HTTPError as exc:
            if exc.code in (401, 403) and idx + 1 < len(header_attempts):
                continue
            return []
        except (OSError, ValueError, urlerror.URLError):
            return []

    items = data.get("data") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    mids = [
        x.strip() if isinstance(x, str) else str(x.get("id") or "").strip() if isinstance(x, dict) else ""
        for x in items
    ]
    return list(dict.fromkeys(m for m in mids if _MODEL_ID_RE.match(m)))


def _should_discover_models(
    env: Mapping[str, str],
    cfg: PluginSettings,
    custom_base_configured: bool,
    probe_route: RouteSpec | None,
) -> bool:
    raw_env = _env(env, "FREEHAND_DISCOVER_MODELS").lower()
    if raw_env in TRUTHY:
        return True
    if raw_env in FALSY:
        return False
    cfg_enabled = True if cfg.discover_models is None else cfg.discover_models
    if not cfg_enabled or not custom_base_configured or probe_route is None:
        return False
    return bool(_resolve_token_for_route(probe_route, env))


def build_models_payload(env: Mapping[str, str]) -> dict[str, Any]:
    """Build the Collie `--models --json` discovery payload."""
    cfg = load_plugin_settings(env)
    explicit_model = _env(env, "FREEHAND_MODEL") or (cfg.default_model if _MODEL_ID_RE.match(cfg.default_model) else "")
    if not explicit_model and any(
        _env(env, k)
        for k in ("FREEHAND_HOME", "FREEHAND_PLUGIN_STATE_DIR", "COLLIE_PLUGIN_DIR", "COLLIE_HOME", "COLLIE_DIR", "HOME")
    ):
        try:
            fh_cfg = json.loads((resolve_freehand_home(env) / "config.json").read_text(encoding="utf-8"))
            cand = str(fh_cfg.get("model") or "").strip() if isinstance(fh_cfg, dict) else ""
            explicit_model = cand if _MODEL_ID_RE.match(cand) else ""
        except (OSError, ValueError):
            explicit_model = ""

    raw_provider = (_env(env, "FREEHAND_PROVIDER") or cfg.provider).lower()
    mode = PROVIDER_ALIASES.get(raw_provider, "auto")
    api_base = _env(env, "FREEHAND_API_BASE") or cfg.api_base
    custom_base_configured = bool(
        api_base
        or _env(env, "FREEHAND_ANTHROPIC_API_BASE")
        or _env(env, "OPENAI_BASE_URL")
        or _env(env, "ANTHROPIC_BASE_URL")
    )
    has_ant, has_oai, has_or = (
        bool(_env(env, "ANTHROPIC_API_KEY")),
        bool(_env(env, "OPENAI_API_KEY")),
        bool(_env(env, "OPENROUTER_API_KEY")),
    )

    model_ids: list[str] = [p.strip() for p in _env(env, "FREEHAND_MODELS").split(",") if p.strip()]
    if not model_ids:
        probe_route: RouteSpec | None = None
        try:
            probe_route = resolve_route(explicit_model or None, env, settings=cfg)
        except ValueError:
            probe_route = None
        if _should_discover_models(env, cfg, custom_base_configured, probe_route) and probe_route is not None:
            model_ids = _probe_remote_models(probe_route, env)

    if not model_ids:
        if mode == "anthropic" or (mode == "auto" and has_ant and not has_oai and not has_or and not api_base):
            groups: tuple[str, ...] = ("anthropic",)
        elif mode == "openai-responses" or (mode == "auto" and has_oai and not has_ant and not has_or and not api_base):
            groups = ("openai",)
        elif (
            mode == "openrouter"
            or (api_base and _is_openrouter(api_base))
            or (mode == "auto" and has_or and not has_ant and not has_oai and not api_base and not cfg.has_secret_api_key and not _env(env, PLUGIN_SECRET_ENV))
        ):
            groups = ("openrouter",)
        else:
            groups = ("anthropic", "openai", "openrouter") if (has_or and mode != "gateway") else ("anthropic", "openai")
        model_ids = [mid for g in groups for mid, _, _ in CATALOGS[g]]

    def make_entry(mid: str) -> dict[str, Any]:
        label, ctx = KNOWN_MODELS.get(mid, (mid, 0))
        try:
            r = resolve_route(mid, env, settings=cfg)
            note = r.protocol_label
            if r.provider == "anthropic":
                fam = "anthropic"
            elif r.provider == "openai-responses":
                fam = "openai"
            elif r.provider == "openai-chat":
                fam = "chat"
            else:
                fam = _model_family(mid)
        except ValueError:
            note, fam = "Custom", _model_family(mid)
        return {
            "id": mid,
            "label": label,
            "note": note,
            "efforts": list(FAMILY_EFFORTS[fam]),
            **({"context_window": ctx} if ctx else {}),
        }

    models = [make_entry(mid) for mid in dict.fromkeys(m for m in model_ids if _MODEL_ID_RE.match(m))]
    if explicit_model and _MODEL_ID_RE.match(explicit_model):
        if all(m["id"] != explicit_model for m in models):
            models.insert(0, make_entry(explicit_model))
        default_model = explicit_model
    else:
        default_model = models[0]["id"] if models else ""

    raw_default_effort = _env(env, "FREEHAND_EFFORT") or cfg.default_effort
    try:
        default_effort = _normalize_effort(raw_default_effort) or DEFAULT_EFFORT
    except ValueError:
        default_effort = DEFAULT_EFFORT
    advertised = {e for m in models for e in m.get("efforts", ())}
    return {
        "default_model": default_model,
        "default_effort": default_effort,
        "efforts": [e for e in ALL_EFFORTS if e in advertised] or list(ALL_EFFORTS),
        "models": models,
    }


def has_git_root(cwd: Path, *, max_depth: int = 20, home_dir: Path | None = None) -> bool:
    cur, home, root = cwd.resolve(), (home_dir or Path.home()).resolve(), Path(cwd.resolve().anchor)
    for _ in range(max_depth):
        if cur in (home, root):
            return False
        if (cur / ".git").exists():
            return True
        if cur.parent == cur:
            return False
        cur = cur.parent
    return False


def detect_no_undo_support(freehand_bin: str, *, timeout_s: float = 5.0) -> str | None:
    for placement, argv in (("global", [freehand_bin, "--help"]), ("acp", [freehand_bin, "acp", "--help"])):
        try:
            proc = subprocess.run(argv, capture_output=True, text=True, timeout=timeout_s, check=False)
        except (OSError, subprocess.SubprocessError):
            continue
        if proc.returncode == 0 and _NO_UNDO_RE.search(f"{proc.stdout}\n{proc.stderr}"):
            return placement
    return None


def evaluate_workspace_guard(
    cwd: Path,
    freehand_bin: str,
    env: Mapping[str, str],
    *,
    home_dir: Path | None = None,
    settings: PluginSettings | None = None,
) -> GuardDecision:
    cfg = load_plugin_settings(env) if settings is None else settings
    raw_mode = (_env(env, "FREEHAND_WORKSPACE_GUARD") or cfg.workspace_guard).lower()
    guard_mode = raw_mode if raw_mode in ("strict", "warn", "off") else "strict"
    allow_large = _env(env, "FREEHAND_ALLOW_LARGE_WORKSPACE").lower() in TRUTHY
    no_undo_pref = _env(env, "FREEHAND_NO_UNDO").lower() or "auto"
    placement, notes = None, []
    if no_undo_pref in TRUTHY:
        placement = detect_no_undo_support(freehand_bin)
        if not placement:
            notes.append("[freehand-acp] FREEHAND_NO_UNDO=1 requested, but installed `freehand` lacks `--no-undo`; continuing without it.")
    resolved = cwd.resolve()
    home = (home_dir or (Path(_env(env, "HOME")).expanduser() if _env(env, "HOME") else Path.home())).resolve()
    if guard_mode == "off" or resolved in (home, Path(resolved.anchor)) or has_git_root(resolved, home_dir=home):
        return GuardDecision(True, placement, "\n".join(notes) or None)

    max_subdirs, max_entries, max_nested = (
        _int_env(env, "FREEHAND_WORKSPACE_MAX_SUBDIRS", 25),
        _int_env(env, "FREEHAND_WORKSPACE_MAX_ENTRIES", 60),
        _int_env(env, "FREEHAND_WORKSPACE_MAX_NESTED_REPOS", 3),
    )
    entries = subdirs = nested = 0
    truncated, cap = False, max(max_entries, max_subdirs) + 1
    try:
        with os.scandir(resolved) as it:
            for ent in it:
                if ent.name in SNAPSHOT_IGNORED:
                    continue
                entries += 1
                try:
                    if ent.is_dir(follow_symlinks=False):
                        subdirs += 1
                        nested += int((Path(ent.path) / ".git").exists())
                except OSError:
                    pass
                if (entries >= cap and subdirs >= max_subdirs and nested >= max_nested) or entries > max(cap * 4, 250):
                    truncated = True
                    break
    except OSError:
        return GuardDecision(True, placement, "\n".join(notes) or None)

    reasons = [r for cond, r in (
        (nested >= max_nested, f"{nested}+ nested git repositories"),
        (subdirs >= max_subdirs, f"{subdirs}{'+' if truncated else ''} top-level subdirectories (limit {max_subdirs})"),
        (entries >= max_entries, f"{entries}{'+' if truncated else ''} top-level entries (limit {max_entries})"),
    ) if cond]
    if not reasons:
        return GuardDecision(True, placement, "\n".join(notes) or None)
    risk = f"Non-git aggregation directory ({', '.join(reasons)})"
    if not placement and no_undo_pref not in FALSY and (placement := detect_no_undo_support(freehand_bin)):
        notes.append(f"[freehand-acp] Detected {risk} at {resolved}; enabling `--no-undo` automatically.")
        return GuardDecision(True, placement, "\n".join(notes))

    notes.append(
        f"[freehand-acp] Workspace guardrail triggered for {resolved}: {risk}.\n"
        "FreeHand runs a private per-turn git snapshot (`git add -A`, 30s timeout) for `/undo`, and this CLI "
        "lacks `--no-undo`. Running here can stall turns and exposes unrelated repos to an approval-free shell agent.\n"
        "Recommended: launch in a single git repository or dedicated `git worktree`.\n"
        "Override: set FREEHAND_ALLOW_LARGE_WORKSPACE=1 (or FREEHAND_WORKSPACE_GUARD=warn) to proceed."
    )
    return GuardDecision(guard_mode != "strict" or allow_large, None, "\n".join(notes))


def build_freehand_command(
    freehand_bin: str,
    route: RouteSpec,
    *,
    effort: str | None = None,
    no_undo_placement: str | None = None,
    extra_args: Sequence[str] = (),
) -> list[str]:
    cmd = [freehand_bin]
    for flag, val in (
        ("--provider", route.provider),
        ("--api-base", route.api_base),
        ("--api-key-env", route.api_key_env),
        ("--model", route.model),
        ("--effort", effort),
    ):
        if val:
            cmd.extend([flag, val])
    if no_undo_placement == "global":
        cmd.append("--no-undo")
    cmd.append("acp")
    if no_undo_placement == "acp":
        cmd.append("--no-undo")
    return [*cmd, *extra_args]


def describe_credential_source(route: RouteSpec | None, env: Mapping[str, str], cfg: PluginSettings) -> str:
    """Return a strictly secret-free label describing where the active credential comes from."""
    if route is None or not route.api_key_env:
        return "unset"
    key_env = route.api_key_env
    env_val = _env(env, key_env)
    if key_env == PLUGIN_SECRET_ENV:
        secret_val = load_plugin_secret_key(env) or ""
        if env_val:
            if secret_val and env_val == secret_val:
                return f"secrets.json ({PLUGIN_SECRET_NAMESPACE})"
            return f"env:{PLUGIN_SECRET_ENV}"
        if secret_val:
            return f"secrets.json ({PLUGIN_SECRET_NAMESPACE})"
        return "unset"
    if env_val:
        if _env(env, "FREEHAND_API_KEY_ENV") == key_env:
            return f"env:{key_env} (via FREEHAND_API_KEY_ENV)"
        if cfg.api_key_env == key_env:
            return f"env:{key_env} (via config.json:api_key_env)"
        return f"env:{key_env}"
    return f"unset (expected env:{key_env})"


def run_doctor(env: Mapping[str, str], cwd: Path) -> int:
    cfg = load_plugin_settings(env)
    freehand_bin, version, no_undo = resolve_freehand_bin(env), "not installed", None
    if freehand_bin:
        try:
            proc = subprocess.run([freehand_bin, "--version"], capture_output=True, text=True, timeout=5, check=False)
            version = (proc.stdout or proc.stderr).strip() or "unknown"
        except (OSError, subprocess.SubprocessError) as exc:
            version = f"error: {exc}"
        no_undo = detect_no_undo_support(freehand_bin)

    keys: list[str] = []
    if cfg.has_secret_api_key:
        keys.append(f"secrets.json:{PLUGIN_SECRET_NAMESPACE}")
    for k in (PLUGIN_SECRET_ENV, "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY"):
        if _env(env, k):
            if k == PLUGIN_SECRET_ENV and cfg.has_secret_api_key and _env(env, k) == (load_plugin_secret_key(env) or ""):
                continue
            keys.append(f"env:{k}")
    for cand_var in (_env(env, "FREEHAND_API_KEY_ENV"), cfg.api_key_env):
        if cand_var and _ENV_VAR_NAME_RE.match(cand_var) and _env(env, cand_var):
            label = f"env:{cand_var}"
            if label not in keys:
                keys.append(label)

    route: RouteSpec | None = None
    try:
        route = resolve_route(None, env, settings=cfg)
        route_str = f"{route.provider or 'default'} ({route.protocol_label})"
    except ValueError as exc:
        route_str = f"invalid: {exc}"

    cred_source = describe_credential_source(route, env, cfg)
    api_base_disp = _sanitize_url_for_display(route.api_base or "") if route and route.api_base else "(default)"
    api_base_src = (
        "env:FREEHAND_API_BASE" if _env(env, "FREEHAND_API_BASE")
        else ("config.json" if cfg.api_base else ("env" if (route and route.api_base) else "default"))
    )
    model_val = _env(env, "FREEHAND_MODEL") or cfg.default_model or "(default)"
    model_src = "env:FREEHAND_MODEL" if _env(env, "FREEHAND_MODEL") else ("config.json" if cfg.default_model else "default")
    effort_raw = _env(env, "FREEHAND_EFFORT") or cfg.default_effort or DEFAULT_EFFORT
    effort_src = "env:FREEHAND_EFFORT" if _env(env, "FREEHAND_EFFORT") else ("config.json" if cfg.default_effort else "default")
    guard_val = (_env(env, "FREEHAND_WORKSPACE_GUARD") or cfg.workspace_guard or "strict").lower()
    guard_src = "env:FREEHAND_WORKSPACE_GUARD" if _env(env, "FREEHAND_WORKSPACE_GUARD") else ("config.json" if cfg.workspace_guard else "default")

    cfg_line = f"{cfg.config_path} ({cfg.config_status})" if cfg.config_path else f"({cfg.config_status})"
    sec_line = f"{cfg.secrets_path} ({PLUGIN_SECRET_NAMESPACE}: {cfg.secrets_status})" if cfg.secrets_path else f"({cfg.secrets_status})"

    print(
        f"plugin_state_dir:  {resolve_state_dir(env)}\n"
        f"config_file:       {cfg_line}\n"
        f"secrets_file:      {sec_line}\n"
        f"freehand_home:     {resolve_freehand_home(env)}\n"
        f"freehand_bin:      {freehand_bin or 'missing'}\n"
        f"freehand_version:  {version}\n"
        f"no_undo_flag:      {no_undo or 'not supported by CLI (workspace guardrail active)'}\n"
        f"api_base:          {api_base_disp} (source: {api_base_src})\n"
        f"default_model:     {model_val} (source: {model_src})\n"
        f"default_effort:    {effort_raw} (source: {effort_src})\n"
        f"workspace_guard:   {guard_val} (source: {guard_src})\n"
        f"credential_source: {cred_source}\n"
        f"detected_keys:     {', '.join(keys) if keys else '(none; relies on freehand login or keyless gateway)'}\n"
        f"default_route:     {route_str}\n"
        f"cwd_git_repo:      {has_git_root(cwd)}"
    )
    if cfg.has_plaintext_config_secret:
        print(
            "warning:           plaintext `api_key` found in config.json (ignored); move secrets to ~/.collie/secrets.json",
            file=sys.stderr,
        )
    if not freehand_bin:
        print("status:            missing `freehand` executable — run scripts/install.sh", file=sys.stderr)
        return 1
    return 0


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    proc_env = dict(os.environ if env is None else env)
    parser = argparse.ArgumentParser(prog="collie-freehand-acp", description="Collie ACP bridge wrapper for Microsoft FreeHand.")
    for flag, opts in (
        ("--models", {"action": "store_true", "help": "List available models and efforts for Collie."}),
        ("--json", {"dest": "as_json", "action": "store_true", "help": "Emit JSON output (with --models)."}),
        ("--doctor", {"action": "store_true", "help": "Print secret-free installation and routing diagnostics."}),
        ("--dry-run", {"action": "store_true", "help": "Print resolved launch plan as JSON without executing."}),
        ("--model", {"help": "Target model ID."}),
        ("--effort", {"help": "Reasoning effort (none, low, medium, high, xhigh, max)."}),
        ("--cwd", {"help": "Working directory (default: current directory)."}),
    ):
        parser.add_argument(flag, **opts)
    args, extra = parser.parse_known_args(list(sys.argv[1:] if argv is None else argv))

    if args.models:
        payload = build_models_payload(proc_env)
        print(
            json.dumps(payload, indent=2)
            if args.as_json
            else "\n".join([
                f"default_model: {payload['default_model'] or '(none)'}",
                f"default_effort: {payload['default_effort'] or DEFAULT_EFFORT}",
                "",
                "ID\tPROTOCOL\tEFFORTS\tLABEL",
                *(
                    f"{m['id']}\t{m.get('note', '')}\t{','.join(m.get('efforts', ()))}\t{m.get('label', m['id'])}"
                    for m in payload["models"]
                ),
            ])
        )
        return 0

    cwd = Path(args.cwd).expanduser().resolve() if args.cwd else Path.cwd().resolve()
    if args.doctor:
        return run_doctor(proc_env, cwd)

    cfg = load_plugin_settings(proc_env)
    try:
        raw_effort = (
            args.effort
            if args.effort is not None
            else (_env(proc_env, "FREEHAND_EFFORT") or cfg.default_effort or None)
        )
        effort = _normalize_effort(raw_effort)
        route = resolve_route(args.model, proc_env, settings=cfg)
    except ValueError as exc:
        print(f"[freehand-acp] {exc}", file=sys.stderr)
        return 2
    if not (freehand_bin := resolve_freehand_bin(proc_env)):
        print("[freehand-acp] Could not find `freehand`. Run scripts/install.sh or set FREEHAND_BIN.", file=sys.stderr)
        return 127
    guard = evaluate_workspace_guard(cwd, freehand_bin, proc_env, settings=cfg)
    if guard.message:
        print(guard.message, file=sys.stderr)
    if not guard.allow:
        return 2

    cmd = build_freehand_command(freehand_bin, route, effort=effort, no_undo_placement=guard.no_undo_placement, extra_args=extra)
    freehand_home = resolve_freehand_home(proc_env)
    child_env = {**proc_env, "FREEHAND_HOME": proc_env.get("FREEHAND_HOME") or str(freehand_home)}
    if args.dry_run:
        print(
            json.dumps(
                {
                    "cwd": str(cwd),
                    "freehand_home": child_env["FREEHAND_HOME"],
                    **asdict(route),
                    "effort": effort,
                    "credential_source": describe_credential_source(route, proc_env, cfg),
                    "no_undo_placement": guard.no_undo_placement,
                    "command": cmd,
                },
                indent=2,
            )
        )
        return 0

    if route.api_key_env == PLUGIN_SECRET_ENV and not _env(child_env, PLUGIN_SECRET_ENV):
        if secret_val := load_plugin_secret_key(proc_env):
            child_env[PLUGIN_SECRET_ENV] = secret_val

    freehand_home.mkdir(parents=True, exist_ok=True, mode=0o700)
    if freehand_home.stat().st_mode & 0o077:
        freehand_home.chmod(0o700)
    if args.cwd:
        os.chdir(cwd)
    os.execvpe(cmd[0], cmd, child_env)
    return 0  # pragma: no cover


if __name__ == "__main__":
    raise SystemExit(main())
