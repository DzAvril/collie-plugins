"""Mi Home room-grouped smart appliance discovery & control engine.

Supports direct MIoT property read/write for high-frequency appliances (lights, switches,
3-gang switches, smart plugs, curtains, AC partners, humidifiers, bath heaters, airers)
and automatic silent XiaoAi directive routing for infrared virtual devices (`miir.*`).
"""

from __future__ import annotations

from dataclasses import dataclass
import threading
import time
from typing import Any

from miservice_lite import MiAccountLite, MiError, MiIOLite

# Speaker models are managed in the dedicated Speakers tab, not duplicated in Smart Home
_SPEAKER_MODEL_PREFIXES = ("xiaomi.wifispeaker.", "xiaomi.speaker.")

_AC_MODES: dict[int, str] = {0: "自动", 1: "制冷", 2: "除湿", 3: "制热", 4: "送风"}
_HUMIDIFIER_MODES: dict[int, str] = {0: "恒湿", 1: "睡眠", 2: "强力", 3: "风干"}
_BATH_MODES: dict[int, str] = {0: "关闭", 1: "吹风", 2: "暖风", 3: "换气", 4: "干燥"}
_CURTAIN_STATUS: dict[int, str] = {0: "已停止", 1: "正在打开", 2: "正在关闭"}
_AIRER_STATUS: dict[int, str] = {0: "已停止", 1: "上升中", 2: "下降中", 3: "已暂停", 4: "已停止"}


@dataclass(frozen=True)
class DeviceKindSpec:
    kind: str
    category_label: str
    read_props: tuple[tuple[str, int, int], ...] = ()
    brightness_max: int = 100


# Verified against official MIoT specs & live read-only prop/get
MODEL_SPECS: dict[str, DeviceKindSpec] = {
    "yeelink.light.light3": DeviceKindSpec(
        "light", "照明", read_props=(("on", 2, 1), ("brightness_raw", 2, 2)), brightness_max=65535
    ),
    "yeelink.light.bslamp2": DeviceKindSpec(
        "light", "照明", read_props=(("on", 2, 1), ("brightness_raw", 2, 2)), brightness_max=100
    ),
    "yeelink.light.ceil40": DeviceKindSpec(
        "light", "照明", read_props=(("on", 2, 1), ("brightness_raw", 2, 2)), brightness_max=100
    ),
    "yeelink.light.mbulb3": DeviceKindSpec(
        "light", "照明", read_props=(("on", 2, 1), ("brightness_raw", 2, 2)), brightness_max=100
    ),
    "yeelink.light.lamp27": DeviceKindSpec(
        "light", "照明", read_props=(("on", 2, 1), ("brightness_raw", 2, 2)), brightness_max=100
    ),
    "zimi.switch.dhkg01": DeviceKindSpec("switch", "开关", read_props=(("on", 2, 1),)),
    "isa.switch.kg03hl": DeviceKindSpec(
        "switch3",
        "三开开关",
        read_props=(("ch1", 2, 1), ("ch2", 3, 1), ("ch3", 4, 1), ("humidity", 6, 1), ("temp", 6, 7)),
    ),
    "cuco.plug.v3": DeviceKindSpec("plug", "插座", read_props=(("on", 2, 1),)),
    "cuco.plug.cp5d": DeviceKindSpec("plug", "插排", read_props=(("on", 2, 1),)),
    "lumi.curtain.hmcn02": DeviceKindSpec("curtain", "窗帘", read_props=(("status_code", 2, 3), ("position", 2, 6))),
    "lumi.acpartner.mcn02": DeviceKindSpec(
        "ac", "空调", read_props=(("on", 2, 1), ("mode", 2, 2), ("temp", 2, 3))
    ),
    "xiaomi.humidifier.600": DeviceKindSpec(
        "humidifier", "加湿器", read_props=(("on", 2, 1), ("mode", 2, 3), ("humidity", 3, 1))
    ),
    "yeelink.bhf_light.v6": DeviceKindSpec(
        "bath_heater", "浴霸", read_props=(("light", 2, 1), ("mode", 3, 1), ("temp", 3, 3))
    ),
    "hyd.airer.1s": DeviceKindSpec("airer", "晾衣机", read_props=(("status_code", 2, 4), ("light", 3, 1))),
}


