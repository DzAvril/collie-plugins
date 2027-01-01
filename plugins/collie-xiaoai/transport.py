"""SpeakerTransport abstraction and MiCloudTransport implementation.

Phase 1 implements `MiCloudTransport` (zero-flash Xiaomi cloud polling + TTS).
The `SpeakerTransport` ABC reserves a clean interface for a future edge-side
`OpenXiaoAIBridgeTransport` (e.g. open-xiaoai-bridge over WebSocket/HTTP).
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field

from miservice_lite import MiAccountLite, MiError, MiIOLite, MiNALite, hardware_profile


@dataclass
class SpeakerDevice:
    device_id: str
    miot_did: str
    name: str
    hardware: str
    model_label: str
    room: str = ""
    online: bool = True
    transport_type: str = "micloud"
    capabilities: dict = field(default_factory=dict)

    def to_public_dict(self) -> dict:
        return {
            "id": self.device_id,
            "name": self.name,
            "hardware": self.hardware,
            "model_label": self.model_label,
            "room": self.room,
            "online": self.online,
        }


@dataclass(frozen=True)
class VoiceQuery:
    device_id: str
    request_id: str
    timestamp_ms: int
    query: str
    native_answer: str = ""


class SpeakerTransport(ABC):
    """Abstract transport interface for smart speakers (cloud polling or edge bridge)."""

    transport_type: str = "abstract"

    @abstractmethod
    def list_devices(self) -> list[SpeakerDevice]:
        """Discover all available smart speakers."""

    @abstractmethod
    def poll_latest_queries(self, device: SpeakerDevice, limit: int = 2) -> list[VoiceQuery]:
        """Return recent voice queries for a specific speaker."""

    @abstractmethod
    def suppress_native_reply(self, device: SpeakerDevice, preferred_tts: str = "auto") -> bool:
        """Stop or preempt the speaker's native assistant reply."""

    @abstractmethod
    def speak(self, device: SpeakerDevice, text: str, preferred_tts: str = "auto") -> tuple[bool, str]:
        """Speak text on the speaker. Returns (ok, channel_used)."""

    @abstractmethod
    def probe_and_speak(self, device: SpeakerDevice, text: str) -> tuple[bool, str]:
        """Probe available TTS channels with a test phrase and return (ok, best_channel)."""

    @abstractmethod
    def is_playing(self, device: SpeakerDevice) -> bool:
        """Best-effort check whether the speaker is currently playing TTS/audio."""

    def supports_command(self, device: SpeakerDevice) -> bool:
        """Return True if this speaker supports executing native XiaoAi text directives."""
        return False

    def execute_command(self, device: SpeakerDevice, text: str, silent: bool = True) -> bool:
        """Execute a native XiaoAi text directive (e.g. smart home control)."""
        return False


