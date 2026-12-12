#!/usr/bin/env python3
"""
Idempotent RBAC role backfill script for SQLite and Firestore.
Migrates legacy role strings to the canonical five-tier RBAC contract:
  super_admin, sales_rep, delivery_lead, finance, client

Usage:
  python3 scripts/backfill-rbac-roles.py --sqlite apps/ai-services/dukaanmitra.db
  python3 scripts/backfill-rbac-roles.py --firestore [--dry-run]
  python3 scripts/backfill-rbac-roles.py --sqlite <path> --firestore [--dry-run]
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path
from typing import Any, Dict

REPO_ROOT = Path(__file__).resolve().parents[1]
AI_SERVICES_DIR = REPO_ROOT / "apps" / "ai-services"
if str(AI_SERVICES_DIR) not in sys.path:
    sys.path.insert(0, str(AI_SERVICES_DIR))

from rbac_contract import (  # noqa: E402
    CANONICAL_ROLE_SET,
    LEGACY_ROLE_ALIASES,
    resolve_role,
    verify_contract_checksum,
)


def _table_exists(conn: sqlite3.Connection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table_name,),
    ).fetchone()
    return row is not None


def backfill_sqlite(db_path: Path, dry_run: bool = False) -> Dict[str, Any]:
    if not db_path.exists():
        raise FileNotFoundError(f"SQLite database not found: {db_path}")

    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")

    summary: Dict[str, Any] = {
        "db_path": str(db_path),
        "dry_run": dry_run,
        "rebuilt_users_table": False,
        "users_to_migrate": 0,
        "auth_tokens_to_migrate": 0,
        "channel_links_to_migrate": 0,
        "unknown_roles": [],
    }

    try:
        users_meta = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='users'"
        ).fetchone()
        users_sql = (users_meta["sql"] if users_meta else "") or ""
        needs_rebuild = bool(users_meta) and (
            "'super_admin'" not in users_sql or "'owner'" in users_sql
        )

        if _table_exists(conn, "users"):
            for row in conn.execute("SELECT id, role FROM users").fetchall():
                canonical = resolve_role(row["role"], allow_legacy_aliases=True)
                if not canonical:
                    summary["unknown_roles"].append({"table": "users", "id": row["id"], "role": row["role"]})
                elif canonical != row["role"]:
                    summary["users_to_migrate"] += 1

        if _table_exists(conn, "auth_tokens"):
            for row in conn.execute("SELECT token, role FROM auth_tokens").fetchall():
                canonical = resolve_role(row["role"], allow_legacy_aliases=True)
                if not canonical:
                    summary["unknown_roles"].append({"table": "auth_tokens", "id": row["token"], "role": row["role"]})
                elif canonical != row["role"]:
                    summary["auth_tokens_to_migrate"] += 1

        if _table_exists(conn, "channel_links"):
            for row in conn.execute("SELECT id, role FROM channel_links").fetchall():
                canonical = resolve_role(row["role"], allow_legacy_aliases=True)
                if not canonical:
                    summary["unknown_roles"].append({"table": "channel_links", "id": row["id"], "role": row["role"]})
                elif canonical != row["role"]:
                    summary["channel_links_to_migrate"] += 1

        if summary["unknown_roles"]:
            raise ValueError(f"Unmapped roles found: {summary['unknown_roles']}")

        if dry_run:
            summary["rebuilt_users_table"] = needs_rebuild
            return summary

        conn.execute("BEGIN")
        conn.execute("PRAGMA defer_foreign_keys=ON")

        if needs_rebuild:
            conn.execute("""
                CREATE TABLE users_rbac_new(
                  id TEXT PRIMARY KEY,
                  business_id TEXT NOT NULL,
                  display_name TEXT NOT NULL,
                  role TEXT NOT NULL CHECK(role IN ('super_admin','sales_rep','delivery_lead','finance','client')),
                  created_at TEXT NOT NULL,
                  FOREIGN KEY(business_id) REFERENCES businesses(id)
                )
            """)
            for row in conn.execute(
                "SELECT id, business_id, display_name, role, created_at FROM users"
            ).fetchall():
                canonical = resolve_role(row["role"], allow_legacy_aliases=True)
                conn.execute(
                    "INSERT INTO users_rbac_new(id, business_id, display_name, role, created_at) VALUES(?,?,?,?,?)",
                    (row["id"], row["business_id"], row["display_name"], canonical, row["created_at"]),
                )
            conn.execute("DROP TABLE users")
            conn.execute("ALTER TABLE users_rbac_new RENAME TO users")
            summary["rebuilt_users_table"] = True

        if _table_exists(conn, "auth_tokens"):
            for legacy, canonical in LEGACY_ROLE_ALIASES.items():
                conn.execute(
                    "UPDATE auth_tokens SET role=? WHERE LOWER(role)=?",
                    (canonical, legacy),
                )

        if _table_exists(conn, "channel_links"):
            for legacy, canonical in LEGACY_ROLE_ALIASES.items():
                conn.execute(
                    "UPDATE channel_links SET role=? WHERE LOWER(role)=?",
                    (canonical, legacy),
                )

        fk_violations = conn.execute("PRAGMA foreign_key_check").fetchall()
        if fk_violations:
            conn.rollback()
            raise RuntimeError(f"Foreign key violations detected: {[dict(v) for v in fk_violations]}")

        conn.commit()
        return summary
    except Exception:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        conn.close()


def backfill_firestore(dry_run: bool = False) -> Dict[str, Any]:
    import firebase_admin  # type: ignore
    from firebase_admin import firestore  # type: ignore

    if not firebase_admin._apps:
        firebase_admin.initialize_app()

    client = firestore.client()
    users_ref = client.collection("users")

    summary: Dict[str, Any] = {
        "dry_run": dry_run,
        "scanned": 0,
        "migrated": 0,
        "already_canonical": 0,
        "unknown_roles": [],
    }

    batch = client.batch()
    pending_writes = 0

    for doc_snap in users_ref.stream():
        summary["scanned"] += 1
        data = doc_snap.to_dict() or {}
        raw_role = data.get("role")
        if isinstance(raw_role, str) and raw_role in CANONICAL_ROLE_SET:
            summary["already_canonical"] += 1
            continue

        canonical = resolve_role(raw_role, allow_legacy_aliases=True)
        if not canonical:
            summary["unknown_roles"].append({"uid": doc_snap.id, "role": raw_role})
            continue

        summary["migrated"] += 1
        if not dry_run:
            batch.update(
                doc_snap.reference,
                {
                    "role": canonical,
                    "migratedFromRole": raw_role,
                    "rbacContractVersion": "1.0.0",
                },
            )
            pending_writes += 1
            if pending_writes >= 400:
                batch.commit()
                batch = client.batch()
                pending_writes = 0

    if not dry_run and pending_writes > 0:
        batch.commit()

    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Idempotent RBAC role backfill for SQLite and Firestore")
    parser.add_argument("--sqlite", type=str, help="Path to SQLite database file to migrate")
    parser.add_argument("--firestore", action="store_true", help="Backfill Firestore users/{uid} documents")
    parser.add_argument("--dry-run", action="store_true", help="Report planned migrations without mutating data")
    args = parser.parse_args()

    verify_contract_checksum()

    if not args.sqlite and not args.firestore:
        parser.error("Specify at least one of --sqlite <path> or --firestore")

    report: Dict[str, Any] = {}
    if args.sqlite:
        report["sqlite"] = backfill_sqlite(Path(args.sqlite), dry_run=args.dry_run)
    if args.firestore:
        report["firestore"] = backfill_firestore(dry_run=args.dry_run)

    print(json.dumps(report, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
