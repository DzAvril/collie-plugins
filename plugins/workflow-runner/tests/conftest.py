"""Pytest session/function isolation safeguards against ambient COLLIE_WF_* env leaks."""

from __future__ import annotations

import os
from typing import Iterator

import pytest

_STRIP_EXACT = (
    "COLLIE_PLUGIN_ID",
    "COLLIE_PLUGIN_DIR",
    "COLLIE_CONFIG_FILE",
)


@pytest.fixture(autouse=True)
def _strip_ambient_workflow_env(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Strip any ambient COLLIE_WF_* / plugin-host env vars before each test runs."""
    for key in list(os.environ.keys()):
        if key.startswith("COLLIE_WF_") or key in _STRIP_EXACT:
            monkeypatch.delenv(key, raising=False)
    yield
