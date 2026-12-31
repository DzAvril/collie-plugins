"""Dynamic runtime path resolution (zero hardcoded user home paths)."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import Optional


@dataclass(frozen=True)
class RuntimePaths:
    home: Path
    collie_dir: Path
    workflows_dir: Path
    state_dir: Path
    config_file: Path
    db_path: Path
    runs_dir: Path
    log_file: Path
    cli_bin: Path
    workflows_dir_source: str = "default"

    @property
    def drafts_dir(self) -> Path:
        return self.state_dir / "drafts"

    @property
    def revisions_dir(self) -> Path:
        return self.state_dir / "revisions"


def resolve_home() -> Path:
    env_home = (os.environ.get("HOME") or "").strip()
    if env_home:
        return Path(env_home).expanduser().resolve()
    return Path.home().resolve()


def resolve_collie_dir(home: Optional[Path] = None) -> Path:
    if home is not None:
        return home.expanduser().resolve() / ".collie"
    env_collie = (os.environ.get("COLLIE_HOME") or os.environ.get("COLLIE_DIR") or "").strip()
    if env_collie:
        return Path(env_collie).expanduser().resolve()
    return resolve_home() / ".collie"


def resolve_paths(
    *,
    home: Optional[Path] = None,
    collie_dir: Optional[Path] = None,
    workflows_dir: Optional[Path] = None,
    state_dir: Optional[Path] = None,
) -> RuntimePaths:
    resolved_home = (home or resolve_home()).expanduser().resolve()
    if collie_dir is not None:
        resolved_collie = collie_dir.expanduser().resolve()
    elif home is not None:
        resolved_collie = (resolved_home / ".collie").resolve()
    else:
        resolved_collie = resolve_collie_dir().expanduser().resolve()

    explicit_root = home is not None or collie_dir is not None

    if workflows_dir is not None:
        resolved_wf_dir = workflows_dir.expanduser().resolve()
        wf_dir_source = "explicit"
    elif not explicit_root:
        env_wf_dir = (os.environ.get("COLLIE_WF_WORKFLOWS_DIR") or "").strip()
        if env_wf_dir:
            resolved_wf_dir = Path(env_wf_dir).expanduser().resolve()
            wf_dir_source = "env"
        else:
            resolved_wf_dir = resolved_collie / "workflows"
            wf_dir_source = "default"
    else:
        resolved_wf_dir = resolved_collie / "workflows"
        wf_dir_source = "sandbox"

    if state_dir is not None:
        resolved_state_dir = state_dir.expanduser().resolve()
    elif not explicit_root:
        env_state_dir = (os.environ.get("COLLIE_WF_STATE_DIR") or "").strip()
        if env_state_dir:
            resolved_state_dir = Path(env_state_dir).expanduser().resolve()
        else:
            resolved_state_dir = resolved_collie / "workflow-runner"
    else:
        resolved_state_dir = resolved_collie / "workflow-runner"

    return RuntimePaths(
        home=resolved_home,
        collie_dir=resolved_collie,
        workflows_dir=resolved_wf_dir,
        state_dir=resolved_state_dir,
        config_file=resolved_state_dir / "config.json",
        db_path=resolved_state_dir / "state.db",
        runs_dir=resolved_state_dir / "runs",
        log_file=resolved_state_dir / "runner.log",
        cli_bin=resolved_home / ".local" / "bin" / "collie-wf",
        workflows_dir_source=wf_dir_source,
    )


def ensure_runtime_dirs(paths: RuntimePaths) -> None:
    paths.state_dir.mkdir(parents=True, exist_ok=True)
    paths.runs_dir.mkdir(parents=True, exist_ok=True)
    paths.drafts_dir.mkdir(parents=True, exist_ok=True)
    paths.revisions_dir.mkdir(parents=True, exist_ok=True)
    paths.workflows_dir.mkdir(parents=True, exist_ok=True)
    for d in (paths.state_dir, paths.runs_dir, paths.drafts_dir, paths.revisions_dir):
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass
