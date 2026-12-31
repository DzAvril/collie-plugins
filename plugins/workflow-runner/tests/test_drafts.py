"""Comprehensive unit tests for M1: workflow drafts, atomic patch engine, semantic diff, from-topic collector, CLI, and REST API."""

from __future__ import annotations

import io
import json
import os
import shutil
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple
from unittest import mock

import wf_cli
from workflow_runner.config import load_config
from workflow_runner.drafts import (
    MAX_REVISIONS,
    DraftConflictError,
    DraftError,
    DraftNotFoundError,
    DraftValidationError,
    approve_draft,
    archive_workflow,
    build_review_url,
    build_run_url,
    collect_from_topic,
    create_draft,
    diff_draft,
    discard_draft,
    get_draft,
    list_drafts,
    list_revisions,
    patch_draft,
    reject_draft,
)
from workflow_runner.paths import RuntimePaths, ensure_runtime_dirs, resolve_paths
from workflow_runner.server import WorkflowApp, WorkflowHTTPServer


def _sample_workflow_dict(wf_id: str = "demo-loop") -> Dict[str, Any]:
    return {
        "id": wf_id,
        "name": "示例审阅流",
        "version": "1.0.0",
        "description": "用于测试草案与 Diff",
        "tags": ["test"],
        "inputs": {
            "repo": {"type": "string", "required": True, "description": "仓库路径"},
        },
        "defaults": {
            "worker_kind": "claude",
            "effort": "high",
            "timeout_sec": 300,
        },
        "steps": [
            {
                "id": "collect",
                "title": "采集上下文",
                "type": "auto",
                "needs": [],
                "safety": "read_only",
                "prompt": "只读扫描仓库 `{{ inputs.repo }}`\n输出摘要。",
            },
            {
                "id": "review",
                "title": "独立审查",
                "type": "auto",
                "needs": ["collect"],
                "safety": "read_only",
                "prompt": "审查 `{{ inputs.repo }}` 的结果：{{ steps.collect.summary }}",
            },
            {
                "id": "deliver_gate",
                "title": "交付拍板",
                "type": "gate",
                "needs": ["review"],
                "safety": "read_only",
                "prompt": "审查结果：{{ steps.review.summary }}",
                "options": [
                    {"label": "通过交付"},
                    {"label": "退回修改"},
                ],
            },
        ],
    }


