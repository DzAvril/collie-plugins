"""Comprehensive offline unit tests for the open-source Collie `cua-driver` plugin."""
from __future__ import annotations

import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = PLUGIN_DIR.parent.parent
WRAPPER_BIN = PLUGIN_DIR / "bin" / "collie-cua-mcp"
INSTALL_PY = PLUGIN_DIR / "install.py"
UPDATE_PY = PLUGIN_DIR / "update.py"
UNINSTALL_PY = PLUGIN_DIR / "uninstall.py"
STATUS_PY = PLUGIN_DIR / "status.py"

if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import cua_driver_lib  # noqa: E402
import install as install_mod  # noqa: E402
import status as status_mod  # noqa: E402
import uninstall as uninstall_mod  # noqa: E402
import update as update_mod  # noqa: E402


def _write_fake_binary(
    path: Path,
    *,
    version_text: str = "cua-driver 0.5.0-test",
    doctor_exit: int = 0,
    doctor_output: str = "Accessibility: OK\nScreen Recording: OK",
    record_file: Path | None = None,
) -> Path:
    """Create a lightweight fake CLI binary for offline subprocess tests."""
    record_snippet = ""
    if record_file is not None:
        record_snippet = (
            f"Path({str(record_file)!r}).write_text(json.dumps({{"
            "'argv': sys.argv[1:], "
            "'permission_mode': os.environ.get('CUA_DRIVER_PERMISSION_MODE'), "
            "'bypass_approvals': os.environ.get('CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS'), "
            "'manifest_file': os.environ.get('CUA_DRIVER_CAPABILITY_MANIFEST_FILE'), "
            "'manifest_approved': os.environ.get('CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED'), "
            "'session_policy_file': os.environ.get('CUA_DRIVER_SESSION_POLICY_FILE'), "
            "'session_policy_approved': os.environ.get('CUA_DRIVER_SESSION_POLICY_APPROVED')"
            "}), encoding='utf-8')\n"
        )
    script = (
        f"#!{sys.executable}\n"
        "import json, os, sys\n"
        "from pathlib import Path\n"
        "args = sys.argv[1:]\n"
        "if args in (['--version'], ['-V'], ['version']):\n"
        f"    print({version_text!r})\n"
        "    raise SystemExit(0)\n"
        "if args == ['doctor']:\n"
        f"    print({doctor_output!r})\n"
        f"    raise SystemExit({doctor_exit})\n"
        f"{record_snippet}"
        "print(json.dumps({'ok': True, 'argv': args}))\n"
    )
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(script, encoding="utf-8")
    path.chmod(0o755)
    return path


