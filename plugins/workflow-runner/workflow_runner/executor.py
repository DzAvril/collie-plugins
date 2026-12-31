"""Autonomous low-Token executors (`shell`, `http`, `agent`) and `WorkflowDispatcher`."""

from __future__ import annotations

import hashlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import shlex
import shutil
import signal
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Set, Tuple

from .config import RunnerConfig, load_config
from .engine import EngineConflictError, EngineError, WorkflowEngine
from .hook import find_suppress_router_wake_steps, notify_router
from .paths import RuntimePaths, resolve_paths
from .schema import (
    DEFAULT_HTTP_TIMEOUT_SEC,
    DEFAULT_SHELL_TIMEOUT_SEC,
    MUTATING_HTTP_METHODS,
    is_agent_step_type,
)

_MAX_HTTP_RESPONSE_BYTES = 4 * 1024 * 1024
_MAX_SHELL_OUTPUT_BYTES = 64 * 1024
_MAX_SHELL_STDERR_BYTES = 16 * 1024
_INTERNAL_EXECUTOR_NAMES = frozenset({"shell-executor", "http-executor"})

_SENSITIVE_HEADER_RE = re.compile(
    r"(?:^|[-_])(authorization|token|cookie|api[-_]?key|secret|password|passwd)(?:$|[-_])",
    re.I,
)
_SENSITIVE_QS_RE = re.compile(
    r"([?&](?:key|api_key|apikey|token|access_token|secret|password|auth)=)[^&\s#]+",
    re.I,
)
_SAFE_WORKER_SEG_RE = re.compile(r"[^a-z0-9_-]+")
_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.I)

_TERMINAL_WORKER_STATES = frozenset(
    {
        "stopped",
        "exited",
        "dead",
        "killed",
        "failed",
        "terminated",
        "offline",
        "hibernated",
        "done",
        "gone",
        "missing",
        "not_found",
        "not-found",
    }
)
_PROVISIONAL_STOP_STATES = frozenset({"stopped", "gone"})
_INACTIVE_PANE_TOKENS = frozenset({"", "-", "none", "null", "n/a", "(none)", "closed", "dead", "exited"})
_BLOCKED_WORKER_STATES = frozenset(
    {"blocked", "waiting_input", "needs_approval", "awaiting_confirmation"}
)
_WORKING_WORKER_STATES = frozenset(
    {"working", "running", "active", "starting", "busy", "online"}
)
_ALIVE_WORKER_STATES = _WORKING_WORKER_STATES | _BLOCKED_WORKER_STATES | frozenset({"idle"})

_HEADER_STATE_KV_RE = re.compile(
    r"^\s*(?:status|state)\s*[:=]\s*([A-Za-z0-9_-]+)(?:[ \t]*\(([^)\n]+)\))?",
    re.I | re.M,
)
_HEADER_STATE_QUAL_SPLIT_RE = re.compile(r"[\s,/|;]+")
_HEADER_CREATED_RE = re.compile(r"^\s*created\s*:\s*([^\n]+?)\s*$", re.I | re.M)
_HEADER_CREATED_BY_RE = re.compile(r"\s+by\s+\S.*$", re.I)
_HEADER_STATE_BRACKET_RE = re.compile(r"\[([A-Za-z0-9_-]+)\]", re.I)
_HEADER_FIELD_COL_SEP_RE = re.compile(r"[ \t]{2,}")
_HEADER_PROGRESS_LINE_RE = re.compile(r"^\s*progress\s*:\s*(.+?)\s*$", re.I | re.M)
_FOLLOWUP_ONLINE_RE = re.compile(r"^\s*follow-up\s*:\s*online\b", re.I | re.M)
_SCREEN_SECTION_HEADER_RE = re.compile(r"^\s*screen(?:\s*\([^)\n]*\))?\s*:\s*$", re.I)
_TASK_SECTION_HEADER_RE = re.compile(r"^\s*task\s*:\s*$", re.I)
_WORKER_NOT_FOUND_RE = re.compile(
    r"(?:collie\s+show:\s*nothing\s+found\b"
    r"|\bnothing\s+found\s+for\b"
    r"|\b(?:worker\s+not\s+found|no\s+such\s+worker|unknown\s+worker)\b"
    r"|^\s*(?:not\s+found|nothing\s+found)\s*$"
    r"|\bworker\b[^\n]*\b(?:does\s+not\s+exist|not\s+found)\b)",
    re.I | re.M,
)
_STOP_ALREADY_EXITED_RE = re.compile(
    r"(?:collie\s+(?:stop|show):\s*nothing\s+found\b"
    r"|\bnothing\s+found\s+for\b"
    r"|\b(?:worker\s+not\s+found|no\s+such\s+worker|unknown\s+worker)\b"
    r"|^\s*(?:not\s+found|nothing\s+found)\s*$"
    r"|\bworker\b[^\n]*\b(?:does\s+not\s+exist|not\s+found)\b)",
    re.I | re.M,
)
_STOP_SUPERSEDED_RE = re.compile(
    r"""(?:"superseded"\s*:\s*true|\bsuperseded\s*[:=]\s*true\b|\bsuperseded\b(?!\s*[:=]\s*false))""",
    re.I,
)
_STOP_TIMEOUT_OR_FAIL_RE = re.compile(
    r"\b(?:timed\s*out|timeout|deadline\s+exceeded|rollback|rolled\s+back|still\s+running"
    r"|failed\s+to\s+stop|could\s+not\s+stop|unable\s+to\s+stop)\b",
    re.I,
)
_STOP_NON_CONFIRMED_STATES = frozenset(
    {
        "superseded",
        "timeout",
        "timed_out",
        "stopping",
        "pending",
        "in_progress",
        "working",
        "running",
        "rollback",
        "rolled_back",
        "failed",
        "error",
    }
)
_LAST_ACTIVE_LINE_RE = re.compile(r"^\s*last\s+active\s*:.*$", re.I | re.M)
_LAST_ACTIVE_TS_RE = re.compile(r"^\s*last\s+active\s*:[ \t]*([^(\n]+?)(?:[ \t]*\([^)\n]*\))?[ \t]*$", re.I | re.M)
_LAST_ACTIVE_AGO_RE = re.compile(r"^\s*last\s+active\s*:[^\n]*?\(([^)\n]+?)\s+ago\)", re.I | re.M)
_AGO_PART_RE = re.compile(r"(\d+)\s*(d|h|m|s)(?![A-Za-z])", re.I)
_MMDD_HHMM_RE = re.compile(r"^(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$")

_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_DIVIDER_LINE_RE = re.compile(r"^\s*[─━═\-_=]{4,}\s*$")
_EMPTY_PROMPT_LINE_RE = re.compile(r"^\s*[❯›>]\s*$")
_CHROME_FOOTER_LINE_RE = re.compile(
    r"(?:shift\+tab\s+to\s+cycle|\?\s+for\s+shortcuts|←\s+for\s+agents"
    r"|^\s*[⏵▸▶]+\s*(?:bypass\s+permissions|accept\s+edits|plan\s+mode)"
    r"|^\s*[⎿└]?\s*Tip:\s+)",
    re.I,
)
_LEADING_SPINNER_RE = re.compile(
    r"^(\s*(?:[⎿└]\s*)?)[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠁⠂⠄⡀⢀⠠⠐⠈◐◓◑◒◴◷◶◵✽✻✶✳✢·•◦*⠋-⣿|/\\]+(?=\s)"
)
_INLINE_HINT_RE = re.compile(
    r"(?:[·•|]\s*)?(?:esc\s+to\s+interrupt|ctrl\+[a-z]\s+to\s+(?:interrupt|cancel|run\s+in\s+background))(?:\s*[·•|])?",
    re.I,
)
_ELAPSED_CLOCK_RE = re.compile(r"\b(?:\d{1,2}:)?\d{2}:\d{2}(?:\.\d+)?\b")
_ELAPSED_COMPOUND_RE = re.compile(
    r"\b(?:\d+\s*d\s*)?(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?\d+(?:\.\d+)?\s*s\b"
    r"|\b\d+\s*d\s+\d+\s*h\b"
    r"|\b\d+\s*h\s+\d+\s*m\b"
    r"|\b\d+\s*m\b",
    re.I,
)
_PAREN_SEP_CLEAN_RE = re.compile(r"\s*[·•|]\s*\)")
_MULTI_SPACE_RE = re.compile(r"[ \t]+")


@dataclass(frozen=True)
class CommandResult:
    returncode: int
    stdout: str = ""
    stderr: str = ""


CliRunner = Callable[[List[str], Optional[str], float], CommandResult]


class _HttpRedirectBlockedError(RuntimeError):
    def __init__(self, code: int, location: str):
        self.code = code
        self.location = location
        super().__init__(f"拒绝 HTTP 重定向响应 (HTTP {code})")


class _HttpNoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strictly refuse all HTTP redirects so credentials and SSRF probes cannot hop origins."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        raise _HttpRedirectBlockedError(int(code), str(newurl or ""))


def _reject_nan_constant(const: str) -> Any:
    raise ValueError(f"JSON 包含非有限数值常量: {const}")


def _default_cli_runner(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
    proc = subprocess.run(
        argv,
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=timeout_sec,
        check=False,
    )
    return CommandResult(
        returncode=int(proc.returncode),
        stdout=proc.stdout or "",
        stderr=proc.stderr or "",
    )


def resolve_collie_bin(paths: Optional[RuntimePaths] = None) -> str:
    env_bin = (os.environ.get("COLLIE_BIN") or "").strip()
    if env_bin:
        return env_bin
    if paths is not None:
        cand = paths.home / ".local" / "bin" / "collie"
        if cand.is_file():
            return str(cand)
    found = shutil.which("collie")
    return found or "collie"


def resolve_collie_wf_bin(paths: Optional[RuntimePaths] = None) -> str:
    env_bin = (os.environ.get("COLLIE_WF_BIN") or "").strip()
    if env_bin:
        return env_bin
    if paths is not None and paths.cli_bin.is_file():
        return str(paths.cli_bin)
    found = shutil.which("collie-wf")
    return found or "collie-wf"


def build_worker_name(
    run_id: str,
    step_id: str,
    generation: int,
    attempt: int,
    *,
    claim_nonce: Optional[str] = None,
) -> str:
    """Build worker name: `wf-<run_short>-<step_id>-g<gen>a<att>[-<nonce>]`.

    Passing a per-claim `claim_nonce` guarantees a globally non-reusable worker name across
    retries, reopens, and re-created runs, preventing self-inflicted stop-by-name rebind races.
    """
    raw_run = str(run_id or "").strip().lower()
    if raw_run.startswith("wf-"):
        raw_run = raw_run[3:]
    parts = [p for p in re.split(r"[^a-z0-9]+", raw_run) if p]
    if parts and len(parts[-1]) >= 4:
        run_short = parts[-1][:10]
    else:
        joined = "".join(parts)
        run_short = joined[-8:] if joined else "run"

    clean_step = _SAFE_WORKER_SEG_RE.sub("-", str(step_id or "step").strip().lower()).strip("-_") or "step"
    nonce_part = ""
    if claim_nonce:
        clean_nonce = re.sub(r"[^a-z0-9]+", "", str(claim_nonce).strip().lower())[:8]
        if clean_nonce:
            nonce_part = f"-{clean_nonce}"
    suffix = f"-g{max(0, int(generation))}a{max(1, int(attempt))}{nonce_part}"
    max_step_len = max(8, 48 - len(f"wf-{run_short}-") - len(suffix))
    clean_step = clean_step[:max_step_len].rstrip("-_") or "step"
    return f"wf-{run_short}-{clean_step}{suffix}"


def redact_headers(headers: Mapping[str, Any]) -> Dict[str, str]:
    """Redact sensitive auth/token/cookie/api-key headers before logging or persisting."""
    out: Dict[str, str] = {}
    for k, v in headers.items():
        ks = str(k)
        if _SENSITIVE_HEADER_RE.search(ks):
            out[ks] = "***REDACTED***"
        else:
            out[ks] = str(v)
    return out


def redact_url(url: str) -> str:
    """Redact sensitive query parameters and userinfo from a URL for safe logging."""
    s = _SENSITIVE_QS_RE.sub(r"\1***REDACTED***", str(url or ""))
    try:
        parsed = urllib.parse.urlsplit(s)
        if parsed.username is not None or parsed.password is not None:
            host = parsed.hostname or ""
            if ":" in host and not host.startswith("["):
                host = f"[{host}]"
            netloc = f"***@{host}" + (f":{parsed.port}" if parsed.port else "")
            s = urllib.parse.urlunsplit((parsed.scheme, netloc, parsed.path, parsed.query, parsed.fragment))
    except Exception:
        pass
    return s


def parse_stdout_json(stdout: str) -> Any:
    """Parse JSON from shell stdout (full text, last non-empty line, fenced JSON block, or trailing JSON)."""
    text = (stdout or "").strip()
    if not text:
        raise ValueError("stdout 为空，无法解析 JSON")

    # 1. Whole stdout
    try:
        return json.loads(text, parse_constant=_reject_nan_constant)
    except ValueError:
        pass

    # 2. Last non-empty line
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if lines:
        try:
            return json.loads(lines[-1], parse_constant=_reject_nan_constant)
        except ValueError:
            pass

    # 3. Last fenced ```json ... ``` block
    fenced = _FENCED_JSON_RE.findall(text)
    for block in reversed(fenced):
        cand = block.strip()
        if not cand:
            continue
        try:
            return json.loads(cand, parse_constant=_reject_nan_constant)
        except ValueError:
            continue

    # 4. Trailing JSON object/array starting at last '{' or '[' line
    for idx in range(len(lines) - 1, -1, -1):
        if lines[idx].startswith(("{", "[")):
            tail = "\n".join(lines[idx:])
            try:
                return json.loads(tail, parse_constant=_reject_nan_constant)
            except ValueError:
                continue

    raise ValueError("无法从 stdout 解析合法 JSON")


class _LocalExecCancelledError(RuntimeError):
    """Raised when a local shell/HTTP step is cancelled at the launch/connect boundary."""


def _pgid_has_alive_members(pgid: int) -> bool:
    """Return True if any process still belongs to POSIX process group `pgid`."""
    if pgid <= 0:
        return False
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def _terminate_process_group(proc: subprocess.Popen[Any], grace_sec: float = 0.5) -> bool:
    """Terminate an entire `start_new_session=True` process group and confirm all members exit.

    Unlike checking only `proc.poll()` / `proc.wait()`, this keeps signalling and polling the
    process group even after the session leader exits so backgrounded child jobs in the same
    PGID cannot survive cancellation or timeout.
    """
    pgid = int(proc.pid)
    # Reap leader if it already exited so zombies do not falsely appear as live PGID members.
    proc.poll()
    if proc.returncode is not None and not _pgid_has_alive_members(pgid):
        return True

    try:
        os.killpg(pgid, signal.SIGTERM)
    except ProcessLookupError:
        if proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass
    except (PermissionError, OSError):
        if proc.poll() is None:
            try:
                proc.terminate()
            except OSError:
                pass

    grace_deadline = time.monotonic() + max(0.05, float(grace_sec))
    while True:
        proc.poll()
        if proc.returncode is not None and not _pgid_has_alive_members(pgid):
            return True
        remaining = grace_deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.02, remaining))

    try:
        os.killpg(pgid, signal.SIGKILL)
    except ProcessLookupError:
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
    except (PermissionError, OSError):
        if proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass

    kill_deadline = time.monotonic() + 1.0
    while True:
        proc.poll()
        if proc.returncode is not None and not _pgid_has_alive_members(pgid):
            return True
        remaining = kill_deadline - time.monotonic()
        if remaining <= 0:
            break
        time.sleep(min(0.02, remaining))

    proc.poll()
    return proc.returncode is not None and not _pgid_has_alive_members(pgid)


@dataclass
class StepExecOutcome:
    ok: bool
    output: Any = None
    summary: str = ""
    error: str = ""
    exit_code: Optional[int] = None
    timed_out: bool = False
    process_group_cleared: bool = True
    pgid: Optional[int] = None


_PLUGIN_INTERNAL_ENV_KEYS = (
    "COLLIE_PLUGIN_ID",
    "COLLIE_PLUGIN_DIR",
    "COLLIE_CONFIG_FILE",
)

_NODE_VERSION_RE = re.compile(
    r"^(?:node-)?v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-(alpha|beta|rc|nightly|pre|test)(?:[0-9A-Za-z.-]*)?)?(?:-[A-Za-z0-9_.-]+)?$",
    re.IGNORECASE,
)


def _default_system_path() -> str:
    """Return the OS default executable search path used when PATH is unset."""
    try:
        cs_path = os.confstr("CS_PATH")
        if isinstance(cs_path, str) and cs_path:
            return cs_path
    except (AttributeError, ValueError, OSError):
        pass
    return os.defpath or "/usr/bin:/bin"


def _node_version_sort_key(bin_dir: Path) -> Tuple[int, Tuple[int, int, int], int, str]:
    """Numeric semver sort key for Node installation dirs (highest stable version first)."""
    name = bin_dir.parent.name
    m = _NODE_VERSION_RE.match(name)
    if not m:
        return (0, (0, 0, 0), 0, name)
    major = int(m.group(1))
    minor = int(m.group(2) or 0)
    patch = int(m.group(3) or 0)
    is_stable = 0 if m.group(4) else 1
    return (1, (major, minor, patch), is_stable, name)