class TestDraftsCore(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-drafts-test-"))
        self.home = self.tmp / "home"
        self.collie_dir = self.home / ".collie"
        self.collie_dir.mkdir(parents=True, exist_ok=True)
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(self.collie_dir),
                "COLLIE_DIR": str(self.collie_dir),
                "COLLIE_WF_STATE_DIR": str(self.collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(self.collie_dir / "workflows"),
                "COLLIE_WF_DISPATCHER": "off",
            },
            clear=False,
        )
        self.env_patch.start()
        self.paths = resolve_paths(home=self.home, collie_dir=self.collie_dir)
        ensure_runtime_dirs(self.paths)
        self.cfg = load_config(self.paths)
        self._saved_hub = os.environ.pop("COLLIE_HUB_URL", None)
        self._block_hub_http = mock.patch(
            "workflow_runner.hook._LOOPBACK_OPENER.open",
            side_effect=AssertionError("Test must NEVER perform real HTTP requests to Collie Hub"),
        )
        self._block_hub_http.start()

    def tearDown(self) -> None:
        self._block_hub_http.stop()
        if self._saved_hub is not None:
            os.environ["COLLIE_HUB_URL"] = self._saved_hub
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_runtime_paths_properties_and_backward_compat(self) -> None:
        # Constructor with original 9 fields still works identically
        rp = RuntimePaths(
            home=self.home,
            collie_dir=self.collie_dir,
            workflows_dir=self.collie_dir / "workflows",
            state_dir=self.collie_dir / "workflow-runner",
            config_file=self.collie_dir / "workflow-runner" / "config.json",
            db_path=self.collie_dir / "workflow-runner" / "state.db",
            runs_dir=self.collie_dir / "workflow-runner" / "runs",
            log_file=self.collie_dir / "workflow-runner" / "runner.log",
            cli_bin=self.home / ".local" / "bin" / "collie-wf",
        )
        self.assertEqual(rp.drafts_dir, rp.state_dir / "drafts")
        self.assertEqual(rp.revisions_dir, rp.state_dir / "revisions")
        self.assertTrue(self.paths.drafts_dir.is_dir())
        self.assertTrue(self.paths.revisions_dir.is_dir())

    def test_review_and_run_urls_with_and_without_hub_addr(self) -> None:
        # Fallback when <collie_dir>/addr is absent
        self.assertEqual(
            build_review_url(self.collie_dir, "demo-loop"),
            "/plugins/workflow-runner/?wf=demo-loop&mode=review",
        )
        self.assertEqual(
            build_run_url(self.collie_dir, "run-123"),
            "/plugins/workflow-runner/?run=run-123",
        )

        # With <collie_dir>/addr present
        (self.collie_dir / "addr").write_text("127.0.0.1:17700\n", encoding="utf-8")
        self.assertEqual(
            build_review_url(self.collie_dir, "demo-loop"),
            "http://127.0.0.1:17700/plugins/workflow-runner/?wf=demo-loop&mode=review",
        )
        self.assertEqual(
            build_run_url(self.collie_dir, "run-123"),
            "http://127.0.0.1:17700/plugins/workflow-runner/?run=run-123",
        )

    def test_create_draft_auto_coords_and_rejects_invalid_without_writing(self) -> None:
        (self.collie_dir / "addr").write_text("127.0.0.1:17711", encoding="utf-8")
        res = create_draft(
            self.paths,
            self.cfg,
            "demo-loop",
            spec_dict=_sample_workflow_dict("demo-loop"),
            origin_topic="代码审查流",
            change_note="初始创建",
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["id"], "demo-loop")
        self.assertEqual(
            res["review_url"],
            "http://127.0.0.1:17711/plugins/workflow-runner/?wf=demo-loop&mode=review",
        )
        self.assertTrue(res["validation"]["ok"])
        self.assertEqual(res["semantic_diff"]["kind"], "create")
        self.assertEqual(len(res["semantic_diff"]["steps"]["added"]), 3)
        self.assertEqual(res["draft_meta"]["origin_topic"], "代码审查流")
        self.assertEqual(res["draft_meta"]["change_note"], "初始创建")

        # Topological coordinates auto-filled cleanly (y increases by layer)
        steps_by_id = {s["id"]: s for s in res["draft"]["spec"]["steps"]}
        for sid in ("collect", "review", "deliver_gate"):
            self.assertIsNotNone(steps_by_id[sid].get("x"))
            self.assertIsNotNone(steps_by_id[sid].get("y"))
        self.assertLess(steps_by_id["collect"]["y"], steps_by_id["review"]["y"])
        self.assertLess(steps_by_id["review"]["y"], steps_by_id["deliver_gate"]["y"])

        # Duplicate create without overwrite -> 409 conflict
        with self.assertRaises(DraftConflictError):
            create_draft(self.paths, self.cfg, "demo-loop", spec_dict=_sample_workflow_dict("demo-loop"))

        # Invalid draft (cyclic DAG) rejected before writing anything to disk
        bad = _sample_workflow_dict("bad-cycle")
        bad["steps"][0]["needs"] = ["review"]
        with self.assertRaises(DraftValidationError) as ctx:
            create_draft(self.paths, self.cfg, "bad-cycle", spec_dict=bad)
        self.assertTrue(ctx.exception.errors)
        self.assertFalse((self.paths.drafts_dir / "bad-cycle.yaml").exists())

    def test_patch_all_8_ops_coord_preservation_etag_and_invalid_rollback(self) -> None:
        # Create and approve an active workflow first
        create_draft(self.paths, self.cfg, "demo-loop", spec_dict=_sample_workflow_dict("demo-loop"))
        approve_draft(self.paths, self.cfg, "demo-loop")
        active_file = self.cfg.workflows_dir / "demo-loop.yaml"
        active_before = active_file.read_text(encoding="utf-8")

        # Fork draft from active
        forked = create_draft(
            self.paths,
            self.cfg,
            "demo-loop",
            from_active=True,
            origin_topic="优化审阅流",
            change_note="开始修订",
        )
        etag0 = forked["etag"]
        orig_coords = {
            s["id"]: (s["x"], s["y"]) for s in forked["draft"]["spec"]["steps"]
        }

        # Apply all 8 ops across two atomic patch batches
        patched = patch_draft(
            self.paths,
            self.cfg,
            "demo-loop",
            expected_etag=etag0,
            change_note="全量 8 操作演练",
            ops=[
                # 1. set_meta
                {"op": "set_meta", "name": "示例审阅流 v2", "description": "增加测试与自动修复", "tags": ["test", "v2"]},
                # 2. set_defaults
                {"op": "set_defaults", "effort": "medium", "timeout_sec": 420},
                # 3. upsert_input (add new + update existing)
                {"op": "upsert_input", "name": "strictness", "type": "string", "default": "standard", "enum": ["loose", "standard", "strict"]},
                {"op": "upsert_input", "name": "temp_flag", "type": "boolean", "default": False},
                # 4. remove_input
                {"op": "remove_input", "name": "temp_flag"},
                # 5. add_step (without coords -> auto-filled)
                {
                    "op": "add_step",
                    "after": "collect",
                    "step": {
                        "id": "auto_fix",
                        "title": "自动修复",
                        "type": "auto",
                        "needs": ["collect"],
                        "safety": "local_write",
                        "prompt": "修复仓库 `{{ inputs.repo }}`（严格度 {{ inputs.strictness }}）",
                    },
                },
                # 6. update_step
                {
                    "op": "update_step",
                    "step_id": "review",
                    "fields": {
                        "model": "o3",
                        "prompt": "审查 `{{ inputs.repo }}` 的结果：{{ steps.collect.summary }}\n关注严格度：{{ inputs.strictness }}\n核对修复结果：{{ steps.auto_fix.summary }}",
                    },
                },
                # 7. rewire (review now also needs auto_fix)
                {"op": "rewire", "from": "auto_fix", "to": "review", "action": "add"},
            ],
        )
        etag1 = patched["etag"]
        self.assertNotEqual(etag0, etag1)
        self.assertEqual(patched["draft"]["name"], "示例审阅流 v2")
        self.assertIn("strictness", patched["draft"]["spec"]["inputs"])
        self.assertNotIn("temp_flag", patched["draft"]["spec"]["inputs"])

        # Existing step coords MUST be preserved; newly added step has coords auto-filled
        new_steps = {s["id"]: s for s in patched["draft"]["spec"]["steps"]}
        for sid, (ox, oy) in orig_coords.items():
            self.assertEqual((new_steps[sid]["x"], new_steps[sid]["y"]), (ox, oy))
        self.assertIsNotNone(new_steps["auto_fix"]["x"])
        self.assertIsNotNone(new_steps["auto_fix"]["y"])

        # Semantic diff checks
        sem = patched["semantic_diff"]
        self.assertEqual(sem["kind"], "update")
        self.assertEqual(sem["base_version"], "1.0.0")
        self.assertEqual([s["id"] for s in sem["steps"]["added"]], ["auto_fix"])
        self.assertEqual([i["name"] for i in sem["inputs_changed"]], ["strictness"])
        self.assertIn({"op": "added", "from": "auto_fix", "to": "review"}, sem["edge_changes"])
        # Safety escalation detected for new local_write step
        esc_ids = [e["step_id"] for e in sem["safety_escalations"]]
        self.assertIn("auto_fix", esc_ids)
        # Prompt diff lines recorded for review step
        rev_mod = next(m for m in sem["steps"]["modified"] if m["id"] == "review")
        prompt_change = next(c for c in rev_mod["changes"] if c["field"] == "prompt")
        self.assertIn("diff_lines", prompt_change)
        self.assertTrue(prompt_change["diff_lines"].startswith("+"))
        # Unified diff excludes draft_meta
        self.assertNotIn("draft_meta:", patched["unified_diff"])

        # 8. remove_step + rewire in same atomic batch
        patched2 = patch_draft(
            self.paths,
            self.cfg,
            "demo-loop",
            expected_etag=etag1,
            ops=[
                {"op": "rewire", "step_id": "review", "needs": ["collect"]},
                {"op": "update_step", "step_id": "review", "prompt": "仅审查 `{{ inputs.repo }}`：{{ steps.collect.summary }}"},
                {"op": "remove_step", "step_id": "auto_fix"},
            ],
        )
        self.assertNotIn("auto_fix", {s["id"] for s in patched2["draft"]["spec"]["steps"]})

        # Stale ETag rejected with 409
        with self.assertRaises(DraftConflictError) as ectx:
            patch_draft(
                self.paths,
                self.cfg,
                "demo-loop",
                expected_etag=etag0,
                ops=[{"op": "set_meta", "name": "stale"}],
            )
        self.assertEqual(ectx.exception.code, "etag_conflict")

        # Invalid patch (dangling dep + unknown input ref) rejected cleanly; draft & active untouched!
        draft_file = self.paths.drafts_dir / "demo-loop.yaml"
        draft_before = draft_file.read_text(encoding="utf-8")
        with self.assertRaises(DraftValidationError):
            patch_draft(
                self.paths,
                self.cfg,
                "demo-loop",
                ops=[
                    {"op": "update_step", "step_id": "review", "prompt": "引用未声明入参 {{ inputs.nonexistent }}"},
                ],
            )
        self.assertEqual(draft_file.read_text(encoding="utf-8"), draft_before)
        self.assertEqual(active_file.read_text(encoding="utf-8"), active_before)

    def test_safety_escalation_upgrade_on_existing_step(self) -> None:
        wf = _sample_workflow_dict("sec-wf")
        wf["steps"].append(
            {
                "id": "deploy",
                "title": "发布交付",
                "type": "auto",
                "needs": ["deliver_gate"],
                "safety": "local_write",
                "prompt": "根据 `{{ steps.deliver_gate.choice }}` 执行发布。",
            }
        )
        create_draft(self.paths, self.cfg, "sec-wf", spec_dict=wf)
        approve_draft(self.paths, self.cfg, "sec-wf")
        create_draft(self.paths, self.cfg, "sec-wf", from_active=True)

        res = patch_draft(
            self.paths,
            self.cfg,
            "sec-wf",
            ops=[
                {"op": "update_step", "step_id": "review", "safety": "local_write"},
                {
                    "op": "update_step",
                    "step_id": "deploy",
                    "safety": "prod_write",
                    "required_gate": {"gate": "deliver_gate", "choice": "通过交付"},
                },
            ],
        )
        escs = res["semantic_diff"]["safety_escalations"]
        self.assertEqual(len(escs), 2)
        by_step = {e["step_id"]: e for e in escs}
        self.assertEqual(by_step["review"]["from"], "read_only")
        self.assertEqual(by_step["review"]["to"], "local_write")
        self.assertEqual(by_step["deploy"]["from"], "local_write")
        self.assertEqual(by_step["deploy"]["to"], "prod_write")
        self.assertIn("安全变化", res["semantic_diff"]["summary"])

    def test_approve_bump_base_drift_and_10_revision_cap(self) -> None:
        create_draft(self.paths, self.cfg, "rev-wf", spec_dict=_sample_workflow_dict("rev-wf"))
        a0 = approve_draft(self.paths, self.cfg, "rev-wf")
        self.assertEqual(a0["version"], "1.0.0")
        self.assertIsNone(a0["revision_backup"])
        self.assertFalse((self.paths.drafts_dir / "rev-wf.yaml").exists())

        # Perform 12 successive draft -> approve cycles with patch/minor bumps
        for i in range(12):
            create_draft(self.paths, self.cfg, "rev-wf", from_active=True)
            patch_draft(
                self.paths,
                self.cfg,
                "rev-wf",
                ops=[{"op": "set_meta", "description": f"iter {i}"}],
            )
            bump = "minor" if i == 5 else "patch"
            res = approve_draft(self.paths, self.cfg, "rev-wf", bump=bump)
            self.assertIsNotNone(res["revision_backup"])

        revs = list_revisions(self.paths, "rev-wf")
        self.assertEqual(len(revs), MAX_REVISIONS)
        self.assertEqual(MAX_REVISIONS, 10)

        # Base drift protection: fork draft, then mutate active underneath
        create_draft(self.paths, self.cfg, "rev-wf", from_active=True)
        active_file = self.cfg.workflows_dir / "rev-wf.yaml"
        active_file.write_text(
            active_file.read_text(encoding="utf-8").replace("iter 11", "external edit"),
            encoding="utf-8",
        )
        d = diff_draft(self.paths, self.cfg, "rev-wf")
        self.assertTrue(d["base_drift"])
        with self.assertRaises(DraftConflictError) as ctx:
            approve_draft(self.paths, self.cfg, "rev-wf")
        self.assertEqual(ctx.exception.code, "base_drift")

        # Force approve succeeds despite drift
        forced = approve_draft(self.paths, self.cfg, "rev-wf", bump="minor", force=True)
        self.assertTrue(forced["ok"])
        self.assertEqual(len(list_revisions(self.paths, "rev-wf")), MAX_REVISIONS)

    def test_archive_workflow_preserves_file_and_backs_up_revision(self) -> None:
        create_draft(self.paths, self.cfg, "arch-wf", spec_dict=_sample_workflow_dict("arch-wf"))
        approve_draft(self.paths, self.cfg, "arch-wf")

        arch = archive_workflow(self.paths, self.cfg, "arch-wf")
        self.assertTrue(arch["ok"])
        self.assertEqual(arch["status"], "archived")
        self.assertTrue(Path(arch["source_path"]).is_file())
        self.assertIn("status: archived", Path(arch["source_path"]).read_text(encoding="utf-8"))
        self.assertTrue(Path(arch["revision_backup"]).is_file())

    def test_reject_draft_invokes_hook_and_discard(self) -> None:
        (self.collie_dir / "addr").write_text("127.0.0.1:17700", encoding="utf-8")
        create_draft(
            self.paths,
            self.cfg,
            "rej-wf",
            spec_dict=_sample_workflow_dict("rej-wf"),
            origin_topic="代码质量",
            change_note="初版草案",
        )

        captured: List[Dict[str, Any]] = []

        def fake_hook(
            collie_dir: Path,
            wf_id: str,
            comment: str,
            *,
            step_id: str | None = None,
            origin_topic: str | None = None,
            review_url: str | None = None,
            change_note: str | None = None,
            timeout_sec: float = 10.0,
        ) -> Dict[str, Any]:
            captured.append(
                {
                    "collie_dir": collie_dir,
                    "wf_id": wf_id,
                    "comment": comment,
                    "step_id": step_id,
                    "origin_topic": origin_topic,
                    "review_url": review_url,
                    "change_note": change_note,
                    "timeout_sec": timeout_sec,
                }
            )
            return {"dispatched": True, "action": "draft_feedback", "status": 200}

        rej = reject_draft(
            self.paths,
            self.cfg,
            "rej-wf",
            comment="请把 review 步骤的模型改成 o3",
            step_id="review",
            notify=True,
            hook_notifier=fake_hook,
        )
        self.assertTrue(rej["ok"])
        self.assertTrue(rej["hook"]["dispatched"])
        self.assertEqual(rej["draft_meta"]["review_comment"], "请把 review 步骤的模型改成 o3")
        self.assertEqual(rej["draft_meta"]["review_step_id"], "review")
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["wf_id"], "rej-wf")
        self.assertEqual(captured[0]["step_id"], "review")
        self.assertEqual(captured[0]["origin_topic"], "代码质量")
        self.assertEqual(
            captured[0]["review_url"],
            "http://127.0.0.1:17700/plugins/workflow-runner/?wf=rej-wf&mode=review",
        )

        # Invalid step_id on reject fails
        with self.assertRaises(DraftError):
            reject_draft(self.paths, self.cfg, "rej-wf", comment="bad", step_id="nope", notify=False)

        # no-notify skips hook
        rej2 = reject_draft(self.paths, self.cfg, "rej-wf", comment="仅记录", notify=False, hook_notifier=fake_hook)
        self.assertTrue(rej2["hook"]["skipped"])
        self.assertEqual(len(captured), 1)

        # Discard removes draft cleanly
        disc = discard_draft(self.paths, "rej-wf", expected_etag=rej2["etag"])
        self.assertTrue(disc["discarded"])
        with self.assertRaises(DraftNotFoundError):
            get_draft(self.paths, self.cfg, "rej-wf")

    def test_from_topic_deterministic_collector(self) -> None:
        topic_search_json = json.dumps(
            {
                "query": "代码发布复盘",
                "results": [
                    {
                        "id": "代码发布复盘",
                        "kind": "topic",
                        "title": "代码发布复盘",
                        "route": {"entry": "e100", "scope": "topic", "topic": "代码发布复盘"},
                    }
                ],
                "total": 1,
            }
        )
        worker_search_json = json.dumps(
            {
                "query": "代码发布复盘",
                "results": [
                    {
                        "id": "w-scan-diff",
                        "kind": "worker",
                        "title": "采集代码 Diff",
                        "at": "2026-12-29T10:00:00Z",
                        "snippet": "扫描 git diff",
                        "route": {"worker": "w-scan-diff", "created_at": "2026-12-29T10:00:00Z"},
                    },
                    {
                        "id": "w-code-review",
                        "kind": "worker",
                        "title": "独立 Review",
                        "at": "2026-12-29T10:05:00Z",
                        "snippet": "独立代码审查",
                        "route": {"worker": "w-code-review", "created_at": "2026-12-29T10:05:00Z"},
                    },
                ],
                "total": 2,
            }
        )
        show_w1 = (
            "worker w-scan-diff (claude)\n"
            "label: 采集代码 Diff\n"
            "topic: 代码发布复盘\n"
            "machine: hub  session: abc\n"
            "status: done  thread: chat:main  cwd: /tmp/repo-a\n"
            "created: 12-29 10:00\n\n"
            "task:\n"
            "运行 git diff 采集改动（注意不要被 {{ stray.brace }} 破坏模板）。\n"
            "last report (12-29 10:02):\n"
            "采集完成。\n"
        )
        show_w2 = (
            "worker w-code-review (claude)\n"
            "label: 独立 Review\n"
            "topic: 代码发布复盘\n"
            "model: o3\n"
            "skills: code-review\n"
            "machine: gpu-box  session: def\n"
            "status: done  cwd: /tmp/repo-a\n\n"
            "task:\n"
            "执行严格只读代码审查并输出 P0/P1 清单。\n"
        )
        show_topic = (
            "context around entry e100\n\n"
            "    [e100] 2026-12-29T10:10:00Z  role: collie  topic: 代码发布复盘\n"
            "    options: 批准上线 | 回炉修复 | 暂缓\n"
            "    pick: picked (批准上线)\n"
            "    独立审查已完成，请拍板是否继续交付。\n"
        )

        def fake_runner(cmd: Sequence[str]) -> Tuple[int, str, str]:
            args = list(cmd[1:])
            if args[:3] == ["search", "--scope", "topic"]:
                return 0, topic_search_json, ""
            if args[:3] == ["search", "--scope", "worker"]:
                return 0, worker_search_json, ""
            if args == ["show", "w-scan-diff"]:
                return 0, show_w1, ""
            if args == ["show", "w-code-review"]:
                return 0, show_w2, ""
            if args[:2] == ["show", "--same-topic"]:
                return 0, show_topic, ""
            return 1, "", f"unexpected cmd: {args}"

        res = collect_from_topic(
            self.paths,
            self.cfg,
            "代码发布复盘",
            "release-review-flow",
            limit=20,
            cmd_runner=fake_runner,
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res["validation"]["ok"])
        self.assertEqual(res["draft_meta"]["origin_topic"], "代码发布复盘")
        steps = res["draft"]["spec"]["steps"]
        self.assertEqual(len(steps), 3)
        self.assertEqual(steps[0]["id"], "w-scan-diff")
        self.assertEqual(steps[0]["cwd"], "/tmp/repo-a")
        self.assertEqual(steps[1]["id"], "w-code-review")
        self.assertEqual(steps[1]["model"], "o3")
        self.assertEqual(steps[1]["machine"], "gpu-box")
        self.assertEqual(steps[1]["skills"], ["code-review"])
        self.assertEqual(steps[1]["needs"], ["w-scan-diff"])
        self.assertEqual(steps[2]["type"], "gate")
        self.assertEqual(steps[2]["needs"], ["w-code-review"])
        self.assertEqual([o["label"] for o in steps[2]["options"]], ["批准上线", "回炉修复", "暂缓"])
        self.assertEqual(len(res["trajectory"]["workers"]), 2)
        self.assertEqual(len(res["trajectory"]["decisions"]), 1)

        # Empty topic raises clean error
        def empty_runner(cmd: Sequence[str]) -> Tuple[int, str, str]:
            return 0, json.dumps({"results": [], "total": 0}), ""

        with self.assertRaises(DraftError) as ectx:
            collect_from_topic(
                self.paths, self.cfg, "不存在的主题", "empty-wf", cmd_runner=empty_runner
            )
        self.assertEqual(ectx.exception.code, "empty_topic")

        # Topic exists but 0 workers -> minimal valid 2-step skeleton
        def topic_only_runner(cmd: Sequence[str]) -> Tuple[int, str, str]:
            if cmd[1:4] == ["search", "--scope", "topic"]:
                return 0, topic_search_json, ""
            return 0, json.dumps({"results": [], "total": 0}), ""

        minimal = collect_from_topic(
            self.paths, self.cfg, "代码发布复盘", "minimal-wf", cmd_runner=topic_only_runner
        )
        self.assertTrue(minimal["ok"])
        self.assertEqual(len(minimal["draft"]["spec"]["steps"]), 2)
        self.assertEqual(minimal["draft"]["spec"]["steps"][1]["type"], "gate")

    def test_v04_shell_agent_reopen_on_draft_and_diff(self) -> None:
        wf = {
            "id": "review-loop",
            "name": "代码审查自愈流",
            "version": "1.0.0",
            "execution_mode": "autonomous",
            "inputs": {
                "repo_path": {"type": "string", "required": True},
            },
            "steps": [
                {
                    "id": "run_tests",
                    "title": "本地单测",
                    "type": "shell",
                    "safety": "read_only",
                    "argv": ["pytest", "-q"],
                    "parse_json": False,
                },
                {
                    "id": "auto_fix",
                    "title": "自动修复",
                    "type": "agent",
                    "needs": ["run_tests"],
                    "safety": "local_write",
                    "prompt": "修复 `{{ inputs.repo_path }}` 中的问题。",
                },
                {
                    "id": "review",
                    "title": "独立 Review",
                    "type": "agent",
                    "needs": ["auto_fix"],
                    "safety": "read_only",
                    "output_schema": {"p0_count": "integer"},
                    "reopen_on": {
                        "when": "{{ output.p0_count > 0 }}",
                        "target": "auto_fix",
                        "max_loops": 2,
                    },
                    "prompt": "审查 `{{ inputs.repo_path }}`。",
                },
            ],
        }
        created = create_draft(self.paths, self.cfg, "review-loop", spec_dict=wf)
        self.assertTrue(created["ok"])
        self.assertEqual(created["draft"]["spec"]["execution_mode"], "autonomous")
        approve_draft(self.paths, self.cfg, "review-loop")

        create_draft(self.paths, self.cfg, "review-loop", from_active=True)
        patched = patch_draft(
            self.paths,
            self.cfg,
            "review-loop",
            ops=[
                {
                    "op": "update_step",
                    "step_id": "review",
                    "reopen_on": {"when": "{{ output.p0_count > 0 }}", "target": "auto_fix", "max_loops": 3},
                }
            ],
        )
        mod = next(m for m in patched["semantic_diff"]["steps"]["modified"] if m["id"] == "review")
        self.assertTrue(any(c["field"] == "reopen_on" for c in mod["changes"]))

    def test_p2_draft_patch_timeout_zero_vs_null_per_step_type(self) -> None:
        create_draft(
            self.paths,
            self.cfg,
            "timeout-rules-draft",
            spec_dict={
                "id": "timeout-rules-draft",
                "name": "Timeout Rules Draft",
                "version": "1.0.0",
                "execution_mode": "autonomous",
                "defaults": {"timeout_sec": 300},
                "steps": [
                    {"id": "sh", "title": "Shell", "type": "shell", "needs": [], "command": "echo ok"},
                    {
                        "id": "ht",
                        "title": "HTTP",
                        "type": "http",
                        "needs": [],
                        "method": "GET",
                        "url": "http://127.0.0.1:8080/health",
                    },
                    {"id": "ag", "title": "Agent", "type": "agent", "needs": ["sh"], "prompt": "work"},
                ],
            },
        )
        # Agent timeout_sec=0 explicitly overrides positive defaults.timeout_sec=300 to unlimited
        p_zero = patch_draft(
            self.paths,
            self.cfg,
            "timeout-rules-draft",
            ops=[{"op": "update_step", "step_id": "ag", "fields": {"timeout_sec": 0}}],
        )
        ag_spec = next(s for s in p_zero["draft"]["spec"]["steps"] if s["id"] == "ag")
        ag_doc = next(s for s in p_zero["draft"]["doc"]["steps"] if s["id"] == "ag")
        self.assertIsNone(ag_spec["timeout_sec"])
        self.assertEqual(ag_doc["timeout_sec"], 0)

        # Agent timeout_sec=None clears override and restores defaults.timeout_sec=300 inheritance
        p_clear = patch_draft(
            self.paths,
            self.cfg,
            "timeout-rules-draft",
            ops=[{"op": "update_step", "step_id": "ag", "fields": {"timeout_sec": None}}],
        )
        ag_spec2 = next(s for s in p_clear["draft"]["spec"]["steps"] if s["id"] == "ag")
        ag_doc2 = next(s for s in p_clear["draft"]["doc"]["steps"] if s["id"] == "ag")
        self.assertEqual(ag_spec2["timeout_sec"], 300)
        self.assertNotIn("timeout_sec", ag_doc2)

        # Shell & HTTP timeout_sec=0 MUST be rejected by positive-integer validation
        for sid in ("sh", "ht"):
            with self.assertRaises(DraftValidationError):
                patch_draft(
                    self.paths,
                    self.cfg,
                    "timeout-rules-draft",
                    ops=[{"op": "update_step", "step_id": sid, "fields": {"timeout_sec": 0}}],
                )


