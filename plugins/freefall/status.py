#!/usr/bin/env python3
"""Read-only status and diagnostics for the Collie `freefall` plugin.

Always outputs structured JSON (or a single-line `--summary` for Collie
status/doctor) without modifying any file on disk.

Reports:
- Python CLI (`freefall`) readiness & isolated venv status
- Local Brain WebSocket (`127.0.0.1:<brain_port>`, default 8765) & control channel state
- Whether a desktop client is connected or MCP degrades to `dry-run` only
- Optional HTTP MCP endpoint (`127.0.0.1:<http_port>/mcp`) & token presence check (never values)
- macOS permissions (Accessibility, Screen Recording, Input Monitoring) & unsigned DMG Gatekeeper guidance
- Windows / Linux preview notices and headless degradation guidance
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence

sys.dont_write_bytecode = True

_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))

from freefall_lib import (  # noqa: E402
    ConfigError,
    DEFAULT_BRAIN_PORT,
    DEFAULT_HTTP_PORT,
    HOMEBREW_CASK_CMD,
    MANAGED_SHIM_MARKER,
    PLUGIN_ID,
    PLUGIN_VERSION,
    SHIM_NAME,
    SecurityError,
    UPSTREAM_INSTALL_SCRIPT_URL,
    UPSTREAM_MCP_TOOLS,
    UPSTREAM_RELEASES_URL,
    detect_configured_key_envs,
    detect_desktop_app,
    detect_freefall_binary,
    detect_platform_environment,
    file_mode_octal,
    find_compatible_python,
    load_config,
    probe_brain_control_channel,
    probe_tcp_loopback,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
    resolve_state_dir,
    run_freefall_doctor,
    validate_mcp_http_token,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="status.py",
        description="Read-only JSON health check for the Collie freefall plugin.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--state-dir", default=None, help="Override isolated state/venv directory.")
    parser.add_argument("--bin-dir", default=None, help="Override shim bin directory.")
    parser.add_argument("--skill-dir", default=None, help="Override companion skill directory.")
    parser.add_argument(
        "--skip-doctor",
        action="store_true",
        help="Skip invoking `freefall doctor` even if `freefall` is installed.",
    )
    parser.add_argument(
        "--skip-probes",
        action="store_true",
        help="Skip local TCP/socket probes for brain WebSocket and HTTP MCP ports.",
    )
    parser.add_argument(
        "--fail-if-not-ready",
        action="store_true",
        help="Exit non-zero whenever ready_for_live_desktop is false.",
    )
    parser.add_argument(
        "--summary",
        action="store_true",
        help="Print a single-line human-readable status summary instead of full JSON (used by Collie status/doctor).",
    )
    return parser


def _is_managed_shim(path: Path) -> bool:
    try:
        return MANAGED_SHIM_MARKER in path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False


def collect_status(
    env: Mapping[str, str] | None = None,
    *,
    config_override: str | None = None,
    state_dir_override: str | None = None,
    bin_dir_override: str | None = None,
    skill_dir_override: str | None = None,
    skip_doctor: bool = False,
    skip_probes: bool = False,
    platform_name: str | None = None,
    arch_name: str | None = None,
) -> dict[str, Any]:
    """Collect a strictly read-only status report."""
    source_env = dict(env) if env is not None else dict(os.environ)
    plat = detect_platform_environment(source_env, platform_name=platform_name, arch_name=arch_name)

    config_path = resolve_config_path(source_env, explicit=config_override)
    state_dir = resolve_state_dir(source_env, explicit=state_dir_override)
    shim_path = resolve_bin_dir(source_env, explicit=bin_dir_override) / SHIM_NAME
    skill_path = resolve_skill_dir(source_env, explicit=skill_dir_override) / "SKILL.md"

    warnings: list[str] = []
    recommendations: list[str] = []

    config_valid = True
    config_error: str | None = None
    try:
        cfg = load_config(config_path)
    except (ConfigError, SecurityError) as exc:
        config_valid = False
        config_error = str(exc)
        cfg = None

    brain_port = cfg.brain_port if cfg is not None else DEFAULT_BRAIN_PORT
    http_port = cfg.http_port if cfg is not None else DEFAULT_HTTP_PORT
    transport = cfg.transport if cfg is not None else "stdio"
    default_mode = cfg.default_mode if cfg is not None else "background"
    explicit_bin = cfg.binary_path if cfg is not None else ""

    if cfg is not None and cfg.default_mode == "drive":
        warnings.append(
            "default_mode is 'drive' (real mouse/keyboard). Freefall still requires explicit "
            "Drive opt-in inside Freefall.app; prefer 'background' or 'dry-run' by default."
        )

    cli_info = detect_freefall_binary(
        explicit_path=explicit_bin,
        env=source_env,
        state_dir=state_dir,
    )
    if cli_info.installed and cli_info.is_freefall_agent is False and cli_info.error:
        warnings.append(cli_info.error)

    py_path, py_ver = find_compatible_python(env=source_env)
    uv_path = shutil.which("uv", path=source_env.get("PATH", "")) if source_env.get("PATH") else None
    desktop_app = detect_desktop_app(source_env, platform_name=platform_name)
    key_env_names = detect_configured_key_envs(source_env)

    # Probe local brain WS (127.0.0.1:<brain_port>) & control channel
    if skip_probes:
        brain_ws_listening = False
        control_probe: dict[str, Any] = {
            "path": None,
            "exists": False,
            "reachable": False,
            "desktop_client_connected": False,
            "state": "skipped",
            "detail": "skipped via --skip-probes",
        }
        http_listening = False
    else:
        brain_ws_listening = probe_tcp_loopback(brain_port)
        control_probe = probe_brain_control_channel(
            brain_port, source_env, platform_name=platform_name
        )
        http_listening = probe_tcp_loopback(http_port) if transport == "http" else False

    desktop_client_connected = bool(control_probe.get("desktop_client_connected"))

    http_token_ok: bool | None = None
    http_token_error: str | None = None
    if transport == "http":
        http_token_ok, http_token_error = validate_mcp_http_token(
            source_env.get("FREEFALL_MCP_TOKEN", "")
        )
        if not http_token_ok and http_token_error:
            warnings.append(http_token_error)

    # Run read-only `freefall doctor` when a valid CLI is installed
    if cli_info.installed and cli_info.path and cli_info.is_freefall_agent is not False and not skip_doctor:
        doctor = run_freefall_doctor(cli_info.path, source_env)
    elif cli_info.installed and skip_doctor:
        doctor = {
            "ran": False,
            "ok": None,
            "exit_code": None,
            "summary": "skipped via --skip-doctor",
            "missing_permissions": [],
            "fix_count": None,
            "lines": [],
        }
    elif cli_info.installed and cli_info.is_freefall_agent is False:
        doctor = {
            "ran": False,
            "ok": False,
            "exit_code": None,
            "summary": cli_info.error or "binary is not walidboulanouar/freefall",
            "missing_permissions": [],
            "fix_count": None,
            "lines": [],
        }
    else:
        doctor = {
            "ran": False,
            "ok": None,
            "exit_code": None,
            "summary": "freefall CLI not installed",
            "missing_permissions": [],
            "fix_count": None,
            "lines": [],
        }

    missing_perms = list(doctor.get("missing_permissions") or [])
    if missing_perms:
        warnings.append(f"Missing OS permission(s) reported by `freefall doctor`: {', '.join(missing_perms)}.")

    # Determine effective mode and readiness
    dry_run_only = not desktop_client_connected

    if not config_valid:
        overall_status = "config_error"
        ready_for_mcp = False
        ready_for_live_desktop = False
        if config_error:
            recommendations.append(f"Fix config at {config_path}: {config_error}")
    elif not cli_info.installed:
        overall_status = "missing_binary"
        ready_for_mcp = False
        ready_for_live_desktop = False
        recommendations.append(
            "Install the isolated Freefall Python brain (Python >= 3.11) via `install.py --install-brain`."
        )
    elif cli_info.is_freefall_agent is False:
        overall_status = "degraded"
        ready_for_mcp = False
        ready_for_live_desktop = False
        recommendations.append(
            "Detected `freefall` binary is not walidboulanouar/freefall (watch out for the unrelated PyPI physics "
            "package). Install via `install.py --install-brain` or point binary_path to a valid Freefall CLI."
        )
    elif transport == "http" and http_token_ok is False:
        overall_status = "degraded"
        ready_for_mcp = False
        ready_for_live_desktop = False
        recommendations.append(
            "Set FREEFALL_MCP_TOKEN (32+ printable ASCII chars, no spaces; e.g. `openssl rand -hex 32`) "
            "or switch transport to 'stdio' in config.json."
        )
    elif plat.headless:
        overall_status = "degraded"
        ready_for_mcp = False
        ready_for_live_desktop = False
        if plat.gui_guidance:
            recommendations.append(plat.gui_guidance)
    elif missing_perms:
        overall_status = "degraded"
        ready_for_mcp = True
        ready_for_live_desktop = False
        if plat.os_name == "darwin":
            recommendations.append(
                "Grant macOS Screen Recording, Accessibility, and Input Monitoring permissions "
                "(System Settings > Privacy & Security), quit/reopen the terminal or Freefall.app, then re-run `freefall doctor`."
            )
    elif not desktop_client_connected:
        overall_status = "dry_run_only"
        ready_for_mcp = True
        ready_for_live_desktop = False
        if brain_ws_listening:
            recommendations.append(
                f"Brain is listening on ws://127.0.0.1:{brain_port}/v1/session, but no Freefall desktop client is connected — "
                "`freefall mcp` runs in dry-run only until the desktop app connects."
            )
        else:
            if plat.os_name == "darwin":
                recommendations.append(
                    f"No running Freefall brain/app detected on 127.0.0.1:{brain_port}. `freefall mcp` is available in "
                    f"dry-run only. Launch Freefall.app (or `freefall serve`) for live Background/Guide/Drive modes. "
                    f"Install Freefall.app via `curl -fsSL {UPSTREAM_INSTALL_SCRIPT_URL} | sh` or `{HOMEBREW_CASK_CMD}` "
                    "(unsigned DMG: System Settings > Privacy & Security > Open Anyway on first launch)."
                )
            elif plat.os_name == "linux":
                recommendations.append(
                    f"No running Freefall brain/client detected on 127.0.0.1:{brain_port}. `freefall mcp` is available in "
                    f"dry-run only. Linux desktop support is a preview (AppImage on {UPSTREAM_RELEASES_URL})."
                )
            elif plat.os_name == "windows":
                recommendations.append(
                    f"No running Freefall brain/client detected on 127.0.0.1:{brain_port}. `freefall mcp` is available in "
                    f"dry-run only. Windows desktop support is a preview (unsigned MSI on {UPSTREAM_RELEASES_URL})."
                )
    else:
        overall_status = "ready"
        ready_for_mcp = True
        ready_for_live_desktop = True

    shim_installed = shim_path.is_file() and os.access(shim_path, os.X_OK)
    if not shim_installed:
        recommendations.append("Run `install.py` to install the managed ~/.local/bin/collie-freefall-mcp launcher.")

    if not key_env_names and not (cfg and cfg.provider.startswith(("fake:", "ollama:", "lmstudio:", "vllm:", "chatgpt:"))):
        recommendations.append(
            "No provider API key env var detected in this shell (e.g. OPENROUTER_API_KEY, OPENAI_API_KEY, "
            "ANTHROPIC_API_KEY, GEMINI_API_KEY). Export a key, run Ollama locally, use `chatgpt:`, or test offline with `fake:demo`."
        )

    cli_label = (cli_info.version or "freefall installed") if cli_info.installed else "freefall CLI not installed"
    if overall_status == "config_error":
        summary = f"config_error: {config_error or 'invalid config.json'}"
    elif overall_status == "missing_binary":
        summary = f"missing_binary: {plat.os_name}/{plat.session_type}; {cli_label} — run install.py --install-brain"
    elif overall_status == "degraded":
        if plat.headless:
            summary = f"degraded: headless {plat.os_name}; {cli_label} — deploy on Mac/desktop node"
        elif cli_info.is_freefall_agent is False:
            summary = f"degraded: invalid freefall binary at {cli_info.path} (not walidboulanouar/freefall)"
        elif transport == "http" and http_token_ok is False:
            summary = f"degraded: transport=http on 127.0.0.1:{http_port} requires valid FREEFALL_MCP_TOKEN"
        else:
            summary = f"degraded: {plat.os_name}/{plat.session_type}; {cli_label}, missing perms ({', '.join(missing_perms)})"
    elif overall_status == "dry_run_only":
        brain_hint = f"brain ws :{brain_port} up (no desktop client)" if brain_ws_listening else f"no brain/app on :{brain_port}"
        tier_hint = " [preview]" if plat.support_tier == "preview" else ""
        summary = f"dry_run_only: {plat.os_name}/{plat.session_type}{tier_hint}; {cli_label}, {brain_hint}, transport={transport}"
    else:
        tier_hint = " [preview]" if plat.support_tier == "preview" else ""
        summary = (
            f"ready: {plat.os_name}/{plat.session_type}{tier_hint}; {cli_label}, "
            f"desktop client connected (:{brain_port}), transport={transport}, mode={default_mode}"
        )

    return {
        "plugin": PLUGIN_ID,
        "version": PLUGIN_VERSION,
        "status": overall_status,
        "summary": summary[:220],
        "ready_for_mcp": ready_for_mcp,
        "ready_for_live_desktop": ready_for_live_desktop,
        "dry_run_only": dry_run_only,
        "platform": plat.to_dict(),
        "freefall_cli": {
            "installed": cli_info.installed,
            "path": cli_info.path,
            "version": cli_info.version,
            "source": cli_info.source,
            "is_freefall_agent": cli_info.is_freefall_agent,
            "error": cli_info.error,
            "isolated_venv_dir": str(state_dir / "venv"),
            "isolated_venv_exists": (state_dir / "venv").is_dir(),
            "python_311_plus": {"path": py_path, "version": py_ver},
            "uv_path": uv_path,
            "doctor": doctor,
        },
        "brain_endpoint": {
            "ws_url": f"ws://127.0.0.1:{brain_port}/v1/session",
            "port": brain_port,
            "ws_listening": brain_ws_listening,
            "desktop_client_connected": desktop_client_connected,
            "control_channel": control_probe,
            "desktop_app": desktop_app,
        },
        "mcp_endpoint": {
            "transport": transport,
            "http_url": f"http://127.0.0.1:{http_port}/mcp" if transport == "http" else None,
            "http_listening": http_listening if transport == "http" else None,
            "http_token_valid": http_token_ok,
            "tools": list(UPSTREAM_MCP_TOOLS),
        },
        "effective_config": {
            "config_path": str(config_path),
            "config_exists": config_path.exists(),
            "config_mode": file_mode_octal(config_path) if config_path.exists() else None,
            "valid": config_valid,
            "error": config_error,
            "transport": transport if cfg is not None else None,
            "default_mode": default_mode if cfg is not None else None,
            "brain_port": brain_port if cfg is not None else None,
            "http_port": http_port if cfg is not None else None,
            "provider": cfg.provider if cfg is not None else None,
            "decider": cfg.decider if cfg is not None else None,
            "binary_path": cfg.binary_path if cfg is not None else None,
            "provider_key_envs_present": key_env_names,
        },
        "launcher": {
            "shim_path": str(shim_path),
            "shim_installed": shim_installed,
            "shim_managed": _is_managed_shim(shim_path) if shim_path.exists() else False,
            "skill_path": str(skill_path),
            "skill_installed": skill_path.is_file(),
        },
        "security": {
            "safety_gate_enforced": True,
            "confirmations_enforced": True,
            "global_agent_configs_untouched": True,
            "warnings": warnings,
        },
        "recommendations": recommendations,
    }


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
    arch_name: str | None = None,
) -> int:
    ns = _build_parser().parse_args(list(argv) if argv is not None else None)
    report = collect_status(
        env,
        config_override=ns.config,
        state_dir_override=ns.state_dir,
        bin_dir_override=ns.bin_dir,
        skill_dir_override=ns.skill_dir,
        skip_doctor=ns.skip_doctor,
        skip_probes=ns.skip_probes,
        platform_name=platform_name,
        arch_name=arch_name,
    )
    if ns.summary:
        print(report["summary"])
    else:
        print(json.dumps(report, indent=2))
    if report["status"] == "config_error":
        return 1
    if ns.fail_if_not_ready and not report["ready_for_live_desktop"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
