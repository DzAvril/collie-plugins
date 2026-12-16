#!/usr/bin/env python3
"""Updater for the Collie `freefall` plugin.

Preserves existing ~/.collie/freefall/config.json, refreshes the managed
`collie-freefall-mcp` shim and companion SKILL.md, and optionally upgrades the
isolated Freefall Python brain venv when `--update-brain` is explicitly passed
(with `--dry-run` support).

Never modifies ~/.claude/settings.json, ~/.codex/config.toml, global Python, or Collie core.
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

from freefall_lib import (  # noqa: E402
    ConfigError,
    DEFAULT_PACKAGE_SPEC,
    PLUGIN_ID,
    PLUGIN_VERSION,
    SecurityError,
    VALID_EXTRAS,
    VALID_INSTALLERS,
    detect_freefall_binary,
    detect_platform_environment,
    ensure_default_config,
    install_isolated_brain,
    install_managed_shim,
    install_managed_skill,
    load_config,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
    resolve_state_dir,
    validate_package_spec,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="update.py",
        description="Refresh Collie freefall managed shim/skill and optionally upgrade the isolated brain venv.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--state-dir", default=None, help="Override isolated state/venv directory.")
    parser.add_argument("--bin-dir", default=None, help="Directory for collie-freefall-mcp shim (default: ~/.local/bin).")
    parser.add_argument("--skill-dir", default=None, help="Directory for companion SKILL.md (default: ~/.collie/skills/freefall).")
    parser.add_argument(
        "--update-brain",
        action="store_true",
        help="Upgrade upstream walidboulanouar/freefall inside the plugin's isolated venv.",
    )
    parser.add_argument(
        "--installer",
        default="auto",
        choices=list(VALID_INSTALLERS),
        help="Isolated environment installer for --update-brain (default: auto).",
    )
    parser.add_argument(
        "--package",
        default=DEFAULT_PACKAGE_SPEC,
        help=f"Git URL or local checkout path for --update-brain (default: {DEFAULT_PACKAGE_SPEC}).",
    )
    parser.add_argument(
        "--extra",
        action="append",
        default=[],
        choices=list(VALID_EXTRAS),
        help="Optional upstream extra for --update-brain (repeatable: voice, local-stt).",
    )
    parser.add_argument("--python", default=None, help="Explicit Python >= 3.11 interpreter for --update-brain.")
    parser.add_argument("--dry-run", action="store_true", help="Print planned actions without writing files or running installers.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")
    return parser


def _print_human(report: Mapping[str, Any]) -> None:
    prefix = "[dry-run] " if report["dry_run"] else ""
    print(f"{prefix}Updated Collie plugin '{PLUGIN_ID}' v{PLUGIN_VERSION}")
    print(f"  Config: {report['config']['path']} ({report['config']['action']})")
    print(f"  Shim:   {report['shim']['path']} ({report['shim']['action']})")
    print(f"  Skill:  {report['skill']['path']} ({report['skill']['action']})")
    after = report["freefall_cli"]["after"]
    if after["installed"]:
        ver = f" ({after['version']})" if after.get("version") else ""
        print(f"  CLI:    {after['path']}{ver} [{after['source']}]")
    else:
        print("  CLI:    not installed")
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
    state_dir = resolve_state_dir(source_env, explicit=ns.state_dir)
    bin_dir = resolve_bin_dir(source_env, explicit=ns.bin_dir)
    skill_dir = resolve_skill_dir(source_env, explicit=ns.skill_dir)
    plat = detect_platform_environment(source_env, platform_name=platform_name)

    warnings: list[str] = []
    notes: list[str] = []

    try:
        if ns.update_brain:
            validate_package_spec(ns.package)
        existing_cfg = load_config(config_path) if config_path.exists() else None
        explicit_bin = existing_cfg.binary_path if existing_cfg else ""

        _, cfg_action = ensure_default_config(config_path, dry_run=ns.dry_run)
        shim_path, shim_action = install_managed_shim(
            bin_dir,
            plugin_dir=_PLUGIN_DIR,
            state_dir=state_dir,
            dry_run=ns.dry_run,
        )
        skill_path, skill_action = install_managed_skill(
            skill_dir,
            plugin_dir=_PLUGIN_DIR,
            dry_run=ns.dry_run,
        )
    except (ConfigError, SecurityError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    before = detect_freefall_binary(explicit_path=explicit_bin, env=source_env, state_dir=state_dir)
    after = before
    upgrade_result: dict[str, Any] | None = None

    if ns.update_brain:
        try:
            upgrade_result = install_isolated_brain(
                state_dir=state_dir,
                env=source_env,
                installer=ns.installer,
                package_spec=ns.package,
                extras=ns.extra,
                python_bin=ns.python,
                upgrade=True,
                dry_run=ns.dry_run,
            )
        except (ConfigError, SecurityError, OSError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        if not ns.dry_run:
            if not upgrade_result.get("ok"):
                print(
                    f"error: isolated Freefall brain upgrade failed at step '{upgrade_result.get('step')}': "
                    f"{upgrade_result.get('stderr') or upgrade_result.get('stdout')}",
                    file=sys.stderr,
                )
                return 1
            after = detect_freefall_binary(explicit_path=explicit_bin, env=source_env, state_dir=state_dir)
    else:
        notes.append(
            "To upgrade the isolated Freefall Python brain without touching global Python, "
            "re-run with --update-brain."
        )

    if after.installed and after.is_freefall_agent is False and after.error:
        warnings.append(after.error)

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
        "freefall_cli": {
            "before": {
                "installed": before.installed,
                "path": before.path,
                "version": before.version,
                "source": before.source,
            },
            "after": {
                "installed": after.installed,
                "path": after.path,
                "version": after.version,
                "source": after.source,
            },
            "upgrade_result": upgrade_result,
        },
        "security": {
            "global_agent_configs_untouched": True,
            "global_python_untouched": True,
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
