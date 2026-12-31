"""SQLite state + audit event persistence layer with atomic BEGIN IMMEDIATE transactions."""

from __future__ import annotations

import json
import os
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Iterator, List, Mapping, Optional, Tuple


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


SCHEMA_VERSION = 4

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    workflow_version TEXT NOT NULL,
    workflow_name TEXT NOT NULL,
    workflow_snapshot_json TEXT NOT NULL,
    inputs_json TEXT NOT NULL,
    status TEXT NOT NULL,
    run_dir TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT,
    error TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_workflow_id ON runs(workflow_id);
CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at DESC);

CREATE TABLE IF NOT EXISTS step_runs (
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    step_type TEXT NOT NULL,
    title TEXT NOT NULL,
    status TEXT NOT NULL,
    attempt INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 0,
    timeout_sec INTEGER,
    worker_name TEXT,
    artifact_path TEXT NOT NULL,
    summary TEXT,
    output_json TEXT,
    choice TEXT,
    decision_note TEXT,
    error TEXT,
    timed_out INTEGER NOT NULL DEFAULT 0,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL,
    claim_id TEXT,
    generation INTEGER NOT NULL DEFAULT 0,
    request_id TEXT,
    loop_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_id, step_id),
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_step_runs_run_status ON step_runs(run_id, status);

