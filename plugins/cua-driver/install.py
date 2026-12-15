#!/usr/bin/env python3
"""Cross-platform installer for the Collie `cua-driver` plugin.

Responsibilities:
1. Detect platform/GUI availability, `cua-driver`, optional `cua`/`lume`, and
   warn if deprecated/vulnerable `cuabot` is installed.
2. Initialize ~/.collie/cua-driver/config.json with safe defaults (mode 0600)
   without overwriting an existing config.
3. Install the managed launcher shim ~/.local/bin/collie-cua-mcp (mode 0755)
   and companion SKILL.md under ~/.collie/skills/cua-driver/SKILL.md.
4. Provide safe, opt-in installation of upstream `cua-driver` via the official
   installer (https://cua.ai/driver/install.sh) with full --dry-run support.

Never modifies ~/.claude/settings.json, ~/.codex/config.toml, or Collie core.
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
    OFFICIAL_INSTALL_SCRIPT_URL,
    OFFICIAL_WINDOWS_INSTALL_URL,
    PLUGIN_ID,
    PLUGIN_VERSION,
    SecurityError,
    detect_binary,
    detect_deprecated_cuabot,
    detect_platform_environment,
    ensure_default_config,
    install_managed_shim,
    install_managed_skill,
    load_config,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
    run_official_driver_installer,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="install.py",
        description="Install the Collie cua-driver plugin (config, managed shim, companion skill).",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--bin-dir", default=None, help="Directory for collie-cua-mcp shim (default: ~/.local/bin).")
    parser.add_argument("--skill-dir", default=None, help="Directory for companion SKILL.md (default: ~/.collie/skills/cua-driver).")
    parser.add_argument(
        "--install-driver",
        action="store_true",
        help=f"If cua-driver is missing, download and run the official installer ({OFFICIAL_INSTALL_SCRIPT_URL}).",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print planned actions without writing files or running installers.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")
    return parser


def _print_human(report: Mapping[str, Any]) -> None:
    prefix = "[dry-run] " if report["dry_run"] else ""
    plat = report["platform"]
    driver = report["driver"]
    print(f"{prefix}Collie plugin '{PLUGIN_ID}' v{PLUGIN_VERSION}")
    print(f"  Platform: {plat['os']} ({plat['arch']}, session={plat['session_type']})")
    print(f"  Config:   {report['config']['path']} ({report['config']['action']}, mode 0600)")
    print(f"  Shim:     {report['shim']['path']} ({report['shim']['action']})")
    print(f"  Skill:    {report['skill']['path']} ({report['skill']['action']})")

    if driver["installed"]:
        ver = f" ({driver['version']})" if driver.get("version") else ""
        print(f"  Driver:   found at {driver['path']}{ver}")
    else:
        print("  Driver:   not found")

    sandboxes = report["sandboxes"]
    cua_str = sandboxes["cua"]["path"] if sandboxes["cua"]["installed"] else "not installed"
    lume_str = sandboxes["lume"]["path"] if sandboxes["lume"]["installed"] else "not installed"
    print(f"  Optional: cua={cua_str}, lume={lume_str}")

    for warning in report["warnings"]:
        print(f"  WARNING:  {warning}", file=sys.stderr)

    if report["next_steps"]:
        print("Next steps:")
        for step in report["next_steps"]:
            print(f"  - {step}")


def main(
    argv: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
    *,
    platform_name: str | None = None,
) -> int:
    source_env = dict(env) if env is not None else dict(os.environ)
    ns = _build_parser().parse_args(list(argv) if argv is not None else None)

    config_path = resolve_config_path(source_env, explicit=ns.config)
    bin_dir = resolve_bin_dir(source_env, explicit=ns.bin_dir)
    skill_dir = resolve_skill_dir(source_env, explicit=ns.skill_dir)

    plat = detect_platform_environment(source_env, platform_name=platform_name)
    warnings: list[str] = []
    next_steps: list[str] = []

    cuabot = detect_deprecated_cuabot(source_env)
    if cuabot.installed:
        warnings.append(f"{CUABOT_WARNING} Found at: {cuabot.path}")

    try:
        existing_cfg = load_config(config_path) if config_path.exists() else None
        explicit_bin = existing_cfg.binary_path if existing_cfg else ""

        _, cfg_action = ensure_default_config(config_path, dry_run=ns.dry_run)
        shim_path, shim_action = install_managed_shim(
            bin_dir, plugin_dir=_PLUGIN_DIR, dry_run=ns.dry_run
        )
        skill_path, skill_action = install_managed_skill(
            skill_dir, plugin_dir=_PLUGIN_DIR, dry_run=ns.dry_run
        )
    except (ConfigError, SecurityError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    driver = detect_binary(
        "cua-driver",
        explicit_path=explicit_bin,
        env=source_env,
        extra_dirs=[bin_dir, *([Path(source_env["HOME"]) / ".local" / "bin"] if source_env.get("HOME") else []), Path("/opt/homebrew/bin"), Path("/usr/local/bin")],
    ) if ns.bin_dir else detect_binary("cua-driver", explicit_path=explicit_bin, env=source_env)
    driver_install_result: dict[str, Any] | None = None

    if not driver.installed and ns.install_driver:
        if plat.os_name == "windows":
            warnings.append(
                f"Automatic bash installer is for macOS/Linux; on Windows run PowerShell installer: {OFFICIAL_WINDOWS_INSTALL_URL}"
            )
        else:
            try:
                driver_install_result = run_official_driver_installer(
                    env=source_env,
                    bin_dir=bin_dir if ns.bin_dir else None,
                    dry_run=ns.dry_run,
                )
            except (SecurityError, RuntimeError) as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 1
            if not ns.dry_run:
                if not driver_install_result.get("ok"):
                    print(
                        f"error: official cua-driver installer exited with {driver_install_result.get('exit_code')}: "
                        f"{driver_install_result.get('stderr') or driver_install_result.get('stdout')}",
                        file=sys.stderr,
                    )
                    return 1
                driver = (
                    detect_binary(
                        "cua-driver",
                        explicit_path=explicit_bin,
                        env=source_env,
                        extra_dirs=[bin_dir],
                    )
                    if ns.bin_dir
                    else detect_binary("cua-driver", explicit_path=explicit_bin, env=source_env)
                )

    cua_bin = detect_binary("cua", env=source_env)
    lume_bin = detect_binary("lume", env=source_env)

    if plat.headless and plat.gui_guidance:
        next_steps.append(plat.gui_guidance)

    if not driver.installed:
        if plat.os_name == "windows":
            next_steps.append(
                f"Install cua-driver on Windows via PowerShell ({OFFICIAL_WINDOWS_INSTALL_URL})."
            )
        else:
            next_steps.append(
                f"Install cua-driver on your Mac/desktop node (without mutating global agent configs): "
                f"curl -fsSL {OFFICIAL_INSTALL_SCRIPT_URL} | bash -s -- --no-connect "
                "(or re-run this script with --install-driver)."
            )
    elif plat.os_name == "darwin":
        next_steps.append(
            "On macOS, grant Accessibility & Screen Recording permissions: cua-driver permissions grant"
        )

    next_steps.append(
        "Mount on demand without touching ~/.claude/settings.json or ~/.codex/config.toml: "
        "collie-cua-mcp --emit-mcp-config --output /tmp/cua-mcp.json && claude --mcp-config /tmp/cua-mcp.json"
    )
    next_steps.append("Run health check: python3 status.py (or `collie plugin doctor cua-driver`).")

    report: dict[str, Any] = {
        "plugin": PLUGIN_ID,
        "version": PLUGIN_VERSION,
        "dry_run": ns.dry_run,
        "platform": plat.to_dict(),
        "config": {"path": str(config_path), "action": cfg_action, "mode": "0600"},
        "shim": {"path": str(shim_path), "action": shim_action},
        "skill": {"path": str(skill_path), "action": skill_action},
        "driver": {
            "installed": driver.installed,
            "path": driver.path,
            "version": driver.version,
            "source": driver.source,
            "error": driver.error,
            "installer_url": OFFICIAL_INSTALL_SCRIPT_URL,
            "installer_result": driver_install_result,
        },
        "sandboxes": {
            "cua": {"installed": cua_bin.installed, "path": cua_bin.path, "version": cua_bin.version},
            "lume": {"installed": lume_bin.installed, "path": lume_bin.path, "version": lume_bin.version},
        },
        "security": {
            "cuabot_detected": cuabot.installed,
            "cuabot_path": cuabot.path,
            "global_agent_configs_untouched": True,
        },
        "warnings": warnings,
        "next_steps": next_steps,
    }

    if ns.as_json:
        print(json.dumps(report, indent=2))
    else:
        _print_human(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
