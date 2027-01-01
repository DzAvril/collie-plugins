"""Local Collie Hub HTTP client for collie-xiaoai (zero external dependencies)."""

from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import secrets
import stat
import threading
import time

_ENTRY_NUM_RE = re.compile(r"^e(\d+)$")


class HubClientError(Exception):
    """Raised when communicating with the local Collie Hub fails."""

    def __init__(self, message: str, status: int = 502) -> None:
        super().__init__(message)
        self.status = status


def entry_num(entry_id: str | None) -> int:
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


class CollieHubClient:
    """Thin loopback HTTP client for sending voice queries and polling Collie replies."""

    def __init__(self, collie_dir: Path) -> None:
        self.collie_dir = collie_dir.resolve()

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

    def get_super_entries(self) -> list[dict]:
        res = self._request("GET", "/api/super", timeout=10.0)
        entries = res.get("entries")
        return entries if isinstance(entries, list) else []

    def current_max_entry_num(self) -> int:
        try:
            entries = self.get_super_entries()
        except HubClientError:
            return 0
        max_num = 0
        for item in entries:
            if isinstance(item, dict):
                n = entry_num(item.get("id"))
                if n > max_num:
                    max_num = n
        return max_num

    def send_message(
        self,
        text: str,
        *,
        speaker_name: str,
        topic: str = "",
        client_msg_id: str | None = None,
    ) -> dict:
        msg_id = client_msg_id or f"xiaoai_{int(time.time() * 1000)}_{secrets.token_hex(6)}"
        clean_name = (speaker_name or "音箱").strip()[:30]
        payload: dict[str, object] = {
            "text": text,
            "client_msg_id": msg_id,
            "source_channel": "xiaoai",
            "source_label": f"小爱·{clean_name}",
        }
        if topic:
            payload["topic"] = topic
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

    def wait_for_reply(
        self,
        *,
        after_entry_id: str,
        baseline_max_num: int,
        timeout_sec: float,
        poll_interval: float = 0.5,
        exclude_entry_ids: set[str] | None = None,
        stop_event: threading.Event | None = None,
    ) -> tuple[str, str, bool]:
        """Poll Collie Hub for a new `collie` reply in `chat:main`.

        Returns (reply_text, reply_entry_id, timed_out).
        """
        excluded = exclude_entry_ids or set()
        target_min_num = max(entry_num(after_entry_id), baseline_max_num)
        deadline = time.monotonic() + max(0.5, float(timeout_sec))

        while True:
            if stop_event is not None and stop_event.is_set():
                return "", "", True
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
                text = str(item.get("text") or "").strip()
                if not text:
                    continue
                thread = item.get("thread") or ""
                if thread not in ("", "chat:main"):
                    continue
                eid = str(item.get("id") or "")
                if eid and eid in excluded:
                    continue
                num = entry_num(eid)
                re_obj = item.get("re")
                re_entry = str(re_obj.get("entry") or "").strip() if isinstance(re_obj, dict) else ""
                if after_entry_id and re_entry and re_entry != after_entry_id:
                    continue
                if after_entry_id and re_entry == after_entry_id:
                    matched.append(item)
                elif num > target_min_num:
                    matched.append(item)

            if matched:
                direct = [
                    m
                    for m in matched
                    if isinstance(m.get("re"), dict) and m["re"].get("entry") == after_entry_id
                ]
                chosen = direct[-1] if direct else matched[-1]
                return str(chosen.get("text") or "").strip(), str(chosen.get("id") or ""), False

            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return "", "", True
            wait_s = min(poll_interval, remaining)
            if stop_event is not None:
                if stop_event.wait(wait_s):
                    return "", "", True
            else:
                time.sleep(wait_s)
