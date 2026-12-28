#!/usr/bin/env python3
"""@mention parser and async anti-loop Agent wake scheduler for Managed Swarms.

Key guarantees:
- Parses `@<name>`, `@coordinator`, and `@all` while ignoring code fences/inline
  code and email addresses.
- Never wakes the message author (anti-self-trigger), killed Agents, or archived Swarms.
- Per-`(slug, member)` in-flight serialization + coalescing recheck prevents duplicate
  concurrent wakes when burst mentions arrive.
- Sliding-window auto-wake rate breaker stops runaway Agent-to-Agent ping-pong loops
  while always allowing human messages and manual wakes.
- Delegates Hub delivery to `CollieHubClient` (409 short-backoff retry + v0.5.1
  hibernation resume fallback).
"""

from __future__ import annotations

import os
import re
import sys
import threading
import time
from collections import deque
from pathlib import Path
from typing import Any, Callable, Deque, Dict, List, Optional, Tuple

from hub_client import CollieHubClient, HubAPIError
from prompts import build_agent_initial_prompt, build_agent_wake_prompt
from swarm_store import (
    EXTERNAL_SENDER,
    ManagedSwarmStore,
    _format_model_display,
    derive_member_token,
    is_external_sender,
    is_remote_machine,
    normalize_machine,
)

_CODE_FENCE_RE = re.compile(r"```.*?```", re.DOTALL)
_INLINE_CODE_RE = re.compile(r"`[^`\n]+`")
_MENTION_RE = re.compile(r"(?<![A-Za-z0-9_.-])@([A-Za-z0-9][A-Za-z0-9_-]{0,23})(?![A-Za-z0-9_.-])")

DEFAULT_AUTO_WAKE_WINDOW_SEC = 60.0
DEFAULT_MAX_AUTO_WAKES_PER_WINDOW = 6
MAX_WAKE_BATCH_SIZE = 15


def parse_mentions(text: str, members: Dict[str, Any], *, sender: str = "") -> List[str]:
    """Extract ordered, deduplicated target Agent names mentioned in `text`.

    Rules:
    - Strips fenced & inline code blocks first.
    - Ignores email addresses (negative lookbehind/ahead on identifier/dot chars).
    - Expands `@all` to all non-killed members except `sender`.
    - Filters out unknown names, `sender` (no self-trigger), and `killed` members.
    """
    if not text or not members:
        return []
    cleaned = _CODE_FENCE_RE.sub(" ", str(text))
    cleaned = _INLINE_CODE_RE.sub(" ", cleaned)
    sender_low = str(sender or "").strip().lower()

    targets: List[str] = []
    seen: set[str] = set()

    def _add(name: str) -> None:
        n = name.lower()
        if n in seen or n == sender_low:
            return
        mobj = members.get(n)
        if not isinstance(mobj, dict) or mobj.get("killed"):
            return
        seen.add(n)
        targets.append(n)

    for match in _MENTION_RE.finditer(cleaned):
        token = match.group(1).lower()
        if token == "all":
            for mname in members:
                _add(str(mname))
        elif token in members:
            _add(token)
    return targets


