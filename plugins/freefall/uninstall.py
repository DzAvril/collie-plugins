#!/usr/bin/env python3
"""Traceless uninstaller for the Collie `freefall` plugin.

Removes ONLY files carrying this plugin's managed ownership markers:
- ~/.local/bin/collie-freefall-mcp
- ~/.collie/skills/freefall/SKILL.md
- ~/.collie/freefall/.state (managed isolated venv, unless --keep-venv is passed)

Preserves ~/.collie/freefall/config.json unless --purge is passed.
Never modifies ~/.claude/settings.json, ~/.codex/config.toml, ~/.freefall,
~/.config/freefall/config.toml, or Freefall.app.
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

from freefall_lib import (  # noqa: E402
    MANAGED_SHIM_MARKER,
    MANAGED_SKILL_MARKER,
    PLUGIN_ID,
    SHIM_NAME,
    remove_managed_file,
    remove_managed_state_dir,
    resolve_bin_dir,
    resolve_config_path,
    resolve_skill_dir,
    resolve_state_dir,
)


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="uninstall.py",
        description="Remove managed collie-freefall-mcp shim, companion SKILL.md, and managed isolated venv cleanly.",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--state-dir", default=None, help="Override isolated state/venv directory.")
    parser.add_argument("--bin-dir", default=None, help="Directory containing collie-freefall-mcp shim.")
    parser.add_argument("--skill-dir", default=None, help="Directory containing companion SKILL.md.")
    parser.add_argument("--keep-venv", action="store_true", help="Keep the isolated plugin venv under state-dir.")
    parser.add_argument("--purge", action="store_true", help="Also remove ~/.collie/freefall/config.json.")
    parser.add_argument("--dry-run", action="store_true", help="Show planned removals without deleting files.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON output.")
    return parser


def main(argv: Sequence[str] | None = None, env: Mapping[str, str] | None = None) -> int:
    source_env = dict(env) if env is not None else dict(os.environ)
    ns = _build_parser().parse_args(list(argv) if argv is not None else None)

    config_path = resolve_config_path(source_env, explicit=ns.config)
    state_dir = resolve_state_dir(source_env, explicit=ns.state_dir)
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

    if ns.keep_venv:
        venv_action = "preserved" if state_dir.exists() else "absent"
    else:
        venv_action = remove_managed_state_dir(state_dir, dry_run=ns.dry_run)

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
        "state_dir": {"path": str(state_dir), "action": venv_action},
        "config": {"path": str(config_path), "action": config_action},
        "global_agent_configs_untouched": True,
        "upstream_freefall_user_data_untouched": True,
    }

    if ns.as_json:
        print(json.dumps(report, indent=2))
    else:
        prefix = "[dry-run] " if ns.dry_run else ""
        print(f"{prefix}Uninstall '{PLUGIN_ID}':")
        print(f"  Shim:   {shim_path} ({shim_action})")
        print(f"  Skill:  {skill_path} ({skill_action})")
        print(f"  Venv:   {state_dir} ({venv_action})")
        print(f"  Config: {config_path} ({config_action})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
