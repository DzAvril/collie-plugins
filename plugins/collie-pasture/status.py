#!/usr/bin/env python3
"""Collie 状态探针：仅在进程身份与随机 HMAC 挑战同时验真后动态返回 web_url。"""

import json

from service import ServiceError, VERSION, collie_root, status


def main() -> int:
    try:
        payload, code = status(collie_root())
    except (OSError, ValueError, ServiceError):
        payload, code = {
            "state": "error",
            "summary": "状态读取失败，入口已关闭",
            "version": VERSION,
        }, 1
    print(json.dumps(payload, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