class TestDraftsCLI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-draft-cli-test-"))
        self.home = self.tmp / "home"
        self.collie_dir = self.home / ".collie"
        self.collie_dir.mkdir(parents=True, exist_ok=True)
        (self.collie_dir / "addr").write_text("127.0.0.1:17700", encoding="utf-8")
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(self.collie_dir),
                "COLLIE_DIR": str(self.collie_dir),
                "COLLIE_WF_STATE_DIR": str(self.collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(self.collie_dir / "workflows"),
                "COLLIE_WF_DISPATCHER": "off",
            },
            clear=False,
        )
        self.env_patch.start()
        self._saved_hub = os.environ.pop("COLLIE_HUB_URL", None)
        self._block_hub_http = mock.patch(
            "workflow_runner.hook._LOOPBACK_OPENER.open",
            side_effect=AssertionError("Test must NEVER perform real HTTP requests to Collie Hub"),
        )
        self._block_hub_http.start()

    def tearDown(self) -> None:
        self._block_hub_http.stop()
        if self._saved_hub is not None:
            os.environ["COLLIE_HUB_URL"] = self._saved_hub
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_cli(self, *argv: str, stdin_text: str = "") -> Tuple[int, str, str]:
        out = io.StringIO()
        err = io.StringIO()
        with mock.patch("sys.stdin", io.StringIO(stdin_text)), redirect_stdout(out), redirect_stderr(err):
            rc = wf_cli.main(list(argv))
        return rc, out.getvalue(), err.getvalue()

    def test_cli_draft_full_workflow_and_archive_and_start_topic(self) -> None:
        wf_json = json.dumps(_sample_workflow_dict("cli-demo"), ensure_ascii=False)

        # draft create via stdin (-)
        rc, out, _ = self._run_cli(
            "draft", "create", "cli-demo", "--from-json", "-", "--topic", "CLI测试", "--note", "首版", "--json",
            stdin_text=wf_json,
        )
        self.assertEqual(rc, 0)
        created = json.loads(out)
        self.assertTrue(created["ok"])
        self.assertIn("?wf=cli-demo&mode=review", created["review_url"])
        etag1 = created["etag"]

        # draft ls
        rc, out, _ = self._run_cli("draft", "ls", "--json")
        self.assertEqual(rc, 0)
        ls_data = json.loads(out)
        self.assertEqual(ls_data["count"], 1)
        self.assertEqual(ls_data["drafts"][0]["id"], "cli-demo")

        # draft patch via inline JSON
        ops_json = json.dumps(
            [{"op": "update_step", "step_id": "review", "safety": "local_write"}],
            ensure_ascii=False,
        )
        rc, out, _ = self._run_cli(
            "draft", "patch", "cli-demo", "--ops", ops_json, "--expected-etag", etag1, "--note", "升级安全级别", "--json"
        )
        self.assertEqual(rc, 0)
        patched = json.loads(out)
        self.assertTrue(patched["validation"]["ok"])
        self.assertEqual(len(patched["semantic_diff"]["safety_escalations"]), 1)

        # draft diff
        rc, out, _ = self._run_cli("draft", "diff", "cli-demo", "--json")
        self.assertEqual(rc, 0)
        diff_data = json.loads(out)
        self.assertEqual(diff_data["semantic_diff"]["kind"], "create")
        self.assertTrue(diff_data["unified_diff"])

        # draft reject --no-notify
        rc, out, _ = self._run_cli(
            "draft", "reject", "cli-demo", "--comment", "再补充个单测步", "--step-id", "review", "--no-notify", "--json"
        )
        self.assertEqual(rc, 0)
        rej_data = json.loads(out)
        self.assertEqual(rej_data["comment"], "再补充个单测步")
        self.assertTrue(rej_data["hook"]["skipped"])

        # draft approve --bump minor --run --input repo=/tmp/myrepo --no-notify
        rc, out, _ = self._run_cli(
            "draft",
            "approve",
            "cli-demo",
            "--bump",
            "minor",
            "--run",
            "--input",
            "repo=/tmp/myrepo",
            "--topic",
            "CLI测试",
            "--no-notify",
            "--json",
        )
        self.assertEqual(rc, 0)
        app_data = json.loads(out)
        self.assertEqual(app_data["version"], "1.1.0")
        self.assertIn("run", app_data)
        self.assertEqual(app_data["run"]["workflow_id"], "cli-demo")
        self.assertIn("?run=", app_data["run_url"])

        # Verify --topic persisted on start too
        rc, out, _ = self._run_cli(
            "start", "cli-demo", "repo=/tmp/other", "--topic", "自定义Topic", "--no-notify", "--json"
        )
        self.assertEqual(rc, 0)
        st_data = json.loads(out)
        self.assertIn("?run=", st_data["run_url"])

        # draft create --from-active + discard
        rc, out, _ = self._run_cli("draft", "create", "cli-demo", "--from-active", "--json")
        self.assertEqual(rc, 0)
        rc, out, _ = self._run_cli("draft", "discard", "cli-demo", "--json")
        self.assertEqual(rc, 0)
        self.assertTrue(json.loads(out)["discarded"])

        # archive
        rc, out, _ = self._run_cli("archive", "cli-demo", "--json")
        self.assertEqual(rc, 0)
        arch_data = json.loads(out)
        self.assertEqual(arch_data["status"], "archived")

        # Invalid patch via CLI exits 1 with structured JSON error
        rc, out, _ = self._run_cli("draft", "create", "cli-demo", "--from-active", "--json")
        self.assertEqual(rc, 0)
        rc, out, _ = self._run_cli(
            "draft", "patch", "cli-demo", "--ops", '[{"op":"remove_step","step_id":"missing"}]', "--json"
        )
        self.assertEqual(rc, 1)
        err_obj = json.loads(out)
        self.assertFalse(err_obj["ok"])
        self.assertEqual(err_obj["code"], "step_not_found")


