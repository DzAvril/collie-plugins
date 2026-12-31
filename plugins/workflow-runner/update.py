#!/usr/bin/env python3
"""Collie `install_cmd` / `update_cmd` hook for workflow-runner plugin.

Idempotently verifies runtime dependencies (PyYAML), initializes runtime directories,
config, SQLite schema, installs the thin `~/.local/bin/collie-wf` CLI wrapper
(zero hardcoded user paths), and seeds built-in workflows atomically without ever
overwriting user edits.
"""

from __future__ import annotations

import json
import os
import secrets
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Tuple

sys.dont_write_bytecode = True

_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))

# Ensure user site-packages remain discoverable under isolated Collie profiles where HOME is overridden.
try:
    import yaml as _yaml  # noqa: F401
except ModuleNotFoundError:
    import pwd
    _pw_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    _py_ver = f"{sys.version_info.major}.{sys.version_info.minor}"
    for _user_site in (
        _pw_home / ".local" / "lib" / f"python{_py_ver}" / "site-packages",
        _pw_home / "Library" / "Python" / _py_ver / "lib" / "python" / "site-packages",
    ):
        if _user_site.is_dir() and str(_user_site) not in sys.path:
            sys.path.append(str(_user_site))
    try:
        import yaml as _yaml  # noqa: F401
    except ModuleNotFoundError as exc:
        print(
            json.dumps(
                {
                    "ok": False,
                    "error": (
                        f"缺少必需 Python 依赖 PyYAML（当前解释器: {sys.executable}）。"
                        "请先执行 `python3 -m pip install --user pyyaml` 后重试。"
                    ),
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        raise SystemExit(1) from exc

from workflow_runner import __version__
from workflow_runner.config import ensure_default_config, load_config, migrate_legacy_default_config
from workflow_runner.drafts import workflows_lock
from workflow_runner.paths import ensure_runtime_dirs, resolve_paths
from workflow_runner.schema import load_workflow_file
from workflow_runner.store import WorkflowStore


def _install_cli_wrapper(cli_bin: Path, plugin_dir: Path) -> Path:
    cli_bin.parent.mkdir(parents=True, exist_ok=True)
    wrapper = """#!/usr/bin/env bash
set -euo pipefail

COLLIE_ROOT="${COLLIE_HOME:-${COLLIE_DIR:-${HOME}/.collie}}"
PLUGIN_CLI="${COLLIE_ROOT}/plugins/workflow-runner/wf_cli.py"
if [[ -f "${PLUGIN_CLI}" ]]; then
  exec python3 -EB "${PLUGIN_CLI}" "$@"
fi
echo "collie-wf: plugin entrypoint not found at ${PLUGIN_CLI}" >&2
exit 1
"""
    tmp = cli_bin.with_name(f".{cli_bin.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(wrapper)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, cli_bin)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
    return cli_bin


def _seed_builtin_workflows(plugin_dir: Path, workflows_dir: Path) -> List[str]:
    """Copy built-in workflow YAMLs atomically with O_EXCL so user files are never overwritten."""
    seeded: List[str] = []
    builtin_dir = plugin_dir / "workflows"
    if not builtin_dir.is_dir():
        return seeded
    workflows_dir.mkdir(parents=True, exist_ok=True)
    for src in sorted(builtin_dir.glob("*.yaml")):
        if src.is_symlink() or not src.is_file():
            continue
        dst = workflows_dir / src.name
        try:
            fd = os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        except FileExistsError:
            continue
        try:
            data = src.read_bytes()
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
                fh.flush()
                os.fsync(fh.fileno())
            seeded.append(str(dst))
        except Exception:
            try:
                dst.unlink(missing_ok=True)
            except OSError:
                pass
            raise
    return seeded


def _atomic_replace_text(dst: Path, content: str, mode: int = 0o644) -> None:
    tmp = dst.with_name(f".{dst.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, dst)
    finally:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass


def _collect_legacy_review_template_fields(raw_text: str) -> List[str]:
    """Identify legacy wall-clock timeout fields on a modified `code-change-review-loop.yaml`."""
    fields: List[str] = []
    try:
        doc = _yaml.safe_load(raw_text)
    except Exception:
        return fields
    if not isinstance(doc, dict):
        return fields
    defaults = doc.get("defaults")
    if isinstance(defaults, dict):
        def_to = defaults.get("timeout_sec")
        if (
            isinstance(def_to, int)
            and not isinstance(def_to, bool)
            and def_to > 0
            and "stall_timeout_sec" not in defaults
        ):
            fields.append(f"defaults.timeout_sec={def_to}")
    steps = doc.get("steps")
    if isinstance(steps, list):
        for st in steps:
            if not isinstance(st, dict):
                continue
            sid = str(st.get("id") or "").strip()
            stype = str(st.get("type") or "auto").strip().lower()
            if stype not in ("auto", "agent"):
                continue
            st_to = st.get("timeout_sec")
            if (
                isinstance(st_to, int)
                and not isinstance(st_to, bool)
                and st_to > 0
                and "stall_timeout_sec" not in st
            ):
                fields.append(f"steps[{sid or '?'}].timeout_sec={st_to}")
    return fields


def _migrate_legacy_builtin_workflows(
    plugin_dir: Path, workflows_dir: Path, *, state_dir: Path
) -> Tuple[List[str], List[str]]:
    """Upgrade untouched legacy built-in review template under `workflows.lock`; warn without overwriting user edits."""
    migrated: List[str] = []
    warnings: List[str] = []
    src = plugin_dir / "workflows" / "code-change-review-loop.yaml"
    dst = workflows_dir / "code-change-review-loop.yaml"
    if not src.is_file() or src.is_symlink():
        return migrated, warnings

    try:
        cur_text = src.read_text(encoding="utf-8")
    except OSError:
        return migrated, warnings

    # Derive the exact byte-for-byte v0.4.0 default template (before liveness timeout_sec=0 / stall=900)
    expected_legacy_text = cur_text.replace(
        "    timeout_sec: 0\n    stall_timeout_sec: 900\n",
        "    timeout_sec: 480\n",
    ).replace(
        "  timeout_sec: 0\n  stall_timeout_sec: 900\n",
        "  timeout_sec: 480\n",
    )

    with workflows_lock(state_dir):
        if not dst.is_file() or dst.is_symlink():
            return migrated, warnings
        try:
            dst_text = dst.read_text(encoding="utf-8")
        except OSError:
            return migrated, warnings

        if dst_text == cur_text:
            return migrated, warnings

        if expected_legacy_text != cur_text and dst_text == expected_legacy_text:
            _atomic_replace_text(dst, cur_text, mode=0o644)
            migrated.append(str(dst))
            return migrated, warnings

    legacy_fields = _collect_legacy_review_template_fields(dst_text)
    if legacy_fields:
        warnings.append(
            f"{dst}: 检测到本地已修改的模板仍保留旧版墙钟超时字段（{', '.join(legacy_fields)}），"
            "为保护本地改动未自动覆盖；如需切换为不限墙钟 + 活度卡死监测，"
            "请手动将相关 timeout_sec 设为 0 并配置 stall_timeout_sec: 900"
        )
    return migrated, warnings


def install_or_update(*, plugin_dir: Path = _PLUGIN_DIR) -> Dict[str, Any]:
    # Pre-validate built-in workflows before mutating runtime state
    builtin_dir = plugin_dir / "workflows"
    if builtin_dir.is_dir():
        for wf_file in sorted(builtin_dir.glob("*.yaml")):
            if wf_file.is_file() and not wf_file.is_symlink():
                load_workflow_file(wf_file)

    paths = resolve_paths()
    ensure_runtime_dirs(paths)
    cfg_file = ensure_default_config(paths)
    cfg_migration = migrate_legacy_default_config(paths)
    cfg = load_config(paths)

    store = WorkflowStore(paths.db_path)
    store.init_db()

    cli_path = _install_cli_wrapper(paths.cli_bin, plugin_dir)
    seeded: List[str] = []
    if cfg.auto_seed_builtin_workflows:
        seeded = _seed_builtin_workflows(plugin_dir, cfg.workflows_dir)

    migrated_workflows, wf_warnings = _migrate_legacy_builtin_workflows(
        plugin_dir, cfg.workflows_dir, state_dir=paths.state_dir
    )
    upgrade_warnings: List[str] = list(cfg_migration.get("warnings") or []) + wf_warnings

    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
    try:
        with paths.log_file.open("a", encoding="utf-8") as fh:
            fh.write(
                f"[{ts}] install/update v{__version__} cli={cli_path} "
                f"workflows_dir={cfg.workflows_dir} seeded={len(seeded)} "
                f"migrated_config={bool(cfg_migration.get('migrated'))} "
                f"migrated_workflows={len(migrated_workflows)} "
                f"warnings={len(upgrade_warnings)}\n"
            )
            for warn in upgrade_warnings:
                fh.write(f"[{ts}] upgrade_warning: {warn}\n")
    except OSError:
        pass

    return {
        "ok": True,
        "version": __version__,
        "config_file": str(cfg_file),
        "state_db": str(paths.db_path),
        "workflows_dir": str(cfg.workflows_dir),
        "cli_bin": str(cli_path),
        "seeded_workflows": seeded,
        "migrated_config": bool(cfg_migration.get("migrated")),
        "migrated_workflows": migrated_workflows,
        "upgrade_warnings": upgrade_warnings,
    }


def main() -> int:
    try:
        result = install_or_update()
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
