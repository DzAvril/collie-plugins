"""Tests for declarative YAML workflow schema, DAG cycle detection, and input validation."""

from __future__ import annotations

import unittest
from pathlib import Path

from workflow_runner.schema import (
    InputValidationError,
    WorkflowValidationError,
    compute_dag_layout,
    discover_workflows,
    load_workflow_file,
    parse_workflow_dict,
    parse_workflow_yaml,
    serialize_workflow_draft_yaml,
    serialize_workflow_yaml,
    validate_inputs,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILTIN_AUDIT_YAML = REPO_ROOT / "workflows" / "service-health-audit.yaml"


class TestSchemaAndDAG(unittest.TestCase):
    def test_builtin_service_health_audit_validates_and_has_expected_dag(self) -> None:
        spec = load_workflow_file(BUILTIN_AUDIT_YAML)
        self.assertEqual(spec.id, "service-health-audit")
        self.assertEqual(len(spec.steps), 5)
        smap = spec.step_map()
        self.assertEqual(smap["topo_audit"].needs, ())
        self.assertEqual(smap["traffic_host_audit"].needs, ())
        self.assertEqual(set(smap["risk_synthesis"].needs), {"topo_audit", "traffic_host_audit"})
        self.assertEqual(smap["delivery_gate"].type, "gate")
        self.assertEqual(len(smap["delivery_gate"].options), 3)
        self.assertEqual(smap["archive_deliver"].safety, "local_write")
        self.assertIsNotNone(smap["archive_deliver"].when)
        # Downstream closure check
        self.assertEqual(
            spec.downstream_closure("topo_audit"),
            ["topo_audit", "risk_synthesis", "delivery_gate", "archive_deliver"],
        )
        self.assertEqual(
            spec.downstream_closure("delivery_gate"),
            ["delivery_gate", "archive_deliver"],
        )

    def test_detects_direct_and_indirect_cycles(self) -> None:
        cyclic_2 = {
            "id": "cyc-2",
            "name": "Cycle 2",
            "steps": [
                {"id": "a", "prompt": "do a", "needs": ["b"]},
                {"id": "b", "prompt": "do b", "needs": ["a"]},
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_dict(cyclic_2)
        self.assertIn("循环依赖", str(ctx.exception))

        cyclic_3 = {
            "id": "cyc-3",
            "name": "Cycle 3",
            "steps": [
                {"id": "a", "prompt": "a", "needs": ["c"]},
                {"id": "b", "prompt": "b", "needs": ["a"]},
                {"id": "c", "prompt": "c", "needs": ["b"]},
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx3:
            parse_workflow_dict(cyclic_3)
        self.assertIn("循环依赖", str(ctx3.exception))

        self_dep = {
            "id": "self-dep",
            "name": "Self Dep",
            "steps": [{"id": "a", "prompt": "a", "needs": ["a"]}],
        }
        with self.assertRaises(WorkflowValidationError) as ctx_self:
            parse_workflow_dict(self_dep)
        self.assertIn("依赖自身", str(ctx_self.exception))

    def test_detects_missing_dependency_and_duplicate_step_ids(self) -> None:
        missing = {
            "id": "miss-dep",
            "name": "Missing Dep",
            "steps": [{"id": "a", "prompt": "a", "needs": ["ghost"]}],
        }
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_dict(missing)
        self.assertIn("ghost", str(ctx.exception))

        dup = {
            "id": "dup-id",
            "name": "Dup",
            "steps": [
                {"id": "a", "prompt": "1"},
                {"id": "a", "prompt": "2"},
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx2:
            parse_workflow_dict(dup)
        self.assertIn("重复的步骤", str(ctx2.exception))

    def test_validates_gate_options_safety_and_expressions(self) -> None:
        bad_gate = {
            "id": "bad-gate",
            "name": "Bad Gate",
            "steps": [{"id": "g", "type": "gate", "options": ["only-one"]}],
        }
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_dict(bad_gate)

        bad_safety = {
            "id": "bad-safety",
            "name": "Bad Safety",
            "steps": [{"id": "a", "prompt": "hi", "safety": "root_exec"}],
        }
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_dict(bad_safety)

        bad_when = {
            "id": "bad-when",
            "name": "Bad When",
            "steps": [{"id": "a", "prompt": "hi", "when": "__import__('os').system('id')"}],
        }
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_dict(bad_when)

        bad_tpl = {
            "id": "bad-tpl",
            "name": "Bad Template",
            "steps": [{"id": "a", "prompt": "hello {{ os.environ.HOME }}"}],
        }
        with self.assertRaises(WorkflowValidationError):
            parse_workflow_dict(bad_tpl)

    def test_input_coercion_defaults_required_and_enum(self) -> None:
        spec = load_workflow_file(BUILTIN_AUDIT_YAML)

        # Missing required `service_name`
        with self.assertRaises(InputValidationError):
            validate_inputs(spec, {})

        # Valid coercion + defaults
        vals = validate_inputs(spec, {"service_name": "payments-api", "window_days": "14"})
        self.assertEqual(vals["service_name"], "payments-api")
        self.assertEqual(vals["window_days"], 14)
        self.assertEqual(vals["env"], "prod")

        # Invalid enum value
        with self.assertRaises(InputValidationError):
            validate_inputs(spec, {"service_name": "a.b.c", "window_days": 99})

        # Unknown input
        with self.assertRaises(InputValidationError):
            validate_inputs(spec, {"service_name": "a.b.c", "unexpected": "1"})

        # Required string rejects empty or whitespace-only string
        with self.assertRaises(InputValidationError):
            validate_inputs(spec, {"service_name": ""})
        with self.assertRaises(InputValidationError):
            validate_inputs(spec, {"service_name": "   "})

    def test_all_builtin_workflows_pass_strict_validation(self) -> None:
        wf_dir = REPO_ROOT / "workflows"
        specs, errors = discover_workflows(wf_dir)
        self.assertEqual(errors, [])
        ids = {s.id for s in specs}
        self.assertEqual(
            ids,
            {
                "service-health-audit",
                "pr-code-review",
                "incident-rca",
                "rfc-design-review",
                "release-preflight",
                "code-change-review-loop",
            },
        )
        for spec in specs:
            dag = compute_dag_layout(spec)
            min_steps = 4 if spec.id == "code-change-review-loop" else 5
            self.assertGreaterEqual(dag["stats"]["total_steps"], min_steps)
            self.assertGreaterEqual(dag["stats"]["gate_steps"], 1)
            # Gate steps must not inherit defaults.timeout_sec
            for st in spec.steps:
                if st.type == "gate":
                    self.assertIsNone(st.timeout_sec)

    def test_static_ref_validation_multi_errors_and_yaml_safety(self) -> None:
        # Unknown input ref, unknown step ref, sibling step ref, invalid worker_kind -> all collected
        bad_wf = {
            "id": "static-bad",
            "name": "Static Bad",
            "inputs": {"target": {"type": "string", "required": True}},
            "steps": [
                {
                    "id": "a",
                    "title": "A",
                    "worker_kind": "invalid_agent",
                    "prompt": "check {{ inputs.typo }} and {{ steps.ghost.summary }}",
                },
                {
                    "id": "b",
                    "title": "B",
                    "when": "steps.a.status == 'completed'",
                    "prompt": "sibling without needs {{ steps.a.summary }}",
                },
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_dict(bad_wf)
        errs = ctx.exception.errors
        self.assertGreaterEqual(len(errs), 4)
        joined = "\n".join(errs)
        self.assertIn("invalid_agent", joined)
        self.assertIn("inputs.typo", joined)
        self.assertIn("ghost", joined)
        self.assertIn("非前置步骤", joined)

        # Duplicate YAML keys rejected
        dup_yaml = """
id: dup-key
name: Dup Key
steps:
  - id: a
    prompt: first
    prompt: second
"""
        with self.assertRaises(WorkflowValidationError) as ctx_dup:
            parse_workflow_yaml(dup_yaml)
        self.assertIn("重复键", str(ctx_dup.exception))

        # Non-finite number rejected
        num_spec = parse_workflow_dict(
            {
                "id": "num-wf",
                "name": "Num",
                "inputs": {"ratio": {"type": "number", "required": True}},
                "steps": [{"id": "a", "prompt": "ratio={{ inputs.ratio }}"}],
            }
        )
        for bad_num in ("NaN", "inf", "-Infinity"):
            with self.assertRaises(InputValidationError):
                validate_inputs(num_spec, {"ratio": bad_num})

        # Explicit timeout_sec: null preserved across canonical YAML round-trip
        null_to_spec = parse_workflow_yaml(
            "id: null-to\nname: Null TO\nsteps:\n  - id: a\n    timeout_sec: null\n    prompt: hi\n",
            default_timeout_sec=900,
        )
        self.assertIsNone(null_to_spec.step_map()["a"].timeout_sec)
        rt = parse_workflow_yaml(serialize_workflow_yaml(null_to_spec), default_timeout_sec=900)
        self.assertIsNone(rt.step_map()["a"].timeout_sec)

    def test_discover_workflows_handles_non_utf8_file_gracefully(self) -> None:
        import shutil
        import tempfile

        tmp = Path(tempfile.mkdtemp(prefix="wf-utf8-test-"))
        try:
            (tmp / "good.yaml").write_text(
                "id: good-wf\nname: Good\nsteps:\n  - id: a\n    prompt: ok\n", encoding="utf-8"
            )
            (tmp / "corrupt.yaml").write_bytes(b"\xff\xfe\x00invalid-utf8")
            specs, errors = discover_workflows(tmp)
            self.assertEqual([s.id for s in specs], ["good-wf"])
            self.assertEqual(len(errors), 1)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_r2_p1_02_static_ref_attribute_whitelist(self) -> None:
        # 1. Typo in gate attribute (`steps.g.choise != 'stop'`) MUST be rejected statically
        typo_wf = {
            "id": "typo-gate-attr",
            "name": "Typo Gate Attr",
            "steps": [
                {"id": "g", "type": "gate", "options": ["go", "stop"], "prompt": "decide"},
                {
                    "id": "next_step",
                    "needs": ["g"],
                    "when": "{{ steps.g.choise != 'stop' }}",
                    "prompt": "proceed",
                },
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_dict(typo_wf)
        self.assertIn("steps.g.choise", str(ctx.exception))

        # 2. Gate-only attrs (`choice`/`note`) rejected on `auto` steps; unknown `run.*`/`workflow.*` rejected
        bad_attrs_wf = {
            "id": "bad-attrs",
            "name": "Bad Attrs",
            "inputs": {"target": {"type": "string", "required": True}},
            "steps": [
                {"id": "a", "type": "auto", "prompt": "run={{ run.typo }} wf={{ workflow.bad }}"},
                {
                    "id": "b",
                    "needs": ["a"],
                    "when": "steps.a.choice != 'stop'",
                    "prompt": "note={{ steps.a.note }} sub={{ inputs.target.sub }}",
                },
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx2:
            parse_workflow_dict(bad_attrs_wf)
        joined = "\n".join(ctx2.exception.errors)
        self.assertIn("run.typo", joined)
        self.assertIn("workflow.bad", joined)
        self.assertIn("仅门禁可用", joined)
        self.assertIn("inputs.target", joined)

        # 3. Valid whitelisted refs across steps/gate/run/workflow/inputs pass cleanly
        good_wf = {
            "id": "good-attrs",
            "name": "Good Attrs",
            "inputs": {"target": {"type": "string", "required": True}},
            "steps": [
                {"id": "a", "type": "auto", "prompt": "{{ workflow.name }} {{ run.id }} {{ inputs.target }}"},
                {"id": "g", "type": "gate", "needs": ["a"], "options": ["go", "stop"], "prompt": "{{ steps.a.summary }}"},
                {
                    "id": "b",
                    "type": "auto",
                    "needs": ["g"],
                    "when": "{{ steps.g.choice != 'stop' and steps.a.output.score >= 1 }}",
                    "prompt": "note={{ steps.g.note }} out={{ steps.b.artifact_path }}",
                },
            ],
        }
        spec = parse_workflow_dict(good_wf)
        self.assertEqual(spec.id, "good-attrs")

    def test_optional_node_coordinates_validation_roundtrip_and_compat(self) -> None:
        # 1. Existing workflows without coordinates remain clean (no x/y emitted)
        no_coord = parse_workflow_dict(
            {
                "id": "no-coords",
                "name": "No Coords",
                "steps": [{"id": "a", "prompt": "do a"}],
            }
        )
        self.assertIsNone(no_coord.step_map()["a"].x)
        self.assertIsNone(no_coord.step_map()["a"].y)
        self.assertNotIn("x", no_coord.step_map()["a"].to_dict())
        self.assertNotIn("y", no_coord.step_map()["a"].to_dict())
        self.assertNotIn("x:", serialize_workflow_yaml(no_coord))

        # 2. Valid integer, float, zero & negative coordinates round-trip cleanly
        with_coords = parse_workflow_dict(
            {
                "id": "with-coords",
                "name": "With Coords",
                "steps": [
                    {"id": "a", "prompt": "do a", "x": 0, "y": -120.0},
                    {"id": "b", "prompt": "do b", "needs": ["a"], "x": 320.5, "y": 240},
                    {"id": "c", "prompt": "do c", "needs": ["b"]},
                ],
            }
        )
        smap = with_coords.step_map()
        self.assertEqual(smap["a"].x, 0)
        self.assertEqual(smap["a"].y, -120)
        self.assertIs(type(smap["a"].y), int)
        self.assertEqual(smap["b"].x, 320.5)
        self.assertEqual(smap["b"].y, 240)
        self.assertIsNone(smap["c"].x)
        self.assertEqual(smap["b"].to_dict()["x"], 320.5)
        self.assertNotIn("x", smap["c"].to_dict())

        rt_yaml = serialize_workflow_yaml(with_coords)
        rt_spec = parse_workflow_yaml(rt_yaml)
        self.assertEqual(rt_spec.step_map()["a"].x, 0)
        self.assertEqual(rt_spec.step_map()["a"].y, -120)
        self.assertEqual(rt_spec.step_map()["b"].x, 320.5)
        self.assertEqual(rt_spec.step_map()["b"].y, 240)
        self.assertIsNone(rt_spec.step_map()["c"].x)

        # 3. Partial coordinates (only x or only y) rejected
        for partial in ({"x": 100}, {"y": 200}):
            with self.assertRaises(WorkflowValidationError) as ctx:
                parse_workflow_dict(
                    {
                        "id": "partial-coord",
                        "name": "Partial",
                        "steps": [{"id": "a", "prompt": "hi", **partial}],
                    }
                )
            self.assertIn("必须同时提供", str(ctx.exception))

        # 4. Invalid types, bools, NaN/Inf, and out-of-range coordinates rejected
        bad_cases = [
            {"x": True, "y": 10},
            {"x": "100", "y": 200},
            {"x": float("nan"), "y": 10},
            {"x": float("inf"), "y": 10},
            {"x": 99999, "y": 10},
            {"x": 10, "y": -99999},
        ]
        for coords in bad_cases:
            with self.assertRaises(WorkflowValidationError):
                parse_workflow_dict(
                    {
                        "id": "bad-coord",
                        "name": "Bad",
                        "steps": [{"id": "a", "prompt": "hi", **coords}],
                    }
                )

        # 5. Draft YAML serializer preserves x/y even on unvalidated draft
        draft_yaml = serialize_workflow_draft_yaml(
            {
                "id": "draft-coords",
                "name": "Draft",
                "steps": [{"id": "a", "prompt": "", "x": 150, "y": 260}],
            }
        )
        self.assertIsNotNone(draft_yaml)
        assert draft_yaml is not None
        self.assertIn("x: 150", draft_yaml)
        self.assertIn("y: 260", draft_yaml)

    def test_strict_unknown_yaml_keys_rejected_everywhere(self) -> None:
        bad_yaml = """
id: typo-keys
name: Typo Keys
extra_root: 123
defaults:
  worker_kind: claude
  timeout_seconds: 30
inputs:
  target:
    type: string
    bogus_input_key: true
steps:
  - id: step_a
    title: Step A
    on_failure: continue
    timeout_seconds: 45
    prompt: do work
  - id: gate_a
    type: gate
    needs: [step_a]
    options:
      - label: Go
        unknown_opt: 1
      - label: Stop
"""
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(bad_yaml)
        joined = "\n".join(ctx.exception.errors)
        self.assertIn("extra_root", joined)
        self.assertIn("timeout_seconds", joined)
        self.assertIn("bogus_input_key", joined)
        self.assertIn("on_failure", joined)
        self.assertIn("unknown_opt", joined)

    def test_gate_when_choice_cross_check_and_option_value(self) -> None:
        # Misspelled gate choice literal in `==`, `!=`, and `in [...]` must fail validation
        bad_choice_wf = {
            "id": "bad-choice",
            "name": "Bad Choice",
            "steps": [
                {
                    "id": "g",
                    "type": "gate",
                    "options": [
                        {"label": "批准继续", "description": "go"},
                        {"label": "中止不归档", "description": "stop"},
                    ],
                    "prompt": "decide",
                },
                {
                    "id": "s1",
                    "needs": ["g"],
                    "when": "{{ steps.g.choice == '批准并继续' }}",
                    "prompt": "s1",
                },
                {
                    "id": "s2",
                    "needs": ["g"],
                    "when": "{{ steps.g.choice in ['批准继续', '不存在的选项'] }}",
                    "prompt": "s2",
                },
            ],
        }
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_dict(bad_choice_wf)
        joined = "\n".join(ctx.exception.errors)
        self.assertIn("批准并继续", joined)
        self.assertIn("不存在的选项", joined)

        # Valid option `value` is also accepted by cross-check
        good_value_wf = {
            "id": "good-val",
            "name": "Good Value",
            "steps": [
                {
                    "id": "g",
                    "type": "gate",
                    "options": [
                        {"label": "批准继续", "value": "approve"},
                        {"label": "中止", "value": "abort"},
                    ],
                    "prompt": "decide",
                },
                {
                    "id": "s1",
                    "needs": ["g"],
                    "when": "{{ steps.g.choice == 'approve' }}",
                    "prompt": "ok",
                },
            ],
        }
        spec = parse_workflow_dict(good_value_wf)
        self.assertEqual(spec.step_map()["g"].options[0].value, "approve")

    def test_dynamic_engines_and_model_cwd_machine_fields(self) -> None:
        import subprocess
        from unittest import mock

        from workflow_runner import engines as wf_engines

        wf_engines.clear_engine_cache()
        fake_stdout = (
            '{"current":"antigravity","engines":['
            '{"kind":"claude","label":"Claude Code","installed":true},'
            '{"kind":"codex","label":"Codex","installed":true},'
            '{"kind":"antigravity","label":"Antigravity","installed":true},'
            '{"kind":"custom-codex-bridge","label":"Custom Codex Bridge","installed":true}'
            "]}"
        )
        with mock.patch.object(wf_engines, "_find_collie_binary", return_value="/usr/bin/collie"), mock.patch.object(
            subprocess,
            "run",
            return_value=subprocess.CompletedProcess(["collie"], 0, stdout=fake_stdout, stderr=""),
        ):
            wf_engines.clear_engine_cache()
            spec = parse_workflow_yaml(
                """
id: multi-engine-wf
name: Multi Engine Flow
inputs:
  repo_path:
    type: string
    default: "."
defaults:
  worker_kind: antigravity
  model: claude-sonnet-4-5
  cwd: "{{ inputs.repo_path }}"
  machine: auto
steps:
  - id: a
    title: Step A
    prompt: inspect {{ inputs.repo_path }}
  - id: b
    title: Step B
    needs: [a]
    worker_kind: custom-codex-bridge
    model: o3
    cwd: /tmp/custom
    machine: worker-node-1
    prompt: fix code
"""
            )
            smap = spec.step_map()
            self.assertEqual(smap["a"].worker_kind, "antigravity")
            self.assertEqual(smap["a"].model, "claude-sonnet-4-5")
            self.assertEqual(smap["a"].cwd, "{{ inputs.repo_path }}")
            self.assertEqual(smap["a"].machine, "auto")
            self.assertEqual(smap["b"].worker_kind, "custom-codex-bridge")
            self.assertEqual(smap["b"].model, "o3")
            self.assertEqual(smap["b"].cwd, "/tmp/custom")
            self.assertEqual(smap["b"].machine, "worker-node-1")

            # Round-trip preserves model/cwd/machine
            rt = parse_workflow_yaml(serialize_workflow_yaml(spec))
            self.assertEqual(rt.step_map()["b"].model, "o3")
            self.assertEqual(rt.step_map()["b"].cwd, "/tmp/custom")
            self.assertEqual(rt.step_map()["b"].machine, "worker-node-1")

        # Fallback works cleanly when collie binary is unavailable
        wf_engines.clear_engine_cache()
        with mock.patch.object(wf_engines, "_find_collie_binary", return_value=None):
            wf_engines.clear_engine_cache()
            fb = wf_engines.discover_engines(default_worker_kind="claude", force_refresh=True)
            self.assertEqual(fb["source"], "fallback")
            self.assertEqual([e["kind"] for e in fb["engines"]], ["claude", "codex", "antigravity"])
            # antigravity passes even in fallback mode
            spec_fb = parse_workflow_dict(
                {
                    "id": "fb-wf",
                    "name": "Fallback",
                    "steps": [{"id": "a", "worker_kind": "antigravity", "model": "", "prompt": "hi"}],
                }
            )
            self.assertIsNone(spec_fb.step_map()["a"].model)
            self.assertNotIn("model", spec_fb.step_map()["a"].to_dict())
        wf_engines.clear_engine_cache()

    def test_yaml_parse_error_surfaces_deepest_problem_line(self) -> None:
        bad_yaml = (
            "id: line-test\n"
            "name: Line Test\n"
            "steps:\n"
            "  - id: a\n"
            "    title: A\n"
            "    prompt: ok\n"
            "  bad_indent: [1, 2\n"
        )
        with self.assertRaises(WorkflowValidationError) as ctx:
            parse_workflow_yaml(bad_yaml)
        msg = str(ctx.exception)
        self.assertIn("line 7", msg)
        self.assertNotIn("<unicode string>", msg)

    def test_pr19_unquoted_shell_command_template_warning_and_builtin_git_diff_separator(self) -> None:
        from workflow_runner.schema import collect_workflow_warnings, load_workflow_file

        unsafe_spec = parse_workflow_yaml(
            """
id: unquoted-shell-warn
name: Unquoted Shell Warn
inputs:
  ref: { type: string, default: main }
steps:
  - id: s1
    type: shell
    command: "git diff {{ inputs.ref }}"
"""
        )
        warns = collect_workflow_warnings(unsafe_spec)
        self.assertEqual(len(warns), 1)
        self.assertIn("shell_quote", warns[0])

        safe_spec = parse_workflow_yaml(
            """
id: quoted-shell-ok
name: Quoted Shell OK
inputs:
  ref: { type: string, default: main }
steps:
  - id: s1
    type: shell
    command: "git diff {{ inputs.ref | shell_quote }} --"
  - id: s2
    type: shell
    argv: ["git", "diff", "{{ inputs.ref }}", "--"]
"""
        )
        self.assertEqual(collect_workflow_warnings(safe_spec), [])

        builtin_review = load_workflow_file(REPO_ROOT / "workflows" / "code-change-review-loop.yaml")
        self.assertEqual(collect_workflow_warnings(builtin_review), [])
        cmd = builtin_review.step_map()["collect_and_test"].command or ""
        self.assertIn('["git","diff","--stat",base_ref,"--"]', cmd)

    def test_pr19_macos_user_site_packages_fallback_in_entrypoints(self) -> None:
        for fname in ("update.py", "service.py", "wf_cli.py"):
            src = (REPO_ROOT / fname).read_text(encoding="utf-8")
            self.assertIn('Library" / "Python"', src, f"{fname} should include macOS user site-packages fallback")


if __name__ == "__main__":
    unittest.main()
