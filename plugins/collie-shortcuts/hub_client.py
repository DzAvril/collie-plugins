"""Local Collie Hub HTTP client for collie-shortcuts (zero external dependencies)."""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import secrets
import stat
import time
from urllib.parse import quote

_ENTRY_NUM_RE = re.compile(r"^e(\d+)$")


class HubClientError(Exception):
    """Raised when communicating with the local Collie Hub fails."""

    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.status = status


def _entry_num(entry_id: str | None) -> int:
    if not isinstance(entry_id, str):
        return 0
    m = _ENTRY_NUM_RE.match(entry_id.strip())
    return int(m.group(1)) if m else 0


def read_hub_port(collie_dir: Path) -> int | None:
    try:
        fd = os.open(collie_dir / "addr", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r", encoding="ascii") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = file.read(257)
            if len(raw) > 256:
                return None
            address = raw.strip()
        match = re.fullmatch(
            r"(?:127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|localhost)?:([0-9]{1,5})",
            address,
            re.I,
        )
        if not match or not 1024 <= int(match[1]) <= 65535:
            return None
        return int(match[1])
    except (OSError, ValueError):
        return None


def read_hub_token(collie_dir: Path) -> str | None:
    """Safely read ~/.collie/token without following symlinks."""
    try:
        fd = os.open(collie_dir / "token", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "r", encoding="utf-8") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
                return None
            raw = file.read(513)
            if len(raw) > 512:
                return None
            token = raw.strip()
            return token or None
    except (OSError, ValueError):
        return None


def discover_hub_urls() -> list[str]:
    """Best-effort detection of Collie Hub's --url list from local process cmdline (Linux only)."""
    urls: list[str] = []
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return urls
    uid = os.getuid()
    try:
        for entry in proc_root.iterdir():
            if not entry.name.isdecimal():
                continue
            try:
                if entry.stat().st_uid != uid:
                    continue
                raw = (entry / "cmdline").read_bytes()
            except OSError:
                continue
            if not raw:
                continue
            parts = [p.decode("utf-8", errors="ignore") for p in raw.rstrip(b"\0").split(b"\0")]
            if len(parts) < 2:
                continue
            exe_name = Path(parts[0]).name
            if exe_name != "collie" or "serve" not in parts[1:4]:
                continue
            for idx, arg in enumerate(parts):
                if arg == "--url" and idx + 1 < len(parts):
                    for candidate in parts[idx + 1].split(","):
                        c = candidate.strip().rstrip("/")
                        if c.startswith(("http://", "https://")) and c not in urls:
                            urls.append(c)
                elif arg.startswith("--url="):
                    for candidate in arg.split("=", 1)[1].split(","):
                        c = candidate.strip().rstrip("/")
                        if c.startswith(("http://", "https://")) and c not in urls:
                            urls.append(c)
            if urls:
                break
    except OSError:
        pass
    return urls


class CollieHubClient:
    """Thin loopback HTTP client for sending messages and polling replies from Collie Hub."""

    def __init__(self, collie_dir: Path) -> None:
        self.collie_dir = collie_dir.resolve()
        self.last_reply_entry: dict | None = None

    def _endpoint(self) -> tuple[int, str]:
        port = read_hub_port(self.collie_dir)
        if port is None:
            raise HubClientError("无法读取 Collie Hub 本机监听端口", 503)
        token = read_hub_token(self.collie_dir)
        if not token:
            raise HubClientError("无法读取 Collie Hub 访问凭据", 503)
        return port, token

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        content_type: str | None = None,
        timeout: float = 15.0,
    ) -> dict:
        port, token = self._endpoint()
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/json",
        }
        if content_type:
            headers["Content-Type"] = content_type
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers)
            resp = conn.getresponse()
            raw = resp.read(2 * 1024 * 1024)
        except (OSError, http.client.HTTPException) as exc:
            raise HubClientError(f"连接 Collie Hub 失败: {exc}", 502) from None
        finally:
            conn.close()

        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            data = {"raw": raw[:256].decode("utf-8", errors="replace")}

        if resp.status >= 400:
            err_msg = data.get("error") if isinstance(data, dict) else None
            raise HubClientError(
                f"Collie Hub 返回错误 ({resp.status}): {err_msg or resp.reason}",
                502 if resp.status >= 500 else resp.status,
            )
        return data if isinstance(data, dict) else {"data": data}

    def check_health(self) -> bool:
        try:
            port, token = self._endpoint()
        except HubClientError:
            return False
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=1.5)
        try:
            conn.request("GET", "/api/session", headers={"Authorization": f"Bearer {token}"})
            resp = conn.getresponse()
            resp.read(512)
            return resp.status == 200
        except (OSError, http.client.HTTPException):
            return False
        finally:
            conn.close()

    def upload_file(self, filename: str, data: bytes, content_type: str = "application/octet-stream") -> str:
        path = f"/api/uploads?name={quote(filename, safe='')}"
        res = self._request("POST", path, body=data, content_type=content_type, timeout=30.0)
        uploaded_path = res.get("path")
        if not isinstance(uploaded_path, str) or not uploaded_path.strip():
            raise HubClientError("Collie Hub 上传附件未返回有效路径", 502)
        return uploaded_path.strip()

    def get_super_entries(self) -> list[dict]:
        res = self._request("GET", "/api/super", timeout=10.0)
        entries = res.get("entries")
        return entries if isinstance(entries, list) else []

    def send_message(
        self,
        text: str,
        *,
        topic: str = "",
        source_channel: str = "shortcuts",
        source_label: str = "iOS 快捷指令",
        client_msg_id: str | None = None,
        reply_to: str = "",
        pick: bool = False,
    ) -> dict:
        msg_id = client_msg_id or f"shortcuts_{int(time.time() * 1000)}_{secrets.token_hex(6)}"
        payload: dict[str, object] = {
            "text": text,
            "client_msg_id": msg_id,
            "source_channel": source_channel,
            "source_label": source_label,
        }
        if topic:
            payload["topic"] = topic
        if reply_to:
            payload["re"] = reply_to
            payload["reply_to"] = reply_to
        if pick:
            payload["pick"] = True
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        res = self._request("POST", "/api/super/say", body=body, content_type="application/json; charset=utf-8")
        entry_id = ""
        raw_entry = res.get("entry")
        if isinstance(raw_entry, str):
            entry_id = raw_entry
        elif isinstance(raw_entry, dict) and isinstance(raw_entry.get("id"), str):
            entry_id = raw_entry["id"]
        elif isinstance(res.get("id"), str):
            entry_id = res["id"]
        return {
            "entry_id": entry_id,
            "client_msg_id": msg_id,
            "raw": res,
        }

    def post_reply(
        self,
        text: str,
        *,
        topic: str = "",
        thread: str = "chat:main",
        source_label: str = "Apple 健康",
    ) -> dict:
        """Post a direct Collie briefing/reply entry via /api/super/reply without triggering an AI router turn."""
        payload: dict[str, object] = {
            "text": text,
            "thread": thread or "chat:main",
        }
        if topic:
            payload["topic"] = topic
        if source_label:
            payload["source_label"] = source_label
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        res = self._request("POST", "/api/super/reply", body=body, content_type="application/json; charset=utf-8")
        entry_id = ""
        raw_entry = res.get("entry")
        if isinstance(raw_entry, str):
            entry_id = raw_entry
        elif isinstance(raw_entry, dict) and isinstance(raw_entry.get("id"), str):
            entry_id = raw_entry["id"]
        elif isinstance(res.get("id"), str):
            entry_id = res["id"]
        return {
            "entry_id": entry_id,
            "raw": res,
        }

    def wait_for_reply(
        self,
        *,
        after_entry_id: str,
        baseline_max_num: int,
        timeout_sec: float,
        poll_interval: float = 0.5,
    ) -> tuple[str, str, bool]:
        """Poll Collie Hub for a new `collie` reply in `chat:main`.

        Returns (reply_text, reply_entry_id, timed_out).
        """
        target_min_num = max(_entry_num(after_entry_id), baseline_max_num)
        deadline = time.monotonic() + max(1.0, min(float(timeout_sec), 60.0))
        self.last_reply_entry = None

        while True:
            try:
                entries = self.get_super_entries()
            except HubClientError:
                entries = []

            matched: list[dict] = []
            for item in entries:
                if not isinstance(item, dict):
                    continue
                if item.get("role") != "collie":
                    continue
                if not str(item.get("text") or "").strip():
                    continue
                thread = item.get("thread") or ""
                if thread not in ("", "chat:main"):
                    continue
                eid = item.get("id")
                num = _entry_num(eid)
                re_obj = item.get("re")
                re_entry = re_obj.get("entry") if isinstance(re_obj, dict) else ""
                if after_entry_id and re_entry == after_entry_id:
                    matched.append(item)
                elif num > target_min_num:
                    matched.append(item)

            if matched:
                # Prefer direct reply referencing after_entry_id, else latest new collie reply
                direct = [
                    m
                    for m in matched
                    if isinstance(m.get("re"), dict) and m["re"].get("entry") == after_entry_id
                ]
                chosen = direct[-1] if direct else matched[-1]
                self.last_reply_entry = chosen
                reply_text = str(chosen.get("text") or "").strip()
                reply_id = str(chosen.get("id") or "")
                return reply_text, reply_id, False

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "", "", True
            time.sleep(min(poll_interval, remaining))