def build_shell_env(
    base_env: Optional[Mapping[str, str]] = None,
    *,
    home: Optional[Path] = None,
) -> Dict[str, str]:
    """Augment non-interactive subprocess PATH with existing host toolchain bin dirs.

    Preserves existing PATH entries verbatim (including whitespace and empty CWD entries)
    and their order, preserves default OS search order when PATH is unset, appends only
    existing directories not yet present, deduplicates cleanly, strips workflow-runner
    plugin-host identity vars when inheriting daemon os.environ, and never raises if a
    candidate directory is absent.
    """
    env = dict(os.environ if base_env is None else base_env)
    # Strip workflow-runner self-isolation / plugin-host vars so user shell steps
    # (e.g. pytest / sub-CLI) can never accidentally leak back into live state.db or workflows_dir.
    for key in list(env.keys()):
        if key.startswith("COLLIE_WF_"):
            env.pop(key, None)
    if base_env is None:
        for key in _PLUGIN_INTERNAL_ENV_KEYS:
            env.pop(key, None)

    if home is not None:
        home_dir = home.expanduser()
    elif env.get("HOME"):
        home_dir = Path(env["HOME"]).expanduser()
    else:
        home_dir = Path.home().expanduser()

    existing_raw = env["PATH"] if "PATH" in env else _default_system_path()
    parts: List[str] = []
    seen: Set[str] = set()
    for entry in existing_raw.split(os.pathsep):
        if entry not in seen:
            seen.add(entry)
            parts.append(entry)

    candidates: List[Path] = [
        home_dir / ".local" / "bin",
        home_dir / ".local" / "share" / "go-toolchain" / "go" / "bin",
        Path("/usr/local/go/bin"),
        home_dir / "go" / "bin",
        home_dir / ".cargo" / "bin",
        home_dir / ".bun" / "bin",
        home_dir / ".deno" / "bin",
        home_dir / ".pyenv" / "shims",
    ]

    for glob_base in (
        home_dir / ".local" / "lib" / "nodejs",
        home_dir / ".nvm" / "versions" / "node",
    ):
        try:
            if glob_base.is_dir():
                version_bins = sorted(
                    (child / "bin" for child in glob_base.iterdir() if (child / "bin").is_dir()),
                    key=_node_version_sort_key,
                    reverse=True,
                )
                candidates.extend(version_bins)
        except OSError:
            pass

    candidates.extend([Path("/usr/local/bin"), Path("/usr/bin"), Path("/bin")])

    for cand in candidates:
        try:
            if not cand.is_dir():
                continue
            cand_str = str(cand)
        except OSError:
            continue
        if cand_str not in seen:
            seen.add(cand_str)
            parts.append(cand_str)

    env["PATH"] = os.pathsep.join(parts)
    return env