def classify_model(model: str) -> DeviceKindSpec:
    m = (model or "").strip().lower()
    if m in MODEL_SPECS:
        return MODEL_SPECS[m]
    if m.startswith("miir.light."):
        return DeviceKindSpec("ir_light", "照明")
    if m.startswith("miir.aircondition."):
        return DeviceKindSpec("ir_ac", "空调")
    if "clock" in m:
        return DeviceKindSpec("readonly", "时钟")
    if "lock" in m:
        return DeviceKindSpec("readonly", "门锁")
    if "camera" in m:
        return DeviceKindSpec("readonly", "摄像机")
    if "flood" in m:
        return DeviceKindSpec("readonly", "水浸传感")
    if "motion" in m:
        return DeviceKindSpec("readonly", "人体传感")
    if "gateway" in m:
        return DeviceKindSpec("readonly", "网关")
    if "remote" in m or "sensor_switch" in m:
        return DeviceKindSpec("readonly", "无线开关")
    if "scale" in m:
        return DeviceKindSpec("readonly", "体脂秤")
    return DeviceKindSpec("readonly", "智能设备")


def _scale_brightness_to_pct(raw: Any, max_val: int) -> int | None:
    if raw is None:
        return None
    try:
        v = float(raw)
    except (ValueError, TypeError):
        return None
    if max_val <= 100:
        return max(1, min(100, int(round(v))))
    return max(1, min(100, int(round(v * 100.0 / max_val))))


def _scale_pct_to_raw(pct: int, max_val: int) -> int:
    clamped = max(1, min(100, int(pct)))
    if max_val <= 100:
        return clamped
    return max(1, min(max_val, int(round(clamped * max_val / 100.0))))


def _parse_bool(val: Any) -> bool:
    if isinstance(val, bool):
        return val
    if isinstance(val, (int, float)):
        return bool(val)
    if isinstance(val, str):
        return val.strip().lower() in ("1", "true", "on", "yes", "open")
    return False


