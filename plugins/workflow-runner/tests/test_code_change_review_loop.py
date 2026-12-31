"""Validation and isolated sandbox execution tests for `workflows/code-change-review-loop.yaml`."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import pytest

from workflow_runner import engines as wf_engines
from workflow_runner.config import load_config
from workflow_runner.engine import EngineError, WorkflowEngine, validate_output_against_schema
from workflow_runner.executor import CommandResult, WorkflowDispatcher
from workflow_runner.paths import RuntimePaths, ensure_runtime_dirs, resolve_paths
from workflow_runner.schema import (
    HIGH_RISK_SAFETY_LEVELS,
    compute_dag_layout,
    load_workflow_file,
    parse_workflow_yaml,
    serialize_workflow_yaml,
    validate_inputs,
)
from workflow_runner.server import WorkflowApp
from workflow_runner.store import WorkflowStore

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_YAML = REPO_ROOT / "workflows" / "code-change-review-loop.yaml"


def _git(repo: Path, *args: str) -> str:
    env = {
        **os.environ,
        "GIT_AUTHOR_NAME": "Test Author",
        "GIT_AUTHOR_EMAIL": "test@example.com",
        "GIT_COMMITTER_NAME": "Test Author",
        "GIT_COMMITTER_EMAIL": "test@example.com",
        "GIT_CONFIG_NOSYSTEM": "1",
    }
    proc = subprocess.run(
        ["git", *args],
        cwd=str(repo),
        env=env,
        capture_output=True,
        text=True,
        check=True,
    )
    return proc.stdout


def _make_temp_git_repo(base_dir: Path, *, with_local_diff: bool = True) -> Path:
    repo = base_dir / "sample_repo"
    repo.mkdir(parents=True, exist_ok=True)
    _git(repo, "init", "-b", "main")
    (repo / "app.py").write_text("def add(a, b):\n    return a + b\n", encoding="utf-8")
    _git(repo, "add", "app.py")
    _git(repo, "commit", "-m", "initial commit")
    if with_local_diff:
        (repo / "app.py").write_text(
            "def add(a, b):\n    return a + b\n\ndef sub(a, b):\n    return a - b\n",
            encoding="utf-8",
        )
    return repo


@pytest.fixture()
def isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> RuntimePaths:
    """Strictly isolate HOME, COLLIE_HOME, state/workflows dirs, and disable Hub calls."""
    home = tmp_path / "home"
    collie_dir = home / ".collie"
    state_dir = collie_dir / "workflow-runner"
    wf_dir = collie_dir / "workflows"
    home.mkdir(parents=True, exist_ok=True)

    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("COLLIE_HOME", str(collie_dir))
    monkeypatch.setenv("COLLIE_DIR", str(collie_dir))
    monkeypatch.setenv("COLLIE_WF_STATE_DIR", str(state_dir))
    monkeypatch.setenv("COLLIE_WF_WORKFLOWS_DIR", str(wf_dir))
    monkeypatch.setenv("COLLIE_HUB_URL", "")
    wf_engines.clear_engine_cache()

    paths = resolve_paths()
    ensure_runtime_dirs(paths)
    WorkflowStore(paths.db_path).init_db()
    shutil.copy2(WORKFLOW_YAML, paths.workflows_dir / WORKFLOW_YAML.name)
    yield paths
    wf_engines.clear_engine_cache()


def _setup_sandbox(
    paths: RuntimePaths,
) -> Tuple[
    WorkflowEngine,
    WorkflowDispatcher,
    WorkflowApp,
    List[Tuple[List[str], Optional[str]]],
    List[Dict[str, Any]],
]:
    spawn_calls: List[Tuple[List[str], Optional[str]]] = []
    hook_calls: List[Dict[str, Any]] = []

    def fake_cli(argv: List[str], stdin_text: Optional[str], timeout_sec: float) -> CommandResult:
        spawn_calls.append((list(argv), stdin_text))
        return CommandResult(returncode=0, stdout="spawned ok\n")

    def fake_hook(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
        hook_calls.append({"collie_dir": str(collie_dir), **kwargs})
        return {"dispatched": True, "status": 202, "action": kwargs.get("action")}

    dispatcher = WorkflowDispatcher(
        paths=paths,
        tick_interval_sec=0.1,
        reap_interval_sec=300.0,
        cli_runner=fake_cli,
        hook_notifier=fake_hook,
        collie_bin="/mock/collie",
        collie_wf_bin="/mock/collie-wf",
    )
    app = WorkflowApp(paths=paths, hook_notifier=fake_hook, dispatcher=dispatcher)
    engine = WorkflowEngine(paths=paths, config=load_config(paths))
    return engine, dispatcher, app, spawn_calls, hook_calls


def _step_row(engine: WorkflowEngine, run_id: str, step_id: str) -> Dict[str, Any]:
    status = engine.get_status(run_id)
    return next(s for s in status["steps"] if s["step_id"] == step_id)


# ---------------------------------------------------------------------------
# 1. Static schema, DAG, ancestor, expression, output_schema, and safety tests
# ---------------------------------------------------------------------------


def test_workflow_schema_dag_ancestor_roundtrip_and_safety(isolated_env: RuntimePaths) -> None:
    assert os.environ.get("COLLIE_HUB_URL") == ""
    spec = load_workflow_file(WORKFLOW_YAML)

    assert spec.id == "code-change-review-loop"
    assert spec.status == "active"
    assert spec.execution_mode == "autonomous"
    assert list(spec.topo_order) == [
        "collect_and_test",
        "auto_fix",
        "independent_review",
        "deliver_gate",
        "blocked_gate",
    ]

    smap = spec.step_map()
    assert smap["collect_and_test"].type == "shell"
    assert smap["collect_and_test"].safety == "read_only"
    assert smap["collect_and_test"].parse_json is True
    assert smap["collect_and_test"].command is not None
    assert "shell_quote" in smap["collect_and_test"].command

    assert smap["auto_fix"].type == "agent"
    assert smap["auto_fix"].safety == "local_write"
    assert smap["auto_fix"].worker_kind == "claude"
    assert smap["auto_fix"].model is None
    assert smap["auto_fix"].needs == ("collect_and_test",)
    assert smap["auto_fix"].when is not None and "run.generation" in smap["auto_fix"].when

    assert smap["independent_review"].type == "agent"
    assert smap["independent_review"].safety == "read_only"
    assert smap["independent_review"].worker_kind == "codex"
    assert smap["independent_review"].model is None
    assert set(smap["independent_review"].needs) == {"collect_and_test", "auto_fix"}
    assert smap["independent_review"].reopen_on is not None
    assert smap["independent_review"].reopen_on.target == "auto_fix"
    assert smap["independent_review"].reopen_on.max_loops == 2
    assert "output.p0_count > 0" in smap["independent_review"].reopen_on.when
    assert "auto_fix" in spec.ancestors_of("independent_review")

    assert smap["deliver_gate"].type == "gate"
    assert smap["deliver_gate"].safety == "read_only"
    assert set(smap["deliver_gate"].needs) == {"collect_and_test", "auto_fix", "independent_review"}
    assert smap["deliver_gate"].when is not None and "auto_fix.output.test_ok" in smap["deliver_gate"].when
    assert len(smap["deliver_gate"].options) == 3
    assert smap["deliver_gate"].timeout_sec is None

    assert smap["blocked_gate"].type == "gate"
    assert smap["blocked_gate"].safety == "read_only"
    assert set(smap["blocked_gate"].needs) == {"collect_and_test", "auto_fix", "independent_review"}
    assert smap["blocked_gate"].when is not None and "not steps.auto_fix.output.test_ok" in smap["blocked_gate"].when
    assert [o.value for o in smap["blocked_gate"].options] == ["request_fix", "defer"]
    assert smap["blocked_gate"].timeout_sec is None

    # DAG layout and reopen_edges metadata
    dag = compute_dag_layout(spec)
    assert dag["stats"]["shell_steps"] == 1
    assert dag["stats"]["agent_steps"] == 2
    assert dag["stats"]["gate_steps"] == 2
    assert dag["reopen_edges"] == [
        {
            "from": "independent_review",
            "to": "auto_fix",
            "when": "{{ output.p0_count > 0 }}",
            "max_loops": 2,
        }
    ]

    # Safety invariants: zero prod_write/external_send, zero allow_auto_write, no automatic git push
    for st in spec.steps:
        assert st.safety not in HIGH_RISK_SAFETY_LEVELS
        assert st.allow_auto_write is False
        if st.type == "shell":
            cmd_blob = (st.command or "") + " " + " ".join(st.argv or ())
            assert not re.search(r"\bgit\s+push\b", cmd_blob)
    assert "git push" in smap["auto_fix"].prompt and "严禁" in smap["auto_fix"].prompt
    assert "git push" in smap["independent_review"].prompt and "严禁" in smap["independent_review"].prompt

    # Input validation defaults & required checks
    resolved = validate_inputs(spec, {"repo_path": "/tmp/demo-repo"})
    assert resolved == {
        "repo_path": "/tmp/demo-repo",
        "base_ref": "main",
        "test_cmd": "pytest -q",
    }

    # Output schema validation for independent_review
    review_schema = smap["independent_review"].output_schema
    assert review_schema is not None
    validate_output_against_schema(
        "independent_review",
        {"p0_count": 0, "p1_count": 1, "verdict": "approve", "summary": "Clean diff"},
        review_schema,
    )
    with pytest.raises(EngineError):
        validate_output_against_schema(
            "independent_review",
            {"p0_count": "0", "p1_count": 0, "verdict": "approve", "summary": "bad type"},
            review_schema,
        )
    with pytest.raises(EngineError):
        validate_output_against_schema(
            "independent_review",
            {"p0_count": 0, "p1_count": 0, "verdict": "ship_it", "summary": "bad enum"},
            review_schema,
        )
    with pytest.raises(EngineError):
        validate_output_against_schema(
            "independent_review",
            {"p0_count": 0, "verdict": "approve"},
            review_schema,
        )

    # Canonical YAML round-trip preserves structure and reopen_on
    rt = parse_workflow_yaml(serialize_workflow_yaml(spec))
    assert rt.id == spec.id
    assert rt.topo_order == spec.topo_order
    assert rt.step_map()["independent_review"].reopen_on == spec.step_map()["independent_review"].reopen_on
    assert rt.step_map()["independent_review"].worker_kind == "codex"
    assert rt.step_map()["independent_review"].model is None


# ---------------------------------------------------------------------------
# 2. Isolated sandbox execution: Happy path
# ---------------------------------------------------------------------------


def test_happy_path_diff_tests_pass_skip_fix_review_approve_gate(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, spawn_calls, hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": f"{sys.executable} -c 'import app; assert app.add(1, 2) == 3'",
                },
                "topic": "dogfood-happy",
            }
        )
        rid = started["started"]["run_id"]
        assert started["hook"]["dispatched"] is False
        assert len(hook_calls) == 0

        # Tick 1: real shell step executes in temp git repo -> auto_fix skipped
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        collect_row = _step_row(engine, rid, "collect_and_test")
        assert collect_row["status"] == "completed"
        assert collect_row["output"]["has_diff"] is True
        assert collect_row["output"]["test_ok"] is True
        assert collect_row["output"]["test_exit_code"] == 0
        assert "app.py" in collect_row["output"]["diff_stat"]
        assert _step_row(engine, rid, "auto_fix")["status"] == "skipped"
        assert len(hook_calls) == 0

        # Tick 2: independent_review dispatched with codex (default model), 0 intermediate Router hooks
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 1
        assert len(hook_calls) == 0
        argv, prompt = spawn_calls[0]
        assert argv[argv.index("--kind") + 1] == "codex"
        assert "--model" not in argv
        assert "--oneshot" in argv
        assert "--no-turn-end-wake" in argv
        assert prompt is not None and "p0_count" in prompt

        # Settle independent_review with p0_count=0 -> enters deliver_gate
        review_claim = _step_row(engine, rid, "independent_review")["claim_id"]
        done = engine.step_done(
            rid,
            "independent_review",
            summary="No P0 found",
            output_data={
                "p0_count": 0,
                "p1_count": 0,
                "verdict": "approve",
                "summary": "Diff is clean and tests pass",
            },
            claim_id=review_claim,
        )
        assert done["reopen_triggered"] is False
        assert done["run_status"] == "waiting_gate"
        assert done["waiting_gates"] == ["deliver_gate"]

        # Tick 3: emits waiting_gate boundary hook ONLY (no intermediate hooks)
        dispatcher.tick()
        assert [h["action"] for h in hook_calls] == ["waiting_gate"]

        # Approve deliver_gate -> run completes cleanly
        dec = app.gate_decide(rid, "deliver_gate", {"choice": "批准交付 / 准备推送与提 PR"})
        assert dec["result"]["run_status"] == "completed"
        assert engine.get_status(rid)["status"] == "completed"
        dispatcher.tick()
        assert [h["action"] for h in hook_calls] == ["waiting_gate", "run_completed"]
    finally:
        dispatcher.stop()


# ---------------------------------------------------------------------------
# 3. Isolated sandbox execution: Reopen self-healing loop (p0=1 -> auto_fix -> p0=0)
# ---------------------------------------------------------------------------


def test_reopen_self_healing_loop_targets_auto_fix_and_converges(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, spawn_calls, hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": f"{sys.executable} -c 'import app; assert app.sub(5, 2) == 3'",
                },
                "topic": "dogfood-reopen",
            }
        )
        rid = started["started"]["run_id"]

        # Run shell step -> auto_fix skipped on gen 0 -> independent_review dispatched
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert _step_row(engine, rid, "auto_fix")["status"] == "skipped"

        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 1
        assert len(hook_calls) == 0

        # Round 0 independent_review finds p0_count=1 -> bounded reopen_on targets auto_fix
        review_claim_0 = _step_row(engine, rid, "independent_review")["claim_id"]
        d0 = engine.step_done(
            rid,
            "independent_review",
            summary="1 P0 issue found",
            output_data={
                "p0_count": 1,
                "p1_count": 1,
                "verdict": "request_changes",
                "summary": "Missing input guard in sub()",
            },
            claim_id=review_claim_0,
        )
        assert d0["reopen_triggered"] is True
        assert d0["reopen_target"] == "auto_fix"
        assert d0["loop_count"] == 1
        assert d0["ready_steps"] == ["auto_fix"]

        # Tick dispatches auto_fix (gen 1) via claude (default model) with 0 Router hooks
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 2
        assert len(hook_calls) == 0
        fix_argv, fix_prompt = spawn_calls[1]
        assert fix_argv[fix_argv.index("--kind") + 1] == "claude"
        assert "--model" not in fix_argv
        assert "-g1a1" in fix_argv[fix_argv.index("--name") + 1]
        assert fix_prompt is not None and "Generation: `1`" in fix_prompt

        fix_claim = _step_row(engine, rid, "auto_fix")["claim_id"]
        engine.step_done(
            rid,
            "auto_fix",
            summary="Fixed P0 guard and re-ran tests",
            output_data={"fixed": True, "test_ok": True, "summary": "Fixed guard"},
            claim_id=fix_claim,
        )

        # Tick dispatches second independent_review -> returns p0_count=0 -> enters deliver_gate
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 3
        assert len(hook_calls) == 0

        review_claim_1 = _step_row(engine, rid, "independent_review")["claim_id"]
        d1 = engine.step_done(
            rid,
            "independent_review",
            summary="All P0 resolved",
            output_data={
                "p0_count": 0,
                "p1_count": 0,
                "verdict": "approve",
                "summary": "Verified P0 fix cleanly",
            },
            claim_id=review_claim_1,
        )
        assert d1["reopen_triggered"] is False
        assert d1["loop_count"] == 1
        assert d1["run_status"] == "waiting_gate"
        assert d1["waiting_gates"] == ["deliver_gate"]

        dispatcher.tick()
        assert [h["action"] for h in hook_calls] == ["waiting_gate"]
    finally:
        dispatcher.stop()


# ---------------------------------------------------------------------------
# 4. Isolated sandbox execution: Loop cap boundary (max_loops=2)
# ---------------------------------------------------------------------------


def test_loop_cap_boundary_stops_after_max_loops_and_enters_deliver_gate(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, spawn_calls, hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": "",
                },
                "topic": "dogfood-loop-cap",
            }
        )
        rid = started["started"]["run_id"]

        # Shell step passes (empty test_cmd skipped) -> auto_fix skipped on gen 0
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert _step_row(engine, rid, "collect_and_test")["status"] == "completed"
        assert _step_row(engine, rid, "auto_fix")["status"] == "skipped"

        # Loop 1 & Loop 2: independent_review returns p0_count=1 twice -> reopens auto_fix twice
        for expected_loop in (1, 2):
            dispatcher.tick()
            assert dispatcher.wait_idle(timeout=5.0)
            review_claim = _step_row(engine, rid, "independent_review")["claim_id"]
            res = engine.step_done(
                rid,
                "independent_review",
                summary=f"Still P0 round {expected_loop}",
                output_data={
                    "p0_count": 1,
                    "p1_count": 0,
                    "verdict": "request_changes",
                    "summary": f"Unresolved P0 #{expected_loop}",
                },
                claim_id=review_claim,
            )
            assert res["reopen_triggered"] is True
            assert res["reopen_target"] == "auto_fix"
            assert res["loop_count"] == expected_loop
            assert res["ready_steps"] == ["auto_fix"]

            # Execute reopened auto_fix
            dispatcher.tick()
            assert dispatcher.wait_idle(timeout=5.0)
            fix_claim = _step_row(engine, rid, "auto_fix")["claim_id"]
            engine.step_done(
                rid,
                "auto_fix",
                summary=f"Attempted fix {expected_loop}",
                output_data={"fixed": True, "test_ok": True, "summary": f"Attempt {expected_loop}"},
                claim_id=fix_claim,
            )

        assert len(hook_calls) == 0

        # Round 3 (after max_loops=2 exhausted): independent_review STILL returns p0_count=1 -> MUST NOT loop again
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        review_claim_final = _step_row(engine, rid, "independent_review")["claim_id"]
        final_res = engine.step_done(
            rid,
            "independent_review",
            summary="Still P0 after cap",
            output_data={
                "p0_count": 1,
                "p1_count": 0,
                "verdict": "request_changes",
                "summary": "Needs human decision after 2 auto-fix loops",
            },
            claim_id=review_claim_final,
        )
        assert final_res["reopen_triggered"] is False
        assert final_res["loop_count"] == 2
        assert final_res["run_status"] == "waiting_gate"
        assert final_res["waiting_gates"] == ["blocked_gate"]
        assert _step_row(engine, rid, "deliver_gate")["status"] == "skipped"
        assert _step_row(engine, rid, "blocked_gate")["status"] == "waiting_gate"

        # approve_deliver MUST NOT be selectable when P0 > 0 or verdict == request_changes
        with pytest.raises(Exception):
            engine.gate_decide(rid, "blocked_gate", choice="approve_deliver", expected_generation=2)

        events = engine.store.get_events(rid)
        assert any(ev["event_type"] == "step_reopen_limit_reached" for ev in events)

        dispatcher.tick()
        assert [h["action"] for h in hook_calls] == ["waiting_gate"]
    finally:
        dispatcher.stop()


def test_request_changes_with_zero_p0_routes_to_blocked_gate(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, _spawn_calls, _hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": f"{sys.executable} -c 'import app; assert app.add(1, 2) == 3'",
                },
                "topic": "dogfood-req-changes",
            }
        )
        rid = started["started"]["run_id"]
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)

        review_claim = _step_row(engine, rid, "independent_review")["claim_id"]
        res = engine.step_done(
            rid,
            "independent_review",
            summary="No P0 but blocking P1s request changes",
            output_data={
                "p0_count": 0,
                "p1_count": 3,
                "verdict": "request_changes",
                "summary": "Multiple P1 issues require fixes before delivery",
            },
            claim_id=review_claim,
        )
        assert res["reopen_triggered"] is False
        assert res["run_status"] == "waiting_gate"
        assert res["waiting_gates"] == ["blocked_gate"]
        assert _step_row(engine, rid, "deliver_gate")["status"] == "skipped"
    finally:
        dispatcher.stop()


# ---------------------------------------------------------------------------
# 5. Isolated sandbox execution: Test-failure path triggers auto_fix before independent_review
# ---------------------------------------------------------------------------


def test_test_failure_path_triggers_auto_fix_before_independent_review(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, spawn_calls, hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": f"{sys.executable} -c 'import sys; print(\"ASSERTION FAILED\"); sys.exit(1)'",
                },
                "topic": "dogfood-test-fail",
            }
        )
        rid = started["started"]["run_id"]

        # Tick 1: shell step runs failing test_cmd -> test_ok=False -> auto_fix becomes ready (NOT skipped)
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        collect_row = _step_row(engine, rid, "collect_and_test")
        assert collect_row["status"] == "completed"
        assert collect_row["output"]["test_ok"] is False
        assert collect_row["output"]["test_exit_code"] == 1
        assert "ASSERTION FAILED" in collect_row["output"]["test_output"]
        assert _step_row(engine, rid, "auto_fix")["status"] == "pending"
        assert _step_row(engine, rid, "independent_review")["status"] == "pending"

        # Tick 2: auto_fix is dispatched FIRST (gen 0) before independent_review
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 1
        fix_argv, fix_prompt = spawn_calls[0]
        assert "auto-fix" in fix_argv[fix_argv.index("--name") + 1] or "auto_fix" in fix_argv[fix_argv.index("--name") + 1]
        assert fix_argv[fix_argv.index("--kind") + 1] == "claude"
        assert "--model" not in fix_argv
        assert fix_prompt is not None and "test_ok=false" in fix_prompt
        assert len(hook_calls) == 0

        # Complete auto_fix -> independent_review becomes ready next
        fix_claim = _step_row(engine, rid, "auto_fix")["claim_id"]
        d_fix = engine.step_done(
            rid,
            "auto_fix",
            summary="Fixed failing unit test",
            output_data={"fixed": True, "test_ok": True, "summary": "Fixed test failure"},
            claim_id=fix_claim,
        )
        assert d_fix["ready_steps"] == ["independent_review"]

        # Tick 3: independent_review dispatched -> returns p0_count=0 -> enters deliver_gate
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert len(spawn_calls) == 2
        assert spawn_calls[1][0][spawn_calls[1][0].index("--kind") + 1] == "codex"
        assert len(hook_calls) == 0

        review_claim = _step_row(engine, rid, "independent_review")["claim_id"]
        d_review = engine.step_done(
            rid,
            "independent_review",
            summary="Review passed after test fix",
            output_data={
                "p0_count": 0,
                "p1_count": 0,
                "verdict": "approve",
                "summary": "Test fix looks solid",
            },
            claim_id=review_claim,
        )
        assert d_review["run_status"] == "waiting_gate"
        assert d_review["waiting_gates"] == ["deliver_gate"]

        dispatcher.tick()
        assert [h["action"] for h in hook_calls] == ["waiting_gate"]
    finally:
        dispatcher.stop()


# ---------------------------------------------------------------------------
# 6. Isolated sandbox execution: Regression in auto_fix blocks delivery gate
# ---------------------------------------------------------------------------


def test_auto_fix_test_regression_blocks_delivery_and_opens_blocked_gate(
    isolated_env: RuntimePaths, tmp_path: Path
) -> None:
    repo = _make_temp_git_repo(tmp_path, with_local_diff=True)
    engine, dispatcher, app, spawn_calls, hook_calls = _setup_sandbox(isolated_env)
    try:
        started = app.start_run(
            {
                "workflow_id": "code-change-review-loop",
                "inputs": {
                    "repo_path": str(repo),
                    "base_ref": "main",
                    "test_cmd": f"{sys.executable} -c 'import app; assert app.add(1, 2) == 3'",
                },
                "topic": "dogfood-regression",
            }
        )
        rid = started["started"]["run_id"]

        # Gen 0: initial shell tests PASS -> auto_fix skipped -> independent_review finds P0 -> reopens auto_fix
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        assert _step_row(engine, rid, "collect_and_test")["output"]["test_ok"] is True
        assert _step_row(engine, rid, "auto_fix")["status"] == "skipped"

        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        rev_claim = _step_row(engine, rid, "independent_review")["claim_id"]
        d0 = engine.step_done(
            rid,
            "independent_review",
            summary="Found P0",
            output_data={
                "p0_count": 1,
                "p1_count": 0,
                "verdict": "request_changes",
                "summary": "P0 bug needs fix",
            },
            claim_id=rev_claim,
        )
        assert d0["reopen_triggered"] is True
        assert d0["ready_steps"] == ["auto_fix"]

        # Gen 1: auto_fix runs and introduces a test regression (`test_ok=False`)
        dispatcher.tick()
        assert dispatcher.wait_idle(timeout=5.0)
        fix_claim = _step_row(engine, rid, "auto_fix")["claim_id"]
        d_fix = engine.step_done(
            rid,
            "auto_fix",
            summary="Attempted fix but unit tests regressed",
            output_data={
                "fixed": False,
                "test_ok": False,
                "summary": "Regression in test_auth: AssertionError",
            },
            claim_id=fix_claim,
        )
        assert d_fix["run_status"] == "waiting_gate"
        assert d_fix["waiting_gates"] == ["blocked_gate"]

        # independent_review and deliver_gate MUST be skipped; blocked_gate opens without approve option
        assert _step_row(engine, rid, "independent_review")["status"] == "skipped"
        assert _step_row(engine, rid, "deliver_gate")["status"] == "skipped"
        blocked = _step_row(engine, rid, "blocked_gate")
        assert blocked["status"] == "waiting_gate"
        assert "test_ok=false" in (blocked["rendered_prompt"] or "").lower()
        assert "Regression in test_auth" in (blocked["rendered_prompt"] or "")
        assert [o["value"] for o in blocked["option_details"]] == ["request_fix", "defer"]

        # Submitting by stable value (`defer`) settles cleanly without offering delivery approval
        dec = app.gate_decide(
            rid,
            "blocked_gate",
            {"choice": "defer", "expected_generation": blocked["generation"]},
        )
        assert dec["result"]["choice"] == "暂缓搁置"
        assert dec["result"]["choice_value"] == "defer"
        assert dec["result"]["run_status"] == "completed"
    finally:
        dispatcher.stop()