class MiCloudTransport(SpeakerTransport):
    """Xiaomi Cloud transport using MiNA + MIoT fallback (zero-flash, multi-speaker)."""

    transport_type = "micloud"

    def __init__(
        self,
        account: MiAccountLite,
        mina: MiNALite | None = None,
        miio: MiIOLite | None = None,
    ) -> None:
        self.account = account
        self.mina = mina or MiNALite(account)
        self.miio = miio or MiIOLite(account)

    def list_devices(self) -> list[SpeakerDevice]:
        raw_devices = self.mina.device_list(master=0)
        room_map = self.miio.did_to_room_map() if raw_devices else {}
        speakers: list[SpeakerDevice] = []
        for item in raw_devices:
            if not isinstance(item, dict):
                continue
            dev_id = str(item.get("deviceID") or "").strip()
            if not dev_id:
                continue
            miot_did = str(item.get("miotDID") or "").strip()
            hardware = str(item.get("hardware") or "").strip().upper()
            profile = hardware_profile(hardware)
            name = str(item.get("alias") or item.get("name") or profile.label).strip()
            room = room_map.get(miot_did, "")
            presence = str(item.get("presence") or "").strip().lower()
            online = presence != "offline"
            caps = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
            speakers.append(
                SpeakerDevice(
                    device_id=dev_id,
                    miot_did=miot_did,
                    name=name,
                    hardware=hardware,
                    model_label=profile.label,
                    room=room,
                    online=online,
                    transport_type=self.transport_type,
                    capabilities=caps,
                )
            )
        return speakers

    def poll_latest_queries(self, device: SpeakerDevice, limit: int = 2) -> list[VoiceQuery]:
        records = self.mina.get_conversations(device.device_id, device.hardware, limit=limit)
        out: list[VoiceQuery] = []
        for rec in records:
            q = str(rec.get("query") or "").strip()
            if not q:
                continue
            out.append(
                VoiceQuery(
                    device_id=device.device_id,
                    request_id=str(rec.get("request_id") or ""),
                    timestamp_ms=int(rec.get("timestamp_ms") or 0),
                    query=q,
                    native_answer=str(rec.get("native_answer") or ""),
                )
            )
        return out

    def suppress_native_reply(self, device: SpeakerDevice, preferred_tts: str = "auto") -> bool:
        """Immediately preempt XiaoAi's native reply.

        On L15A (Gen 2) and LX06/OH2P (Pro), player_stop/player_pause only stops media
        playback and often leaves native TTS talking. Sending an ultra-short TTS cue ('嗯')
        immediately steals the mibrain TTS channel and cuts off XiaoAi's native reply.
        """
        tts_ok, _ = self.speak(device, "嗯", preferred_tts=preferred_tts)
        stop_ok = self.mina.player_stop(device.device_id)
        return tts_ok or stop_ok

    def _speak_mina(self, device: SpeakerDevice, text: str) -> bool:
        return self.mina.text_to_speech(device.device_id, text)

    def _speak_miot(self, device: SpeakerDevice, text: str) -> bool:
        if not device.miot_did:
            return False
        profile = hardware_profile(device.hardware)
        if not profile.miot_tts:
            return False
        siid, aiid = profile.miot_tts
        try:
            code = self.miio.miot_action(device.miot_did, siid, aiid, [text])
            return code == 0
        except MiError:
            return False

    def speak(self, device: SpeakerDevice, text: str, preferred_tts: str = "auto") -> tuple[bool, str]:
        clean = (text or "").strip()
        if not clean:
            return True, preferred_tts

        mode = (preferred_tts or "auto").strip().lower()
        if mode == "miot":
            if self._speak_miot(device, clean):
                return True, "miot"
            if self._speak_mina(device, clean):
                return True, "mina"
            return False, "miot"

        # Default / "mina" / "auto": try MiNA ubus TTS first, fall back to MIoT action
        if self._speak_mina(device, clean):
            return True, "mina"
        if self._speak_miot(device, clean):
            return True, "miot"
        return False, "mina"

    def probe_and_speak(self, device: SpeakerDevice, text: str) -> tuple[bool, str]:
        """Try MiNA first, then MIoT fallback, returning the winning channel to remember."""
        if self._speak_mina(device, text):
            return True, "mina"
        if self._speak_miot(device, text):
            return True, "miot"
        return False, "auto"

    def is_playing(self, device: SpeakerDevice) -> bool:
        status = self.mina.player_get_status(device.device_id)
        if isinstance(status, dict):
            # MiNA player_get_play_status: status == 1 typically means playing
            if status.get("status") == 1:
                return True
        if device.miot_did:
            profile = hardware_profile(device.hardware)
            if profile.miot_playing:
                siid, piid, playing_val = profile.miot_playing
                try:
                    val = self.miio.miot_get_prop(device.miot_did, siid, piid)
                    if val == playing_val:
                        return True
                except MiError:
                    pass
        return False

    def supports_command(self, device: SpeakerDevice) -> bool:
        if not device.miot_did:
            return False
        profile = hardware_profile(device.hardware)
        return profile.miot_cmd is not None

    def execute_command(self, device: SpeakerDevice, text: str, silent: bool = True) -> bool:
        """Execute a native XiaoAi text directive via MIoT Execute Text Directive."""
        clean = (text or "").strip()
        if not clean or not device.miot_did:
            return False
        profile = hardware_profile(device.hardware)
        if not profile.miot_cmd:
            return False
        siid, aiid = profile.miot_cmd
        try:
            code = self.miio.miot_action(device.miot_did, siid, aiid, [clean, bool(silent)])
            return code == 0
        except MiError:
            return False