CREATE TABLE IF NOT EXISTS run_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    step_id TEXT,
    event_type TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    FOREIGN KEY (run_id) REFERENCES runs(run_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_run_events_run_id ON run_events(run_id, event_id);
"""

_ALLOWED_RUN_UPDATE_FIELDS = frozenset(
    {
        "status",
        "updated_at",
        "started_at",
        "finished_at",
        "error",
        "metadata_json",
        "workflow_snapshot_json",
        "workflow_version",
        "workflow_name",
    }
)

_ALLOWED_STEP_UPDATE_FIELDS = frozenset(
    {
        "status",
        "title",
        "step_type",
        "max_retries",
        "timeout_sec",
        "attempt",
        "worker_name",
        "artifact_path",
        "summary",
        "output_json",
        "choice",
        "decision_note",
        "error",
        "timed_out",
        "started_at",
        "finished_at",
        "updated_at",
        "claim_id",
        "generation",
        "request_id",
        "loop_count",
    }
)


class WorkflowStore:
    """Thread/process-safe SQLite store with WAL mode, schema migration, and atomic transactions."""

    def __init__(self, db_path: Path):
        self.db_path = db_path.expanduser().resolve()

    def init_db(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect(readonly=False, begin=False) as conn:
            conn.executescript(SCHEMA_SQL)
            # Forward-compatible migration for v0.1 / v0.2 databases
            cols = {
                str(r["name"])
                for r in conn.execute("PRAGMA table_info(step_runs)").fetchall()
            }
            if "claim_id" not in cols:
                conn.execute("ALTER TABLE step_runs ADD COLUMN claim_id TEXT")
            if "generation" not in cols:
                conn.execute("ALTER TABLE step_runs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0")
            if "request_id" not in cols:
                conn.execute("ALTER TABLE step_runs ADD COLUMN request_id TEXT")
            if "loop_count" not in cols:
                conn.execute("ALTER TABLE step_runs ADD COLUMN loop_count INTEGER NOT NULL DEFAULT 0")
            conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION};")
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    @contextmanager
    def _connect(self, *, readonly: bool = False, begin: bool = True) -> Iterator[sqlite3.Connection]:
        if readonly:
            uri = f"file:{self.db_path}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=10.0, isolation_level=None)
        else:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(str(self.db_path), timeout=10.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        try:
            conn.execute("PRAGMA foreign_keys = ON;")
            conn.execute("PRAGMA busy_timeout = 10000;")
            if not readonly:
                conn.execute("PRAGMA journal_mode = WAL;")
                if begin:
                    conn.execute("BEGIN IMMEDIATE")
            elif begin:
                conn.execute("BEGIN")
            yield conn
            if begin:
                if readonly:
                    conn.execute("COMMIT")
                else:
                    conn.execute("COMMIT")
        except Exception:
            if begin and conn.in_transaction:
                try:
                    conn.execute("ROLLBACK")
                except sqlite3.Error:
                    pass
            raise
        finally:
            conn.close()

    @contextmanager
    def transaction(self, *, readonly: bool = False) -> Iterator[sqlite3.Connection]:
        """Open an explicit atomic transaction (`BEGIN IMMEDIATE` for writes, snapshot `BEGIN` for reads)."""
        with self._connect(readonly=readonly, begin=True) as conn:
            yield conn

    # ---- Transaction-scoped primitives (operate on caller-managed connection) ----

    @staticmethod
    def create_run_tx(
        conn: sqlite3.Connection,
        *,
        run_id: str,
        workflow_id: str,
        workflow_version: str,
        workflow_name: str,
        workflow_snapshot: Mapping[str, Any],
        inputs: Mapping[str, Any],
        run_dir: str,
        steps: List[Dict[str, Any]],
        now: str,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> None:
        conn.execute(
            """
            INSERT INTO runs (
                run_id, workflow_id, workflow_version, workflow_name,
                workflow_snapshot_json, inputs_json, status, run_dir,
                created_at, updated_at, started_at, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                workflow_id,
                workflow_version,
                workflow_name,
                json.dumps(workflow_snapshot, ensure_ascii=False, allow_nan=False),
                json.dumps(inputs, ensure_ascii=False, allow_nan=False),
                run_dir,
                now,
                now,
                now,
                json.dumps(dict(metadata or {}), ensure_ascii=False, allow_nan=False),
            ),
        )
        for s in steps:
            conn.execute(
                """
                INSERT INTO step_runs (
                    run_id, step_id, step_type, title, status,
                    attempt, max_retries, timeout_sec, artifact_path, updated_at,
                    claim_id, generation, request_id, loop_count
                ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, NULL, 0, NULL, 0)
                """,
                (
                    run_id,
                    s["step_id"],
                    s["step_type"],
                    s["title"],
                    s["max_retries"],
                    s["timeout_sec"],
                    s["artifact_path"],
                    now,
                ),
            )
        conn.execute(
            """
            INSERT INTO run_events (run_id, step_id, event_type, payload_json, created_at)
            VALUES (?, NULL, 'run_created', ?, ?)
            """,
            (
                run_id,
                json.dumps({"workflow_id": workflow_id, "inputs": dict(inputs)}, ensure_ascii=False, allow_nan=False),
                now,
            ),
        )

    @staticmethod
    def get_run_tx(conn: sqlite3.Connection, run_id: str) -> Optional[Dict[str, Any]]:
        row = conn.execute("SELECT * FROM runs WHERE run_id = ?", (run_id,)).fetchone()
        return dict(row) if row is not None else None

    @staticmethod
    def get_step_runs_tx(conn: sqlite3.Connection, run_id: str) -> List[Dict[str, Any]]:
        rows = conn.execute(
            "SELECT * FROM step_runs WHERE run_id = ? ORDER BY rowid ASC", (run_id,)
        ).fetchall()
        return [dict(r) for r in rows]

    @staticmethod
    def get_step_run_tx(
        conn: sqlite3.Connection, run_id: str, step_id: str
    ) -> Optional[Dict[str, Any]]:
        row = conn.execute(
            "SELECT * FROM step_runs WHERE run_id = ? AND step_id = ?", (run_id, step_id)
        ).fetchone()
        return dict(row) if row is not None else None

    @staticmethod
    def get_events_tx(
        conn: sqlite3.Connection,
        run_id: str,
        *,
        limit: int = 200,
        before_id: Optional[int] = None,
        after_id: Optional[int] = None,
        step_id: Optional[str] = None,
        latest: bool = True,
    ) -> Tuple[List[Dict[str, Any]], int, bool]:
        lim = max(1, min(int(limit), 1000))
        clauses = ["run_id = ?"]
        params: List[Any] = [run_id]
        if step_id is not None:
            clauses.append("(step_id = ? OR step_id IS NULL)")
            params.append(step_id)

        total_where = " AND ".join(clauses)
        total_row = conn.execute(
            f"SELECT COUNT(*) AS cnt FROM run_events WHERE {total_where}",
            params,
        ).fetchone()
        total = int(total_row["cnt"]) if total_row is not None else 0

        if before_id is not None:
            clauses.append("event_id < ?")
            params.append(int(before_id))
        if after_id is not None:
            clauses.append("event_id > ?")
            params.append(int(after_id))
        where = " AND ".join(clauses)

        if latest and after_id is None:
            rows = conn.execute(
                f"""
                SELECT * FROM run_events
                WHERE {where}
                ORDER BY event_id DESC
                LIMIT ?
                """,
                params + [lim + 1],
            ).fetchall()
            has_more = len(rows) > lim
            rows = list(reversed(rows[:lim]))
        else:
            rows = conn.execute(
                f"""
                SELECT * FROM run_events
                WHERE {where}
                ORDER BY event_id ASC
                LIMIT ?
                """,
                params + [lim + 1],
            ).fetchall()
            has_more = len(rows) > lim
            rows = list(rows[:lim])

        return [dict(r) for r in rows], total, has_more

    @staticmethod
    def append_event_tx(
        conn: sqlite3.Connection,
        run_id: str,
        event_type: str,
        *,
        step_id: Optional[str] = None,
        payload: Optional[Mapping[str, Any]] = None,
        now: Optional[str] = None,
    ) -> None:
        ts = now or utc_now_iso()
        conn.execute(
            """
            INSERT INTO run_events (run_id, step_id, event_type, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (
                run_id,
                step_id,
                event_type,
                json.dumps(dict(payload or {}), ensure_ascii=False, allow_nan=False),
                ts,
            ),
        )

    @staticmethod
    def update_run_tx(
        conn: sqlite3.Connection,
        run_id: str,
        fields: Mapping[str, Any],
        *,
        expected_status: Optional[str] = None,
        now: Optional[str] = None,
    ) -> int:
        if not fields:
            return 0
        data = dict(fields)
        data["updated_at"] = now or utc_now_iso()
        invalid = set(data) - _ALLOWED_RUN_UPDATE_FIELDS
        if invalid:
            raise ValueError(f"非法 runs 更新字段: {invalid}")
        cols = ", ".join(f"{k} = ?" for k in data)
        vals = list(data.values()) + [run_id]
        sql = f"UPDATE runs SET {cols} WHERE run_id = ?"
        if expected_status is not None:
            sql += " AND status = ?"
            vals.append(expected_status)
        cur = conn.execute(sql, vals)
        return int(cur.rowcount)

    @staticmethod
    def update_step_tx(
        conn: sqlite3.Connection,
        run_id: str,
        step_id: str,
        fields: Mapping[str, Any],
        *,
        expected_status: Optional[str] = None,
        expected_attempt: Optional[int] = None,
        now: Optional[str] = None,
    ) -> int:
        if not fields:
            return 0
        data = dict(fields)
        data["updated_at"] = now or utc_now_iso()
        invalid = set(data) - _ALLOWED_STEP_UPDATE_FIELDS
        if invalid:
            raise ValueError(f"非法 step_runs 更新字段: {invalid}")
        cols = ", ".join(f"{k} = ?" for k in data)
        vals: List[Any] = list(data.values()) + [run_id, step_id]
        sql = f"UPDATE step_runs SET {cols} WHERE run_id = ? AND step_id = ?"
        if expected_status is not None:
            sql += " AND status = ?"
            vals.append(expected_status)
        if expected_attempt is not None:
            sql += " AND attempt = ?"
            vals.append(int(expected_attempt))
        cur = conn.execute(sql, vals)
        return int(cur.rowcount)

    @staticmethod
    def insert_step_run_tx(
        conn: sqlite3.Connection,
        *,
        run_id: str,
        step_id: str,
        step_type: str,
        title: str,
        max_retries: int,
        timeout_sec: Optional[int],
        artifact_path: str,
        now: str,
        generation: int = 0,
    ) -> None:
        conn.execute(
            """
            INSERT INTO step_runs (
                run_id, step_id, step_type, title, status,
                attempt, max_retries, timeout_sec, artifact_path, updated_at,
                claim_id, generation, request_id, loop_count
            ) VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, NULL, ?, NULL, 0)
            """,
            (
                run_id,
                step_id,
                step_type,
                title,
                max_retries,
                timeout_sec,
                artifact_path,
                now,
                generation,
            ),
        )

    @staticmethod
    def delete_step_run_tx(conn: sqlite3.Connection, run_id: str, step_id: str) -> int:
        cur = conn.execute(
            "DELETE FROM step_runs WHERE run_id = ? AND step_id = ?",
            (run_id, step_id),
        )
        return int(cur.rowcount)

    # ---- Convenience standalone operations ----

    def create_run(
        self,
        *,
        run_id: str,
        workflow_id: str,
        workflow_version: str,
        workflow_name: str,
        workflow_snapshot: Mapping[str, Any],
        inputs: Mapping[str, Any],
        run_dir: str,
        steps: List[Dict[str, Any]],
        now: str,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> None:
        self.init_db()
        with self.transaction(readonly=False) as conn:
            self.create_run_tx(
                conn,
                run_id=run_id,
                workflow_id=workflow_id,
                workflow_version=workflow_version,
                workflow_name=workflow_name,
                workflow_snapshot=workflow_snapshot,
                inputs=inputs,
                run_dir=run_dir,
                steps=steps,
                now=now,
                metadata=metadata,
            )

    def get_run(self, run_id: str, *, readonly: bool = False) -> Optional[Dict[str, Any]]:
        if not self.db_path.exists():
            return None
        with self.transaction(readonly=readonly) as conn:
            return self.get_run_tx(conn, run_id)

    def get_step_runs(self, run_id: str, *, readonly: bool = False) -> List[Dict[str, Any]]:
        if not self.db_path.exists():
            return []
        with self.transaction(readonly=readonly) as conn:
            return self.get_step_runs_tx(conn, run_id)

    def get_step_run(self, run_id: str, step_id: str, *, readonly: bool = False) -> Optional[Dict[str, Any]]:
        if not self.db_path.exists():
            return None
        with self.transaction(readonly=readonly) as conn:
            row = conn.execute(
                "SELECT * FROM step_runs WHERE run_id = ? AND step_id = ?",
                (run_id, step_id),
            ).fetchone()
            return dict(row) if row is not None else None

    def list_runs(
        self,
        *,
        status: Optional[str] = None,
        workflow_id: Optional[str] = None,
        limit: int = 50,
        readonly: bool = False,
    ) -> List[Dict[str, Any]]:
        if not self.db_path.exists():
            return []
        clauses = []
        params: List[Any] = []
        if status:
            clauses.append("status = ?")
            params.append(status)
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(max(1, min(limit, 500)))
        with self.transaction(readonly=readonly) as conn:
            rows = conn.execute(
                f"SELECT * FROM runs {where} ORDER BY created_at DESC LIMIT ?",
                params,
            ).fetchall()
            return [dict(r) for r in rows]

    def list_runs_with_steps(
        self,
        *,
        status: Optional[str] = None,
        workflow_id: Optional[str] = None,
        limit: int = 50,
        readonly: bool = False,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, List[Dict[str, Any]]]]:
        """Fetch runs and all their steps in a single read snapshot (avoids N+1 queries)."""
        if not self.db_path.exists():
            return [], {}
        clauses = []
        params: List[Any] = []
        if status:
            clauses.append("status = ?")
            params.append(status)
        if workflow_id:
            clauses.append("workflow_id = ?")
            params.append(workflow_id)
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(max(1, min(limit, 500)))
        with self.transaction(readonly=readonly) as conn:
            run_rows = [
                dict(r)
                for r in conn.execute(
                    f"SELECT * FROM runs {where} ORDER BY created_at DESC LIMIT ?",
                    params,
                ).fetchall()
            ]
            steps_by_run: Dict[str, List[Dict[str, Any]]] = {r["run_id"]: [] for r in run_rows}
            if run_rows:
                placeholders = ",".join("?" for _ in run_rows)
                rids = [r["run_id"] for r in run_rows]
                step_rows = conn.execute(
                    f"SELECT * FROM step_runs WHERE run_id IN ({placeholders}) ORDER BY rowid ASC",
                    rids,
                ).fetchall()
                for sr in step_rows:
                    steps_by_run[str(sr["run_id"])].append(dict(sr))
            return run_rows, steps_by_run

    def get_events(
        self,
        run_id: str,
        limit: int = 200,
        *,
        readonly: bool = False,
        before_id: Optional[int] = None,
        after_id: Optional[int] = None,
        step_id: Optional[str] = None,
        latest: bool = True,
    ) -> List[Dict[str, Any]]:
        if not self.db_path.exists():
            return []
        with self.transaction(readonly=readonly) as conn:
            rows, _, _ = self.get_events_tx(
                conn,
                run_id,
                limit=limit,
                before_id=before_id,
                after_id=after_id,
                step_id=step_id,
                latest=latest,
            )
            return rows

    def append_event(
        self,
        run_id: str,
        event_type: str,
        *,
        step_id: Optional[str] = None,
        payload: Optional[Mapping[str, Any]] = None,
        now: Optional[str] = None,
    ) -> None:
        with self.transaction(readonly=False) as conn:
            self.append_event_tx(conn, run_id, event_type, step_id=step_id, payload=payload, now=now)

    def update_run(self, run_id: str, fields: Mapping[str, Any], *, now: Optional[str] = None) -> None:
        with self.transaction(readonly=False) as conn:
            self.update_run_tx(conn, run_id, fields, now=now)

    def update_step(
        self,
        run_id: str,
        step_id: str,
        fields: Mapping[str, Any],
        *,
        now: Optional[str] = None,
    ) -> None:
        with self.transaction(readonly=False) as conn:
            self.update_step_tx(conn, run_id, step_id, fields, now=now)

    def delete_run(self, run_id: str) -> bool:
        if not self.db_path.exists():
            return False
        with self.transaction(readonly=False) as conn:
            cur = conn.execute("DELETE FROM runs WHERE run_id = ?", (run_id,))
            return cur.rowcount > 0

    def summary_stats_readonly(self) -> Dict[str, int]:
        """Read-only summary counters safe for `status.py` probes."""
        stats = {
            "total_runs": 0,
            "running_runs": 0,
            "waiting_gate_runs": 0,
            "paused_runs": 0,
            "active_runs": 0,
            "completed_runs": 0,
            "failed_runs": 0,
            "cancelled_runs": 0,
            "waiting_gates": 0,
            "timed_out_steps": 0,
        }
        if not self.db_path.exists():
            return stats
        with self.transaction(readonly=True) as conn:
            for row in conn.execute("SELECT status, COUNT(*) AS cnt FROM runs GROUP BY status"):
                st = str(row["status"])
                cnt = int(row["cnt"])
                stats["total_runs"] += cnt
                key = f"{st}_runs"
                if key in stats:
                    stats[key] = cnt
            stats["active_runs"] = (
                stats["running_runs"] + stats["waiting_gate_runs"] + stats["paused_runs"]
            )
            gate_row = conn.execute(
                """
                SELECT COUNT(*) AS cnt
                FROM step_runs sr
                JOIN runs r ON r.run_id = sr.run_id
                WHERE sr.status = 'waiting_gate' AND r.status IN ('running', 'waiting_gate')
                """
            ).fetchone()
            if gate_row is not None:
                stats["waiting_gates"] = int(gate_row["cnt"])
            to_row = conn.execute(
                """
                SELECT COUNT(*) AS cnt
                FROM step_runs sr
                JOIN runs r ON r.run_id = sr.run_id
                WHERE sr.timed_out = 1
                  AND sr.status IN ('running', 'failed')
                  AND r.status IN ('running', 'waiting_gate', 'paused', 'failed')
                """
            ).fetchone()
            if to_row is not None:
                stats["timed_out_steps"] = int(to_row["cnt"])
        return stats
