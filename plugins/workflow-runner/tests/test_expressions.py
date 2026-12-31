"""Tests for zero-eval template rendering and safe `when:` expression evaluator."""

from __future__ import annotations

import unittest

from workflow_runner.expressions import (
    ExpressionError,
    eval_when,
    extract_when_choice_checks,
    render_template,
    validate_template_syntax,
    validate_when_syntax,
)


class TestExpressions(unittest.TestCase):
    def setUp(self) -> None:
        self.ctx = {
            "inputs": {
                "service_name": "payments-api",
                "window_days": 7,
                "dry_run": True,
                "env": "prod",
            },
            "run": {"id": "wf-test-001", "run_dir": "/tmp/runs/wf-test-001"},
            "workflow": {"id": "service-health-audit", "name": "健康巡检", "version": "1.0.0"},
            "steps": {
                "topo-audit": {
                    "status": "completed",
                    "artifact_path": "/tmp/runs/wf-test-001/topo-audit",
                    "summary": "发现 1 个高危风险",
                    "output": {"p0_count": 1, "tags": ["anti-affinity", "hpa"], "nested": {"score": 82.5}},
                },
                "delivery_gate": {
                    "status": "completed",
                    "choice": "仅本地归档报告",
                    "note": "先归档",
                    "output": {"choice": "仅本地归档报告"},
                },
            },
        }

    def test_template_interpolation_and_filters(self) -> None:
        tpl = (
            "SVC={{ inputs.service_name }} win={{ inputs.window_days }} "
            "art={{ steps.topo-audit.artifact_path }} "
            "p0={{ steps.topo-audit.output.p0_count }} "
            "score={{ steps.topo-audit.output.nested.score }} "
            "choice={{ steps.delivery_gate.choice }} "
            "missing={{ steps.topo-audit.output.absent | default('none') }} "
            "tags={{ steps.topo-audit.output.tags | json }}"
        )
        validate_template_syntax(tpl)
        out = render_template(tpl, self.ctx)
        self.assertIn("SVC=payments-api", out)
        self.assertIn("win=7", out)
        self.assertIn("art=/tmp/runs/wf-test-001/topo-audit", out)
        self.assertIn("p0=1", out)
        self.assertIn("score=82.5", out)
        self.assertIn("choice=仅本地归档报告", out)
        self.assertIn("missing=none", out)
        self.assertIn('tags=["anti-affinity", "hpa"]', out)

    def test_when_expressions_all_operators(self) -> None:
        self.assertTrue(eval_when("{{ steps.delivery_gate.choice != '中止不归档' }}", self.ctx))
        self.assertFalse(eval_when("{{ steps.delivery_gate.choice == '中止不归档' }}", self.ctx))
        self.assertTrue(eval_when("steps.topo-audit.output.p0_count >= 1 and inputs.env == 'prod'", self.ctx))
        self.assertTrue(eval_when("inputs.window_days > 3 && !false", self.ctx))
        self.assertTrue(eval_when("inputs.env in ['prod', 'canary']", self.ctx))
        self.assertTrue(eval_when("inputs.env not in ['staging']", self.ctx))
        self.assertTrue(eval_when("steps.topo-audit.output.tags contains 'hpa'", self.ctx))
        self.assertFalse(eval_when("steps.topo-audit.output.missing_num > 0", self.ctx))
        self.assertTrue(eval_when("(inputs.window_days == 1 || inputs.window_days == 7) and inputs.dry_run == true", self.ctx))

    def test_rejects_code_injection_and_unsafe_paths(self) -> None:
        malicious = [
            "__import__('os').system('echo pwn')",
            "inputs.__class__.__mro__",
            "steps.topo_audit['__class__']",
            "open('/etc/passwd')",
            "eval('1+1')",
            "os.environ.HOME == '/root'",
        ]
        for expr in malicious:
            with self.assertRaises(ExpressionError, msg=f"Should reject: {expr}"):
                validate_when_syntax(expr)
            with self.assertRaises(ExpressionError, msg=f"Should reject eval: {expr}"):
                eval_when(expr, self.ctx)

        with self.assertRaises(ExpressionError):
            validate_template_syntax("{{ inputs.__class__ }}")
        with self.assertRaises(ExpressionError):
            validate_template_syntax("{{ unclosed")

    def test_r2_p1_02_missing_path_never_evaluates_true_on_neq_or_not_in(self) -> None:
        # Typo on step attribute (choise vs choice) must NEVER evaluate True for != or not in
        self.assertFalse(eval_when("{{ steps.delivery_gate.choise != '中止不归档' }}", self.ctx))
        self.assertFalse(eval_when("{{ steps.delivery_gate.choise not in ['中止不归档'] }}", self.ctx))
        # Missing nested output key must NEVER evaluate True for != or not in
        self.assertFalse(eval_when("steps.topo-audit.output.nonexistent != 'stop'", self.ctx))
        self.assertFalse(eval_when("steps.topo-audit.output.nonexistent not in ['stop']", self.ctx))
        self.assertFalse(eval_when("steps.topo-audit.output.nonexistent != null", self.ctx))
        self.assertFalse(eval_when("steps.topo-audit.output.nonexistent", self.ctx))
        # Explicit == null check for missing key evaluates True
        self.assertTrue(eval_when("steps.topo-audit.output.nonexistent == null", self.ctx))
        # Present keys still evaluate normally
        self.assertTrue(eval_when("steps.topo-audit.output.p0_count != 0", self.ctx))
        self.assertTrue(eval_when("steps.delivery_gate.choice not in ['中止不归档']", self.ctx))

    def test_template_allows_nested_json_go_templates_and_raw_blocks(self) -> None:
        # 1. Nested JSON with literal `}}` passes validation & renders unchanged
        json_prompt = 'Return JSON like {"meta": {"env": "prod", "nested": {"ok": true}}}'
        validate_template_syntax(json_prompt)
        self.assertEqual(render_template(json_prompt, self.ctx), json_prompt)

        # 2. Collie placeholder embedded inside nested JSON renders cleanly
        mixed_json = '{"meta": {"service": "{{ inputs.service_name }}", "env": "{{ inputs.env }}"}}'
        validate_template_syntax(mixed_json)
        self.assertEqual(
            render_template(mixed_json, self.ctx),
            '{"meta": {"service": "payments-api", "env": "prod"}}',
        )

        # 3. Docker / Go / Helm templates pass untouched alongside Collie templates
        docker_prompt = (
            "Check {{ inputs.service_name }} using: docker ps --format '{{.Names}}\\t{{.Status}}' "
            "and kubectl -o go-template='{{range .items}}{{.metadata.name}}{{end}}' "
            "and {{- .ID -}} and {{json .State}}"
        )
        validate_template_syntax(docker_prompt)
        rendered = render_template(docker_prompt, self.ctx)
        self.assertIn("Check payments-api using:", rendered)
        self.assertIn("{{.Names}}", rendered)
        self.assertIn("{{.Status}}", rendered)
        self.assertIn("{{range .items}}{{.metadata.name}}{{end}}", rendered)
        self.assertIn("{{- .ID -}}", rendered)
        self.assertIn("{{json .State}}", rendered)

        # 4. {% raw %}...{% endraw %} preserves arbitrary content and strips markers on render
        raw_prompt = (
            "Use {{ inputs.env }} and literal {% raw %}{{ os.environ.HOME }} {{ unclosed{% endraw %} done."
        )
        validate_template_syntax(raw_prompt)
        self.assertEqual(
            render_template(raw_prompt, self.ctx),
            "Use prod and literal {{ os.environ.HOME }} {{ unclosed done.",
        )

        # 5. Quoted `}}` inside filter default does not prematurely close placeholder
        quoted_default = "val={{ steps.topo-audit.output.absent | default('a}}b') }}"
        validate_template_syntax(quoted_default)
        self.assertEqual(render_template(quoted_default, self.ctx), "val=a}}b")

        # 6. Genuinely broken Collie templates are still rejected
        for broken in (
            "{{ inputs.service_name",
            "{{ inputs.service_name\n{{ inputs.env }}",
            "{{ }}",
            "{{ os.environ.HOME }}",
            "{% raw %}never closed",
            "stray {% endraw %}",
        ):
            with self.subTest(broken=broken):
                with self.assertRaises(ExpressionError):
                    validate_template_syntax(broken)

    def test_extract_when_choice_checks_all_forms(self) -> None:
        self.assertEqual(
            extract_when_choice_checks("{{ steps.g1.choice == '批准继续' }}"),
            [("g1", "==", "批准继续")],
        )
        self.assertEqual(
            extract_when_choice_checks("'中止' != steps.g1.choice"),
            [("g1", "!=", "中止")],
        )
        self.assertEqual(
            extract_when_choice_checks("steps.g1.choice in ['A', 'B'] and steps.g2.choice not in ['C']"),
            [("g1", "in", "A"), ("g1", "in", "B"), ("g2", "not in", "C")],
        )


if __name__ == "__main__":
    unittest.main()
