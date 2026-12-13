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
            "'freehand_home': os.environ.get('FREEHAND_HOME', ''), "
            "'freehand_api_key': os.environ.get('FREEHAND_API_KEY', ''), "
            "'gateway_api_key': os.environ.get('GATEWAY_API_KEY', '')"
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
        self.assertEqual(plugin["version"], "0.2.0")
        self.assertEqual(plugin["kind"], "bridge")
        self.assertEqual(plugin["config_file"], "${COLLIE_DIR}/freehand/config.json")
        self.assertEqual(plugin["agent_file"], "agent.json")
        self.assertEqual(plugin["permissions"]["access"], "read_write")
        self.assertEqual(plugin["permissions"]["write_confirmation"], "none")
        self.assertIn("plugins/freehand/plugin.json", pack["plugins"])

        schema_by_key = {f["key"]: f for f in plugin["config_schema"]}
        self.assertEqual(
            list(schema_by_key.keys()),
            [
                "api_base",
                "api_key",
                "default_model",
                "provider",
                "default_effort",
                "api_key_env",
                "discover_models",
                "workspace_guard",
            ],
        )
        self.assertEqual(schema_by_key["api_key"]["type"], "secret")
        self.assertEqual(schema_by_key["api_key"]["env"], "FREEHAND_API_KEY")
        self.assertEqual(schema_by_key["provider"]["type"], "select")
        self.assertEqual(
            [o["value"] for o in schema_by_key["provider"]["options"]],
            ["auto", "anthropic", "openai-responses", "openai-chat", "openrouter", "gateway"],
        )
        self.assertEqual(schema_by_key["default_effort"]["type"], "select")
        self.assertIn("none", [o["value"] for o in schema_by_key["default_effort"]["options"]])
        self.assertEqual(schema_by_key["discover_models"]["type"], "boolean")
        self.assertTrue(schema_by_key["discover_models"]["default"])
        self.assertEqual(schema_by_key["workspace_guard"]["default"], "strict")

        self.assertEqual(agent["id"], "freehand")
        self.assertEqual(agent["protocol"], "acp")
        self.assertEqual(agent["command"], "collie-freehand-acp")
        self.assertEqual(agent["models_command"], ["--models", "--json"])
        self.assertEqual(agent["model_flag"], "--model")
        self.assertEqual(agent["effort_flag"], "--effort")
        self.assertNotIn("default_effort", agent)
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

    def test_uninstall_preserves_config_by_default_and_purge_removes_it_cleanly(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sandbox_home = root / "home"
            collie_dir = sandbox_home / ".collie"
            cfg_dir = collie_dir / "freehand"
            cfg_dir.mkdir(parents=True)
            cfg_file = cfg_dir / "config.json"
            cfg_file.write_text(json.dumps({"api_base": "https://api.example.com/v1"}), encoding="utf-8")
            cfg_file.chmod(0o600)
            state_dir = collie_dir / "plugins" / "freehand" / ".state"
            bin_dir = root / "bin"
            wheel = _build_fake_freehand_wheel(root)
            env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(sandbox_home),
                "COLLIE_DIR": str(collie_dir),
            }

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
                env=env,
                check=True,
            )

            # Default uninstall keeps ~/.collie/freehand/config.json intact (matches Collie keep_config=1).
            subprocess.run(
                [str(UNINSTALL_SH), "--state-dir", str(state_dir), "--bin-dir", str(bin_dir)],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            self.assertFalse((bin_dir / "collie-freehand-acp").exists())
            self.assertFalse(state_dir.exists())
            self.assertTrue(cfg_file.is_file())

            # --purge removes ~/.collie/freehand/config.json and empty parent dir cleanly.
            subprocess.run(
                [str(UNINSTALL_SH), "--state-dir", str(state_dir), "--bin-dir", str(bin_dir), "--purge"],
                capture_output=True,
                text=True,
                env=env,
                check=True,
            )
            self.assertFalse(cfg_file.exists())
            self.assertFalse(cfg_dir.exists())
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


class ConfigSecretsAndEndpointTests(unittest.TestCase):
    def _setup_collie_config(
        self,
        root: Path,
        *,
        config: dict[str, object] | None = None,
        secrets: dict[str, object] | None = None,
    ) -> Path:
        collie_dir = root / "collie-home"
        if config is not None:
            cfg_path = collie_dir / "freehand" / "config.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(json.dumps(config), encoding="utf-8")
            cfg_path.chmod(0o600)
        if secrets is not None:
            sec_path = collie_dir / "secrets.json"
            sec_path.parent.mkdir(parents=True, exist_ok=True)
            sec_path.write_text(json.dumps(secrets), encoding="utf-8")
            sec_path.chmod(0o600)
        return collie_dir

    def test_precedence_cli_over_env_over_config_and_secrets_zero_argv_leak(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            repo = root / "repo"
            (repo / ".git").mkdir(parents=True)
            record = root / "invoked.json"
            fake_bin = _write_fake_freehand(root / "freehand", record_file=record)
            secret_token = "sk-test-vault-secret-99887766"
            collie_dir = self._setup_collie_config(
                root,
                config={
                    "api_base": "https://api.example.com/v1",
                    "default_model": "claude-opus-5-5",
                    "provider": "auto",
                    "default_effort": "none",
                    "discover_models": False,
                    "workspace_guard": "warn",
                },
                secrets={"plugin:freehand": {"api_key": secret_token}},
            )

            base_env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(root / "user-home"),
                "COLLIE_DIR": str(collie_dir),
                "FREEHAND_BIN": str(fake_bin),
                "FREEHAND_PLUGIN_STATE_DIR": str(root / "state"),
                # Unrelated host key must NOT hijack plugin:freehand secret.
                "ANTHROPIC_API_KEY": "sk-ant-host-other",
            }

            # 1) Pure config.json + secrets.json launch:
            #    - Anthropic strips trailing /v1
            #    - effort=none flows from config.json
            #    - secret injected ONLY via FREEHAND_API_KEY child env, never argv/stdout/stderr
            proc = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--cwd", str(repo)],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertNotIn(secret_token, proc.stdout)
            self.assertNotIn(secret_token, proc.stderr)
            captured = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(
                captured["argv"],
                [
                    "--provider",
                    "anthropic",
                    "--api-base",
                    "https://api.example.com",
                    "--api-key-env",
                    "FREEHAND_API_KEY",
                    "--model",
                    "claude-opus-5-5",
                    "--effort",
                    "none",
                    "acp",
                ],
            )
            self.assertEqual(captured["freehand_api_key"], secret_token)
            self.assertNotIn(secret_token, " ".join(captured["argv"]))

            # 2) Explicit env vars override config.json + secrets.json.
            env_override = {
                **base_env,
                "FREEHAND_API_BASE": "https://override.example.com",
                "FREEHAND_MODEL": "gpt-6.1-sol",
                "FREEHAND_EFFORT": "medium",
                "FREEHAND_API_KEY": "sk-env-override-112233",
            }
            subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--cwd", str(repo)],
                capture_output=True,
                text=True,
                env=env_override,
                check=True,
            )
            captured_env = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(
                captured_env["argv"],
                [
                    "--provider",
                    "openai-responses",
                    "--api-base",
                    "https://override.example.com/v1",
                    "--api-key-env",
                    "FREEHAND_API_KEY",
                    "--model",
                    "gpt-6.1-sol",
                    "--effort",
                    "medium",
                    "acp",
                ],
            )
            self.assertEqual(captured_env["freehand_api_key"], "sk-env-override-112233")

            # 3) CLI args override BOTH explicit env vars and config.json.
            subprocess.run(
                [
                    sys.executable,
                    str(WRAPPER_BIN),
                    "--cwd",
                    str(repo),
                    "--model",
                    "provider/custom-chat-model",
                    "--effort",
                    "low",
                ],
                capture_output=True,
                text=True,
                env=env_override,
                check=True,
            )
            captured_cli = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(
                captured_cli["argv"],
                [
                    "--provider",
                    "openai-chat",
                    "--api-base",
                    "https://override.example.com/v1",
                    "--api-key-env",
                    "FREEHAND_API_KEY",
                    "--model",
                    "provider/custom-chat-model",
                    "--effort",
                    "low",
                    "acp",
                ],
            )

    def test_api_key_env_fallback_and_validation_never_echoes_secret(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            collie_dir = self._setup_collie_config(
                root,
                config={
                    "api_base": "https://gateway.example.com",
                    "default_model": "gpt-6.1-sol",
                    "api_key_env": "GATEWAY_API_KEY",
                    "discover_models": False,
                },
            )
            env = {
                "COLLIE_DIR": str(collie_dir),
                "GATEWAY_API_KEY": "gw-fallback-secret-555",
            }
            route = freehand_acp.resolve_route(None, env)
            self.assertEqual(route.provider, "openai-responses")
            self.assertEqual(route.api_base, "https://gateway.example.com/v1")
            self.assertEqual(route.api_key_env, "GATEWAY_API_KEY")

            # Adding plugin:freehand secret overrides config.json api_key_env fallback.
            self._setup_collie_config(root, secrets={"plugin:freehand": {"api_key": "sk-vault-wins"}})
            route_secret = freehand_acp.resolve_route(None, env)
            self.assertEqual(route_secret.api_key_env, "FREEHAND_API_KEY")

            # Explicit FREEHAND_API_KEY_ENV overrides both secrets.json and config.json.
            route_env = freehand_acp.resolve_route(
                None,
                {**env, "FREEHAND_API_KEY_ENV": "GATEWAY_API_KEY"},
            )
            self.assertEqual(route_env.api_key_env, "GATEWAY_API_KEY")

            # Accidentally putting a raw secret in api_key_env raises ValueError without echoing the secret.
            bad_secret = "sk-raw-key-pasted-into-env-name-987654"
            bad_collie = self._setup_collie_config(
                root / "bad",
                config={"api_key_env": bad_secret},
            )
            with self.assertRaises(ValueError) as ctx:
                freehand_acp.resolve_route("gpt-6.1-sol", {"COLLIE_DIR": str(bad_collie)})
            self.assertNotIn(bad_secret, str(ctx.exception))

    def test_url_normalization_for_anthropic_and_openai_protocols(self) -> None:
        # Anthropic strips /v1 and endpoint suffixes.
        for raw, expected in (
            ("https://api.example.com/v1", "https://api.example.com"),
            ("https://api.example.com/v1/", "https://api.example.com"),
            ("https://api.example.com/v1/messages", "https://api.example.com"),
            ("https://api.example.com/proxy/v1", "https://api.example.com/proxy"),
            ("https://api.example.com", "https://api.example.com"),
        ):
            r = freehand_acp.resolve_route("claude-opus-5-5", {"FREEHAND_API_BASE": raw})
            self.assertEqual(r.provider, "anthropic", msg=raw)
            self.assertEqual(r.api_base, expected, msg=raw)

        # OpenAI Responses & Chat normalize bare/prefix URLs with /v1 and preserve existing version paths.
        for raw, expected in (
            ("https://api.example.com", "https://api.example.com/v1"),
            ("https://api.example.com/", "https://api.example.com/v1"),
            ("https://api.example.com/proxy", "https://api.example.com/proxy/v1"),
            ("https://api.example.com/v1", "https://api.example.com/v1"),
            ("https://api.example.com/v1/responses", "https://api.example.com/v1"),
            ("https://api.example.com/v1/chat/completions", "https://api.example.com/v1"),
            ("https://api.example.com/v1/messages", "https://api.example.com/v1"),
            ("https://api.example.com/api/v3", "https://api.example.com/api/v3"),
            ("https://api.example.com/v1beta/openai", "https://api.example.com/v1beta/openai"),
        ):
            r_oai = freehand_acp.resolve_route("gpt-6.1-sol", {"FREEHAND_API_BASE": raw})
            self.assertEqual(r_oai.provider, "openai-responses", msg=raw)
            self.assertEqual(r_oai.api_base, expected, msg=raw)

            r_chat = freehand_acp.resolve_route(
                "gpt-6.1-sol",
                {"FREEHAND_PROVIDER": "openai-chat", "FREEHAND_API_BASE": raw},
            )
            self.assertEqual(r_chat.provider, "openai-chat", msg=raw)
            self.assertEqual(r_chat.api_base, expected, msg=raw)

    def test_effort_none_exposed_for_anthropic_and_chat_models_from_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            collie_dir = self._setup_collie_config(
                root,
                config={
                    "api_base": "https://api.example.com/v1",
                    "default_model": "claude-opus-5-5",
                    "provider": "auto",
                    "default_effort": "none",
                    "discover_models": False,
                },
                secrets={"plugin:freehand": {"api_key": "sk-test-key"}},
            )
            payload = freehand_acp.build_models_payload({"COLLIE_DIR": str(collie_dir)})
            self.assertEqual(payload["default_model"], "claude-opus-5-5")
            self.assertEqual(payload["default_effort"], "none")
            self.assertIn("none", payload["efforts"])
            by_id = {m["id"]: m for m in payload["models"]}
            self.assertIn("none", by_id["claude-opus-5-5"]["efforts"])

            # Even OpenAI-named models expose `none` when routed via openai-chat.
            chat_payload = freehand_acp.build_models_payload({
                "COLLIE_DIR": str(collie_dir),
                "FREEHAND_PROVIDER": "openai-chat",
                "FREEHAND_MODELS": "gpt-6.1-sol,provider/model-id",
            })
            self.assertEqual(chat_payload["default_effort"], "none")
            for item in chat_payload["models"]:
                self.assertEqual(item["note"], "OpenAI-Compatible Chat")
                self.assertIn("none", item["efforts"])

    def test_models_auto_discovery_retries_bearer_and_x_api_key_and_keeps_default_model(self) -> None:
        # Case 1: Anthropic route where gateway /v1/models rejects x-api-key (401) and accepts Bearer.
        seen_attempts: list[dict[str, str]] = []

        class BearerOnlyHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                seen_attempts.append(hdrs)
                if hdrs.get("authorization") != "Bearer sk-vault-token":
                    self.send_response(401)
                    self.end_headers()
                    return
                body = json.dumps({"data": [{"id": "claude-sonnet-5-5"}, {"id": "gpt-6.1-sol"}]}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        server1 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), BearerOnlyHandler)
        port1 = server1.server_address[1]
        threading.Thread(target=server1.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                collie_dir = self._setup_collie_config(
                    Path(tmp),
                    config={
                        "api_base": f"http://127.0.0.1:{port1}/v1",
                        "default_model": "claude-opus-5-5",
                        "provider": "auto",
                        "default_effort": "none",
                        "discover_models": True,
                    },
                    secrets={"plugin:freehand": {"api_key": "sk-vault-token"}},
                )
                # Notice: no FREEHAND_DISCOVER_MODELS env needed; auto-enabled for custom api_base + key.
                payload = freehand_acp.build_models_payload({"COLLIE_DIR": str(collie_dir)})
        finally:
            server1.shutdown()
            server1.server_close()

        self.assertEqual(len(seen_attempts), 2)
        self.assertEqual(seen_attempts[0].get("x-api-key"), "sk-vault-token")
        self.assertEqual(seen_attempts[1].get("authorization"), "Bearer sk-vault-token")
        # Configured default_model is always inserted and selected as default even if absent from /models.
        self.assertEqual(payload["default_model"], "claude-opus-5-5")
        self.assertEqual(payload["default_effort"], "none")
        self.assertEqual([m["id"] for m in payload["models"]], ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-6.1-sol"])

        # Case 2: OpenAI/Chat route where gateway /v1/models rejects Bearer (403) and accepts x-api-key.
        seen_attempts_2: list[dict[str, str]] = []

        class XApiKeyOnlyHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                seen_attempts_2.append(hdrs)
                if hdrs.get("x-api-key") != "sk-xkey-token":
                    self.send_response(403)
                    self.end_headers()
                    return
                body = json.dumps({"data": [{"id": "provider/model-alpha"}]}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        server2 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), XApiKeyOnlyHandler)
        port2 = server2.server_address[1]
        threading.Thread(target=server2.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                collie_dir = self._setup_collie_config(
                    Path(tmp),
                    config={
                        "api_base": f"http://127.0.0.1:{port2}",
                        "default_model": "provider/model-alpha",
                        "provider": "openai-chat",
                    },
                    secrets={"plugin:freehand": {"api_key": "sk-xkey-token"}},
                )
                payload2 = freehand_acp.build_models_payload({"COLLIE_DIR": str(collie_dir)})
        finally:
            server2.shutdown()
            server2.server_close()

        self.assertEqual(len(seen_attempts_2), 2)
        self.assertEqual(seen_attempts_2[0].get("authorization"), "Bearer sk-xkey-token")
        self.assertEqual(seen_attempts_2[1].get("x-api-key"), "sk-xkey-token")
        self.assertEqual(payload2["default_model"], "provider/model-alpha")
        self.assertEqual([m["id"] for m in payload2["models"]], ["provider/model-alpha"])

    def test_models_discovery_graceful_fallback_on_error_or_disabled(self) -> None:
        hit_count = 0

        class ErrorHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                nonlocal hit_count
                hit_count += 1
                self.send_response(500)
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ErrorHandler)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                collie_dir = self._setup_collie_config(
                    Path(tmp),
                    config={
                        "api_base": f"http://127.0.0.1:{port}/v1",
                        "default_model": "custom/fallback-model",
                        "discover_models": True,
                    },
                    secrets={"plugin:freehand": {"api_key": "sk-test-token"}},
                )
                # HTTP 500 falls back cleanly and preserves default_model at index 0.
                payload = freehand_acp.build_models_payload({"COLLIE_DIR": str(collie_dir)})
                self.assertEqual(hit_count, 1)
                self.assertEqual(payload["default_model"], "custom/fallback-model")
                self.assertEqual(payload["models"][0]["id"], "custom/fallback-model")
                self.assertGreater(len(payload["models"]), 1)

                # Explicit FREEHAND_DISCOVER_MODELS=0 overrides config.json discover_models=True.
                payload_off = freehand_acp.build_models_payload({
                    "COLLIE_DIR": str(collie_dir),
                    "FREEHAND_DISCOVER_MODELS": "0",
                })
                self.assertEqual(hit_count, 1)
                self.assertEqual(payload_off["default_model"], "custom/fallback-model")
        finally:
            server.shutdown()
            server.server_close()

        # Timeout gracefully degrades to empty list without raising.
        release_event = threading.Event()

        class SlowHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                release_event.wait(timeout=2.0)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        slow_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SlowHandler)
        slow_port = slow_server.server_address[1]
        threading.Thread(target=slow_server.serve_forever, daemon=True).start()
        try:
            route = freehand_acp.RouteSpec(
                "openai-chat",
                f"http://127.0.0.1:{slow_port}/v1",
                "FREEHAND_API_KEY",
                "custom-model",
                "OpenAI-Compatible Chat",
                "test",
            )
            models = freehand_acp._probe_remote_models(route, {"FREEHAND_API_KEY": "sk-slow"}, timeout_s=0.15)
            self.assertEqual(models, [])
        finally:
            release_event.set()
            slow_server.shutdown()
            slow_server.server_close()

    def test_models_reads_home_dot_collie_when_collie_env_vars_are_stripped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            fake_home = Path(tmp) / "home"
            collie_dir = fake_home / ".collie"
            (collie_dir / "freehand").mkdir(parents=True)
            (collie_dir / "freehand" / "config.json").write_text(
                json.dumps({
                    "api_base": "https://api.example.com/v1",
                    "default_model": "claude-sonnet-5-5",
                    "default_effort": "none",
                    "discover_models": False,
                }),
                encoding="utf-8",
            )
            (collie_dir / "secrets.json").write_text(
                json.dumps({"plugin:freehand": {"api_key": "sk-home-secret"}}),
                encoding="utf-8",
            )
            # Simulates Collie `models_command`, which strips COLLIE_* env vars and keeps HOME.
            proc = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--models", "--json"],
                capture_output=True,
                text=True,
                env={"PATH": os.environ.get("PATH", ""), "HOME": str(fake_home)},
                check=True,
            )
            data = json.loads(proc.stdout)
            self.assertEqual(data["default_model"], "claude-sonnet-5-5")
            self.assertEqual(data["default_effort"], "none")
            self.assertNotIn("sk-home-secret", proc.stdout)
            self.assertNotIn("sk-home-secret", proc.stderr)

    def test_workspace_guard_reads_config_json_and_env_overrides_it(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = _write_fake_freehand(root / "freehand")
            agg = root / "multi"
            agg.mkdir()
            for i in range(4):
                (agg / f"r{i}" / ".git").mkdir(parents=True)
            collie_dir = self._setup_collie_config(root, config={"workspace_guard": "off"})

            dec_off = freehand_acp.evaluate_workspace_guard(
                agg, str(fake_bin), {"COLLIE_DIR": str(collie_dir)}, home_dir=root / "home"
            )
            self.assertTrue(dec_off.allow)
            self.assertIsNone(dec_off.message)

            dec_env_strict = freehand_acp.evaluate_workspace_guard(
                agg,
                str(fake_bin),
                {"COLLIE_DIR": str(collie_dir), "FREEHAND_WORKSPACE_GUARD": "strict"},
                home_dir=root / "home",
            )
            self.assertFalse(dec_env_strict.allow)

    def test_doctor_reports_sources_and_never_leaks_secrets_or_url_credentials(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fake_bin = _write_fake_freehand(root / "freehand")
            vault_secret = "sk-ultra-secret-vault-12345678"
            env_secret = "sk-ultra-secret-env-87654321"
            gw_secret = "sk-ultra-secret-gw-55667788"
            url_pass = "url-embedded-pass-999999"
            collie_dir = self._setup_collie_config(
                root,
                config={
                    "api_base": f"https://alice:{url_pass}@api.example.com/v1?token=queryleak123",
                    "default_model": "claude-opus-5-5",
                    "default_effort": "none",
                },
                secrets={"plugin:freehand": {"api_key": vault_secret}},
            )
            base_env = {
                "PATH": os.environ.get("PATH", ""),
                "HOME": str(root / "home"),
                "COLLIE_DIR": str(collie_dir),
                "FREEHAND_BIN": str(fake_bin),
                "FREEHAND_PLUGIN_STATE_DIR": str(root / "state"),
            }

            # 1) Direct run with secrets.json only.
            doc1 = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--doctor"],
                capture_output=True,
                text=True,
                env=base_env,
                check=True,
            )
            self.assertIn("credential_source: secrets.json (plugin:freehand)", doc1.stdout)
            self.assertIn("https://api.example.com (source: config.json)", doc1.stdout)
            self.assertIn("default_effort:    none (source: config.json)", doc1.stdout)
            for forbidden in (vault_secret, url_pass, "queryleak123"):
                self.assertNotIn(forbidden, doc1.stdout)
                self.assertNotIn(forbidden, doc1.stderr)

            # 2) Collie doctor_cmd injects FREEHAND_API_KEY=<same vault secret> -> still reports secrets.json.
            doc2 = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--doctor"],
                capture_output=True,
                text=True,
                env={**base_env, "FREEHAND_API_KEY": vault_secret},
                check=True,
            )
            self.assertIn("credential_source: secrets.json (plugin:freehand)", doc2.stdout)
            self.assertNotIn(vault_secret, doc2.stdout)
            self.assertNotIn(vault_secret, doc2.stderr)

            # 3) Explicit env FREEHAND_API_KEY override (different value) -> reports env:FREEHAND_API_KEY.
            doc3 = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--doctor"],
                capture_output=True,
                text=True,
                env={**base_env, "FREEHAND_API_KEY": env_secret},
                check=True,
            )
            self.assertIn("credential_source: env:FREEHAND_API_KEY", doc3.stdout)
            for forbidden in (vault_secret, env_secret):
                self.assertNotIn(forbidden, doc3.stdout)
                self.assertNotIn(forbidden, doc3.stderr)

            # 4) config.json api_key_env fallback without secrets.json -> reports env:GATEWAY_API_KEY.
            collie_dir_env = self._setup_collie_config(
                root / "env-fallback",
                config={
                    "api_base": "https://api.example.com/v1",
                    "default_model": "gpt-6.1-sol",
                    "api_key_env": "GATEWAY_API_KEY",
                    # Plaintext api_key in config.json must be ignored and warned without leaking value.
                    "api_key": "sk-plaintext-must-be-ignored-and-redacted",
                },
            )
            doc4 = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--doctor"],
                capture_output=True,
                text=True,
                env={
                    **base_env,
                    "COLLIE_DIR": str(collie_dir_env),
                    "GATEWAY_API_KEY": gw_secret,
                },
                check=True,
            )
            self.assertIn("credential_source: env:GATEWAY_API_KEY (via config.json:api_key_env)", doc4.stdout)
            self.assertIn("plaintext `api_key` found in config.json", doc4.stderr)
            for forbidden in (gw_secret, "sk-plaintext-must-be-ignored-and-redacted"):
                self.assertNotIn(forbidden, doc4.stdout)
                self.assertNotIn(forbidden, doc4.stderr)

            # 5) Completely unconfigured -> reports unset.
            empty_dir = root / "empty-collie"
            empty_dir.mkdir()
            doc5 = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--doctor"],
                capture_output=True,
                text=True,
                env={**base_env, "COLLIE_DIR": str(empty_dir)},
                check=True,
            )
            self.assertIn("credential_source: unset", doc5.stdout)


if __name__ == "__main__":
    unittest.main()
