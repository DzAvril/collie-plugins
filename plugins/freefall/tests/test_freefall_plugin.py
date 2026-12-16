"""Comprehensive offline unit tests for the open-source Collie `freefall` plugin."""
from __future__ import annotations

import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = PLUGIN_DIR.parent.parent
WRAPPER_BIN = PLUGIN_DIR / "bin" / "collie-freefall-mcp"
INSTALL_PY = PLUGIN_DIR / "install.py"
UPDATE_PY = PLUGIN_DIR / "update.py"
UNINSTALL_PY = PLUGIN_DIR / "uninstall.py"
STATUS_PY = PLUGIN_DIR / "status.py"

if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import freefall_lib  # noqa: E402
import install as install_mod  # noqa: E402
import status as status_mod  # noqa: E402
import uninstall as uninstall_mod  # noqa: E402
import update as update_mod  # noqa: E402


def _write_fake_freefall(
    path: Path,
    *,
    version_text: str = "freefall 0.2.0-test",
    support_mcp: bool = True,
    doctor_exit: int = 0,
    doctor_output: str = (
        "freefall 0.2.0 doctor\n\n"
        "Permissions (granted to the app that runs this terminal):\n"
        "  Screen Recording  ok             capture\n"
        "  Accessibility     ok             AX inspect, --live injection\n"
        "  Input Monitoring  ok             user-input interrupt, Esc x2\n\n"
        "All good. Try a safe dry run: freefall run --text \"open the Downloads folder\"\n"
    ),
    record_file: Path | None = None,
) -> Path:
    """Create a lightweight fake `freefall` CLI binary for offline subprocess tests."""
    record_snippet = ""
    if record_file is not None:
        record_snippet = (
            f"Path({str(record_file)!r}).write_text(json.dumps({{"
            "'argv': sys.argv[1:], "
            "'port': os.environ.get('FREEFALL_PORT'), "
            "'confirmations': os.environ.get('FREEFALL_CONFIRMATIONS'), "
            "'risk_check': os.environ.get('FREEFALL_RISK_CHECK'), "
            "'provider': os.environ.get('FREEFALL_PROVIDER'), "
            "'decider': os.environ.get('FREEFALL_DECIDER'), "
            "'has_mcp_token': bool(os.environ.get('FREEFALL_MCP_TOKEN'))"
            "}), encoding='utf-8')\n"
        )
    mcp_help_block = (
        "if args == ['mcp', '--help']:\n"
        "    print('usage: freefall mcp [-h] [--http 127.0.0.1:8766]')\n"
        "    raise SystemExit(0)\n"
        if support_mcp
        else "if args == ['mcp', '--help']:\n    raise SystemExit(2)\n"
    )
    script = (
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "if args == ['--version']:\n"
        f"    print({version_text!r})\n"
        "    raise SystemExit(0)\n"
        f"{mcp_help_block}"
        "if args == ['doctor']:\n"
        f"    print({doctor_output!r}, end='')\n"
        f"    raise SystemExit({doctor_exit})\n"
        f"{record_snippet}"
        "print(json.dumps({'ok': True, 'argv': args}))\n"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def _write_fake_uv(path: Path, *, created_version: str = "freefall 0.2.0-venv") -> Path:
    """Create a fake `uv` executable that creates a minimal offline venv with a fake `freefall` CLI."""
    fake_freefall_body = (
        f"#!{sys.executable}\n"
        "import sys\n"
        "a = sys.argv[1:]\n"
        f"if a == ['--version']: print({created_version!r}); raise SystemExit(0)\n"
        "if a == ['mcp', '--help']: print('--http 127.0.0.1:8766'); raise SystemExit(0)\n"
        "if a == ['doctor']: print('All good.'); raise SystemExit(0)\n"
    )
    script = (
        f"#!{sys.executable}\n"
        "import sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "if args and args[0] == 'venv':\n"
        "    venv_dir = Path(args[-1])\n"
        "    bin_dir = venv_dir / 'bin'\n"
        "    bin_dir.mkdir(parents=True, exist_ok=True)\n"
        "    py = bin_dir / 'python'\n"
        "    py.write_text('#!/bin/sh\\nexit 0\\n', encoding='utf-8')\n"
        "    py.chmod(0o755)\n"
        "    raise SystemExit(0)\n"
        "if len(args) >= 2 and args[0] == 'pip' and args[1] == 'install':\n"
        "    py_idx = args.index('--python') + 1\n"
        "    bin_dir = Path(args[py_idx]).parent\n"
        "    ff = bin_dir / 'freefall'\n"
        f"    ff.write_text({fake_freefall_body!r}, encoding='utf-8')\n"
        "    ff.chmod(0o755)\n"
        "    print('Installed fake freefall into', bin_dir)\n"
        "    raise SystemExit(0)\n"
        "raise SystemExit(2)\n"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def _make_isolated_env(home: Path, bin_dirs: list[Path] | None = None, **extra: str) -> dict[str, str]:
    path_parts = [str(d) for d in (bin_dirs or [])]
    for base in ("/usr/bin", "/bin"):
        if os.path.isdir(base):
            path_parts.append(base)
    env = {
        "HOME": str(home),
        "PATH": os.pathsep.join(path_parts),
        "COLLIE_DIR": str(home / ".collie"),
        "FREEFALL_PLUGIN_STATE_DIR": str(home / ".collie" / "freefall" / ".state"),
        "FREEFALL_PLUGIN_BIN_DIR": str(home / ".local" / "bin"),
        "FREEFALL_PLUGIN_SKILL_DIR": str(home / ".collie" / "skills" / "freefall"),
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    env.update(extra)
    return env


def _seed_global_agent_configs(home: Path) -> tuple[Path, Path, str, str]:
    """Create dummy global Claude/Codex config files to assert they are NEVER touched."""
    claude_cfg = home / ".claude" / "settings.json"
    codex_cfg = home / ".codex" / "config.toml"
    claude_cfg.parent.mkdir(parents=True, exist_ok=True)
    codex_cfg.parent.mkdir(parents=True, exist_ok=True)
    claude_body = json.dumps({"permissions": {"defaultMode": "default"}}, indent=2) + "\n"
    codex_body = 'model = "gpt-5"\n'
    claude_cfg.write_text(claude_body, encoding="utf-8")
    codex_cfg.write_text(codex_body, encoding="utf-8")
    return claude_cfg, codex_cfg, claude_body, codex_body


class _UnixControlServer:
    """Minimal offline AF_UNIX control socket mimicking upstream Freefall Hub.control."""

    def __init__(self, sock_path: Path, response: dict):
        self.sock_path = sock_path
        self.response = response
        self._sock: socket.socket | None = None
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "_UnixControlServer":
        self.sock_path.parent.mkdir(parents=True, exist_ok=True)
        if self.sock_path.exists():
            self.sock_path.unlink()
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(str(self.sock_path))
        self._sock.listen(4)
        self._sock.settimeout(2.0)

        def _serve() -> None:
            assert self._sock is not None
            try:
                conn, _ = self._sock.accept()
                with conn:
                    conn.recv(4096)
                    conn.sendall((json.dumps(self.response) + "\n").encode("utf-8"))
            except OSError:
                pass

        self._thread = threading.Thread(target=_serve, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *exc) -> None:
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=1.0)
        try:
            self.sock_path.unlink(missing_ok=True)
        except OSError:
            pass


class ManifestAndPackIndexTests(unittest.TestCase):
    def test_plugin_manifest_and_pack_index_conform_to_v2_schema(self) -> None:
        manifest = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        pack = json.loads((REPO_ROOT / "collie-plugins.json").read_text(encoding="utf-8"))

        self.assertEqual(manifest["schema_version"], 2)
        self.assertEqual(manifest["id"], "freefall")
        self.assertEqual(manifest["kind"], "provider")
        self.assertEqual(manifest["license"], "MIT")
        self.assertEqual(manifest["config_file"], "${COLLIE_DIR}/freefall/config.json")
        self.assertEqual(manifest["permissions"]["access"], "read_write")
        self.assertIn("plugins/freefall/plugin.json", pack["plugins"])

        for cmd_key in ("install_cmd", "update_cmd", "status_cmd", "doctor_cmd", "uninstall_cmd"):
            self.assertIn(cmd_key, manifest)
            rel = manifest[cmd_key][0].replace("${PLUGIN_DIR}/", "")
            script_path = PLUGIN_DIR / rel
            self.assertTrue(script_path.is_file(), f"Missing {cmd_key}: {script_path}")
            self.assertTrue(os.access(script_path, os.X_OK), f"Not executable: {script_path}")

        self.assertTrue(WRAPPER_BIN.is_file())
        self.assertTrue(os.access(WRAPPER_BIN, os.X_OK))

        skill_src = PLUGIN_DIR / "skills" / "freefall" / "SKILL.md"
        self.assertTrue(skill_src.is_file())
        self.assertIn(freefall_lib.MANAGED_SKILL_MARKER, skill_src.read_text(encoding="utf-8"))


class ConfigAndSecurityValidationTests(unittest.TestCase):
    def test_default_config_values(self) -> None:
        cfg = freefall_lib.validate_config_data({})
        self.assertEqual(cfg.transport, "stdio")
        self.assertEqual(cfg.default_mode, "background")
        self.assertEqual(cfg.brain_port, 8765)
        self.assertEqual(cfg.http_port, 8766)
        self.assertEqual(cfg.provider, "")
        self.assertEqual(cfg.decider, "")
        self.assertEqual(cfg.binary_path, "")

    def test_port_validation_and_http_collision(self) -> None:
        cfg_int = freefall_lib.validate_config_data({"brain_port": 9001, "http_port": "9002"})
        self.assertEqual(cfg_int.brain_port, 9001)
        self.assertEqual(cfg_int.http_port, 9002)

        for bad_port in (0, 65536, "not-a-port", True):
            with self.assertRaises(freefall_lib.ConfigError):
                freefall_lib.validate_config_data({"brain_port": bad_port})

        with self.assertRaises(freefall_lib.ConfigError):
            freefall_lib.validate_config_data(
                {"transport": "http", "brain_port": "8765", "http_port": "8765"}
            )

    def test_rejects_invalid_transport_mode_and_secrets_in_config(self) -> None:
        with self.assertRaises(freefall_lib.ConfigError):
            freefall_lib.validate_config_data({"transport": "websocket"})
        with self.assertRaises(freefall_lib.ConfigError):
            freefall_lib.validate_config_data({"default_mode": "yolo"})
        with self.assertRaises(freefall_lib.SecurityError):
            freefall_lib.validate_config_data({"provider": "sk-test-secret-key"})
        with self.assertRaises(freefall_lib.ConfigError):
            freefall_lib.validate_config_data({"provider": "https://example.com/v1"})

    def test_package_spec_blocks_unrelated_pypi_freefall_and_non_https(self) -> None:
        for forbidden in ("freefall", "freefall==0.2.0", "freefall[voice]", "FREEFALL>=0.1"):
            with self.assertRaises(freefall_lib.SecurityError):
                freefall_lib.validate_package_spec(forbidden)

        for insecure in ("http://example.com/pkg.whl", "git+http://github.com/walidboulanouar/freefall.git"):
            with self.assertRaises(freefall_lib.SecurityError):
                freefall_lib.validate_package_spec(insecure)

        for allowed in (
            freefall_lib.DEFAULT_PACKAGE_SPEC,
            "git+https://github.com/walidboulanouar/freefall.git@v0.2.0",
            "freefall[voice] @ git+https://github.com/walidboulanouar/freefall.git",
            "./local-checkout",
        ):
            self.assertEqual(freefall_lib.validate_package_spec(allowed), allowed)

    def test_mcp_http_token_validation(self) -> None:
        ok, err = freefall_lib.validate_mcp_http_token("")
        self.assertFalse(ok)
        self.assertIn("FREEFALL_MCP_TOKEN", err or "")

        ok_short, _ = freefall_lib.validate_mcp_http_token("a" * 31)
        self.assertFalse(ok_short)

        ok_space, _ = freefall_lib.validate_mcp_http_token("a" * 16 + " " + "b" * 16)
        self.assertFalse(ok_space)

        ok_valid, err_valid = freefall_lib.validate_mcp_http_token("a" * 32)
        self.assertTrue(ok_valid)
        self.assertIsNone(err_valid)


class BinaryDetectionAndLaunchPlanTests(unittest.TestCase):
    def test_detection_precedence_and_non_agent_rejection(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            state_dir = home / ".collie" / "freefall" / ".state"
            path_bin = Path(tmp) / "path-bin"
            env = _make_isolated_env(home, [path_bin])

            # 1. PATH binary detected when venv absent
            path_ff = _write_fake_freefall(path_bin / "freefall", version_text="freefall 0.2.0-path")
            info = freefall_lib.detect_freefall_binary(env=env, state_dir=state_dir)
            self.assertTrue(info.installed)
            self.assertEqual(info.path, str(path_ff))
            self.assertEqual(info.source, "path")
            self.assertTrue(info.is_freefall_agent)

            # 2. Managed isolated venv takes priority over PATH
            venv_ff = _write_fake_freefall(state_dir / "venv" / "bin" / "freefall", version_text="freefall 0.2.0-venv")
            info_venv = freefall_lib.detect_freefall_binary(env=env, state_dir=state_dir)
            self.assertEqual(info_venv.path, str(venv_ff))
            self.assertEqual(info_venv.source, "managed_venv")

            # 3. Unrelated binary failing `mcp --help` is flagged
            bad_ff = _write_fake_freefall(Path(tmp) / "wrong-freefall", support_mcp=False)
            info_bad = freefall_lib.detect_freefall_binary(explicit_path=str(bad_ff), env=env)
            self.assertTrue(info_bad.installed)
            self.assertFalse(info_bad.is_freefall_agent)
            self.assertIn("walidboulanouar/freefall", info_bad.error or "")

    def test_brain_json_detection_on_macos(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = _make_isolated_env(home, [])
            custom_venv_bin = Path(tmp) / "src-venv" / "bin"
            ff = _write_fake_freefall(custom_venv_bin / "freefall", version_text="freefall 0.2.0-src")
            brain_json = home / "Library" / "Application Support" / "Freefall" / "brain.json"
            brain_json.parent.mkdir(parents=True, exist_ok=True)
            brain_json.write_text(json.dumps({"python": str(custom_venv_bin / "python")}), encoding="utf-8")

            info = freefall_lib.detect_freefall_binary(env=env)
            self.assertTrue(info.installed)
            self.assertEqual(info.path, str(ff))
            self.assertEqual(info.source, "brain_json")

    def test_launch_plan_enforces_safety_env_and_http_loopback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            bin_dir = Path(tmp) / "bins"
            ff = _write_fake_freefall(bin_dir / "freefall")
            env = _make_isolated_env(
                home,
                [bin_dir],
                FREEFALL_CONFIRMATIONS="false",
                FREEFALL_RISK_CHECK="off",
            )

            # Stdio default plan enforces confirmations=true and risk_check=mutating
            cfg_stdio = freefall_lib.validate_config_data(
                {"provider": "openrouter:google/gemini-3.1-flash-lite", "decider": "local"}
            )
            plan = freefall_lib.build_mcp_launch_plan(cfg_stdio, env)
            self.assertEqual(plan.argv, (str(ff), "mcp"))
            self.assertEqual(plan.env_set["FREEFALL_CONFIRMATIONS"], "true")
            self.assertEqual(plan.env_set["FREEFALL_RISK_CHECK"], "mutating")
            self.assertEqual(plan.env_set["FREEFALL_PORT"], "8765")
            self.assertEqual(plan.env_set["FREEFALL_PROVIDER"], "openrouter:google/gemini-3.1-flash-lite")
            self.assertEqual(plan.env_set["FREEFALL_DECIDER"], "local")
            self.assertIsNone(plan.http_endpoint)

            # HTTP plan requires valid FREEFALL_MCP_TOKEN and binds strictly to 127.0.0.1
            cfg_http = freefall_lib.validate_config_data({"transport": "http", "http_port": "8768"})
            with self.assertRaises(freefall_lib.ConfigError):
                freefall_lib.build_mcp_launch_plan(cfg_http, env)

            env_with_token = dict(env, FREEFALL_MCP_TOKEN="x" * 32)
            plan_http = freefall_lib.build_mcp_launch_plan(cfg_http, env_with_token)
            self.assertEqual(plan_http.argv, (str(ff), "mcp", "--http", "127.0.0.1:8768"))
            self.assertEqual(plan_http.http_endpoint, "http://127.0.0.1:8768/mcp")


class WrapperCLITests(unittest.TestCase):
    def test_emit_mcp_config_stdio_and_http_never_leak_tokens_or_mutate_globals(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            claude_cfg, codex_cfg, claude_body, codex_body = _seed_global_agent_configs(home)
            env = _make_isolated_env(home, [], FREEFALL_MCP_TOKEN="z" * 40)

            out_stdio = Path(tmp) / "stdio.json"
            res = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--emit-mcp-config", "--output", str(out_stdio)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(stat.S_IMODE(out_stdio.stat().st_mode), 0o600)
            payload = json.loads(out_stdio.read_text(encoding="utf-8"))
            self.assertIn("freefall", payload["mcpServers"])
            self.assertIn("command", payload["mcpServers"]["freefall"])

            # HTTP config uses ${FREEFALL_MCP_TOKEN} placeholder, never embeds raw token
            cfg_http = home / ".collie" / "freefall" / "config.json"
            cfg_http.parent.mkdir(parents=True, exist_ok=True)
            cfg_http.write_text(json.dumps({"transport": "http", "http_port": "8777"}), encoding="utf-8")
            res_http = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--emit-mcp-config", "--server-name", "ff-http"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_http.returncode, 0, res_http.stderr)
            self.assertNotIn("z" * 40, res_http.stdout)
            http_payload = json.loads(res_http.stdout)
            srv = http_payload["mcpServers"]["ff-http"]
            self.assertEqual(srv["type"], "http")
            self.assertEqual(srv["url"], "http://127.0.0.1:8777/mcp")
            self.assertEqual(srv["headers"]["Authorization"], "Bearer ${FREEFALL_MCP_TOKEN}")

            # Global configs completely untouched
            self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_body)
            self.assertEqual(codex_cfg.read_text(encoding="utf-8"), codex_body)

    def test_wrapper_rejects_safety_bypass_flags_and_execs_with_locked_env(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            bin_dir = Path(tmp) / "bins"
            record = Path(tmp) / "exec-record.json"
            _write_fake_freefall(bin_dir / "freefall", record_file=record)
            env = _make_isolated_env(
                home,
                [bin_dir],
                FREEFALL_CONFIRMATIONS="false",
                FREEFALL_RISK_CHECK="off",
            )

            for bad_args in (
                ["--no-confirm"],
                ["--live"],
                ["--yes-live"],
                ["--http", "0.0.0.0:9999"],
                ["--", "--no-confirm"],
                ["--unknown-flag"],
            ):
                res_bad = subprocess.run(
                    [sys.executable, str(WRAPPER_BIN), *bad_args],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(res_bad.returncode, 2, f"Expected exit 2 for {bad_args}")

            # --dry-run succeeds and reports locked safety env vars
            res_dry = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--dry-run"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_dry.returncode, 0, res_dry.stderr)
            dry_json = json.loads(res_dry.stdout)
            self.assertEqual(dry_json["env_set"]["FREEFALL_CONFIRMATIONS"], "true")
            self.assertEqual(dry_json["env_set"]["FREEFALL_RISK_CHECK"], "mutating")

            # Actual exec passes locked env to child freefall process
            res_exec = subprocess.run(
                [sys.executable, str(WRAPPER_BIN)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_exec.returncode, 0, res_exec.stderr)
            recorded = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(recorded["argv"], ["mcp"])
            self.assertEqual(recorded["port"], "8765")
            self.assertEqual(recorded["confirmations"], "true")
            self.assertEqual(recorded["risk_check"], "mutating")


class StatusDiagnosticsTests(unittest.TestCase):
    def test_status_missing_binary_and_headless_linux_degradation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = _make_isolated_env(home, [])

            # Missing binary
            rep_missing = status_mod.collect_status(
                env, skip_probes=True, platform_name="linux", arch_name="x86_64"
            )
            self.assertEqual(rep_missing["status"], "missing_binary")
            self.assertFalse(rep_missing["ready_for_mcp"])
            self.assertTrue(rep_missing["dry_run_only"])
            self.assertEqual(rep_missing["platform"]["support_tier"], "preview")
            self.assertTrue(rep_missing["platform"]["headless"])
            self.assertFalse((home / ".collie" / "freefall" / "config.json").exists())

            # Binary present on headless Linux -> degraded with clear desktop guidance
            bin_dir = Path(tmp) / "bins"
            _write_fake_freefall(bin_dir / "freefall")
            env_bin = _make_isolated_env(home, [bin_dir])
            rep_headless = status_mod.collect_status(
                env_bin, skip_probes=True, platform_name="linux", arch_name="x86_64"
            )
            self.assertEqual(rep_headless["status"], "degraded")
            self.assertTrue(rep_headless["platform"]["headless"])
            self.assertIn("headless linux", rep_headless["summary"].lower())

    def test_status_macos_dry_run_only_and_gatekeeper_notes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            bin_dir = Path(tmp) / "bins"
            _write_fake_freefall(bin_dir / "freefall")
            env = _make_isolated_env(home, [bin_dir], TERM_PROGRAM="Apple_Terminal")

            with mock.patch.object(status_mod, "probe_tcp_loopback", return_value=False):
                rep = status_mod.collect_status(env, platform_name="darwin", arch_name="arm64")

            self.assertEqual(rep["status"], "dry_run_only")
            self.assertTrue(rep["ready_for_mcp"])
            self.assertFalse(rep["ready_for_live_desktop"])
            self.assertTrue(rep["dry_run_only"])
            self.assertEqual(rep["platform"]["support_tier"], "primary")
            notes_joined = " ".join(rep["platform"]["platform_notes"])
            self.assertIn("Open Anyway", notes_joined)
            self.assertIn("Screen Recording", notes_joined)
            self.assertIn("Accessibility", notes_joined)

    def test_status_control_socket_offline_vs_desktop_client_connected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            bin_dir = Path(tmp) / "bins"
            _write_fake_freefall(bin_dir / "freefall")
            env = _make_isolated_env(home, [bin_dir], TERM_PROGRAM="Apple_Terminal")
            sock_path = home / ".freefall" / "control-8765.sock"

            # Case 1: brain listening, 0 desktop clients -> {"offline": true} -> dry_run_only
            with _UnixControlServer(sock_path, {"offline": True}):
                with mock.patch.object(status_mod, "probe_tcp_loopback", return_value=True):
                    rep_offline = status_mod.collect_status(env, platform_name="darwin", arch_name="arm64")
            self.assertEqual(rep_offline["status"], "dry_run_only")
            self.assertTrue(rep_offline["brain_endpoint"]["ws_listening"])
            self.assertFalse(rep_offline["brain_endpoint"]["desktop_client_connected"])
            self.assertEqual(rep_offline["brain_endpoint"]["control_channel"]["state"], "brain_running_no_client")

            # Case 2: brain listening, desktop client online -> {"value": []} -> ready!
            with _UnixControlServer(sock_path, {"value": []}):
                with mock.patch.object(status_mod, "probe_tcp_loopback", return_value=True):
                    rep_ready = status_mod.collect_status(env, platform_name="darwin", arch_name="arm64")
            self.assertEqual(rep_ready["status"], "ready")
            self.assertTrue(rep_ready["ready_for_mcp"])
            self.assertTrue(rep_ready["ready_for_live_desktop"])
            self.assertFalse(rep_ready["dry_run_only"])
            self.assertTrue(rep_ready["brain_endpoint"]["desktop_client_connected"])
            self.assertIn("ready:", rep_ready["summary"])

    def test_status_detects_missing_macos_permissions_and_windows_preview(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            bin_dir = Path(tmp) / "bins"
            _write_fake_freefall(
                bin_dir / "freefall",
                doctor_output=(
                    "freefall 0.2.0 doctor\n\n"
                    "Permissions:\n"
                    "  Screen Recording  MISSING        capture\n"
                    "  Accessibility     MISSING        AX inspect, --live injection\n\n"
                    "To fix (2):\n"
                    "  1. Screen Recording is off...\n"
                ),
            )
            env = _make_isolated_env(home, [bin_dir], TERM_PROGRAM="Apple_Terminal")
            rep = status_mod.collect_status(env, skip_probes=True, platform_name="darwin", arch_name="arm64")
            self.assertEqual(rep["status"], "degraded")
            self.assertEqual(
                rep["freefall_cli"]["doctor"]["missing_permissions"],
                ["Screen Recording", "Accessibility"],
            )

            # Windows preview notice
            _write_fake_freefall(bin_dir / "freefall")
            rep_win = status_mod.collect_status(env, skip_probes=True, platform_name="win32", arch_name="AMD64")
            self.assertEqual(rep_win["platform"]["support_tier"], "preview")
            self.assertIn("SmartScreen", " ".join(rep_win["platform"]["platform_notes"]))

    def test_status_cli_summary_and_fail_if_not_ready(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = _make_isolated_env(home, [])

            buf = io.StringIO()
            with redirect_stdout(buf):
                rc = status_mod.main(["--summary", "--skip-probes"], env=env, platform_name="linux")
            self.assertEqual(rc, 0)
            self.assertIn("missing_binary:", buf.getvalue().strip())

            buf2 = io.StringIO()
            with redirect_stdout(buf2):
                rc_fail = status_mod.main(
                    ["--summary", "--skip-probes", "--fail-if-not-ready"], env=env, platform_name="linux"
                )
            self.assertEqual(rc_fail, 1)


class InstallUpdateUninstallLifecycleTests(unittest.TestCase):
    def test_install_dry_run_and_full_lifecycle_without_touching_global_configs(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            claude_cfg, codex_cfg, claude_body, codex_body = _seed_global_agent_configs(home)
            uv_dir = Path(tmp) / "uv-bin"
            _write_fake_uv(uv_dir / "uv", created_version="freefall 0.2.0-isolated")
            env = _make_isolated_env(home, [uv_dir], DISPLAY=":0")

            # 1. Dry-run writes nothing
            out_dry = io.StringIO()
            with redirect_stdout(out_dry):
                rc_dry = install_mod.main(
                    ["--dry-run", "--install-brain", "--json"], env=env, platform_name="linux"
                )
            self.assertEqual(rc_dry, 0)
            dry_rep = json.loads(out_dry.getvalue())
            self.assertTrue(dry_rep["dry_run"])
            self.assertEqual(dry_rep["config"]["action"], "would_create")
            self.assertEqual(dry_rep["isolated_venv"]["install_result"]["installer"], "uv")
            self.assertFalse((home / ".collie" / "freefall" / "config.json").exists())

            # 2. Bare `freefall` package is blocked
            err_bad = io.StringIO()
            with redirect_stderr(err_bad):
                rc_bad = install_mod.main(["--install-brain", "--package", "freefall"], env=env)
            self.assertEqual(rc_bad, 1)
            self.assertIn("unrelated physics package", err_bad.getvalue())

            # 3. Actual install with isolated brain venv (fake uv)
            out_inst = io.StringIO()
            with redirect_stdout(out_inst):
                rc_inst = install_mod.main(["--install-brain", "--json"], env=env, platform_name="linux")
            self.assertEqual(rc_inst, 0)
            inst_rep = json.loads(out_inst.getvalue())
            self.assertEqual(inst_rep["config"]["action"], "created")
            self.assertEqual(inst_rep["shim"]["action"], "installed")
            self.assertEqual(inst_rep["skill"]["action"], "installed")
            self.assertTrue(inst_rep["freefall_cli"]["installed"])
            self.assertEqual(inst_rep["freefall_cli"]["source"], "managed_venv")
            self.assertEqual(inst_rep["freefall_cli"]["version"], "freefall 0.2.0-isolated")

            cfg_path = Path(inst_rep["config"]["path"])
            shim_path = Path(inst_rep["shim"]["path"])
            skill_path = Path(inst_rep["skill"]["path"])
            state_dir = Path(inst_rep["isolated_venv"]["state_dir"])
            self.assertEqual(stat.S_IMODE(cfg_path.stat().st_mode), 0o600)
            self.assertEqual(stat.S_IMODE(shim_path.stat().st_mode), 0o755)
            self.assertIn(freefall_lib.MANAGED_SHIM_MARKER, shim_path.read_text(encoding="utf-8"))
            self.assertIn(freefall_lib.MANAGED_SKILL_MARKER, skill_path.read_text(encoding="utf-8"))
            self.assertTrue((state_dir / freefall_lib.MANAGED_STATE_MARKER_FILE).is_file())

            # 4. Update preserves custom user config and upgrades isolated venv
            cfg_path.write_text(
                json.dumps({"transport": "stdio", "default_mode": "guide", "brain_port": "8769"}, indent=2),
                encoding="utf-8",
            )
            cfg_path.chmod(0o644)  # Ensure update tightens perms back to 0600
            _write_fake_uv(uv_dir / "uv", created_version="freefall 0.2.1-upgraded")

            out_upd = io.StringIO()
            with redirect_stdout(out_upd):
                rc_upd = update_mod.main(["--update-brain", "--json"], env=env, platform_name="linux")
            self.assertEqual(rc_upd, 0)
            upd_rep = json.loads(out_upd.getvalue())
            self.assertEqual(upd_rep["config"]["action"], "preserved")
            self.assertEqual(stat.S_IMODE(cfg_path.stat().st_mode), 0o600)
            self.assertEqual(upd_rep["freefall_cli"]["after"]["version"], "freefall 0.2.1-upgraded")
            self.assertEqual(json.loads(cfg_path.read_text(encoding="utf-8"))["default_mode"], "guide")

            # 5. Uninstall default removes shim, skill, and managed venv, preserves config.json
            upstream_user_dir = home / ".freefall"
            upstream_user_dir.mkdir(parents=True, exist_ok=True)
            (upstream_user_dir / "app-notes.json").write_text("{}", encoding="utf-8")

            out_uninst = io.StringIO()
            with redirect_stdout(out_uninst):
                rc_uninst = uninstall_mod.main(["--json"], env=env)
            self.assertEqual(rc_uninst, 0)
            un_rep = json.loads(out_uninst.getvalue())
            self.assertEqual(un_rep["shim"]["action"], "removed")
            self.assertEqual(un_rep["skill"]["action"], "removed")
            self.assertEqual(un_rep["state_dir"]["action"], "removed")
            self.assertEqual(un_rep["config"]["action"], "preserved")
            self.assertFalse(shim_path.exists())
            self.assertFalse(skill_path.exists())
            self.assertFalse(state_dir.exists())
            self.assertTrue(cfg_path.exists())
            self.assertTrue((upstream_user_dir / "app-notes.json").exists())

            # 6. Uninstall --purge removes config.json too
            out_purge = io.StringIO()
            with redirect_stdout(out_purge):
                rc_purge = uninstall_mod.main(["--purge", "--json"], env=env)
            self.assertEqual(rc_purge, 0)
            self.assertFalse(cfg_path.exists())

            # Global agent configs NEVER modified across entire lifecycle
            self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_body)
            self.assertEqual(codex_cfg.read_text(encoding="utf-8"), codex_body)

    def test_refuses_to_overwrite_or_delete_unmanaged_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = _make_isolated_env(home, [])

            shim_path = home / ".local" / "bin" / freefall_lib.SHIM_NAME
            shim_path.parent.mkdir(parents=True, exist_ok=True)
            shim_path.write_text("#!/bin/sh\necho custom-user-script\n", encoding="utf-8")

            state_dir = home / ".collie" / "freefall" / ".state"
            state_dir.mkdir(parents=True, exist_ok=True)
            (state_dir / "keep.txt").write_text("important", encoding="utf-8")

            # Install refuses to clobber unmanaged shim
            err_buf = io.StringIO()
            with redirect_stderr(err_buf):
                rc = install_mod.main([], env=env)
            self.assertEqual(rc, 1)
            self.assertIn("unmanaged file", err_buf.getvalue())

            # Uninstall skips unmanaged shim and unmarked state_dir
            out_buf = io.StringIO()
            with redirect_stdout(out_buf):
                rc_un = uninstall_mod.main(["--json"], env=env)
            self.assertEqual(rc_un, 0)
            rep = json.loads(out_buf.getvalue())
            self.assertEqual(rep["shim"]["action"], "skipped_unmanaged")
            self.assertEqual(rep["state_dir"]["action"], "skipped_unmanaged")
            self.assertTrue(shim_path.exists())
            self.assertTrue((state_dir / "keep.txt").exists())

    def test_venv_fallback_dry_run_extras_and_keep_venv_uninstall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = _make_isolated_env(home, [])

            # venv fallback dry-run with --extra voice composes PEP 508 git target
            out_buf = io.StringIO()
            with redirect_stdout(out_buf):
                rc = install_mod.main(
                    ["--dry-run", "--install-brain", "--installer", "venv", "--extra", "voice", "--json"],
                    env=env,
                    platform_name="darwin",
                )
            self.assertEqual(rc, 0)
            rep = json.loads(out_buf.getvalue())
            inst_res = rep["isolated_venv"]["install_result"]
            self.assertEqual(inst_res["installer"], "venv")
            self.assertEqual(
                inst_res["target"],
                f"freefall[voice] @ {freefall_lib.DEFAULT_PACKAGE_SPEC}",
            )

            # --keep-venv preserves managed state dir during uninstall
            state_dir = home / ".collie" / "freefall" / ".state"
            state_dir.mkdir(parents=True, exist_ok=True)
            (state_dir / freefall_lib.MANAGED_STATE_MARKER_FILE).write_text(
                freefall_lib.MANAGED_SHIM_MARKER + "\n", encoding="utf-8"
            )
            out_keep = io.StringIO()
            with redirect_stdout(out_keep):
                rc_keep = uninstall_mod.main(["--keep-venv", "--json"], env=env)
            self.assertEqual(rc_keep, 0)
            keep_rep = json.loads(out_keep.getvalue())
            self.assertEqual(keep_rep["state_dir"]["action"], "preserved")
            self.assertTrue(state_dir.exists())


if __name__ == "__main__":
    unittest.main()
