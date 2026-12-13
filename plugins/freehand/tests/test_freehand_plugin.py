"""Automated test suite for the open-source Collie FreeHand ACP plugin."""
from __future__ import annotations

import http.server
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = PLUGIN_DIR.parent.parent
WRAPPER_BIN = PLUGIN_DIR / "bin" / "freehand-acp"
INSTALL_SH = PLUGIN_DIR / "scripts" / "install.sh"
UNINSTALL_SH = PLUGIN_DIR / "scripts" / "uninstall.sh"

if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import freehand_acp  # noqa: E402

COLLIE_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9._:/@\[\]=,-]{1,120}$")


def _write_fake_freehand(
    path: Path,
    *,
    global_no_undo: bool = False,
    acp_no_undo: bool = False,
    record_file: Path | None = None,
) -> Path:
    """Create a lightweight fake `freehand` CLI for offline subprocess tests."""
    global_help = "usage: freehand [options] [command]\n" + (
        "  --no-undo            Disable per-turn undo snapshots\n" if global_no_undo else ""
    )
    acp_help = "usage: freehand acp [options]\n" + (
        "  --no-undo            Disable per-turn undo snapshots\n" if acp_no_undo else ""
    )
    record_snippet = ""
    if record_file is not None:
        record_snippet = (
            f"Path({str(record_file)!r}).write_text(json.dumps({{"
            "'argv': sys.argv[1:], "
            "'cwd': os.getcwd(), "
            "'freehand_home': os.environ.get('FREEHAND_HOME', '')"
            "}), encoding='utf-8')\n"
        )
    script = (
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "if args == ['--version']:\n"
        "    print('freehand 0.9.9-test')\n"
        "    raise SystemExit(0)\n"
        "if args == ['--help']:\n"
        f"    print({global_help!r})\n"
        "    raise SystemExit(0)\n"
        "if args == ['acp', '--help']:\n"
        f"    print({acp_help!r})\n"
        "    raise SystemExit(0)\n"
        f"{record_snippet}"
        "print(json.dumps({'ok': True, 'argv': args}))\n"
    )
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def _build_fake_freehand_wheel(dest_dir: Path, version: str = "0.0.1") -> Path:
    """Build a minimal pure-Python wheel providing a `freehand` console script offline."""
    whl_path = dest_dir / f"freehand_ai-{version}-py3-none-any.whl"
    dist_info = f"freehand_ai-{version}.dist-info"

    module_src = (
        "import json, sys\n"
        f"__version__ = {version!r}\n"
        "def main():\n"
        "    args = sys.argv[1:]\n"
        "    if '--version' in args:\n"
        "        print(f'freehand {__version__}')\n"
        "        return 0\n"
        "    if '--help' in args:\n"
        "        print('usage: freehand [--provider P] [--model M] acp')\n"
        "        return 0\n"
        "    print(json.dumps({'argv': args}))\n"
        "    return 0\n"
    )
    metadata = (
        "Metadata-Version: 2.1\n"
        "Name: freehand-ai\n"
        f"Version: {version}\n"
        "Summary: Minimal offline test stub for freehand-ai\n"
    )
    wheel_meta = (
        "Wheel-Version: 1.0\n"
        "Generator: test-harness\n"
        "Root-Is-Purelib: true\n"
        "Tag: py3-none-any\n"
    )
    entry_points = "[console_scripts]\nfreehand = freehand_stub:main\n"

    with zipfile.ZipFile(whl_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("freehand_stub.py", module_src)
        zf.writestr(f"{dist_info}/METADATA", metadata)
        zf.writestr(f"{dist_info}/WHEEL", wheel_meta)
        zf.writestr(f"{dist_info}/entry_points.txt", entry_points)
        zf.writestr(f"{dist_info}/RECORD", "")
    return whl_path


class ManifestAndLayoutTests(unittest.TestCase):
    def test_manifests_and_pack_index_conform_to_v2_contract(self) -> None:
        plugin = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        agent = json.loads((PLUGIN_DIR / "agent.json").read_text(encoding="utf-8"))
        pack = json.loads((REPO_ROOT / "collie-plugins.json").read_text(encoding="utf-8"))

        self.assertEqual(plugin["schema_version"], 2)
        self.assertEqual(plugin["id"], "freehand")
        self.assertEqual(plugin["kind"], "bridge")
        self.assertEqual(plugin["agent_file"], "agent.json")
        self.assertEqual(plugin["permissions"]["access"], "read_write")
        self.assertEqual(plugin["permissions"]["write_confirmation"], "none")
        self.assertIn("plugins/freehand/plugin.json", pack["plugins"])

        self.assertEqual(agent["id"], "freehand")
        self.assertEqual(agent["protocol"], "acp")
        self.assertEqual(agent["command"], "collie-freehand-acp")
        self.assertEqual(agent["models_command"], ["--models", "--json"])
        self.assertEqual(agent["model_flag"], "--model")
        self.assertEqual(agent["effort_flag"], "--effort")
        self.assertTrue(agent["supports_effort"])
        self.assertFalse(agent["send_config_set_model"])
        self.assertTrue(agent["models"])

    def test_file_permissions_are_safe_for_collie_strict_validation(self) -> None:
        for script in (WRAPPER_BIN, INSTALL_SH, UNINSTALL_SH):
            mode = stat.S_IMODE(script.stat().st_mode)
            self.assertEqual(mode & 0o022, 0, f"{script} must not be group/world-writable")
            self.assertNotEqual(mode & 0o111, 0, f"{script} must be executable")
        for manifest in (PLUGIN_DIR / "plugin.json", PLUGIN_DIR / "agent.json"):
            mode = stat.S_IMODE(manifest.stat().st_mode)
            self.assertEqual(mode & 0o022, 0, f"{manifest} must not be group/world-writable")


class DynamicModelsContractTests(unittest.TestCase):
    def test_cli_models_json_matches_collie_schema(self) -> None:
        env = {"PATH": os.environ.get("PATH", ""), "ANTHROPIC_API_KEY": "sk-ant-test"}
        proc = subprocess.run(
            [sys.executable, str(WRAPPER_BIN), "--models", "--json"],
            capture_output=True,
            text=True,
            env=env,
            check=True,
        )
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["default_model"], "claude-opus-5-5")
        self.assertEqual(payload["default_effort"], "high")
        self.assertEqual(payload["efforts"], ["none", "low", "medium", "high", "max"])
        self.assertGreaterEqual(len(payload["models"]), 2)
        for item in payload["models"]:
            self.assertRegex(item["id"], COLLIE_MODEL_NAME_RE)
            self.assertEqual(item["note"], "Anthropic Messages")
            self.assertIn("high", item["efforts"])

    def test_models_payload_adapts_to_provider_and_credentials(self) -> None:
        openai_only = freehand_acp.build_models_payload({"OPENAI_API_KEY": "sk-openai-test"})
        self.assertTrue(openai_only["default_model"].startswith("gpt-"))
        self.assertTrue(all(m["note"] == "OpenAI Responses" for m in openai_only["models"]))
        self.assertEqual(openai_only["efforts"], ["low", "medium", "high", "xhigh"])

        or_only = freehand_acp.build_models_payload({"OPENROUTER_API_KEY": "sk-or-test"})
        self.assertEqual(or_only["default_model"], "anthropic/claude-opus-5.5")
        self.assertTrue(all("OpenRouter" in m["note"] for m in or_only["models"]))

        dual = freehand_acp.build_models_payload({
            "ANTHROPIC_API_KEY": "sk-ant-test",
            "OPENAI_API_KEY": "sk-openai-test",
        })
        notes = {m["note"] for m in dual["models"]}
        self.assertEqual(notes, {"Anthropic Messages", "OpenAI Responses"})

    def test_custom_freehand_models_and_effort_normalization(self) -> None:
        payload = freehand_acp.build_models_payload({
            "FREEHAND_PROVIDER": "gateway",
            "FREEHAND_API_BASE": "http://127.0.0.1:4000/v1",
            "FREEHAND_MODELS": "claude-sonnet-4-6, gpt-6-astra, gemini-4-neon",
            "FREEHAND_MODEL": "gpt-6-astra",
            "FREEHAND_EFFORT": "off",
        })
        self.assertEqual(payload["default_model"], "gpt-6-astra")
        self.assertEqual(payload["default_effort"], "none")
        by_id = {m["id"]: m for m in payload["models"]}
        self.assertEqual(by_id["claude-sonnet-4-6"]["note"], "Anthropic Messages")
        self.assertEqual(by_id["gpt-6-astra"]["note"], "OpenAI Responses")
        self.assertEqual(by_id["gemini-4-neon"]["note"], "OpenAI-Compatible Chat")

    def test_isolated_config_model_picked_up_as_default(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fh_home = Path(tmp) / "fh-home"
            fh_home.mkdir()
            (fh_home / "config.json").write_text(json.dumps({"model": "custom-local-coder"}), encoding="utf-8")
            payload = freehand_acp.build_models_payload({
                "FREEHAND_HOME": str(fh_home),
                "FREEHAND_API_BASE": "http://127.0.0.1:11434/v1",
            })
            self.assertEqual(payload["default_model"], "custom-local-coder")
            self.assertEqual(payload["models"][0]["id"], "custom-local-coder")

    def test_optional_live_model_discovery_against_local_http_server(self) -> None:
        received_headers: dict[str, str] = {}

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                received_headers.update({k.lower(): v for k, v in self.headers.items()})
                body = json.dumps({
                    "data": [
                        {"id": "claude-opus-5-5"},
                        {"id": "gpt-6.1-sol"},
                        {"id": "qwen3:32b"},
                    ]
                }).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            payload = freehand_acp.build_models_payload({
                "FREEHAND_PROVIDER": "gateway",
                "FREEHAND_API_BASE": f"http://127.0.0.1:{port}/v1",
                "FREEHAND_API_KEY_ENV": "GATEWAY_API_KEY",
                "GATEWAY_API_KEY": "gw-secret-token",
                "FREEHAND_DISCOVER_MODELS": "1",
            })
        finally:
            server.shutdown()
            server.server_close()

        self.assertEqual(received_headers.get("authorization"), "Bearer gw-secret-token")
        ids = [m["id"] for m in payload["models"]]
        self.assertEqual(ids, ["claude-opus-5-5", "gpt-6.1-sol", "qwen3:32b"])

    def test_models_human_table_output(self) -> None:
        proc = subprocess.run(
            [sys.executable, str(WRAPPER_BIN), "--models"],
            capture_output=True,
            text=True,
            env={"PATH": os.environ.get("PATH", ""), "OPENAI_API_KEY": "sk-test"},
            check=True,
        )
        self.assertIn("default_model:", proc.stdout)
        self.assertIn("ID\tPROTOCOL\tEFFORTS\tLABEL", proc.stdout)
        self.assertIn("gpt-6.1-sol", proc.stdout)


class ProtocolRoutingTests(unittest.TestCase):
    def test_claude_routes_to_native_anthropic_and_strips_v1_on_shared_gateway(self) -> None:
        route = freehand_acp.resolve_route(
            "claude-opus-5-5",
            {
                "FREEHAND_PROVIDER": "gateway",
                "FREEHAND_API_BASE": "http://127.0.0.1:4000/v1",
                "OPENAI_API_KEY": "sk-gw-shared",
            },
        )
        self.assertEqual(route.provider, "anthropic")
        self.assertEqual(route.api_base, "http://127.0.0.1:4000")
        self.assertEqual(route.api_key_env, "OPENAI_API_KEY")

    def test_claude_honors_explicit_anthropic_base_override(self) -> None:
        route = freehand_acp.resolve_route(
            "anthropic/claude-sonnet-4-6",
            {
                "FREEHAND_API_BASE": "https://gateway.example.com/v1",
                "FREEHAND_ANTHROPIC_API_BASE": "https://gateway.example.com/anthropic/v1/messages",
                "ANTHROPIC_API_KEY": "sk-ant-key",
            },
        )
        self.assertEqual(route.provider, "anthropic")
        self.assertEqual(route.api_base, "https://gateway.example.com/anthropic")
        self.assertEqual(route.api_key_env, "ANTHROPIC_API_KEY")

    def test_openai_models_route_to_native_responses(self) -> None:
        for model in ("gpt-6.1-sol", "gpt-6-astra", "o3", "o4-mini", "openai/gpt-5.4"):
            route = freehand_acp.resolve_route(
                model,
                {
                    "FREEHAND_API_BASE": "https://gateway.example.com/v1/responses",
                    "FREEHAND_API_KEY_ENV": "GATEWAY_API_KEY",
                },
            )
            self.assertEqual(route.provider, "openai-responses", msg=model)
            self.assertEqual(route.api_base, "https://gateway.example.com/v1", msg=model)
            self.assertEqual(route.api_key_env, "GATEWAY_API_KEY", msg=model)

    def test_third_party_models_route_to_openai_chat_on_gateway(self) -> None:
        for model in ("gemini-4-neon", "deepseek-v4-pro", "qwen3:32b", "openai/gpt-oss-120b"):
            route = freehand_acp.resolve_route(
                model,
                {
                    "FREEHAND_API_BASE": "https://gateway.example.com/v1/chat/completions",
                    "OPENAI_API_KEY": "sk-gw",
                },
            )
            self.assertEqual(route.provider, "openai-chat", msg=model)
            self.assertEqual(route.api_base, "https://gateway.example.com/v1", msg=model)
            self.assertEqual(route.api_key_env, "OPENAI_API_KEY", msg=model)

    def test_openrouter_uses_chat_completions_even_for_claude(self) -> None:
        route = freehand_acp.resolve_route(
            "anthropic/claude-opus-5.5",
            {"OPENROUTER_API_KEY": "sk-or-test"},
        )
        self.assertEqual(route.provider, "openai-chat")
        self.assertEqual(route.api_base, freehand_acp.OPENROUTER_API_BASE)
        self.assertEqual(route.api_key_env, "OPENROUTER_API_KEY")

        route_url = freehand_acp.resolve_route(
            "anthropic/claude-opus-5.5",
            {
                "FREEHAND_API_BASE": "https://openrouter.ai/api/v1",
                "OPENROUTER_API_KEY": "sk-or-test",
                "ANTHROPIC_API_KEY": "sk-ant-other",
            },
        )
        self.assertEqual(route_url.provider, "openai-chat")
        self.assertEqual(route_url.api_key_env, "OPENROUTER_API_KEY")

    def test_explicit_provider_overrides_model_family(self) -> None:
        route = freehand_acp.resolve_route(
            "claude-opus-5-5",
            {
                "FREEHAND_PROVIDER": "openai-chat",
                "FREEHAND_API_BASE": "http://127.0.0.1:8000/v1",
                "OPENAI_API_KEY": "sk-local",
            },
        )
        self.assertEqual(route.provider, "openai-chat")
        self.assertEqual(route.api_base, "http://127.0.0.1:8000/v1")

    def test_invalid_provider_and_missing_chat_base_raise_clear_errors(self) -> None:
        with self.assertRaises(ValueError):
            freehand_acp.resolve_route("gpt-6.1-sol", {"FREEHAND_PROVIDER": "nonexistent"})
        with self.assertRaises(ValueError):
            freehand_acp.resolve_route("local-model", {"FREEHAND_PROVIDER": "openai-chat"})

    def test_wrapper_execs_fake_freehand_with_routed_args_and_isolated_home(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            (repo / ".git").mkdir(parents=True)
            state_dir = root / "state"
            record = root / "invoked.json"
            fake_bin = _write_fake_freehand(root / "freehand", record_file=record)

            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(root / "user-home"),
                "FREEHAND_BIN": str(fake_bin),
                "FREEHAND_PLUGIN_STATE_DIR": str(state_dir),
                "FREEHAND_API_BASE": "http://127.0.0.1:4000/v1",
                "ANTHROPIC_API_KEY": "sk-ant-test",
            }
            proc = subprocess.run(
                [
                    sys.executable,
                    str(WRAPPER_BIN),
                    "--model",
                    "claude-opus-5-5",
                    "--effort",
                    "max",
                    "--cwd",
                    str(repo),
                ],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            self.assertEqual(proc.returncode, 0)
            captured = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(
                captured["argv"],
                [
                    "--provider",
                    "anthropic",
                    "--api-base",
                    "http://127.0.0.1:4000",
                    "--api-key-env",
                    "ANTHROPIC_API_KEY",
                    "--model",
                    "claude-opus-5-5",
                    "--effort",
                    "max",
                    "acp",
                ],
            )
            self.assertEqual(Path(captured["freehand_home"]), (state_dir / "home").resolve())
            self.assertEqual(stat.S_IMODE((state_dir / "home").stat().st_mode), 0o700)
            self.assertFalse((root / "user-home" / ".freehand").exists())


class WorkspaceGuardrailTests(unittest.TestCase):
    def test_git_repo_worktree_and_small_dir_pass_without_blocking(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = _write_fake_freehand(root / "freehand")

            # 1) Regular git repo with many subdirs -> safe.
            git_repo = root / "mono"
            (git_repo / ".git").mkdir(parents=True)
            for i in range(40):
                (git_repo / f"pkg-{i}").mkdir()
            d1 = freehand_acp.evaluate_workspace_guard(git_repo, str(fake_bin), {}, home_dir=root / "home")
            self.assertTrue(d1.allow)
            self.assertIsNone(d1.no_undo_placement)

            # 2) Git worktree (`.git` is a regular file) -> safe.
            wt = root / "wt-feature"
            wt.mkdir()
            (wt / ".git").write_text("gitdir: ../mono/.git/worktrees/wt-feature\n", encoding="utf-8")
            nested_sub = wt / "src" / "pkg"
            nested_sub.mkdir(parents=True)
            d2 = freehand_acp.evaluate_workspace_guard(nested_sub, str(fake_bin), {}, home_dir=root / "home")
            self.assertTrue(d2.allow)

            # 3) Small non-git directory -> safe.
            small = root / "scratch"
            small.mkdir()
            (small / "notes.md").write_text("hi\n", encoding="utf-8")
            (small / "sub1").mkdir()
            d3 = freehand_acp.evaluate_workspace_guard(small, str(fake_bin), {}, home_dir=root / "home")
            self.assertTrue(d3.allow)

    def test_large_non_git_workspace_blocks_strict_and_allows_warn_or_override(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = _write_fake_freehand(root / "freehand", global_no_undo=False)
            agg = root / "workspace"
            agg.mkdir()
            for i in range(30):
                (agg / f"project-{i}").mkdir()

            # Default strict mode blocks with clear actionable guidance.
            strict_dec = freehand_acp.evaluate_workspace_guard(agg, str(fake_bin), {}, home_dir=root / "home")
            self.assertFalse(strict_dec.allow)
            self.assertIsNotNone(strict_dec.message)
            self.assertIn("git worktree", strict_dec.message)
            self.assertIn("FREEHAND_ALLOW_LARGE_WORKSPACE=1", strict_dec.message)

            # Explicit override allows with warning.
            override_dec = freehand_acp.evaluate_workspace_guard(
                agg, str(fake_bin), {"FREEHAND_ALLOW_LARGE_WORKSPACE": "1"}, home_dir=root / "home"
            )
            self.assertTrue(override_dec.allow)
            self.assertIsNotNone(override_dec.message)

            # Warn mode allows with warning.
            warn_dec = freehand_acp.evaluate_workspace_guard(
                agg, str(fake_bin), {"FREEHAND_WORKSPACE_GUARD": "warn"}, home_dir=root / "home"
            )
            self.assertTrue(warn_dec.allow)
            self.assertIsNotNone(warn_dec.message)

            # Off mode skips check silently.
            off_dec = freehand_acp.evaluate_workspace_guard(
                agg, str(fake_bin), {"FREEHAND_WORKSPACE_GUARD": "off"}, home_dir=root / "home"
            )
            self.assertTrue(off_dec.allow)
            self.assertIsNone(off_dec.message)

    def test_nested_git_repos_aggregation_triggers_guard_and_auto_no_undo(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            agg = root / "multi-repo"
            agg.mkdir()
            for name in ("repo-a", "repo-b", "repo-c"):
                (agg / name / ".git").mkdir(parents=True)

            # Without --no-undo support -> blocked in strict mode.
            bin_plain = _write_fake_freehand(root / "freehand-plain")
            blocked = freehand_acp.evaluate_workspace_guard(agg, str(bin_plain), {}, home_dir=root / "home")
            self.assertFalse(blocked.allow)
            self.assertIn("nested git repositories", blocked.message or "")

            # With global --no-undo support -> auto-enabled before `acp`.
            bin_global = _write_fake_freehand(root / "freehand-global", global_no_undo=True)
            dec_global = freehand_acp.evaluate_workspace_guard(agg, str(bin_global), {}, home_dir=root / "home")
            self.assertTrue(dec_global.allow)
            self.assertEqual(dec_global.no_undo_placement, "global")
            cmd_g = freehand_acp.build_freehand_command(
                str(bin_global),
                freehand_acp.resolve_route("gpt-6.1-sol", {"OPENAI_API_KEY": "sk-x"}),
                no_undo_placement=dec_global.no_undo_placement,
            )
            self.assertLess(cmd_g.index("--no-undo"), cmd_g.index("acp"))

            # With subcommand `acp --no-undo` support -> auto-enabled after `acp`.
            bin_acp = _write_fake_freehand(root / "freehand-acp-flag", acp_no_undo=True)
            dec_acp = freehand_acp.evaluate_workspace_guard(agg, str(bin_acp), {}, home_dir=root / "home")
            self.assertTrue(dec_acp.allow)
            self.assertEqual(dec_acp.no_undo_placement, "acp")
            cmd_a = freehand_acp.build_freehand_command(
                str(bin_acp),
                freehand_acp.resolve_route("gpt-6.1-sol", {"OPENAI_API_KEY": "sk-x"}),
                no_undo_placement=dec_acp.no_undo_placement,
            )
            self.assertGreater(cmd_a.index("--no-undo"), cmd_a.index("acp"))

    def test_cli_exits_2_when_blocked_by_workspace_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = _write_fake_freehand(root / "freehand")
            agg = root / "huge"
            agg.mkdir()
            for i in range(4):
                (agg / f"r{i}" / ".git").mkdir(parents=True)
            proc = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--cwd", str(agg), "--dry-run"],
                capture_output=True,
                text=True,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "HOME": str(root / "home"),
                    "FREEHAND_BIN": str(fake_bin),
                    "OPENAI_API_KEY": "sk-test",
                },
                check=False,
            )
            self.assertEqual(proc.returncode, 2)
            self.assertIn("Workspace guardrail triggered", proc.stderr)


class SandboxInstallUninstallTests(unittest.TestCase):
    def test_isolated_install_doctor_upgrade_and_traceless_uninstall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sandbox_home = root / "home"
            sandbox_home.mkdir()
            state_dir = root / "collie-plugin-state"
            bin_dir = root / "bin"
            wheel = _build_fake_freehand_wheel(root)

            base_env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(sandbox_home),
            }

            # 1) Dry-run leaves disk untouched.
            dry = subprocess.run(
                [
                    str(INSTALL_SH),
                    "--installer",
                    "venv",
                    "--python",
                    sys.executable,
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--package",
                    str(wheel),
                    "--dry-run",
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertIn("dry-run:", dry.stdout)
            self.assertFalse(state_dir.exists())
            self.assertFalse(bin_dir.exists())

            # 2) Full isolated install using local offline wheel.
            inst = subprocess.run(
                [
                    str(INSTALL_SH),
                    "--installer",
                    "venv",
                    "--python",
                    sys.executable,
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--package",
                    str(wheel),
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertIn("Installed FreeHand plugin", inst.stdout)
            shim = bin_dir / "collie-freehand-acp"
            self.assertTrue(shim.is_file())
            self.assertIn("# managed-by: collie-plugin-freehand", shim.read_text(encoding="utf-8"))
            self.assertTrue((state_dir / "venv" / "bin" / "freehand").is_file())
            self.assertEqual(stat.S_IMODE((state_dir / "home").stat().st_mode), 0o700)
            self.assertFalse((sandbox_home / ".freehand").exists())

            # 3) Shim works for --models --json, --doctor (secret-redacted), and --dry-run.
            models_proc = subprocess.run(
                [str(shim), "--models", "--json"],
                capture_output=True,
                text=True,
                env={**base_env, "ANTHROPIC_API_KEY": "sk-ant-do-not-leak"},
                check=True,
            )
            models_data = json.loads(models_proc.stdout)
            self.assertEqual(models_data["default_model"], "claude-opus-5-5")

            doc_proc = subprocess.run(
                [str(shim), "--doctor"],
                capture_output=True,
                text=True,
                env={**base_env, "ANTHROPIC_API_KEY": "sk-ant-do-not-leak"},
                check=True,
            )
            self.assertIn("freehand 0.0.1", doc_proc.stdout)
            self.assertIn("ANTHROPIC_API_KEY", doc_proc.stdout)
            self.assertNotIn("sk-ant-do-not-leak", doc_proc.stdout)
            self.assertNotIn("sk-ant-do-not-leak", doc_proc.stderr)

            git_repo = root / "demo-repo"
            (git_repo / ".git").mkdir(parents=True)
            dry_launch = subprocess.run(
                [str(shim), "--dry-run", "--model", "claude-opus-5-5", "--cwd", str(git_repo)],
                capture_output=True,
                text=True,
                env={**base_env, "ANTHROPIC_API_KEY": "sk-ant-do-not-leak"},
                check=True,
            )
            plan = json.loads(dry_launch.stdout)
            self.assertEqual(plan["provider"], "anthropic")
            self.assertEqual(Path(plan["freehand_home"]), (state_dir / "home").resolve())
            self.assertEqual(Path(plan["command"][0]), (state_dir / "venv" / "bin" / "freehand").resolve())

            # 4) Idempotent --upgrade.
            subprocess.run(
                [
                    str(INSTALL_SH),
                    "--installer",
                    "venv",
                    "--python",
                    sys.executable,
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--package",
                    str(wheel),
                    "--upgrade",
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )

            # 5) Uninstall with --keep-state preserves state/home only.
            sentinel = state_dir / "home" / "keep-me.txt"
            sentinel.write_text("session-data\n", encoding="utf-8")
            subprocess.run(
                [
                    str(UNINSTALL_SH),
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--keep-state",
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertFalse(shim.exists())
            self.assertFalse((state_dir / "venv").exists())
            self.assertTrue(sentinel.is_file())

            # 6) Reinstall and full traceless uninstall removes everything cleanly.
            subprocess.run(
                [
                    str(INSTALL_SH),
                    "--installer",
                    "venv",
                    "--python",
                    sys.executable,
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--package",
                    str(wheel),
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            subprocess.run(
                [
                    str(UNINSTALL_SH),
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                ],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertFalse(shim.exists())
            self.assertFalse(state_dir.exists())
            self.assertFalse((sandbox_home / ".freehand").exists())

    def test_install_and_uninstall_refuse_to_touch_unmanaged_shim(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_dir = root / "state"
            bin_dir = root / "bin"
            bin_dir.mkdir()
            foreign = bin_dir / "collie-freehand-acp"
            foreign.write_text("#!/bin/sh\necho custom-user-script\n", encoding="utf-8")
            foreign.chmod(0o755)
            wheel = _build_fake_freehand_wheel(root)

            env = {"PATH": os.environ.get("PATH", ""), "HOME": str(root / "home")}
            inst = subprocess.run(
                [
                    str(INSTALL_SH),
                    "--installer",
                    "venv",
                    "--python",
                    sys.executable,
                    "--state-dir",
                    str(state_dir),
                    "--bin-dir",
                    str(bin_dir),
                    "--package",
                    str(wheel),
                ],
                capture_output=True,
                text=True,
                env=env,
                check=False,
            )
            self.assertNotEqual(inst.returncode, 0)
            self.assertIn("refusing to overwrite unmanaged file", inst.stderr)
            self.assertIn("custom-user-script", foreign.read_text(encoding="utf-8"))

            uninst = subprocess.run(
                [str(UNINSTALL_SH), "--state-dir", str(state_dir), "--bin-dir", str(bin_dir)],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            self.assertIn("leaving untouched", uninst.stderr)
            self.assertTrue(foreign.is_file())
            self.assertIn("custom-user-script", foreign.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
