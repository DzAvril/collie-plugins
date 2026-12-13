"""Collie ACP bridge wrapper for Microsoft FreeHand (`freehand-ai`).

Stdlib-only wrapper providing `--models [--json]` discovery, model-family native
protocol routing (preserving Anthropic KV prefix caches), non-git aggregation
workspace guardrails with `--no-undo` detection, isolated `FREEHAND_HOME`, and
secret-free `--doctor` diagnostics.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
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
_OPENAI_FAMILY_RE = re.compile(r"(?:^|[-_/])(gpt-\d|gpt\d|chatgpt-|codex-)")
_OPENAI_O_RE = re.compile(r"^(?:[a-z0-9]+-)?o[134](?:$|[-.])")
_NO_UNDO_RE = re.compile(r"(?:^|\s)--no-undo(?:\s|,|=|$)")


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


def _normalize_base(url: str, suffixes: tuple[str, ...]) -> str:
    cleaned = url.strip().rstrip("/")
    for suffix in suffixes:
        if cleaned.endswith(suffix):
            return cleaned[: -len(suffix)].rstrip("/")
    return cleaned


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


def resolve_state_dir(env: Mapping[str, str]) -> Path:
    if explicit := _env(env, "FREEHAND_PLUGIN_STATE_DIR"):
        return Path(explicit).expanduser().resolve()
    if plugin_dir := _env(env, "COLLIE_PLUGIN_DIR"):
        return Path(plugin_dir).expanduser().resolve() / ".state"
    collie_root = _env(env, "COLLIE_HOME") or _env(env, "COLLIE_DIR")
    base = Path(collie_root).expanduser().resolve() if collie_root else (Path.home() / ".collie")
    return base / "plugins" / "freehand" / ".state"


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


def resolve_route(model: str | None, env: Mapping[str, str]) -> RouteSpec:
    """Resolve FreeHand provider, api_base, and api_key_env for a target model."""
    raw_provider = _env(env, "FREEHAND_PROVIDER").lower()
    if raw_provider not in PROVIDER_ALIASES:
        raise ValueError(f"Unsupported FREEHAND_PROVIDER={raw_provider!r} (expected: auto, anthropic, openai-responses, openai-chat, openrouter, gateway).")
    mode = PROVIDER_ALIASES[raw_provider]
    api_base, oai_base = _env(env, "FREEHAND_API_BASE"), _env(env, "OPENAI_BASE_URL")
    ant_base = _env(env, "FREEHAND_ANTHROPIC_API_BASE") or _env(env, "ANTHROPIC_BASE_URL")
    key_env, eff_model = _env(env, "FREEHAND_API_KEY_ENV") or None, (model or _env(env, "FREEHAND_MODEL")).strip() or None
    has_ant, has_oai, has_or = bool(_env(env, "ANTHROPIC_API_KEY")), bool(_env(env, "OPENAI_API_KEY")), bool(_env(env, "OPENROUTER_API_KEY"))

    def build(proto: str, reason: str) -> RouteSpec:
        if proto == "anthropic":
            raw = ant_base or api_base
            # Official Anthropic SDK appends `/v1/messages`, so strip trailing `/v1` on shared gateways.
            base = _normalize_base(raw, ("/v1/messages", "/v1")) if raw else None
            key = key_env or ("ANTHROPIC_API_KEY" if (has_ant or not base or not has_oai) else "OPENAI_API_KEY")
            return RouteSpec("anthropic", base, key, eff_model, "Anthropic Messages", reason)
        if proto == "openai-responses":
            raw = api_base or oai_base
            base = _normalize_base(raw, ("/chat/completions", "/responses")) if raw else None
            return RouteSpec("openai-responses", base, key_env or "OPENAI_API_KEY", eff_model, "OpenAI Responses", reason)
        raw = (api_base or OPENROUTER_API_BASE) if proto == "openrouter" else (api_base or oai_base or (OPENROUTER_API_BASE if has_or else ""))
        if not raw:
            raise ValueError("FREEHAND_PROVIDER=openai-chat requires FREEHAND_API_BASE (e.g. https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1).")
        base = _normalize_base(raw, ("/chat/completions", "/responses"))
        is_or = proto == "openrouter" or _is_openrouter(base)
        key = key_env or ("OPENROUTER_API_KEY" if is_or else ("OPENAI_API_KEY" if has_oai else ("OPENROUTER_API_KEY" if has_or else None)))
        return RouteSpec("openai-chat", base, key, eff_model, "OpenRouter (Chat Completions)" if is_or else "OpenAI-Compatible Chat", reason)

    if mode in ("anthropic", "openai-responses", "openai-chat", "openrouter"):
        return build(mode, f"Explicit FREEHAND_PROVIDER={mode}")
    if (api_base and _is_openrouter(api_base)) or (mode == "auto" and has_or and not any((has_ant, has_oai, api_base, ant_base, oai_base))):
        return build("openrouter", "Detected OpenRouter configuration")
    if eff_model:
        fam = _model_family(eff_model)
        if fam in ("anthropic", "openai"):
            return build("anthropic" if fam == "anthropic" else "openai-responses",
                         "Claude routed to native Anthropic Messages to preserve KV prefix cache" if fam == "anthropic" else "OpenAI model routed to native OpenAI Responses API")
        if api_base or oai_base or has_or:
            return build("openai-chat", "Third-party/custom model routed to OpenAI-compatible Chat Completions")
        if has_oai != has_ant:
            return build("openai-responses" if has_oai else "anthropic", "Custom model routed via configured API key")
        return RouteSpec(None, None, key_env, eff_model, "FreeHand Default", "Using FreeHand defaults")
    if mode == "gateway" and api_base:
        key = key_env or ("OPENAI_API_KEY" if has_oai else ("ANTHROPIC_API_KEY" if has_ant else None))
        return RouteSpec("openai-responses", _normalize_base(api_base, ("/chat/completions", "/responses")), key, None, "Gateway Default (OpenAI Responses)", "Gateway base configured")
    if has_ant and not has_oai:
        return build("anthropic", "Detected ANTHROPIC_API_KEY")
    if has_oai:
        return build("openai-responses", "Detected OPENAI_API_KEY")
    return build("openai-chat", "Detected FREEHAND_API_BASE") if api_base else RouteSpec(None, None, key_env, None, "FreeHand Default", "Using FreeHand local config / login")


def _probe_remote_models(route: RouteSpec, env: Mapping[str, str], timeout_s: float = 3.0) -> list[str]:
    base = route.api_base or {"anthropic": "https://api.anthropic.com", "openai-responses": "https://api.openai.com/v1"}.get(route.provider or "", "")
    if not base:
        return []
    is_ant = route.provider == "anthropic"
    url = (_normalize_base(base, ("/v1/messages", "/v1")) + "/v1/models") if is_ant else (_normalize_base(base, ("/chat/completions", "/responses")) + "/models")
    headers = {"Accept": "application/json", "User-Agent": "collie-freehand-acp/0.1"}
    if route.api_key_env and (token := _env(env, route.api_key_env)):
        headers.update({"x-api-key": token, "anthropic-version": "2023-06-01"} if is_ant else {"Authorization": f"Bearer {token}"})
    try:
        with urlrequest.urlopen(urlrequest.Request(url, headers=headers), timeout=timeout_s) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except (OSError, ValueError, urlerror.URLError):
        return []
    items = data.get("data") if isinstance(data, dict) else data
    if not isinstance(items, list):
        return []
    mids = [x.strip() if isinstance(x, str) else str(x.get("id") or "").strip() if isinstance(x, dict) else "" for x in items]
    return list(dict.fromkeys(m for m in mids if _MODEL_ID_RE.match(m)))


def build_models_payload(env: Mapping[str, str]) -> dict[str, Any]:
    """Build the Collie `--models --json` discovery payload."""
    explicit_model = _env(env, "FREEHAND_MODEL")
    if not explicit_model:
        try:
            cfg = json.loads((resolve_freehand_home(env) / "config.json").read_text(encoding="utf-8"))
            cand = str(cfg.get("model") or "").strip() if isinstance(cfg, dict) else ""
            explicit_model = cand if _MODEL_ID_RE.match(cand) else ""
        except (OSError, ValueError):
            explicit_model = ""

    mode, api_base = PROVIDER_ALIASES.get(_env(env, "FREEHAND_PROVIDER").lower(), "auto"), _env(env, "FREEHAND_API_BASE")
    has_ant, has_oai, has_or = bool(_env(env, "ANTHROPIC_API_KEY")), bool(_env(env, "OPENAI_API_KEY")), bool(_env(env, "OPENROUTER_API_KEY"))

    model_ids: list[str] = [p.strip() for p in _env(env, "FREEHAND_MODELS").split(",") if p.strip()]
    if not model_ids and _env(env, "FREEHAND_DISCOVER_MODELS").lower() in TRUTHY:
        try:
            model_ids = _probe_remote_models(resolve_route(explicit_model or None, env), env)
        except ValueError:
            pass
    if not model_ids:
        if mode == "anthropic" or (mode == "auto" and has_ant and not has_oai and not has_or):
            groups: tuple[str, ...] = ("anthropic",)
        elif mode == "openai-responses" or (mode == "auto" and has_oai and not has_ant and not has_or):
            groups = ("openai",)
        elif mode == "openrouter" or (api_base and _is_openrouter(api_base)) or (mode == "auto" and has_or and not has_ant and not has_oai and not api_base):
            groups = ("openrouter",)
        else:
            groups = ("anthropic", "openai", "openrouter") if (has_or and mode != "gateway") else ("anthropic", "openai")
        model_ids = [mid for g in groups for mid, _, _ in CATALOGS[g]]

    def make_entry(mid: str) -> dict[str, Any]:
        label, ctx = KNOWN_MODELS.get(mid, (mid, 0))
        try:
            r = resolve_route(mid, env)
            note, fam = r.protocol_label, "anthropic" if r.provider == "anthropic" else ("openai" if r.provider == "openai-responses" else _model_family(mid))
        except ValueError:
            note, fam = "Custom", _model_family(mid)
        return {"id": mid, "label": label, "note": note, "efforts": list(FAMILY_EFFORTS[fam]), **({"context_window": ctx} if ctx else {})}

    models = [make_entry(mid) for mid in dict.fromkeys(m for m in model_ids if _MODEL_ID_RE.match(m))]
    if explicit_model and _MODEL_ID_RE.match(explicit_model):
        if all(m["id"] != explicit_model for m in models):
            models.insert(0, make_entry(explicit_model))
        default_model = explicit_model
    else:
        default_model = models[0]["id"] if models else ""

    try:
        default_effort = _normalize_effort(_env(env, "FREEHAND_EFFORT")) or DEFAULT_EFFORT
    except ValueError:
        default_effort = DEFAULT_EFFORT
    advertised = {e for m in models for e in m.get("efforts", ())}
    return {"default_model": default_model, "default_effort": default_effort,
            "efforts": [e for e in ALL_EFFORTS if e in advertised] or list(ALL_EFFORTS), "models": models}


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
    cwd: Path, freehand_bin: str, env: Mapping[str, str], *, home_dir: Path | None = None,
) -> GuardDecision:
    raw_mode = _env(env, "FREEHAND_WORKSPACE_GUARD").lower()
    guard_mode = raw_mode if raw_mode in ("strict", "warn", "off") else "strict"
    allow_large = _env(env, "FREEHAND_ALLOW_LARGE_WORKSPACE").lower() in TRUTHY
    no_undo_pref = _env(env, "FREEHAND_NO_UNDO").lower() or "auto"
    placement, notes = None, []
    if no_undo_pref in TRUTHY:
        placement = detect_no_undo_support(freehand_bin)
        if not placement:
            notes.append("[freehand-acp] FREEHAND_NO_UNDO=1 requested, but installed `freehand` lacks `--no-undo`; continuing without it.")
    resolved, home = cwd.resolve(), (home_dir or Path.home()).resolve()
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
    freehand_bin: str, route: RouteSpec, *, effort: str | None = None,
    no_undo_placement: str | None = None, extra_args: Sequence[str] = (),
) -> list[str]:
    cmd = [freehand_bin]
    for flag, val in (("--provider", route.provider), ("--api-base", route.api_base),
                      ("--api-key-env", route.api_key_env), ("--model", route.model), ("--effort", effort)):
        if val:
            cmd.extend([flag, val])
    if no_undo_placement == "global":
        cmd.append("--no-undo")
    cmd.append("acp")
    if no_undo_placement == "acp":
        cmd.append("--no-undo")
    return [*cmd, *extra_args]


def run_doctor(env: Mapping[str, str], cwd: Path) -> int:
    freehand_bin, version, no_undo = resolve_freehand_bin(env), "not installed", None
    if freehand_bin:
        try:
            proc = subprocess.run([freehand_bin, "--version"], capture_output=True, text=True, timeout=5, check=False)
            version = (proc.stdout or proc.stderr).strip() or "unknown"
        except (OSError, subprocess.SubprocessError) as exc:
            version = f"error: {exc}"
        no_undo = detect_no_undo_support(freehand_bin)

    keys = [k for k in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY") if _env(env, k)]
    if (custom_key := _env(env, "FREEHAND_API_KEY_ENV")) and _env(env, custom_key) and custom_key not in keys:
        keys.append(custom_key)
    try:
        r = resolve_route(None, env)
        route_str = f"{r.provider or 'default'} ({r.protocol_label})"
    except ValueError as exc:
        route_str = f"invalid: {exc}"

    print(
        f"plugin_state_dir: {resolve_state_dir(env)}\nfreehand_home:    {resolve_freehand_home(env)}\n"
        f"freehand_bin:     {freehand_bin or 'missing'}\nfreehand_version: {version}\n"
        f"no_undo_flag:     {no_undo or 'not supported by CLI (workspace guardrail active)'}\n"
        f"detected_keys:    {', '.join(keys) if keys else '(none in env; relies on freehand login or keyless gateway)'}\n"
        f"default_route:    {route_str}\ncwd_git_repo:     {has_git_root(cwd)}"
    )
    if not freehand_bin:
        print("status:           missing `freehand` executable — run scripts/install.sh", file=sys.stderr)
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
        print(json.dumps(payload, indent=2) if args.as_json else "\n".join([
            f"default_model: {payload['default_model'] or '(none)'}",
            f"default_effort: {payload['default_effort'] or DEFAULT_EFFORT}", "", "ID\tPROTOCOL\tEFFORTS\tLABEL",
            *(f"{m['id']}\t{m.get('note', '')}\t{','.join(m.get('efforts', ()))}\t{m.get('label', m['id'])}" for m in payload["models"]),
        ]))
        return 0

    cwd = Path(args.cwd).expanduser().resolve() if args.cwd else Path.cwd().resolve()
    if args.doctor:
        return run_doctor(proc_env, cwd)
    try:
        effort = _normalize_effort(args.effort if args.effort is not None else (_env(proc_env, "FREEHAND_EFFORT") or None))
        route = resolve_route(args.model, proc_env)
    except ValueError as exc:
        print(f"[freehand-acp] {exc}", file=sys.stderr)
        return 2
    if not (freehand_bin := resolve_freehand_bin(proc_env)):
        print("[freehand-acp] Could not find `freehand`. Run scripts/install.sh or set FREEHAND_BIN.", file=sys.stderr)
        return 127
    guard = evaluate_workspace_guard(cwd, freehand_bin, proc_env)
    if guard.message:
        print(guard.message, file=sys.stderr)
    if not guard.allow:
        return 2

    cmd = build_freehand_command(freehand_bin, route, effort=effort, no_undo_placement=guard.no_undo_placement, extra_args=extra)
    freehand_home = resolve_freehand_home(proc_env)
    child_env = {**proc_env, "FREEHAND_HOME": proc_env.get("FREEHAND_HOME") or str(freehand_home)}
    if args.dry_run:
        print(json.dumps({"cwd": str(cwd), "freehand_home": child_env["FREEHAND_HOME"], **asdict(route),
                          "effort": effort, "no_undo_placement": guard.no_undo_placement, "command": cmd}, indent=2))
        return 0

    freehand_home.mkdir(parents=True, exist_ok=True, mode=0o700)
    if freehand_home.stat().st_mode & 0o077:
        freehand_home.chmod(0o700)
    if args.cwd:
        os.chdir(cwd)
    os.execvpe(cmd[0], cmd, child_env)
    return 0  # pragma: no cover


if __name__ == "__main__":
    raise SystemExit(main())