def execute_shell_step(
    *,
    argv: Optional[Sequence[str]] = None,
    command: Optional[str] = None,
    cwd: Optional[str] = None,
    timeout_sec: Optional[int] = None,
    parse_json: bool = False,
    allow_exit_codes: Sequence[int] = (0,),
    artifact_dir: Path,
    env: Optional[Mapping[str, str]] = None,
    on_spawn: Optional[Callable[[subprocess.Popen[Any]], None]] = None,
    on_exit: Optional[Callable[[], None]] = None,
    launch_guard: Optional[
        Callable[[Callable[[], subprocess.Popen[bytes]]], Optional[subprocess.Popen[bytes]]]
    ] = None,
) -> StepExecOutcome:
    """Execute a deterministic zero-Token shell step and persist stdout/stderr logs."""
    artifact_dir.mkdir(parents=True, exist_ok=True)
    eff_timeout = float(timeout_sec) if timeout_sec and timeout_sec > 0 else float(DEFAULT_SHELL_TIMEOUT_SEC)
    allowed = set(int(c) for c in (allow_exit_codes or (0,)))

    if argv is not None:
        popen_target: Any = [str(a) for a in argv]
        use_shell = False
    elif command is not None:
        popen_target = str(command)
        use_shell = True
    else:
        return StepExecOutcome(ok=False, error="Shell 步骤缺少 argv 或 command")

    run_cwd: Optional[str] = None
    if cwd:
        expanded = Path(cwd).expanduser()
        if not expanded.is_dir():
            return StepExecOutcome(ok=False, error=f"Shell 工作目录不存在: {cwd}")
        run_cwd = str(expanded)

    stdout_log = artifact_dir / "stdout.log"
    stderr_log = artifact_dir / "stderr.log"
    sub_env = build_shell_env(env)

    def _spawn() -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            popen_target,
            shell=use_shell,
            cwd=run_cwd,
            env=sub_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            start_new_session=True,
        )

    proc: Optional[subprocess.Popen[bytes]] = None
    timed_out = False
    pg_cleared = True
    try:
        if launch_guard is not None:
            proc = launch_guard(_spawn)
            if proc is None:
                return StepExecOutcome(ok=False, error="Shell 步骤在启动前已取消")
        else:
            proc = _spawn()
        if on_spawn is not None:
            on_spawn(proc)
        try:
            raw_out, raw_err = proc.communicate(timeout=eff_timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            pg_cleared = _terminate_process_group(proc)
            try:
                raw_out, raw_err = proc.communicate(timeout=1.0)
            except subprocess.TimeoutExpired:
                raw_out, raw_err = b"", b""
    except OSError as exc:
        return StepExecOutcome(ok=False, error=f"启动 Shell 子进程失败: {exc}")
    finally:
        if on_exit is not None:
            on_exit()

    stdout_text = (raw_out or b"").decode("utf-8", errors="replace")
    stderr_text = (raw_err or b"").decode("utf-8", errors="replace")
    try:
        stdout_log.write_text(stdout_text, encoding="utf-8")
        stderr_log.write_text(stderr_text, encoding="utf-8")
    except OSError:
        pass

    rc = int(proc.returncode) if proc is not None and proc.returncode is not None else -1
    if timed_out:
        pg_note = "已终止进程组" if pg_cleared else "进程组仍在清理中"
        return StepExecOutcome(
            ok=False,
            exit_code=rc,
            timed_out=True,
            process_group_cleared=bool(pg_cleared),
            pgid=int(proc.pid) if proc is not None else None,
            error=f"Shell 执行超时 ({int(eff_timeout)}s)，{pg_note}",
        )

    if rc not in allowed:
        err_tail = (stderr_text.strip() or stdout_text.strip())[-500:]
        detail = f": {err_tail}" if err_tail else ""
        return StepExecOutcome(
            ok=False,
            exit_code=rc,
            error=f"Shell 退出码 {rc} 不在允许列表 {sorted(allowed)} 中{detail}",
        )

    if parse_json:
        try:
            parsed = parse_stdout_json(stdout_text)
        except ValueError as exc:
            return StepExecOutcome(
                ok=False,
                exit_code=rc,
                error=f"parse_json=true 但 stdout JSON 解析失败: {exc}",
            )
        return StepExecOutcome(
            ok=True,
            output=parsed,
            exit_code=rc,
            summary=f"shell exit={rc} (JSON)",
        )

    out_obj = {
        "exit_code": rc,
        "stdout": stdout_text[:_MAX_SHELL_OUTPUT_BYTES],
        "stderr": stderr_text[:_MAX_SHELL_STDERR_BYTES],
    }
    return StepExecOutcome(
        ok=True,
        output=out_obj,
        exit_code=rc,
        summary=f"shell exit={rc}",
    )


_ALWAYS_BLOCKED_HTTP_NETS = (
    ipaddress.ip_network("169.254.0.0/16"),   # IPv4 link-local & cloud metadata (169.254.169.254)
    ipaddress.ip_network("fe80::/10"),        # IPv6 link-local
    ipaddress.ip_network("fd00:ec2::254/128"),# AWS IMDSv2 IPv6 metadata
    ipaddress.ip_network("0.0.0.0/8"),        # Unspecified IPv4
    ipaddress.ip_network("::/128"),           # Unspecified IPv6
)


class _HttpTargetBlockedError(RuntimeError):
    """Raised when an HTTP step URL violates loopback-only, allowlist, or metadata/link-local policy."""


def _unwrap_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> ipaddress.IPv4Address | ipaddress.IPv6Address:
    if isinstance(ip_obj, ipaddress.IPv6Address) and ip_obj.ipv4_mapped is not None:
        return ip_obj.ipv4_mapped
    return ip_obj


def _is_always_blocked_ip(ip_obj: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    unwrapped = _unwrap_ip(ip_obj)
    if unwrapped.is_multicast or unwrapped.is_unspecified or unwrapped.is_link_local:
        return True
    return any(unwrapped in net for net in _ALWAYS_BLOCKED_HTTP_NETS)


def _match_http_allowlist(
    host: str,
    resolved_ips: Sequence[ipaddress.IPv4Address | ipaddress.IPv6Address],
    http_allowlist: Sequence[str],
) -> bool:
    if not http_allowlist:
        return False
    norm_host = host.strip().lower().strip("[]").rstrip(".")
    host_allowed = False
    allowed_nets: List[ipaddress.IPv4Network | ipaddress.IPv6Network] = []
    allowed_ips: List[ipaddress.IPv4Address | ipaddress.IPv6Address] = []

    for raw_entry in http_allowlist:
        entry = str(raw_entry or "").strip().lower().strip("[]")
        if not entry or entry in ("*", "*.*", "0.0.0.0/0", "::/0"):
            continue
        if "/" in entry:
            try:
                net = ipaddress.ip_network(entry, strict=False)
                if net.prefixlen > 0:
                    allowed_nets.append(net)
            except ValueError:
                continue
            continue
        try:
            allowed_ips.append(_unwrap_ip(ipaddress.ip_address(entry)))
            continue
        except ValueError:
            pass
        if entry.startswith("*."):
            suffix = entry[2:].rstrip(".")
            if suffix and norm_host != suffix and norm_host.endswith("." + suffix):
                host_allowed = True
        elif norm_host == entry.rstrip("."):
            host_allowed = True

    if host_allowed:
        return True
    if not resolved_ips:
        return False
    for ip_obj in resolved_ips:
        unwrapped = _unwrap_ip(ip_obj)
        if any(unwrapped == aip for aip in allowed_ips):
            continue
        if any(unwrapped in net for net in allowed_nets):
            continue
        return False
    return True


def validate_http_target(
    url: str,
    *,
    http_allowlist: Sequence[str] = (),
    resolver: Optional[Callable[..., Any]] = None,
) -> Dict[str, Any]:
    """Resolve and validate an HTTP(S) target against loopback-only default, metadata blocks, and opt-in allowlist.

    Returns `{host, port, scheme, resolved_ips, is_loopback}`.
    Raises `_HttpTargetBlockedError` if any resolved IP is link-local/cloud metadata, or non-loopback
    without an explicit `http_allowlist` match.
    """
    parsed = urllib.parse.urlsplit(str(url or "").strip())
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.netloc:
        raise _HttpTargetBlockedError(f"非法 HTTP URL: {redact_url(url)!r}")
    host = (parsed.hostname or "").strip().lower().strip("[]")
    if not host:
        raise _HttpTargetBlockedError(f"HTTP URL 缺少有效主机名: {redact_url(url)!r}")
    try:
        port = parsed.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise _HttpTargetBlockedError(f"HTTP URL 端口非法: {exc}") from exc

    resolved_ips: List[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    try:
        direct_ip = _unwrap_ip(ipaddress.ip_address(host))
        resolved_ips.append(direct_ip)
    except ValueError:
        resolve_fn = resolver or socket.getaddrinfo
        try:
            infos = resolve_fn(host, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise _HttpTargetBlockedError(f"HTTP 目标域名解析失败 ({host}): {exc}") from exc
        seen_ips: Set[str] = set()
        for info in infos:
            sockaddr = info[4]
            if not sockaddr:
                continue
            raw_ip = str(sockaddr[0]).split("%", 1)[0]
            try:
                ip_obj = _unwrap_ip(ipaddress.ip_address(raw_ip))
            except ValueError:
                continue
            ip_s = str(ip_obj)
            if ip_s not in seen_ips:
                seen_ips.add(ip_s)
                resolved_ips.append(ip_obj)
        if not resolved_ips:
            raise _HttpTargetBlockedError(f"HTTP 目标域名未解析出有效 IP 地址: {host}")

    # 1. Permanently block link-local / cloud metadata / unspecified / multicast IPs
    for ip_obj in resolved_ips:
        if _is_always_blocked_ip(ip_obj):
            raise _HttpTargetBlockedError(
                f"安全策略拦截：禁止访问 link-local / 云元数据或保留地址 ({host} -> {ip_obj})"
            )

    # 2. Check whether ALL resolved IPs are strictly loopback
    all_loopback = all(_unwrap_ip(ip_obj).is_loopback for ip_obj in resolved_ips)
    if not all_loopback:
        if not _match_http_allowlist(host, resolved_ips, http_allowlist):
            ips_str = ", ".join(str(ip) for ip in resolved_ips)
            raise _HttpTargetBlockedError(
                f"安全策略拦截：默认仅允许 loopback (127.0.0.1 / ::1 / localhost) HTTP 目标，"
                f"已拒绝非回环目标 {host} ({ips_str})；如需放行请在 config.json 显式配置 http_allowlist 且声明 safety: external_send"
            )

    return {
        "scheme": scheme,
        "host": host,
        "port": int(port),
        "resolved_ips": [str(ip) for ip in resolved_ips],
        "is_loopback": all_loopback,
    }


def _is_loopback_url(url: str) -> bool:
    try:
        host = (urllib.parse.urlsplit(url).hostname or "").strip().lower().strip("[]")
        if host == "localhost":
            return True
        return bool(_unwrap_ip(ipaddress.ip_address(host)).is_loopback)
    except ValueError:
        return False


def execute_http_step(
    *,
    method: str,
    url: str,
    headers: Optional[Mapping[str, str]] = None,
    body: Any = None,
    expect_status: Sequence[int] = (200,),
    parse_json: bool = True,
    timeout_sec: Optional[int] = None,
    artifact_dir: Path,
    before_connect: Optional[Callable[[Any], None]] = None,
    before_send: Optional[Callable[[Any, bool], None]] = None,
    http_allowlist: Sequence[str] = (),
    step_safety: Optional[str] = None,
    enforce_safety: bool = False,
    resolver: Optional[Callable[..., Any]] = None,
) -> StepExecOutcome:
    """Execute a zero-Token HTTP step with loopback-default egress control, DNS-rebinding pinning, no-redirect, and header redaction."""
    artifact_dir.mkdir(parents=True, exist_ok=True)
    eff_timeout = float(timeout_sec) if timeout_sec and timeout_sec > 0 else float(DEFAULT_HTTP_TIMEOUT_SEC)
    allowed_codes = set(int(c) for c in (expect_status or (200,)))
    norm_method = str(method or "GET").strip().upper()
    norm_safety = str(step_safety or "read_only").strip().lower()

    parsed_url = urllib.parse.urlsplit(str(url or "").strip())
    if parsed_url.scheme.lower() not in ("http", "https") or not parsed_url.netloc:
        return StepExecOutcome(ok=False, error=f"非法 HTTP URL: {redact_url(url)!r}")

    # Pre-validate target IP policy & safety contract before constructing connection
    try:
        target_info = validate_http_target(url, http_allowlist=http_allowlist, resolver=resolver)
    except _HttpTargetBlockedError as exc:
        return StepExecOutcome(ok=False, error=str(exc))

    if enforce_safety:
        if not target_info["is_loopback"] and norm_safety != "external_send":
            return StepExecOutcome(
                ok=False,
                error=(
                    f"安全门控拦截：非回环 HTTP 目标 ({target_info['host']}) 必须声明 safety: external_send"
                    f"（当前为 {norm_safety!r}）"
                ),
            )
        if norm_method in MUTATING_HTTP_METHODS and norm_safety != "external_send":
            return StepExecOutcome(
                ok=False,
                error=(
                    f"安全门控拦截：非幂等写 HTTP 请求 ({norm_method}) 必须声明 safety: external_send"
                    f"（当前为 {norm_safety!r}）"
                ),
            )

    req_headers: Dict[str, str] = {str(k): str(v) for k, v in (headers or {}).items()}
    data_bytes: Optional[bytes] = None
    if body is not None:
        if isinstance(body, (dict, list)):
            data_bytes = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")
            if not any(k.lower() == "content-type" for k in req_headers):
                req_headers["Content-Type"] = "application/json; charset=utf-8"
        elif isinstance(body, str):
            data_bytes = body.encode("utf-8")
        else:
            data_bytes = json.dumps(body, ensure_ascii=False, allow_nan=False).encode("utf-8")

    _connect_cb = before_connect
    _send_cb = before_send
    _allowlist_copy = tuple(http_allowlist)
    _resolver_fn = resolver
    _enforce_safety = bool(enforce_safety)

    def _resolve_pinned_ips(conn_self: http.client.HTTPConnection, scheme: str) -> List[str]:
        raw_host = str(conn_self.host or "").strip()
        url_host = f"[{raw_host}]" if ":" in raw_host and not raw_host.startswith("[") else raw_host
        probe_url = f"{scheme}://{url_host}:{conn_self.port}/"
        resolved = validate_http_target(probe_url, http_allowlist=_allowlist_copy, resolver=_resolver_fn)
        if _enforce_safety and not resolved["is_loopback"] and norm_safety != "external_send":
            raise _HttpTargetBlockedError(
                f"安全门控拦截：非回环 HTTP 目标 ({resolved['host']}) 必须声明 safety: external_send"
            )
        return [str(ip) for ip in resolved["resolved_ips"]]

    def _connect_pinned(
        conn_self: http.client.HTTPConnection,
        pinned_ips: Sequence[str],
        connect_fn: Callable[[], None],
    ) -> None:
        orig_host = conn_self.host
        last_exc: Optional[OSError] = None
        try:
            for pinned_ip in pinned_ips:
                conn_self.host = pinned_ip
                try:
                    connect_fn()
                    return
                except OSError as exc:
                    last_exc = exc
                    if getattr(conn_self, "sock", None) is not None:
                        try:
                            conn_self.sock.close()
                        except OSError:
                            pass
                        conn_self.sock = None
            if last_exc is not None:
                raise last_exc
        finally:
            conn_self.host = orig_host

    class _GuardedHTTPConnection(http.client.HTTPConnection):
        def connect(self) -> None:
            self._send_boundary_crossed = False
            if _connect_cb is not None:
                _connect_cb(self)
            pinned_ips = _resolve_pinned_ips(self, "http")
            _connect_pinned(self, pinned_ips, lambda: super(_GuardedHTTPConnection, self).connect())
            if _send_cb is not None:
                _send_cb(self, False)

        def send(self, data: Any) -> None:
            if not getattr(self, "_send_boundary_crossed", False):
                if _send_cb is not None:
                    _send_cb(self, True)
                self._send_boundary_crossed = True
            super().send(data)

    class _GuardedHTTPSConnection(http.client.HTTPSConnection):
        def connect(self) -> None:
            self._send_boundary_crossed = False
            if _connect_cb is not None:
                _connect_cb(self)
            orig_host = self.host
            pinned_ips = _resolve_pinned_ips(self, "https")
            _connect_pinned(self, pinned_ips, lambda: http.client.HTTPConnection.connect(self))
            server_hostname = self._tunnel_host if getattr(self, "_tunnel_host", None) else orig_host
            self.sock = self._context.wrap_socket(self.sock, server_hostname=server_hostname)
            if _send_cb is not None:
                _send_cb(self, False)

        def send(self, data: Any) -> None:
            if not getattr(self, "_send_boundary_crossed", False):
                if _send_cb is not None:
                    _send_cb(self, True)
                self._send_boundary_crossed = True
            super().send(data)

    class _GuardedHTTPHandler(urllib.request.HTTPHandler):
        def http_open(self, req_obj: Any) -> Any:
            return self.do_open(_GuardedHTTPConnection, req_obj)

    class _GuardedHTTPSHandler(urllib.request.HTTPSHandler):
        def https_open(self, req_obj: Any) -> Any:
            return self.do_open(_GuardedHTTPSConnection, req_obj, context=self._context)

    # Strictly bypass ambient proxy env vars so HTTP_PROXY cannot route around loopback/allowlist pinning.
    handlers: List[Any] = [
        urllib.request.ProxyHandler({}),
        _HttpNoRedirectHandler(),
        _GuardedHTTPHandler(),
        _GuardedHTTPSHandler(),
    ]
    opener = urllib.request.build_opener(*handlers)

    req = urllib.request.Request(
        url=str(url).strip(),
        data=data_bytes,
        headers=req_headers,
        method=norm_method,
    )

    safe_url = redact_url(url)
    redacted_req_hdrs = redact_headers(req_headers)
    status_code: Optional[int] = None
    resp_headers: Dict[str, str] = {}
    resp_bytes = b""
    req_err: Optional[str] = None

    try:
        with opener.open(req, timeout=eff_timeout) as resp:
            status_code = int(resp.status)
            resp_headers = {k: v for k, v in resp.headers.items()}
            resp_bytes = resp.read(_MAX_HTTP_RESPONSE_BYTES + 1)[:_MAX_HTTP_RESPONSE_BYTES]
    except _LocalExecCancelledError as exc:
        return StepExecOutcome(ok=False, error=str(exc))
    except _HttpTargetBlockedError as exc:
        return StepExecOutcome(ok=False, error=str(exc))
    except _HttpRedirectBlockedError as exc:
        req_err = str(exc)
    except urllib.error.HTTPError as exc:
        status_code = int(exc.code)
        resp_headers = {k: v for k, v in exc.headers.items()} if exc.headers else {}
        try:
            resp_bytes = exc.read(_MAX_HTTP_RESPONSE_BYTES + 1)[:_MAX_HTTP_RESPONSE_BYTES] if exc.fp else b""
        except Exception:
            resp_bytes = b""
    except Exception as exc:
        req_err = f"HTTP 请求失败: {exc}"

    redacted_resp_hdrs = redact_headers(resp_headers)
    body_text = resp_bytes.decode("utf-8", errors="replace")

    log_doc = {
        "method": req.get_method(),
        "url": safe_url,
        "request_headers": redacted_req_hdrs,
        "status": status_code,
        "response_headers": redacted_resp_hdrs,
        "error": req_err,
        "response_preview": body_text[:4096],
    }
    try:
        (artifact_dir / "http.log").write_text(
            json.dumps(log_doc, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    except OSError:
        pass

    if req_err is not None:
        return StepExecOutcome(ok=False, error=req_err)

    if status_code not in allowed_codes:
        return StepExecOutcome(
            ok=False,
            error=f"HTTP 状态码 {status_code} 不在期望列表 {sorted(allowed_codes)} 中: {body_text[:400]}",
        )

    if parse_json:
        try:
            parsed = json.loads(body_text, parse_constant=_reject_nan_constant)
        except ValueError as exc:
            return StepExecOutcome(
                ok=False,
                error=f"HTTP parse_json=true 但响应 JSON 解析失败: {exc}",
            )
        return StepExecOutcome(
            ok=True,
            output=parsed,
            summary=f"HTTP {status_code} (JSON)",
        )

    return StepExecOutcome(
        ok=True,
        output={
            "status": status_code,
            "headers": redacted_resp_hdrs,
            "body": body_text[:_MAX_SHELL_OUTPUT_BYTES],
        },
        summary=f"HTTP {status_code}",
    )


def build_agent_settlement_prompt(
    *,
    rendered_prompt: str,
    run_id: str,
    step_id: str,
    claim_id: str,
    artifact_path: str,
    output_schema: Optional[Mapping[str, Any]] = None,
    collie_wf_bin: str = "collie-wf",
) -> str:
    """Append the unified autonomous self-settlement protocol to a rendered agent step prompt."""
    output_file = str(Path(artifact_path) / "output.json")
    lines = [
        rendered_prompt.rstrip(),
        "",
        "---",
        "【Workflow Runner 自治自结算协议（必须严格执行）】",
        f"- Run ID: `{run_id}` · Step ID: `{step_id}`",
        f"- 步骤产物目录: `{artifact_path}`",
        f"- 结构化输出路径: `{output_file}`",
    ]
    if output_schema:
        schema_json = json.dumps(output_schema, ensure_ascii=False, indent=2)
        lines.extend(
            [
                "- `output.json` 必须严格符合以下 `output_schema`：",
                "```json",
                schema_json,
                "```",
            ]
        )
    wf_cmd = shlex.quote(collie_wf_bin)
    lines.extend(
        [
            f"- 完成后请先将结果写入 `{output_file}`，然后立即运行以下自结算命令（切勿遗漏 `--claim-id`）：",
            f"  `{wf_cmd} step-done {shlex.quote(run_id)} {shlex.quote(step_id)} --claim-id {shlex.quote(claim_id)} --summary \"<一句话结论>\"`",
            "- 若本步骤无法完成或发生阻塞错误，请立即运行失败结算命令：",
            f"  `{wf_cmd} step-fail {shlex.quote(run_id)} {shlex.quote(step_id)} --claim-id {shlex.quote(claim_id)} --error \"<失败原因>\"`",
            "- 【严格静默红线（覆盖通用 Worker 协作尾注）】：本 Worker 由 Workflow Dispatcher 自治拉起（`--oneshot --no-turn-end-wake`），属于工作流中间执行步骤；**严禁调用 `collie report` 或 `collie report --done` 唤醒 Router**。完成 `output.json` 写入并执行上述 `collie-wf step-done`（或 `step-fail`）后直接正常结束即可，后续推进与门禁/终态通知由 Workflow Dispatcher 统一接管。",
        ]
    )
    return "\n".join(lines) + "\n"


_SPAWN_CAPS_CACHE: Dict[Tuple[str, int, int, int], Dict[str, bool]] = {}
_SPAWN_CAPS_LOCK = threading.Lock()
_UNKNOWN_SPAWN_FLAG_RE = re.compile(
    r"(?:flag provided but not defined|unknown flag|unrecognized option)[^\n]*?(oneshot|no-turn-end-wake)",
    re.I,
)


def probe_collie_spawn_capabilities(collie_bin: str) -> Dict[str, bool]:
    """Detect whether the installed `collie spawn` supports `--oneshot` and `--no-turn-end-wake`.

    Caches per resolved binary identity `(path, st_dev, st_ino, st_mtime_ns)` so `collie spawn --help`
    is inspected at most once per installed Collie build.
    """
    raw = str(collie_bin or "").strip()
    if not raw:
        return {"probed": False, "oneshot": True, "no_turn_end_wake": True}
    resolved: Optional[str] = None
    if os.path.sep in raw or (os.path.altsep and os.path.altsep in raw):
        p = Path(raw).expanduser()
        if p.is_file() and os.access(p, os.X_OK):
            resolved = str(p.resolve())
    else:
        found = shutil.which(raw)
        if found:
            resolved = str(Path(found).resolve())
    if not resolved:
        return {"probed": False, "oneshot": True, "no_turn_end_wake": True}

    try:
        st = os.stat(resolved)
        cache_key = (resolved, int(st.st_dev), int(st.st_ino), int(st.st_mtime_ns))
    except OSError:
        return {"probed": False, "oneshot": True, "no_turn_end_wake": True}

    with _SPAWN_CAPS_LOCK:
        cached = _SPAWN_CAPS_CACHE.get(cache_key)
        if cached is not None:
            return dict(cached)

    try:
        proc = subprocess.run(
            [resolved, "spawn", "--help"],
            capture_output=True,
            text=True,
            timeout=5.0,
            check=False,
        )
        help_text = f"{proc.stdout or ''}\n{proc.stderr or ''}"
        has_oneshot = bool(re.search(r"(?:^|[\s,])--?oneshot(?:\b|$)", help_text, re.M))
        has_no_wake = bool(re.search(r"(?:^|[\s,])--?no-turn-end-wake(?:\b|$)", help_text, re.M))
        caps = {
            "probed": True,
            "oneshot": has_oneshot,
            "no_turn_end_wake": has_no_wake,
        }
    except (OSError, subprocess.SubprocessError):
        caps = {"probed": False, "oneshot": True, "no_turn_end_wake": True}

    with _SPAWN_CAPS_LOCK:
        _SPAWN_CAPS_CACHE[cache_key] = dict(caps)
    return caps


def build_collie_spawn_argv(
    *,
    collie_bin: str,
    worker_name: str,
    worker_kind: Optional[str] = None,
    model: Optional[str] = None,
    effort: Optional[str] = None,
    cwd: Optional[str] = None,
    machine: Optional[str] = None,
    topic: Optional[str] = None,
    oneshot: bool = True,
    no_turn_end_wake: bool = True,
) -> List[str]:
    """Construct `collie spawn` CLI arguments with optional `--oneshot` / `--no-turn-end-wake` flags."""
    argv: List[str] = [collie_bin, "spawn", "--name", worker_name]
    if worker_kind and str(worker_kind).strip():
        argv.extend(["--kind", str(worker_kind).strip()])
    if model and str(model).strip():
        argv.extend(["--model", str(model).strip()])
    if effort and str(effort).strip():
        argv.extend(["--effort", str(effort).strip()])
    if cwd and str(cwd).strip():
        argv.extend(["--cwd", str(cwd).strip()])
    if machine and str(machine).strip():
        argv.extend(["--machine", str(machine).strip()])
    if topic and str(topic).strip():
        argv.extend(["--topic", str(topic).strip()])
    if oneshot:
        argv.append("--oneshot")
    if no_turn_end_wake:
        argv.append("--no-turn-end-wake")
    return argv


def _split_collie_show_output(stdout: str) -> Tuple[str, str, str, bool]:
    """Split `collie show [--with-screen]` output into `(header, body, screen, has_screen)`."""
    lines = (stdout or "").splitlines()
    header_lines: List[str] = []
    body_lines: List[str] = []
    screen_lines: List[str] = []
    in_header = True
    in_screen = False

    for line in lines:
        if not in_screen and _SCREEN_SECTION_HEADER_RE.match(line):
            in_header = False
            in_screen = True
            continue
        if in_screen:
            screen_lines.append(line)
            continue
        if in_header:
            if not line.strip() or _TASK_SECTION_HEADER_RE.match(line):
                in_header = False
                if line.strip():
                    body_lines.append(line)
                continue
            header_lines.append(line)
        else:
            body_lines.append(line)

    return "\n".join(header_lines), "\n".join(body_lines), "\n".join(screen_lines), in_screen


def _normalize_state_with_qualifier(
    raw_state: str,
    *,
    qualifier: str = "",
    hibernated_flag: bool = False,
) -> Optional[str]:
    """Normalize Collie status strings including parenthesized qualifiers like `idle (hibernated)`."""
    if hibernated_flag:
        return "hibernated"
    text = (raw_state or "").strip().lower()
    qual = (qualifier or "").strip().lower()
    if not qual and "(" in text and ")" in text:
        m = re.match(r"^([a-z0-9_-]+)[ \t]*\(([^)]+)\)", text)
        if m:
            text = m.group(1).strip().lower()
            qual = m.group(2).strip().lower()
    if qual:
        for qtok in _HEADER_STATE_QUAL_SPLIT_RE.split(qual):
            tok = qtok.strip().lower()
            if tok in _TERMINAL_WORKER_STATES:
                return tok
    return text or None


def _extract_header_state(header_text: str) -> Optional[str]:
    """Extract normalized worker state token strictly from the Collie metadata header block."""
    m = _HEADER_STATE_KV_RE.search(header_text or "")
    if m:
        return _normalize_state_with_qualifier(m.group(1), qualifier=m.group(2) or "")
    for bm in _HEADER_STATE_BRACKET_RE.finditer(header_text or ""):
        tok = bm.group(1).strip().lower()
        if tok in _TERMINAL_WORKER_STATES or tok in _ALIVE_WORKER_STATES:
            return tok
    return None


def _extract_header_created(header_text: str) -> Optional[str]:
    """Extract Collie header `created:` timestamp (e.g. `12-30 19:10` from `created: 12-30 19:10 by collie`)."""
    m = _HEADER_CREATED_RE.search(header_text or "")
    if not m:
        return None
    raw = _HEADER_CREATED_BY_RE.sub("", m.group(1)).strip()
    if not raw or raw.lower() in _INACTIVE_PANE_TOKENS:
        return None
    return raw


def _extract_header_token(header_text: str, field_names: Sequence[str]) -> Optional[str]:
    """Extract a single-line Collie header field value respecting multi-space column boundaries.

    Handles empty fields followed by another field label (e.g. `pane:   cwd: /repo` -> None)
    without crossing line breaks or capturing the next label (`cwd:`, `thread:`, etc.).
    """
    text = header_text or ""
    for fname in field_names:
        pattern = re.compile(rf"(?:^|[ \t,]){re.escape(fname)}[ \t]*[:=]([^\n,]*)", re.I | re.M)
        m = pattern.search(text)
        if not m:
            continue
        rest = m.group(1)
        if rest.startswith((" ", "\t")):
            rest = rest[1:]
        first_col = _HEADER_FIELD_COL_SEP_RE.split(rest, maxsplit=1)[0].strip()
        if not first_col:
            continue
        tok = first_col.split(None, 1)[0].strip()
        if not tok or tok.endswith((":", "=")):
            continue
        if tok.lower() in _INACTIVE_PANE_TOKENS:
            continue
        return tok
    return None


def _extract_header_instance_id(header_text: str) -> Optional[str]:
    """Extract stable worker instance ID from header when explicitly reported (distinct from mutable session)."""
    return _extract_header_token(header_text, ("instance_id", "worker_id", "instance"))


def _extract_header_session(header_text: str) -> Optional[str]:
    return _extract_header_token(header_text, ("session_id", "session"))


def _extract_header_pane(header_text: str) -> Optional[str]:
    return _extract_header_token(header_text, ("pane_id", "pane"))


def _extract_header_progress(header_text: str) -> str:
    """Extract and normalize Collie header `progress:` lines so todo/task advances refresh liveness."""
    matches = [m.group(1).strip() for m in _HEADER_PROGRESS_LINE_RE.finditer(header_text or "") if m.group(1).strip()]
    if not matches:
        return ""
    return normalize_screen_for_fingerprint("\n".join(matches))


def _extract_json_pane_active(parsed: Mapping[str, Any]) -> Tuple[Optional[str], bool]:
    raw_pane = parsed.get("pane") or parsed.get("pane_id") or parsed.get("active_pane")
    pane_id: Optional[str] = None
    if isinstance(raw_pane, str):
        tok = raw_pane.strip()
        if tok and tok.lower() not in _INACTIVE_PANE_TOKENS:
            pane_id = tok
    has_active = pane_id is not None
    if parsed.get("pane_alive") is True or parsed.get("online") is True:
        has_active = True
    elif parsed.get("pane_alive") is False:
        has_active = False
    return pane_id, has_active


def _extract_json_progress(parsed: Mapping[str, Any]) -> str:
    raw = parsed.get("progress")
    if raw is None:
        return ""
    if isinstance(raw, str):
        return normalize_screen_for_fingerprint(raw)
    if isinstance(raw, Mapping):
        stable = {
            k: v
            for k, v in raw.items()
            if k not in ("updated_at", "last_active_ago_sec", "elapsed_sec", "timestamp")
        }
        return normalize_screen_for_fingerprint(json.dumps(stable, ensure_ascii=False, sort_keys=True))
    if isinstance(raw, list):
        return normalize_screen_for_fingerprint(json.dumps(raw, ensure_ascii=False, sort_keys=True))
    return ""


def normalize_screen_for_fingerprint(text: str) -> str:
    """Normalize terminal output by stripping ANSI codes, spinners, ticking durations, and UI chrome."""
    cleaned = _ANSI_OSC_RE.sub("", text or "")
    cleaned = _ANSI_CSI_RE.sub("", cleaned)
    cleaned = _LAST_ACTIVE_LINE_RE.sub("", cleaned)
    out_lines: List[str] = []
    for raw_line in cleaned.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if _DIVIDER_LINE_RE.match(line) or _EMPTY_PROMPT_LINE_RE.match(line):
            continue
        if _CHROME_FOOTER_LINE_RE.search(line):
            continue
        line = _LEADING_SPINNER_RE.sub(r"\1<spin>", line)
        line = _INLINE_HINT_RE.sub("", line)
        line = _ELAPSED_CLOCK_RE.sub("<dur>", line)
        line = _ELAPSED_COMPOUND_RE.sub("<dur>", line)
        line = _PAREN_SEP_CLEAN_RE.sub(")", line)
        line = _MULTI_SPACE_RE.sub(" ", line).strip()
        if line:
            out_lines.append(line)
    return "\n".join(out_lines)


def _inspect_stop_json_obj(
    obj: Mapping[str, Any],
    *,
    expected_worker: Optional[str] = None,
    expected_session: Optional[str] = None,
    expected_instance_id: Optional[str] = None,
    expected_pane_id: Optional[str] = None,
    expected_created: Optional[str] = None,
) -> Optional[str]:
    """Return a non-empty failure reason if a structured `collie stop` JSON payload is NOT confirmed."""
    if obj.get("superseded") is True:
        return "stop response marked superseded=true"
    if obj.get("rebound") is True or obj.get("replaced") is True:
        return "stop response marked rebound/replaced=true"
    if obj.get("timed_out") is True or obj.get("timeout") is True:
        return "stop response marked timed_out=true"
    if "ok" in obj and obj.get("ok") is False:
        err = str(obj.get("error") or obj.get("message") or "ok=false").strip()
        return f"stop response ok=false: {err}"
    if "stopped" in obj and obj.get("stopped") is False:
        return "stop response marked stopped=false"
    if "confirmed" in obj and obj.get("confirmed") is False:
        return "stop response marked confirmed=false"

    for st_key in ("status", "state", "result"):
        raw_st = obj.get(st_key)
        if isinstance(raw_st, str) and raw_st.strip().lower() in _STOP_NON_CONFIRMED_STATES:
            return f"stop response {st_key}={raw_st.strip()}"

    if expected_worker:
        raw_w = obj.get("worker") or obj.get("worker_name") or obj.get("name")
        if isinstance(raw_w, str) and raw_w.strip() and raw_w.strip() != expected_worker:
            return f"stop response worker mismatch: got {raw_w.strip()!r}, expected {expected_worker!r}"

    if expected_instance_id:
        raw_i = obj.get("instance_id") or obj.get("worker_id") or obj.get("uid")
        if isinstance(raw_i, str) and raw_i.strip() and raw_i.strip() != expected_instance_id:
            return (
                f"stop response instance_id mismatch: got {raw_i.strip()!r}, "
                f"expected {expected_instance_id!r}"
            )

    if expected_pane_id:
        raw_p = obj.get("pane") or obj.get("pane_id")
        if (
            isinstance(raw_p, str)
            and raw_p.strip()
            and raw_p.strip().lower() not in _INACTIVE_PANE_TOKENS
            and raw_p.strip() != expected_pane_id
        ):
            return f"stop response pane mismatch: got {raw_p.strip()!r}, expected {expected_pane_id!r}"

    if expected_session:
        raw_s = obj.get("session") or obj.get("session_id")
        if isinstance(raw_s, str) and raw_s.strip() and raw_s.strip() != expected_session:
            return f"stop response session mismatch: got {raw_s.strip()!r}, expected {expected_session!r}"

    if expected_created:
        raw_c = obj.get("created") or obj.get("created_at")
        if isinstance(raw_c, str) and raw_c.strip() and raw_c.strip() != expected_created:
            return f"stop response created mismatch: got {raw_c.strip()!r}, expected {expected_created!r}"

    err_val = obj.get("error")
    if isinstance(err_val, str) and err_val.strip():
        if _STOP_SUPERSEDED_RE.search(err_val) or _STOP_TIMEOUT_OR_FAIL_RE.search(err_val):
            return f"stop response error: {err_val.strip()}"
        if not _STOP_ALREADY_EXITED_RE.search(err_val):
            return f"stop response error: {err_val.strip()}"

    # Inspect nested batch/per-worker results if present
    for nested_key in ("result", "results", "workers", "items"):
        nested = obj.get(nested_key)
        if isinstance(nested, Mapping):
            if expected_worker and expected_worker in nested and isinstance(nested[expected_worker], Mapping):
                sub_err = _inspect_stop_json_obj(
                    nested[expected_worker],
                    expected_worker=expected_worker,
                    expected_session=expected_session,
                    expected_instance_id=expected_instance_id,
                    expected_pane_id=expected_pane_id,
                    expected_created=expected_created,
                )
                if sub_err:
                    return sub_err
            else:
                sub_err = _inspect_stop_json_obj(
                    nested,
                    expected_worker=expected_worker,
                    expected_session=expected_session,
                    expected_instance_id=expected_instance_id,
                    expected_pane_id=expected_pane_id,
                    expected_created=expected_created,
                )
                if sub_err:
                    return sub_err
        elif isinstance(nested, list):
            for entry in nested:
                if not isinstance(entry, Mapping):
                    continue
                ename = str(entry.get("worker") or entry.get("worker_name") or entry.get("name") or "").strip()
                if expected_worker and ename and ename != expected_worker:
                    continue
                sub_err = _inspect_stop_json_obj(
                    entry,
                    expected_worker=expected_worker,
                    expected_session=expected_session,
                    expected_instance_id=expected_instance_id,
                    expected_pane_id=expected_pane_id,
                    expected_created=expected_created,
                )
                if sub_err:
                    return sub_err
    return None


def _try_parse_stop_json(text: str) -> Optional[Mapping[str, Any]]:
    stripped = (text or "").strip()
    if not stripped:
        return None
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, Mapping):
                return obj
        except ValueError:
            pass
    # Also scan lines in case CLI prints a log prefix before a JSON object
    for line in stripped.splitlines():
        s = line.strip()
        if s.startswith("{") and s.endswith("}"):
            try:
                obj = json.loads(s)
                if isinstance(obj, Mapping):
                    return obj
            except ValueError:
                continue
    return None


def _evaluate_worker_identity_rebind(
    *,
    recorded_instance_id: Optional[str],
    observed_instance_id: Optional[str],
    recorded_pane_id: Optional[str],
    observed_pane_id: Optional[str],
    recorded_created: Optional[str],
    observed_created: Optional[str],
) -> Tuple[str, str]:
    """Compare recorded claim worker identity against currently observed `collie show` identity.

    Returns:
      - `("stable_replaced", "")` when a distinct stable `instance_id` is observed on a different pane
        (confirming the original instance exited without stopping the replacement).
      - `("rebound", reason)` when the worker name appears rebound/resumed to a different pane or
        creation timestamp (or conflicting instance_id on the same pane) without a verifiable Hub CAS
        guarantee — caller MUST NOT issue `collie stop <name>` and MUST keep the claim fenced.
      - `("match", "")` when identity matches (including in-place `session` updates on the same pane).

    Note on Collie Hub protocol boundary:
      `collie stop [--force] <worker>` currently has no atomic `--instance-id` / `--pane` CAS flag.
      Pre-stop identity checks combined with per-claim random worker name nonces eliminate self-reuse
      and prevent stopping across observed rebinds or retries, while any external rebind occurring
      strictly inside the sub-second window between `collie show` and Hub lock acquisition requires
      Hub-side atomic CAS support to close completely.
    """
    same_active_pane = bool(
        recorded_pane_id and observed_pane_id and recorded_pane_id == observed_pane_id
    )
    if recorded_instance_id and observed_instance_id and recorded_instance_id != observed_instance_id:
        if same_active_pane:
            return (
                "rebound",
                f"检测到同 pane ({recorded_pane_id}) 实例身份不符 "
                f"(recorded={recorded_instance_id}, observed={observed_instance_id})，拒绝按名称停止并保持待确认",
            )
        return ("stable_replaced", "")

    if recorded_pane_id and observed_pane_id and recorded_pane_id != observed_pane_id:
        return (
            "rebound",
            f"检测到同名 Worker 已重绑到新 pane ({recorded_pane_id} -> {observed_pane_id})，"
            "Collie stop 无原子实例 CAS，拒绝按名称停止新实例并保持待确认回收",
        )

    if recorded_created and observed_created and recorded_created != observed_created:
        return (
            "rebound",
            f"检测到同名 Worker 创建时间变化 ({recorded_created} -> {observed_created})，"
            "拒绝按名称停止重绑后的新实例并保持待确认回收",
        )

    return ("match", "")


def _is_stop_confirmed(
    stop_results: Sequence[Mapping[str, Any]],
    *,
    expected_worker: Optional[str] = None,
    expected_session: Optional[str] = None,
    expected_instance_id: Optional[str] = None,
    expected_pane_id: Optional[str] = None,
    expected_created: Optional[str] = None,
) -> Tuple[bool, str]:
    """Verify `stop_workers()` confirmed the bound worker stopped or no longer exists.

    Explicitly keeps `superseded`, timeouts, rollbacks, non-confirmed structured statuses,
    and mismatched worker/instance/pane/session/created responses UNCONFIRMED so claims are never released prematurely.
    """
    if not stop_results:
        return False, "stop_workers 未返回任何停止结果"
    errors: List[str] = []
    for item in stop_results:
        wname = str(item.get("worker_name") or "").strip()
        target_worker = expected_worker or wname or None
        stdout = str(item.get("stdout") or "").strip()
        stderr = str(item.get("stderr") or "").strip()
        err_field = str(item.get("error") or "").strip()
        combined = "\n".join(p for p in (stdout, stderr, err_field) if p)

        if item.get("timed_out") is True:
            errors.append(f"{wname}: {err_field or 'stop timed out'}".strip())
            continue

        parsed_json = _try_parse_stop_json(stdout) or _try_parse_stop_json(stderr)
        if parsed_json is not None:
            json_err = _inspect_stop_json_obj(
                parsed_json,
                expected_worker=target_worker,
                expected_session=expected_session,
                expected_instance_id=expected_instance_id,
                expected_pane_id=expected_pane_id,
                expected_created=expected_created,
            )
            if json_err:
                errors.append(f"{wname}: {json_err}".strip())
                continue
            if item.get("ok"):
                continue

        if combined and _STOP_SUPERSEDED_RE.search(combined):
            errors.append(f"{wname}: stop superseded ({combined[:200]})".strip())
            continue
        if combined and _STOP_TIMEOUT_OR_FAIL_RE.search(combined):
            errors.append(f"{wname}: stop unconfirmed ({combined[:200]})".strip())
            continue

        if item.get("ok"):
            continue

        detail = stderr or err_field or stdout
        if detail and _STOP_ALREADY_EXITED_RE.search(detail):
            continue
        rc = item.get("returncode")
        if rc is not None:
            errors.append(f"{wname}: rc={rc} {detail}".strip())
        else:
            errors.append(f"{wname}: {detail or 'stop failed'}".strip())
    if errors:
        return False, "; ".join(errors)
    return True, ""


def reconcile_cancelled_worker_stops(
    engine: WorkflowEngine,
    run_id: str,
    cancel_result: Mapping[str, Any],
    stop_results: Sequence[Mapping[str, Any]],
) -> Dict[str, List[str]]:
    """Confirm or record failed stops on a cancelled Run's pending reaping workers.

    Only workers whose stop response is explicitly confirmed AND whose spawn is not in-flight
    have their reaping fence cleared; in-flight spawns and failed/timed-out/superseded stops
    remain fenced so `reopen` and ordinary `rm` stay blocked until exit is confirmed.
    """
    pending = cancel_result.get("pending_reap_workers")
    if not isinstance(pending, list) or not pending:
        return {"confirmed": [], "unconfirmed": []}

    by_worker: Dict[str, List[Mapping[str, Any]]] = {}
    for item in stop_results or ():
        wn = str(item.get("worker_name") or "").strip()
        if wn:
            by_worker.setdefault(wn, []).append(item)

    confirmed: List[str] = []
    unconfirmed: List[str] = []
    for entry in pending:
        if not isinstance(entry, Mapping):
            continue
        sid = str(entry.get("step_id") or "").strip()
        cid = str(entry.get("claim_id") or "").strip()
        wname = str(entry.get("worker_name") or "").strip()
        if not sid or not cid or not wname:
            continue
        if entry.get("spawn_inflight"):
            engine.record_step_reap_stop_error(
                run_id,
                sid,
                claim_id=cid,
                error="Worker 启动请求仍在途，保持回收保护直至 spawn 结算并确认旧 Worker 退出",
            )
            unconfirmed.append(wname)
            continue
        matched = by_worker.get(wname) or []
        stopped_ok, stop_err = _is_stop_confirmed(
            matched,
            expected_worker=wname,
            expected_instance_id=str(entry.get("instance_id") or "").strip() or None,
            expected_pane_id=str(entry.get("pane_id") or "").strip() or None,
            expected_session=str(entry.get("session_id") or "").strip() or None,
            expected_created=str(entry.get("created") or "").strip() or None,
        )
        if stopped_ok:
            if engine.confirm_cancelled_worker_stopped(run_id, sid, claim_id=cid):
                confirmed.append(wname)
            else:
                engine.record_step_reap_stop_error(
                    run_id,
                    sid,
                    claim_id=cid,
                    error="Worker 启动请求仍在途或回收状态未就绪，保持待确认回收保护",
                )
                unconfirmed.append(wname)
        else:
            engine.record_step_reap_stop_error(run_id, sid, claim_id=cid, error=stop_err)
            unconfirmed.append(wname)
    return {"confirmed": confirmed, "unconfirmed": unconfirmed}


def is_worker_dead_output(returncode: int, stdout: str, stderr: str) -> bool:
    """Interpret `collie show <worker_name>` output to determine whether a worker explicitly exited/disappeared.

    Only explicit terminal metadata states (excluding provisional stop states still bound to an active pane)
    or explicit worker-not-found errors count as dead.
    Transient probe errors (daemon unreachable, timeouts, empty output) return False (unknown).
    Terminal screen content is NEVER scanned for state/dead strings.
    """
    out_text = stdout or ""
    err_text = stderr or ""
    if returncode != 0:
        combined = f"{out_text}\n{err_text}"
        return bool(_WORKER_NOT_FOUND_RE.search(combined))

    stripped = out_text.strip()
    if not stripped:
        return False

    # Structured JSON output
    if stripped.startswith("{"):
        try:
            parsed = json.loads(stripped)
            if isinstance(parsed, Mapping):
                st = _normalize_state_with_qualifier(
                    str(parsed.get("state") or parsed.get("status") or ""),
                    hibernated_flag=bool(parsed.get("hibernated") is True),
                )
                _, has_active_pane = _extract_json_pane_active(parsed)
                if (st in _PROVISIONAL_STOP_STATES or st == "hibernated") and has_active_pane:
                    return False
                if st in _TERMINAL_WORKER_STATES:
                    return True
                if st in _ALIVE_WORKER_STATES:
                    return False
        except ValueError:
            pass

    header_text, body_text, _, _ = _split_collie_show_output(out_text)
    header_state = _extract_header_state(header_text)
    has_active_pane = bool(_extract_header_pane(header_text) or _FOLLOWUP_ONLINE_RE.search(body_text))
    if header_state is not None:
        if (header_state in _PROVISIONAL_STOP_STATES or header_state == "hibernated") and has_active_pane:
            return False
        if header_state in _TERMINAL_WORKER_STATES:
            return True
        if header_state in _ALIVE_WORKER_STATES:
            return False

    # Fallback only on the header block (never screen/task body) when no explicit status line was present
    if _WORKER_NOT_FOUND_RE.search(header_text):
        return True
    return False


def _parse_last_active_ago_full(text: str) -> Tuple[Optional[int], bool, int]:
    """Parse Collie's `last active: ... (1m20s ago)` into `(seconds, has_seconds_unit, smallest_unit_sec)`."""
    m = _LAST_ACTIVE_AGO_RE.search(text or "")
    if not m:
        return None, False, 1
    raw_dur = m.group(1).strip()
    parts = _AGO_PART_RE.findall(raw_dur)
    if not parts:
        return None, False, 1
    mult = {"s": 1, "m": 60, "h": 3600, "d": 86400}
    total = 0
    has_seconds = False
    smallest_unit = 86400
    for amount, unit in parts:
        u = unit.lower()
        u_sec = mult[u]
        total += int(amount) * u_sec
        if u_sec < smallest_unit:
            smallest_unit = u_sec
        if u == "s":
            has_seconds = True
    return total, has_seconds, smallest_unit


def parse_last_active_ago_detail(text: str) -> Tuple[Optional[int], bool]:
    """Parse Collie's `last active: ... (1m20s ago)` into `(seconds, has_seconds_unit)`."""
    total, has_seconds, _ = _parse_last_active_ago_full(text)
    return total, has_seconds


def parse_last_active_ago_sec(text: str) -> Optional[int]:
    """Parse Collie's `last active: ... (1m20s ago)` duration into integer seconds."""
    total, _ = parse_last_active_ago_detail(text)
    return total


def parse_last_active_timestamp(text: str) -> Optional[str]:
    """Extract the explicit timestamp part of Collie's `last active: <ts> (.. ago)` line."""
    m = _LAST_ACTIVE_TS_RE.search(text or "")
    if not m:
        return None
    ts = m.group(1).strip()
    if not ts or ts.lower() in _INACTIVE_PANE_TOKENS:
        return None
    return ts


def _parse_iso_ts_for_compare(ts: str) -> Optional[datetime]:
    s = (ts or "").strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _timestamp_has_seconds(ts: Optional[str]) -> bool:
    s = (ts or "").strip()
    if not s:
        return False
    m = _MMDD_HHMM_RE.match(s)
    if m:
        return bool(m.group(5))
    # ISO-8601 timestamps with HH:MM:SS
    return bool(re.search(r"\d{2}:\d{2}:\d{2}", s))


def _is_timestamp_strictly_newer(cur_ts: str, prev_ts: str) -> bool:
    """Return True when `cur_ts` represents a strictly later activity time than `prev_ts`."""
    c = (cur_ts or "").strip()
    p = (prev_ts or "").strip()
    if not c or not p or c == p:
        return False
    c_dt = _parse_iso_ts_for_compare(c)
    p_dt = _parse_iso_ts_for_compare(p)
    if c_dt is not None and p_dt is not None:
        return c_dt > p_dt
    cm = _MMDD_HHMM_RE.match(c)
    pm = _MMDD_HHMM_RE.match(p)
    if cm and pm:
        c_tup = (int(cm.group(1)), int(cm.group(2)), int(cm.group(3)), int(cm.group(4)), int(cm.group(5) or 0))
        p_tup = (int(pm.group(1)), int(pm.group(2)), int(pm.group(3)), int(pm.group(4)), int(pm.group(5) or 0))
        # Handle Dec -> Jan year rollover cleanly
        if p_tup[0] == 12 and c_tup[0] == 1:
            return True
        if p_tup[0] == 1 and c_tup[0] == 12:
            return False
        return c_tup > p_tup
    return c != p


def inspect_worker_liveness(returncode: int, stdout: str, stderr: str) -> Dict[str, Any]:
    """Parse `collie show <worker> --with-screen` strictly separating metadata header from screen progress."""
    out_text = stdout or ""
    err_text = stderr or ""
    dead = is_worker_dead_output(returncode, out_text, err_text)

    if returncode != 0:
        return {
            "dead": dead,
            "probe_ok": dead,
            "blocked": False,
            "working": False,
            "provisional_stop": False,
            "has_active_pane": False,
            "instance_id": None,
            "session_id": None,
            "pane_id": None,
            "created": None,
            "progress": "",
            "state": "not_found" if dead else None,
            "last_active_ts": None,
            "last_active_ago_sec": None,
            "last_active_ago_has_seconds": False,
            "last_active_ago_unit_sec": 1,
            "fingerprint": "",
            "has_screen": False,
        }

    stripped = out_text.strip()
    if not stripped:
        return {
            "dead": False,
            "probe_ok": False,
            "blocked": False,
            "working": False,
            "provisional_stop": False,
            "has_active_pane": False,
            "instance_id": None,
            "session_id": None,
            "pane_id": None,
            "created": None,
            "progress": "",
            "state": None,
            "last_active_ts": None,
            "last_active_ago_sec": None,
            "last_active_ago_has_seconds": False,
            "last_active_ago_unit_sec": 1,
            "fingerprint": "",
            "has_screen": False,
        }

    state_tok: Optional[str] = None
    last_active_ts: Optional[str] = None
    last_active_ago_sec: Optional[int] = None
    last_active_ago_has_seconds = False
    last_active_ago_unit_sec = 1
    has_screen = False
    has_active_pane = False
    instance_id: Optional[str] = None
    session_id: Optional[str] = None
    pane_id: Optional[str] = None
    created_ts: Optional[str] = None
    progress_hdr = ""
    progress_source = ""

    parsed_json: Optional[Mapping[str, Any]] = None
    if stripped.startswith("{"):
        try:
            obj = json.loads(stripped)
            if isinstance(obj, Mapping):
                parsed_json = obj
        except ValueError:
            parsed_json = None

    if parsed_json is not None:
        state_tok = _normalize_state_with_qualifier(
            str(parsed_json.get("state") or parsed_json.get("status") or ""),
            hibernated_flag=bool(parsed_json.get("hibernated") is True),
        )
        raw_inst = parsed_json.get("instance_id") or parsed_json.get("worker_id") or parsed_json.get("uid")
        if isinstance(raw_inst, str) and raw_inst.strip() and raw_inst.strip().lower() not in _INACTIVE_PANE_TOKENS:
            instance_id = raw_inst.strip()
        raw_sess = parsed_json.get("session") or parsed_json.get("session_id")
        if isinstance(raw_sess, str) and raw_sess.strip() and raw_sess.strip().lower() not in _INACTIVE_PANE_TOKENS:
            session_id = raw_sess.strip()
        raw_created = parsed_json.get("created") or parsed_json.get("created_at")
        if isinstance(raw_created, str) and raw_created.strip() and raw_created.strip().lower() not in _INACTIVE_PANE_TOKENS:
            created_ts = raw_created.strip()
        pane_id, has_active_pane = _extract_json_pane_active(parsed_json)
        progress_hdr = _extract_json_progress(parsed_json)
        raw_ts = (
            parsed_json.get("last_active_at")
            or parsed_json.get("last_active")
            or parsed_json.get("transcript_mtime")
        )
        if isinstance(raw_ts, str) and raw_ts.strip() and raw_ts.strip().lower() not in _INACTIVE_PANE_TOKENS:
            last_active_ts = raw_ts.strip()
        raw_ago = parsed_json.get("last_active_ago_sec")
        if isinstance(raw_ago, (int, float)) and not isinstance(raw_ago, bool) and raw_ago >= 0:
            last_active_ago_sec = int(raw_ago)
            last_active_ago_has_seconds = True
            last_active_ago_unit_sec = 1
        if isinstance(parsed_json.get("screen"), str):
            has_screen = True
            progress_source = str(parsed_json["screen"])
        elif isinstance(parsed_json.get("output"), str):
            has_screen = True
            progress_source = str(parsed_json["output"])
        else:
            stable_obj = {
                k: v
                for k, v in parsed_json.items()
                if k not in ("last_active_ago_sec", "last_active", "last_active_at", "transcript_mtime")
            }
            progress_source = json.dumps(stable_obj, ensure_ascii=False, sort_keys=True)
    else:
        header_text, body_text, screen_text, has_screen = _split_collie_show_output(out_text)
        state_tok = _extract_header_state(header_text)
        instance_id = _extract_header_instance_id(header_text)
        session_id = _extract_header_session(header_text)
        pane_id = _extract_header_pane(header_text)
        created_ts = _extract_header_created(header_text)
        has_active_pane = bool(pane_id or _FOLLOWUP_ONLINE_RE.search(body_text))
        progress_hdr = _extract_header_progress(header_text)
        last_active_ts = parse_last_active_timestamp(header_text)
        last_active_ago_sec, last_active_ago_has_seconds, last_active_ago_unit_sec = _parse_last_active_ago_full(
            header_text
        )
        if has_screen:
            progress_source = screen_text
        elif body_text.strip():
            progress_source = body_text
        else:
            progress_source = header_text

    provisional_stop = bool(state_tok in _PROVISIONAL_STOP_STATES)
    if (provisional_stop or state_tok == "hibernated") and has_active_pane:
        dead = False

    blocked = False
    working = False
    if not dead and not provisional_stop and state_tok is not None:
        if state_tok in _BLOCKED_WORKER_STATES:
            blocked = True
        elif state_tok in _WORKING_WORKER_STATES:
            working = True

    probe_ok = bool(dead or state_tok is not None)
    normalized_progress = normalize_screen_for_fingerprint(progress_source)
    fingerprint = hashlib.sha256(normalized_progress.encode("utf-8", errors="replace")).hexdigest()[:24]

    return {
        "dead": dead,
        "probe_ok": probe_ok,
        "blocked": blocked,
        "working": working,
        "provisional_stop": provisional_stop,
        "has_active_pane": has_active_pane,
        "instance_id": instance_id,
        "session_id": session_id,
        "pane_id": pane_id,
        "created": created_ts,
        "progress": progress_hdr,
        "state": state_tok,
        "last_active_ts": last_active_ts,
        "last_active_ago_sec": last_active_ago_sec,
        "last_active_ago_has_seconds": last_active_ago_has_seconds,
        "last_active_ago_unit_sec": last_active_ago_unit_sec,
        "fingerprint": fingerprint,
        "has_screen": has_screen,
    }


def _artifact_dir_signature(artifact_path: str) -> str:
    """Return a cheap content/mtime signature of the step artifact directory."""
    if not artifact_path:
        return ""
    p = Path(artifact_path)
    try:
        if not p.is_dir():
            return ""
        entries = []
        for child in sorted(p.iterdir(), key=lambda x: x.name):
            try:
                st = child.stat()
                entries.append(f"{child.name}:{st.st_size}:{st.st_mtime_ns}")
            except OSError:
                continue
        return "|".join(entries)
    except OSError:
        return ""


def stop_workers(
    worker_names: Iterable[str],
    *,
    cli_runner: Optional[CliRunner] = None,
    collie_bin: Optional[str] = None,
    paths: Optional[RuntimePaths] = None,
    timeout_sec: float = 10.0,
) -> List[Dict[str, Any]]:
    """Best-effort `collie stop <worker_name>` for in-flight agent workers."""
    runner = cli_runner or _default_cli_runner
    bin_path = collie_bin or resolve_collie_bin(paths)
    results: List[Dict[str, Any]] = []
    seen: Set[str] = set()
    for raw_name in worker_names:
        name = str(raw_name or "").strip()
        if not name or name in _INTERNAL_EXECUTOR_NAMES or name in seen:
            continue
        seen.add(name)
        argv = [bin_path, "stop", name]
        try:
            res = runner(argv, None, timeout_sec)
            results.append(
                {
                    "worker_name": name,
                    "ok": res.returncode == 0,
                    "returncode": res.returncode,
                    "stdout": (res.stdout or "")[:2000],
                    "stderr": (res.stderr or "")[:500],
                    "timed_out": False,
                }
            )
        except subprocess.TimeoutExpired as exc:
            results.append(
                {
                    "worker_name": name,
                    "ok": False,
                    "timed_out": True,
                    "error": f"collie stop timed out after {timeout_sec}s: {exc}",
                }
            )
        except Exception as exc:
            results.append(
                {
                    "worker_name": name,
                    "ok": False,
                    "timed_out": False,
                    "error": str(exc),
                }
            )
    return results


def stop_cancelled_workers(
    worker_names: Sequence[str],
    *,
    pending_reap_workers: Sequence[Mapping[str, Any]] = (),
    cli_runner: Optional[CliRunner] = None,
    collie_bin: Optional[str] = None,
    paths: Optional[RuntimePaths] = None,
    timeout_sec: float = 10.0,
    stop_fn: Optional[Callable[..., List[Dict[str, Any]]]] = None,
) -> List[Dict[str, Any]]:
    """Stop workers for a cancelled Run while respecting in-flight spawns and pre-stop rebind fencing."""
    runner = cli_runner or _default_cli_runner
    bin_path = collie_bin or resolve_collie_bin(paths)
    stopper = stop_fn or stop_workers
    pending_by_worker: Dict[str, Mapping[str, Any]] = {}
    for entry in pending_reap_workers or ():
        if isinstance(entry, Mapping):
            wn = str(entry.get("worker_name") or "").strip()
            if wn:
                pending_by_worker[wn] = entry

    results: List[Dict[str, Any]] = []
    direct_to_stop: List[str] = []
    seen: Set[str] = set()
    for raw_name in worker_names:
        name = str(raw_name or "").strip()
        if not name or name in _INTERNAL_EXECUTOR_NAMES or name in seen:
            continue
        seen.add(name)
        pentry = pending_by_worker.get(name)
        if pentry is not None and pentry.get("spawn_inflight"):
            # Do NOT call `collie stop` prematurely while `collie spawn` is in-flight;
            # `_run_agent_spawn` will stop and verify exit immediately upon spawn completion.
            results.append(
                {
                    "worker_name": name,
                    "ok": False,
                    "timed_out": False,
                    "error": "spawn in-flight; deferring stop until spawn settles",
                }
            )
            continue
        if pentry is not None and any(
            str(pentry.get(k) or "").strip() for k in ("instance_id", "pane_id", "created")
        ):
            try:
                show_res = runner([bin_path, "show", name], None, min(timeout_sec, 10.0))
                info = inspect_worker_liveness(show_res.returncode, show_res.stdout, show_res.stderr)
                verdict, rebind_err = _evaluate_worker_identity_rebind(
                    recorded_instance_id=str(pentry.get("instance_id") or "").strip() or None,
                    observed_instance_id=info.get("instance_id"),
                    recorded_pane_id=str(pentry.get("pane_id") or "").strip() or None,
                    observed_pane_id=info.get("pane_id"),
                    recorded_created=str(pentry.get("created") or "").strip() or None,
                    observed_created=info.get("created"),
                )
                if verdict == "rebound":
                    results.append(
                        {
                            "worker_name": name,
                            "ok": False,
                            "timed_out": False,
                            "error": rebind_err,
                        }
                    )
                    continue
                if verdict == "stable_replaced":
                    results.append(
                        {
                            "worker_name": name,
                            "ok": True,
                            "returncode": 0,
                            "stdout": "",
                            "stderr": "",
                            "timed_out": False,
                        }
                    )
                    continue
            except Exception:
                pass
        direct_to_stop.append(name)

    if direct_to_stop:
        if stopper is stop_workers:
            results.extend(
                stop_workers(
                    direct_to_stop,
                    cli_runner=runner,
                    collie_bin=bin_path,
                    paths=paths,
                    timeout_sec=timeout_sec,
                )
            )
        else:
            results.extend(stopper(direct_to_stop, paths=paths))
    return results


class WorkflowDispatcher:
    """Autonomous background dispatcher for `shell`, `http`, and `agent`/`auto` workflow steps.

    - Runs on a lightweight 1.5-2s tick loop with a bounded `ThreadPoolExecutor(max_workers=4)`.
    - Respects `execution_mode == 'router_managed'` (never auto-dispatches or auto-reaps).
    - Separates stop-confirmation/recovery (`enable_dispatch=False`) from automatic step dispatch
      so `COLLIE_WF_DISPATCHER=off` still enforces wall-clock timeouts and confirms pending reaps.
    - Enforces true timeout (`collie stop` + shell killpg), true cancel, and 10s crash reaping.
    - Wakes Collie Router ONLY on high-value boundary events (`waiting_gate`, `step_failed`,
      `run_completed`, plus `draft_feedback` via `hook.py`), preserving zero wakeups on
      intermediate autonomous transitions.
    """

    def __init__(
        self,
        *,
        paths: Optional[RuntimePaths] = None,
        tick_interval_sec: float = 1.5,
        reap_interval_sec: float = 10.0,
        reap_min_age_sec: float = 15.0,
        max_workers: int = 4,
        enable_dispatch: bool = True,
        cli_runner: Optional[CliRunner] = None,
        hook_notifier: Optional[Callable[..., Dict[str, Any]]] = None,
        collie_bin: Optional[str] = None,
        collie_wf_bin: Optional[str] = None,
        now_fn: Optional[Callable[[], datetime]] = None,
        monotonic_fn: Optional[Callable[[], float]] = None,
        max_notify_retries: int = 5,
        spawn_capabilities_fn: Optional[Callable[[str], Mapping[str, bool]]] = None,
    ):
        self.paths = paths or resolve_paths()
        self.tick_interval_sec = max(0.05, float(tick_interval_sec))
        self.reap_interval_sec = max(0.0, float(reap_interval_sec))
        self.reap_min_age_sec = max(0.0, float(reap_min_age_sec))
        self.max_workers = max(1, int(max_workers))
        self.max_notify_retries = max(1, int(max_notify_retries))
        self.enable_dispatch = bool(enable_dispatch)
        self.cli_runner: CliRunner = cli_runner or _default_cli_runner
        self.hook_notifier = hook_notifier or notify_router
        self.collie_bin = collie_bin or resolve_collie_bin(self.paths)
        self.collie_wf_bin = collie_wf_bin or resolve_collie_wf_bin(self.paths)
        self._now_fn = now_fn
        self._monotonic_fn: Callable[[], float] = monotonic_fn or time.monotonic
        self._spawn_capabilities_fn = spawn_capabilities_fn or probe_collie_spawn_capabilities

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._wake_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._pool = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="wf-exec")
        self._inflight: Dict[Tuple[str, str], Future[Any]] = {}
        self._active_procs: Dict[Tuple[str, str, str], subprocess.Popen[Any]] = {}
        self._reaping_shell_procs: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._local_exec_claims: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._liveness: Dict[Tuple[str, str, str], Dict[str, Any]] = {}
        self._recorded_identities: Set[Tuple[str, str, str]] = set()
        self._notified_keys: Set[str] = set()
        self._exhausted_notify_keys: Set[str] = set()
        self._pending_notifications: Dict[str, Dict[str, Any]] = {}
        self._last_reap_monotonic: float = 0.0
        # High-water mark on run_events.event_id at dispatcher startup so pre-existing
        # historical runs (completed / failed / cancelled / waiting_gate) NEVER replay webhooks.
        self._last_event_id: int = self._read_initial_event_watermark()

    def _read_initial_event_watermark(self) -> int:
        try:
            return self._engine().get_max_event_id()
        except Exception:
            return 0

    def _engine(self) -> WorkflowEngine:
        cfg: RunnerConfig = load_config(self.paths)
        return WorkflowEngine(paths=self.paths, config=cfg, now_fn=self._now_fn)

    @property
    def is_running(self) -> bool:
        with self._lock:
            return (
                self._thread is not None
                and self._thread.is_alive()
                and not self._stop_event.is_set()
            )

    def start(self) -> threading.Thread:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return self._thread
            self._stop_event.clear()
            t = threading.Thread(target=self._loop, name="wf-dispatcher", daemon=True)
            self._thread = t
            t.start()
            return t

    def wakeup(self) -> None:
        self._wake_event.set()

    def stop(self, timeout: float = 3.0) -> None:
        self._stop_event.set()
        self._wake_event.set()
        # Cancel queued local executions and terminate any active shell subprocesses cleanly on shutdown
        futs_to_cancel: List[Future[Any]] = []
        with self._lock:
            for entry in self._local_exec_claims.values():
                entry["cancel_requested"] = True
                fut = entry.get("future")
                if fut is not None:
                    futs_to_cancel.append(fut)
            procs = list(self._active_procs.values())
            for entry in self._local_exec_claims.values():
                proc = entry.get("proc")
                if proc is not None and proc not in procs:
                    procs.append(proc)
            t = self._thread
        for fut in futs_to_cancel:
            fut.cancel()
        for p in procs:
            _terminate_process_group(p)
        if t is not None and t.is_alive():
            t.join(timeout=timeout)
        self._pool.shutdown(wait=False, cancel_futures=True)

    def wait_idle(self, timeout: float = 5.0) -> bool:
        """Wait until all currently submitted executor tasks finish (primarily for tests)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                futs = [f for f in self._inflight.values() if not f.done()]
            if not futs:
                return True
            time.sleep(0.02)
        return False

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.tick()
            except Exception:
                pass
            self._wake_event.wait(timeout=self.tick_interval_sec)
            self._wake_event.clear()

    @staticmethod
    def _close_http_conn_safely(conn: Any) -> None:
        if conn is None:
            return
        try:
            sock = getattr(conn, "sock", None)
            if sock is not None:
                try:
                    sock.shutdown(2)
                except OSError:
                    pass
                try:
                    sock.close()
                except OSError:
                    pass
        except Exception:
            pass
        try:
            conn.close()
        except Exception:
            pass

    def stop_run_executions(
        self,
        run_id: str,
        worker_names: Sequence[str] = (),
        *,
        pending_reap_workers: Sequence[Mapping[str, Any]] = (),
        drain_timeout_sec: float = 1.0,
    ) -> List[Dict[str, Any]]:
        """Invalidate queued shell/HTTP tasks, terminate active subprocesses, and stop agent workers of `run_id`.

        Coordinates via per-claim `boundary_lock` so:
        - if cancel arrives before `Popen` / HTTP `connect()`, the side effect is blocked completely;
        - if execution already crossed the launch boundary, cancel kills/closes it, waits briefly for
          drain, and returns explicit `draining` status while DB `local_exec_claims` remains tracked
          until the worker thread's `finally` confirms stop.
        """
        procs: List[subprocess.Popen[Any]] = []
        http_conns: List[Any] = []
        futs_to_cancel: List[Future[Any]] = []
        in_flight_entries: List[Tuple[Tuple[str, str, str], Dict[str, Any]]] = []
        with self._lock:
            matched_entries = [
                (ck, entry)
                for ck, entry in self._local_exec_claims.items()
                if ck[0] == run_id
            ]
            for (rid, _sid), fut in list(self._inflight.items()):
                if rid == run_id and fut not in futs_to_cancel:
                    futs_to_cancel.append(fut)
            for (rid, _sid, _cid), proc in self._active_procs.items():
                if rid == run_id and proc not in procs:
                    procs.append(proc)
            for (rid, _sid, _cid), rinfo in self._reaping_shell_procs.items():
                rproc = rinfo.get("proc")
                if rid == run_id and rproc is not None and rproc not in procs:
                    procs.append(rproc)

        for ck, entry in matched_entries:
            b_lock = entry.get("boundary_lock")
            if b_lock is not None:
                b_lock.acquire()
            try:
                with self._lock:
                    entry["cancel_requested"] = True
                    fut = entry.get("future")
                    if fut is not None and fut not in futs_to_cancel:
                        futs_to_cancel.append(fut)
                    proc = entry.get("proc")
                    if proc is not None and proc not in procs:
                        procs.append(proc)
                    hconn = entry.get("http_conn")
                    if hconn is not None:
                        http_conns.append(hconn)
                    if entry.get("state") in ("connecting", "running", "sending") or proc is not None or hconn is not None:
                        in_flight_entries.append((ck, entry))
            finally:
                if b_lock is not None:
                    b_lock.release()

        for fut in futs_to_cancel:
            fut.cancel()
        for hconn in http_conns:
            self._close_http_conn_safely(hconn)
        for proc in procs:
            _terminate_process_group(proc)

        local_results: List[Dict[str, Any]] = []
        wait_sec = max(0.0, float(drain_timeout_sec))
        for (_rid, sid, cid), entry in in_flight_entries:
            done_ev = entry.get("done_event")
            drained = bool(done_ev.wait(timeout=wait_sec)) if isinstance(done_ev, threading.Event) else True
            local_results.append(
                {
                    "worker": str(entry.get("worker_name") or f"{entry.get('step_type') or 'local'}-executor"),
                    "step_id": sid,
                    "claim_id": cid,
                    "step_type": str(entry.get("step_type") or "local"),
                    "stopped": drained,
                    "draining": not drained,
                    "status": "stopped" if drained else "draining",
                }
            )

        worker_results = stop_cancelled_workers(
            worker_names,
            pending_reap_workers=pending_reap_workers,
            cli_runner=self.cli_runner,
            collie_bin=self.collie_bin,
            paths=self.paths,
        )
        return worker_results + local_results

    def _reconcile_cancelled_local_executions(self, engine: WorkflowEngine) -> int:
        """Stop any daemon-hosted local shell/HTTP task whose DB claim was cancelled externally (e.g. via CLI)."""
        with self._lock:
            tracked_keys = [
                ck
                for ck in (set(self._local_exec_claims.keys()) | set(self._active_procs.keys()))
                if ck not in self._reaping_shell_procs
            ]
        if not tracked_keys:
            return 0
        stopped = 0
        for claim_key in tracked_keys:
            rid, sid, cid = claim_key
            if engine.is_step_claim_active(rid, sid, claim_id=cid):
                continue
            with self._lock:
                entry = self._local_exec_claims.get(claim_key)
            b_lock = entry.get("boundary_lock") if entry is not None else None
            proc: Optional[subprocess.Popen[Any]] = None
            hconn: Any = None
            fut_to_cancel: Optional[Future[Any]] = None
            if b_lock is not None:
                b_lock.acquire()
            try:
                with self._lock:
                    entry = self._local_exec_claims.get(claim_key)
                    if entry is not None:
                        entry["cancel_requested"] = True
                        fut_to_cancel = entry.get("future")
                        proc = entry.get("proc")
                        hconn = entry.get("http_conn")
                    if proc is None:
                        proc = self._active_procs.get(claim_key)
            finally:
                if b_lock is not None:
                    b_lock.release()
            if fut_to_cancel is not None:
                fut_to_cancel.cancel()
            if hconn is not None:
                self._close_http_conn_safely(hconn)
                stopped += 1
            if proc is not None:
                _terminate_process_group(proc)
                stopped += 1
        return stopped

    def _reap_lingering_shell_pgs(self, engine: WorkflowEngine) -> List[Dict[str, Any]]:
        """Poll and finalize fenced shell process groups whose initial timeout cleanup was unconfirmed."""
        finalized: List[Dict[str, Any]] = []
        candidates = engine.list_reaping_shell_steps()
        if not candidates:
            return finalized
        for cand in candidates:
            rid = str(cand["run_id"])
            sid = str(cand["step_id"])
            cid = str(cand["claim_id"])
            pgid = int(cand["pgid"])
            run_status = str(cand.get("run_status") or "running")
            claim_key = (rid, sid, cid)

            with self._lock:
                rinfo = self._reaping_shell_procs.get(claim_key)
                proc = rinfo.get("proc") if isinstance(rinfo, Mapping) else self._active_procs.get(claim_key)

            if proc is not None:
                cleared = _terminate_process_group(proc, grace_sec=0.1)
            else:
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except (PermissionError, OSError):
                    pass
                cleared = not _pgid_has_alive_members(pgid)

            if not cleared:
                engine.record_step_reap_stop_error(
                    rid,
                    sid,
                    claim_id=cid,
                    error=f"Shell 进程组 pgid={pgid} 尚未确认退出，继续保留认领阻断重试/重开",
                )
                continue

            with self._lock:
                self._reaping_shell_procs.pop(claim_key, None)
                self._active_procs.pop(claim_key, None)
                self._local_exec_claims.pop(claim_key, None)
            engine.finish_local_execution(rid, sid, claim_id=cid)
            try:
                if run_status == "cancelled":
                    if engine.confirm_cancelled_worker_stopped(rid, sid, claim_id=cid):
                        finalized.append(
                            {
                                "run_id": rid,
                                "step_id": sid,
                                "step_type": "shell",
                                "pgid": pgid,
                                "run_status": "cancelled",
                            }
                        )
                else:
                    res = engine.complete_reaped_step_timeout(rid, sid, claim_id=cid)
                    finalized.append(res)
            except (EngineConflictError, EngineError):
                continue
        return finalized

    def tick(
        self,
        *,
        force_reap: bool = False,
        dispatch: Optional[bool] = None,
        notify_boundaries: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Run a single autonomous orchestration tick: cancel sync, timeouts, crash reap, dispatch & hooks."""
        engine = self._engine()
        do_dispatch = self.enable_dispatch if dispatch is None else bool(dispatch)
        do_notify = self.enable_dispatch if notify_boundaries is None else bool(notify_boundaries)

        # 0. Reconcile any local shell/HTTP tasks whose claim was cancelled externally (e.g. via CLI)
        self._reconcile_cancelled_local_executions(engine)

        # 0b. Reap any lingering shell process groups whose initial timeout cleanup was unconfirmed
        enforced: List[Dict[str, Any]] = self._reap_lingering_shell_pgs(engine)

        # 1a. Overdue autonomous agent steps MUST be fenced & confirmed stopped before releasing claim
        stopped_on_timeout: List[str] = []
        for ov in engine.list_overdue_autonomous_agent_steps():
            rid = str(ov["run_id"])
            sid = str(ov["step_id"])
            wname = str(ov.get("worker_name") or "").strip()
            claim_id = str(ov.get("claim_id") or "").strip()
            if not wname or not claim_id or wname in _INTERNAL_EXECUTOR_NAMES:
                continue
            if ov.get("reaping") is not None and int(ov["reaping"].get("attempts") or 0) > 0:
                # Stop was already attempted at least once: let `reap_crashed_workers` continue confirming stop.
                continue
            with self._lock:
                fut = self._inflight.get((rid, sid))
                if fut is not None and not fut.done():
                    continue
            if ov.get("spawn_inflight"):
                if ov.get("spawn_stale"):
                    engine.expire_stale_agent_spawn(rid, sid, claim_id=claim_id)
                else:
                    continue
            elapsed = float(ov.get("elapsed_sec") or 0.0)
            timeout_sec = int(ov.get("timeout_sec") or 0)
            reason = f"执行超时 ({round(elapsed, 1)}s > {timeout_sec}s)"

            # Pre-stop identity probe & rebind check before issuing `collie stop <name>`
            rec_id_map: Mapping[str, Any] = (
                ov.get("reaping")
                if isinstance(ov.get("reaping"), Mapping)
                else (ov.get("worker_identity") if isinstance(ov.get("worker_identity"), Mapping) else {})
            )
            recorded_inst = str(rec_id_map.get("instance_id") or "").strip() or None
            recorded_pane = str(rec_id_map.get("pane_id") or "").strip() or None
            recorded_sess = str(rec_id_map.get("session_id") or "").strip() or None
            recorded_created = str(rec_id_map.get("created") or "").strip() or None

            obs_info: Optional[Dict[str, Any]] = None
            try:
                sres = self.cli_runner([self.collie_bin, "show", wname], None, 10.0)
                obs_info = inspect_worker_liveness(sres.returncode, sres.stdout, sres.stderr)
            except Exception:
                obs_info = None

            obs_inst = obs_info.get("instance_id") if obs_info else None
            obs_pane = obs_info.get("pane_id") if obs_info else None
            obs_sess = obs_info.get("session_id") if obs_info else None
            obs_created = obs_info.get("created") if obs_info else None

            bound_inst = recorded_inst or obs_inst
            bound_pane = recorded_pane or obs_pane
            bound_sess = obs_sess or recorded_sess
            bound_created = recorded_created or obs_created

            verdict, rebind_err = _evaluate_worker_identity_rebind(
                recorded_instance_id=recorded_inst,
                observed_instance_id=obs_inst,
                recorded_pane_id=recorded_pane,
                observed_pane_id=obs_pane,
                recorded_created=recorded_created,
                observed_created=obs_created,
            )
            try:
                engine.begin_step_reap(
                    rid,
                    sid,
                    claim_id=claim_id,
                    reason=reason,
                    kind="timeout",
                    session_id=bound_sess,
                    instance_id=bound_inst,
                    pane_id=bound_pane,
                    created=bound_created,
                )
            except (EngineConflictError, EngineError):
                continue

            if verdict == "rebound":
                engine.record_step_reap_stop_error(rid, sid, claim_id=claim_id, error=rebind_err)
                continue

            need_stop = True
            if verdict == "stable_replaced":
                need_stop = False
            elif (
                obs_info is not None
                and bool(obs_info.get("dead"))
                and not bool(obs_info.get("provisional_stop"))
                and not bool(obs_info.get("has_active_pane"))
            ):
                need_stop = False

            if need_stop:
                stop_results = stop_workers(
                    [wname],
                    cli_runner=self.cli_runner,
                    collie_bin=self.collie_bin,
                    paths=self.paths,
                )
                stopped_ok, stop_err = _is_stop_confirmed(
                    stop_results,
                    expected_worker=wname,
                    expected_session=bound_sess,
                    expected_instance_id=bound_inst,
                    expected_pane_id=bound_pane,
                    expected_created=bound_created,
                )
                if not stopped_ok:
                    engine.record_step_reap_stop_error(
                        rid,
                        sid,
                        claim_id=claim_id,
                        error=stop_err,
                    )
                    continue
            try:
                done_item = engine.complete_reaped_step_timeout(
                    rid,
                    sid,
                    claim_id=claim_id,
                    elapsed_sec=elapsed,
                )
                with self._lock:
                    self._liveness.pop((rid, sid, claim_id), None)
                    self._recorded_identities.discard((rid, sid, claim_id))
                enforced.append(done_item)
                stopped_on_timeout.append(wname)
            except (EngineConflictError, EngineError):
                continue

        # 1b. Sweep remaining non-reaping overdue steps (shell / http / router_managed)
        swept = engine.sweep_timeouts()
        for item in swept:
            enforced.append(item)
            rid = str(item["run_id"])
            sid = str(item["step_id"])
            wname = item.get("worker_name")
            procs_to_kill: List[subprocess.Popen[Any]] = []
            futs_to_cancel: List[Future[Any]] = []
            with self._lock:
                for (prid, psid, _pcid), entry in self._local_exec_claims.items():
                    if prid == rid and psid == sid:
                        entry["cancel_requested"] = True
                        fut = entry.get("future")
                        if fut is not None:
                            futs_to_cancel.append(fut)
                        proc = entry.get("proc")
                        if proc is not None:
                            procs_to_kill.append(proc)
                for (prid, psid, _pcid), proc in self._active_procs.items():
                    if prid == rid and psid == sid and proc not in procs_to_kill:
                        procs_to_kill.append(proc)
            for fut in futs_to_cancel:
                fut.cancel()
            for proc in procs_to_kill:
                _terminate_process_group(proc)
            if isinstance(wname, str) and wname.strip() and wname not in _INTERNAL_EXECUTOR_NAMES:
                stop_workers(
                    [wname],
                    cli_runner=self.cli_runner,
                    collie_bin=self.collie_bin,
                    paths=self.paths,
                )
                stopped_on_timeout.append(wname)

        # 2. Periodic crash & liveness/stall reaper (~10s interval)
        reaped: List[Dict[str, Any]] = []
        now_mono = self._monotonic_fn()
        if force_reap or (now_mono - self._last_reap_monotonic >= self.reap_interval_sec):
            self._last_reap_monotonic = now_mono
            reaped = self.reap_crashed_workers(engine=engine)

        # 3. Dispatch ready steps for autonomous running runs (skipped when `enable_dispatch=False`)
        dispatched: List[Dict[str, Any]] = []
        if do_dispatch:
            for rinfo in engine.list_active_runs_for_dispatch():
                if rinfo.get("execution_mode") != "autonomous":
                    continue
                rid = str(rinfo["run_id"])
                topic = rinfo.get("topic")
                try:
                    nxt = engine.next(rid)
                except EngineError:
                    continue
                if nxt.get("status") != "running":
                    continue
                for item in nxt.get("ready_steps") or []:
                    sid = str(item["step_id"])
                    key = (rid, sid)
                    with self._lock:
                        existing_fut = self._inflight.get(key)
                        if existing_fut is not None and not existing_fut.done():
                            continue
                    launched = self._claim_and_submit(engine, rid, item, topic=topic)
                    if launched is not None:
                        dispatched.append(launched)

        # 4. High-value boundary Router notifications (waiting_gate / step_failed / run_completed)
        notified = self._notify_boundaries(engine) if do_notify else []

        return {
            "timeouts_enforced": enforced,
            "stopped_on_timeout": stopped_on_timeout,
            "reaped": reaped,
            "dispatched": dispatched,
            "notified": notified,
        }

    def reap_crashed_workers(self, *, engine: Optional[WorkflowEngine] = None) -> List[Dict[str, Any]]:
        """Inspect running autonomous agent steps via `collie show --with-screen` for crash, stall, or BLOCKED."""
        eng = engine or self._engine()
        candidates = eng.list_running_agent_steps_for_reap(min_age_sec=self.reap_min_age_sec)
        now_mono = self._monotonic_fn()
        active_claim_keys: Set[Tuple[str, str, str]] = set()
        reaped: List[Dict[str, Any]] = []

        for cand in candidates:
            if cand.get("execution_mode") != "autonomous":
                continue
            rid = str(cand["run_id"])
            sid = str(cand["step_id"])
            wname = str(cand.get("worker_name") or "").strip()
            claim_id = str(cand.get("claim_id") or "").strip()
            if not wname or not claim_id or wname in _INTERNAL_EXECUTOR_NAMES:
                continue
            claim_key = (rid, sid, claim_id)
            active_claim_keys.add(claim_key)

            # Do not reap while spawn task is still actively running in thread pool or DB spawn_claims
            with self._lock:
                fut = self._inflight.get((rid, sid))
                if fut is not None and not fut.done():
                    continue
            if cand.get("spawn_inflight"):
                if cand.get("spawn_stale"):
                    eng.expire_stale_agent_spawn(rid, sid, claim_id=claim_id)
                else:
                    continue
            try:
                res = self.cli_runner(
                    [self.collie_bin, "show", wname, "--with-screen", "--lines", "40"],
                    None,
                    10.0,
                )
            except Exception:
                continue

            info = inspect_worker_liveness(res.returncode, res.stdout, res.stderr)
            existing_reaping = cand.get("reaping") if isinstance(cand.get("reaping"), Mapping) else None
            stored_identity = cand.get("worker_identity") if isinstance(cand.get("worker_identity"), Mapping) else None
            is_cancelled_run = str(cand.get("run_status") or "") == "cancelled"
            fail_reason: Optional[str] = None
            need_stop_worker = False
            reap_kind = "crash"
            rec_source: Mapping[str, Any] = existing_reaping or stored_identity or {}
            recorded_instance_id = str(rec_source.get("instance_id") or "").strip() or None
            observed_instance_id = info.get("instance_id")
            recorded_pane_id = str(rec_source.get("pane_id") or "").strip() or None
            observed_pane_id = info.get("pane_id")
            recorded_session = str(rec_source.get("session_id") or "").strip() or None
            observed_session = info.get("session_id")
            recorded_created = str(rec_source.get("created") or "").strip() or None
            observed_created = info.get("created")

            bound_instance_id: Optional[str] = recorded_instance_id or observed_instance_id
            bound_pane_id: Optional[str] = recorded_pane_id or observed_pane_id
            # Collie may update `session` in-place on the same worker/pane (`bindWorkerLocked`),
            # so bind stop confirmation to the currently observed session when present.
            bound_session: Optional[str] = observed_session or recorded_session
            bound_created: Optional[str] = recorded_created or observed_created

            rebind_verdict, rebind_err = _evaluate_worker_identity_rebind(
                recorded_instance_id=recorded_instance_id,
                observed_instance_id=observed_instance_id,
                recorded_pane_id=recorded_pane_id,
                observed_pane_id=observed_pane_id,
                recorded_created=recorded_created,
                observed_created=observed_created,
            )

            if existing_reaping is not None:
                # Reentrant reaping path for a claim whose previous stop attempt failed, timed out,
                # or returned superseded (or was fenced by timeout/cancel). Never trust provisional
                # `stopped`/`gone` states, active panes, or mutable `session` rebinds alone as exit
                # confirmation; refuse stop-by-name if pane/created rebind is detected without CAS.
                fail_reason = str(
                    existing_reaping.get("reason")
                    or f"Worker {wname} 持续静默或阻塞（Liveness Stall 回收）"
                )
                reap_kind = str(existing_reaping.get("kind") or ("cancel" if is_cancelled_run else "stall"))
                if rebind_verdict == "rebound":
                    try:
                        eng.begin_step_reap(
                            rid,
                            sid,
                            claim_id=claim_id,
                            reason=fail_reason,
                            kind=reap_kind,
                            session_id=bound_session,
                            instance_id=bound_instance_id,
                            pane_id=bound_pane_id,
                            created=bound_created,
                        )
                    except (EngineConflictError, EngineError):
                        with self._lock:
                            self._liveness.pop(claim_key, None)
                            self._recorded_identities.discard(claim_key)
                        continue
                    eng.record_step_reap_stop_error(rid, sid, claim_id=claim_id, error=rebind_err)
                    continue
                if rebind_verdict == "stable_replaced":
                    # Distinct stable worker instance ID observed on a different pane: original instance exited.
                    confirmed_exited = True
                else:
                    confirmed_exited = (
                        bool(info["dead"])
                        and not bool(info.get("provisional_stop"))
                        and not bool(info.get("has_active_pane"))
                    )
                need_stop_worker = not confirmed_exited
            elif info["dead"]:
                fail_reason = f"Worker {wname} 已退出或失联且未提交结算（Crash Reaper 回收）"
                reap_kind = "crash"
            elif not info["probe_ok"]:
                # Transient probe failure (daemon busy/unreachable/unparseable): treat as unknown
                continue
            else:
                # Persist first-observed immutable worker identity (`instance_id`, `pane_id`, `created`)
                # so later stall/timeout/cancel paths can detect external name rebind before calling stop.
                if (
                    claim_key not in self._recorded_identities
                    and any((observed_instance_id, observed_pane_id, observed_session, observed_created))
                ):
                    try:
                        eng.record_worker_identity(
                            rid,
                            sid,
                            claim_id=claim_id,
                            instance_id=observed_instance_id,
                            pane_id=observed_pane_id,
                            session_id=observed_session,
                            created=observed_created,
                        )
                        with self._lock:
                            self._recorded_identities.add(claim_key)
                    except Exception:
                        pass

                raw_stall = cand.get("stall_timeout_sec")
                stall_timeout = (
                    float(raw_stall)
                    if isinstance(raw_stall, (int, float)) and not isinstance(raw_stall, bool) and raw_stall > 0
                    else None
                )
                if stall_timeout is not None:
                    art_sig = _artifact_dir_signature(str(cand.get("artifact_path") or ""))
                    fp = str(info["fingerprint"])
                    prog_hdr = str(info.get("progress") or "")
                    ago = info["last_active_ago_sec"]
                    ago_has_sec = bool(info.get("last_active_ago_has_seconds"))
                    ago_unit_sec = int(info.get("last_active_ago_unit_sec") or (1 if ago_has_sec else 60))
                    cur_active_ts = info.get("last_active_ts")
                    has_screen = bool(info.get("has_screen"))

                    with self._lock:
                        prev = self._liveness.get(claim_key)
                        if prev is None:
                            init_active_mono = (now_mono - float(ago)) if ago is not None else now_mono
                            entry: Dict[str, Any] = {
                                "last_progress_mono": now_mono,
                                "last_fingerprint": fp,
                                "last_artifact_sig": art_sig,
                                "last_progress_header": prog_hdr,
                                "last_active_ts": cur_active_ts,
                                "last_active_ts_first_mono": init_active_mono,
                                "last_active_ago_sec": ago,
                                "blocked_since_mono": now_mono if info["blocked"] else None,
                                "seen_progress": False,
                            }
                            self._liveness[claim_key] = entry
                        else:
                            entry = prev
                            if info["blocked"]:
                                if entry.get("blocked_since_mono") is None:
                                    entry["blocked_since_mono"] = now_mono
                            else:
                                entry["blocked_since_mono"] = None
                                header_progressed = bool(prog_hdr) and prog_hdr != entry.get("last_progress_header")
                                content_progressed = (
                                    fp != entry.get("last_fingerprint")
                                    or art_sig != entry.get("last_artifact_sig")
                                    or header_progressed
                                )

                                # Credible session/transcript activity advancement (Collie updates
                                # `last active` from transcript mtime, independent of terminal spinners,
                                # displaying absolute time to minute precision and relative `ago`).
                                # Compare proven lower-bound activity timestamp `now_mono - ago - slack`
                                # against `last_progress_mono`, allowing same-minute advancement (e.g.
                                # repeated `0s ago` inside one minute) ONLY within that minute's 60s
                                # physical window unless `cur_active_ts` advanced or `ago` dropped.
                                prev_active_ts = entry.get("last_active_ts")
                                prev_ago = entry.get("last_active_ago_sec")
                                prev_ts_first_mono = float(
                                    entry.get("last_active_ts_first_mono", entry["last_progress_mono"])
                                )
                                cur_est_active_mono = (now_mono - float(ago)) if ago is not None else now_mono
                                ts_newer = bool(
                                    cur_active_ts
                                    and prev_active_ts
                                    and _is_timestamp_strictly_newer(cur_active_ts, prev_active_ts)
                                )
                                ago_dropped = bool(
                                    ago is not None and prev_ago is not None and int(ago) < int(prev_ago)
                                )
                                session_activity_progressed = False
                                if info["working"] and (ago is None or float(ago) < stall_timeout):
                                    if ago is None:
                                        if ts_newer:
                                            session_activity_progressed = True
                                    else:
                                        slack = 2.0 if (ago_unit_sec <= 1 or ago_has_sec) else (float(ago_unit_sec) + 2.0)
                                        lower_bound_active_mono = now_mono - float(ago) - slack
                                        within_same_minute = bool(
                                            not cur_active_ts
                                            or (
                                                not _timestamp_has_seconds(cur_active_ts)
                                                and (cur_est_active_mono - prev_ts_first_mono) < 60.0
                                            )
                                        )
                                        if (
                                            (ts_newer or ago_dropped or within_same_minute)
                                            and lower_bound_active_mono > float(entry["last_progress_mono"])
                                        ):
                                            session_activity_progressed = True

                                screenless_working_fresh = (
                                    not has_screen
                                    and info["working"]
                                    and ago is not None
                                    and float(ago) < stall_timeout
                                    and int(ago) <= 30
                                )

                                if content_progressed or screenless_working_fresh:
                                    entry["last_progress_mono"] = now_mono
                                    entry["last_fingerprint"] = fp
                                    entry["last_artifact_sig"] = art_sig
                                    if prog_hdr:
                                        entry["last_progress_header"] = prog_hdr
                                    entry["seen_progress"] = True
                                elif session_activity_progressed:
                                    if ago is None:
                                        est_mono = now_mono
                                    elif ago_has_sec or ago_unit_sec <= 1:
                                        est_mono = now_mono - float(ago)
                                    else:
                                        est_mono = now_mono - float(ago) - float(ago_unit_sec)
                                    entry["last_progress_mono"] = max(
                                        float(entry["last_progress_mono"]),
                                        min(now_mono, est_mono),
                                    )
                                    entry["seen_progress"] = True

                                entry["last_active_ago_sec"] = ago
                                if cur_active_ts and (not prev_active_ts or ts_newer):
                                    entry["last_active_ts"] = cur_active_ts
                                    entry["last_active_ts_first_mono"] = cur_est_active_mono

                        blocked_since = entry.get("blocked_since_mono")
                        last_prog = float(entry["last_progress_mono"])
                        seen_prog = bool(entry.get("seen_progress"))

                    if info["blocked"] and blocked_since is not None:
                        blocked_dur = now_mono - float(blocked_since)
                        if ago is not None and not seen_prog and ago >= stall_timeout:
                            blocked_dur = max(blocked_dur, float(ago))
                        if blocked_dur >= stall_timeout:
                            fail_reason = (
                                f"Worker {wname} 持续卡在 BLOCKED 状态超过 {int(stall_timeout)}s"
                                f"（阻塞 {int(blocked_dur)}s，Liveness Stall 回收）"
                            )
                            need_stop_worker = True
                            reap_kind = "stall"
                    else:
                        silent_dur = now_mono - last_prog
                        if ago is not None and not seen_prog and ago >= stall_timeout:
                            silent_dur = max(silent_dur, float(ago))
                        if silent_dur >= stall_timeout:
                            fail_reason = (
                                f"Worker {wname} 连续静默无输出推进超过 {int(stall_timeout)}s"
                                f"（静默 {int(silent_dur)}s，Liveness Stall 回收）"
                            )
                            need_stop_worker = True
                            reap_kind = "stall"

            if not fail_reason:
                continue

            if need_stop_worker:
                # 1. Atomically verify and fence the claim BEFORE calling `collie stop` so a
                #    concurrent `step-done` never races with worker termination.
                try:
                    eng.begin_step_reap(
                        rid,
                        sid,
                        claim_id=claim_id,
                        reason=fail_reason,
                        kind=reap_kind,
                        session_id=bound_session,
                        instance_id=bound_instance_id,
                        pane_id=bound_pane_id,
                        created=bound_created,
                    )
                except (EngineConflictError, EngineError):
                    with self._lock:
                        self._liveness.pop(claim_key, None)
                        self._recorded_identities.discard(claim_key)
                    continue

                if rebind_verdict == "rebound":
                    eng.record_step_reap_stop_error(
                        rid,
                        sid,
                        claim_id=claim_id,
                        error=rebind_err,
                    )
                    continue

                if rebind_verdict != "stable_replaced":
                    # 2. Stop worker and require explicit confirmation (bound non-superseded stop
                    #    or worker-not-found) before releasing the claim and allowing any retry.
                    stop_results = stop_workers(
                        [wname],
                        cli_runner=self.cli_runner,
                        collie_bin=self.collie_bin,
                        paths=self.paths,
                    )
                    stopped_ok, stop_err = _is_stop_confirmed(
                        stop_results,
                        expected_worker=wname,
                        expected_session=bound_session,
                        expected_instance_id=bound_instance_id,
                        expected_pane_id=bound_pane_id,
                        expected_created=bound_created,
                    )
                    if not stopped_ok:
                        eng.record_step_reap_stop_error(
                            rid,
                            sid,
                            claim_id=claim_id,
                            error=stop_err,
                        )
                        continue

            try:
                if is_cancelled_run:
                    if not eng.confirm_cancelled_worker_stopped(rid, sid, claim_id=claim_id):
                        continue
                    fail_res = {"retry_scheduled": False, "run_status": "cancelled"}
                elif reap_kind == "timeout":
                    fail_res = eng.complete_reaped_step_timeout(
                        rid,
                        sid,
                        claim_id=claim_id,
                    )
                else:
                    fail_res = eng.step_fail(
                        rid,
                        sid,
                        error=fail_reason,
                        claim_id=claim_id,
                        _from_reaper=True,
                    )
                with self._lock:
                    self._liveness.pop(claim_key, None)
                    self._recorded_identities.discard(claim_key)
                reaped.append(
                    {
                        "run_id": rid,
                        "step_id": sid,
                        "worker_name": wname,
                        "reason": reap_kind,
                        "retry_scheduled": bool(fail_res.get("retry_scheduled")),
                        "run_status": fail_res.get("run_status"),
                    }
                )
            except (EngineConflictError, EngineError):
                # Worker settled concurrently between check and step_fail; ignore cleanly
                with self._lock:
                    self._liveness.pop(claim_key, None)
                    self._recorded_identities.discard(claim_key)
                continue

        # Prune liveness & identity cache entries for finished/cancelled claims
        with self._lock:
            for stale_key in [k for k in self._liveness if k not in active_claim_keys]:
                self._liveness.pop(stale_key, None)
            for stale_key in [k for k in self._recorded_identities if k not in active_claim_keys]:
                self._recorded_identities.discard(stale_key)

        return reaped

    def _claim_and_submit(
        self,
        engine: WorkflowEngine,
        run_id: str,
        ready_item: Mapping[str, Any],
        *,
        topic: Optional[str],
    ) -> Optional[Dict[str, Any]]:
        step_id = str(ready_item["step_id"])
        step_type = str(ready_item.get("type") or "auto")
        gen = int(ready_item.get("generation") or 0)
        cur_attempt = int(ready_item.get("attempt") or 0)
        next_att = int(ready_item.get("next_attempt") or (cur_attempt + 1))

        is_agent = False
        is_local = False
        if step_type == "shell":
            worker_name = "shell-executor"
            is_local = True
        elif step_type == "http":
            worker_name = "http-executor"
            is_local = True
        elif is_agent_step_type(step_type):
            is_agent = True
            worker_name = build_worker_name(
                run_id,
                step_id,
                gen,
                next_att,
                claim_nonce=secrets.token_hex(3),
            )
        else:
            return None

        try:
            claimed = engine.step_start(
                run_id,
                step_id,
                worker=worker_name,
                track_spawn=is_agent,
                track_local_exec=is_local,
                expected_generation=gen,
                expected_attempt=cur_attempt,
                include_execution_payload=True,
            )
        except (EngineConflictError, EngineError):
            return None

        claim_id = str(claimed["claim_id"])
        artifact_path = str(claimed["artifact_path"])
        exec_item = dict(claimed.get("execution_payload") or ready_item)
        exec_step_type = str(exec_item.get("type") or step_type)
        exec_topic = claimed.get("topic") if "topic" in claimed else topic
        key = (run_id, step_id)
        claim_key = (run_id, step_id, claim_id)

        def _cleanup(_fut: Future[Any]) -> None:
            with self._lock:
                if self._inflight.get(key) is _fut:
                    self._inflight.pop(key, None)
                if _fut.cancelled():
                    self._local_exec_claims.pop(claim_key, None)
            self.wakeup()

        if is_local:
            local_entry: Dict[str, Any] = {
                "state": "queued",
                "step_type": exec_step_type,
                "worker_name": worker_name,
                "cancel_requested": False,
                "proc": None,
                "http_conn": None,
                "future": None,
                "boundary_lock": threading.Lock(),
                "done_event": threading.Event(),
            }
            with self._lock:
                self._local_exec_claims[claim_key] = local_entry

        if exec_step_type == "shell":
            fut = self._pool.submit(
                self._run_shell_step,
                run_id,
                step_id,
                claim_id,
                artifact_path,
                exec_item,
            )
        elif exec_step_type == "http":
            fut = self._pool.submit(
                self._run_http_step,
                run_id,
                step_id,
                claim_id,
                artifact_path,
                exec_item,
            )
        else:
            fut = self._pool.submit(
                self._run_agent_spawn,
                run_id,
                step_id,
                claim_id,
                worker_name,
                artifact_path,
                exec_item,
                exec_topic,
            )

        cancel_now = False
        with self._lock:
            self._inflight[key] = fut
            if is_local and claim_key in self._local_exec_claims:
                self._local_exec_claims[claim_key]["future"] = fut
                if self._local_exec_claims[claim_key].get("cancel_requested"):
                    cancel_now = True
        if cancel_now:
            fut.cancel()
        fut.add_done_callback(_cleanup)
        return {
            "run_id": run_id,
            "step_id": step_id,
            "step_type": exec_step_type,
            "worker_name": worker_name,
            "claim_id": claim_id,
        }

    def _begin_guarded_local_exec(
        self,
        eng: WorkflowEngine,
        run_id: str,
        step_id: str,
        claim_id: str,
    ) -> bool:
        """Atomically verify claim & in-memory cancellation state before launching queued shell/HTTP work."""
        claim_key = (run_id, step_id, claim_id)
        with self._lock:
            entry = self._local_exec_claims.get(claim_key)
            if self._stop_event.is_set() or (entry is not None and entry.get("cancel_requested")):
                return False
        gate = eng.begin_local_execution(run_id, step_id, claim_id=claim_id)
        if not gate.get("allowed"):
            return False
        with self._lock:
            entry = self._local_exec_claims.get(claim_key)
            if self._stop_event.is_set() or (entry is not None and entry.get("cancel_requested")):
                aborted = True
            else:
                aborted = False
                if entry is not None:
                    entry["state"] = "guarded"
        if aborted:
            eng.finish_local_execution(run_id, step_id, claim_id=claim_id)
            return False
        return True

    def _run_shell_step(
        self,
        run_id: str,
        step_id: str,
        claim_id: str,
        artifact_path: str,
        item: Dict[str, Any],
    ) -> None:
        claim_key = (run_id, step_id, claim_id)
        eng = self._engine()
        with self._lock:
            entry = self._local_exec_claims.get(claim_key)
        b_lock: Optional[threading.Lock] = entry.get("boundary_lock") if entry is not None else None
        done_ev: Optional[threading.Event] = entry.get("done_event") if entry is not None else None

        if not self._begin_guarded_local_exec(eng, run_id, step_id, claim_id):
            with self._lock:
                self._local_exec_claims.pop(claim_key, None)
            eng.finish_local_execution(run_id, step_id, claim_id=claim_id)
            if done_ev is not None:
                done_ev.set()
            return

        spawned_proc: Optional[subprocess.Popen[bytes]] = None
        reap_pending = False

        def _launch_guard(
            popen_factory: Callable[[], subprocess.Popen[bytes]]
        ) -> Optional[subprocess.Popen[bytes]]:
            nonlocal spawned_proc
            if b_lock is not None:
                b_lock.acquire()
            try:
                with self._lock:
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if self._stop_event.is_set() or (
                        cur_entry is not None and cur_entry.get("cancel_requested")
                    ):
                        return None
                if not eng.is_step_claim_active(run_id, step_id, claim_id=claim_id):
                    return None
                proc = popen_factory()
                spawned_proc = proc
                with self._lock:
                    self._active_procs[claim_key] = proc
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if cur_entry is not None:
                        cur_entry["proc"] = proc
                        cur_entry["state"] = "running"
                return proc
            finally:
                if b_lock is not None:
                    b_lock.release()

        def _on_exit() -> None:
            with self._lock:
                self._active_procs.pop(claim_key, None)
                cur_entry = self._local_exec_claims.get(claim_key)
                if cur_entry is not None:
                    cur_entry["proc"] = None

        try:
            outcome = execute_shell_step(
                argv=item.get("argv"),
                command=item.get("command"),
                cwd=item.get("cwd"),
                timeout_sec=item.get("timeout_sec"),
                parse_json=bool(item.get("parse_json", False)),
                allow_exit_codes=item.get("allow_exit_codes") or (0,),
                artifact_dir=Path(artifact_path),
                on_exit=_on_exit,
                launch_guard=_launch_guard,
            )
            if outcome.timed_out and not outcome.process_group_cleared and outcome.pgid:
                try:
                    eng.begin_step_reap(
                        run_id,
                        step_id,
                        claim_id=claim_id,
                        reason=outcome.error or f"Shell 执行超时，进程组 pgid={outcome.pgid} 仍在清理中",
                        kind="timeout",
                        pgid=outcome.pgid,
                    )
                    with self._lock:
                        if spawned_proc is not None:
                            self._active_procs[claim_key] = spawned_proc
                        self._reaping_shell_procs[claim_key] = {
                            "proc": spawned_proc,
                            "pgid": int(outcome.pgid),
                            "error": outcome.error,
                        }
                    reap_pending = True
                    return
                except (EngineConflictError, EngineError):
                    pass
            self._settle_local_step(run_id, step_id, claim_id, outcome)
        finally:
            if not reap_pending:
                with self._lock:
                    self._active_procs.pop(claim_key, None)
                    self._local_exec_claims.pop(claim_key, None)
                eng.finish_local_execution(run_id, step_id, claim_id=claim_id)
            else:
                with self._lock:
                    self._local_exec_claims.pop(claim_key, None)
            if done_ev is not None:
                done_ev.set()

    def _run_http_step(
        self,
        run_id: str,
        step_id: str,
        claim_id: str,
        artifact_path: str,
        item: Dict[str, Any],
    ) -> None:
        claim_key = (run_id, step_id, claim_id)
        eng = self._engine()
        with self._lock:
            entry = self._local_exec_claims.get(claim_key)
        b_lock: Optional[threading.Lock] = entry.get("boundary_lock") if entry is not None else None
        done_ev: Optional[threading.Event] = entry.get("done_event") if entry is not None else None

        if not self._begin_guarded_local_exec(eng, run_id, step_id, claim_id):
            with self._lock:
                self._local_exec_claims.pop(claim_key, None)
            eng.finish_local_execution(run_id, step_id, claim_id=claim_id)
            if done_ev is not None:
                done_ev.set()
            return

        def _before_connect(conn: Any) -> None:
            if b_lock is not None:
                b_lock.acquire()
            try:
                with self._lock:
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if self._stop_event.is_set() or (
                        cur_entry is not None and cur_entry.get("cancel_requested")
                    ):
                        raise _LocalExecCancelledError("HTTP 步骤在连接前已取消")
                if not eng.is_step_claim_active(run_id, step_id, claim_id=claim_id):
                    raise _LocalExecCancelledError("HTTP 步骤认领已失效，取消连接")
                with self._lock:
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if cur_entry is not None:
                        cur_entry["http_conn"] = conn
                        cur_entry["state"] = "connecting"
            finally:
                if b_lock is not None:
                    b_lock.release()

        def _before_send(conn: Any, mark_sending: bool) -> None:
            """Re-verify cancel & DB claim after socket connect and before transmitting the first HTTP byte."""
            if b_lock is not None:
                b_lock.acquire()
            try:
                cancelled = False
                with self._lock:
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if self._stop_event.is_set() or (
                        cur_entry is not None and cur_entry.get("cancel_requested")
                    ):
                        cancelled = True
                if not cancelled and not eng.is_step_claim_active(run_id, step_id, claim_id=claim_id):
                    cancelled = True
                if cancelled:
                    self._close_http_conn_safely(conn)
                    raise _LocalExecCancelledError("HTTP 步骤在建立连接后发送首字节前已取消")
                with self._lock:
                    cur_entry = self._local_exec_claims.get(claim_key)
                    if cur_entry is not None:
                        cur_entry["http_conn"] = conn
                        if mark_sending:
                            cur_entry["state"] = "sending"
            finally:
                if b_lock is not None:
                    b_lock.release()

        try:
            outcome = execute_http_step(
                method=str(item.get("method") or "GET"),
                url=str(item.get("url") or ""),
                headers=item.get("headers") if isinstance(item.get("headers"), Mapping) else None,
                body=item.get("body"),
                expect_status=item.get("expect_status") or (200,),
                parse_json=bool(item.get("parse_json", True)),
                timeout_sec=item.get("timeout_sec"),
                artifact_dir=Path(artifact_path),
                before_connect=_before_connect,
                before_send=_before_send,
                http_allowlist=eng.config.http_allowlist,
                step_safety=str(item.get("safety") or "read_only"),
                enforce_safety=True,
            )
            self._settle_local_step(run_id, step_id, claim_id, outcome)
        finally:
            with self._lock:
                cur_entry = self._local_exec_claims.pop(claim_key, None)
                if cur_entry is not None:
                    cur_entry["http_conn"] = None
            eng.finish_local_execution(run_id, step_id, claim_id=claim_id)
            if done_ev is not None:
                done_ev.set()

    def _settle_local_step(
        self,
        run_id: str,
        step_id: str,
        claim_id: str,
        outcome: StepExecOutcome,
    ) -> None:
        engine = self._engine()
        try:
            if outcome.ok:
                engine.step_done(
                    run_id,
                    step_id,
                    summary=outcome.summary or "已完成",
                    output_data=outcome.output,
                    claim_id=claim_id,
                )
            else:
                engine.step_fail(
                    run_id,
                    step_id,
                    error=outcome.error or "执行失败",
                    claim_id=claim_id,
                )
        except (EngineConflictError, EngineError) as exc:
            # If output_schema validation failed on step_done, record as step_fail so retries/alerts fire
            if outcome.ok and "output_schema" in str(exc):
                try:
                    engine.step_fail(run_id, step_id, error=str(exc), claim_id=claim_id)
                except (EngineConflictError, EngineError):
                    pass

    def _run_agent_spawn(
        self,
        run_id: str,
        step_id: str,
        claim_id: str,
        worker_name: str,
        artifact_path: str,
        item: Dict[str, Any],
        topic: Optional[str],
    ) -> None:
        eng = self._engine()
        # 1. Atomically gate spawn against concurrent cancel/reap BEFORE issuing `collie spawn`.
        gate = eng.begin_agent_spawn(run_id, step_id, claim_id=claim_id)
        if not gate.get("allowed"):
            return

        prompt = build_agent_settlement_prompt(
            rendered_prompt=str(item.get("rendered_prompt") or ""),
            run_id=run_id,
            step_id=step_id,
            claim_id=claim_id,
            artifact_path=artifact_path,
            output_schema=item.get("output_schema") if isinstance(item.get("output_schema"), Mapping) else None,
            collie_wf_bin=self.collie_wf_bin,
        )
        spawn_caps = dict(self._spawn_capabilities_fn(self.collie_bin))
        if spawn_caps.get("probed") and not spawn_caps.get("no_turn_end_wake"):
            cap_err = (
                f"自治静默派发要求 Collie ({self.collie_bin}) 支持 --no-turn-end-wake 能力；"
                "拒绝降级派发会唤醒 Router 的普通 Worker，请升级 Collie (>= 0.5.1) 或切换为 execution_mode: router_managed"
            )
            eng.finish_agent_spawn(run_id, step_id, claim_id=claim_id, returncode=-1)
            try:
                eng.step_fail(
                    run_id,
                    step_id,
                    error=cap_err,
                    no_retry=True,
                    claim_id=claim_id,
                )
            except (EngineConflictError, EngineError):
                pass
            return

        use_oneshot = bool(spawn_caps.get("oneshot", True))
        use_no_wake = True
        argv = build_collie_spawn_argv(
            collie_bin=self.collie_bin,
            worker_name=worker_name,
            worker_kind=item.get("worker_kind"),
            model=item.get("model"),
            effort=item.get("effort"),
            cwd=item.get("cwd"),
            machine=item.get("machine"),
            topic=topic,
            oneshot=use_oneshot,
            no_turn_end_wake=use_no_wake,
        )
        art_dir = Path(artifact_path)
        try:
            art_dir.mkdir(parents=True, exist_ok=True)
            (art_dir / "prompt.md").write_text(prompt, encoding="utf-8")
        except OSError:
            pass

        spawn_timed_out = False
        try:
            res = self.cli_runner(argv, prompt, 30.0)
        except subprocess.TimeoutExpired as exc:
            spawn_timed_out = True
            res = CommandResult(returncode=-1, stderr=f"collie spawn timed out: {exc}")
        except Exception as exc:
            res = CommandResult(returncode=-1, stderr=str(exc))

        unsupported_silent_flag = bool(
            not spawn_timed_out
            and res.returncode != 0
            and _UNKNOWN_SPAWN_FLAG_RE.search(f"{res.stderr or ''}\n{res.stdout or ''}")
        )

        try:
            (art_dir / "spawn.log").write_text(
                json.dumps(
                    {
                        "argv": argv,
                        "returncode": res.returncode,
                        "timed_out": spawn_timed_out,
                        "stdout": res.stdout[:4096],
                        "stderr": res.stderr[:4096],
                    },
                    ensure_ascii=False,
                    indent=2,
                )
                + "\n",
                encoding="utf-8",
            )
        except OSError:
            pass

        # Parse any identity fields printed by `collie spawn` stdout
        spawn_out_text = res.stdout or ""
        sp_inst = _extract_header_instance_id(spawn_out_text)
        sp_pane = _extract_header_pane(spawn_out_text)
        sp_sess = _extract_header_session(spawn_out_text)
        sp_created = _extract_header_created(spawn_out_text)

        fin = eng.finish_agent_spawn(
            run_id,
            step_id,
            claim_id=claim_id,
            returncode=res.returncode,
            instance_id=sp_inst,
            pane_id=sp_pane,
            session_id=sp_sess,
            created=sp_created,
        )

        if fin.get("needs_reap_stop"):
            # Cancel or timeout raced while `collie spawn` was in-flight: now that spawn has
            # returned a definite result, stop the spawned worker and confirm its exit before
            # releasing the reaping fence (never clearing early on an in-flight race).
            reap_entry = fin.get("reaping") if isinstance(fin.get("reaping"), Mapping) else {}
            stop_results = stop_workers(
                [worker_name],
                cli_runner=self.cli_runner,
                collie_bin=self.collie_bin,
                paths=self.paths,
            )
            stopped_ok, stop_err = _is_stop_confirmed(
                stop_results,
                expected_worker=worker_name,
                expected_instance_id=str(reap_entry.get("instance_id") or "").strip() or sp_inst,
                expected_pane_id=str(reap_entry.get("pane_id") or "").strip() or sp_pane,
                expected_session=str(reap_entry.get("session_id") or "").strip() or sp_sess,
                expected_created=str(reap_entry.get("created") or "").strip() or sp_created,
            )
            if stopped_ok:
                try:
                    if fin.get("run_status") == "cancelled":
                        eng.confirm_cancelled_worker_stopped(run_id, step_id, claim_id=claim_id)
                    elif str(reap_entry.get("kind") or "") == "timeout":
                        eng.complete_reaped_step_timeout(run_id, step_id, claim_id=claim_id)
                    else:
                        eng.step_fail(
                            run_id,
                            step_id,
                            error=str(reap_entry.get("reason") or "Worker 在途启动后被取消/回收"),
                            claim_id=claim_id,
                            _from_reaper=True,
                        )
                except (EngineConflictError, EngineError):
                    pass
            else:
                eng.record_step_reap_stop_error(
                    run_id,
                    step_id,
                    claim_id=claim_id,
                    error=stop_err,
                )
            return

        if res.returncode != 0:
            err_tail = (res.stderr.strip() or res.stdout.strip())[:400]
            if unsupported_silent_flag:
                err_msg = (
                    f"自治静默派发失败：Collie 不支持严格静默参数 (--no-turn-end-wake / --oneshot)，"
                    f"拒绝降级为普通 Worker（exit={res.returncode}: {err_tail}）；"
                    "请升级 Collie (>= 0.5.1) 或切换为 execution_mode: router_managed"
                )
            else:
                err_msg = f"collie spawn 失败 (exit={res.returncode}): {err_tail}"
            try:
                eng.step_fail(
                    run_id,
                    step_id,
                    error=err_msg,
                    no_retry=unsupported_silent_flag,
                    claim_id=claim_id,
                )
            except (EngineConflictError, EngineError):
                pass

    @staticmethod
    def _classify_hook_delivery(result: Mapping[str, Any]) -> str:
        """Classify a hook delivery response into delivered, suppressed, retryable, or permanent_error."""
        if result.get("dispatched") is True or result.get("duplicate") is True or result.get("ignored") is True:
            return "delivered"
        if result.get("skipped") is True:
            return "suppressed"
        raw_status = result.get("status")
        if isinstance(raw_status, int) and not isinstance(raw_status, bool):
            if 400 <= raw_status < 500 and raw_status not in (408, 429):
                return "permanent_error"
            if raw_status >= 500 or raw_status in (408, 429):
                return "retryable"
        return "retryable"

    def _notify_boundaries(self, engine: WorkflowEngine) -> List[Dict[str, Any]]:
        """Emit deduped Router hooks ONLY for new autonomous boundary transition events after startup.

        Historical runs already in terminal or waiting states prior to dispatcher startup
        have `event_id <= _last_event_id` and are strictly skipped (zero replay on restart).
        Retryable transient HTTP failures are retained in `_pending_notifications` and retried
        with the exact same idempotency key up to `max_notify_retries` attempts without
        prematurely recording `router_notified`.
        """
        notified: List[Dict[str, Any]] = []
        new_events, next_cursor = engine.list_boundary_events_since(self._last_event_id)
        if new_events:
            for ev in new_events:
                pkey = f"ev:{int(ev['event_id'])}"
                if pkey not in self._pending_notifications:
                    self._pending_notifications[pkey] = {
                        "event": dict(ev),
                        "attempts": 0,
                    }
        if next_cursor > self._last_event_id:
            self._last_event_id = next_cursor

        if not self._pending_notifications:
            return notified

        detail_cache: Dict[str, Optional[Dict[str, Any]]] = {}
        for pkey in list(self._pending_notifications.keys()):
            pending = self._pending_notifications.get(pkey)
            if pending is None:
                continue
            ev = pending["event"]
            rid = str(ev["run_id"])
            ev_type = str(ev["event_type"])
            topic = ev.get("topic")

            if rid not in detail_cache:
                try:
                    detail_cache[rid] = engine.get_status(
                        rid, include_events=False, _skip_advance=True, readonly=True
                    )
                except EngineError:
                    detail_cache[rid] = None
            detail = detail_cache[rid]
            if detail is None:
                self._pending_notifications.pop(pkey, None)
                continue

            action: Optional[str] = None
            sid: Optional[str] = None
            nkey: Optional[str] = None
            action_result: Optional[Dict[str, Any]] = None
            pre_suppressed_res: Optional[Dict[str, Any]] = None

            if ev_type == "gate_waiting":
                sid = str(ev.get("step_id") or "")
                st = next((s for s in (detail.get("steps") or []) if s.get("step_id") == sid), None)
                if st is None or st.get("status") != "waiting_gate" or detail.get("status") not in ("waiting_gate", "running"):
                    self._pending_notifications.pop(pkey, None)
                    continue
                gen = int(st.get("generation") or 0)
                nkey = f"waiting_gate:{rid}:{sid}:g{gen}"
                action = "waiting_gate"
                action_result = st

            elif ev_type == "step_failed_terminal":
                sid = str(ev.get("step_id") or "")
                st = next((s for s in (detail.get("steps") or []) if s.get("step_id") == sid), None)
                if st is None or st.get("status") != "failed":
                    self._pending_notifications.pop(pkey, None)
                    continue
                gen = int(st.get("generation") or 0)
                att = int(st.get("attempt") or 0)
                nkey = f"step_failed:{rid}:{sid}:g{gen}:a{att}"
                action = "step_failed"
                action_result = st

            elif ev_type == "run_completed":
                if detail.get("status") != "completed":
                    self._pending_notifications.pop(pkey, None)
                    continue
                fin = str(detail.get("finished_at") or "")
                nkey = f"run_completed:{rid}:{fin}"
                action = "run_completed"
                action_result = {"status": "completed"}
                suppress_steps = find_suppress_router_wake_steps(detail)
                if suppress_steps:
                    sid = suppress_steps[0] if len(suppress_steps) == 1 else None
                    pre_suppressed_res = {
                        "dispatched": False,
                        "skipped": True,
                        "action": "run_completed",
                        "reason": "suppress_router_wake",
                        "suppressed_by_steps": suppress_steps,
                    }
            else:
                self._pending_notifications.pop(pkey, None)
                continue

            assert action is not None and nkey is not None
            if self._already_notified(engine, rid, nkey):
                self._pending_notifications.pop(pkey, None)
                continue
            with self._lock:
                if nkey in self._exhausted_notify_keys:
                    self._pending_notifications.pop(pkey, None)
                    continue

            if pre_suppressed_res is not None:
                self._mark_notified(engine, rid, nkey, action=action, step_id=sid, result=pre_suppressed_res)
                self._pending_notifications.pop(pkey, None)
                entry_out: Dict[str, Any] = {"run_id": rid, "action": action, "hook": pre_suppressed_res}
                if sid is not None and action != "run_completed":
                    entry_out["step_id"] = sid
                notified.append(entry_out)
                continue

            idem_key = f"workflow-runner:{nkey}"
            try:
                res = self.hook_notifier(
                    self.paths.collie_dir,
                    action=action,
                    run_detail=detail,
                    action_result=action_result,
                    idempotency_key=idem_key,
                    topic=topic,
                    execution_mode="autonomous",
                    dispatcher_active=True,
                )
            except Exception as exc:
                res = {
                    "dispatched": False,
                    "status": 502,
                    "action": action,
                    "idempotency_key": idem_key,
                    "error": str(exc)[:300],
                }

            classification = self._classify_hook_delivery(res if isinstance(res, Mapping) else {})
            if classification in ("delivered", "suppressed"):
                self._mark_notified(engine, rid, nkey, action=action, step_id=sid, result=res)
                self._pending_notifications.pop(pkey, None)
                entry_out = {"run_id": rid, "action": action, "hook": res}
                if sid is not None and action != "run_completed":
                    entry_out["step_id"] = sid
                notified.append(entry_out)
            elif classification == "retryable":
                pending["attempts"] = int(pending.get("attempts") or 0) + 1
                if pending["attempts"] >= self.max_notify_retries:
                    self._pending_notifications.pop(pkey, None)
                    with self._lock:
                        self._exhausted_notify_keys.add(nkey)
                    engine.record_router_notify_failed(
                        rid,
                        nkey,
                        action=action,
                        step_id=sid,
                        attempts=pending["attempts"],
                        status=res.get("status") if isinstance(res.get("status"), int) else None,
                        error=str(res.get("error") or res.get("reason") or "retry_exhausted"),
                        permanent=False,
                    )
            else:
                self._pending_notifications.pop(pkey, None)
                with self._lock:
                    self._exhausted_notify_keys.add(nkey)
                engine.record_router_notify_failed(
                    rid,
                    nkey,
                    action=action,
                    step_id=sid,
                    attempts=int(pending.get("attempts") or 0) + 1,
                    status=res.get("status") if isinstance(res.get("status"), int) else None,
                    error=str(res.get("error") or res.get("reason") or "permanent_error"),
                    permanent=True,
                )

        return notified

    def _already_notified(self, engine: WorkflowEngine, run_id: str, notify_key: str) -> bool:
        with self._lock:
            if notify_key in self._notified_keys:
                return True
        if engine.has_router_notified(run_id, notify_key):
            with self._lock:
                self._notified_keys.add(notify_key)
            return True
        return False

    def _mark_notified(
        self,
        engine: WorkflowEngine,
        run_id: str,
        notify_key: str,
        *,
        action: str,
        step_id: Optional[str],
        result: Mapping[str, Any],
    ) -> None:
        with self._lock:
            self._notified_keys.add(notify_key)
        try:
            raw_suppressed = result.get("suppressed_by_steps")
            suppressed_steps = (
                [str(s) for s in raw_suppressed if str(s).strip()]
                if isinstance(raw_suppressed, list)
                else None
            )
            engine.record_router_notified(
                run_id,
                notify_key,
                action=action,
                step_id=step_id,
                dispatched=bool(result.get("dispatched")),
                skipped=bool(result.get("skipped")),
                reason=str(result.get("reason") or "").strip() or None,
                suppressed_by_steps=suppressed_steps,
            )
        except Exception:
            pass
