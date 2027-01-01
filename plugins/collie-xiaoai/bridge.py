"""Background multi-speaker polling, deduplication, Collie Hub bridging, and two-stage long-task announcer."""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
import re
import secrets
import sys
import threading
import time
from typing import Callable

from hub_client import CollieHubClient, HubClientError
from miservice_lite import MiAccountLite, MiError
import service
from speech import (
    LONG_TASK_ACK_TEXT,
    clean_for_speech,
    is_in_dnd,
    looks_like_interim_ack,
    match_trigger,
    split_into_speech_chunks,
)
from transport import SpeakerDevice, SpeakerTransport, VoiceQuery

RECENT_VOICE_LOG_LIMIT = 50
TEST_SPEAK_PHRASE = "你好，我是 Collie，小爱音箱已经连好了。"
PUSHED_CMD_SUPPRESS_SEC = 15.0
_CMD_NORM_RE = re.compile(r"[\s，。、：；！？,.:;!?“”\"'‘’（）()【】\[\]—\-~～]+")


def _normalize_cmd_text(text: str) -> str:
    return _CMD_NORM_RE.sub("", (text or "").strip()).lower()


def _now_local() -> datetime:
    return datetime.now().astimezone()


def _now_str(dt: datetime | None = None) -> str:
    return (dt or _now_local()).strftime("%Y-%m-%d %H:%M:%S")


def _default_chunk_pause(chunk: str) -> float:
    return min(max(len(chunk) * 0.22, 1.0), 10.0)


@dataclass
class _SpeakerCursor:
    initialized: bool = False
    last_ts_ms: int = 0
    seen_keys: deque[str] = field(default_factory=lambda: deque(maxlen=64))


