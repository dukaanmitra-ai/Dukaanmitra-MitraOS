"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration (Hardened)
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

from app import app, init_db, db, now
from tests.test_super_admin_finance_approval import _make_client

TEST_MCP_SECRET = "test-mcp-gateway-secret-for-ci"


def _signed_mcp_headers(
    tenant_id: str,
    role: str = "owner",
    human_approved: bool = False,
    uid: str = "test_user_mcp",
) -> dict:
    payload = {
        "uid": uid,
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
        cls.client = _make_client(app)

    @classmethod
    def tearDownClass(cls):
        conn = db()
        try:
            for table in ("proposals", "customers", "sales", "products", "audit_logs"):
                try:
                    conn.execute(f"DELETE FROM {table} WHERE business_id=?", (cls.tenant_id,))
                except Exception:
                    pass
            conn.execute("DELETE FROM businesses WHERE id=?", (cls.tenant_id,))
            conn.commit()
        finally:
            conn.close()
            if cls._prev_secret is None:
                os.environ.pop("MCP_GATEWAY_SECRET", None)
            else:
                os.environ["MCP_GATEWAY_SECRET"] = cls._prev_secret

    def test_01_ai_plugin_manifest(self):
        """Verifies /.well-known/ai-plugin.json declares bearer auth (never none)."""
        res = self.client.get("/.well-known/ai-plugin.json")
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertEqual(data["schema_version"], "v1")
        self.assertIn("dukaanmitra", data["name_for_model"])
        self.assertEqual(data["auth"]["type"], "service_http")
        self.assertEqual(data["auth"]["authorization_type"], "bearer")

    def test_02_mcp_tools_list_requires_auth_and_supports_finance(self):
        """Verifies MCP tools listing rejects unauthenticated callers and works for finance role."""
        unauth = self.client.get("/api/v1/mcp/tools/list")
        self.assertEqual(unauth.status_code, 401)

        res = self.client.get(
            "/api/v1/mcp/tools/list",
            headers=_signed_mcp_headers(self.tenant_id, role="finance", uid="usr_fin_1"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("detect_stockout_risk", tool_names)
        self.assertIn("create_purchase_order_draft", tool_names)
        self.assertIn("approve_purchase_order", tool_names)
        self.assertIn("get_magic_insights", tool_names)
        self.assertIn("record_voice_transaction", tool_names)
        self.assertIn("get_supplier_mandi_arbitrage", tool_names)

    def test_03_mcp_tool_execution_creates_proposal_and_blocks_unauthenticated(self):
        """Verifies unauthenticated MCP tool calls return 401 and authenticated voice calls create pending proposals."""
        payload = {
            "tool_name": "record_voice_transaction",
            "arguments": {
                "voice_text": "Sharma ji ne 500 jama karwaye",
            },
        }
        unauth = self.client.post("/api/v1/mcp/tools/call", json=payload)
        self.assertEqual(unauth.status_code, 401)

        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_mcp_headers(self.tenant_id, role="staff", uid="usr_staff_1"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        result_obj = json.loads(data["content"][0]["text"])
        self.assertEqual(result_obj["action"], "proposal_created")
        self.assertEqual(result_obj["status"], "pending_approval")
        self.assertTrue(result_obj["requires_approval"])
        self.assertEqual(result_obj["current_balance"], 0.0)

    def test_04_mcp_tool_execution_inventory_summary(self):
        """Verifies authenticated MCP tool call execution for inventory summary."""
        payload = {
            "tool_name": "get_inventory_summary",
            "arguments": {"low_stock_only": False},
        }
        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_mcp_headers(self.tenant_id, role="owner"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        parsed = json.loads(data["content"][0]["text"])
        self.assertEqual(parsed["tenant_id"], self.tenant_id)
        self.assertIn("total_products", parsed)


if __name__ == "__main__":
    unittest.main()
