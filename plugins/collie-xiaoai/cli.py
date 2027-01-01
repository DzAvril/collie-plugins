#!/usr/bin/env python3
"""Lightweight local CLI for collie-xiaoai (speaks or executes native XiaoAi commands via the running service).

Usage:
  python3 cli.py speakers [--json]
  python3 cli.py command "打开客厅灯" [--speaker 客厅|Pro|<id>] [--loud] [--json]
  python3 cli.py speak "晚饭做好啦" [--speaker 客厅|Pro|all|<id>] [--json]
  python3 cli.py devices [--home <家庭名>] [--room 客厅] [--all] [--json]
  python3 cli.py control <设备名或ID> <on|off|brightness|temp|mode|open|close|pause|up|down|light|ch1|ch2|ch3> [value] [--json]
"""

from __future__ import annotations

import argparse
import http.client
import json
from pathlib import Path
import sys
from urllib.parse import urlencode

import service


def _call_local_api(
    collie_dir: Path,
    method: str,
    path: str,
    payload: dict | None = None,
    *,
    timeout: float = 20.0,
) -> tuple[int, dict]:
    record = service.verified_record(collie_dir)
    if not record:
        raise service.ServiceError("小爱音箱插件未运行，请先启动 collie-xiaoai")
    headers = {
        "Authorization": f"Bearer {record['instance_id']}",
        "Accept": "application/json",
    }
    body: bytes | None = None
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"

    conn = http.client.HTTPConnection("127.0.0.1", int(record["port"]), timeout=timeout)
    try:
        conn.request(method, path, body=body, headers=headers)
        resp = conn.getresponse()
        raw = resp.read(2 * 1024 * 1024)
    except (OSError, http.client.HTTPException) as exc:
        raise service.ServiceError(f"连接小爱音箱插件失败：{exc}") from None
    finally:
        conn.close()

    try:
        data = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError:
        data = {}
    return resp.status, data if isinstance(data, dict) else {"data": data}


