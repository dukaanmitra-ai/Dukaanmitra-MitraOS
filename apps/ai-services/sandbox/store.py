"""
DukaanMitra AI Engineering Sandbox - SQLite Persistence Store
Persists immutable sandbox audit events and maker-checker approval tickets
using the active DUKAANMITRA_DB SQLite database.
"""

import json
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_db_path() -> str:
    return os.getenv("DUKAANMITRA_DB", os.path.join(AI_SERVICES_DIR, "dukaanmitra.db"))


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(get_db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_sandbox_db(conn: Optional[sqlite3.Connection] = None) -> None:
    """Initializes sandbox_audit_events and sandbox_approvals tables in SQLite."""
    owns_conn = conn is None
    if owns_conn:
        conn = get_connection()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS sandbox_audit_events (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                run_id TEXT,
                actor_id TEXT NOT NULL,
                actor_type TEXT NOT NULL CHECK (actor_type IN ('human', 'ai_agent', 'system', 'webhook')),
                event_type TEXT NOT NULL,
                action TEXT NOT NULL,
                status TEXT NOT NULL CHECK (status IN ('SUCCESS', 'COMPLETED', 'APPROVAL_REQUIRED', 'REJECTED', 'APPROVED', 'FAILED')),
                payload_json TEXT NOT NULL DEFAULT '{}',
                reasoning_json TEXT NOT NULL DEFAULT '[]',
                ip_address TEXT,
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sandbox_audit_tenant
                ON sandbox_audit_events(tenant_id, created_at);

            CREATE TABLE IF NOT EXISTS sandbox_approvals (
                id TEXT PRIMARY KEY,
                tenant_id TEXT NOT NULL,
                run_id TEXT NOT NULL,
                requested_by_agent TEXT NOT NULL,
                requested_by_user TEXT NOT NULL,
                action_proposed TEXT NOT NULL,
                payload_json TEXT NOT NULL DEFAULT '{}',
                status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED')),
                approved_by_user TEXT,
                decision_notes TEXT,
                created_at TEXT NOT NULL,
                resolved_at TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_sandbox_approvals_tenant
                ON sandbox_approvals(tenant_id, status);
            """
        )
        if owns_conn:
            conn.commit()
    finally:
        if owns_conn:
            conn.close()


def record_audit_event(
    conn: sqlite3.Connection,
    *,
    tenant_id: str,
    actor_id: str,
    actor_type: str,
    event_type: str,
    action: str,
    status: str,
    payload: Optional[Dict[str, Any]] = None,
    reasoning: Optional[List[Any]] = None,
    run_id: Optional[str] = None,
    ip_address: Optional[str] = None,
) -> str:
    """Inserts an audit event into sandbox_audit_events (caller commits)."""
    event_id = f"aud_{uuid.uuid4().hex[:12]}"
    conn.execute(
        """
        INSERT INTO sandbox_audit_events (
            id, tenant_id, run_id, actor_id, actor_type, event_type,
            action, status, payload_json, reasoning_json, ip_address, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            event_id,
            tenant_id,
            run_id,
            actor_id,
            actor_type,
            event_type,
            action,
            status,
            json.dumps(payload or {}, ensure_ascii=False, default=str),
            json.dumps(reasoning or [], ensure_ascii=False, default=str),
            ip_address,
            utc_now(),
        ),
    )
    return event_id


def create_approval_ticket(
    conn: sqlite3.Connection,
    *,
    ticket_id: str,
    tenant_id: str,
    run_id: str,
    requested_by_agent: str,
    requested_by_user: str,
    action_proposed: str,
    payload: Optional[Dict[str, Any]] = None,
) -> str:
    """Persists a pending approval ticket into sandbox_approvals (caller commits)."""
    conn.execute(
        """
        INSERT INTO sandbox_approvals (
            id, tenant_id, run_id, requested_by_agent, requested_by_user,
            action_proposed, payload_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
        """,
        (
            ticket_id,
            tenant_id,
            run_id,
            requested_by_agent,
            requested_by_user,
            action_proposed,
            json.dumps(payload or {}, ensure_ascii=False, default=str),
            utc_now(),
        ),
    )
    return ticket_id


def get_approval_ticket(conn: sqlite3.Connection, ticket_id: str) -> Optional[Dict[str, Any]]:
    row = conn.execute(
        "SELECT * FROM sandbox_approvals WHERE id = ?",
        (ticket_id,),
    ).fetchone()
    return dict(row) if row else None


def resolve_approval_ticket(
    conn: sqlite3.Connection,
    *,
    ticket_id: str,
    status: str,
    approved_by_user: str,
    decision_notes: Optional[str] = None,
) -> Optional[str]:
    """
    Atomically resolves a PENDING approval ticket.
    Returns the resolved_at timestamp if updated, or None if already resolved.
    """
    resolved_at = utc_now()
    cur = conn.execute(
        """
        UPDATE sandbox_approvals
        SET status = ?, approved_by_user = ?, decision_notes = ?, resolved_at = ?
        WHERE id = ? AND status = 'PENDING'
        """,
        (status, approved_by_user, decision_notes, resolved_at, ticket_id),
    )
    if cur.rowcount == 0:
        return None
    return resolved_at
