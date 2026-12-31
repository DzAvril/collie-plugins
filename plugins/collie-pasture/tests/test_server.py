"""Unit tests for collie-pasture backend: lifecycle, loopback-only, read-only, weather HTTPS/SSRF guards & strict validate."""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import server  # noqa: E402
import service  # noqa: E402
import skins_loader  # noqa: E402
import weather_env  # noqa: E402


class TestHTTPServerSecurity(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-test-"))
        self.config = dict(service.DEFAULTS, port=0)
        self.instance_id = "a" * 64
        self.app = server.Application(self.tmp, self.config, self.instance_id)
        self.httpd = server.PastureServer(("127.0.0.1", 0), self.app)
        self.port = self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _req(self, method: str, path: str, headers: dict | None = None) -> tuple[int, dict, bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=2)
        try:
            conn.request(method, path, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def test_static_index_csp_uses_strict_self_without_hardcoded_hub_hash(self) -> None:
        self.assertFalse(hasattr(server, "HUB_SCRIPT_HASH"), "HUB_SCRIPT_HASH must not be hardcoded")
        st, hdrs, body = self._req("GET", "/")
        self.assertEqual(st, 200)
        self.assertIn("青青草原", body.decode("utf-8"))
        self.assertIn("script-src 'self';", hdrs.get("Content-Security-Policy", ""))

        st2, hdrs2, _ = self._req("GET", "/", {"X-Forwarded-Prefix": server.PREFIX})
        self.assertEqual(st2, 200)
        self.assertIn("script-src 'self';", hdrs2.get("Content-Security-Policy", ""))

        # Optional validated env override works ONLY when proxied and rejects invalid values
        valid_hash = "'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='"
        with mock.patch.dict(os.environ, {"COLLIE_PASTURE_HUB_SCRIPT_HASH": valid_hash}):
            _, hdrs_direct, _ = self._req("GET", "/")
            self.assertNotIn(valid_hash, hdrs_direct.get("Content-Security-Policy", ""))
            _, hdrs_proxied, _ = self._req("GET", "/", {"X-Forwarded-Prefix": server.PREFIX})
            self.assertIn(valid_hash, hdrs_proxied.get("Content-Security-Policy", ""))

        with mock.patch.dict(os.environ, {"COLLIE_PASTURE_HUB_SCRIPT_HASH": "'unsafe-inline'"}):
            _, hdrs_bad, _ = self._req("GET", "/", {"X-Forwarded-Prefix": server.PREFIX})
            self.assertNotIn("unsafe-inline", hdrs_bad.get("Content-Security-Policy", ""))

    def test_all_meadow_assets_served_cleanly_and_webp_only_sprites(self) -> None:
        for asset_path, (_, expected_mime) in server.ASSETS.items():
            self.assertFalse(asset_path.endswith(".png"), f"Redundant PNG asset still registered: {asset_path}")
            st, hdrs, body = self._req("GET", asset_path)
            self.assertEqual(st, 200, f"Asset {asset_path} returned {st}")
            self.assertGreater(len(body), 0, f"Asset {asset_path} is empty")
            self.assertTrue(
                hdrs.get("Content-Type", "").startswith(expected_mime),
                f"Asset {asset_path} MIME mismatch: {hdrs.get('Content-Type')}",
            )

    def test_skin_and_fg_mask_assets_registered_and_served(self) -> None:
        required = [
            "/assets/backdrop-fg-mask-day.webp",
            "/assets/backdrop-fg-mask-night.webp",
            "/assets/skins/shanshui/backdrop-day.webp",
            "/assets/skins/shanshui/backdrop-night.webp",
            "/assets/skins/shanshui/backdrop-fg-mask-day.webp",
            "/assets/skins/shanshui/backdrop-fg-mask-night.webp",
            "/assets/skins/shanshui/sprites/sheep-sheet.webp",
            "/assets/skins/shanshui/sprites/collie-sheet.webp",
            "/assets/skins/shanshui/sprites/pet-crane.webp",
            "/assets/skins/shanshui/sprites/pet-swordsman.webp",
            "/assets/skins/shanshui/sprites/pet-angler.webp",
            "/assets/skins/shanshui/sprites/pet-panda.webp",
            "/assets/skins/shanshui/sprites/husky-sheet.webp",
            "/assets/skins/shanshui/sprites/windmill-blades.webp",
        ]
        for asset_path in required:
            self.assertIn(asset_path, server.ASSETS, f"Missing skin/mask asset: {asset_path}")
            st, hdrs, body = self._req("GET", asset_path)
            self.assertEqual(st, 200, f"Asset {asset_path} returned {st}")
            self.assertGreater(len(body), 500, f"Asset {asset_path} unexpectedly small")
            self.assertTrue(hdrs.get("Content-Type", "").startswith("image/webp"))

    def test_game_mode_asset_registered_and_served(self) -> None:
        self.assertIn("/game.js", server.ASSETS)
        st, hdrs, body = self._req("GET", "/game.js")
        self.assertEqual(st, 200)
        self.assertTrue(hdrs.get("Content-Type", "").startswith("text/javascript"))
        text = body.decode("utf-8")
        self.assertIn("ColliePastureGame", text)
        self.assertIn("createHerdingSession", text)
        self.assertIn("createLeapfrogSession", text)
        self.assertIn("createCountingSession", text)

        st_idx, _, idx_body = self._req("GET", "/")
        self.assertEqual(st_idx, 200)
        idx_html = idx_body.decode("utf-8")
        self.assertIn('./game.js', idx_html)
        self.assertIn('id="btn-game"', idx_html)
        self.assertIn('id="game-hud"', idx_html)
        self.assertIn('id="game-result"', idx_html)
        self.assertIn('id="game-counting-panel"', idx_html)

    def test_health_hmac_challenge(self) -> None:
        st, _, _ = self._req("GET", "/health?challenge=bad")
        self.assertEqual(st, 400)
        challenge = "0123456789abcdef0123456789abcdef"
        st2, _, body = self._req("GET", f"/health?challenge={challenge}")
        self.assertEqual(st2, 200)
        data = json.loads(body)
        self.assertIn("proof", data)
        self.assertEqual(len(data["proof"]), 64)

    def test_write_methods_strictly_rejected(self) -> None:
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            st, _, _ = self._req(method, "/api/config")
            self.assertEqual(st, 405, f"{method} should return 405")

    def test_direct_api_rejected_by_proxy_guard(self) -> None:
        # Missing X-Collie-Pasture / X-Forwarded-Prefix / untrusted peer
        st, _, _ = self._req("GET", "/api/config")
        self.assertEqual(st, 403)
        st2, _, _ = self._req(
            "GET",
            "/api/environment",
            {"X-Collie-Pasture": "1", "X-Forwarded-Prefix": server.PREFIX},
        )
        self.assertEqual(st2, 403)

    def test_api_succeeds_when_proxy_guard_verifies_hub_and_unknown_route_404(self) -> None:
        with mock.patch("proxy_guard.trusted_hub", return_value=True):
            st, _, body = self._req(
                "GET",
                "/api/config",
                {"X-Collie-Pasture": "1", "X-Forwarded-Prefix": server.PREFIX},
            )
            self.assertEqual(st, 200)
            cfg = json.loads(body)
            self.assertEqual(cfg, {"default_view": "topic"})

            # Unknown API routes must return 404
            st2, _, _ = self._req(
                "GET",
                "/api/unknown",
                {"X-Collie-Pasture": "1", "X-Forwarded-Prefix": server.PREFIX},
            )
            self.assertEqual(st2, 404)

    def test_static_etag_304_and_gzip_compression(self) -> None:
        st, hdrs, raw = self._req("GET", "/renderer.js")
        self.assertEqual(st, 200)
        etag = hdrs.get("ETag")
        self.assertTrue(etag and etag.startswith('"'))
        self.assertEqual(hdrs.get("Cache-Control"), "no-cache")

        # If-None-Match hit returns 304 with empty body
        st304, _, body304 = self._req("GET", "/renderer.js", {"If-None-Match": etag})
        self.assertEqual(st304, 304)
        self.assertEqual(body304, b"")

        # Gzip returned ONLY when client advertises gzip (never on Accept-Encoding: identity)
        st_gz, hdrs_gz, gz_body = self._req("GET", "/renderer.js", {"Accept-Encoding": "gzip, deflate"})
        self.assertEqual(st_gz, 200)
        self.assertEqual(hdrs_gz.get("Content-Encoding"), "gzip")
        self.assertLess(len(gz_body), len(raw) * 0.45)

        st_id, hdrs_id, id_body = self._req("GET", "/renderer.js", {"Accept-Encoding": "identity"})
        self.assertEqual(st_id, 200)
        self.assertIsNone(hdrs_id.get("Content-Encoding"))
        self.assertEqual(len(id_body), len(raw))

    def test_real_audio_assets_and_csp(self) -> None:
        status, headers, _ = self._req("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("media-src 'self'", headers.get("Content-Security-Policy", ""))

        self.assertIn("/settings.js", server.ASSETS)
        st_s, hdrs_s, body_s = self._req("GET", "/settings.js")
        self.assertEqual(st_s, 200)
        self.assertTrue(hdrs_s.get("Content-Type", "").startswith("text/javascript"))
        self.assertIn(b"ColliePastureSettings", body_s)
        self.assertIn(b"hideDrawerActivity", body_s)
        self.assertIn(b"autoCloseDrawerAfterAction", body_s)
        self.assertIn(b"notifyOnlyOnTaskFinish", body_s)

        for audio_path in ("/audio/sheep-baa.mp3", "/audio/dog-bark.mp3", "/audio/whistle.mp3"):
            st, hdrs, body = self._req("GET", audio_path)
            self.assertEqual(st, 200, msg=f"{audio_path} failed")
            self.assertEqual(hdrs.get("Content-Type"), "audio/mpeg")
            self.assertGreater(len(body), 5000, msg=f"{audio_path} unexpectedly tiny")
            self.assertLess(len(body), 60000, msg=f"{audio_path} unexpectedly large")
            etag = hdrs.get("ETag")
            self.assertTrue(etag)
            st304, _, body304 = self._req("GET", audio_path, {"If-None-Match": etag})
            self.assertEqual(st304, 304)
            self.assertEqual(body304, b"")

    def test_history_search_assets_and_same_origin_csp(self) -> None:
        st, hdrs, html_body = self._req("GET", "/", {"X-Forwarded-Prefix": server.PREFIX})
        self.assertEqual(st, 200)
        csp = hdrs.get("Content-Security-Policy", "")
        self.assertIn("connect-src 'self'", csp)
        self.assertIn("style-src 'self'", csp)
        self.assertNotIn("unsafe-inline", csp)
        self.assertNotIn("style=", html_body.decode("utf-8"))

        _, _, actions_js = self._req("GET", "/actions.js")
        actions_txt = actions_js.decode("utf-8")
        self.assertIn("/super/search", actions_txt)
        self.assertIn("searchSuperHistory", actions_txt)
        self.assertIn("/super/topics?limit=", actions_txt)
        self.assertIn("fetchAllTopics", actions_txt)

        _, _, store_js = self._req("GET", "/store.js")
        store_txt = store_js.decode("utf-8")
        self.assertIn("aggregateSearchHistoryTopics", store_txt)
        self.assertIn("createHistorySearchController", store_txt)
        self.assertIn("normalizeAllHistoryTopics", store_txt)
        self.assertIn("filterBarnTopicsByRange", store_txt)
        self.assertIn("loadAllTopics", store_txt)

        _, _, drawer_js = self._req("GET", "/drawer.js")
        drawer_txt = drawer_js.decode("utf-8")
        self.assertIn("buildArchiveTopicPen", drawer_txt)
        self.assertIn("barnHistorySearch", drawer_txt)
        self.assertIn("barn-range-pill", drawer_txt)

        _, _, style_css = self._req("GET", "/style.css")
        style_txt = style_css.decode("utf-8")
        self.assertIn(".badge.archive", style_txt)
        self.assertIn(".barn-range-pill", style_txt)


class TestLifecycleAndStrictValidate(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-life-"))

    def tearDown(self) -> None:
        try:
            service.control(self.tmp, "stop")
        except Exception:
            pass
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_init_start_status_stop_fail_closed(self) -> None:
        service.initialize(self.tmp)
        cfg_path = service.data_root(self.tmp) / "config.json"
        self.assertEqual(cfg_path.stat().st_mode & 0o777, 0o600)

        payload, code = service.status(self.tmp)
        self.assertEqual(code, 3)
        self.assertEqual(payload["state"], "stopped")
        self.assertNotIn("web_url", payload)

        service.control(self.tmp, "start")
        payload2, code2 = service.status(self.tmp)
        self.assertEqual(code2, 0)
        self.assertEqual(payload2["state"], "running")
        self.assertTrue(payload2["web_url"].startswith("http://127.0.0.1:"))

        service.control(self.tmp, "stop")
        payload3, code3 = service.status(self.tmp)
        self.assertEqual(code3, 3)
        self.assertEqual(payload3["state"], "stopped")
        self.assertNotIn("web_url", payload3)

    def test_restart_replaces_process_cleanly_without_orphans(self) -> None:
        service.initialize(self.tmp)
        service.control(self.tmp, "start")
        p1, c1 = service.status(self.tmp)
        self.assertEqual(c1, 0)
        pid1 = p1["pid"]

        service.control(self.tmp, "restart")
        p2, c2 = service.status(self.tmp)
        self.assertEqual(c2, 0)
        pid2 = p2["pid"]
        self.assertNotEqual(pid1, pid2)
        self.assertIsNone(service.process_ticks(pid1, self.tmp))

        service.control(self.tmp, "stop")
        p3, c3 = service.status(self.tmp)
        self.assertEqual(c3, 3)
        self.assertEqual(p3["state"], "stopped")
        self.assertIsNone(service.process_ticks(pid2, self.tmp))

    def test_darwin_procargs2_parser_and_identity_guards(self) -> None:
        import struct

        # Valid KERN_PROCARGS2 buffer: argc(4) + exec_path + NUL padding + argv[0..argc-1]
        raw = (
            struct.pack("<i", 3)
            + b"/usr/bin/python3\x00\x00\x00\x00"
            + b"/usr/bin/python3\x00-EsB\x00service.py\x00ENV=1\x00"
        )
        self.assertEqual(service._parse_darwin_procargs2(raw), [b"/usr/bin/python3", b"-EsB", b"service.py"])
        # Malformed/truncated buffers fail closed
        self.assertIsNone(service._parse_darwin_procargs2(b""))
        self.assertIsNone(service._parse_darwin_procargs2(struct.pack("<i", 0) + b"/bin/sh\x00"))
        self.assertIsNone(service._parse_darwin_procargs2(struct.pack("<i", 5) + b"/bin/sh\x00\x00arg0\x00"))

        if sys.platform == "darwin":
            # Current Python executable (normalized across Homebrew / Apple CLT shims) must be trusted
            self_exe = service.darwin_proc_pidpath(os.getpid())
            self.assertIsNotNone(self_exe)
            trusted = service._darwin_trusted_python_stats()
            self.assertTrue(any(os.path.samestat(self_exe.stat(), st) for st in trusted))

            # Unrelated process (our own test runner PID) must not pass process_ticks()
            self.assertIsNone(service.process_ticks(os.getpid(), self.tmp))

            # _stop_darwin must NOT send SIGTERM if process identity drifts after kqueue attach
            service.initialize(self.tmp)
            service.control(self.tmp, "start")
            rec = service.verified_record(self.tmp)
            self.assertIsNotNone(rec)
            with (
                mock.patch.object(service, "verified_record", return_value=None),
                mock.patch("os.kill") as kill_mock,
            ):
                with self.assertRaises(service.ServiceError):
                    service._stop_darwin(self.tmp, rec)
                kill_mock.assert_not_called()
            service.control(self.tmp, "stop")

    def test_config_rejects_non_loopback_host(self) -> None:
        service.initialize(self.tmp)
        cfg_path = service.data_root(self.tmp) / "config.json"
        cfg_path.write_text(json.dumps({"host": "0.0.0.0", "port": 0}), encoding="utf-8")
        with self.assertRaises(service.ServiceError):
            service.load_config(self.tmp)

    def test_uninstall_cleans_runtime_and_preserves_or_purges_prefs(self) -> None:
        service.initialize(self.tmp)
        data_dir = service.data_root(self.tmp)
        (data_dir / "location.json").write_text('{"pinned":null}\n', encoding="utf-8")
        service.control(self.tmp, "start")
        self.assertTrue((data_dir / "runtime.json").exists())

        # Default uninstall stops service & removes ephemeral files while preserving config/location
        service.uninstall(self.tmp, purge=False)
        payload, code = service.status(self.tmp)
        self.assertEqual(code, 3)
        self.assertEqual(payload["state"], "stopped")
        self.assertFalse((data_dir / "runtime.json").exists())
        self.assertFalse((data_dir / "service.log").exists())
        self.assertTrue((data_dir / "config.json").exists())
        self.assertTrue((data_dir / "location.json").exists())

        # Purge removes preferences & empty directory completely
        service.uninstall(self.tmp, purge=True)
        self.assertFalse(data_dir.exists())

    def test_plugin_manifest_permissions_network_matches_weather_hosts(self) -> None:
        manifest = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
        declared = set(manifest.get("permissions", {}).get("network", []))
        self.assertIn("127.0.0.1", declared)
        weather_src = (ROOT / "weather_env.py").read_text(encoding="utf-8")
        self.assertNotIn("http://", weather_src, "Plaintext http:// must not appear in weather_env.py")
        hosts_in_code = set(re.findall(r"https://([a-z0-9.-]+)/", weather_src)) - {"github.com"}
        self.assertTrue(hosts_in_code, "Expected HTTPS hosts in weather_env.py")
        self.assertTrue(
            hosts_in_code.issubset(declared),
            f"Undeclared outbound hosts in permissions.network: {hosts_in_code - declared}",
        )

    def test_service_version_matches_plugin_manifest(self) -> None:
        manifest = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertTrue(manifest.get("version"), "plugin.json must define a non-empty version")
        self.assertEqual(
            service.VERSION,
            manifest["version"],
            f"service.VERSION ({service.VERSION!r}) drifted from plugin.json ({manifest['version']!r})",
        )

    def test_plugin_manifest_validate_strict(self) -> None:
        collie_bin = Path.home() / ".local/bin/collie"
        if not collie_bin.exists():
            self.skipTest("collie CLI not found")
        proc = subprocess.run(
            [str(collie_bin), "plugin", "validate", "--strict", str(ROOT)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stdout + proc.stderr)


class TestEnvironmentWeather(unittest.TestCase):
    def test_parse_coords_validation(self) -> None:
        self.assertIsNone(weather_env.parse_coords(None, None))
        self.assertIsNone(weather_env.parse_coords("", " "))
        self.assertEqual(weather_env.parse_coords("39.9042", "116.4074"), (39.9, 116.41))
        for bad_lat, bad_lon in [
            ("39.9", ""),
            ("", "116.4"),
            ("95", "116.4"),
            ("39.9", "-181"),
            ("nan", "116.4"),
            ("abc", "116.4"),
        ]:
            with self.assertRaises(ValueError):
                weather_env.parse_coords(bad_lat, bad_lon)

    def test_wmo_and_wttr_code_mapping(self) -> None:
        self.assertEqual(weather_env.map_wmo_code(0)[0], "clear")
        self.assertEqual(weather_env.map_wmo_code(2)[0], "cloudy")
        self.assertEqual(weather_env.map_wmo_code(3)[0], "overcast")
        self.assertEqual(weather_env.map_wmo_code(45)[0], "fog")
        self.assertEqual(weather_env.map_wmo_code(63)[0], "rain")
        self.assertEqual(weather_env.map_wmo_code(73)[0], "snow")
        self.assertEqual(weather_env.map_wmo_code(95)[0], "thunderstorm")
        self.assertEqual(weather_env.map_wttr_code("113"), 0)
        self.assertEqual(weather_env.map_wttr_code("389"), 95)
        self.assertEqual(weather_env.map_wttr_code("332"), 73)

    def test_compute_time_period_solar_windows(self) -> None:
        from datetime import datetime, timedelta, timezone as dt_tz

        tz8 = dt_tz(timedelta(hours=8))
        dawn = weather_env.compute_time_period(datetime(2026, 12, 18, 7, 15, tzinfo=tz8), "2026-12-18T07:30", "2026-12-18T16:50")
        self.assertEqual(dawn["period"], "dawn")
        day = weather_env.compute_time_period(datetime(2026, 12, 18, 12, 30, tzinfo=tz8), "2026-12-18T07:30", "2026-12-18T16:50")
        self.assertEqual(day["period"], "day")
        dusk = weather_env.compute_time_period(datetime(2026, 12, 18, 16, 40, tzinfo=tz8), "2026-12-18T07:30", "2026-12-18T16:50")
        self.assertEqual(dusk["period"], "dusk")
        night = weather_env.compute_time_period(datetime(2026, 12, 18, 22, 10, tzinfo=tz8), "2026-12-18T07:30", "2026-12-18T16:50")
        self.assertEqual(night["period"], "night")
        self.assertFalse(night["is_day"])

    def test_default_http_get_json_enforces_https_blocks_redirects_and_sets_repo_ua(self) -> None:
        self.assertIn("https://github.com/lihuanyu0w0/collie-plugins", weather_env.USER_AGENT)
        # Reject plaintext HTTP & non-HTTPS schemes before any network call
        for bad_url in (
            "http://ip-api.com/json/",
            "http://127.0.0.1:7788/api/super",
            "file:///etc/passwd",
            "ftp://example.com/data.json",
        ):
            with self.assertRaises(ValueError, msg=f"Must reject {bad_url}"):
                weather_env._default_http_get_json(bad_url, timeout=0.5)

        # Redirect handler must unconditionally block 301/302/307/308 (prevents MITM/SSRF loopback pivots)
        handler = weather_env._NoRedirectHandler()
        req = urllib.request.Request("https://api.open-meteo.com/v1/forecast")
        for code, newurl in (
            (301, "http://127.0.0.1:7788/api/super"),
            (302, "http://169.254.169.254/latest/meta-data/"),
            (307, "https://127.0.0.1:7788/"),
            (308, "https://evil.example/redirect"),
        ):
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                handler.redirect_request(req, None, code, "Redirect", {}, newurl)
            self.assertEqual(ctx.exception.code, code)

    def test_environment_service_ip_fallback_and_cache(self) -> None:
        calls: list[str] = []
        # 2026-12-18 14:00:00+08:00 -> UTC 06:00:00
        now_box = [1797573600.0]
        mono_box = [100.0]

        def fake_get(url: str, timeout: float) -> dict:
            calls.append(url)
            self.assertTrue(url.startswith("https://"), f"Non-HTTPS outbound URL: {url}")
            self.assertNotIn("ip-api.com", url)
            if "ipwho.is" in url:
                raise OSError("ipwho blocked")
            if "wttr.in" in url:
                return {
                    "nearest_area": [
                        {
                            "areaName": [{"value": "北京"}],
                            "region": [{"value": "北京"}],
                            "country": [{"value": "中国"}],
                            "latitude": "39.9042",
                            "longitude": "116.4074",
                        }
                    ],
                }
            if "open-meteo.com" in url:
                return {
                    "timezone": "Asia/Shanghai",
                    "utc_offset_seconds": 28800,
                    "current": {
                        "temperature_2m": 5.4,
                        "apparent_temperature": 2.1,
                        "relative_humidity_2m": 42,
                        "weather_code": 61,
                        "cloud_cover": 88,
                        "wind_speed_10m": 16.5,
                        "is_day": 1,
                    },
                    "daily": {
                        "sunrise": ["2026-12-18T07:32"],
                        "sunset": ["2026-12-18T16:51"],
                    },
                }
            raise AssertionError(f"unexpected url: {url}")

        svc = weather_env.EnvironmentService(
            http_get_json=fake_get,
            clock=lambda: now_box[0],
            monotonic=lambda: mono_box[0],
            cache_ttl=1080.0,
        )
        res1 = svc.get_environment()
        self.assertTrue(res1["available"])
        self.assertFalse(res1["degraded"])
        self.assertFalse(res1["cached"])
        self.assertEqual(res1["source"], "open-meteo")
        self.assertEqual(res1["location_source"], "wttr")
        self.assertEqual(res1["location"]["city"], "北京")
        self.assertEqual(res1["weather"]["condition"], "rain")
        self.assertEqual(res1["time"]["period"], "day")
        self.assertEqual(len(calls), 3)

        # Within 18-minute TTL: cache hit, ZERO new HTTP calls, yet live time advances smoothly!
        now_box[0] += 5 * 3600.0  # 19:00+08:00 -> night
        mono_box[0] += 600.0
        res2 = svc.get_environment()
        self.assertTrue(res2["cached"])
        self.assertEqual(len(calls), 3)
        self.assertEqual(res2["time"]["period"], "night")

        # Force refresh bypasses cache
        res3 = svc.get_environment(force=True)
        self.assertFalse(res3["cached"])
        self.assertEqual(len(calls), 6)

    def test_environment_service_local_fallback_when_all_offline(self) -> None:
        def always_fail(url: str, timeout: float) -> dict:
            raise OSError("network unreachable")

        svc = weather_env.EnvironmentService(http_get_json=always_fail)
        res = svc.get_environment(tz_hint="Asia/Shanghai")
        self.assertTrue(res["available"])
        self.assertTrue(res["degraded"])
        self.assertEqual(res["source"], "local")
        self.assertEqual(res["weather"]["condition"], "clear")
        self.assertIn(res["time"]["period"], ("dawn", "day", "dusk", "night"))

    def test_http_environment_endpoint_security_and_params(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-env-"))
        try:
            def fake_get(url: str, timeout: float) -> dict:
                if "open-meteo.com" in url:
                    return {
                        "timezone": "Asia/Shanghai",
                        "utc_offset_seconds": 28800,
                        "current": {
                            "temperature_2m": -1.5,
                            "weather_code": 73,
                            "wind_speed_10m": 12.0,
                            "is_day": 1,
                        },
                        "daily": {"sunrise": ["2026-12-18T07:32"], "sunset": ["2026-12-18T16:51"]},
                    }
                raise OSError("offline")

            env_svc = weather_env.EnvironmentService(http_get_json=fake_get)
            app = server.Application(tmp, dict(service.DEFAULTS, port=0), "b" * 64, env_service=env_svc)
            httpd = server.PastureServer(("127.0.0.1", 0), app)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            try:
                def req(method: str, path: str, headers: dict | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        conn.request(method, path, headers=headers or {})
                        r = conn.getresponse()
                        return r.status, dict(r.getheaders()), r.read()
                    finally:
                        conn.close()

                # Direct access without proxy guard rejected with 403; POST rejected with 405
                self.assertEqual(req("GET", "/api/environment")[0], 403)
                self.assertEqual(req("POST", "/api/environment")[0], 405)

                hub_hdrs = {"X-Collie-Pasture": "1", "X-Forwarded-Prefix": server.PREFIX}
                with mock.patch("proxy_guard.trusted_hub", return_value=True):
                    self.assertEqual(req("GET", "/api/environment?lat=invalid&lon=116.4", hub_hdrs)[0], 400)
                    st, hdrs, body = req("GET", "/api/environment?lat=39.9042&lon=116.4074", hub_hdrs)
                    self.assertEqual(st, 200)
                    self.assertTrue(hdrs.get("ETag"))
                    data = json.loads(body)
                    self.assertEqual(data["source"], "open-meteo")
                    self.assertEqual(data["location_source"], "browser")
                    self.assertEqual(data["weather"]["condition"], "snow")
                    # /api/weather alias also works
                    st2, _, body2 = req("GET", "/api/weather?lat=39.9042&lon=116.4074", hub_hdrs)
                    self.assertEqual(st2, 200)
                    self.assertTrue(json.loads(body2)["cached"])
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_pinned_location_persistence_clear_and_priority(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-pin-"))
        try:
            loc_file = tmp / "collie-pasture" / "location.json"
            calls: list[str] = []

            def fake_get(url: str, timeout: float) -> dict:
                calls.append(url)
                if "open-meteo.com/v1/forecast" in url:
                    return {
                        "timezone": "Asia/Shanghai",
                        "utc_offset_seconds": 28800,
                        "current": {
                            "temperature_2m": 11.2,
                            "apparent_temperature": 9.8,
                            "relative_humidity_2m": 66,
                            "weather_code": 2,
                            "cloud_cover": 58,
                            "wind_speed_10m": 10.4,
                            "is_day": 1,
                        },
                        "daily": {"sunrise": ["2026-12-18T06:51"], "sunset": ["2026-12-18T17:02"]},
                    }
                if "ipwho.is" in url:
                    return {
                        "success": True,
                        "country": "新加坡",
                        "region": "新加坡",
                        "city": "新加坡",
                        "latitude": 1.35,
                        "longitude": 103.82,
                        "timezone": {"id": "Asia/Singapore"},
                    }
                raise OSError("unexpected/blocked")

            svc1 = weather_env.EnvironmentService(http_get_json=fake_get, location_file=loc_file)
            self.assertIsNone(svc1.get_pinned_location())

            # Validation rejects invalid inputs
            with self.assertRaises(ValueError):
                svc1.set_pinned_location({"name": "", "lat": 30.27, "lon": 120.16})
            with self.assertRaises(ValueError):
                svc1.set_pinned_location({"name": "杭州", "lat": 120.0, "lon": 120.16})

            saved = svc1.set_pinned_location({
                "name": "杭州市",
                "region": "浙江",
                "country": "中国",
                "lat": 30.2741,
                "lon": 120.1551,
                "timezone": "Asia/Shanghai",
            })
            self.assertEqual(saved["name"], "杭州")
            self.assertTrue(loc_file.exists())
            self.assertEqual(loc_file.stat().st_mode & 0o777, 0o600)

            # New service instance reloads persisted pinned city from disk
            svc2 = weather_env.EnvironmentService(http_get_json=fake_get, location_file=loc_file)
            reloaded = svc2.get_pinned_location()
            self.assertIsNotNone(reloaded)
            self.assertEqual(reloaded["name"], "杭州")

            # Priority: pinned > browser > IP (even when browser lat/lon for Beijing is supplied!)
            calls.clear()
            env_pinned = svc2.get_environment(lat=39.90, lon=116.41, tz_hint="Asia/Shanghai")
            self.assertEqual(env_pinned["location_source"], "pinned")
            self.assertEqual(env_pinned["location"]["source"], "pinned")
            self.assertTrue(env_pinned["location"]["pinned"])
            self.assertEqual(env_pinned["location"]["city"], "杭州")
            self.assertAlmostEqual(env_pinned["location"]["lat"], 30.2741, places=4)
            self.assertEqual(env_pinned["pinned_location"]["name"], "杭州")
            # Must NEVER hit IP geolocation or reverse-geocode when pinned!
            self.assertEqual(len(calls), 1)
            self.assertIn("latitude=30.27&longitude=120.16", calls[0])
            self.assertFalse(any("ipwho" in u or "ip-api" in u or "bigdatacloud" in u or "nominatim" in u for u in calls))

            # Clear pinned location -> file removed and priority drops to browser > IP
            svc2.clear_pinned_location()
            self.assertIsNone(svc2.get_pinned_location())
            self.assertFalse(loc_file.exists())
            svc3 = weather_env.EnvironmentService(http_get_json=fake_get, location_file=loc_file)
            self.assertIsNone(svc3.get_pinned_location())

            # Browser coords take precedence over IP when unpinned
            calls.clear()
            env_browser = svc3.get_environment(lat=39.90, lon=116.41, tz_hint="Asia/Shanghai")
            self.assertEqual(env_browser["location_source"], "browser")
            self.assertEqual(env_browser["location"]["source"], "browser")
            self.assertFalse(env_browser["location"]["pinned"])
            self.assertEqual(env_browser["location"]["city"], "北京")
            self.assertFalse(any("ipwho" in u for u in calls))

            # Without pinned or browser coords, falls back to IP (HTTPS ipwho.is)
            calls.clear()
            env_ip = svc3.get_environment(tz_hint="Asia/Shanghai")
            self.assertEqual(env_ip["location_source"], "ipwho")
            self.assertEqual(env_ip["location"]["source"], "ip")
            self.assertEqual(env_ip["location"]["city"], "新加坡")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_city_search_open_meteo_and_builtin_fallback(self) -> None:
        # 1. Online Open-Meteo Geocoding primary path
        seen_urls: list[str] = []

        def fake_geo_ok(url: str, timeout: float) -> dict:
            seen_urls.append(url)
            if "geocoding-api.open-meteo.com" in url:
                return {
                    "results": [
                        {
                            "name": "杭州市",
                            "admin1": "浙江省",
                            "country": "中国",
                            "latitude": 30.2936,
                            "longitude": 120.1614,
                            "timezone": "Asia/Shanghai",
                        },
                    ]
                }
            raise OSError("unexpected")

        svc_ok = weather_env.EnvironmentService(http_get_json=fake_geo_ok)
        res_ok = svc_ok.search_cities("杭州", limit=5)
        self.assertEqual(res_ok["query"], "杭州")
        self.assertIn(res_ok["source"], ("open-meteo", "mixed"))
        self.assertEqual(res_ok["results"][0]["name"], "杭州")
        self.assertEqual(res_ok["results"][0]["timezone"], "Asia/Shanghai")
        self.assertTrue(any("language=zh" in u for u in seen_urls))

        # 2. Offline / proxy failure falls back cleanly to built-in Chinese + overseas city table
        def always_offline(url: str, timeout: float) -> dict:
            raise OSError("timeout")

        svc_off = weather_env.EnvironmentService(http_get_json=always_offline)
        res_zh = svc_off.search_cities("深圳")
        self.assertEqual(res_zh["source"], "builtin")
        self.assertEqual(res_zh["results"][0]["name"], "深圳")

        res_py = svc_off.search_cities("hangzhou")
        self.assertEqual(res_py["source"], "builtin")
        self.assertEqual(res_py["results"][0]["name"], "杭州")

        res_global = svc_off.search_cities("tokyo")
        self.assertEqual(res_global["source"], "builtin")
        self.assertEqual(res_global["results"][0]["name"], "东京")
        self.assertEqual(res_global["results"][0]["timezone"], "Asia/Tokyo")

        res_empty = svc_off.search_cities("")
        self.assertEqual(res_empty["source"], "builtin")
        self.assertGreaterEqual(len(res_empty["results"]), 6)

    def test_reverse_geocode_cache_nominatim_haversine_and_no_false_shanghai(self) -> None:
        # 1. BigDataCloud hit + 2-decimal coordinate cache prevents repeat HTTP calls
        bdc_calls: list[str] = []

        def fake_bdc(url: str, timeout: float) -> dict:
            bdc_calls.append(url)
            if "bigdatacloud.net" in url:
                return {
                    "city": "杭州市",
                    "principalSubdivision": "浙江省",
                    "countryName": "中国",
                }
            raise OSError("unexpected")

        svc_bdc = weather_env.EnvironmentService(http_get_json=fake_bdc)
        r1 = svc_bdc.reverse_geocode(30.2712, 120.1541)
        r2 = svc_bdc.reverse_geocode(30.2749, 120.1511)  # rounds to same (30.27, 120.15)
        self.assertEqual(r1["city"], "杭州")
        self.assertEqual(r1["source"], "bigdatacloud")
        self.assertFalse(r1["cached"])
        self.assertEqual(r2["city"], "杭州")
        self.assertTrue(r2["cached"])
        self.assertEqual(len(bdc_calls), 1)

        # 2. BigDataCloud fails -> Nominatim fallback resolves Chinese city
        def fake_nominatim(url: str, timeout: float) -> dict:
            if "bigdatacloud.net" in url:
                raise OSError("bdc blocked")
            if "nominatim.openstreetmap.org" in url:
                return {
                    "address": {
                        "city": "成都市",
                        "state": "四川省",
                        "country": "中国",
                    }
                }
            raise OSError("unexpected")

        svc_nom = weather_env.EnvironmentService(http_get_json=fake_nominatim)
        rn = svc_nom.reverse_geocode(30.66, 104.07)
        self.assertEqual(rn["city"], "成都")
        self.assertEqual(rn["source"], "nominatim")

        # 3. Both BigDataCloud and Nominatim fail -> Haversine nearest built-in city, NEVER false "上海" for non-Shanghai Asia/Shanghai coords!
        def offline_revgeo_online_wx(url: str, timeout: float) -> dict:
            if "open-meteo.com/v1/forecast" in url:
                return {
                    "timezone": "Asia/Shanghai",
                    "utc_offset_seconds": 28800,
                    "current": {"temperature_2m": 8.0, "weather_code": 0, "wind_speed_10m": 7.0, "is_day": 1},
                    "daily": {"sunrise": ["2026-12-18T07:10"], "sunset": ["2026-12-18T17:15"]},
                }
            raise OSError("revgeo unreachable")

        svc_off = weather_env.EnvironmentService(http_get_json=offline_revgeo_online_wx)
        for lat, lon, expected_city in [
            (39.91, 116.40, "北京"),
            (30.28, 120.15, "杭州"),
            (22.55, 114.05, "深圳"),
            (30.66, 104.07, "成都"),
        ]:
            env = svc_off.get_environment(lat=lat, lon=lon, tz_hint="Asia/Shanghai")
            self.assertEqual(env["location"]["city"], expected_city, f"({lat},{lon}) should resolve to {expected_city}")
            self.assertNotEqual(env["location"]["city"], "上海")

        # 4. Remote Asia/Shanghai coordinate outside 120km built-in radius must NEVER fall back to "上海"
        remote_env = svc_off.get_environment(lat=36.50, lon=95.00, tz_hint="Asia/Shanghai")
        self.assertEqual(remote_env["location"]["city"], "当前位置")
        self.assertNotEqual(remote_env["location"]["city"], "上海")

    def test_http_city_search_and_location_endpoints(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-loc-http-"))
        try:
            def fake_get(url: str, timeout: float) -> dict:
                if "geocoding-api.open-meteo.com" in url:
                    return {
                        "results": [
                            {
                                "name": "杭州市",
                                "admin1": "浙江省",
                                "country": "中国",
                                "latitude": 30.2741,
                                "longitude": 120.1551,
                                "timezone": "Asia/Shanghai",
                            }
                        ]
                    }
                if "open-meteo.com/v1/forecast" in url:
                    return {
                        "timezone": "Asia/Shanghai",
                        "utc_offset_seconds": 28800,
                        "current": {"temperature_2m": 12.0, "weather_code": 1, "wind_speed_10m": 9.0, "is_day": 1},
                        "daily": {"sunrise": ["2026-12-18T06:51"], "sunset": ["2026-12-18T17:02"]},
                    }
                raise OSError("offline")

            loc_file = service.data_root(tmp) / "location.json"
            env_svc = weather_env.EnvironmentService(http_get_json=fake_get, location_file=loc_file)
            app = server.Application(tmp, dict(service.DEFAULTS, port=0), "c" * 64, env_service=env_svc)
            httpd = server.PastureServer(("127.0.0.1", 0), app)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            try:
                def req(method: str, path: str, headers: dict | None = None, body: bytes | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
                    try:
                        conn.request(method, path, body=body, headers=headers or {})
                        r = conn.getresponse()
                        return r.status, dict(r.getheaders()), r.read()
                    finally:
                        conn.close()

                # Security: direct calls rejected with 403; disallowed write methods/paths return 405
                self.assertEqual(req("GET", "/api/city-search?q=hangzhou")[0], 403)
                self.assertEqual(req("GET", "/api/location")[0], 403)
                self.assertEqual(req("POST", "/api/location", {"Content-Type": "application/json"}, b"{}")[0], 403)
                self.assertEqual(req("POST", "/api/city-search")[0], 405)
                self.assertEqual(req("PUT", "/api/location")[0], 405)
                self.assertEqual(req("PATCH", "/api/location")[0], 405)

                hub_hdrs = {
                    "X-Collie-Pasture": "1",
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Origin": f"http://127.0.0.1:{port}",
                }
                post_hdrs = dict(hub_hdrs, **{"Content-Type": "application/json"})

                with mock.patch("proxy_guard.trusted_hub", return_value=True):
                    # City search endpoint
                    st, _, body = req("GET", "/api/city-search?q=%E6%9D%AD%E5%B7%9E", hub_hdrs)
                    self.assertEqual(st, 200)
                    sr = json.loads(body)
                    self.assertEqual(sr["results"][0]["name"], "杭州")

                    # Initial GET /api/location -> null
                    st, _, body = req("GET", "/api/location", hub_hdrs)
                    self.assertEqual(st, 200)
                    self.assertIsNone(json.loads(body)["pinned"])

                    # Invalid POST rejected with 415 / 400
                    self.assertEqual(req("POST", "/api/location", hub_hdrs, b'{"name":"x"}')[0], 415)
                    self.assertEqual(req("POST", "/api/location", post_hdrs, b'{"name":"","lat":30,"lon":120}')[0], 400)

                    # Set pinned city via POST /api/location
                    payload = json.dumps({
                        "name": "杭州",
                        "region": "浙江",
                        "country": "中国",
                        "lat": 30.2741,
                        "lon": 120.1551,
                        "timezone": "Asia/Shanghai",
                    }).encode("utf-8")
                    st, _, body = req("POST", "/api/location", post_hdrs, payload)
                    self.assertEqual(st, 200)
                    saved = json.loads(body)
                    self.assertTrue(saved["ok"])
                    self.assertEqual(saved["pinned"]["name"], "杭州")
                    self.assertTrue(loc_file.exists())

                    # /api/environment now returns pinned city even when browser coords differ
                    st, _, body = req("GET", "/api/environment?lat=39.90&lon=116.41&tz=Asia/Shanghai", hub_hdrs)
                    self.assertEqual(st, 200)
                    env = json.loads(body)
                    self.assertEqual(env["location_source"], "pinned")
                    self.assertEqual(env["location"]["source"], "pinned")
                    self.assertEqual(env["location"]["city"], "杭州")

                    # Clear pinned city via POST {clear: true}
                    st, _, body = req("POST", "/api/location", post_hdrs, b'{"clear":true}')
                    self.assertEqual(st, 200)
                    self.assertIsNone(json.loads(body)["pinned"])
                    self.assertFalse(loc_file.exists())

                    # /api/environment falls back to browser coords after clear
                    st, _, body = req("GET", "/api/environment?lat=39.90&lon=116.41&tz=Asia/Shanghai", hub_hdrs)
                    self.assertEqual(st, 200)
                    env2 = json.loads(body)
                    self.assertEqual(env2["location_source"], "browser")
                    self.assertEqual(env2["location"]["source"], "browser")
                    self.assertEqual(env2["location"]["city"], "北京")

                    # Re-pin then test DELETE /api/location
                    self.assertEqual(req("POST", "/api/location", post_hdrs, payload)[0], 200)
                    st_del, _, body_del = req("DELETE", "/api/location", hub_hdrs)
                    self.assertEqual(st_del, 200)
                    self.assertIsNone(json.loads(body_del)["pinned"])

                    # Reverse-proxy & LAN Origin compatibility (Host=127.0.0.1:<port> + LAN Origin -> 200)
                    lan_post_hdrs = {
                        "Host": f"127.0.0.1:{port}",
                        "Origin": "http://192.168.1.50:7788",
                        "X-Collie-Pasture": "1",
                        "X-Forwarded-Prefix": server.PREFIX,
                        "Content-Type": "application/json",
                    }
                    st_lan, _, body_lan = req("POST", "/api/location", lan_post_hdrs, payload)
                    self.assertEqual(st_lan, 200)
                    self.assertEqual(json.loads(body_lan)["pinned"]["name"], "杭州")

                    lan_del_hdrs = {
                        "Host": f"127.0.0.1:{port}",
                        "Origin": "http://10.20.30.40:7788",
                        "X-Collie-Pasture": "1",
                        "X-Forwarded-Prefix": server.PREFIX,
                    }
                    st_lan_del, _, body_lan_del = req("DELETE", "/api/location", lan_del_hdrs)
                    self.assertEqual(st_lan_del, 200)
                    self.assertIsNone(json.loads(body_lan_del)["pinned"])

                    # Reverse-proxy external HTTPS Origin matching X-Forwarded-Host -> 200
                    xfh_hdrs = {
                        "Host": f"127.0.0.1:{port}",
                        "Origin": "https://collie.corp.example.com",
                        "X-Forwarded-Host": "collie.corp.example.com",
                        "X-Forwarded-Proto": "https",
                        "X-Collie-Pasture": "1",
                        "X-Forwarded-Prefix": server.PREFIX,
                        "Content-Type": "application/json",
                    }
                    self.assertEqual(req("POST", "/api/location", xfh_hdrs, payload)[0], 200)

                    # Reverse-proxy browser same-origin Sec-Fetch-Site -> 200
                    sfs_hdrs = {
                        "Host": f"127.0.0.1:{port}",
                        "Origin": "https://collie.corp.example.com",
                        "Sec-Fetch-Site": "same-origin",
                        "X-Collie-Pasture": "1",
                        "X-Forwarded-Prefix": server.PREFIX,
                    }
                    self.assertEqual(req("DELETE", "/api/location", sfs_hdrs)[0], 200)

                    # Security: cross-site / null Origin / unverified public Origin / mismatched Referer still strictly rejected (403)
                    for bad_hdrs in (
                        {**lan_post_hdrs, "Origin": "null"},
                        {**lan_post_hdrs, "Sec-Fetch-Site": "cross-site"},
                        {**lan_post_hdrs, "Sec-Fetch-Site": "same-site"},
                        {**lan_post_hdrs, "Origin": "https://evil.example"},
                        {**lan_post_hdrs, "Referer": "https://evil.example/plugins/collie-pasture/"},
                    ):
                        with self.subTest(bad_hdrs=bad_hdrs):
                            self.assertEqual(req("POST", "/api/location", bad_hdrs, payload)[0], 403)
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class TestExternalSkinsPlugin(unittest.TestCase):
    TINY_PNG = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xff"
        b"\xff?\x00\x05\xfe\x02\xfeA\x89\x19\x97\x00\x00\x00\x00IEND\xaeB`\x82"
    )

    def test_api_skins_hot_discovery_env_override_and_security(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-skins-test-"))
        skins_dir = tmp / "skins"
        outside_dir = tmp / "outside"
        skins_dir.mkdir()
        outside_dir.mkdir()
        secret_img = outside_dir / "secret.png"
        secret_img.write_bytes(self.TINY_PNG)
        (outside_dir / "secret.txt").write_text("TOP_SECRET", encoding="utf-8")

        # 1. Valid minimal DIY skin (no games declared -> unsupported)
        diy_dir = skins_dir / "starry-camp"
        diy_dir.mkdir()
        (diy_dir / "bg.png").write_bytes(self.TINY_PNG)
        (diy_dir / "evil.js").write_text("alert(1)", encoding="utf-8")
        (diy_dir / "escape.png").symlink_to(secret_img)
        (diy_dir / "skin.json").write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "id": "starry-camp",
                    "name": "星空营地",
                    "shortName": "星空",
                    "icon": "✦",
                    "author": "diy-tester",
                    "version": "0.1.0",
                    "description": "极简 DIY 皮肤",
                    "swatch": ["#2b4570", "#f6bd60"],
                    "backdrops": {
                        "day": "bg.png",
                        "fgMaskDay": "../outside/secret.png",
                    },
                    "theme": {
                        "light": {
                            "--bg": "#112233",
                            "--accent": "url(https://evil.example/x.png)",
                            "--fg": "#ffffff; color: red",
                        }
                    },
                }
            ),
            encoding="utf-8",
        )

        # 2. Attempt to shadow built-in skin ID "pasture" -> must be ignored
        shadow_dir = skins_dir / "pasture"
        shadow_dir.mkdir()
        (shadow_dir / "bg.png").write_bytes(self.TINY_PNG)
        (shadow_dir / "skin.json").write_text(json.dumps({"id": "pasture", "name": "Hijack"}), encoding="utf-8")

        # 3. Symlinked skin directory escaping skins_dir -> must be ignored
        ext_skin_real = outside_dir / "escaped-skin"
        ext_skin_real.mkdir()
        (ext_skin_real / "bg.png").write_bytes(self.TINY_PNG)
        (ext_skin_real / "skin.json").write_text(
            json.dumps({"id": "escaped-skin", "name": "Escaped", "backdrops": {"day": "bg.png"}}),
            encoding="utf-8",
        )
        (skins_dir / "escaped-skin").symlink_to(ext_skin_real)

        # 4. Directory without skin.json -> assets must NOT be served (404)
        no_manifest_dir = skins_dir / "no-manifest"
        no_manifest_dir.mkdir()
        (no_manifest_dir / "stray.png").write_bytes(self.TINY_PNG)

        # 5. Directory whose skin.json is a symlink escaping skin_dir -> assets must NOT be served (404)
        outside_manifest = outside_dir / "outside-skin.json"
        outside_manifest.write_text(json.dumps({"id": "symlink-manifest", "name": "Symlink"}), encoding="utf-8")
        symlink_manifest_dir = skins_dir / "symlink-manifest"
        symlink_manifest_dir.mkdir()
        (symlink_manifest_dir / "bg.png").write_bytes(self.TINY_PNG)
        (symlink_manifest_dir / "skin.json").symlink_to(outside_manifest)

        try:
            with mock.patch.dict(os.environ, {skins_loader.SKINS_ENV_VAR: str(skins_dir)}):
                app = server.Application(
                    tmp,
                    {"host": "127.0.0.1", "port": 0, "default_view": "topic"},
                    "e" * 64,
                )
                httpd = server.PastureServer(("127.0.0.1", 0), app)
                port = httpd.server_address[1]
                t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
                t.start()
                try:
                    def req(method: str, path: str, headers: dict | None = None):
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                        try:
                            conn.request(method, path, headers=headers or {})
                            r = conn.getresponse()
                            return r.status, dict(r.getheaders()), r.read()
                        finally:
                            conn.close()

                    # /api/skins and /skins/* require Hub proxy verification & reject writes
                    self.assertEqual(req("GET", "/api/skins")[0], 403)
                    self.assertEqual(req("POST", "/api/skins")[0], 405)
                    # Direct loopback GET /skins/... without Hub proxy -> 403
                    self.assertEqual(req("GET", "/skins/starry-camp/bg.png")[0], 403)
                    # Even with X-Forwarded-Prefix, unverified direct loopback (trusted_hub=False) -> 403
                    with mock.patch("proxy_guard.trusted_hub", return_value=False):
                        self.assertEqual(
                            req(
                                "GET",
                                "/skins/starry-camp/bg.png",
                                {"X-Forwarded-Prefix": server.PREFIX, "Sec-Fetch-Site": "same-origin"},
                            )[0],
                            403,
                        )

                    hub_hdrs = {
                        "X-Collie-Pasture": "1",
                        "X-Forwarded-Prefix": server.PREFIX,
                        "Origin": f"http://127.0.0.1:{port}",
                    }
                    # Asset requests from <img> omit X-Collie-Pasture but still require Hub proxy + same-origin
                    asset_hub_hdrs = {
                        "X-Forwarded-Prefix": server.PREFIX,
                        "Sec-Fetch-Site": "same-origin",
                    }
                    with mock.patch("proxy_guard.trusted_hub", return_value=True):
                        st, _, body = req("GET", "/api/skins", hub_hdrs)
                        self.assertEqual(st, 200)
                        catalog = json.loads(body)
                        ids = [s["id"] for s in catalog["skins"]]
                        self.assertEqual(ids, ["pasture", "shanshui", "starry-camp"])

                        diy = next(s for s in catalog["skins"] if s["id"] == "starry-camp")
                        self.assertEqual(diy["source"], "external")
                        self.assertEqual(diy["backdrops"]["day"], "./skins/starry-camp/bg.png")
                        self.assertEqual(diy["backdrops"]["night"], "./skins/starry-camp/bg.png")
                        self.assertIsNone(diy["backdrops"]["fgMaskDay"])
                        self.assertEqual(diy["games"], {})
                        # CSS injection values stripped while safe --bg retained
                        self.assertEqual(diy["theme"]["light"], {"--bg": "#112233"})

                        # Cross-site Sec-Fetch-Site or untrusted Origin/Referer on /skins/* -> 403
                        self.assertEqual(
                            req(
                                "GET",
                                "/skins/starry-camp/bg.png",
                                {"X-Forwarded-Prefix": server.PREFIX, "Sec-Fetch-Site": "cross-site"},
                            )[0],
                            403,
                        )
                        self.assertEqual(
                            req(
                                "GET",
                                "/skins/starry-camp/bg.png",
                                {"X-Forwarded-Prefix": server.PREFIX, "Origin": "https://evil.example"},
                            )[0],
                            403,
                        )
                        self.assertEqual(
                            req(
                                "GET",
                                "/skins/starry-camp/bg.png",
                                {"X-Forwarded-Prefix": server.PREFIX, "Referer": "https://evil.example/page"},
                            )[0],
                            403,
                        )

                        # Valid Hub-proxied same-origin image asset served cleanly with ETag + 304 + CORP + strict CSP
                        st_img, hdr_img, raw_img = req("GET", "/skins/starry-camp/bg.png", asset_hub_hdrs)
                        self.assertEqual(st_img, 200)
                        self.assertEqual(hdr_img.get("Content-Type"), "image/png")
                        self.assertEqual(hdr_img.get("Cross-Origin-Resource-Policy"), "same-origin")
                        self.assertEqual(raw_img, self.TINY_PNG)
                        self.assertIn("script-src 'none'", hdr_img.get("Content-Security-Policy", ""))
                        etag = hdr_img.get("ETag")
                        self.assertTrue(etag)
                        st_304, hdr_304, _ = req(
                            "GET",
                            "/skins/starry-camp/bg.png",
                            {**asset_hub_hdrs, "If-None-Match": etag},
                        )
                        self.assertEqual(st_304, 304)
                        self.assertEqual(hdr_304.get("Cross-Origin-Resource-Policy"), "same-origin")

                        # Strict security checks: traversal, encoded separators, non-image extensions, symlink escape, shadowing, missing/escaped skin.json
                        self.assertEqual(req("GET", "/skins/starry-camp/../outside/secret.png", asset_hub_hdrs)[0], 400)
                        self.assertEqual(req("GET", "/skins/starry-camp/%2e%2e/outside/secret.png", asset_hub_hdrs)[0], 400)
                        self.assertEqual(req("GET", "/skins/starry-camp/a%2fb.png", asset_hub_hdrs)[0], 400)
                        self.assertEqual(req("GET", "/skins/starry-camp/a%5cb.png", asset_hub_hdrs)[0], 400)
                        self.assertEqual(req("GET", "/skins/starry-camp/skin.json", asset_hub_hdrs)[0], 403)
                        self.assertEqual(req("GET", "/skins/starry-camp/evil.js", asset_hub_hdrs)[0], 403)
                        self.assertEqual(req("GET", "/skins/starry-camp/escape.png", asset_hub_hdrs)[0], 404)
                        self.assertEqual(req("GET", "/skins/escaped-skin/bg.png", asset_hub_hdrs)[0], 404)
                        self.assertEqual(req("GET", "/skins/no-manifest/stray.png", asset_hub_hdrs)[0], 404)
                        self.assertEqual(req("GET", "/skins/symlink-manifest/bg.png", asset_hub_hdrs)[0], 404)
                        self.assertEqual(req("GET", "/skins/pasture/bg.png", asset_hub_hdrs)[0], 404)

                        # Hot discovery: drop a second skin pack AFTER server started -> immediately listed!
                        hot_dir = skins_dir / "hot-added"
                        hot_dir.mkdir()
                        (hot_dir / "day.png").write_bytes(self.TINY_PNG)
                        (hot_dir / "skin.json").write_text(
                            json.dumps({"id": "hot-added", "name": "热加载皮肤", "backdrops": {"day": "day.png"}}),
                            encoding="utf-8",
                        )
                        st_hot, _, body_hot = req("GET", "/api/skins", hub_hdrs)
                        self.assertEqual(st_hot, 200)
                        hot_ids = [s["id"] for s in json.loads(body_hot)["skins"]]
                        self.assertIn("hot-added", hot_ids)
                finally:
                    httpd.shutdown()
                    httpd.server_close()
                    t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_full_diy_external_skin_pack_with_cast_and_games_end_to_end(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-diy-full-"))
        skins_dir = tmp / "skins"
        pack_dir = skins_dir / "forest-folk"
        (pack_dir / "sprites").mkdir(parents=True)
        for rel in (
            "day.png",
            "night.png",
            "fg-day.png",
            "fg-night.png",
            "sprites/pet.png",
            "sprites/char-a.png",
            "sprites/char-b.png",
        ):
            (pack_dir / rel).write_bytes(self.TINY_PNG)

        (pack_dir / "skin.json").write_text(
            json.dumps(
                {
                    "schema_version": 1,
                    "id": "forest-folk",
                    "name": "森林童话",
                    "shortName": "森林",
                    "icon": "✿",
                    "author": "community",
                    "version": "1.0.0",
                    "description": "多角色三游戏兼容示例皮肤",
                    "swatch": ["#2f6f4e", "#6bb37e", "#f4c95d"],
                    "backdrops": {
                        "day": "day.png",
                        "night": "night.png",
                        "fgMaskDay": "fg-day.png",
                        "fgMaskNight": "fg-night.png",
                    },
                    "sprites": {"collie-sheet": "sprites/pet.png"},
                    "sheep": {
                        "sheetLayout": "bipedal-2x4",
                        "characters": [
                            {"id": "sprout", "name": "小芽", "sprite": "sprites/char-a.png", "role": "agile"},
                            {"id": "acorn", "name": "橡果", "sprite": "sprites/char-b.png", "role": "nap"},
                        ],
                    },
                    "games": {
                        "herding": {
                            "supported": True,
                            "title": "森林赶羊",
                            "shortTitle": "森林赶羊",
                            "goalLabel": "树屋大门",
                            "showCharacterTags": True,
                            "prefixCharacterName": True,
                        },
                        "leapfrog": {"supported": True, "title": "林间跳羊"},
                        "counting": {
                            "supported": True,
                            "title": "林间数羊眼力王",
                            "decoyLabel": "淘气狐狸",
                            "decoySprite": "pet",
                            "decoyAccessory": "disguise",
                            "revealTemplate": "真羊 {trueCount} 只，另混入 {decoyCount} 只{decoyLabel}！",
                        },
                    },
                }
            ),
            encoding="utf-8",
        )

        try:
            app = server.Application(
                tmp,
                {"host": "127.0.0.1", "port": 0, "default_view": "topic"},
                "f" * 64,
                skins_dir=skins_dir,
            )
            httpd = server.PastureServer(("127.0.0.1", 0), app)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            try:
                def req(method: str, path: str, headers: dict | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        conn.request(method, path, headers=headers or {})
                        r = conn.getresponse()
                        return r.status, dict(r.getheaders()), r.read()
                    finally:
                        conn.close()

                hub_hdrs = {
                    "X-Collie-Pasture": "1",
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Origin": f"http://127.0.0.1:{port}",
                }
                asset_hub_hdrs = {
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Sec-Fetch-Site": "same-origin",
                }
                with mock.patch("proxy_guard.trusted_hub", return_value=True):
                    st, _, body = req("GET", "/api/skins", hub_hdrs)
                    self.assertEqual(st, 200)
                    catalog = json.loads(body)
                    pack = next((s for s in catalog["skins"] if s["id"] == "forest-folk"), None)
                    self.assertIsNotNone(pack)
                    self.assertEqual(pack["source"], "external")
                    self.assertEqual(len(pack["sheep"]["characters"]), 2)
                    self.assertTrue(pack["games"]["herding"]["supported"])
                    self.assertTrue(pack["games"]["leapfrog"]["supported"])
                    self.assertTrue(pack["games"]["counting"]["supported"])
                    self.assertEqual(pack["games"]["counting"]["decoyAccessory"], "disguise")
                    self.assertEqual(pack["games"]["counting"]["decoySprite"], "pet")
                    self.assertIn("{decoyLabel}", pack["games"]["counting"]["revealTemplate"])

                    for rel_url in (*pack["backdrops"].values(), *pack["sprites"].values()):
                        if not rel_url:
                            continue
                        self.assertTrue(rel_url.startswith("./skins/forest-folk/"))
                        st_a, hdr_a, raw_a = req("GET", rel_url[1:], asset_hub_hdrs)
                        self.assertEqual(st_a, 200, f"External skin asset {rel_url} returned {st_a}")
                        self.assertEqual(hdr_a.get("Cross-Origin-Resource-Policy"), "same-origin")
                        self.assertEqual(raw_a, self.TINY_PNG)
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_external_asset_cache_lru_max_bytes_and_size_recheck(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-cache-test-"))
        try:
            f1 = tmp / "a.png"
            f2 = tmp / "b.png"
            f3 = tmp / "c.png"
            f1.write_bytes(b"A" * 60)
            f2.write_bytes(b"B" * 60)
            f3.write_bytes(b"C" * 60)

            cache = server._ExternalAssetCache(max_entries=10, max_bytes=120)
            cache.get(f1)
            cache.get(f2)
            self.assertEqual(cache._total_bytes, 120)
            # Touch f1 so f2 becomes least recently used
            cache.get(f1)
            cache.get(f3)
            self.assertLessEqual(cache._total_bytes, 120)
            self.assertIn(str(f1), cache._entries)
            self.assertIn(str(f3), cache._entries)
            self.assertNotIn(str(f2), cache._entries)

            # Re-check MAX_ASSET_BYTES on read rejects oversized files cleanly
            with mock.patch.object(skins_loader, "MAX_ASSET_BYTES", 32):
                with self.assertRaises(OSError):
                    cache.get(f1)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_pet_variants_manifest_sanitization_and_security(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-variants-test-"))
        try:
            sdir = tmp / "hero-skin"
            (sdir / "sprites").mkdir(parents=True)
            png_bytes = b"\x89PNG\r\n\x1a\n" + b"0" * 64
            (sdir / "bg.png").write_bytes(png_bytes)
            (sdir / "sprites" / "hero-a.png").write_bytes(png_bytes)
            (sdir / "sprites" / "hero-b.png").write_bytes(png_bytes)
            (sdir / "sprites" / "hero-b-icon.png").write_bytes(png_bytes)
            (sdir / "sprites" / "hero-a-jump.png").write_bytes(png_bytes)
            manifest = {
                "schema_version": 1,
                "id": "hero-skin",
                "name": "英雄测试皮肤",
                "backdrops": {"day": "bg.png"},
                "pet": {
                    "sheetLayout": "single",
                    "sprite": "sprites/hero-a.png",
                    "baseHeight": 140,
                    "variants": [
                        {
                            "id": "ranger",
                            "name": "巡林客",
                            "icon": "⚔",
                            "sprite": "sprites/hero-a.png",
                            "jumpSprite": "sprites/hero-a-jump.png",
                            "playerLabel": "林间巡林客",
                            "actionCallout": "循风前行！",
                            "jumpCallouts": ["林间跃步！", "疾风步！"],
                            "tumbleCallouts": ["踩到松果了…"],
                        },
                        {
                            "id": "fox",
                            "name": "赤狐",
                            "icon": "sprites/hero-b-icon.png",
                            "sprite": "sprites/hero-b.png",
                        },
                        {
                            "id": "evil-escape",
                            "name": "越界",
                            "sprite": "../../etc/passwd.png",
                        },
                        {
                            "id": "ranger",
                            "name": "重复ID应忽略",
                            "sprite": "sprites/hero-b.png",
                        },
                        {
                            "id": "missing-file",
                            "name": "缺失文件",
                            "sprite": "sprites/does-not-exist.png",
                        },
                    ],
                },
            }
            (sdir / "skin.json").write_text(json.dumps(manifest), encoding="utf-8")

            loaded = skins_loader.load_external_skin_manifest(tmp, "hero-skin")
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded["pet"]["sprite"], "./skins/hero-skin/sprites/hero-a.png")
            variants = loaded["pet"].get("variants")
            self.assertIsInstance(variants, list)
            self.assertEqual([v["id"] for v in variants], ["ranger", "fox"])
            self.assertEqual(variants[0]["icon"], "⚔")
            self.assertEqual(variants[0]["iconType"], "text")
            self.assertEqual(variants[0]["jumpSprite"], "./skins/hero-skin/sprites/hero-a-jump.png")
            self.assertEqual(variants[0]["playerLabel"], "林间巡林客")
            self.assertEqual(variants[0]["actionCallout"], "循风前行！")
            self.assertEqual(variants[0]["jumpCallouts"], ["林间跃步！", "疾风步！"])
            self.assertEqual(variants[1]["icon"], "./skins/hero-skin/sprites/hero-b-icon.png")
            self.assertEqual(variants[1]["iconType"], "image")

            # Skins without pet.variants should omit the key cleanly (100% backward compatible)
            plain_dir = tmp / "plain-skin"
            plain_dir.mkdir()
            (plain_dir / "bg.png").write_bytes(png_bytes)
            (plain_dir / "skin.json").write_text(
                json.dumps({"id": "plain-skin", "name": "普通皮肤", "backdrops": {"day": "bg.png"}}),
                encoding="utf-8",
            )
            plain_loaded = skins_loader.load_external_skin_manifest(tmp, "plain-skin")
            self.assertIsNotNone(plain_loaded)
            self.assertNotIn("variants", plain_loaded["pet"])
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_large_sheep_characters_cast_and_variants_alias(self) -> None:
        self.assertGreaterEqual(skins_loader.MAX_CHARACTERS, 64)
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-large-cast-test-"))
        try:
            # 1. 48-character skin using sheep.characters should load all 48 without truncation
            sdir = tmp / "big-cast"
            (sdir / "sprites").mkdir(parents=True)
            (sdir / "bg.png").write_bytes(self.TINY_PNG)
            chars = []
            for i in range(48):
                fname = f"char-{i:02d}.png"
                (sdir / "sprites" / fname).write_bytes(self.TINY_PNG)
                chars.append({
                    "id": f"char-{i:02d}",
                    "name": f"角色{i:02d}",
                    "sprite": f"sprites/{fname}",
                })
            (sdir / "skin.json").write_text(
                json.dumps({
                    "schema_version": 1,
                    "id": "big-cast",
                    "name": "大角色池皮肤",
                    "backdrops": {"day": "bg.png"},
                    "sheep": {"sheetLayout": "single", "characters": chars},
                }),
                encoding="utf-8",
            )
            loaded = skins_loader.load_external_skin_manifest(tmp, "big-cast")
            self.assertIsNotNone(loaded)
            self.assertEqual(len(loaded["sheep"]["characters"]), 48)
            self.assertEqual(loaded["sheep"]["characters"][0]["id"], "char-00")
            self.assertEqual(loaded["sheep"]["characters"][47]["id"], "char-47")
            self.assertEqual(loaded["sprites"]["sheep-char-47"], "./skins/big-cast/sprites/char-47.png")

            # 2. 36-character skin using sheep.variants alias normalizes cleanly into sheep.characters
            vdir = tmp / "variants-alias"
            (vdir / "sprites").mkdir(parents=True)
            (vdir / "bg.png").write_bytes(self.TINY_PNG)
            variants = []
            for i in range(36):
                fname = f"var-{i:02d}.png"
                (vdir / "sprites" / fname).write_bytes(self.TINY_PNG)
                variants.append({
                    "id": f"var-{i:02d}",
                    "name": f"变体{i:02d}",
                    "sprite": f"sprites/{fname}",
                })
            (vdir / "skin.json").write_text(
                json.dumps({
                    "schema_version": 1,
                    "id": "variants-alias",
                    "name": "变体别名皮肤",
                    "backdrops": {"day": "bg.png"},
                    "sheep": {"sheetLayout": "single", "variants": variants},
                }),
                encoding="utf-8",
            )
            vloaded = skins_loader.load_external_skin_manifest(tmp, "variants-alias")
            self.assertIsNotNone(vloaded)
            self.assertEqual(len(vloaded["sheep"]["characters"]), 36)
            self.assertEqual(vloaded["sheep"]["characters"][35]["id"], "var-35")
            self.assertEqual(vloaded["sprites"]["sheep-var-35"], "./skins/variants-alias/sprites/var-35.png")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_skin_audio_manifest_whitelist_and_security(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-audio-skin-test-"))
        skins_dir = tmp / "skins"
        outside_dir = tmp / "outside"
        skins_dir.mkdir()
        outside_dir.mkdir()
        try:
            outside_mp3 = outside_dir / "secret.mp3"
            outside_mp3.write_bytes(b"ID3" + b"\x00" * 32)

            sdir = skins_dir / "sound-pack"
            (sdir / "audio").mkdir(parents=True)
            (sdir / "bg.png").write_bytes(self.TINY_PNG)
            (sdir / "audio" / "hero.mp3").write_bytes(b"ID3" + b"\x11" * 40)
            (sdir / "audio" / "sheep.wav").write_bytes(b"RIFF" + b"\x22" * 40)
            (sdir / "audio" / "jump.ogg").write_bytes(b"OggS" + b"\x33" * 40)
            (sdir / "audio" / "score.m4a").write_bytes(b"\x00\x00\x00\x18ftypM4A " + b"\x44" * 32)
            (sdir / "audio" / "bad.flac").write_bytes(b"fLaC" + b"\x55" * 32)
            (sdir / "audio" / "evil.js").write_text("alert(1)", encoding="utf-8")
            (sdir / "audio" / "escape.mp3").symlink_to(outside_mp3)

            manifest = {
                "schema_version": 1,
                "id": "sound-pack",
                "name": "音效测试皮肤",
                "backdrops": {"day": "bg.png", "night": "audio/hero.mp3"},
                "audio": {
                    "preset": "arcade8bit",
                    "files": {
                        "hero": "audio/hero.mp3",
                        "sheep": "audio/sheep.wav",
                        "jump": "audio/jump.ogg",
                        "score": "audio/score.m4a",
                        "tumble": "../outside/secret.mp3",
                        "alert": "audio/escape.mp3",
                        "whistle": "bg.png",
                        "unknown_event": "audio/hero.mp3",
                    },
                },
            }
            (sdir / "skin.json").write_text(json.dumps(manifest), encoding="utf-8")

            # Legacy skin without audio & skin with unknown preset + invalid files
            legacy_dir = skins_dir / "legacy-no-audio"
            legacy_dir.mkdir()
            (legacy_dir / "bg.png").write_bytes(self.TINY_PNG)
            (legacy_dir / "skin.json").write_text(
                json.dumps({"id": "legacy-no-audio", "name": "旧皮肤", "backdrops": {"day": "bg.png"}}),
                encoding="utf-8",
            )

            bad_preset_dir = skins_dir / "bad-preset"
            bad_preset_dir.mkdir()
            (bad_preset_dir / "bg.png").write_bytes(self.TINY_PNG)
            (bad_preset_dir / "skin.json").write_text(
                json.dumps({
                    "id": "bad-preset",
                    "name": "未知预设皮肤",
                    "backdrops": {"day": "bg.png"},
                    "audio": {"preset": "nonexistent-preset", "files": {"hero": "missing.mp3"}},
                }),
                encoding="utf-8",
            )

            # Verify all 5 presets are accepted by skins_loader
            for idx, preset_name in enumerate(("shanshui", "arcade8bit", "xianxia", "moba", "cartoon")):
                pdir = skins_dir / f"preset-{idx}"
                pdir.mkdir()
                (pdir / "bg.png").write_bytes(self.TINY_PNG)
                (pdir / "skin.json").write_text(
                    json.dumps({
                        "id": f"preset-{idx}",
                        "name": f"Preset {preset_name}",
                        "backdrops": {"day": "bg.png"},
                        "audio": {"preset": preset_name},
                    }),
                    encoding="utf-8",
                )
                loaded_p = skins_loader.load_external_skin_manifest(skins_dir, f"preset-{idx}")
                self.assertIsNotNone(loaded_p)
                self.assertEqual(loaded_p["audio"], {"preset": preset_name})

            app = server.Application(
                tmp,
                {"host": "127.0.0.1", "port": 0, "default_view": "topic"},
                "c" * 64,
                skins_dir=skins_dir,
            )
            httpd = server.PastureServer(("127.0.0.1", 0), app)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            try:
                def req(method: str, path: str, headers: dict | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        conn.request(method, path, headers=headers or {})
                        r = conn.getresponse()
                        return r.status, dict(r.getheaders()), r.read()
                    finally:
                        conn.close()

                hub_hdrs = {
                    "X-Collie-Pasture": "1",
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Origin": f"http://127.0.0.1:{port}",
                }
                asset_hdrs = {
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Sec-Fetch-Site": "same-origin",
                }
                with mock.patch("proxy_guard.trusted_hub", return_value=True):
                    st, _, body = req("GET", "/api/skins", hub_hdrs)
                    self.assertEqual(st, 200)
                    catalog = json.loads(body)
                    by_id = {s["id"]: s for s in catalog["skins"]}

                    # Built-in shanshui has shanshui preset & 5 ink-wash pet.variants; pasture has no audio override
                    self.assertEqual(by_id["shanshui"].get("audio"), {"preset": "shanshui"})
                    ss_variants = by_id["shanshui"].get("pet", {}).get("variants", [])
                    self.assertEqual(
                        [v["id"] for v in ss_variants],
                        ["collie", "crane", "swordsman", "angler", "panda"],
                    )
                    self.assertEqual(ss_variants[0]["sheetLayout"], "sheet-2x4")
                    for v in ss_variants[1:]:
                        self.assertEqual(v["sheetLayout"], "single")
                        self.assertTrue(v["sprite"].startswith("./assets/skins/shanshui/sprites/pet-"))
                    self.assertNotIn("audio", by_id["pasture"])

                    # Legacy & invalid-preset skins omit audio cleanly
                    self.assertNotIn("audio", by_id["legacy-no-audio"])
                    self.assertNotIn("audio", by_id["bad-preset"])

                    # sound-pack sanitizes valid files & strips traversal/symlink/image-in-audio/unknown-event
                    sp = by_id["sound-pack"]
                    # Image field backdrops.night pointing to .mp3 must be rejected (falls back to day)
                    self.assertEqual(sp["backdrops"]["night"], "./skins/sound-pack/bg.png")
                    self.assertEqual(sp["audio"]["preset"], "arcade8bit")
                    self.assertEqual(
                        sp["audio"]["files"],
                        {
                            "hero": "./skins/sound-pack/audio/hero.mp3",
                            "sheep": "./skins/sound-pack/audio/sheep.wav",
                            "jump": "./skins/sound-pack/audio/jump.ogg",
                            "score": "./skins/sound-pack/audio/score.m4a",
                        },
                    )

                    # Serve all 4 allowed audio extensions with strict headers + ETag 304
                    expected_mimes = {
                        "/skins/sound-pack/audio/hero.mp3": "audio/mpeg",
                        "/skins/sound-pack/audio/sheep.wav": "audio/wav",
                        "/skins/sound-pack/audio/jump.ogg": "audio/ogg",
                        "/skins/sound-pack/audio/score.m4a": "audio/mp4",
                    }
                    for path_a, expected_mime in expected_mimes.items():
                        st_a, hdr_a, raw_a = req("GET", path_a, asset_hdrs)
                        self.assertEqual(st_a, 200, f"GET {path_a} returned {st_a}")
                        self.assertEqual(hdr_a.get("Content-Type"), expected_mime)
                        self.assertEqual(hdr_a.get("Cross-Origin-Resource-Policy"), "same-origin")
                        self.assertEqual(hdr_a.get("X-Content-Type-Options"), "nosniff")
                        self.assertIn("script-src 'none'", hdr_a.get("Content-Security-Policy", ""))
                        self.assertIn("media-src 'self'", hdr_a.get("Content-Security-Policy", ""))
                        self.assertGreater(len(raw_a), 10)
                        etag_a = hdr_a.get("ETag")
                        self.assertTrue(etag_a)
                        st_304, _, _ = req("GET", path_a, {**asset_hdrs, "If-None-Match": etag_a})
                        self.assertEqual(st_304, 304)

                    # Security blocks: non-whitelisted extension, symlink escape, traversal, cross-site, no hub proxy, oversize
                    self.assertEqual(req("GET", "/skins/sound-pack/audio/bad.flac", asset_hdrs)[0], 403)
                    self.assertEqual(req("GET", "/skins/sound-pack/audio/evil.js", asset_hdrs)[0], 403)
                    self.assertEqual(req("GET", "/skins/sound-pack/skin.json", asset_hdrs)[0], 403)
                    self.assertEqual(req("GET", "/skins/sound-pack/audio/escape.mp3", asset_hdrs)[0], 404)
                    self.assertEqual(req("GET", "/skins/sound-pack/audio/../../outside/secret.mp3", asset_hdrs)[0], 400)
                    self.assertEqual(
                        req("GET", "/skins/sound-pack/audio/hero.mp3", {"X-Forwarded-Prefix": server.PREFIX, "Sec-Fetch-Site": "cross-site"})[0],
                        403,
                    )
                    self.assertEqual(req("GET", "/skins/sound-pack/audio/hero.mp3", {"Sec-Fetch-Site": "same-origin"})[0], 403)

                    with mock.patch.object(skins_loader, "MAX_ASSET_BYTES", 16):
                        self.assertEqual(req("GET", "/skins/sound-pack/audio/hero.mp3", asset_hdrs)[0], 404)
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_skin_audio_bgm_manifest_validation_sandbox_and_defaults(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-bgm-"))
        try:
            skins_dir = tmp / "skins"
            skins_dir.mkdir()
            outside = tmp / "outside"
            outside.mkdir()
            secret_bgm = outside / "secret-bgm.mp3"
            secret_bgm.write_bytes(b"ID3" + b"\x00" * 64)

            # 1. Valid BGM with explicit bgmVolume + all 4 extensions
            for ext, vol_in, vol_expected in (
                (".mp3", 0.35, 0.35),
                (".wav", None, 0.20),
                (".ogg", 0.01, 0.05),
                (".m4a", 0.95, 0.50),
            ):
                sid = f"bgm-{ext[1:]}"
                sdir = skins_dir / sid
                (sdir / "audio").mkdir(parents=True)
                (sdir / "bg.png").write_bytes(self.TINY_PNG)
                (sdir / "audio" / f"theme{ext}").write_bytes(b"RIFF" + b"\x00" * 64)
                audio_cfg: dict = {"bgm": f"audio/theme{ext}"}
                if vol_in is not None:
                    audio_cfg["bgmVolume"] = vol_in
                (sdir / "skin.json").write_text(
                    json.dumps({
                        "id": sid,
                        "name": f"BGM {ext}",
                        "backdrops": {"day": "bg.png"},
                        "audio": audio_cfg,
                    }),
                    encoding="utf-8",
                )
                loaded = skins_loader.load_external_skin_manifest(skins_dir, sid)
                self.assertIsNotNone(loaded)
                self.assertEqual(
                    loaded["audio"],
                    {
                        "bgm": f"./skins/{sid}/audio/theme{ext}",
                        "bgmPlaylist": [{"src": f"./skins/{sid}/audio/theme{ext}", "title": ""}],
                        "bgmVolume": vol_expected,
                    },
                )

            # 2. Invalid bgmVolume types (bool / string / list) fall back to 0.20
            bad_vol_dir = skins_dir / "bgm-bad-vol"
            (bad_vol_dir / "audio").mkdir(parents=True)
            (bad_vol_dir / "bg.png").write_bytes(self.TINY_PNG)
            (bad_vol_dir / "audio" / "bgm.mp3").write_bytes(b"ID3" + b"\x00" * 32)
            for bad_v in (True, "0.3", []):
                (bad_vol_dir / "skin.json").write_text(
                    json.dumps({
                        "id": "bgm-bad-vol",
                        "name": "Bad Vol",
                        "backdrops": {"day": "bg.png"},
                        "audio": {"bgm": "audio/bgm.mp3", "bgmVolume": bad_v},
                    }),
                    encoding="utf-8",
                )
                loaded_bv = skins_loader.load_external_skin_manifest(skins_dir, "bgm-bad-vol")
                self.assertIsNotNone(loaded_bv)
                self.assertEqual(loaded_bv["audio"]["bgmVolume"], 0.20)

            # 3. Security blocks: traversal, absolute path, symlink escape, non-audio ext, missing file
            sec_dir = skins_dir / "bgm-sec"
            (sec_dir / "audio").mkdir(parents=True)
            (sec_dir / "bg.png").write_bytes(self.TINY_PNG)
            (sec_dir / "audio" / "bad.flac").write_bytes(b"fLaC" + b"\x00" * 32)
            (sec_dir / "audio" / "pic.png").write_bytes(self.TINY_PNG)
            (sec_dir / "audio" / "escape.mp3").symlink_to(secret_bgm)
            for bad_bgm in (
                "../outside/secret-bgm.mp3",
                "/etc/passwd.mp3",
                "audio/escape.mp3",
                "audio/bad.flac",
                "audio/pic.png",
                "audio/missing.mp3",
            ):
                (sec_dir / "skin.json").write_text(
                    json.dumps({
                        "id": "bgm-sec",
                        "name": "Sec BGM",
                        "backdrops": {"day": "bg.png"},
                        "audio": {"bgm": bad_bgm, "bgmVolume": 0.3},
                    }),
                    encoding="utf-8",
                )
                loaded_sec = skins_loader.load_external_skin_manifest(skins_dir, "bgm-sec")
                self.assertIsNotNone(loaded_sec)
                self.assertNotIn("audio", loaded_sec, f"bad bgm {bad_bgm!r} must be stripped")

            # 4. End-to-end HTTP serve of BGM asset via /skins/<id>/audio/theme.mp3
            app = server.Application(
                tmp,
                {"host": "127.0.0.1", "port": 0, "default_view": "topic"},
                "d" * 64,
                skins_dir=skins_dir,
            )
            httpd = server.PastureServer(("127.0.0.1", 0), app)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
            t.start()
            try:
                def req(method: str, path: str, headers: dict | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                    try:
                        conn.request(method, path, headers=headers or {})
                        r = conn.getresponse()
                        return r.status, dict(r.getheaders()), r.read()
                    finally:
                        conn.close()

                asset_hdrs = {
                    "X-Forwarded-Prefix": server.PREFIX,
                    "Sec-Fetch-Site": "same-origin",
                }
                with mock.patch("proxy_guard.trusted_hub", return_value=True):
                    st, hdrs, raw = req("GET", "/skins/bgm-mp3/audio/theme.mp3", asset_hdrs)
                    self.assertEqual(st, 200)
                    self.assertEqual(hdrs.get("Content-Type"), "audio/mpeg")
                    self.assertEqual(hdrs.get("Cross-Origin-Resource-Policy"), "same-origin")
                    self.assertEqual(hdrs.get("X-Content-Type-Options"), "nosniff")
                    self.assertGreater(len(raw), 10)
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_skin_audio_bgm_playlist_array_objects_merge_dedup_security_and_cap(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-bgm-pl-"))
        try:
            skins_dir = tmp / "skins"
            skins_dir.mkdir()
            outside = tmp / "outside"
            outside.mkdir()
            secret_bgm = outside / "secret.mp3"
            secret_bgm.write_bytes(b"ID3" + b"\x00" * 64)

            # 1. Mixed bgm + bgmList with string/object items, dedup + title upgrade, title sanitization, and security filtering
            sid = "bgm-mixed"
            sdir = skins_dir / sid
            (sdir / "audio").mkdir(parents=True)
            (sdir / "bg.png").write_bytes(self.TINY_PNG)
            for fname in ("t1.mp3", "t2.ogg", "t3.wav", "t4.m4a", "bad.flac"):
                (sdir / "audio" / fname).write_bytes(b"RIFF" + b"\x00" * 32)
            (sdir / "audio" / "escape.mp3").symlink_to(secret_bgm)

            long_title = "A" * 80
            (sdir / "skin.json").write_text(
                json.dumps({
                    "id": sid,
                    "name": "Mixed Playlist",
                    "backdrops": {"day": "bg.png"},
                    "audio": {
                        "preset": "arcade8bit",
                        "bgm": "audio/t1.mp3",
                        "bgmList": [
                            {"src": "audio/t1.mp3", "title": "  Ground\x00Stage\nBGM  "},
                            "audio/t2.ogg",
                            {"src": "audio/t3.wav", "title": long_title},
                            {"src": "audio/t2.ogg", "title": "Second Stage"},
                            "../outside/secret.mp3",
                            "/etc/passwd.mp3",
                            "audio/escape.mp3",
                            "audio/bad.flac",
                            "audio/missing.mp3",
                            12345,
                            {"src": "audio/t4.m4a", "title": "Castle Theme"},
                        ],
                        "bgmVolume": 0.25,
                    },
                }),
                encoding="utf-8",
            )
            loaded = skins_loader.load_external_skin_manifest(skins_dir, sid)
            self.assertIsNotNone(loaded)
            audio = loaded["audio"]
            self.assertEqual(audio["preset"], "arcade8bit")
            self.assertEqual(audio["bgm"], f"./skins/{sid}/audio/t1.mp3")
            self.assertEqual(audio["bgmVolume"], 0.25)
            self.assertEqual(
                audio["bgmPlaylist"],
                [
                    {"src": f"./skins/{sid}/audio/t1.mp3", "title": "Ground Stage BGM"},
                    {"src": f"./skins/{sid}/audio/t2.ogg", "title": "Second Stage"},
                    {"src": f"./skins/{sid}/audio/t3.wav", "title": "A" * 64},
                    {"src": f"./skins/{sid}/audio/t4.m4a", "title": "Castle Theme"},
                ],
            )

            # 2. audio.bgm as array directly (strings + objects)
            arr_id = "bgm-array"
            arr_dir = skins_dir / arr_id
            (arr_dir / "audio").mkdir(parents=True)
            (arr_dir / "bg.png").write_bytes(self.TINY_PNG)
            (arr_dir / "audio" / "a.mp3").write_bytes(b"ID3" + b"\x00" * 32)
            (arr_dir / "audio" / "b.mp3").write_bytes(b"ID3" + b"\x00" * 32)
            (arr_dir / "skin.json").write_text(
                json.dumps({
                    "id": arr_id,
                    "name": "Array BGM",
                    "backdrops": {"day": "bg.png"},
                    "audio": {
                        "bgm": [
                            {"src": "audio/a.mp3", "title": "Alpha"},
                            "audio/b.mp3",
                        ],
                    },
                }),
                encoding="utf-8",
            )
            loaded_arr = skins_loader.load_external_skin_manifest(skins_dir, arr_id)
            self.assertIsNotNone(loaded_arr)
            self.assertEqual(loaded_arr["audio"]["bgm"], f"./skins/{arr_id}/audio/a.mp3")
            self.assertEqual(
                loaded_arr["audio"]["bgmPlaylist"],
                [
                    {"src": f"./skins/{arr_id}/audio/a.mp3", "title": "Alpha"},
                    {"src": f"./skins/{arr_id}/audio/b.mp3", "title": ""},
                ],
            )

            # 3. Playlist cap at MAX_BGM_PLAYLIST_ITEMS (20)
            cap_id = "bgm-cap"
            cap_dir = skins_dir / cap_id
            (cap_dir / "audio").mkdir(parents=True)
            (cap_dir / "bg.png").write_bytes(self.TINY_PNG)
            tracks = []
            for i in range(25):
                fn = f"track-{i:02d}.mp3"
                (cap_dir / "audio" / fn).write_bytes(b"ID3" + b"\x00" * 16)
                tracks.append({"src": f"audio/{fn}", "title": f"Track {i + 1}"})
            (cap_dir / "skin.json").write_text(
                json.dumps({
                    "id": cap_id,
                    "name": "Cap BGM",
                    "backdrops": {"day": "bg.png"},
                    "audio": {"bgmList": tracks},
                }),
                encoding="utf-8",
            )
            loaded_cap = skins_loader.load_external_skin_manifest(skins_dir, cap_id)
            self.assertIsNotNone(loaded_cap)
            self.assertEqual(len(loaded_cap["audio"]["bgmPlaylist"]), 20)
            self.assertEqual(loaded_cap["audio"]["bgm"], f"./skins/{cap_id}/audio/track-00.mp3")
            self.assertEqual(loaded_cap["audio"]["bgmPlaylist"][-1]["title"], "Track 20")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_audio_score_combo_validation_cap_and_compat(self):
        tmp = Path(tempfile.mkdtemp(prefix="pasture-score-combo-"))
        try:
            skins_dir = tmp / "skins"
            outside_file = tmp / "outside.mp3"
            outside_file.write_bytes(b"ID3" + b"\x00" * 32)

            # 1. Valid multi-ext scoreCombo + security rejections (traversal, bad ext, symlink escape, missing, non-str)
            sid = "arcade-combo"
            sdir = skins_dir / sid
            (sdir / "audio").mkdir(parents=True)
            (sdir / "bg.png").write_bytes(self.TINY_PNG)
            (sdir / "audio" / "combo-1.mp3").write_bytes(b"ID3" + b"\x00" * 24)
            (sdir / "audio" / "combo-2.wav").write_bytes(b"RIFF" + b"\x00" * 24)
            (sdir / "audio" / "combo-3.ogg").write_bytes(b"OggS" + b"\x00" * 24)
            (sdir / "audio" / "combo-4.m4a").write_bytes(b"\x00\x00\x00\x18ftypM4A " + b"\x00" * 16)
            (sdir / "audio" / "evil.js").write_text("alert(1)", encoding="utf-8")
            (sdir / "audio" / "escape.mp3").symlink_to(outside_file)
            (sdir / "skin.json").write_text(
                json.dumps({
                    "id": sid,
                    "name": "Arcade Combo",
                    "backdrops": {"day": "bg.png"},
                    "audio": {
                        "scoreCombo": [
                            "audio/combo-1.mp3",
                            "audio/evil.js",
                            "../outside.mp3",
                            "audio/escape.mp3",
                            "audio/missing.mp3",
                            123,
                            "audio/combo-2.wav",
                            "./audio/combo-3.ogg",
                            "audio/combo-4.m4a",
                        ],
                    },
                }),
                encoding="utf-8",
            )
            loaded = skins_loader.load_external_skin_manifest(skins_dir, sid)
            self.assertIsNotNone(loaded)
            self.assertEqual(
                loaded["audio"]["scoreCombo"],
                [
                    f"./skins/{sid}/audio/combo-1.mp3",
                    f"./skins/{sid}/audio/combo-2.wav",
                    f"./skins/{sid}/audio/combo-3.ogg",
                    f"./skins/{sid}/audio/combo-4.m4a",
                ],
            )

            # 2. Cap at MAX_SCORE_COMBO_ITEMS (12)
            cap_id = "combo-cap"
            cap_dir = skins_dir / cap_id
            (cap_dir / "audio").mkdir(parents=True)
            (cap_dir / "bg.png").write_bytes(self.TINY_PNG)
            combo_paths = []
            for i in range(15):
                fn = f"tier-{i + 1:02d}.mp3"
                (cap_dir / "audio" / fn).write_bytes(b"ID3" + b"\x00" * 16)
                combo_paths.append(f"audio/{fn}")
            (cap_dir / "skin.json").write_text(
                json.dumps({
                    "id": cap_id,
                    "name": "Combo Cap",
                    "backdrops": {"day": "bg.png"},
                    "audio": {"scoreCombo": combo_paths},
                }),
                encoding="utf-8",
            )
            loaded_cap = skins_loader.load_external_skin_manifest(skins_dir, cap_id)
            self.assertIsNotNone(loaded_cap)
            self.assertEqual(len(loaded_cap["audio"]["scoreCombo"]), skins_loader.MAX_SCORE_COMBO_ITEMS)
            self.assertEqual(loaded_cap["audio"]["scoreCombo"][0], f"./skins/{cap_id}/audio/tier-01.mp3")
            self.assertEqual(loaded_cap["audio"]["scoreCombo"][-1], f"./skins/{cap_id}/audio/tier-12.mp3")

            # 3. Backward compatibility: skin without scoreCombo omits scoreCombo
            plain_id = "plain-audio"
            plain_dir = skins_dir / plain_id
            (plain_dir / "audio").mkdir(parents=True)
            (plain_dir / "bg.png").write_bytes(self.TINY_PNG)
            (plain_dir / "audio" / "score.mp3").write_bytes(b"ID3" + b"\x00" * 16)
            (plain_dir / "skin.json").write_text(
                json.dumps({
                    "id": plain_id,
                    "name": "Plain Audio",
                    "backdrops": {"day": "bg.png"},
                    "audio": {"preset": "moba", "files": {"score": "audio/score.mp3"}},
                }),
                encoding="utf-8",
            )
            loaded_plain = skins_loader.load_external_skin_manifest(skins_dir, plain_id)
            self.assertIsNotNone(loaded_plain)
            self.assertNotIn("scoreCombo", loaded_plain["audio"])
            self.assertEqual(loaded_plain["audio"]["files"]["score"], f"./skins/{plain_id}/audio/score.mp3")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_external_skin_audio_http_byte_range_support(self) -> None:
        tmp = Path(tempfile.mkdtemp(prefix="collie-pasture-audio-range-"))
        skins_dir = tmp / "skins"
        skin_id = "range-audio-skin"
        skin_dir = skins_dir / skin_id
        (skin_dir / "audio").mkdir(parents=True)
        (skin_dir / "bg.png").write_bytes(self.TINY_PNG)
        audio_bytes = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"  # 36 bytes
        (skin_dir / "audio" / "bgm.mp3").write_bytes(audio_bytes)
        (skin_dir / "skin.json").write_text(
            json.dumps({
                "schema_version": 1,
                "id": skin_id,
                "name": "Range Audio Skin",
                "backdrops": {"day": "bg.png"},
                "audio": {"bgm": "audio/bgm.mp3"},
            }),
            encoding="utf-8",
        )

        try:
            with mock.patch.dict(os.environ, {skins_loader.SKINS_ENV_VAR: str(skins_dir)}):
                app = server.Application(
                    tmp,
                    {"host": "127.0.0.1", "port": 0, "default_view": "topic"},
                    "f" * 64,
                )
                httpd = server.PastureServer(("127.0.0.1", 0), app)
                port = httpd.server_address[1]
                t = threading.Thread(target=httpd.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
                t.start()
                try:
                    def req(method: str, path: str, headers: dict | None = None):
                        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
                        try:
                            conn.request(method, path, headers=headers or {})
                            r = conn.getresponse()
                            return r.status, {k.lower(): v for k, v in r.getheaders()}, r.read()
                        finally:
                            conn.close()

                    asset_hdrs = {
                        "X-Forwarded-Prefix": server.PREFIX,
                        "Sec-Fetch-Site": "same-origin",
                    }
                    with mock.patch("proxy_guard.trusted_hub", return_value=True):
                        # 1. Full 200 on audio/* includes Accept-Ranges: bytes
                        st, hdrs, body = req("GET", f"/skins/{skin_id}/audio/bgm.mp3", asset_hdrs)
                        self.assertEqual(st, 200)
                        self.assertEqual(hdrs.get("accept-ranges"), "bytes")
                        self.assertEqual(body, audio_bytes)
                        etag = hdrs.get("etag")
                        self.assertTrue(etag)

                        # Image asset does NOT advertise Accept-Ranges
                        st_img, hdrs_img, _ = req("GET", f"/skins/{skin_id}/bg.png", asset_hdrs)
                        self.assertEqual(st_img, 200)
                        self.assertIsNone(hdrs_img.get("accept-ranges"))

                        # 2. Explicit range bytes=0-9 -> 206 Partial Content
                        st, hdrs, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=0-9"},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(hdrs.get("accept-ranges"), "bytes")
                        self.assertEqual(hdrs.get("content-range"), "bytes 0-9/36")
                        self.assertEqual(hdrs.get("content-length"), "10")
                        self.assertEqual(body, b"0123456789")

                        # 3. Open-ended range bytes=30- -> 206 to EOF
                        st, hdrs, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=30-"},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(hdrs.get("content-range"), "bytes 30-35/36")
                        self.assertEqual(body, b"UVWXYZ")

                        # 4. Suffix range bytes=-4 -> 206 last 4 bytes
                        st, hdrs, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=-4"},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(hdrs.get("content-range"), "bytes 32-35/36")
                        self.assertEqual(body, b"WXYZ")

                        # 5. Clamped end range bytes=32-999 -> 206 clamped to EOF
                        st, hdrs, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=32-999"},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(hdrs.get("content-range"), "bytes 32-35/36")
                        self.assertEqual(body, b"WXYZ")

                        # 6. Unsatisfiable ranges -> 416 Range Not Satisfiable
                        for bad_range in ("bytes=36-", "bytes=100-200", "bytes=10-5", "bytes=-0"):
                            st, hdrs, body = req(
                                "GET",
                                f"/skins/{skin_id}/audio/bgm.mp3",
                                {**asset_hdrs, "Range": bad_range},
                            )
                            self.assertEqual(st, 416, f"Expected 416 for {bad_range}")
                            self.assertEqual(hdrs.get("content-range"), "bytes */36")
                            self.assertEqual(hdrs.get("accept-ranges"), "bytes")
                            self.assertEqual(body, b"")

                        # 7. Multi-range or unknown unit falls back cleanly to 200 full body
                        for ignored_range in ("bytes=0-1, 2-3", "items=0-5", "bytes=-"):
                            st, hdrs, body = req(
                                "GET",
                                f"/skins/{skin_id}/audio/bgm.mp3",
                                {**asset_hdrs, "Range": ignored_range},
                            )
                            self.assertEqual(st, 200, f"Expected 200 fallback for {ignored_range}")
                            self.assertEqual(body, audio_bytes)

                        # 8. If-Range matching ETag -> 206; mismatched -> 200 full body
                        st, _, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=0-3", "If-Range": etag},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(body, b"0123")

                        st, _, body = req(
                            "GET",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=0-3", "If-Range": '"stale-etag"'},
                        )
                        self.assertEqual(st, 200)
                        self.assertEqual(body, audio_bytes)

                        # 9. HEAD with Range -> 206 with Content-Length and empty body
                        st, hdrs, body = req(
                            "HEAD",
                            f"/skins/{skin_id}/audio/bgm.mp3",
                            {**asset_hdrs, "Range": "bytes=0-9"},
                        )
                        self.assertEqual(st, 206)
                        self.assertEqual(hdrs.get("content-range"), "bytes 0-9/36")
                        self.assertEqual(hdrs.get("content-length"), "10")
                        self.assertEqual(body, b"")
                finally:
                    httpd.shutdown()
                    httpd.server_close()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class TestTopicHistoryAssetsAndBoundary(unittest.TestCase):
    def test_history_loadmore_assets_and_readonly_boundary(self):
        # 1. server.py must keep its strict no-herd.db / no-credential boundary
        server_src = (ROOT / "server.py").read_text(encoding="utf-8")
        self.assertNotIn("sqlite3", server_src)
        self.assertNotIn("/api/super/earlier", server_src)

        # 2. Frontend assets expose topic history pagination & scroll-anchoring symbols
        actions_src = (ROOT / "static" / "actions.js").read_text(encoding="utf-8")
        store_src = (ROOT / "static" / "store.js").read_text(encoding="utf-8")
        drawer_src = (ROOT / "static" / "drawer.js").read_text(encoding="utf-8")
        style_src = (ROOT / "static" / "style.css").read_text(encoding="utf-8")
        self.assertIn("fetchTopicOlderHistory", actions_src)
        self.assertIn("/super/earlier", actions_src)
        self.assertIn("mergeTopicEntriesChronological", store_src)
        self.assertIn("prependTopicHistoryEntries", store_src)
        self.assertIn("getTopicHistoryState", store_src)
        self.assertIn("history-load-bar", drawer_src)
        self.assertIn("pendingPrependAnchor", drawer_src)
        self.assertIn(".history-load-bar", style_src)

    def test_wide_ground_walkable_bounds_and_no_legacy_truncation(self):
        # Verify layout.js exposes full wide-ground walkable bounds for 2784x1566 world
        layout_src = (ROOT / "static" / "layout.js").read_text(encoding="utf-8")
        self.assertIn("const WORLD_W = 2784;", layout_src)
        self.assertIn("const WORLD_H = 1566;", layout_src)
        self.assertIn("minX: 100,", layout_src)
        self.assertIn("maxX: 2684,", layout_src)
        self.assertIn("minY: 610,", layout_src)
        self.assertIn("maxY: 1500,", layout_src)
        self.assertNotIn("left-foliage", layout_src)
        self.assertNotIn("bottom-right-bush", layout_src)

        # Verify server.py does not introduce any legacy 1920x1080 sheep-position truncation
        server_src = (ROOT / "server.py").read_text(encoding="utf-8")
        self.assertNotIn("sheepPositions", server_src)

    def test_skins_loader_sanitizes_scene_landmarks(self):
        # Verify skin.json scene.landmarks (barn/bowl/pen/mailbox + restSpots) are sanitized in 1920x1080 coords
        clean = skins_loader._sanitize_scene({
            "landmarks": {
                "barn": {"x": 200, "y": 140, "w": 360, "h": 240, "badgeX": 380, "badgeY": 150},
                "bowl": {"x": 180, "y": 420, "w": 220, "h": 130},
                "pen": {
                    "x": 1510, "y": 250, "w": 310, "h": 230,
                    "signX": 1665, "signY": 275,
                    "restSpots": [
                        {"x": 1615, "y": 415, "scale": 0.68},
                        {"x": 1710, "y": 422, "scale": 0.70},
                        {"x": 9999, "y": 400},  # out of bounds -> dropped
                    ],
                },
                "mailbox": {"footX": 740, "footY": 510},
                "unknownKey": {"x": 100, "y": 100},
            }
        })
        self.assertIn("landmarks", clean)
        lm = clean["landmarks"]
        self.assertNotIn("unknownKey", lm)
        self.assertEqual(lm["barn"]["x"], 200.0)
        self.assertEqual(lm["bowl"]["y"], 420.0)
        self.assertEqual(lm["pen"]["signX"], 1665.0)
        self.assertEqual(len(lm["pen"]["haySpots"]), 2)
        self.assertEqual(lm["pen"]["haySpots"][0]["x"], 1615.0)
        self.assertEqual(lm["mailbox"]["footX"], 740.0)

    def test_activity_layout_static_assets_and_exports(self):
        # Verify activity-based depth layout exports & one-click re-sort wiring are present and clean
        layout_src = (ROOT / "static" / "layout.js").read_text(encoding="utf-8")
        for sym in (
            "computeTopicActivityScore",
            "compareTopicsByActivity",
            "isScheduledTopic",
            "resetStickySpots",
            "ACTIVITY_DEPTH_BANDS",
        ):
            self.assertIn(sym, layout_src)

        store_src = (ROOT / "static" / "store.js").read_text(encoding="utf-8")
        self.assertIn("recentMsgCount", store_src)

        drawer_src = (ROOT / "static" / "drawer.js").read_text(encoding="utf-8")
        self.assertIn("onResortByActivity", drawer_src)
        self.assertIn("computeWhistleBottomCenterPosition", drawer_src)

        settings_src = (ROOT / "static" / "settings.js").read_text(encoding="utf-8")
        self.assertIn("按活跃度重排", settings_src)
        self.assertIn("重置全部位置", settings_src)

        app_src = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn("handleResortByActivity", app_src)

    def test_topic_agent_output_assets_and_readonly_boundary(self):
        # Verify topic-drawer inline Agent output stays within strict no-herd.db / no-credential boundary
        server_src = (ROOT / "server.py").read_text(encoding="utf-8")
        self.assertNotIn("sqlite3", server_src)
        self.assertNotIn("/api/super/show", server_src)
        self.assertNotIn("/api/panes/", server_src)

        actions_src = (ROOT / "static" / "actions.js").read_text(encoding="utf-8")
        self.assertIn("validateWorkerName", actions_src)
        self.assertIn("WORKER_SCREEN_SOURCES", actions_src)
        self.assertIn("/super/show/", actions_src)

        store_src = (ROOT / "static" / "store.js").read_text(encoding="utf-8")
        self.assertIn("workerLinks", store_src)
        self.assertIn("workerNames", store_src)

        drawer_src = (ROOT / "static" / "drawer.js").read_text(encoding="utf-8")
        for sym in (
            "stripAnsiAndControl",
            "renderAnsiToNode",
            "collectTopicAgents",
            "topic-agents-strip",
            "topic-agent-panel",
            "topic-agent-term-box",
            "cleanupTopicAgentViewer",
        ):
            self.assertIn(sym, drawer_src)
        # Ensure ANSI renderer never uses innerHTML
        ansi_start = drawer_src.index("function renderAnsiToNode")
        ansi_end = drawer_src.index("function topicAgentRank")
        self.assertNotIn("innerHTML", drawer_src[ansi_start:ansi_end])

        style_src = (ROOT / "static" / "style.css").read_text(encoding="utf-8")
        for cls in (
            ".popover-agents",
            ".topic-agents-head",
            ".topic-agents-summary",
            ".topic-agents-actions",
            ".topic-agents-toggle-btn",
            ".topic-agents-strip",
            ".topic-agents-strip.hidden",
            ".topic-agents-strip.is-expanded",
            ".topic-agent-pill",
            ".topic-agent-panel",
            ".topic-agent-term-box",
        ):
            self.assertIn(cls, style_src)
        summary_start = style_src.index(".topic-agents-summary {")
        summary_end = style_src.index(".topic-agents-title {", summary_start)
        summary_css = style_src[summary_start:summary_end]
        self.assertIn("flex-wrap: nowrap;", summary_css)
        self.assertIn("cursor: pointer;", summary_css)
        strip_start = style_src.index(".topic-agents-strip {")
        strip_end = style_src.index(".topic-agent-pill {", strip_start)
        strip_css = style_src[strip_start:strip_end]
        self.assertIn("flex-wrap: wrap;", strip_css)
        self.assertIn("overflow-y: auto;", strip_css)
        self.assertIn("max-height:", strip_css)
        self.assertIn(".topic-agents-strip.hidden", strip_css)
        self.assertNotIn("scrollbar-width: none;", strip_css)
        self.assertNotIn("overflow-y: hidden;", strip_css)
        self.assertIn("focusTopicReplyInput", drawer_src)
        self.assertIn("topic-agents-toggle-btn", drawer_src)
        self.assertIn("toggle-agents-summary", drawer_src)

        index_src = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="popover-agents"', index_src)
        self.assertLess(index_src.index('id="popover-agents"'), index_src.index('id="popover-body"'))

        app_src = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn('agentsEl: $("popover-agents")', app_src)

    def test_settings_asset_topbar_and_modal_wiring(self):
        """Unified settings entry (#btn-settings), /settings.js asset, and modal container are wired cleanly."""
        self.assertIn("/settings.js", server.ASSETS)
        settings_src = (ROOT / "static" / "settings.js").read_text(encoding="utf-8")
        self.assertIn("ColliePastureSettings", settings_src)
        self.assertIn("hideDrawerActivity", settings_src)
        self.assertIn("autoCloseDrawerAfterAction", settings_src)
        self.assertIn("autoMarkRead", settings_src)
        self.assertIn("notifyOnlyOnTaskFinish", settings_src)

        app_src = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn("notifyOnlyOnTaskFinish", app_src)
        self.assertIn("detectCompletedAgents", app_src)
        self.assertIn("detectNewTopicMessages", app_src)

        index_src = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="btn-settings"', index_src)
        self.assertIn('id="settings-modal"', index_src)
        self.assertIn('<script src="./settings.js"></script>', index_src)
        self.assertLess(
            index_src.index('<script src="./settings.js"></script>'),
            index_src.index('<script src="./app.js"></script>'),
        )

    def test_cmdk_search_asset_wiring_and_csp(self):
        """Cmd+K / '/' full-text search palette asset (/search.js), HTML/CSS wiring & read-only boundary."""
        self.assertIn("/search.js", server.ASSETS)
        search_src = (ROOT / "static" / "search.js").read_text(encoding="utf-8")
        self.assertIn("ColliePastureSearch", search_src)
        self.assertIn("createSearchPalette", search_src)
        self.assertIn("shouldTriggerCmdKShortcut", search_src)
        self.assertIn("shouldTriggerSlashShortcut", search_src)
        self.assertIn("mergeReplyResults", search_src)
        self.assertNotIn(".innerHTML", search_src)

        actions_src = (ROOT / "static" / "actions.js").read_text(encoding="utf-8")
        self.assertIn("searchCollieCmdK", actions_src)
        self.assertIn("scope=", actions_src)

        drawer_src = (ROOT / "static" / "drawer.js").read_text(encoding="utf-8")
        self.assertIn("locateTopicEntry", drawer_src)
        self.assertIn("locateEntryId", drawer_src)
        self.assertIn("pinnedLocateIds", drawer_src)

        app_src = (ROOT / "static" / "app.js").read_text(encoding="utf-8")
        self.assertIn("ColliePastureSearch", app_src)
        self.assertIn("shouldTriggerCmdKShortcut", app_src)
        self.assertIn("openTopicFromSearchResult", app_src)
        self.assertIn("locateEntryId", app_src)

        index_src = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
        for needle in (
            'id="btn-search"',
            'id="search-modal"',
            'id="search-card"',
            'id="search-input"',
            'id="search-dropdown"',
            'id="search-meta"',
            '<script src="./search.js"></script>',
        ):
            self.assertIn(needle, index_src)
        self.assertNotIn("style=", index_src)
        self.assertLess(
            index_src.index('<script src="./search.js"></script>'),
            index_src.index('<script src="./app.js"></script>'),
        )

        # Serve /search.js over real HTTP server with ETag + gzip + strict CSP
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            app = server.Application(root, {"port": 0, "default_view": "topic"}, "a" * 32)
            srv = server.PastureServer(("127.0.0.1", 0), app)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                port = srv.server_address[1]
                conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn.request("GET", "/search.js", headers={"Accept-Encoding": "gzip"})
                resp = conn.getresponse()
                body = resp.read()
                self.assertEqual(resp.status, 200)
                self.assertEqual(resp.getheader("Content-Encoding"), "gzip")
                etag = resp.getheader("ETag")
                self.assertTrue(etag)
                self.assertIn("script-src 'self'", resp.getheader("Content-Security-Policy", ""))
                conn.close()

                conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                conn2.request("GET", "/search.js", headers={"If-None-Match": etag})
                resp2 = conn2.getresponse()
                resp2.read()
                self.assertEqual(resp2.status, 304)
                conn2.close()
            finally:
                srv.shutdown()
                srv.server_close()

    def test_today_space_assets_and_strict_csp(self) -> None:
        """Today space uses same-origin Collie /api/super/today with strict CSP and zero inline styles."""
        index_src = (ROOT / "static" / "index.html").read_text(encoding="utf-8")
        store_src = (ROOT / "static" / "store.js").read_text(encoding="utf-8")
        layout_src = (ROOT / "static" / "layout.js").read_text(encoding="utf-8")
        app_src = (ROOT / "static" / "app.js").read_text(encoding="utf-8")

        self.assertNotIn("style=", index_src)
        self.assertIn('<span class="kbd">T</span> 今日', index_src)
        self.assertIn('TODAY_ZONE_ID = "today"', store_src)
        self.assertIn("../../api/super/today", store_src)
        self.assertIn("evaluateTopicToday", store_src)
        self.assertIn("shouldTriggerTodayShortcut", store_src)
        self.assertIn("topicMatchesActiveZone", layout_src)
        self.assertIn("toggleTodaySpace", app_src)

        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            app = server.Application(root, {"port": 0, "default_view": "topic"}, "b" * 32)
            srv = server.PastureServer(("127.0.0.1", 0), app)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            try:
                port = srv.server_address[1]
                for asset in ("/", "/store.js", "/layout.js", "/app.js", "/stage_strip.js", "/style.css"):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    conn.request("GET", asset, headers={"X-Forwarded-Prefix": server.PREFIX})
                    resp = conn.getresponse()
                    body = resp.read()
                    self.assertEqual(resp.status, 200, f"GET {asset} failed with {resp.status}")
                    self.assertGreater(len(body), 0)
                    csp = resp.getheader("Content-Security-Policy") or ""
                    self.assertIn("style-src 'self'", csp)
                    self.assertIn("connect-src 'self'", csp)
                    self.assertNotIn("unsafe-inline", csp)
                    conn.close()
            finally:
                srv.shutdown()
                srv.server_close()


if __name__ == "__main__":
    unittest.main()
