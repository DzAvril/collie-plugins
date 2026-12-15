#!/usr/bin/env python3
"""Updater for the Collie `cua-driver` plugin.

Preserves existing ~/.collie/cua-driver/config.json, refreshes the managed
`collie-cua-mcp` shim and companion SKILL.md, warns against deprecated `cuabot`,
and optionally upgrades the upstream `cua-driver` binary when `--update-driver`
is explicitly requested (with `--dry-run` support).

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
        prog="update.py",
        description="Refresh Collie cua-driver managed shim/skill and optionally update cua-driver.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--bin-dir", default=None, help="Directory for collie-cua-mcp shim (default: ~/.local/bin).")
    parser.add_argument("--skill-dir", default=None, help="Directory for companion SKILL.md (default: ~/.collie/skills/cua-driver).")
    parser.add_argument(
        "--update-driver",
        action="store_true",
        help=f"Run the official upstream installer ({OFFICIAL_INSTALL_SCRIPT_URL}) to upgrade cua-driver.",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print planned actions without writing files or running installers.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")
    return parser


def _print_human(report: Mapping[str, Any]) -> None:
    prefix = "[dry-run] " if report["dry_run"] else ""
    print(f"{prefix}Updated Collie plugin '{PLUGIN_ID}' v{PLUGIN_VERSION}")
    print(f"  Config: {report['config']['path']} ({report['config']['action']})")
    print(f"  Shim:   {report['shim']['path']} ({report['shim']['action']})")
    print(f"  Skill:  {report['skill']['path']} ({report['skill']['action']})")
    after = report["driver"]["after"]
    if after["installed"]:
        ver = f" ({after['version']})" if after.get("version") else ""
        print(f"  Driver: {after['path']}{ver}")
    else:
        print("  Driver: not installed")
    for warning in report["warnings"]:
        print(f"  WARNING: {warning}", file=sys.stderr)
    for note in report["notes"]:
        print(f"  Note:   {note}")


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
    notes: list[str] = []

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

    before = detect_binary("cua-driver", explicit_path=explicit_bin, env=source_env)
    after = before
    installer_result: dict[str, Any] | None = None

    if ns.update_driver:
        if plat.os_name == "windows":
            warnings.append(
                f"Automatic bash updater is for macOS/Linux; on Windows run: {OFFICIAL_WINDOWS_INSTALL_URL}"
            )
        else:
            try:
                installer_result = run_official_driver_installer(
                    env=source_env,
                    bin_dir=bin_dir if ns.bin_dir else None,
                    dry_run=ns.dry_run,
                )
            except (SecurityError, RuntimeError) as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 1
            if not ns.dry_run:
                if not installer_result.get("ok"):
                    print(
                        f"error: official cua-driver updater exited with {installer_result.get('exit_code')}: "
                        f"{installer_result.get('stderr') or installer_result.get('stdout')}",
                        file=sys.stderr,
                    )
                    return 1
                after = (
                    detect_binary(
                        "cua-driver",
                        explicit_path=explicit_bin,
                        env=source_env,
                        extra_dirs=[bin_dir],
                    )
                    if ns.bin_dir
                    else detect_binary("cua-driver", explicit_path=explicit_bin, env=source_env)
                )
    else:
        if plat.os_name == "windows":
            notes.append(f"To update cua-driver binary on Windows, run {OFFICIAL_WINDOWS_INSTALL_URL}.")
        else:
            notes.append(
                f"To update cua-driver binary (without mutating global agent configs), re-run with --update-driver or run: "
                f"curl -fsSL {OFFICIAL_INSTALL_SCRIPT_URL} | bash -s -- --no-connect"
            )

    if plat.headless and plat.gui_guidance:
        notes.append(plat.gui_guidance)

    report: dict[str, Any] = {
        "plugin": PLUGIN_ID,
        "version": PLUGIN_VERSION,
        "dry_run": ns.dry_run,
        "platform": plat.to_dict(),
        "config": {"path": str(config_path), "action": cfg_action},
        "shim": {"path": str(shim_path), "action": shim_action},
        "skill": {"path": str(skill_path), "action": skill_action},
        "driver": {
            "before": {
                "installed": before.installed,
                "path": before.path,
                "version": before.version,
            },
            "after": {
                "installed": after.installed,
                "path": after.path,
                "version": after.version,
            },
            "installer_result": installer_result,
        },
        "security": {
            "cuabot_detected": cuabot.installed,
            "cuabot_path": cuabot.path,
            "global_agent_configs_untouched": True,
        },
        "warnings": warnings,
        "notes": notes,
    }

    if ns.as_json:
        print(json.dumps(report, indent=2))
    else:
        _print_human(report)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
