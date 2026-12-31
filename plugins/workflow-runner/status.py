#!/usr/bin/env python3
"""Read-only Collie `status_cmd` probe for workflow-runner plugin.

Exit codes:
  0 = running (daemon verified via PID + HMAC /health challenge, config & workflows valid, SQLite readable)
  3 = stopped (config & workflows valid, SQLite readable, web daemon not running)
  1 = error (corrupt config, invalid workflow YAML, unreadable SQLite, or broken daemon probe)
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any, Dict, Tuple

sys.dont_write_bytecode = True

_ROOT = Path(__file__).resolve().parent
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from service import build_status as _service_build_status
from workflow_runner import __version__


def build_status() -> Tuple[Dict[str, Any], int]:
    try:
        return _service_build_status()
    except Exception as exc:
        return (
            {
                "state": "error",
                "summary": f"状态探针异常：{exc}",
                "error": str(exc),
                "version": __version__,
            },
            1,
        )


def main() -> int:
    payload, rc = build_status()
    print(json.dumps(payload, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    sys.exit(main())
