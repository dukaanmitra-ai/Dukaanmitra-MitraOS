"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration
"""

import unittest
import os
import sys
import json

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

import base64
import hashlib
import hmac
import time
import uuid

from fastapi.testclient import TestClient
from app import app, init_db, DB_PATH, db, now
from mcp_server import mcp_router, list_mcp_tools, call_mcp_tool, McpToolCallRequest

TEST_MCP_SECRET = "test-mcp-gateway-secret-for-ci"

def _signed_headers(tenant_id: str, role: str = "owner", uid: str = "user_mcp_test", human_approved: bool = False):
    payload = {
        "uid": uid,
        "role": role,
        "tenant_id": tenant_id,
        "exp": time.time() + 300,
        "human_approved": human_approved,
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
        cls.tenant_id = f"test_store_mcp_{uuid.uuid4().hex[:6]}"
        conn = db()
        conn.execute(
            "INSERT OR IGNORE INTO businesses VALUES(?,?,?,?,?)",
            (cls.tenant_id, "MCP Test Store", "retail", "INR", now()),
        )
        conn.commit()
        conn.close()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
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
        """Verifies MCP tools listing endpoint with verified signed identity context."""
        unauth = self.client.get("/api/v1/mcp/tools/list")
        self.assertEqual(unauth.status_code, 401)

        res = self.client.get("/api/v1/mcp/tools/list", headers=_signed_headers(self.tenant_id))
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("tools", data)
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("detect_stockout_risk", tool_names)
        self.assertIn("create_purchase_order_draft", tool_names)
        self.assertIn("validate_gst_invoice", tool_names)

    def test_03_mcp_tool_execution(self):
        """Verifies MCP tool call execution with verified signed identity context."""
        payload = {
            "tool_name": "get_compliance_deadlines",
            "arguments": {
                "financial_year": "2026-27",
            }
        }
        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_headers(self.tenant_id),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        parsed = json.loads(data["content"][0]["text"])
        self.assertEqual(parsed["financial_year"], "2026-27")
        self.assertIn("obligations", parsed)

if __name__ == '__main__':
    unittest.main()
