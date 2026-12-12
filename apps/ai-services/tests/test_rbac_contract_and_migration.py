"""
Comprehensive tests for the canonical five-tier RBAC contract, transactional SQLite
migration, maker-checker self-approval blocking, production demo-owner guard,
and phase-two legacy alias cutoff.
"""

import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import uuid
from datetime import datetime, timedelta, timezone

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO_ROOT = os.path.dirname(os.path.dirname(AI_SERVICES_DIR))
if AI_SERVICES_DIR not in sys.path:
    sys.path.insert(0, AI_SERVICES_DIR)

from fastapi import HTTPException
import app as app_module
import mcp_server as monorepo_mcp
import rbac_contract
from sandbox.security.policy import evaluate_request
from superintelligence import (
    AuthContext,
    ProposalEngine,
    SecurityPolicyException,
    SharedAIBrain,
    init_superintelligence_db,
    utc_now,
    verify_token,
)


class TestRbacContractAndMigration(unittest.TestCase):
    def tearDown(self):
        os.environ.pop("RBAC_ALLOW_LEGACY_ALIASES", None)
        os.environ.pop("ALLOW_DEMO_OWNER", None)
        os.environ.pop("NODE_ENV", None)

    def test_01_contract_checksum_and_canonical_roles(self):
        self.assertTrue(rbac_contract.verify_contract_checksum())
        self.assertEqual(
            rbac_contract.CANONICAL_ROLES,
            ("super_admin", "sales_rep", "delivery_lead", "finance", "client"),
        )

    def test_02_sqlite_migration_preserves_fk_and_audit_and_rejects_legacy_inserts(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "legacy_test.db")
            conn = sqlite3.connect(db_path)
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON")
            now_ts = utc_now()

            # Build legacy schema with old CHECK constraint
            conn.executescript("""
                CREATE TABLE businesses(
                  id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL,
                  currency TEXT NOT NULL DEFAULT 'INR', created_at TEXT NOT NULL
                );
                CREATE TABLE users(
                  id TEXT PRIMARY KEY, business_id TEXT NOT NULL, display_name TEXT NOT NULL,
                  role TEXT NOT NULL CHECK(role IN ('owner','manager','staff','viewer')),
                  created_at TEXT NOT NULL, FOREIGN KEY(business_id) REFERENCES businesses(id)
                );
                CREATE TABLE audit_log(
                  id TEXT PRIMARY KEY, business_id TEXT NOT NULL, actor_id TEXT,
                  action TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT,
                  details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
                );
                CREATE TABLE auth_tokens(
                  token TEXT PRIMARY KEY, user_id TEXT NOT NULL, business_id TEXT NOT NULL,
                  role TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
                  FOREIGN KEY(business_id) REFERENCES businesses(id)
                );
                CREATE TABLE channel_links(
                  id TEXT PRIMARY KEY, business_id TEXT NOT NULL, channel TEXT NOT NULL,
                  external_user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'staff',
                  created_at TEXT NOT NULL, UNIQUE(channel, external_user_id)
                );
            """)

            conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", ("biz_1", "Legacy Store", "retail", "INR", now_ts))
            conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_owner", "biz_1", "Owner", "owner", now_ts))
            conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_mgr", "biz_1", "Mgr", "manager", now_ts))
            conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_staff", "biz_1", "Staff", "staff", now_ts))
            conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_view", "biz_1", "Viewer", "viewer", now_ts))
            conn.execute(
                "INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)",
                ("tok_1", "u_owner", "biz_1", "owner", now_ts, now_ts),
            )
            conn.execute(
                "INSERT INTO channel_links VALUES(?,?,?,?,?,?)",
                ("cl_1", "biz_1", "whatsapp", "+919999999999", "staff", now_ts),
            )
            conn.execute(
                "INSERT INTO audit_log VALUES(?,?,?,?,?,?,?,?)",
                ("aud_1", "biz_1", "u_owner", "business.created", "business", "biz_1", "{}", now_ts),
            )
            conn.commit()

            # Run transactional migration
            summary = app_module.migrate_users_table_rbac(conn)
            self.assertTrue(summary["rebuilt_users_table"])
            self.assertEqual(summary["users_migrated"], 4)
            self.assertEqual(summary["auth_tokens_migrated"], 1)
            self.assertEqual(summary["channel_links_migrated"], 1)

            # Verify migrated rows
            roles = {
                r["id"]: r["role"]
                for r in conn.execute("SELECT id, role FROM users").fetchall()
            }
            self.assertEqual(
                roles,
                {
                    "u_owner": "client",
                    "u_mgr": "delivery_lead",
                    "u_staff": "sales_rep",
                    "u_view": "sales_rep",
                },
            )
            self.assertEqual(
                conn.execute("SELECT role FROM auth_tokens WHERE token='tok_1'").fetchone()["role"],
                "client",
            )
            self.assertEqual(
                conn.execute("SELECT role FROM channel_links WHERE id='cl_1'").fetchone()["role"],
                "sales_rep",
            )
            # Verify audit_log preserved without data loss
            self.assertEqual(
                conn.execute("SELECT COUNT(*) c FROM audit_log").fetchone()["c"],
                1,
            )
            # Verify foreign keys intact
            self.assertEqual(conn.execute("PRAGMA foreign_key_check").fetchall(), [])

            # Verify non-canonical inserts are rejected by CHECK constraint
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO users VALUES(?,?,?,?,?)",
                    ("u_bad", "biz_1", "Legacy", "owner", now_ts),
                )
            with self.assertRaises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO users VALUES(?,?,?,?,?)",
                    ("u_bad2", "biz_1", "Unknown", "guest", now_ts),
                )

            # Verify idempotency on second run
            summary2 = app_module.migrate_users_table_rbac(conn)
            self.assertFalse(summary2["rebuilt_users_table"])
            self.assertEqual(summary2["users_migrated"], 0)
            conn.close()

            # Verify CLI backfill script runs cleanly and idempotently
            script = os.path.join(REPO_ROOT, "scripts", "backfill-rbac-roles.py")
            proc = subprocess.run(
                [sys.executable, script, "--sqlite", db_path],
                capture_output=True,
                text=True,
                check=True,
            )
            report = json.loads(proc.stdout)
            self.assertEqual(report["sqlite"]["users_to_migrate"], 0)

    def test_03_maker_checker_and_five_tier_proposal_enforcement(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            db_path = os.path.join(tmpdir, "proposal_test.db")
            old_db = app_module.DB_PATH
            app_module.DB_PATH = db_path
            try:
                app_module.init_db()
                init_superintelligence_db(db_path)
                conn = sqlite3.connect(db_path)
                conn.row_factory = sqlite3.Row
                conn.execute("PRAGMA foreign_keys=ON")
                now_ts = utc_now()

                conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", ("biz_a", "Shop A", "retail", "INR", now_ts))
                conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", ("biz_b", "Shop B", "retail", "INR", now_ts))
                conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_client", "biz_a", "Client", "client", now_ts))
                conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_fin", "biz_a", "Finance", "finance", now_ts))
                conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_sales", "biz_a", "Sales", "sales_rep", now_ts))
                conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_deliv", "biz_a", "Delivery", "delivery_lead", now_ts))
                conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", ("u_fin_b", "biz_b", "Finance B", "finance", now_ts))
                conn.execute(
                    "INSERT INTO customers VALUES(?,?,?,?,?,?,?)",
                    ("cust_1", "biz_a", "Ramesh", "9876543210", 0.0, now_ts, now_ts),
                )
                conn.commit()

                # Client creates draft proposal
                res = SharedAIBrain.process_command(conn, "biz_a", "u_client", "Ramesh ki 500 udhaari likho")
                prop_id = res["proposal_id"]

                # Self-approval by client is blocked
                with self.assertRaises(SecurityPolicyException) as self_ctx:
                    ProposalEngine.approve(conn, prop_id, AuthContext("u_client", "biz_a", "client"))
                self.assertEqual(self_ctx.exception.code, 403)

                # sales_rep and delivery_lead cannot approve
                for uid, role in (("u_sales", "sales_rep"), ("u_deliv", "delivery_lead")):
                    with self.assertRaises(SecurityPolicyException) as role_ctx:
                        ProposalEngine.approve(conn, prop_id, AuthContext(uid, "biz_a", role))
                    self.assertEqual(role_ctx.exception.code, 403)

                # Cross-tenant finance user cannot approve
                with self.assertRaises(SecurityPolicyException) as tenant_ctx:
                    ProposalEngine.approve(conn, prop_id, AuthContext("u_fin_b", "biz_b", "finance"))
                self.assertEqual(tenant_ctx.exception.code, 403)

                # Same-tenant finance user approves successfully
                approved = ProposalEngine.approve(conn, prop_id, AuthContext("u_fin", "biz_a", "finance"))
                self.assertTrue(approved["success"])
                self.assertEqual(approved["status"], "approved")
                conn.close()
            finally:
                app_module.DB_PATH = old_db

    def test_04_phase_two_alias_flag_rejects_legacy_roles(self):
        # Phase 1: aliases accepted
        os.environ["RBAC_ALLOW_LEGACY_ALIASES"] = "true"
        self.assertEqual(rbac_contract.resolve_role("owner"), "client")
        self.assertEqual(rbac_contract.resolve_role("manager"), "delivery_lead")
        self.assertEqual(rbac_contract.resolve_role("staff"), "sales_rep")
        self.assertTrue(evaluate_request("inventory", "Show low stock", role="owner").allowed)

        # Phase 2: aliases disabled
        os.environ["RBAC_ALLOW_LEGACY_ALIASES"] = "false"
        for legacy in ("owner", "merchant", "superadmin", "manager", "franchise_admin", "operations", "staff", "support", "viewer"):
            self.assertIsNone(rbac_contract.resolve_role(legacy))
            self.assertFalse(evaluate_request("inventory", "Show low stock", role=legacy).allowed)

        # Canonical five-tier roles still pass
        for canonical in rbac_contract.CANONICAL_ROLES:
            self.assertEqual(rbac_contract.resolve_role(canonical), canonical)
            self.assertTrue(evaluate_request("inventory", "Show low stock", role=canonical).allowed)

    def test_05_production_blocks_allow_demo_owner(self):
        os.environ["ALLOW_DEMO_OWNER"] = "true"
        os.environ["NODE_ENV"] = "production"
        with self.assertRaises(HTTPException) as ctx:
            app_module.role_for(None, "biz_1", None)
        self.assertEqual(ctx.exception.status_code, 401)


if __name__ == "__main__":
    unittest.main()