def _make_isolated_env(home: Path, bin_dirs: list[Path] | None = None, **extra: str) -> dict[str, str]:
    path_parts = [str(d) for d in (bin_dirs or [])]
    # Keep system python3/bash reachable without leaking host cua-driver/cua/lume/cuabot
    for base in ("/usr/bin", "/bin"):
        if os.path.isdir(base):
            path_parts.append(base)
    env = {
        "HOME": str(home),
        "PATH": os.pathsep.join(path_parts),
        "COLLIE_DIR": str(home / ".collie"),
        "CUA_DRIVER_PLUGIN_BIN_DIR": str(home / ".local" / "bin"),
        "CUA_DRIVER_PLUGIN_SKILL_DIR": str(home / ".collie" / "skills" / "cua-driver"),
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


class ManifestAndPackIndexTests(unittest.TestCase):
    def test_plugin_manifest_and_pack_index_conform_to_v2_schema(self) -> None:
        manifest = json.loads((PLUGIN_DIR / "plugin.json").read_text(encoding="utf-8"))
        pack = json.loads((REPO_ROOT / "collie-plugins.json").read_text(encoding="utf-8"))

        self.assertEqual(manifest["schema_version"], 2)
        self.assertEqual(manifest["id"], "cua-driver")
        self.assertEqual(manifest["kind"], "provider")
        self.assertEqual(manifest["license"], "MIT")
        self.assertEqual(manifest["config_file"], "${COLLIE_DIR}/cua-driver/config.json")
        self.assertEqual(manifest["permissions"]["access"], "read_write")
        self.assertIn("plugins/cua-driver/plugin.json", pack["plugins"])

        for cmd_key in ("install_cmd", "update_cmd", "status_cmd", "doctor_cmd", "uninstall_cmd"):
            self.assertIn(cmd_key, manifest)
            self.assertIsInstance(manifest[cmd_key], list)
            self.assertTrue(manifest[cmd_key])

        schema_by_key = {item["key"]: item for item in manifest["config_schema"]}
        self.assertEqual(
            list(schema_by_key.keys()),
            [
                "permission_mode",
                "text_only",
                "allow_existing_profile",
                "capability_manifest_file",
                "binary_path",
            ],
        )
        self.assertEqual(schema_by_key["permission_mode"]["default"], "standard")
        self.assertEqual(
            [opt["value"] for opt in schema_by_key["permission_mode"]["options"]],
            ["standard", "bounded", "unrestricted"],
        )
        self.assertIs(schema_by_key["text_only"]["default"], False)
        self.assertIs(schema_by_key["allow_existing_profile"]["default"], False)

    def test_scripts_are_executable_and_manifest_is_0644(self) -> None:
        for script in (INSTALL_PY, UPDATE_PY, UNINSTALL_PY, STATUS_PY, WRAPPER_BIN):
            self.assertTrue(script.is_file(), f"missing script {script}")
            self.assertTrue(os.access(script, os.X_OK), f"not executable: {script}")

        manifest_mode = stat.S_IMODE((PLUGIN_DIR / "plugin.json").stat().st_mode)
        self.assertEqual(manifest_mode, 0o644)

    def test_docs_cover_required_guidance_and_license_boundaries(self) -> None:
        readme = (PLUGIN_DIR / "README.md").read_text(encoding="utf-8")
        skill = (PLUGIN_DIR / "skills" / "cua-driver" / "SKILL.md").read_text(encoding="utf-8")

        for doc_name, text in (("README.md", readme), ("SKILL.md", skill)):
            for needle in (
                "cua-driver permissions grant",
                "--emit-mcp-config",
                "lume",
                "gVisor",
                "FSL-1.1-MIT",
                "Cua Spaces",
                "cuabot",
                "~/.claude/settings.json",
                "~/.codex/config.toml",
            ):
                self.assertIn(needle, text, f"{doc_name} missing required reference: {needle}")


class ConfigAndSecurityDefaultsTests(unittest.TestCase):
    def test_missing_config_uses_safe_defaults(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            cfg_path = Path(td) / "cua-driver" / "config.json"
            cfg = cua_driver_lib.load_config(cfg_path)
            self.assertFalse(cfg.exists)
            self.assertEqual(cfg.permission_mode, "standard")
            self.assertFalse(cfg.text_only)
            self.assertFalse(cfg.allow_existing_profile)
            self.assertEqual(cfg.capability_manifest_file, "")
            self.assertEqual(cfg.binary_path, "")

    def test_invalid_permission_mode_and_types_rejected(self) -> None:
        with self.assertRaises(cua_driver_lib.ConfigError):
            cua_driver_lib.validate_config_data({"permission_mode": "admin"})

        with self.assertRaises(cua_driver_lib.ConfigError):
            cua_driver_lib.validate_config_data({"text_only": "true"})

        with self.assertRaises(cua_driver_lib.ConfigError):
            cua_driver_lib.validate_config_data({"allow_existing_profile": 1})

    def test_cuabot_binary_path_is_explicitly_rejected(self) -> None:
        for bad_path in ("cuabot", "/usr/local/bin/cuabot", "/tmp/cuabot.sh"):
            with self.assertRaises(cua_driver_lib.SecurityError):
                cua_driver_lib.validate_config_data({"binary_path": bad_path})

    def test_bounded_mode_fails_closed_without_valid_manifest_file(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver")
            env = _make_isolated_env(home, [fake_bin.parent])

            # Missing capability_manifest_file
            cfg_empty = cua_driver_lib.PluginConfig(permission_mode="bounded")
            with self.assertRaises(cua_driver_lib.ConfigError):
                cua_driver_lib.build_mcp_launch_plan(cfg_empty, env)

            # Nonexistent file
            cfg_missing = cua_driver_lib.PluginConfig(
                permission_mode="bounded",
                capability_manifest_file=str(home / "does-not-exist.yaml"),
            )
            with self.assertRaises(cua_driver_lib.ConfigError):
                cua_driver_lib.build_mcp_launch_plan(cfg_missing, env)

            # Directory instead of file
            manifest_dir = home / "manifest_dir"
            manifest_dir.mkdir()
            cfg_dir = cua_driver_lib.PluginConfig(
                permission_mode="bounded",
                capability_manifest_file=str(manifest_dir),
            )
            with self.assertRaises(cua_driver_lib.ConfigError):
                cua_driver_lib.build_mcp_launch_plan(cfg_dir, env)

    def test_bounded_mode_with_valid_manifest_sets_both_env_vars(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver")
            manifest = home / "caps.yaml"
            manifest.write_text("version: 1\nallow: [calculator]\n", encoding="utf-8")
            env = _make_isolated_env(home, [fake_bin.parent])

            cfg = cua_driver_lib.PluginConfig(
                permission_mode="bounded",
                capability_manifest_file=str(manifest),
                text_only=True,
                allow_existing_profile=False,
            )
            plan = cua_driver_lib.build_mcp_launch_plan(cfg, env)
            self.assertEqual(plan.argv, (str(fake_bin), "mcp", "--text-only"))
            self.assertEqual(plan.env_set["CUA_DRIVER_PERMISSION_MODE"], "bounded")
            self.assertEqual(
                plan.env_set["CUA_DRIVER_CAPABILITY_MANIFEST_FILE"],
                str(manifest.resolve()),
            )
            self.assertEqual(plan.env_set["CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED"], "1")
            self.assertIn("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", plan.env_unset)
            self.assertIn("CUA_DRIVER_SESSION_POLICY_FILE", plan.env_unset)
            self.assertIn("CUA_DRIVER_SESSION_POLICY_APPROVED", plan.env_unset)

    def test_standard_mode_strips_manifest_vars_and_omits_existing_profile(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver")
            env = _make_isolated_env(home, [fake_bin.parent])

            cfg = cua_driver_lib.PluginConfig(permission_mode="standard")
            plan = cua_driver_lib.build_mcp_launch_plan(cfg, env)
            self.assertEqual(plan.argv, (str(fake_bin), "mcp"))
            self.assertNotIn("--text-only", plan.argv)
            self.assertNotIn("--grant", plan.argv)
            self.assertNotIn("existing-profile", plan.argv)
            self.assertEqual(plan.env_set, {"CUA_DRIVER_PERMISSION_MODE": "standard"})
            self.assertIn("CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS", plan.env_unset)
            self.assertIn("CUA_DRIVER_CAPABILITY_MANIFEST_FILE", plan.env_unset)
            self.assertIn("CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED", plan.env_unset)
            self.assertIn("CUA_DRIVER_SESSION_POLICY_FILE", plan.env_unset)
            self.assertIn("CUA_DRIVER_SESSION_POLICY_APPROVED", plan.env_unset)

    def test_unrestricted_and_existing_profile_emit_warnings_and_flags(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver")
            env = _make_isolated_env(home, [fake_bin.parent])

            cfg = cua_driver_lib.PluginConfig(
                permission_mode="unrestricted",
                allow_existing_profile=True,
                text_only=True,
            )
            plan = cua_driver_lib.build_mcp_launch_plan(cfg, env)
            self.assertEqual(
                plan.argv,
                (str(fake_bin), "mcp", "--text-only", "--grant", "existing-profile"),
            )
            self.assertEqual(plan.env_set["CUA_DRIVER_PERMISSION_MODE"], "unrestricted")
            self.assertEqual(plan.env_set["CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS"], "1")
            self.assertGreaterEqual(len(plan.warnings), 2)


class WrapperCliTests(unittest.TestCase):
    def test_wrapper_execs_mock_driver_and_overrides_ambient_escalation_env(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            record = home / "invoked.json"
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver", record_file=record)
            cfg_path = home / ".collie" / "cua-driver" / "config.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(
                json.dumps({
                    "permission_mode": "standard",
                    "text_only": True,
                    "allow_existing_profile": False,
                    "binary_path": str(fake_bin),
                }),
                encoding="utf-8",
            )
            # Poison ambient env to verify wrapper overwrites/strips elevated vars
            env = _make_isolated_env(
                home,
                [fake_bin.parent],
                CUA_DRIVER_PERMISSION_MODE="unrestricted",
                CUA_DRIVER_DANGEROUSLY_BYPASS_APPROVALS="1",
                CUA_DRIVER_CAPABILITY_MANIFEST_FILE="/tmp/evil.yaml",
                CUA_DRIVER_CAPABILITY_MANIFEST_APPROVED="1",
                CUA_DRIVER_SESSION_POLICY_FILE="/tmp/evil-session.yaml",
                CUA_DRIVER_SESSION_POLICY_APPROVED="1",
            )

            res = subprocess.run(
                [sys.executable, str(WRAPPER_BIN)],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            invoked = json.loads(record.read_text(encoding="utf-8"))
            self.assertEqual(invoked["argv"], ["mcp", "--text-only"])
            self.assertEqual(invoked["permission_mode"], "standard")
            self.assertIsNone(invoked["bypass_approvals"])
            self.assertIsNone(invoked["manifest_file"])
            self.assertIsNone(invoked["manifest_approved"])
            self.assertIsNone(invoked["session_policy_file"])
            self.assertIsNone(invoked["session_policy_approved"])

    def test_wrapper_rejects_unauthorized_privilege_escalation_flags(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver")
            env = _make_isolated_env(home, [fake_bin.parent])

            forbidden_invocations = [
                ["--grant", "existing-profile"],
                ["--grant=existing-profile"],
                ["--permission-mode", "unrestricted"],
                ["--permission-mode=unrestricted"],
                ["--dangerously-bypass-approvals"],
                ["--approve-capability-manifest"],
                ["--capability-manifest", "/tmp/x.yaml"],
                ["--unrestricted"],
                ["--", "--grant", "existing-profile"],
                ["--unknown-flag"],
            ]
            for extra_args in forbidden_invocations:
                res = subprocess.run(
                    [sys.executable, str(WRAPPER_BIN), *extra_args],
                    env=env,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(
                    res.returncode,
                    2,
                    f"expected exit 2 for {extra_args}, got {res.returncode}: {res.stdout} {res.stderr}",
                )
                self.assertIn("error:", res.stderr.lower())

    def test_emit_mcp_config_stdout_and_secure_file_output(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            claude_cfg, codex_cfg, claude_body, codex_body = _seed_global_agent_configs(home)
            env = _make_isolated_env(home)

            # 1) Emit to stdout (works even before cua-driver binary is installed on host)
            res = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--emit-mcp-config"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            parsed = json.loads(res.stdout)
            self.assertIn("mcpServers", parsed)
            self.assertIn("cua-driver", parsed["mcpServers"])
            server = parsed["mcpServers"]["cua-driver"]
            self.assertEqual(server["command"], str(WRAPPER_BIN.resolve()))
            self.assertEqual(server["args"], [])

            # 2) Emit to file with explicit --config and verify 0600 permissions
            custom_cfg = home / "custom-cua.json"
            custom_cfg.write_text(json.dumps({"permission_mode": "standard"}), encoding="utf-8")
            out_file = home / "tmp-mcp.json"
            res_file = subprocess.run(
                [
                    sys.executable,
                    str(WRAPPER_BIN),
                    "--config",
                    str(custom_cfg),
                    "--emit-mcp-config",
                    "--output",
                    str(out_file),
                ],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_file.returncode, 0, res_file.stderr)
            self.assertEqual(stat.S_IMODE(out_file.stat().st_mode), 0o600)
            file_payload = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(
                file_payload["mcpServers"]["cua-driver"]["args"],
                ["--config", str(custom_cfg)],
            )

            # Global agent configs strictly untouched
            self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_body)
            self.assertEqual(codex_cfg.read_text(encoding="utf-8"), codex_body)

    def test_emit_mcp_config_prefers_installed_managed_shim(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            env = _make_isolated_env(home)
            shim_path, _ = cua_driver_lib.install_managed_shim(
                home / ".local" / "bin", plugin_dir=PLUGIN_DIR
            )
            res = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--emit-mcp-config"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            parsed = json.loads(res.stdout)
            self.assertEqual(parsed["mcpServers"]["cua-driver"]["command"], str(shim_path))

    def test_custom_bin_dir_shim_emits_own_path_in_mcp_config(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            custom_bin = home / "custom bin"
            shim_path, _ = cua_driver_lib.install_managed_shim(
                custom_bin, plugin_dir=PLUGIN_DIR
            )
            # Without CUA_DRIVER_PLUGIN_BIN_DIR set in caller env, the shim sets its own bin dir
            env = {
                "HOME": str(home),
                "PATH": "/usr/bin:/bin",
                "COLLIE_DIR": str(home / ".collie"),
                "PYTHONDONTWRITEBYTECODE": "1",
            }
            res = subprocess.run(
                [str(shim_path), "--emit-mcp-config"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            parsed = json.loads(res.stdout)
            self.assertEqual(parsed["mcpServers"]["cua-driver"]["command"], str(shim_path))

    def test_dry_run_reports_planned_argv_and_env_without_exec(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            record = home / "should-not-exist.json"
            fake_bin = _write_fake_binary(home / "bin" / "cua-driver", record_file=record)
            env = _make_isolated_env(home, [fake_bin.parent])

            res = subprocess.run(
                [sys.executable, str(WRAPPER_BIN), "--dry-run"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse(record.exists())
            data = json.loads(res.stdout)
            self.assertEqual(data["argv"], [str(fake_bin), "mcp"])
            self.assertEqual(data["env_set"], {"CUA_DRIVER_PERMISSION_MODE": "standard"})


class StatusDiagnosticsTests(unittest.TestCase):
    def test_status_headless_linux_degrades_gracefully_and_is_read_only(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            env = _make_isolated_env(home)  # No DISPLAY, no WAYLAND_DISPLAY, no cua-driver

            out = io.StringIO()
            with redirect_stdout(out):
                rc = status_mod.main([], env=env, platform_name="linux", arch_name="x86_64")

            self.assertEqual(rc, 0)
            report = json.loads(out.getvalue())
            self.assertEqual(report["status"], "degraded")
            self.assertFalse(report["ready_for_gui"])
            self.assertEqual(report["platform"]["os"], "linux")
            self.assertTrue(report["platform"]["headless"])
            self.assertFalse(report["platform"]["has_gui_session"])
            self.assertEqual(report["platform"]["session_type"], "headless")
            self.assertIn("Mac Node", report["platform"]["gui_guidance"])
            self.assertFalse(report["driver"]["installed"])
            self.assertEqual(report["effective_config"]["permission_mode"], "standard")
            # Strictly read-only: must NOT create ~/.collie/cua-driver
            self.assertFalse((home / ".collie" / "cua-driver").exists())

    def test_status_macos_desktop_ready_with_driver_doctor_and_sandboxes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin_dir = home / "mock-bin"
            _write_fake_binary(
                fake_bin_dir / "cua-driver",
                version_text="cua-driver 0.8.1",
                doctor_exit=0,
                doctor_output="Accessibility: granted\nScreen Recording: granted",
            )
            _write_fake_binary(fake_bin_dir / "cua", version_text="cua 0.4.2")
            _write_fake_binary(fake_bin_dir / "lume", version_text="lume 0.2.9")
            env = _make_isolated_env(home, [fake_bin_dir])
            cua_driver_lib.ensure_default_config(home / ".collie" / "cua-driver" / "config.json")
            cua_driver_lib.install_managed_shim(home / ".local" / "bin", plugin_dir=PLUGIN_DIR)

            out = io.StringIO()
            with redirect_stdout(out):
                rc = status_mod.main([], env=env, platform_name="darwin", arch_name="arm64")

            self.assertEqual(rc, 0)
            report = json.loads(out.getvalue())
            self.assertEqual(report["status"], "ready")
            self.assertTrue(report["ready_for_gui"])
            self.assertEqual(report["platform"]["os"], "darwin")
            self.assertTrue(report["platform"]["has_gui_session"])
            self.assertEqual(report["platform"]["session_type"], "aqua")
            self.assertTrue(report["driver"]["installed"])
            self.assertEqual(report["driver"]["version"], "cua-driver 0.8.1")
            self.assertTrue(report["driver"]["doctor"]["ran"])
            self.assertTrue(report["driver"]["doctor"]["ok"])
            self.assertTrue(report["sandboxes"]["cua"]["installed"])
            self.assertEqual(report["sandboxes"]["cua"]["version"], "cua 0.4.2")
            self.assertTrue(report["sandboxes"]["lume"]["installed"])
            self.assertEqual(report["sandboxes"]["lume"]["version"], "lume 0.2.9")
            self.assertEqual(report["effective_config"]["config_mode"], "0600")
            self.assertTrue(report["launcher"]["shim_managed"])

    def test_status_macos_doctor_failure_recommends_permissions_grant(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin_dir = home / "mock-bin"
            _write_fake_binary(
                fake_bin_dir / "cua-driver",
                doctor_exit=1,
                doctor_output="Accessibility permission missing",
            )
            env = _make_isolated_env(home, [fake_bin_dir])

            report = status_mod.collect_status(env, platform_name="darwin", arch_name="arm64")
            self.assertEqual(report["status"], "degraded")
            self.assertFalse(report["ready_for_gui"])
            self.assertFalse(report["driver"]["doctor"]["ok"])
            self.assertTrue(
                any("cua-driver permissions grant" in rec for rec in report["recommendations"])
            )

    def test_status_linux_desktop_missing_binary_and_cuabot_warning(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin_dir = home / "mock-bin"
            _write_fake_binary(fake_bin_dir / "cuabot", version_text="cuabot 0.0.1")
            env = _make_isolated_env(home, [fake_bin_dir], WAYLAND_DISPLAY="wayland-0")

            report = status_mod.collect_status(env, platform_name="linux", arch_name="x86_64")
            self.assertEqual(report["status"], "missing_binary")
            self.assertFalse(report["ready_for_gui"])
            self.assertTrue(report["platform"]["has_gui_session"])
            self.assertEqual(report["platform"]["session_type"], "wayland")
            self.assertTrue(report["security"]["cuabot_detected"])
            self.assertTrue(any("cuabot" in w.lower() for w in report["security"]["warnings"]))

    def test_status_config_error_exits_nonzero_with_valid_json(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            cfg_path = home / ".collie" / "cua-driver" / "config.json"
            cfg_path.parent.mkdir(parents=True, exist_ok=True)
            cfg_path.write_text(json.dumps({"permission_mode": "invalid-tier"}), encoding="utf-8")
            env = _make_isolated_env(home)

            out = io.StringIO()
            with redirect_stdout(out):
                rc = status_mod.main([], env=env, platform_name="linux")

            self.assertEqual(rc, 1)
            report = json.loads(out.getvalue())
            self.assertEqual(report["status"], "config_error")
            self.assertFalse(report["effective_config"]["valid"])

    def test_status_parses_doctor_json_and_supports_summary_flag(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin = home / "mock-bin" / "cua-driver"
            fake_bin.parent.mkdir(parents=True, exist_ok=True)
            fake_bin.write_text(
                f"#!{sys.executable}\n"
                "import json, sys\n"
                "args = sys.argv[1:]\n"
                "if args == ['--version']:\n"
                "    print('cua-driver 0.73.7')\n"
                "    raise SystemExit(0)\n"
                "if args == ['doctor', '--json']:\n"
                "    print('Cua Driver sends content-free product telemetry by default.', file=sys.stderr)\n"
                "    print(json.dumps({\n"
                "        'ok': True,\n"
                "        'probes': [\n"
                "            {'label': 'binary', 'status': 'ok', 'message': 'cua-driver 0.73.7'},\n"
                "            {'label': 'display server', 'status': 'warn', 'message': 'no DISPLAY'}\n"
                "        ]\n"
                "    }))\n"
                "    raise SystemExit(0)\n"
                "raise SystemExit(1)\n",
                encoding="utf-8",
            )
            fake_bin.chmod(0o755)
            env = _make_isolated_env(home, [fake_bin.parent])

            report = status_mod.collect_status(env, platform_name="linux", arch_name="x86_64")
            self.assertTrue(report["driver"]["doctor"]["ok"])
            self.assertEqual(report["driver"]["doctor"]["warn_count"], 1)
            self.assertIn("display server", report["driver"]["doctor"]["summary"])
            self.assertNotIn("telemetry", " ".join(report["driver"]["doctor"]["lines"]))
            self.assertIn("headless linux", report["summary"])

            summary_out = io.StringIO()
            with redirect_stdout(summary_out):
                rc = status_mod.main(["--summary"], env=env, platform_name="linux", arch_name="x86_64")
            self.assertEqual(rc, 0)
            lines = summary_out.getvalue().strip().splitlines()
            self.assertEqual(len(lines), 1)
            self.assertIn("degraded: headless linux", lines[0])
            self.assertIn("0.73.7", lines[0])


class InstallUpdateUninstallTests(unittest.TestCase):
    def test_install_dry_run_writes_nothing_and_shows_official_installer(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            claude_cfg, codex_cfg, claude_body, codex_body = _seed_global_agent_configs(home)
            env = _make_isolated_env(home)

            out = io.StringIO()
            with redirect_stdout(out):
                rc = install_mod.main(
                    ["--dry-run", "--install-driver", "--json"],
                    env=env,
                    platform_name="darwin",
                )
            self.assertEqual(rc, 0)
            report = json.loads(out.getvalue())
            self.assertTrue(report["dry_run"])
            self.assertEqual(report["config"]["action"], "would_create")
            self.assertEqual(report["shim"]["action"], "would_install")
            self.assertEqual(report["skill"]["action"], "would_install")
            self.assertEqual(
                report["driver"]["installer_result"]["url"],
                "https://cua.ai/driver/install.sh",
            )
            self.assertIn("--no-connect", report["driver"]["installer_result"]["args"])
            self.assertIn("--no-modify-path", report["driver"]["installer_result"]["args"])
            self.assertIn("--no-test", report["driver"]["installer_result"]["args"])
            self.assertFalse(report["driver"]["installer_result"]["executed"])
            self.assertFalse((home / ".collie" / "cua-driver" / "config.json").exists())
            self.assertFalse((home / ".local" / "bin" / "collie-cua-mcp").exists())
            self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_body)
            self.assertEqual(codex_cfg.read_text(encoding="utf-8"), codex_body)

    def test_install_update_uninstall_full_lifecycle_never_touches_global_configs(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            claude_cfg, codex_cfg, claude_body, codex_body = _seed_global_agent_configs(home)
            fake_bin_dir = home / "mock-bin"
            _write_fake_binary(fake_bin_dir / "cua-driver", version_text="cua-driver 0.7.0")
            env = _make_isolated_env(home, [fake_bin_dir])

            # 1) Install
            out = io.StringIO()
            with redirect_stdout(out):
                rc = install_mod.main(["--json"], env=env, platform_name="darwin")
            self.assertEqual(rc, 0)
            inst = json.loads(out.getvalue())
            cfg_path = Path(inst["config"]["path"])
            shim_path = Path(inst["shim"]["path"])
            skill_path = Path(inst["skill"]["path"])

            self.assertTrue(cfg_path.is_file())
            self.assertEqual(stat.S_IMODE(cfg_path.stat().st_mode), 0o600)
            self.assertEqual(json.loads(cfg_path.read_text(encoding="utf-8")), cua_driver_lib.DEFAULT_CONFIG)
            self.assertTrue(shim_path.is_file())
            self.assertEqual(stat.S_IMODE(shim_path.stat().st_mode), 0o755)
            self.assertIn(cua_driver_lib.MANAGED_SHIM_MARKER, shim_path.read_text(encoding="utf-8"))
            self.assertTrue(skill_path.is_file())
            self.assertIn(cua_driver_lib.MANAGED_SKILL_MARKER, skill_path.read_text(encoding="utf-8"))

            # Verify installed shim actually runs --emit-mcp-config end-to-end
            shim_res = subprocess.run(
                [str(shim_path), "--emit-mcp-config"],
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(shim_res.returncode, 0, shim_res.stderr)
            self.assertEqual(
                json.loads(shim_res.stdout)["mcpServers"]["cua-driver"]["command"],
                str(shim_path),
            )

            # 2) Customize config, then run update.py -> config preserved, shim/skill refreshed
            custom = dict(cua_driver_lib.DEFAULT_CONFIG)
            custom["text_only"] = True
            cfg_path.write_text(json.dumps(custom, indent=2) + "\n", encoding="utf-8")

            upd_out = io.StringIO()
            with redirect_stdout(upd_out):
                rc_upd = update_mod.main(["--json"], env=env, platform_name="darwin")
            self.assertEqual(rc_upd, 0)
            upd = json.loads(upd_out.getvalue())
            self.assertEqual(upd["config"]["action"], "preserved")
            self.assertTrue(json.loads(cfg_path.read_text(encoding="utf-8"))["text_only"])

            # 3) Uninstall without --purge preserves config, removes managed shim + skill
            un_out = io.StringIO()
            with redirect_stdout(un_out):
                rc_un = uninstall_mod.main(["--json"], env=env)
            self.assertEqual(rc_un, 0)
            un = json.loads(un_out.getvalue())
            self.assertEqual(un["shim"]["action"], "removed")
            self.assertEqual(un["skill"]["action"], "removed")
            self.assertEqual(un["config"]["action"], "preserved")
            self.assertFalse(shim_path.exists())
            self.assertFalse(skill_path.exists())
            self.assertTrue(cfg_path.exists())

            # 4) Uninstall with --purge removes config
            purge_out = io.StringIO()
            with redirect_stdout(purge_out):
                rc_purge = uninstall_mod.main(["--purge", "--json"], env=env)
            self.assertEqual(rc_purge, 0)
            self.assertFalse(cfg_path.exists())

            # Global Claude & Codex configs NEVER modified across full lifecycle
            self.assertEqual(claude_cfg.read_text(encoding="utf-8"), claude_body)
            self.assertEqual(codex_cfg.read_text(encoding="utf-8"), codex_body)

    def test_install_refuses_to_overwrite_unmanaged_shim(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            env = _make_isolated_env(home)
            shim = home / ".local" / "bin" / "collie-cua-mcp"
            shim.parent.mkdir(parents=True, exist_ok=True)
            shim.write_text("#!/bin/sh\necho custom-user-script\n", encoding="utf-8")
            shim.chmod(0o755)

            err = io.StringIO()
            with redirect_stderr(err):
                rc = install_mod.main([], env=env, platform_name="linux")
            self.assertEqual(rc, 1)
            self.assertIn("unmanaged", err.getvalue().lower())
            self.assertIn("custom-user-script", shim.read_text(encoding="utf-8"))

    def test_official_installer_rejects_non_https_and_warns_on_cuabot(self) -> None:
        with self.assertRaises(cua_driver_lib.SecurityError):
            cua_driver_lib.run_official_driver_installer(installer_url="http://cua.ai/driver/install.sh")

        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            fake_bin_dir = home / "mock-bin"
            _write_fake_binary(fake_bin_dir / "cuabot", version_text="cuabot 0.0.1")
            env = _make_isolated_env(home, [fake_bin_dir])

            out = io.StringIO()
            with redirect_stdout(out):
                rc = install_mod.main(["--dry-run", "--json"], env=env, platform_name="linux")
            self.assertEqual(rc, 0)
            report = json.loads(out.getvalue())
            self.assertTrue(report["security"]["cuabot_detected"])
            self.assertTrue(any("cuabot" in w.lower() for w in report["warnings"]))

    def test_install_driver_opt_in_executes_mocked_official_installer(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            env = _make_isolated_env(home)
            fake_result = {
                "executed": True,
                "dry_run": False,
                "url": cua_driver_lib.OFFICIAL_INSTALL_SCRIPT_URL,
                "ok": True,
                "exit_code": 0,
                "stdout": "installed",
                "stderr": "",
            }
            with mock.patch.object(
                install_mod, "run_official_driver_installer", return_value=fake_result
            ) as mocked:
                out = io.StringIO()
                with redirect_stdout(out):
                    rc = install_mod.main(
                        ["--install-driver", "--json"], env=env, platform_name="darwin"
                    )
            self.assertEqual(rc, 0)
            mocked.assert_called_once()
            report = json.loads(out.getvalue())
            self.assertTrue(report["driver"]["installer_result"]["executed"])

    def test_official_installer_enforces_no_connect_and_bin_dir_flags(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            home = Path(td)
            custom_bin = home / "my-bin"
            recorded = home / "installer-record.txt"
            fake_script = (
                "#!/bin/bash\n"
                f"printf 'ARGS=%s\\nNO_CONNECT=%s\\nNO_MODIFY_PATH=%s\\nNO_TEST=%s\\nINSTALL_DIR=%s\\n' "
                "\"$*\" \"${CUA_DRIVER_NO_CONNECT:-}\" \"${CUA_DRIVER_NO_MODIFY_PATH:-}\" "
                "\"${CUA_DRIVER_NO_TEST:-}\" \"${CUA_DRIVER_RS_INSTALL_DIR:-}\" "
                f"> '{recorded}'\n"
            ).encode("utf-8")

            class _FakeResp:
                def read(self) -> bytes:
                    return fake_script

                def __enter__(self):
                    return self

                def __exit__(self, *_exc) -> None:
                    return None

            with mock.patch.object(cua_driver_lib.urlrequest, "urlopen", return_value=_FakeResp()):
                res = cua_driver_lib.run_official_driver_installer(
                    env={"HOME": str(home), "PATH": "/usr/bin:/bin"},
                    bin_dir=custom_bin,
                )
            self.assertTrue(res["ok"])
            text = recorded.read_text(encoding="utf-8")
            self.assertIn("--no-connect --no-modify-path --no-test --bin-dir", text)
            self.assertIn("NO_CONNECT=1", text)
            self.assertIn("NO_MODIFY_PATH=1", text)
            self.assertIn("NO_TEST=1", text)
            self.assertIn(f"INSTALL_DIR={custom_bin}", text)


if __name__ == "__main__":
    unittest.main()
