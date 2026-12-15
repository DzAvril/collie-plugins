#!/usr/bin/env python3
"""Read-only status and diagnostics for the Collie `cua-driver` plugin.

Always outputs structured JSON without modifying any file on disk.
Gracefully degrades on headless Linux environments with clear guidance to deploy
on a Mac Node or desktop node instead of crashing.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Mapping, Sequence

sys.dont_write_bytecode = True

_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))

from cua_driver_lib import (  # noqa: E402
    CUABOT_WARNING,
    ConfigError,
    MANAGED_SHIM_MARKER,
    OFFICIAL_INSTALL_SCRIPT_URL,
    PLUGIN_ID,
    PLUGIN_VERSION,
    SHIM_NAME,
    SecurityError,
    detect_binary,
    detect_deprecated_cuabot,
    detect_platform_environment,
    file_mode_octal,
    load_config,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
    run_driver_doctor,
    validate_capability_manifest,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="status.py",
        description="Read-only JSON health check for the Collie cua-driver plugin.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--bin-dir", default=None, help="Override shim bin directory.")
    parser.add_argument("--skill-dir", default=None, help="Override companion skill directory.")
    parser.add_argument(
        "--skip-doctor",
        action="store_true",
        help="Skip invoking `cua-driver doctor` even if cua-driver is installed.",
    )
    parser.add_argument(
        "--fail-if-not-ready",
        action="store_true",
        help="Exit non-zero whenever ready_for_gui is false (e.g. headless Linux or missing binary).",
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
    bin_dir_override: str | None = None,
    skill_dir_override: str | None = None,
    skip_doctor: bool = False,
    platform_name: str | None = None,
    arch_name: str | None = None,
) -> dict[str, Any]:
    """Collect a strictly read-only status report."""
    source_env = dict(env) if env is not None else dict(os.environ)
    plat = detect_platform_environment(source_env, platform_name=platform_name, arch_name=arch_name)

    config_path = resolve_config_path(source_env, explicit=config_override)
    shim_path = resolve_bin_dir(source_env, explicit=bin_dir_override) / SHIM_NAME
    skill_path = resolve_skill_dir(source_env, explicit=skill_dir_override) / "SKILL.md"

    warnings: list[str] = []
    recommendations: list[str] = []

    config_valid = True
    config_error: str | None = None
    manifest_valid: bool | None = None

    try:
        cfg = load_config(config_path)
    except (ConfigError, SecurityError) as exc:
        config_valid = False
        config_error = str(exc)
        cfg = None

    if cfg is not None:
        if cfg.permission_mode == "bounded":
            try:
                validate_capability_manifest(cfg.capability_manifest_file, source_env)
                manifest_valid = True
            except ConfigError as exc:
                manifest_valid = False
                config_valid = False
                config_error = str(exc)
        if cfg.permission_mode == "unrestricted":
            warnings.append(
                "permission_mode is set to 'unrestricted' (full host desktop control without guardrails)."
            )
        if cfg.allow_existing_profile:
            warnings.append(
                "allow_existing_profile is enabled (--grant existing-profile); existing browser sessions are exposed."
            )

    explicit_bin = cfg.binary_path if cfg is not None else ""
    driver = detect_binary("cua-driver", explicit_path=explicit_bin, env=source_env)
    cua_bin = detect_binary("cua", env=source_env)
    lume_bin = detect_binary("lume", env=source_env)
    cuabot = detect_deprecated_cuabot(source_env)

    if cuabot.installed:
        warnings.append(f"{CUABOT_WARNING} Found at: {cuabot.path}")
        recommendations.append(f"Uninstall deprecated 'cuabot' found at {cuabot.path}.")

    if driver.installed and driver.path and not skip_doctor:
        doctor = run_driver_doctor(driver.path, source_env)
    elif driver.installed and skip_doctor:
        doctor = {
            "ran": False,
            "ok": None,
            "exit_code": None,
            "summary": "skipped via --skip-doctor",
            "lines": [],
        }
    else:
        doctor = {
            "ran": False,
            "ok": None,
            "exit_code": None,
            "summary": "cua-driver binary not installed",
            "lines": [],
        }

    # Determine overall status with graceful headless Linux degradation.
    if not config_valid:
        overall_status = "config_error"
        ready_for_gui = False
        if config_error:
            recommendations.append(f"Fix config at {config_path}: {config_error}")
    elif plat.headless:
        overall_status = "degraded"
        ready_for_gui = False
        if plat.gui_guidance:
            recommendations.append(plat.gui_guidance)
    elif not driver.installed:
        overall_status = "missing_binary"
        ready_for_gui = False
        recommendations.append(
            f"Install cua-driver via `install.py --install-driver` or `curl -fsSL {OFFICIAL_INSTALL_SCRIPT_URL} | bash -s -- --no-connect`."
        )
    elif doctor.get("ran") and not doctor.get("ok"):
        overall_status = "degraded"
        ready_for_gui = False
        if plat.os_name == "darwin":
            recommendations.append(
                "Grant macOS Accessibility & Screen Recording permissions with `cua-driver permissions grant`, then re-run `cua-driver doctor`."
            )
        else:
            recommendations.append(
                f"`cua-driver doctor` reported an issue: {doctor.get('summary')}. Verify desktop permissions and session access."
            )
    else:
        overall_status = "ready"
        ready_for_gui = True

    shim_installed = shim_path.is_file() and os.access(shim_path, os.X_OK)
    if not shim_installed:
        recommendations.append("Run `install.py` to install the managed ~/.local/bin/collie-cua-mcp launcher.")

    driver_label = (driver.version or "cua-driver installed") if driver.installed else "cua-driver not installed"
    mode_label = f"mode={cfg.permission_mode}" if cfg is not None else "mode=invalid"
    if overall_status == "config_error":
        summary = f"config_error: {config_error or 'invalid config.json'}"
    elif plat.headless:
        host_hint = "headless linux" if plat.os_name == "linux" else f"{plat.os_name}/{plat.session_type}"
        summary = f"degraded: {host_hint}; {driver_label}, {mode_label} — deploy on Mac/desktop node"
    elif overall_status == "missing_binary":
        summary = f"missing_binary: {plat.os_name}/{plat.session_type}; {driver_label}, {mode_label}"
    elif doctor.get("ran") and not doctor.get("ok"):
        summary = (
            f"degraded: {plat.os_name}/{plat.session_type}; {driver_label}, "
            f"doctor failed ({doctor.get('summary')}), {mode_label}"
        )
    else:
        warn_count = int(doctor.get("warn_count") or 0)
        warn_suffix = f", {warn_count} doctor warning(s)" if warn_count else ""
        summary = f"ready: {plat.os_name}/{plat.session_type}; {driver_label}, {mode_label}{warn_suffix}"

    return {
        "plugin": PLUGIN_ID,
        "version": PLUGIN_VERSION,
        "status": overall_status,
        "summary": summary[:220],
        "ready_for_gui": ready_for_gui,
        "platform": plat.to_dict(),
        "driver": {
            "installed": driver.installed,
            "path": driver.path,
            "version": driver.version,
            "source": driver.source,
            "error": driver.error,
            "doctor": doctor,
        },
        "effective_config": {
            "config_path": str(config_path),
            "config_exists": config_path.exists(),
            "config_mode": file_mode_octal(config_path) if config_path.exists() else None,
            "valid": config_valid,
            "error": config_error,
            "permission_mode": cfg.permission_mode if cfg is not None else None,
            "text_only": cfg.text_only if cfg is not None else None,
            "allow_existing_profile": cfg.allow_existing_profile if cfg is not None else None,
            "capability_manifest_file": cfg.capability_manifest_file if cfg is not None else None,
            "capability_manifest_valid": manifest_valid,
            "binary_path": cfg.binary_path if cfg is not None else None,
        },
        "launcher": {
            "shim_path": str(shim_path),
            "shim_installed": shim_installed,
            "shim_managed": _is_managed_shim(shim_path) if shim_path.exists() else False,
            "skill_path": str(skill_path),
            "skill_installed": skill_path.is_file(),
        },
        "sandboxes": {
            "cua": {
                "installed": cua_bin.installed,
                "path": cua_bin.path,
                "version": cua_bin.version,
            },
            "lume": {
                "installed": lume_bin.installed,
                "path": lume_bin.path,
                "version": lume_bin.version,
                "supported_os": "darwin (Apple Silicon)",
            },
        },
        "security": {
            "cuabot_detected": cuabot.installed,
            "cuabot_path": cuabot.path,
            "warnings": warnings,
            "global_agent_configs_untouched": True,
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
        bin_dir_override=ns.bin_dir,
        skill_dir_override=ns.skill_dir,
        skip_doctor=ns.skip_doctor,
        platform_name=platform_name,
        arch_name=arch_name,
    )
    if ns.summary:
        print(report["summary"])
    else:
        print(json.dumps(report, indent=2))
    if report["status"] == "config_error":
        return 1
    if ns.fail_if_not_ready and not report["ready_for_gui"]:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
