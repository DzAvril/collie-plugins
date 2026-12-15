#!/usr/bin/env python3
"""Traceless uninstaller for the Collie `cua-driver` plugin.

Removes ONLY files carrying this plugin's managed ownership markers:
- ~/.local/bin/collie-cua-mcp
- ~/.collie/skills/cua-driver/SKILL.md

Preserves ~/.collie/cua-driver/config.json unless --purge is passed.
Never modifies ~/.claude/settings.json, ~/.codex/config.toml, or upstream `cua-driver`.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Mapping, Sequence

sys.dont_write_bytecode = True

_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))

from cua_driver_lib import (  # noqa: E402
    MANAGED_SHIM_MARKER,
    MANAGED_SKILL_MARKER,
    PLUGIN_ID,
    SHIM_NAME,
    remove_managed_file,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="uninstall.py",
        description="Remove managed collie-cua-mcp shim and companion SKILL.md cleanly.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--bin-dir", default=None, help="Directory containing collie-cua-mcp shim.")
    parser.add_argument("--skill-dir", default=None, help="Directory containing companion SKILL.md.")
    parser.add_argument("--purge", action="store_true", help="Also remove ~/.collie/cua-driver/config.json.")
    parser.add_argument("--dry-run", action="store_true", help="Show planned removals without deleting files.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output.")
    return parser


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    source_env = dict(env) if env is not None else dict(os.environ)
    ns = _build_parser().parse_args(list(argv) if argv is not None else None)

    config_path = resolve_config_path(source_env, explicit=ns.config)
    shim_path = resolve_bin_dir(source_env, explicit=ns.bin_dir) / SHIM_NAME
    skill_dir = resolve_skill_dir(source_env, explicit=ns.skill_dir)
    skill_path = skill_dir / "SKILL.md"

    shim_action = remove_managed_file(shim_path, MANAGED_SHIM_MARKER, dry_run=ns.dry_run)
    skill_action = remove_managed_file(skill_path, MANAGED_SKILL_MARKER, dry_run=ns.dry_run)

    if skill_action == "removed":
        try:
            skill_dir.rmdir()
        except OSError:
            pass

    if ns.purge:
        if not config_path.exists():
            config_action = "absent"
        elif ns.dry_run:
            config_action = "would_remove"
        else:
            config_path.unlink()
            config_action = "removed"
            if config_path.parent.name == PLUGIN_ID:
                try:
                    config_path.parent.rmdir()
                except OSError:
                    pass
    else:
        config_action = "preserved" if config_path.exists() else "absent"

    report = {
        "plugin": PLUGIN_ID,
        "dry_run": ns.dry_run,
        "shim": {"path": str(shim_path), "action": shim_action},
        "skill": {"path": str(skill_path), "action": skill_action},
        "config": {"path": str(config_path), "action": config_action},
        "global_agent_configs_untouched": True,
    }

    if ns.as_json:
        print(json.dumps(report, indent=2))
    else:
        prefix = "[dry-run] " if ns.dry_run else ""
        print(f"{prefix}Uninstall '{PLUGIN_ID}':")
        print(f"  Shim:   {shim_path} ({shim_action})")
        print(f"  Skill:  {skill_path} ({skill_action})")
        print(f"  Config: {config_path} ({config_action})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
