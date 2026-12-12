"""Backward-compatible SQLite role migration to canonical 5-tier RBAC."""

from __future__ import annotations

import sqlite3
from typing import Dict

from rbac_policy import CANONICAL_ROLE_SET, is_service_account_actor, map_legacy_role


def migrate_sqlite_roles(conn: sqlite3.Connection) -> Dict[str, int]:
    """Migrate legacy SQLite users/channel_links roles to canonical 5-tier roles.

    Maps legacy roles (`owner`, `staff`, `franchise_admin`, `manager`, `viewer`)
    without locking out active merchants, and rebuilds the `users` table if its
    CHECK constraint still references legacy roles.
    """
    migrated_users = 0
    migrated_links = 0

    table_sql_row = conn.execute(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='users'"
    ).fetchone()
    if table_sql_row:
        table_sql = table_sql_row[0] or ""
        needs_rebuild = "owner" in table_sql or "manager" in table_sql or "viewer" in table_sql
        rows = conn.execute("SELECT id, business_id, display_name, role, created_at FROM users").fetchall()

        if needs_rebuild:
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.execute("ALTER TABLE users RENAME TO users_legacy_rbac_backup")
            conn.execute(
                """
                CREATE TABLE users(
                  id TEXT PRIMARY KEY,
                  business_id TEXT NOT NULL,
                  display_name TEXT NOT NULL,
                  role TEXT NOT NULL CHECK(role IN ('super_admin','sales_rep','delivery_lead','finance','client')),
                  created_at TEXT NOT NULL,
                  FOREIGN KEY(business_id) REFERENCES businesses(id)
                )
                """
            )
            for row in rows:
                uid, bid, dname, raw_role, created_at = row[0], row[1], row[2], row[3], row[4]
                mapped = raw_role if raw_role in CANONICAL_ROLE_SET else (map_legacy_role(raw_role) or "client")
                if is_service_account_actor(uid) and mapped in ("super_admin", "finance"):
                    mapped = "client"
                if mapped != raw_role:
                    migrated_users += 1
                conn.execute(
                    "INSERT INTO users(id, business_id, display_name, role, created_at) VALUES(?,?,?,?,?)",
                    (uid, bid, dname, mapped, created_at),
                )
            conn.execute("DROP TABLE users_legacy_rbac_backup")
            conn.execute("PRAGMA foreign_keys=ON")

    link_table = conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='channel_links'"
    ).fetchone()
    if link_table:
        link_rows = conn.execute("SELECT id, external_user_id, role FROM channel_links").fetchall()
        for lrow in link_rows:
            lid, ext_id, raw_role = lrow[0], lrow[1], lrow[2]
            if raw_role not in CANONICAL_ROLE_SET:
                mapped = map_legacy_role(raw_role) or "client"
                if is_service_account_actor(ext_id) and mapped in ("super_admin", "finance"):
                    mapped = "client"
                conn.execute("UPDATE channel_links SET role=? WHERE id=?", (mapped, lid))
                migrated_links += 1

    return {"migrated_users": migrated_users, "migrated_links": migrated_links}