class MiHomeManager:
    """Manages Mi Home device discovery, batched state reads, and safe device controls."""

    def __init__(
        self,
        *,
        account: MiAccountLite,
        miio: MiIOLite,
        bridge: Any,
    ) -> None:
        self.account = account
        self.miio = miio
        self.bridge = bridge
        self._lock = threading.RLock()
        self._homes: list[dict] = []
        self._devices_by_did: dict[str, dict] = {}
        self._last_catalog_ts: float = 0.0

    def clear_cache(self) -> None:
        with self._lock:
            self._homes.clear()
            self._devices_by_did.clear()
            self._last_catalog_ts = 0.0

    def _ensure_catalog(self, force: bool = False) -> None:
        with self._lock:
            fresh = self._homes and self._devices_by_did and (time.monotonic() - self._last_catalog_ts) < 60.0
        if fresh and not force:
            return
        homes = self.miio.get_homes()
        raw_devs = self.miio.get_all_devices()
        by_did: dict[str, dict] = {}
        for d in raw_devs:
            did = str(d.get("did") or "").strip()
            if not did:
                continue
            model = str(d.get("model") or "").strip()
            if model.lower().startswith(_SPEAKER_MODEL_PREFIXES):
                continue
            by_did[did] = {
                "id": did,
                "name": str(d.get("name") or "未命名设备").strip(),
                "model": model,
                "online": bool(d.get("isOnline", False)),
            }
        with self._lock:
            self._homes = homes
            self._devices_by_did = by_did
            self._last_catalog_ts = time.monotonic()

    def _select_home(self, home_id: str | None) -> dict | None:
        with self._lock:
            homes = list(self._homes)
            by_did = dict(self._devices_by_did)
        if not homes:
            return None
        if home_id:
            for h in homes:
                if h["id"] == home_id or h["name"] == home_id:
                    return h
        # Default: prefer the home with the most known devices

        def _count_devs(h: dict) -> int:
            dids = set(h.get("dids") or [])
            for r in h.get("rooms") or []:
                dids.update(r.get("dids") or [])
            return sum(1 for d in dids if d in by_did)

        return max(homes, key=_count_devs)

    def _build_device_state(self, dev: dict, spec: DeviceKindSpec, prop_map: dict[tuple[str, int, int], Any]) -> dict:
        did = dev["id"]
        raw_vals: dict[str, Any] = {}
        for key, siid, piid in spec.read_props:
            if (did, siid, piid) in prop_map:
                raw_vals[key] = prop_map[(did, siid, piid)]

        state: dict[str, Any] = {}
        summary = "在线" if dev["online"] else "离线"

        if not dev["online"]:
            return {"state": state, "summary": summary}

        kind = spec.kind
        if kind == "light":
            on = raw_vals.get("on")
            bri = _scale_brightness_to_pct(raw_vals.get("brightness_raw"), spec.brightness_max)
            state["on"] = bool(on) if on is not None else None
            state["brightness"] = bri
            if state["on"] is True:
                summary = f"已开 · 亮度 {bri}%" if bri is not None else "已开"
            elif state["on"] is False:
                summary = "已关"
        elif kind in ("switch", "plug"):
            on = raw_vals.get("on")
            state["on"] = bool(on) if on is not None else None
            if state["on"] is True:
                summary = "已开"
            elif state["on"] is False:
                summary = "已关"
        elif kind == "switch3":
            ch1 = raw_vals.get("ch1")
            ch2 = raw_vals.get("ch2")
            ch3 = raw_vals.get("ch3")
            state["ch1"] = bool(ch1) if ch1 is not None else None
            state["ch2"] = bool(ch2) if ch2 is not None else None
            state["ch3"] = bool(ch3) if ch3 is not None else None
            state["temp"] = raw_vals.get("temp")
            state["humidity"] = raw_vals.get("humidity")
            on_cnt = sum(1 for c in (state["ch1"], state["ch2"], state["ch3"]) if c is True)
            parts = [f"{on_cnt}/3 路已开"]
            if state["temp"] is not None:
                parts.append(f"{state['temp']}°C")
            if state["humidity"] is not None:
                parts.append(f"湿度 {int(round(float(state['humidity'])))}%")
            summary = " · ".join(parts)
        elif kind == "curtain":
            pos = raw_vals.get("position")
            st_code = raw_vals.get("status_code")
            state["position"] = int(pos) if pos is not None else None
            state["status_label"] = _CURTAIN_STATUS.get(int(st_code), "已停止") if st_code is not None else ""
            if state["position"] is not None:
                if state["position"] >= 95:
                    summary = "已全开"
                elif state["position"] <= 5:
                    summary = "已全关"
                else:
                    summary = f"开合度 {state['position']}%"
        elif kind == "ac":
            on = raw_vals.get("on")
            mode = raw_vals.get("mode")
            temp = raw_vals.get("temp")
            state["on"] = bool(on) if on is not None else None
            state["mode"] = int(mode) if mode is not None else 0
            state["mode_label"] = _AC_MODES.get(state["mode"], "自动")
            state["temp"] = int(round(float(temp))) if temp is not None else 26
            if state["on"] is True:
                summary = f"已开 · {state['mode_label']} {state['temp']}°C"
            elif state["on"] is False:
                summary = f"已关 · 设定 {state['temp']}°C"
        elif kind == "humidifier":
            on = raw_vals.get("on")
            mode = raw_vals.get("mode")
            hum = raw_vals.get("humidity")
            state["on"] = bool(on) if on is not None else None
            state["mode"] = int(mode) if mode is not None else 0
            state["mode_label"] = _HUMIDIFIER_MODES.get(state["mode"], "恒湿")
            state["humidity"] = int(round(float(hum))) if hum is not None else None
            parts = ["已开 · " + state["mode_label"] if state["on"] else "已关"]
            if state["humidity"] is not None:
                parts.append(f"湿度 {state['humidity']}%")
            summary = " · ".join(parts)
        elif kind == "bath_heater":
            light = raw_vals.get("light")
            mode = raw_vals.get("mode")
            temp = raw_vals.get("temp")
            state["light"] = bool(light) if light is not None else None
            state["mode"] = int(mode) if mode is not None else 0
            state["mode_label"] = _BATH_MODES.get(state["mode"], "关闭")
            state["temp"] = int(round(float(temp))) if temp is not None else None
            parts = []
            if state["light"]:
                parts.append("照明开")
            if state["mode"] != 0:
                parts.append(state["mode_label"])
            if not parts:
                parts.append("待机")
            if state["temp"] is not None:
                parts.append(f"{state['temp']}°C")
            summary = " · ".join(parts)
        elif kind == "airer":
            light = raw_vals.get("light")
            st_code = raw_vals.get("status_code")
            state["light"] = bool(light) if light is not None else None
            state["status_label"] = _AIRER_STATUS.get(int(st_code), "已停止") if st_code is not None else "已停止"
            summary = f"{'照明开 · ' if state['light'] else ''}{state['status_label']}"
        elif kind in ("ir_light", "ir_ac"):
            summary = "红外遥控（静默执行）"
        else:
            summary = "在线（仅查看）"

        return {"state": state, "summary": summary}

    def list_home_devices(
        self,
        *,
        home_id: str = "",
        include_offline: bool = False,
        refresh: bool = False,
    ) -> dict:
        if not self.account.is_logged_in:
            return {
                "ok": True,
                "homes": [],
                "selected_home_id": "",
                "selected_home_name": "",
                "rooms": [],
                "total_online": 0,
                "total_devices": 0,
            }

        self._ensure_catalog(force=refresh)
        selected = self._select_home(home_id)
        with self._lock:
            homes_summary = [{"id": h["id"], "name": h["name"]} for h in self._homes]
            by_did = dict(self._devices_by_did)

        if selected is None:
            return {
                "ok": True,
                "homes": homes_summary,
                "selected_home_id": "",
                "selected_home_name": "",
                "rooms": [],
                "total_online": 0,
                "total_devices": 0,
            }

        # Collect devices per room
        assigned: set[str] = set()
        room_buckets: list[tuple[str, list[dict]]] = []
        for room in selected.get("rooms") or []:
            r_devs: list[dict] = []
            for did in room.get("dids") or []:
                if did in by_did:
                    assigned.add(did)
                    r_devs.append(by_did[did])
            if r_devs:
                room_buckets.append((room["name"], r_devs))

        unassigned = [by_did[d] for d in (selected.get("dids") or []) if d in by_did and d not in assigned]
        if unassigned:
            room_buckets.append(("未分配房间", unassigned))

        # Batch-read MIoT properties for all online controllable devices in this home
        props_to_read: list[tuple[str, int, int]] = []
        total_online = 0
        total_devices = 0
        for _, r_devs in room_buckets:
            for dev in r_devs:
                total_devices += 1
                if dev["online"]:
                    total_online += 1
                    spec = classify_model(dev["model"])
                    for _, siid, piid in spec.read_props:
                        props_to_read.append((dev["id"], siid, piid))

        prop_map = self.miio.miot_get_props_batch(props_to_read) if props_to_read else {}

        rooms_out: list[dict] = []
        for r_name, r_devs in room_buckets:
            cards: list[dict] = []
            for dev in r_devs:
                if not include_offline and not dev["online"]:
                    continue
                spec = classify_model(dev["model"])
                built = self._build_device_state(dev, spec, prop_map)
                cards.append(
                    {
                        "id": dev["id"],
                        "name": dev["name"],
                        "room": r_name,
                        "kind": spec.kind,
                        "category": spec.category_label,
                        "online": dev["online"],
                        "controllable": spec.kind != "readonly",
                        "state": built["state"],
                        "summary": built["summary"],
                    }
                )
            if cards:
                # Controllable devices first, then read-only
                cards.sort(key=lambda c: (0 if c["controllable"] else 1, 0 if c["online"] else 1, c["name"]))
                rooms_out.append({"name": r_name, "devices": cards})

        return {
            "ok": True,
            "homes": homes_summary,
            "selected_home_id": selected["id"],
            "selected_home_name": selected["name"],
            "rooms": rooms_out,
            "total_online": total_online,
            "total_devices": total_devices,
        }

    def find_device(self, query: str, home_id: str = "") -> dict | None:
        """Find a device by exact ID, or by room+name / name substring (preferring online)."""
        self._ensure_catalog(force=False)
        q = (query or "").strip()
        if not q:
            return None
        with self._lock:
            if q in self._devices_by_did:
                return dict(self._devices_by_did[q])
        listing = self.list_home_devices(home_id=home_id, include_offline=True, refresh=False)
        all_cards: list[dict] = []
        for r in listing.get("rooms") or []:
            for d in r.get("devices") or []:
                all_cards.append(d)
        ql = q.lower()
        # 1. Exact room+name or exact name
        exact = [
            d
            for d in all_cards
            if d["name"].lower() == ql or f"{d['room']}{d['name']}".lower() == ql
        ]
        if exact:
            online = [d for d in exact if d["online"]]
            return online[0] if online else exact[0]
        # 2. Substring match on room+name
        partial = [d for d in all_cards if ql in f"{d['room']}{d['name']}".lower() or ql in d["name"].lower()]
        if partial:
            online = [d for d in partial if d["online"]]
            return online[0] if online else partial[0]
        return None

    def control_device(
        self,
        device_id: str,
        action: str,
        value: Any = None,
    ) -> tuple[bool, int, str, dict | None]:
        """Execute a control action on a smart home device.

        Returns (ok, http_status, message, updated_device_card_or_None).
        """
        if not self.account.is_logged_in:
            return False, 400, "请先登录小米账号", None

        did = (device_id or "").strip()
        act = (action or "").strip().lower()
        if not did or not act:
            return False, 400, "请指定要控制的设备和操作", None

        self._ensure_catalog(force=False)
        with self._lock:
            dev = self._devices_by_did.get(did)
        if dev is None:
            self._ensure_catalog(force=True)
            with self._lock:
                dev = self._devices_by_did.get(did)
        if dev is None:
            return False, 404, "未找到该设备，请先刷新设备列表", None

        spec = classify_model(dev["model"])
        if spec.kind == "readonly":
            return False, 400, f"「{dev['name']}」为只读状态设备，不支持远程开关", None

        # Infrared virtual devices -> route silently through XiaoAi native command!
        if spec.kind in ("ir_light", "ir_ac"):
            return self._control_ir_device(dev, spec.kind, act, value)

        # Direct MIoT property write
        writes: list[tuple[str, int, int, Any]] = []
        desc = ""
        kind = spec.kind

        if kind == "light":
            if act in ("power", "on", "off"):
                target_on = True if act == "on" else (False if act == "off" else _parse_bool(value))
                writes.append((did, 2, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}"
            elif act == "brightness":
                try:
                    pct = max(1, min(100, int(value)))
                except (ValueError, TypeError):
                    return False, 400, "亮度需为 1–100 的整数", None
                writes.append((did, 2, 1, True))
                writes.append((did, 2, 2, _scale_pct_to_raw(pct, spec.brightness_max)))
                desc = f"{dev['name']}亮度调至 {pct}%"
            else:
                return False, 400, "该灯具不支持此操作", None

        elif kind in ("switch", "plug"):
            if act in ("power", "on", "off"):
                target_on = True if act == "on" else (False if act == "off" else _parse_bool(value))
                writes.append((did, 2, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}"
            else:
                return False, 400, "该开关不支持此操作", None

        elif kind == "switch3":
            ch_map = {"ch1": (2, "左键"), "ch2": (3, "中键"), "ch3": (4, "右键")}
            if act in ch_map:
                siid, ch_label = ch_map[act]
                target_on = _parse_bool(value)
                writes.append((did, siid, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}（{ch_label}）"
            else:
                return False, 400, "三开开关仅支持 ch1 / ch2 / ch3 分路控制", None

        elif kind == "curtain":
            if act == "open":
                writes.append((did, 2, 1, 1))
                desc = f"打开{dev['name']}"
            elif act == "close":
                writes.append((did, 2, 1, 2))
                desc = f"关闭{dev['name']}"
            elif act == "pause":
                writes.append((did, 2, 1, 0))
                desc = f"暂停{dev['name']}"
            elif act == "position":
                try:
                    pos = max(0, min(100, int(value)))
                except (ValueError, TypeError):
                    return False, 400, "开合度需为 0–100 的整数", None
                writes.append((did, 2, 2, pos))
                desc = f"{dev['name']}调至 {pos}%"
            else:
                return False, 400, "窗帘仅支持打开、暂停、关闭或设置开合度", None

        elif kind == "ac":
            if act in ("power", "on", "off"):
                target_on = True if act == "on" else (False if act == "off" else _parse_bool(value))
                writes.append((did, 2, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}"
            elif act == "temp":
                try:
                    temp = max(16, min(30, int(value)))
                except (ValueError, TypeError):
                    return False, 400, "空调温度需为 16–30°C", None
                writes.append((did, 2, 3, temp))
                desc = f"{dev['name']}调至 {temp}°C"
            elif act == "mode":
                try:
                    m = int(value)
                except (ValueError, TypeError):
                    return False, 400, "空调模式无效", None
                if m not in _AC_MODES:
                    return False, 400, "空调模式无效", None
                writes.append((did, 2, 2, m))
                desc = f"{dev['name']}切换为{_AC_MODES[m]}"
            else:
                return False, 400, "空调不支持此操作", None

        elif kind == "humidifier":
            if act in ("power", "on", "off"):
                target_on = True if act == "on" else (False if act == "off" else _parse_bool(value))
                writes.append((did, 2, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}"
            elif act == "mode":
                try:
                    m = int(value)
                except (ValueError, TypeError):
                    return False, 400, "加湿器挡位无效", None
                if m not in _HUMIDIFIER_MODES:
                    return False, 400, "加湿器挡位无效", None
                writes.append((did, 2, 3, m))
                desc = f"{dev['name']}切换为{_HUMIDIFIER_MODES[m]}"
            else:
                return False, 400, "加湿器不支持此操作", None

        elif kind == "bath_heater":
            if act == "light":
                target_on = _parse_bool(value)
                writes.append((did, 2, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}照明"
            elif act == "mode":
                try:
                    m = int(value)
                except (ValueError, TypeError):
                    return False, 400, "浴霸模式无效", None
                if m not in _BATH_MODES:
                    return False, 400, "浴霸模式无效", None
                writes.append((did, 3, 1, m))
                desc = f"{dev['name']}切换为{_BATH_MODES[m]}"
            else:
                return False, 400, "浴霸不支持此操作", None

        elif kind == "airer":
            if act == "light":
                target_on = _parse_bool(value)
                writes.append((did, 3, 1, target_on))
                desc = f"{'打开' if target_on else '关闭'}{dev['name']}照明"
            elif act in ("up", "down", "pause"):
                motor_map = {"pause": 0, "up": 1, "down": 2}
                label_map = {"pause": "暂停", "up": "上升", "down": "下降"}
                writes.append((did, 2, 2, motor_map[act]))
                desc = f"{dev['name']}{label_map[act]}"
            else:
                return False, 400, "晾衣机不支持此操作", None

        try:
            codes = self.miio.miot_set_props(writes)
        except MiError as exc:
            self.bridge._record_voice_event(
                speaker_name="米家直控",
                query=desc,
                reply_preview=str(exc),
                status="控制失败",
            )
            return False, 502, f"控制「{dev['name']}」失败：{exc}", None

        ok = bool(codes) and all(c == 0 for c in codes)
        self.bridge._record_voice_event(
            speaker_name="米家直控",
            query=desc,
            reply_preview="已执行" if ok else "设备未响应",
            status="控制家电" if ok else "控制失败",
        )
        if not ok:
            return False, 502, f"控制「{dev['name']}」失败，请确认设备在线", None

        # Read back refreshed state for this device
        props_to_read = [(did, s, p) for _, s, p in spec.read_props]
        prop_map = self.miio.miot_get_props_batch(props_to_read) if props_to_read else {}
        built = self._build_device_state(dev, spec, prop_map)
        updated_card = {
            "id": did,
            "name": dev["name"],
            "kind": spec.kind,
            "category": spec.category_label,
            "online": dev["online"],
            "controllable": True,
            "state": built["state"],
            "summary": built["summary"],
        }
        return True, 200, f"已执行：{desc}", updated_card

    def _control_ir_device(self, dev: dict, kind: str, act: str, value: Any) -> tuple[bool, int, str, dict | None]:
        name = dev["name"]
        if act in ("power", "on", "off"):
            target_on = True if act == "on" else (False if act == "off" else _parse_bool(value))
            cmd_text = f"{'打开' if target_on else '关闭'}{name}"
        elif kind == "ir_ac" and act == "temp":
            try:
                temp = max(16, min(30, int(value)))
            except (ValueError, TypeError):
                return False, 400, "空调温度需为 16–30°C", None
            cmd_text = f"把{name}调到{temp}度"
        else:
            return False, 400, f"「{name}」暂不支持此红外操作", None

        ok, http_status, msg, _ = self.bridge.execute_command("", cmd_text, silent=True)
        card = {
            "id": dev["id"],
            "name": name,
            "kind": kind,
            "category": "空调" if kind == "ir_ac" else "照明",
            "online": dev["online"],
            "controllable": True,
            "state": {},
            "summary": "红外遥控（静默执行）",
        }
        return ok, http_status, msg, card