class WakeEngine:
    """Async coalescing @mention wake scheduler with anti-loop protection."""

    def __init__(
        self,
        *,
        store: ManagedSwarmStore,
        hub: CollieHubClient,
        swarm_url_provider: Callable[[], str],
        api_token: str = "",
        ctl_cmd: Optional[str] = None,
        auto_wake_window_sec: float = DEFAULT_AUTO_WAKE_WINDOW_SEC,
        max_auto_wakes_per_window: int = DEFAULT_MAX_AUTO_WAKES_PER_WINDOW,
        wake_batch_size: int = MAX_WAKE_BATCH_SIZE,
        on_change: Optional[Callable[[], None]] = None,
    ) -> None:
        self.store = store
        self.hub = hub
        self._swarm_url_provider = swarm_url_provider
        self.api_token = str(api_token or "").strip()
        self.ctl_cmd = ctl_cmd
        self.auto_wake_window_sec = auto_wake_window_sec
        self.max_auto_wakes_per_window = max_auto_wakes_per_window
        self.wake_batch_size = max(1, int(wake_batch_size))
        self._on_change = on_change

        self._lock = threading.Lock()
        self._in_flight: set[Tuple[str, str]] = set()
        self._pending_recheck: Dict[Tuple[str, str], Tuple[str, str]] = {}  # (slug, member) -> (sender, reason)
        self._compensation_errors: Dict[Tuple[str, str], str] = {}
        self._member_stop_gen: Dict[Tuple[str, str], int] = {}
        self._stopping_members: Dict[Tuple[str, str], int] = {}
        self._auto_wake_history: Dict[Tuple[str, str], Deque[float]] = {}
        self._sync_last_at: Dict[str, float] = {}
        self._sync_in_flight: set[str] = set()
        self._sync_all_last_at: float = 0.0
        self._sync_all_in_flight: bool = False
        self.auto_sync_interval_sec: float = 5.0
        self.bg_sync_timeout_sec: float = 2.5
        self._threads: List[threading.Thread] = []
        self._closing = False

    def _ensure_local_member_token_file(self, slug: str, member: str, member_uid: str) -> str:
        if not self.api_token or not member_uid:
            return ""
        tok = derive_member_token(self.api_token, slug, member, member_uid)
        if not tok:
            return ""
        tdir = self.store.root.parent / "tokens" / slug
        tdir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(tdir.parent, 0o700)
            os.chmod(tdir, 0o700)
        except OSError:
            pass
        tfile = tdir / f"{member}.{member_uid}.token"
        tmp = tfile.with_suffix(f".tmp.{os.getpid()}.{threading.get_ident()}")
        tmp.write_text(tok + "\n", encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, tfile)
        # Clean up legacy/stale token files for replaced instances of the same member name
        for stale in tdir.glob(f"{member}*.token"):
            if stale.name in (f"{member}.token",) or (stale.name.startswith(f"{member}.") and stale.name != tfile.name):
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass
        return str(tfile)

    def list_in_flight_members(self, slug: str) -> List[str]:
        with self._lock:
            return sorted(k[1] for k in self._in_flight if k[0] == slug)

    def consume_compensation_errors(self, slug: str) -> Dict[str, str]:
        with self._lock:
            out: Dict[str, str] = {}
            for k in list(self._compensation_errors.keys()):
                if k[0] == slug:
                    out[k[1]] = self._compensation_errors.pop(k)
            return out

    def begin_member_stop(self, slug: str, member: str) -> int:
        """Mark a stop intent for `(slug, member)`, bump stop generation, and drop pending rechecks."""
        key = (slug, member.lower())
        with self._lock:
            gen = self._member_stop_gen.get(key, 0) + 1
            self._member_stop_gen[key] = gen
            self._stopping_members[key] = self._stopping_members.get(key, 0) + 1
            self._pending_recheck.pop(key, None)
            return gen

    def end_member_stop(self, slug: str, member: str) -> None:
        key = (slug, member.lower())
        with self._lock:
            cnt = self._stopping_members.get(key, 0)
            if cnt <= 1:
                self._stopping_members.pop(key, None)
            else:
                self._stopping_members[key] = cnt - 1

    def get_member_stop_gen(self, slug: str, member: str) -> int:
        key = (slug, member.lower())
        with self._lock:
            return self._member_stop_gen.get(key, 0)

    def wait_member_idle(self, slug: str, member: str, timeout: float = 8.0) -> bool:
        """Wait until any in-flight wake/spawn for `(slug, member)` finishes before stopping."""
        key = (slug, member.lower())
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                self._pending_recheck.pop(key, None)
                busy = key in self._in_flight
            if not busy:
                return True
            time.sleep(0.02)
        with self._lock:
            return key not in self._in_flight

    def consume_member_compensation_error(self, slug: str, member: str) -> str:
        key = (slug, member.lower())
        with self._lock:
            return self._compensation_errors.pop(key, "")

    def wait_swarm_idle(self, slug: str, timeout: float = 8.0) -> bool:
        """Wait until all in-flight wakes for `slug` finish (used before closing/archiving)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                # Drop queued rechecks for a closing swarm immediately
                for k in list(self._pending_recheck.keys()):
                    if k[0] == slug:
                        self._pending_recheck.pop(k, None)
                busy = any(k[0] == slug for k in self._in_flight)
            if not busy:
                return True
            time.sleep(0.02)
        with self._lock:
            for k in list(self._pending_recheck.keys()):
                if k[0] == slug:
                    self._pending_recheck.pop(k, None)
            return not any(k[0] == slug for k in self._in_flight)

    def shutdown(self, wait_timeout: float = 2.0) -> None:
        with self._lock:
            self._closing = True
            threads = [t for t in self._threads if t.is_alive()]
        deadline = time.monotonic() + wait_timeout
        for t in threads:
            rem = max(0.0, deadline - time.monotonic())
            t.join(timeout=rem)

    def wait_idle(self, timeout: float = 5.0) -> bool:
        """Wait until all currently scheduled async wakes finish (useful in tests)."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                busy = bool(self._in_flight or self._pending_recheck)
            if not busy:
                return True
            time.sleep(0.02)
        return False

    def wait_sync_idle(self, timeout: float = 5.0) -> bool:
        """Wait until all currently running background Hub state syncs finish."""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                busy = bool(self._sync_in_flight or self._sync_all_in_flight)
            if not busy:
                return True
            time.sleep(0.02)
        return False

    def _notify_change(self) -> None:
        if self._on_change is not None:
            try:
                self._on_change()
            except Exception:
                pass

    def _allow_auto_wake(
        self,
        key: Tuple[str, str],
        *,
        sender: str,
        manual: bool,
        trusted_external: bool = False,
        reason: str = "",
    ) -> bool:
        if manual or (trusted_external and is_external_sender(sender)):
            return True
        now = time.monotonic()
        extra_keys: List[Tuple[str, str]] = [key]
        if reason == "member_add" and sender:
            extra_keys.append((key[0], f"__add_by__:{sender.strip().lower()}"))
        with self._lock:
            cutoff = now - self.auto_wake_window_sec
            for k in extra_keys:
                dq = self._auto_wake_history.setdefault(k, deque())
                while dq and dq[0] < cutoff:
                    dq.popleft()
                if len(dq) >= self.max_auto_wakes_per_window:
                    return False
            for k in extra_keys:
                self._auto_wake_history[k].append(now)
            return True

    def dispatch_for_post(
        self,
        slug: str,
        *,
        sender: str,
        text: str,
        seq: int,
        trusted_external: Optional[bool] = None,
        sync: bool = False,
    ) -> Dict[str, Any]:
        """Parse `@mentions` in a newly posted message and schedule target wakes."""
        snap = self.store.get_swarm(slug)
        if not snap:
            return {"targets": [], "scheduled": [], "skipped": []}
        meta = snap["meta"]
        members = snap["members"]
        if meta.get("status") in ("closing", "archived"):
            return {"targets": [], "scheduled": [], "skipped": [str(meta.get("status"))]}

        is_trusted_ext = bool(is_external_sender(sender)) if trusted_external is None else bool(trusted_external)
        targets = parse_mentions(text, members, sender=sender)
        scheduled: List[str] = []
        skipped: List[Dict[str, str]] = []

        for member in targets:
            res = self.schedule_wake(
                slug,
                member,
                sender=sender,
                reason="mention",
                manual=is_trusted_ext,
                trusted_external=is_trusted_ext,
                sync=sync,
            )
            if res.get("scheduled") or res.get("coalesced") or res.get("ok"):
                scheduled.append(member)
            else:
                skipped.append({"member": member, "reason": str(res.get("reason") or "skipped")})

        return {"targets": targets, "scheduled": scheduled, "skipped": skipped, "seq": seq}

    def schedule_wake(
        self,
        slug: str,
        member: str,
        *,
        sender: str = EXTERNAL_SENDER,
        reason: str = "manual",
        manual: bool = True,
        trusted_external: Optional[bool] = None,
        sync: bool = False,
    ) -> Dict[str, Any]:
        """Schedule (or coalesce) a wake for `(slug, member)`."""
        snap = self.store.get_swarm(slug)
        if snap and snap["meta"].get("status") in ("closing", "archived"):
            return {"scheduled": False, "reason": str(snap["meta"].get("status"))}
        key = (slug, member.lower())
        is_trusted_ext = manual if trusted_external is None else bool(trusted_external)
        if not self._allow_auto_wake(
            key,
            sender=sender,
            manual=manual,
            trusted_external=is_trusted_ext,
            reason=reason,
        ):
            self.store.update_member(
                slug,
                member,
                {"last_error": f"auto-wake rate limit reached ({self.max_auto_wakes_per_window}/{int(self.auto_wake_window_sec)}s)"},
            )
            return {"scheduled": False, "reason": "loop_guard"}

        with self._lock:
            if self._closing:
                return {"scheduled": False, "reason": "shutting_down"}
            if self._stopping_members.get(key, 0) > 0:
                return {"scheduled": False, "reason": "stopping"}
            if key in self._in_flight:
                self._pending_recheck[key] = (sender, reason)
                return {"scheduled": False, "coalesced": True, "reason": "in_flight"}
            self._in_flight.add(key)

        if sync:
            result = self._run_wake_loop(slug, member.lower(), sender=sender, reason=reason)
            return {"scheduled": True, **result}

        th = threading.Thread(
            target=self._run_wake_loop,
            args=(slug, member.lower()),
            kwargs={"sender": sender, "reason": reason},
            daemon=True,
            name=f"swarm-wake-{slug[:10]}-{member}",
        )
        with self._lock:
            self._threads = [t for t in self._threads if t.is_alive()]
            self._threads.append(th)
        th.start()
        return {"scheduled": True, "async": True}

    def _run_wake_loop(self, slug: str, member: str, *, sender: str, reason: str) -> Dict[str, Any]:
        key = (slug, member)
        cur_sender = sender
        cur_reason = reason
        last_result: Dict[str, Any] = {"ok": False}
        try:
            while True:
                last_result = self._execute_single_wake(slug, member, sender=cur_sender, reason=cur_reason)
                with self._lock:
                    pending = self._pending_recheck.pop(key, None)
                    if pending is None or self._closing or self._stopping_members.get(key, 0) > 0:
                        self._in_flight.discard(key)
                        break
                    cur_sender, cur_reason = pending
                # Only re-wake if newer unread posts actually arrived after last_wake_seq
                snap = self.store.get_swarm(slug)
                if not snap or snap["meta"].get("status") in ("closing", "archived"):
                    with self._lock:
                        self._in_flight.discard(key)
                    break
                mobj = snap["members"].get(member)
                if not isinstance(mobj, dict) or mobj.get("killed"):
                    with self._lock:
                        self._in_flight.discard(key)
                    break
                head_seq = int(snap.get("head_seq") or 0)
                last_wake_seq = int(mobj.get("last_wake_seq") or 0)
                if cur_reason != "manual" and head_seq <= last_wake_seq:
                    with self._lock:
                        self._in_flight.discard(key)
                    break
        except Exception as exc:
            sys.stderr.write(f"[agy-swarm-viewer] wake error ({slug}/{member}): {exc}\n")
            with self._lock:
                self._in_flight.discard(key)
                self._pending_recheck.pop(key, None)
            last_result = {"ok": False, "error": str(exc)}
        return last_result

    def _execute_single_wake(self, slug: str, member: str, *, sender: str, reason: str) -> Dict[str, Any]:
        key = (slug, member)
        with self._lock:
            if self._stopping_members.get(key, 0) > 0:
                return {"ok": False, "error": "agent stopping"}
            start_stop_gen = self._member_stop_gen.get(key, 0)

        snap = self.store.get_swarm(slug)
        if not snap:
            return {"ok": False, "error": "swarm not found"}
        meta = snap["meta"]
        members = snap["members"]
        if meta.get("status") in ("closing", "archived"):
            return {"ok": False, "error": f"swarm {meta.get('status')}"}
        mobj = members.get(member)
        if not isinstance(mobj, dict) or mobj.get("killed"):
            return {"ok": False, "error": "agent killed or missing"}

        last_wake_seq = int(mobj.get("last_wake_seq") or 0)
        unread_batch, head_seq, remaining_unread = self.store.read_board_asc(
            slug,
            after_seq=last_wake_seq,
            limit=self.wake_batch_size,
        )
        all_msgs, _ = self.store.read_board(slug, after_seq=0, limit=50)
        if not unread_batch and all_msgs:
            unread_batch = all_msgs[-3:]
            delivered_seq = head_seq
            remaining_unread = 0
        else:
            delivered_seq = int(unread_batch[-1].get("seq") or last_wake_seq) if unread_batch else head_seq

        swarm_url = self._swarm_url_provider()
        worker_name = str(mobj.get("collie_worker") or f"sw-{slug[-8:]}-{member}")
        spawned = bool(mobj.get("spawned"))
        member_uid = str(mobj.get("member_uid") or "").strip()
        member_machine = str(mobj.get("machine") or "").strip()
        is_remote = is_remote_machine(member_machine)
        if is_remote:
            member_cwd = str(mobj.get("cwd") or "").strip()
            member_token = derive_member_token(self.api_token, slug, member, member_uid) if (self.api_token and member_uid) else ""
            member_token_file = ""
        else:
            member_cwd = str(mobj.get("cwd") or meta.get("cwd") or "").strip()
            member_token = ""
            member_token_file = (
                self._ensure_local_member_token_file(slug, member, member_uid)
                if (self.api_token and member_uid)
                else ""
            )

        init_prompt = build_agent_initial_prompt(
            meta=meta,
            members=members,
            member_name=member,
            member_info=mobj,
            recent_messages=unread_batch,
            swarm_url=swarm_url,
            ctl_cmd=self.ctl_cmd,
            member_token=member_token,
            member_token_file=member_token_file,
            remaining_unread=remaining_unread,
        )

        # Capture whether a prior uncertain spawn attempt already happened before this call.
        # Persist `spawn_attempted` BEFORE the Hub call so even if the HTTP response is lost/truncated,
        # `close`/`stop` will ALWAYS probe/stop `worker_name` on Collie Hub instead of silently skipping it.
        was_spawn_attempted = bool(mobj.get("spawn_attempted"))
        if not spawned or not was_spawn_attempted:
            self.store.update_member(
                slug,
                member,
                {
                    "collie_worker": worker_name,
                    "spawn_attempted": True,
                },
            )

        try:
            if not spawned:
                resp = self.hub.spawn_agent(
                    name=worker_name,
                    task=init_prompt,
                    kind=str(mobj.get("kind") or meta.get("default_kind") or "claude"),
                    cwd=member_cwd,
                    machine=member_machine,
                    label=f"{meta.get('title', slug)} · @{member}"[:64],
                    topic=str(meta.get("topic") or meta.get("title") or ""),
                    model=str(mobj.get("raw_model") or meta.get("default_model") or ""),
                    effort=str(mobj.get("effort") or meta.get("default_effort") or ""),
                    no_turn_end_wake=True,
                )
                actual_worker = str(resp.get("worker") or worker_name)
                delivery = "spawn"
                attempts = int(resp.get("_attempts") or 1)
            else:
                wake_prompt = build_agent_wake_prompt(
                    meta=meta,
                    member_name=member,
                    unread_messages=unread_batch,
                    swarm_url=swarm_url,
                    reason=reason,
                    ctl_cmd=self.ctl_cmd,
                    machine=member_machine,
                    member_token=member_token,
                    member_token_file=member_token_file,
                    remaining_unread=remaining_unread,
                )
                resp = self.hub.send_or_resume_agent(
                    worker_name=worker_name,
                    text=wake_prompt,
                    if_busy="queue",
                    no_turn_end_wake=True,
                    fallback_spawn={
                        "name": worker_name,
                        "task": init_prompt,
                        "kind": str(mobj.get("kind") or meta.get("default_kind") or "claude"),
                        "cwd": member_cwd,
                        "machine": member_machine,
                        "label": f"{meta.get('title', slug)} · @{member}"[:64],
                        "topic": str(meta.get("topic") or meta.get("title") or ""),
                        "model": str(mobj.get("raw_model") or meta.get("default_model") or ""),
                        "effort": str(mobj.get("effort") or meta.get("default_effort") or ""),
                        "no_turn_end_wake": True,
                    },
                )
                actual_worker = str(resp.get("worker") or worker_name)
                delivery = str(resp.get("_delivery") or "send")
                attempts = int(resp.get("_attempts") or 1)

            # Race guard: if swarm entered `closing`/`archived`, member was killed, or single-member
            # `stop` was requested while Hub call was in-flight, immediately compensate by stopping the worker.
            post_snap = self.store.get_swarm(slug)
            post_member = (post_snap["members"].get(member) if post_snap else None) or {}
            stop_raced = self.get_member_stop_gen(slug, member) != start_stop_gen
            if not post_snap or post_snap["meta"].get("status") in ("closing", "archived") or post_member.get("killed") or stop_raced:
                comp_err = ""
                try:
                    self.hub.stop_agent(actual_worker, force=True)
                except Exception as exc:
                    comp_err = str(exc)
                if comp_err:
                    with self._lock:
                        self._compensation_errors[(slug, member)] = comp_err
                    if post_snap and isinstance(post_member, dict):
                        self.store.update_member(
                            slug,
                            member,
                            {
                                "collie_worker": actual_worker,
                                "spawned": True,
                                "spawn_attempted": True,
                                "state": "failed",
                                "wake_mode": "mentions",
                                "last_error": f"compensation stop failed: {comp_err}"[:320],
                            },
                        )
                        self._notify_change()
                    return {
                        "ok": False,
                        "compensated_stop": False,
                        "compensation_failed": True,
                        "error": f"compensation stop failed: {comp_err}",
                    }
                with self._lock:
                    self._compensation_errors.pop((slug, member), None)
                if post_snap and isinstance(post_member, dict):
                    self.store.update_member(
                        slug,
                        member,
                        {
                            "collie_worker": actual_worker,
                            "spawned": True,
                            "spawn_attempted": False,
                            "state": "killed" if post_member.get("killed") else "stopped",
                            "wake_mode": "mentions",
                            "last_error": "",
                        },
                    )
                    self._notify_change()
                return {"ok": False, "compensated_stop": True, "error": "swarm closed or member killed during wake"}

            # Reflect actual Hub placement (machine / cwd) when returned by spawn
            member_updates: Dict[str, Any] = {
                "collie_worker": actual_worker,
                "spawned": True,
                "spawn_attempted": True,
                "state": "working",
                "wake_mode": "working",
                "last_wake_seq": delivered_seq,
                "last_read_seq": delivered_seq,
                "last_wake_at": round(time.time(), 3),
                "last_error": "",
            }
            resp_machine = str(resp.get("machine") or "").strip()
            if resp_machine:
                try:
                    norm_m = normalize_machine(resp_machine)
                    member_updates["machine"] = norm_m
                    mkind = str(mobj.get("kind") or meta.get("default_kind") or "claude")
                    mmodel = str(mobj.get("raw_model") or meta.get("default_model") or "")
                    member_updates["model"] = _format_model_display(mkind, mmodel, norm_m)
                except ValueError:
                    pass
            resp_cwd = str(resp.get("cwd") or "").strip()
            if resp_cwd and not member_cwd:
                member_updates["cwd"] = resp_cwd

            self.store.update_member(slug, member, member_updates)
            # If unread posts were paginated, queue follow-up check so remaining posts are delivered in order
            if remaining_unread > 0 and delivered_seq < head_seq:
                with self._lock:
                    if not self._closing and (slug, member) not in self._pending_recheck:
                        self._pending_recheck[(slug, member)] = (sender, "mention")
            self._notify_change()
            return {
                "ok": True,
                "delivery": delivery,
                "worker": actual_worker,
                "seq": delivered_seq,
                "remaining_unread": remaining_unread,
                "attempts": attempts,
            }
        except Exception as exc:
            # Deterministic business/client rejection on a *fresh* initial spawn (e.g. 409 duplicate
            # worker owned by another swarm, 400/422 invalid params, 401/403/404): Hub definitely did
            # NOT create this worker for us. Clear `spawn_attempted` and NEVER call `stop_agent` on a
            # worker we do not own! However, if `was_spawn_attempted` was ALREADY True before this
            # retry (e.g. prior spawn dropped its response after Hub started our worker), keep
            # `spawn_attempted = True` so close/stop still cleans up our worker.
            deterministic_spawn_reject = (
                not spawned
                and not was_spawn_attempted
                and isinstance(exc, HubAPIError)
                and exc.status in (400, 401, 403, 404, 409, 422)
            )
            post_snap = self.store.get_swarm(slug)
            post_member = (post_snap["members"].get(member) if post_snap else None) or {}
            stop_raced = self.get_member_stop_gen(slug, member) != start_stop_gen
            must_stop = (
                not post_snap
                or post_snap["meta"].get("status") in ("closing", "archived")
                or post_member.get("killed")
                or stop_raced
            )
            if deterministic_spawn_reject:
                with self._lock:
                    self._compensation_errors.pop((slug, member), None)
                if post_snap and isinstance(post_member, dict):
                    next_state = ("killed" if post_member.get("killed") else "stopped") if must_stop else "failed"
                    self.store.update_member(
                        slug,
                        member,
                        {
                            "collie_worker": worker_name,
                            "spawn_attempted": False,
                            "state": next_state,
                            "wake_mode": "mentions",
                            "last_error": "" if must_stop else str(exc)[:320],
                        },
                    )
                    self._notify_change()
                return {"ok": False, "spawn_rejected": True, "error": str(exc), "status": exc.status}

            # Uncertain/transport failure (or already-spawned worker): Hub may have started `worker_name`.
            # If closing/archived/killed/stop raced mid-flight, compensate immediately!
            if must_stop:
                comp_err = ""
                try:
                    self.hub.stop_agent(worker_name, force=True)
                except Exception as comp_exc:
                    comp_err = str(comp_exc)
                if comp_err:
                    with self._lock:
                        self._compensation_errors[(slug, member)] = comp_err
                    if post_snap and isinstance(post_member, dict):
                        self.store.update_member(
                            slug,
                            member,
                            {
                                "collie_worker": worker_name,
                                "spawn_attempted": True,
                                "state": "failed",
                                "wake_mode": "mentions",
                                "last_error": f"compensation stop failed after lost wake response: {comp_err}"[:320],
                            },
                        )
                        self._notify_change()
                    return {
                        "ok": False,
                        "compensated_stop": False,
                        "compensation_failed": True,
                        "error": f"compensation stop failed: {comp_err}",
                    }
                with self._lock:
                    self._compensation_errors.pop((slug, member), None)
                if post_snap and isinstance(post_member, dict):
                    self.store.update_member(
                        slug,
                        member,
                        {
                            "collie_worker": worker_name,
                            "spawn_attempted": False,
                            "state": "killed" if post_member.get("killed") else "stopped",
                            "wake_mode": "mentions",
                            "last_error": "",
                        },
                    )
                    self._notify_change()
                return {"ok": False, "compensated_stop": True, "error": str(exc)}

            status_code = exc.status if isinstance(exc, HubAPIError) else 503
            self.store.update_member(
                slug,
                member,
                {
                    "collie_worker": worker_name,
                    "spawn_attempted": True,
                    "state": "failed" if not spawned else str(mobj.get("state") or "waiting"),
                    "last_error": str(exc)[:320],
                },
            )
            self._notify_change()
            return {"ok": False, "error": str(exc), "status": status_code}

    def sync_swarm_states(
        self,
        slug: str,
        *,
        min_interval_sec: float = 0.0,
        timeout: float = 5.0,
        _already_reserved: bool = False,
    ) -> Dict[str, Any]:
        """Pull live Agent states from Collie Hub into `members.json` with CAS race protection & throttling."""
        if not _already_reserved:
            now_mono = time.monotonic()
            with self._lock:
                if slug in self._sync_in_flight:
                    return {"ok": True, "updated": {}, "throttled": True}
                if min_interval_sec > 0.0 and (now_mono - self._sync_last_at.get(slug, 0.0)) < min_interval_sec:
                    return {"ok": True, "updated": {}, "throttled": True}
                self._sync_in_flight.add(slug)

        try:
            snap = self.store.get_swarm(slug)
            if not snap:
                if min_interval_sec > 0.0 or _already_reserved:
                    return {"ok": False, "updated": {}, "error": f"swarm {slug!r} not found"}
                raise KeyError(f"swarm {slug!r} not found")
            if snap["meta"].get("status") in ("closing", "archived"):
                return {"ok": True, "updated": {}}
            if not self.hub.is_configured():
                return {"ok": True, "updated": {}}

            updated: Dict[str, str] = {}
            now_wall = time.time()
            for mname, mobj in snap["members"].items():
                if not isinstance(mobj, dict) or mobj.get("killed") or not mobj.get("spawned"):
                    continue
                with self._lock:
                    if (slug, mname) in self._in_flight:
                        continue
                wname = str(mobj.get("collie_worker") or "").strip()
                if not wname:
                    continue
                expected_rev = int(mobj.get("state_rev") or 0)
                expected_state = str(mobj.get("state") or "")
                expected_member_uid = str(mobj.get("member_uid") or "")
                try:
                    wk = self.hub.get_worker(wname, timeout=timeout)
                except Exception:
                    continue
                with self._lock:
                    if (slug, mname) in self._in_flight:
                        continue
                if wk is None:
                    # Worker vanished from Hub (404); if not just freshly spawned, reflect stopped state.
                    last_wake_at = float(mobj.get("last_wake_at") or 0.0)
                    if (now_wall - last_wake_at) > 5.0:
                        next_state, next_wm = "stopped", "mentions"
                    else:
                        continue
                else:
                    raw_st = str(wk.get("status") or "").strip().lower()
                    ended = bool(wk.get("ended"))
                    stopped = bool(wk.get("stopped"))
                    has_session = bool(str(wk.get("session") or "").strip())
                    if raw_st in ("failed", "error"):
                        next_state, next_wm = "failed", "mentions"
                    elif ended or stopped or raw_st in ("gone", "stopped", "done"):
                        next_state = "hibernated" if has_session else "stopped"
                        next_wm = "mentions"
                    elif raw_st in ("idle", "waiting", "blocked", "hibernated"):
                        next_state, next_wm = "waiting", "mentions"
                    else:
                        next_state, next_wm = "working", "working"
                if next_state != expected_state or next_wm != mobj.get("wake_mode"):
                    applied = self.store.sync_update_member_if_unchanged(
                        slug,
                        mname,
                        expected_rev=expected_rev,
                        expected_state=expected_state,
                        expected_member_uid=expected_member_uid,
                        updates={"state": next_state, "wake_mode": next_wm},
                    )
                    if applied:
                        updated[mname] = next_state
            if updated:
                self._notify_change()
            return {"ok": True, "updated": updated}
        finally:
            with self._lock:
                self._sync_in_flight.discard(slug)
                self._sync_last_at[slug] = time.monotonic()

    def trigger_sync_swarm_states_async(self, slug: str, *, min_interval_sec: Optional[float] = None) -> bool:
        """Non-blocking throttled background sync for one Managed Swarm (never blocks HTTP reads)."""
        if not self.hub.is_configured():
            return False
        interval = self.auto_sync_interval_sec if min_interval_sec is None else max(0.0, float(min_interval_sec))
        now_mono = time.monotonic()
        with self._lock:
            if self._closing or slug in self._sync_in_flight:
                return False
            if interval > 0.0 and (now_mono - self._sync_last_at.get(slug, 0.0)) < interval:
                return False
            self._sync_in_flight.add(slug)

        def _worker() -> None:
            try:
                self.sync_swarm_states(
                    slug,
                    min_interval_sec=0.0,
                    timeout=self.bg_sync_timeout_sec,
                    _already_reserved=True,
                )
            except Exception:
                with self._lock:
                    self._sync_in_flight.discard(slug)

        th = threading.Thread(target=_worker, daemon=True, name=f"swarm-sync-{slug[:12]}")
        with self._lock:
            self._threads = [t for t in self._threads if t.is_alive()]
            self._threads.append(th)
        th.start()
        return True

    def sync_active_swarms(
        self,
        *,
        min_interval_sec: Optional[float] = None,
        force: bool = False,
        timeout: float = 5.0,
        _already_reserved: bool = False,
    ) -> Dict[str, Any]:
        """Throttled batch sync of all non-archived Managed Swarms against Collie Hub."""
        if not self.hub.is_configured():
            if _already_reserved:
                with self._lock:
                    self._sync_all_in_flight = False
            return {"ok": True, "synced": 0, "updated": {}}
        interval = 0.0 if force else (self.auto_sync_interval_sec if min_interval_sec is None else max(0.0, float(min_interval_sec)))
        if not _already_reserved:
            now_mono = time.monotonic()
            with self._lock:
                if self._sync_all_in_flight:
                    return {"ok": True, "synced": 0, "updated": {}, "throttled": True}
                if interval > 0.0 and (now_mono - self._sync_all_last_at) < interval:
                    return {"ok": True, "synced": 0, "updated": {}, "throttled": True}
                self._sync_all_in_flight = True

        try:
            synced = 0
            all_updated: Dict[str, Dict[str, str]] = {}
            try:
                swarms = self.store.list_swarms()
            except Exception:
                return {"ok": False, "synced": 0, "updated": {}}
            for s in swarms:
                if s.get("managed_status") in ("closing", "archived"):
                    continue
                slug = str(s.get("slug") or "")
                if not slug:
                    continue
                try:
                    res = self.sync_swarm_states(slug, min_interval_sec=interval, timeout=timeout)
                except Exception:
                    continue
                if not res.get("throttled"):
                    synced += 1
                upd = res.get("updated") or {}
                if upd:
                    all_updated[slug] = upd
            return {"ok": True, "synced": synced, "updated": all_updated}
        finally:
            with self._lock:
                self._sync_all_in_flight = False
                self._sync_all_last_at = time.monotonic()

    def trigger_sync_active_swarms_async(self, *, min_interval_sec: Optional[float] = None) -> bool:
        """Non-blocking throttled background batch sync (never blocks `get_discovery` / `/api/swarms`)."""
        if not self.hub.is_configured():
            return False
        interval = self.auto_sync_interval_sec if min_interval_sec is None else max(0.0, float(min_interval_sec))
        now_mono = time.monotonic()
        with self._lock:
            if self._closing or self._sync_all_in_flight:
                return False
            if interval > 0.0 and (now_mono - self._sync_all_last_at) < interval:
                return False
            self._sync_all_in_flight = True

        def _worker() -> None:
            try:
                self.sync_active_swarms(
                    min_interval_sec=interval,
                    force=False,
                    timeout=self.bg_sync_timeout_sec,
                    _already_reserved=True,
                )
            except Exception:
                with self._lock:
                    self._sync_all_in_flight = False

        th = threading.Thread(target=_worker, daemon=True, name="swarm-sync-all")
        with self._lock:
            self._threads = [t for t in self._threads if t.is_alive()]
            self._threads.append(th)
        th.start()
        return True
