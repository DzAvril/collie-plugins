#!/usr/bin/env python3
"""Read-only fail-closed Collie status probe for agy-swarm-viewer."""

from __future__ import annotations

import json

from service import VERSION, collie_root, probe_status


def main() -> int:
    try:
        payload, code = probe_status(collie_root())
    except Exception as exc:
        payload = {
            "state": "error",
            "raw_state": "error",
            "summary": "状态探针异常，入口已关闭",
            "error": str(exc),
            "version": VERSION,
        }
        code = 1
    print(json.dumps(payload, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