class TestDraftsAPI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="wf-draft-api-test-"))
        self.home = self.tmp / "home"
        self.collie_dir = self.home / ".collie"
        self.collie_dir.mkdir(parents=True, exist_ok=True)
        (self.collie_dir / "addr").write_text("127.0.0.1:17700", encoding="utf-8")
        self.env_patch = mock.patch.dict(
            os.environ,
            {
                "HOME": str(self.home),
                "COLLIE_HOME": str(self.collie_dir),
                "COLLIE_DIR": str(self.collie_dir),
                "COLLIE_WF_STATE_DIR": str(self.collie_dir / "workflow-runner"),
                "COLLIE_WF_WORKFLOWS_DIR": str(self.collie_dir / "workflows"),
                "COLLIE_WF_DISPATCHER": "off",
            },
            clear=False,
        )
        self.env_patch.start()
        self.paths = resolve_paths(home=self.home, collie_dir=self.collie_dir)
        ensure_runtime_dirs(self.paths)
        self.api_token = "test-secret-token-12345"
        self.feedback_calls: List[Dict[str, Any]] = []
        self.router_calls: List[Dict[str, Any]] = []

        def fake_feedback(
            collie_dir: Path,
            wf_id: str,
            comment: str,
            *,
            step_id: Optional[str] = None,
            origin_topic: Optional[str] = None,
            review_url: Optional[str] = None,
            change_note: Optional[str] = None,
            timeout_sec: float = 10.0,
        ) -> Dict[str, Any]:
            self.feedback_calls.append(
                {
                    "wf_id": wf_id,
                    "comment": comment,
                    "step_id": step_id,
                    "origin_topic": origin_topic,
                    "review_url": review_url,
                    "change_note": change_note,
                }
            )
            return {"dispatched": True, "action": "draft_feedback", "status": 200}

        def fake_router(collie_dir: Path, **kwargs: Any) -> Dict[str, Any]:
            self.router_calls.append(kwargs)
            return {"dispatched": True, "action": kwargs.get("action"), "status": 200}

        self.app = WorkflowApp(
            paths=self.paths,
            api_token=self.api_token,
            require_direct_auth=True,
            hook_notifier=fake_router,
            draft_feedback_notifier=fake_feedback,
        )
        self.httpd = WorkflowHTTPServer(("127.0.0.1", 0), self.app)
        self.port = int(self.httpd.server_address[1])
        self.base_url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

        self.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self._saved_hub = os.environ.pop("COLLIE_HUB_URL", None)
        self._block_hub_http = mock.patch(
            "workflow_runner.hook._LOOPBACK_OPENER.open",
            side_effect=AssertionError("Test must NEVER perform real HTTP requests to Collie Hub"),
        )
        self._block_hub_http.start()

    def tearDown(self) -> None:
        self._block_hub_http.stop()
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2.0)
        if self._saved_hub is not None:
            os.environ["COLLIE_HUB_URL"] = self._saved_hub
        self.env_patch.stop()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _req(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        auth: bool = True,
        headers: Optional[Dict[str, str]] = None,
        raw_bytes: Optional[bytes] = None,
    ) -> Tuple[int, Dict[str, Any]]:
        hdrs: Dict[str, str] = {}
        if auth:
            hdrs["X-Workflow-Token"] = self.api_token
        data: Optional[bytes] = raw_bytes
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            hdrs["Content-Type"] = "application/json"
        if headers:
            hdrs.update(headers)
        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=hdrs, method=method)
        try:
            with self.opener.open(req, timeout=5.0) as resp:
                return int(resp.status), json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8") if exc.fp else "{}"
            try:
                parsed = json.loads(raw)
            except ValueError:
                parsed = {"raw": raw}
            return int(exc.code), parsed

    def test_drafts_rest_api_full_lifecycle_auth_etag_and_start_after(self) -> None:
        # 1. Direct auth guard: 401 without token
        st, data = self._req("GET", "/api/drafts", auth=False)
        self.assertEqual(st, 401)
        self.assertEqual(data.get("code"), "auth_required")

        # 2. Empty GET /api/drafts
        st, data = self._req("GET", "/api/drafts")
        self.assertEqual(st, 200)
        self.assertEqual(data["count"], 0)

        # 3. Cross-origin POST /api/drafts blocked with 403
        st, _ = self._req(
            "POST",
            "/api/drafts",
            {"id": "api-demo", "spec": _sample_workflow_dict("api-demo")},
            headers={"Origin": "http://evil.example.com"},
        )
        self.assertEqual(st, 403)

        # 4. POST /api/drafts -> 201
        st, created = self._req(
            "POST",
            "/api/drafts",
            {
                "id": "api-demo",
                "spec": _sample_workflow_dict("api-demo"),
                "origin_topic": "API审阅",
                "change_note": "初始草案",
            },
        )
        self.assertEqual(st, 201)
        self.assertTrue(created["ok"])
        self.assertIn("?wf=api-demo&mode=review", created["review_url"])
        etag0 = created["etag"]

        # 5. GET /api/meta includes draft_count == 1
        st, meta = self._req("GET", "/api/meta")
        self.assertEqual(st, 200)
        self.assertEqual(meta["draft_count"], 1)

        # 6. GET /api/drafts & GET /api/drafts/<id>
        st, ls = self._req("GET", "/api/drafts")
        self.assertEqual(st, 200)
        self.assertEqual(ls["count"], 1)
        self.assertEqual(ls["drafts"][0]["origin_topic"], "API审阅")

        st, detail = self._req("GET", "/api/drafts/api-demo")
        self.assertEqual(st, 200)
        self.assertEqual(detail["etag"], etag0)
        self.assertIsNone(detail["active"])
        self.assertEqual(detail["semantic_diff"]["kind"], "create")
        self.assertTrue(detail["validation"]["ok"])

        # 7. Non-JSON PATCH rejected with 415
        st, _ = self._req(
            "PATCH",
            "/api/drafts/api-demo",
            raw_bytes=b"plain-text",
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(st, 415)

        # 8. PATCH /api/drafts/<id> with ops + expected_etag
        st, patched = self._req(
            "PATCH",
            "/api/drafts/api-demo",
            {
                "expected_etag": etag0,
                "change_note": "调整模型与安全级别",
                "ops": [
                    {"op": "update_step", "step_id": "review", "model": "o3", "safety": "local_write"},
                ],
            },
        )
        self.assertEqual(st, 200)
        etag1 = patched["etag"]
        self.assertNotEqual(etag0, etag1)
        self.assertEqual(len(patched["semantic_diff"]["safety_escalations"]), 1)

        # 9. Stale expected_etag on PATCH -> 409 etag_conflict
        st, err = self._req(
            "PATCH",
            "/api/drafts/api-demo",
            {"expected_etag": etag0, "ops": [{"op": "set_meta", "name": "stale"}]},
        )
        self.assertEqual(st, 409)
        self.assertEqual(err["code"], "etag_conflict")

        # 10. PATCH /api/drafts/<id> with controlled `spec` form update
        spec_form = dict(patched["draft"]["doc"])
        spec_form["name"] = "审阅台表单微调名"
        st, patched2 = self._req(
            "PATCH",
            "/api/drafts/api-demo",
            {"expected_etag": etag1, "spec": spec_form},
        )
        self.assertEqual(st, 200)
        self.assertEqual(patched2["draft"]["name"], "审阅台表单微调名")
        etag2 = patched2["etag"]

        # 11. POST /api/drafts/<id>/reject -> invokes draft_feedback hook
        st, rej = self._req(
            "POST",
            "/api/drafts/api-demo/reject",
            {"comment": "请补一条 shell 单测步骤", "step_id": "collect"},
        )
        self.assertEqual(st, 200)
        self.assertTrue(rej["hook"]["dispatched"])
        self.assertEqual(len(self.feedback_calls), 1)
        self.assertEqual(self.feedback_calls[0]["wf_id"], "api-demo")
        self.assertEqual(self.feedback_calls[0]["step_id"], "collect")
        self.assertEqual(self.feedback_calls[0]["origin_topic"], "API审阅")
        etag3 = rej["etag"]

        # 12. POST /api/drafts/<id>/approve with bump + start_after + inputs
        st, approved = self._req(
            "POST",
            "/api/drafts/api-demo/approve",
            {
                "expected_etag": etag3,
                "bump": "patch",
                "start_after": True,
                "inputs": {"repo": "/tmp/demo-repo"},
            },
        )
        self.assertEqual(st, 200)
        self.assertTrue(approved["ok"])
        self.assertEqual(approved["version"], "1.0.1")
        self.assertEqual(approved["status"], "active")
        self.assertIn("run", approved)
        self.assertEqual(approved["run"]["workflow_id"], "api-demo")
        self.assertEqual(approved["run"]["topic"], "API审阅")
        self.assertIn("?run=", approved["run_url"])

        # Draft removed after approval
        st, _ = self._req("GET", "/api/drafts/api-demo")
        self.assertEqual(st, 404)

        # 13. POST /api/drafts with from_active=True, then DELETE /api/drafts/<id>
        st, forked = self._req("POST", "/api/drafts", {"id": "api-demo", "from_active": True})
        self.assertEqual(st, 201)
        self.assertIsNotNone(forked["active"])
        self.assertEqual(forked["semantic_diff"]["kind"], "update")
        fork_etag = forked["etag"]

        # Wrong etag on DELETE -> 409
        st, _ = self._req("DELETE", "/api/drafts/api-demo?expected_etag=wrong")
        self.assertEqual(st, 409)

        # Matching etag on DELETE -> 200
        st, disc = self._req("DELETE", f"/api/drafts/api-demo?expected_etag={fork_etag}")
        self.assertEqual(st, 200)
        self.assertTrue(disc["discarded"])


if __name__ == "__main__":
    unittest.main()