def _resolve_speaker_id(collie_dir: Path, query: str | None, *, allow_all: bool = False) -> str:
    raw = (query or "").strip()
    if not raw:
        return ""
    if allow_all and raw.lower() in ("all", "全部", "所有"):
        return "all"
    code, state = _call_local_api(collie_dir, "GET", "/api/ui/state")
    if code != 200:
        raise service.ServiceError(str(state.get("error") or "无法获取音箱列表"))
    speakers = state.get("speakers") if isinstance(state.get("speakers"), list) else []
    # 1. Exact ID match
    for sp in speakers:
        if sp.get("id") == raw:
            return str(sp["id"])
    # 2. Exact name or room match (prefer online)
    q_low = raw.lower()
    exact = [
        sp
        for sp in speakers
        if str(sp.get("name") or "").lower() == q_low or str(sp.get("room") or "").lower() == q_low
    ]
    if exact:
        online_exact = [sp for sp in exact if sp.get("online")]
        chosen = online_exact[0] if online_exact else exact[0]
        return str(chosen["id"])
    # 3. Substring match on name / room / model_label (prefer online)
    partial = [
        sp
        for sp in speakers
        if q_low in str(sp.get("name") or "").lower()
        or q_low in str(sp.get("room") or "").lower()
        or q_low in str(sp.get("model_label") or "").lower()
    ]
    if partial:
        online_partial = [sp for sp in partial if sp.get("online")]
        chosen = online_partial[0] if online_partial else partial[0]
        return str(chosen["id"])
    return raw


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Collie 小爱音箱本机命令行助手")
    parser.add_argument("--data-dir", type=Path, help="Collie 数据目录（默认 ~/.collie）")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_sp = sub.add_parser("speakers", help="列出小爱音箱")
    p_sp.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出")

    p_cmd = sub.add_parser("command", help="让小爱执行原生指令（默认静默执行，不出声）")
    p_cmd.add_argument("text", help="指令内容，例如：打开客厅灯")
    p_cmd.add_argument("--speaker", "-s", default="", help="指定音箱名称、房间或 ID（留空自动选在线音箱）")
    p_cmd.add_argument("--loud", action="store_true", help="有声执行（默认静默执行）")
    p_cmd.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出")

    p_spk = sub.add_parser("speak", help="让指定音箱播报一段文字")
    p_spk.add_argument("text", help="要播报的文字")
    p_spk.add_argument("--speaker", "-s", default="", help="指定音箱名称、房间、ID 或 all（留空默认第一台在线音箱）")
    p_spk.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出")

    p_dev = sub.add_parser("devices", help="查看米家各房间家电及当前状态")
    p_dev.add_argument("--home", default="", help="家庭名称或 ID（留空默认选择设备最多的家庭）")
    p_dev.add_argument("--room", default="", help="只看指定房间（如 客厅、卧室）")
    p_dev.add_argument("--all", action="store_true", dest="include_offline", help="包含离线设备")
    p_dev.add_argument("--refresh", action="store_true", help="强制刷新设备列表")
    p_dev.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出")

    p_ctl = sub.add_parser("control", help="直接控制指定家电（支持设备名/房间+设备名/ID）")
    p_ctl.add_argument("device", help="设备名、房间+设备名或 ID，例如：床头灯、卧室窗帘、客厅空调")
    p_ctl.add_argument("action", help="操作：on/off/power/brightness/temp/mode/open/close/pause/position/up/down/light/ch1/ch2/ch3")
    p_ctl.add_argument("value", nargs="?", default=None, help="可选参数值（如亮度 50、温度 26、true/false）")
    p_ctl.add_argument("--home", default="", help="家庭名称或 ID（留空默认选择设备最多的家庭）")
    p_ctl.add_argument("--json", action="store_true", dest="as_json", help="以 JSON 输出")

    args = parser.parse_args(argv)
    collie_dir = (args.data_dir or service.collie_root()).resolve()

    try:
        if args.cmd == "speakers":
            code, state = _call_local_api(collie_dir, "GET", "/api/ui/state")
            if code != 200:
                raise service.ServiceError(str(state.get("error") or "获取音箱列表失败"))
            speakers = state.get("speakers") or []
            if args.as_json:
                print(json.dumps({"ok": True, "speakers": speakers}, ensure_ascii=False))
            else:
                if not speakers:
                    print("暂无小爱音箱（请先在网页登录小米账号）")
                for sp in speakers:
                    st = "在线" if sp.get("online") else "离线"
                    print(f"- {sp.get('name')}（{sp.get('room')} · {sp.get('model_label')} · {st}） id={sp.get('id')}")
            return 0

        if args.cmd == "command":
            dev_id = _resolve_speaker_id(collie_dir, args.speaker, allow_all=False)
            payload = {"text": args.text, "silent": not args.loud}
            if dev_id:
                payload["device_id"] = dev_id
            code, data = _call_local_api(collie_dir, "POST", "/api/speakers/command", payload)
            ok = code == 200 and bool(data.get("ok"))
            out = {
                "ok": ok,
                "message": data.get("message") or data.get("error") or "",
                "speaker": data.get("speaker") or "",
                "silent": bool(data.get("silent", not args.loud)),
            }
            if args.as_json:
                print(json.dumps(out, ensure_ascii=False))
            else:
                print(out["message"] or ("执行成功" if ok else "执行失败"))
            return 0 if ok else 1

        if args.cmd == "speak":
            dev_id = _resolve_speaker_id(collie_dir, args.speaker, allow_all=True)
            if not dev_id:
                # Default to first online speaker
                code_s, state = _call_local_api(collie_dir, "GET", "/api/ui/state")
                if code_s != 200:
                    raise service.ServiceError(str(state.get("error") or "无法获取音箱列表"))
                online = [sp for sp in (state.get("speakers") or []) if sp.get("online")]
                if not online:
                    raise service.ServiceError("当前没有在线的小爱音箱")
                dev_id = str(online[0]["id"])
            code, data = _call_local_api(collie_dir, "POST", "/api/speakers/speak", {"id": dev_id, "text": args.text})
            ok = code == 200 and bool(data.get("ok"))
            out = {
                "ok": ok,
                "message": data.get("message") or data.get("error") or "",
                "spoken_to": data.get("spoken_to") or [],
            }
            if args.as_json:
                print(json.dumps(out, ensure_ascii=False))
            else:
                print(out["message"] or ("播报成功" if ok else "播报失败"))
            return 0 if ok else 1

        if args.cmd == "devices":
            qs = urlencode(
                {
                    "home_id": args.home,
                    "include_offline": "1" if args.include_offline else "0",
                    "refresh": "1" if args.refresh else "0",
                }
            )
            code, data = _call_local_api(collie_dir, "GET", f"/api/home/devices?{qs}")
            if code != 200:
                raise service.ServiceError(str(data.get("error") or "获取家电列表失败"))
            rooms = data.get("rooms") or []
            if args.room:
                r_low = args.room.strip().lower()
                rooms = [r for r in rooms if r_low in str(r.get("name") or "").lower()]
            if args.as_json:
                out = dict(data)
                out["rooms"] = rooms
                print(json.dumps(out, ensure_ascii=False))
            else:
                print(f"家庭：{data.get('selected_home_name') or '未选择'}（在线 {data.get('total_online', 0)}/{data.get('total_devices', 0)}）")
                for r in rooms:
                    print(f"\n[{r.get('name')}]")
                    for d in r.get("devices") or []:
                        tag = d.get("category") or ""
                        print(f"  - {d.get('name')}（{tag}）：{d.get('summary')}  id={d.get('id')}")
            return 0

        if args.cmd == "control":
            qs = urlencode({"home_id": args.home, "include_offline": "1"})
            code_l, listing = _call_local_api(collie_dir, "GET", f"/api/home/devices?{qs}")
            if code_l != 200:
                raise service.ServiceError(str(listing.get("error") or "无法获取设备列表"))
            all_devs = [d for r in (listing.get("rooms") or []) for d in (r.get("devices") or [])]
            q = args.device.strip()
            ql = q.lower()
            target_id = q
            exact_id = [d for d in all_devs if d.get("id") == q]
            if exact_id:
                target_id = str(exact_id[0]["id"])
            else:
                exact_name = [
                    d
                    for d in all_devs
                    if str(d.get("name") or "").lower() == ql
                    or f"{d.get('room')}{d.get('name')}".lower() == ql
                ]
                cands = exact_name or [
                    d
                    for d in all_devs
                    if ql in f"{d.get('room')}{d.get('name')}".lower() or ql in str(d.get("name") or "").lower()
                ]
                if cands:
                    online_cands = [d for d in cands if d.get("online")]
                    target_id = str((online_cands[0] if online_cands else cands[0])["id"])
            val: object = args.value
            if isinstance(val, str):
                vl = val.strip().lower()
                if vl in ("true", "on"):
                    val = True
                elif vl in ("false", "off"):
                    val = False
                elif vl.lstrip("-").isdigit():
                    val = int(vl)
            code, data = _call_local_api(
                collie_dir,
                "POST",
                "/api/home/control",
                {"id": target_id, "action": args.action, "value": val},
            )
            ok = code == 200 and bool(data.get("ok"))
            out = {
                "ok": ok,
                "message": data.get("message") or data.get("error") or "",
                "device": data.get("device"),
            }
            if args.as_json:
                print(json.dumps(out, ensure_ascii=False))
            else:
                print(out["message"] or ("执行成功" if ok else "执行失败"))
            return 0 if ok else 1
    except service.ServiceError as exc:
        if getattr(args, "as_json", False):
            print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        else:
            print(str(exc), file=sys.stderr)
        return 1
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
