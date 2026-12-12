"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration
"""

import base64
import hashlib
import hmac
import json
import os
import sys
import time
import unittest

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

from fastapi.testclient import TestClient
from app import app, init_db, db, now
from mcp_server import mcp_router, list_mcp_tools, call_mcp_tool, McpToolCallRequest

TEST_MCP_SECRET = "test-mcp-gateway-secret-for-ci"


def _signed_mcp_headers(tenant_id: str = "test_store_mcp", role: str = "client", human_approved: bool = False) -> dict:
    payload = {
        "uid": "usr_mcp_test",
        "role": role,
        "tenant_id": tenant_id,
        "human_approved": human_approved,
        "exp": time.time() + 300,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8").rstrip("=")
    sig = hmac.new(TEST_MCP_SECRET.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "X-MCP-Context": encoded,
        "X-MCP-Signature": sig,
    }


class TestMcpIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._prev_secret = os.environ.get("MCP_GATEWAY_SECRET")
        os.environ["MCP_GATEWAY_SECRET"] = TEST_MCP_SECRET
        init_db()
        cls.tenant_id = "test_store_mcp"
        conn = db()
        conn.execute(
            "INSERT OR IGNORE INTO businesses VALUES(?,?,?,?,?)",
            (cls.tenant_id, "Test MCP Kirana", "retail", "INR", now()),
        )
        conn.commit()
        conn.close()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        conn = db()
        conn.execute("DELETE FROM businesses WHERE id=?", (cls.tenant_id,))
        conn.commit()
        conn.close()
        if cls._prev_secret is None:
            os.environ.pop("MCP_GATEWAY_SECRET", None)
        else:
            os.environ["MCP_GATEWAY_SECRET"] = cls._prev_secret

    def test_01_ai_plugin_manifest(self):
        """Verifies /.well-known/ai-plugin.json for ChatGPT & Gemini Extensions."""
        res = self.client.get("/.well-known/ai-plugin.json")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data["schema_version"], "v1")
        self.assertIn("dukaanmitra", data["name_for_model"])
        self.assertIn("api", data)

    def test_02_mcp_tools_list(self):
        """Verifies MCP tools listing endpoint requires signed context and returns allowed tools."""
        unauth = self.client.get("/api/v1/mcp/tools/list")
        self.assertEqual(unauth.status_code, 401)

        res = self.client.get(
            "/api/v1/mcp/tools/list",
            headers=_signed_mcp_headers(self.tenant_id, role="finance"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("tools", data)
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("detect_stockout_risk", tool_names)
        self.assertIn("validate_gst_invoice", tool_names)
        self.assertIn("get_compliance_deadlines", tool_names)
        self.assertIn("approve_purchase_order", tool_names)
        self.assertIn("validate_gst_invoice", tool_names)
        self.assertIn("get_compliance_deadlines", tool_names)

    def test_03_mcp_tool_execution(self):
        """Verifies authenticated MCP tool call execution with signed 5-tier context."""
        payload = {
            "tool_name": "get_inventory_summary",
            "arguments": {"low_stock_only": False},
        }
        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_mcp_headers(self.tenant_id, role="client"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        parsed = json.loads(data["content"][0]["text"])
        self.assertEqual(parsed["tenant_id"], self.tenant_id)
        self.assertIn("total_products", parsed)


class TestLowStockPartialIndex(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import sqlite3
        import tempfile
        import app as app_mod
        import mcp_server as mcp_mod

        cls._sqlite3 = sqlite3
        cls._app_mod = app_mod
        cls._mcp_mod = mcp_mod
        cls._tmpdir = tempfile.TemporaryDirectory()
        cls._db_file = os.path.join(cls._tmpdir.name, "mcp_low_stock.db")
        cls._prev_app_db = app_mod.DB_PATH
        cls._prev_mcp_db = mcp_mod.DB_PATH
        app_mod.DB_PATH = cls._db_file
        mcp_mod.DB_PATH = cls._db_file
        app_mod.init_db()

        cls.tenant_id = "test_low_stock_mcp"
        ts = app_mod.now()
        with app_mod.db() as conn:
            conn.execute(
                "INSERT INTO businesses VALUES(?,?,?,?,?)",
                (cls.tenant_id, "Low Stock MCP Store", "retail", "INR", ts),
            )
            rows = []
            for i in range(250):
                qty = float(i % 5) if i < 12 else float(25 + i)
                rows.append((
                    f"p_{i}",
                    cls.tenant_id,
                    f"Product {i}",
                    f"SKU-{i:04d}",
                    "retail",
                    "pcs",
                    qty,
                    5.0,
                    12.5 + (i % 5),
                    20.0 + (i % 5),
                    None,
                    None,
                    "{}",
                    ts,
                    ts,
                ))
            conn.executemany(
                "INSERT INTO products VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                rows,
            )

    @classmethod
    def tearDownClass(cls):
        cls._app_mod.DB_PATH = cls._prev_app_db
        cls._mcp_mod.DB_PATH = cls._prev_mcp_db
        cls._tmpdir.cleanup()

    def _explain_plan(self, conn, sql: str) -> str:
        rows = conn.execute(f"EXPLAIN QUERY PLAN {sql}", (self.tenant_id,)).fetchall()
        return " | ".join(r["detail"] for r in rows)

    def _assert_uses_partial_index(self, conn):
        inv_plan = self._explain_plan(
            conn,
            "SELECT * FROM products WHERE business_id=? AND quantity <= reorder_level",
        )
        risk_plan = self._explain_plan(
            conn,
            "SELECT id, name, sku, quantity, reorder_level, cost_price, selling_price "
            "FROM products WHERE business_id=? AND quantity <= reorder_level",
        )
        self.assertIn("idx_products_low_stock", inv_plan)
        self.assertIn("idx_products_low_stock", risk_plan)

    def test_explain_query_plan_and_result_parity(self):
        ctx = self._mcp_mod.VerifiedMcpContext(
            uid="test_user_mcp",
            role="client",
            tenant_id=self.tenant_id,
        )
        with self._app_mod.db() as conn:
            self._assert_uses_partial_index(conn)

        indexed_summary = self._mcp_mod.execute_mcp_tool(
            "get_inventory_summary", {"low_stock_only": True}, context=ctx
        )
        indexed_risk = self._mcp_mod.execute_mcp_tool(
            "detect_stockout_risk", {}, context=ctx
        )

        with self._app_mod.db() as conn:
            conn.execute("DROP INDEX idx_products_low_stock")
            conn.commit()

        with self._app_mod.db() as conn:
            with self.assertRaises(AssertionError):
                self._assert_uses_partial_index(conn)

        unindexed_summary = self._mcp_mod.execute_mcp_tool(
            "get_inventory_summary", {"low_stock_only": True}, context=ctx
        )
        unindexed_risk = self._mcp_mod.execute_mcp_tool(
            "detect_stockout_risk", {}, context=ctx
        )

        self.assertEqual(indexed_summary["total_products"], unindexed_summary["total_products"])
        self.assertEqual(indexed_summary["total_valuation"], unindexed_summary["total_valuation"])
        self.assertEqual(indexed_summary["products"], unindexed_summary["products"])
        self.assertEqual(indexed_risk, unindexed_risk)

        # Restore index for any subsequent tests
        self._app_mod.init_db()

if __name__ == '__main__':
    unittest.main()