class XiaoAiBridge:
    """Coordinates multi-speaker polling, trigger matching, Collie Hub round-trips, and TTS playback."""

    def __init__(
        self,
        *,
        collie_dir: Path,
        account: MiAccountLite,
        transport: SpeakerTransport,
        hub_client: CollieHubClient,
        now_fn: Callable[[], datetime] | None = None,
        mono_fn: Callable[[], float] | None = None,
        sleep_fn: Callable[[float], None] | None = None,
        chunk_pause_fn: Callable[[str], float] | None = None,
        hub_poll_interval: float = 0.5,
    ) -> None:
        self.collie_dir = collie_dir.resolve()
        self.account = account
        self.transport = transport
        self.hub_client = hub_client
        self._now_fn = now_fn or _now_local
        self._mono_fn = mono_fn or time.monotonic
        self._sleep_fn = sleep_fn or time.sleep
        self._chunk_pause_fn = chunk_pause_fn or _default_chunk_pause
        self._hub_poll_interval = hub_poll_interval

        self._lock = threading.RLock()
        self._devices: dict[str, SpeakerDevice] = {}
        self._cursors: dict[str, _SpeakerCursor] = {}
        self._speak_locks: dict[str, threading.Lock] = {}
        self._pushed_commands: dict[tuple[str, str], float] = {}
        self._recent_logs: deque[dict] = deque(maxlen=RECENT_VOICE_LOG_LIMIT)
        self._last_error: str = ""
        self._last_sync_at: str = ""

        self._stop_event = threading.Event()
        self._poll_thread: threading.Thread | None = None

    def start(self) -> None:
        if self._poll_thread and self._poll_thread.is_alive():
            return
        self._stop_event.clear()
        if self.account.is_logged_in:
            try:
                self.refresh_devices()
            except Exception:
                pass
        self._poll_thread = threading.Thread(target=self._poll_loop, name="xiaoai-poller", daemon=True)
        self._poll_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._poll_thread and self._poll_thread.is_alive():
            self._poll_thread.join(timeout=2.0)

    def _log_stderr(self, msg: str) -> None:
        try:
            sys.stderr.write(f"[{_now_str(self._now_fn())}] [bridge] {msg}\n")
        except Exception:
            pass

    def _get_speak_lock(self, device_id: str) -> threading.Lock:
        with self._lock:
            lk = self._speak_locks.get(device_id)
            if lk is None:
                lk = threading.Lock()
                self._speak_locks[device_id] = lk
            return lk

    def _record_voice_event(
        self,
        *,
        speaker_name: str,
        query: str,
        reply_preview: str,
        status: str,
        proactive: bool = False,
    ) -> None:
        entry = {
            "at": _now_str(self._now_fn()),
            "speaker": (speaker_name or "小爱音箱")[:30],
            "query": (query or "")[:120],
            "reply": (reply_preview or "")[:160],
            "status": status,
            "proactive": bool(proactive),
        }
        with self._lock:
            self._recent_logs.appendleft(entry)

    def recent_logs(self) -> list[dict]:
        with self._lock:
            return list(self._recent_logs)

    def refresh_devices(self) -> list[SpeakerDevice]:
        """Fetch latest speaker list from Xiaomi Cloud and merge with saved config."""
        if not self.account.is_logged_in:
            with self._lock:
                self._devices.clear()
                self._cursors.clear()
            return []
        devices = self.transport.list_devices()
        with self._lock:
            self._devices = {d.device_id: d for d in devices}
            self._last_sync_at = _now_str(self._now_fn())
            self._last_error = ""
        return devices

    def clear_devices(self) -> None:
        with self._lock:
            self._devices.clear()
            self._cursors.clear()
            self._last_error = ""

    def get_device(self, device_id: str) -> SpeakerDevice | None:
        with self._lock:
            return self._devices.get(device_id)

    def speakers_view(self, config: dict) -> list[dict]:
        cfg_speakers = config.get("speakers") if isinstance(config.get("speakers"), dict) else {}
        with self._lock:
            devices = list(self._devices.values())
        views: list[dict] = []
        for dev in devices:
            scfg = cfg_speakers.get(dev.device_id) or {}
            tts_mode = str(scfg.get("tts_mode") or "auto")
            views.append(
                {
                    "id": dev.device_id,
                    "name": dev.name,
                    "model_label": dev.model_label,
                    "room": dev.room or "未分配房间",
                    "online": dev.online,
                    "enabled": bool(scfg.get("enabled", False)),
                    "mode": str(scfg.get("mode") or "prefix"),
                    "tts_ready": tts_mode != "auto",
                    "supports_command": self.transport.supports_command(dev),
                }
            )
        return views

    def enabled_speaker_count(self, config: dict) -> int:
        cfg_speakers = config.get("speakers") if isinstance(config.get("speakers"), dict) else {}
        with self._lock:
            dev_ids = set(self._devices.keys())
        return sum(1 for did, scfg in cfg_speakers.items() if scfg.get("enabled") and (not dev_ids or did in dev_ids))

    def test_speaker(self, device_id: str) -> tuple[bool, str]:
        """One-click test speech: auto-probes best TTS channel and saves it to config."""
        device = self.get_device(device_id)
        if device is None:
            self.refresh_devices()
            device = self.get_device(device_id)
        if device is None:
            return False, "未找到这台小爱音箱，请先刷新音箱列表"

        with self._get_speak_lock(device.device_id):
            ok, channel = self.transport.probe_and_speak(device, TEST_SPEAK_PHRASE)

        if ok:
            try:
                def _save_tts(cfg: dict) -> dict:
                    speakers = dict(cfg.get("speakers") or {})
                    cur = dict(
                        speakers.get(device.device_id)
                        or {"enabled": False, "mode": "prefix", "tts_mode": "auto", "alias": device.name}
                    )
                    cur["tts_mode"] = channel
                    cur["alias"] = device.name
                    speakers[device.device_id] = cur
                    return cfg | {"speakers": speakers}

                service.update_config_atomic(self.collie_dir, _save_tts)
            except service.ServiceError:
                pass
            self._record_voice_event(
                speaker_name=device.name,
                query="（网页试播测试）",
                reply_preview=TEST_SPEAK_PHRASE,
                status="试播成功",
            )
            return True, f"已向「{device.name}」发送试播语音，请留意音箱发声"
        return False, f"向「{device.name}」发送试播失败，请确认音箱在线"

    def speak_manual(self, target_id: str, text: str) -> tuple[bool, int, str, list[str]]:
        """Speak user-entered text on a single speaker or all online speakers.

        Returns (ok, http_status, message, spoken_speaker_names).
        """
        clean_text = (text or "").strip()
        if not clean_text:
            return False, 400, "请输入要播放的文字", []
        if len(clean_text) > 600:
            return False, 400, "单次播报文字不能超过 600 字", []

        tid = (target_id or "").strip()
        if not tid:
            return False, 400, "请选择要播报的小爱音箱", []

        with self._lock:
            if not self._devices:
                pass
        if not self._devices:
            try:
                self.refresh_devices()
            except MiError:
                pass

        if tid.lower() == "all":
            with self._lock:
                targets = [d for d in self._devices.values() if d.online]
            if not targets:
                return False, 400, "当前没有在线的小爱音箱", []
        else:
            dev = self.get_device(tid)
            if dev is None:
                try:
                    self.refresh_devices()
                except MiError:
                    pass
                dev = self.get_device(tid)
            if dev is None:
                return False, 404, "未找到指定的小爱音箱，请先刷新音箱列表", []
            targets = [dev]

        try:
            cfg = service.load_config(self.collie_dir)
        except service.ServiceError:
            cfg = service.validate_config({})
        speakers_cfg = dict(cfg.get("speakers") or {})

        spoken_chunks = split_into_speech_chunks(clean_text, chunk_size=70)
        results: dict[str, tuple[bool, str]] = {}
        res_lock = threading.Lock()

        def _play_remaining(device: SpeakerDevice, remaining_chunks: list[str], first_chunk: str, used_ch: str) -> None:
            prev_chunk = first_chunk
            with self._get_speak_lock(device.device_id):
                for chunk in remaining_chunks:
                    if self._stop_event.is_set():
                        break
                    pause = self._chunk_pause_fn(prev_chunk)
                    if pause > 0:
                        self._sleep_fn(pause)
                    if self._stop_event.is_set():
                        break
                    ok_next, ch_next = self.transport.speak(device, chunk, preferred_tts=used_ch)
                    if ok_next:
                        used_ch = ch_next
                        prev_chunk = chunk
                    else:
                        break

        def _play_first(device: SpeakerDevice) -> None:
            scfg = speakers_cfg.get(device.device_id) or {}
            pref = str(scfg.get("tts_mode") or "auto")
            first_chunk = spoken_chunks[0]
            with self._get_speak_lock(device.device_id):
                if self._stop_event.is_set():
                    ok_first, used_ch = False, pref
                else:
                    ok_first, used_ch = self.transport.speak(device, first_chunk, preferred_tts=pref)
            with res_lock:
                results[device.device_id] = (ok_first, used_ch)
            self._record_voice_event(
                speaker_name=device.name,
                query="（网页喊话）",
                reply_preview=clean_text,
                status="手动喊话" if ok_first else "喊话失败",
            )
            if ok_first and len(spoken_chunks) > 1 and not self._stop_event.is_set():
                bg = threading.Thread(
                    target=_play_remaining,
                    args=(device, spoken_chunks[1:], first_chunk, used_ch),
                    name=f"xiaoai-speak-tail-{device.device_id[:8]}",
                    daemon=True,
                )
                bg.start()

        if len(targets) == 1:
            _play_first(targets[0])
        else:
            threads = [
                threading.Thread(target=_play_first, args=(d,), name=f"xiaoai-speak-{d.device_id[:8]}", daemon=True)
                for d in targets
            ]
            for t in threads:
                t.start()
            for t in threads:
                t.join(timeout=10.0)

        with res_lock:
            results_snapshot = dict(results)

        # Remember winning TTS channel for any speaker that was still 'auto'
        channel_updates: dict[str, tuple[str, str]] = {}
        spoken_names: list[str] = []
        for dev in targets:
            ok, used_ch = results_snapshot.get(dev.device_id, (False, "auto"))
            if ok:
                spoken_names.append(dev.name)
                if used_ch in ("mina", "miot"):
                    channel_updates[dev.device_id] = (used_ch, dev.name)
        if channel_updates:
            try:
                def _remember_channels(latest_cfg: dict) -> dict | None:
                    latest_speakers = dict(latest_cfg.get("speakers") or {})
                    changed = False
                    for dev_id, (used_ch, dev_name) in channel_updates.items():
                        cur = dict(
                            latest_speakers.get(dev_id)
                            or {"enabled": False, "mode": "prefix", "tts_mode": "auto", "alias": dev_name}
                        )
                        if cur.get("tts_mode") == "auto":
                            cur["tts_mode"] = used_ch
                            cur["alias"] = dev_name
                            latest_speakers[dev_id] = cur
                            changed = True
                    return (latest_cfg | {"speakers": latest_speakers}) if changed else None

                service.update_config_atomic(self.collie_dir, _remember_channels)
            except service.ServiceError:
                pass

        if not spoken_names:
            return False, 502, "播报失败，请确认目标音箱在线", []
        if len(targets) == 1:
            return True, 200, f"已播报到「{spoken_names[0]}」", spoken_names
        if len(spoken_names) == len(targets):
            return True, 200, f"已播报到全部 {len(spoken_names)} 台在线音箱", spoken_names
        return True, 200, f"已播报到 {len(spoken_names)}/{len(targets)} 台在线音箱", spoken_names

    def _register_pushed_command(self, device_id: str, text: str, ttl_sec: float = PUSHED_CMD_SUPPRESS_SEC) -> None:
        norm = _normalize_cmd_text(text)
        if not norm:
            return
        now = self._mono_fn()
        with self._lock:
            self._pushed_commands[(device_id, norm)] = now + ttl_sec

    def _is_suppressed_pushed_command(self, device_id: str, text: str) -> bool:
        norm = _normalize_cmd_text(text)
        if not norm:
            return False
        now = self._mono_fn()
        with self._lock:
            expired = [k for k, exp in self._pushed_commands.items() if exp <= now]
            for k in expired:
                self._pushed_commands.pop(k, None)
            exp = self._pushed_commands.get((device_id, norm))
            return exp is not None and exp > now

    def execute_command(self, target_id: str, text: str, *, silent: bool = True) -> tuple[bool, int, str, str]:
        """Execute a native XiaoAi text directive on a specified or auto-selected online speaker.

        Returns (ok, http_status, message, speaker_name).
        """
        clean_text = (text or "").strip()
        if not clean_text:
            return False, 400, "请输入要执行的指令", ""
        if len(clean_text) > 200:
            return False, 400, "单条指令不能超过 200 字", ""

        if not self._devices:
            try:
                self.refresh_devices()
            except MiError:
                pass

        tid = (target_id or "").strip()
        target: SpeakerDevice | None = None
        if not tid or tid.lower() == "auto":
            try:
                cfg = service.load_config(self.collie_dir)
                speakers_cfg = cfg.get("speakers") if isinstance(cfg.get("speakers"), dict) else {}
            except service.ServiceError:
                speakers_cfg = {}
            with self._lock:
                candidates = [d for d in self._devices.values() if d.online and self.transport.supports_command(d)]
            # Prefer an enabled online speaker first
            enabled_cands = [d for d in candidates if (speakers_cfg.get(d.device_id) or {}).get("enabled")]
            target = enabled_cands[0] if enabled_cands else (candidates[0] if candidates else None)
            if target is None:
                return False, 400, "当前没有可用来执行指令的在线小爱音箱", ""
        else:
            target = self.get_device(tid)
            if target is None:
                try:
                    self.refresh_devices()
                except MiError:
                    pass
                target = self.get_device(tid)
            if target is None:
                return False, 404, "未找到指定的小爱音箱，请先刷新音箱列表", ""
            if not self.transport.supports_command(target):
                return False, 400, f"「{target.name}」暂不支持远程执行原生指令", target.name

        # Register in 15s echo-suppression cache BEFORE invoking cloud action to prevent loopbacks
        self._register_pushed_command(target.device_id, clean_text)
        ok = self.transport.execute_command(target, clean_text, silent=bool(silent))
        mode_label = "静默执行指令" if silent else "执行指令"
        self._record_voice_event(
            speaker_name=target.name,
            query=clean_text,
            reply_preview=f"已由「{target.name}」{'静默' if silent else ''}执行" if ok else "执行失败，请确认音箱在线",
            status=mode_label if ok else "指令执行失败",
        )
        if not ok:
            return False, 502, f"通过「{target.name}」执行指令失败，请确认音箱在线", target.name
        return True, 200, f"已通过「{target.name}」{'静默' if silent else ''}执行：{clean_text}", target.name

    def speak_text(self, device: SpeakerDevice, raw_text: str, *, max_chars: int = 250, preferred_tts: str = "auto") -> tuple[bool, str]:
        """Clean text, split into natural chunks, and play on the target speaker."""
        spoken, _ = clean_for_speech(raw_text, max_chars=max_chars)
        chunks = split_into_speech_chunks(spoken, chunk_size=70)
        if not chunks:
            return True, ""

        ok_all = True
        used_channel = preferred_tts
        with self._get_speak_lock(device.device_id):
            for idx, chunk in enumerate(chunks):
                if self._stop_event.is_set():
                    break
                ok, ch = self.transport.speak(device, chunk, preferred_tts=used_channel)
                if ok:
                    used_channel = ch
                else:
                    ok_all = False
                    break
                if idx + 1 < len(chunks):
                    pause = self._chunk_pause_fn(chunk)
                    if pause > 0:
                        self._sleep_fn(pause)
        return ok_all, spoken

    @staticmethod
    def _query_key(q: VoiceQuery) -> str:
        if q.request_id:
            return f"req:{q.request_id}"
        return f"ts:{q.timestamp_ms}:{q.query}"

    def poll_device_once(self, device: SpeakerDevice, config: dict) -> list[VoiceQuery]:
        """Poll a single speaker once. Skips historical records on first poll after start/enable."""
        queries = self.transport.poll_latest_queries(device, limit=3)
        with self._lock:
            cursor = self._cursors.get(device.device_id)
            if cursor is None:
                cursor = _SpeakerCursor()
                self._cursors[device.device_id] = cursor

            # Startup / first-poll history skip: record baseline and do NOT trigger
            if not cursor.initialized:
                for q in queries:
                    if q.timestamp_ms > cursor.last_ts_ms:
                        cursor.last_ts_ms = q.timestamp_ms
                    key = self._query_key(q)
                    if key not in cursor.seen_keys:
                        cursor.seen_keys.append(key)
                cursor.initialized = True
                return []

            # Collect strictly new queries (oldest first)
            ordered = sorted(queries, key=lambda x: x.timestamp_ms)
            fresh: list[VoiceQuery] = []
            for q in ordered:
                key = self._query_key(q)
                if key in cursor.seen_keys:
                    continue
                if q.timestamp_ms and cursor.last_ts_ms and q.timestamp_ms < cursor.last_ts_ms:
                    cursor.seen_keys.append(key)
                    continue
                cursor.seen_keys.append(key)
                if q.timestamp_ms > cursor.last_ts_ms:
                    cursor.last_ts_ms = q.timestamp_ms
                fresh.append(q)

        triggered: list[VoiceQuery] = []
        for q in fresh:
            # Skip queries recently pushed by execute_command() to prevent polling loopback in 'always' mode
            if self._is_suppressed_pushed_command(device.device_id, q.query):
                continue
            if self._dispatch_if_matched(device, q, config):
                triggered.append(q)
        return triggered

    def reset_speaker_cursor(self, device_id: str) -> None:
        with self._lock:
            self._cursors.pop(device_id, None)

    def _dispatch_if_matched(self, device: SpeakerDevice, q: VoiceQuery, config: dict) -> bool:
        speakers_cfg = config.get("speakers") if isinstance(config.get("speakers"), dict) else {}
        scfg = speakers_cfg.get(device.device_id) or {}
        mode = str(scfg.get("mode") or "prefix")
        prefixes = config.get("prefixes") if isinstance(config.get("prefixes"), list) else []

        matched, cleaned_query, _ = match_trigger(q.query, prefixes, mode=mode)
        if not matched:
            self._record_voice_event(
                speaker_name=device.name,
                query=q.query,
                reply_preview="（未命中口令，已由小爱自行处理）",
                status="未命中口令",
            )
            return False

        t = threading.Thread(
            target=self.handle_triggered_query,
            args=(device, cleaned_query, q, config),
            name=f"xiaoai-turn-{device.device_id[:8]}",
            daemon=True,
        )
        t.start()
        return True

    def handle_triggered_query(
        self,
        device: SpeakerDevice,
        cleaned_query: str,
        raw_query: VoiceQuery,
        config: dict,
    ) -> dict:
        """Full conversation turn: suppress native reply -> inject Collie -> speak immediate or two-stage."""
        speakers_cfg = config.get("speakers") if isinstance(config.get("speakers"), dict) else {}
        scfg = speakers_cfg.get(device.device_id) or {}
        preferred_tts = str(scfg.get("tts_mode") or "auto")
        max_chars = int(config.get("max_speak_chars") or 250)
        ack_sec = float(config.get("long_task_ack_sec") or 9)
        max_wait_sec = float(config.get("long_task_max_wait_sec") or 600)
        default_topic = str(config.get("default_topic") or "")

        # 1. Preempt XiaoAi's native reply immediately in parallel with Collie Hub injection
        def _preempt() -> None:
            try:
                with self._get_speak_lock(device.device_id):
                    self.transport.suppress_native_reply(device, preferred_tts=preferred_tts)
            except Exception:
                pass

        preempt_thread = threading.Thread(
            target=_preempt,
            name=f"xiaoai-preempt-{device.device_id[:8]}",
            daemon=True,
        )
        preempt_thread.start()

        # 2. Inject into Collie Hub immediately (without waiting for preemption HTTP RTT)
        baseline_num = self.hub_client.current_max_entry_num()
        msg_id = f"xiaoai_{device.device_id[:8]}_{raw_query.timestamp_ms or int(time.time() * 1000)}_{secrets.token_hex(4)}"
        try:
            send_res = self.hub_client.send_message(
                cleaned_query,
                speaker_name=device.name,
                topic=default_topic,
                client_msg_id=msg_id,
            )
        except HubClientError as exc:
            self._log_stderr(f"Hub send failed: {exc}")
            self.speak_text(device, "暂时连不上 Collie，请稍后再试。", max_chars=max_chars, preferred_tts=preferred_tts)
            self._record_voice_event(
                speaker_name=device.name,
                query=cleaned_query,
                reply_preview="连接 Collie 失败",
                status="发送失败",
            )
            return {"stage": "error", "error": str(exc)}

        entry_id = str(send_res.get("entry_id") or "")

        # 3. Stage 1: wait up to ack_sec (8-10s) for immediate reply
        reply_text, reply_id, timed_out = self.hub_client.wait_for_reply(
            after_entry_id=entry_id,
            baseline_max_num=baseline_num,
            timeout_sec=ack_sec,
            poll_interval=self._hub_poll_interval,
            stop_event=self._stop_event,
        )

        # Case A: Got a final reply within ack window (and not just an interim ack)
        if not timed_out and reply_text and not looks_like_interim_ack(reply_text):
            ok, spoken = self.speak_text(device, reply_text, max_chars=max_chars, preferred_tts=preferred_tts)
            self._record_voice_event(
                speaker_name=device.name,
                query=cleaned_query,
                reply_preview=spoken,
                status="已播报" if ok else "播报失败",
            )
            return {"stage": "immediate", "spoken": spoken, "ok": ok}

        # Case B: Timed out or interim acknowledgement -> two-stage long-task mode
        ack_to_speak = LONG_TASK_ACK_TEXT if timed_out else reply_text
        self.speak_text(device, ack_to_speak, max_chars=max_chars, preferred_tts=preferred_tts)
        self._record_voice_event(
            speaker_name=device.name,
            query=cleaned_query,
            reply_preview=ack_to_speak,
            status="后台处理中",
        )

        excluded = {reply_id} if reply_id else set()
        watcher = threading.Thread(
            target=self._watch_delayed_reply,
            kwargs={
                "device": device,
                "cleaned_query": cleaned_query,
                "entry_id": entry_id,
                "baseline_num": baseline_num,
                "excluded_ids": excluded,
                "max_wait_sec": max_wait_sec,
                "preferred_tts": preferred_tts,
                "max_chars": max_chars,
            },
            name=f"xiaoai-long-{device.device_id[:8]}",
            daemon=True,
        )
        watcher.start()
        return {"stage": "deferred", "watcher": watcher, "ack": ack_to_speak}

    def _watch_delayed_reply(
        self,
        *,
        device: SpeakerDevice,
        cleaned_query: str,
        entry_id: str,
        baseline_num: int,
        excluded_ids: set[str],
        max_wait_sec: float,
        preferred_tts: str,
        max_chars: int,
    ) -> dict:
        final_text, _, timed_out = self.hub_client.wait_for_reply(
            after_entry_id=entry_id,
            baseline_max_num=baseline_num,
            timeout_sec=max_wait_sec,
            poll_interval=max(self._hub_poll_interval, 1.0),
            exclude_entry_ids=excluded_ids,
            stop_event=self._stop_event,
        )
        if timed_out or not final_text:
            return {"announced": False, "reason": "timeout"}

        try:
            latest_cfg = service.load_config(self.collie_dir)
        except service.ServiceError:
            latest_cfg = service.validate_config({})

        if is_in_dnd(
            self._now_fn(),
            bool(latest_cfg.get("dnd_enabled", True)),
            str(latest_cfg.get("dnd_start") or "23:00"),
            str(latest_cfg.get("dnd_end") or "07:30"),
        ):
            spoken_preview, _ = clean_for_speech(final_text, max_chars=max_chars)
            self._record_voice_event(
                speaker_name=device.name,
                query=cleaned_query,
                reply_preview=spoken_preview,
                status="免打扰时段已静音",
                proactive=True,
            )
            return {"announced": False, "reason": "dnd"}

        ok, spoken = self.speak_text(device, final_text, max_chars=max_chars, preferred_tts=preferred_tts)
        self._record_voice_event(
            speaker_name=device.name,
            query=cleaned_query,
            reply_preview=spoken,
            status="长任务已播报" if ok else "长任务播报失败",
            proactive=True,
        )
        return {"announced": ok, "spoken": spoken}

    def _poll_loop(self) -> None:
        last_refresh = 0.0
        while not self._stop_event.is_set():
            if not self.account.is_logged_in:
                self._stop_event.wait(1.0)
                continue

            now_mono = time.monotonic()
            if not self._devices and (now_mono - last_refresh) >= 10.0:
                last_refresh = now_mono
                try:
                    self.refresh_devices()
                except MiError as exc:
                    self._last_error = str(exc)
                    self._stop_event.wait(3.0)
                    continue

            try:
                config = service.load_config(self.collie_dir)
            except service.ServiceError:
                self._stop_event.wait(1.5)
                continue

            speakers_cfg = config.get("speakers") if isinstance(config.get("speakers"), dict) else {}
            with self._lock:
                enabled_devices = [
                    dev for did, dev in self._devices.items() if (speakers_cfg.get(did) or {}).get("enabled")
                ]

            if not enabled_devices:
                self._stop_event.wait(1.0)
                continue

            interval_sec = max(0.5, min(5.0, float(config.get("poll_interval_ms") or 700) / 1000.0))
            stagger_sec = max(0.45, interval_sec / len(enabled_devices))

            for dev in enabled_devices:
                if self._stop_event.is_set():
                    break
                try:
                    self.poll_device_once(dev, config)
                except MiError as exc:
                    self._last_error = str(exc)
                    self._log_stderr(f"poll error ({dev.name}): {exc}")
                except Exception as exc:
                    self._log_stderr(f"unexpected poll error ({dev.name}): {exc}")
                self._stop_event.wait(stagger_sec)
