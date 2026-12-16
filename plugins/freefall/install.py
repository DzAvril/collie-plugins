#!/usr/bin/env python3
"""Cross-platform installer for the Collie `freefall` plugin.

Responsibilities:
1. Detect platform/GUI availability, existing `freefall` CLI (managed venv, PATH,
   brain.json, or Freefall.app bundled runtime), and desktop client status.
2. Initialize ~/.collie/freefall/config.json with safe defaults (mode 0600)
   without overwriting an existing config.
3. Install the managed launcher shim ~/.local/bin/collie-freefall-mcp (mode 0755)
   and companion SKILL.md under ~/.collie/skills/freefall/SKILL.md.
4. Provide opt-in isolated installation (`--install-brain`) of upstream
   `walidboulanouar/freefall` into ~/.collie/freefall/.state/venv using `uv` or
   `python3 -m venv` (Python >= 3.11), with full `--dry-run` support.

Never modifies ~/.claude/settings.json, ~/.codex/config.toml, global Python, or Collie core.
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
    DEFAULT_PACKAGE_SPEC,
    HOMEBREW_CASK_CMD,
    PLUGIN_ID,
    PLUGIN_VERSION,
    SecurityError,
    UPSTREAM_INSTALL_SCRIPT_URL,
    UPSTREAM_RELEASES_URL,
    VALID_EXTRAS,
    VALID_INSTALLERS,
    detect_desktop_app,
    detect_freefall_binary,
    detect_platform_environment,
    ensure_default_config,
    find_compatible_python,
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
        prog="install.py",
        description="Install the Collie freefall plugin (config, managed shim, companion skill, optional isolated brain venv).",
    )
    parser.add_argument("--config", default=None, help="Override config.json path.")
    parser.add_argument("--state-dir", default=None, help="Isolated state/venv directory (default: ~/.collie/freefall/.state).")
    parser.add_argument("--bin-dir", default=None, help="Directory for collie-freefall-mcp shim (default: ~/.local/bin).")
    parser.add_argument("--skill-dir", default=None, help="Directory for companion SKILL.md (default: ~/.collie/skills/freefall).")
    parser.add_argument(
        "--install-brain",
        action="store_true",
        help="Install upstream walidboulanouar/freefall Python brain into an isolated venv (Python >= 3.11).",
    )
    parser.add_argument(
        "--installer",
        default="auto",
        choices=list(VALID_INSTALLERS),
        help="Isolated environment installer for --install-brain (default: auto, prefers uv then venv).",
    )
    parser.add_argument(
        "--package",
        default=DEFAULT_PACKAGE_SPEC,
        help=f"Git URL or local checkout path for --install-brain (default: {DEFAULT_PACKAGE_SPEC}).",
    )
    parser.add_argument(
        "--extra",
        action="append",
        default=[],
        choices=list(VALID_EXTRAS),
        help="Optional upstream extra for --install-brain (repeatable: voice, local-stt).",
    )
    parser.add_argument(
        "--python",
        default=None,
        help="Explicit Python >= 3.11 interpreter for --install-brain.",
    )
    parser.add_argument("--dry-run", action="store_true", help="Print planned actions without writing files or running installers.")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit machine-readable JSON output.")
    return parser


def _print_human(report: Mapping[str, Any]) -> None:
    prefix = "[dry-run] " if report["dry_run"] else ""
    plat = report["platform"]
    cli = report["freefall_cli"]
    print(f"{prefix}Collie plugin '{PLUGIN_ID}' v{PLUGIN_VERSION}")
    print(f"  Platform: {plat['os']} ({plat['arch']}, session={plat['session_type']}, tier={plat['support_tier']})")
    print(f"  Config:   {report['config']['path']} ({report['config']['action']}, mode 0600)")
    print(f"  Shim:     {report['shim']['path']} ({report['shim']['action']})")
    print(f"  Skill:    {report['skill']['path']} ({report['skill']['action']})")
    print(f"  Venv:     {report['isolated_venv']['venv_dir']}")

    if cli["installed"]:
        ver = f" ({cli['version']})" if cli.get("version") else ""
        print(f"  CLI:      found at {cli['path']}{ver} [{cli['source']}]")
    else:
        print("  CLI:      not found")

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
    state_dir = resolve_state_dir(source_env, explicit=ns.state_dir)
    bin_dir = resolve_bin_dir(source_env, explicit=ns.bin_dir)
    skill_dir = resolve_skill_dir(source_env, explicit=ns.skill_dir)

    plat = detect_platform_environment(source_env, platform_name=platform_name)
    warnings: list[str] = []
    next_steps: list[str] = []

    try:
        if ns.install_brain:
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

    brain_install_result: dict[str, Any] | None = None
    if ns.install_brain:
        try:
            brain_install_result = install_isolated_brain(
                state_dir=state_dir,
                env=source_env,
                installer=ns.installer,
                package_spec=ns.package,
                extras=ns.extra,
                python_bin=ns.python,
                upgrade=False,
                dry_run=ns.dry_run,
            )
        except (ConfigError, SecurityError, OSError) as exc:
            print(f"error: {exc}", file=sys.stderr)
            return 1
        if not ns.dry_run and not brain_install_result.get("ok"):
            print(
                f"error: isolated Freefall brain installation failed at step '{brain_install_result.get('step')}': "
                f"{brain_install_result.get('stderr') or brain_install_result.get('stdout')}",
                file=sys.stderr,
            )
            return 1

    cli_info = detect_freefall_binary(
        explicit_path=explicit_bin,
        env=source_env,
        state_dir=state_dir,
    )
    if cli_info.installed and cli_info.is_freefall_agent is False and cli_info.error:
        warnings.append(cli_info.error)

    py_path, py_ver = find_compatible_python(explicit=ns.python, env=source_env)
    uv_path = shutil.which("uv", path=source_env.get("PATH", "")) if source_env.get("PATH") else None
    desktop_app = detect_desktop_app(source_env, platform_name=platform_name)

    if plat.headless and plat.gui_guidance:
        next_steps.append(plat.gui_guidance)

    if not cli_info.installed:
        next_steps.append(
            "Install the isolated Python brain (Python >= 3.11, never mutates global Python): "
            "python3 install.py --install-brain"
        )

    if plat.os_name == "darwin":
        if not desktop_app["installed"]:
            next_steps.append(
                "For live Background/Guide/Drive modes (instead of dry-run only), install Freefall.app: "
                f"curl -fsSL {UPSTREAM_INSTALL_SCRIPT_URL} | sh  (or `{HOMEBREW_CASK_CMD}`; "
                "unsigned DMG requires Privacy & Security > Open Anyway on first launch)."
            )
        next_steps.append(
            "On macOS, grant Screen Recording, Accessibility, and Input Monitoring permissions, then run `freefall doctor`."
        )
    elif plat.os_name == "linux":
        next_steps.append(
            f"Linux desktop support is a preview: download Freefall-linux-x86_64.AppImage from {UPSTREAM_RELEASES_URL} "
            "(without a running desktop client, `freefall mcp` runs in dry-run only)."
        )
    elif plat.os_name == "windows":
        next_steps.append(
            f"Windows desktop support is a preview: download Freefall-windows-x64.msi (unsigned, SmartScreen warning expected) "
            f"from {UPSTREAM_RELEASES_URL}."
        )

    next_steps.append(
        "Mount on demand without touching ~/.claude/settings.json or ~/.codex/config.toml: "
        "collie-freefall-mcp --emit-mcp-config --output /tmp/freefall-mcp.json && claude --mcp-config /tmp/freefall-mcp.json"
    )
    next_steps.append("Run health check: python3 status.py (or `collie plugin doctor freefall`).")

    report: dict[str, Any] = {
        "plugin": PLUGIN_ID,
        "version": PLUGIN_VERSION,
        "dry_run": ns.dry_run,
        "platform": plat.to_dict(),
        "config": {"path": str(config_path), "action": cfg_action, "mode": "0600"},
        "shim": {"path": str(shim_path), "action": shim_action},
        "skill": {"path": str(skill_path), "action": skill_action},
        "isolated_venv": {
            "state_dir": str(state_dir),
            "venv_dir": str(state_dir / "venv"),
            "python_311_plus": {"path": py_path, "version": py_ver},
            "uv_path": uv_path,
            "install_result": brain_install_result,
        },
        "freefall_cli": {
            "installed": cli_info.installed,
            "path": cli_info.path,
            "version": cli_info.version,
            "source": cli_info.source,
            "is_freefall_agent": cli_info.is_freefall_agent,
            "error": cli_info.error,
        },
        "desktop_app": desktop_app,
        "security": {
            "global_agent_configs_untouched": True,
            "global_python_untouched": True,
            "safety_gate_preserved": True,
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
