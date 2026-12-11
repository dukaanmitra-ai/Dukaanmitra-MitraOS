"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration (Hardened)
"""

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import time
import unittest
from datetime import datetime, timezone

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

from app import app, init_db, DB_PATH
from tests.test_super_admin_finance_approval import _make_client


def _make_mcp_headers(uid: str, role: str, tenant_id: str, secret: str, human_approved: bool = False):
    payload = {
        "uid": uid,
        "role": role,
        "tenant_id": tenant_id,
        "exp": time.time() + 300,
        "human_approved": human_approved,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8").rstrip("=")
    sig = hmac.new(secret.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {
        "x-mcp-context": encoded,
        "x-mcp-signature": sig,
    }


class TestMcpIntegration(unittest.TestCase):
    TEST_SECRET = "test_mcp_gateway_secret_value_12345"
    TEST_TENANT = "test_store_mcp"

    @classmethod
    def setUpClass(cls):
        os.environ["MCP_GATEWAY_SECRET"] = cls.TEST_SECRET
        init_db()
        conn = sqlite3.connect(DB_PATH)
        conn.execute(
            "INSERT OR IGNORE INTO businesses (id, name, kind, currency, created_at) VALUES (?, ?, ?, ?, ?)",
            (cls.TEST_TENANT, "MCP Test Store", "retail", "INR", datetime.now(timezone.utc).isoformat()),
        )
        conn.commit()
        conn.close()
        cls.client = _make_client(app)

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

        headers = _make_mcp_headers("usr_fin_1", "finance", self.TEST_TENANT, self.TEST_SECRET)
        res = self.client.get("/api/v1/mcp/tools/list", headers=headers)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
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

        headers = _make_mcp_headers("usr_staff_1", "staff", self.TEST_TENANT, self.TEST_SECRET)
        res = self.client.post("/api/v1/mcp/tools/call", json=payload, headers=headers)
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        result_obj = json.loads(data["content"][0]["text"])
        self.assertEqual(result_obj["action"], "proposal_created")
        self.assertEqual(result_obj["status"], "pending_approval")
        self.assertTrue(result_obj["requires_approval"])
        self.assertEqual(result_obj["current_balance"], 0.0)


if __name__ == "__main__":
    unittest.main()
