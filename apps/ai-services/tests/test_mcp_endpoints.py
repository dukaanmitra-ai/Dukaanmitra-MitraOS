"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration
"""

import base64
import hashlib
import hmac
import time
import unittest
import os
import sys
import json

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

from fastapi.testclient import TestClient
from app import app, init_db, DB_PATH
from mcp_server import mcp_router, list_mcp_tools, call_mcp_tool, McpToolCallRequest

TEST_MCP_SECRET = "test-mcp-gateway-secret-for-unit-tests"


def _signed_mcp_headers(uid="owner_1", role="owner", tenant_id="test_store_mcp", human_approved=True):
    payload = json.dumps({
        "uid": uid,
        "role": role,
        "tenant_id": tenant_id,
        "human_approved": human_approved,
        "exp": time.time() + 300,
    }).encode("utf-8")
    encoded = base64.urlsafe_b64encode(payload).decode("utf-8").rstrip("=")
    sig = hmac.new(TEST_MCP_SECRET.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {"X-Mcp-Context": encoded, "X-Mcp-Signature": sig}


class TestMcpIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._prev_secret = os.environ.get("MCP_GATEWAY_SECRET")
        os.environ["MCP_GATEWAY_SECRET"] = TEST_MCP_SECRET
        init_db()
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
        """Verifies MCP tools listing endpoint with verified signed context."""
        res = self.client.get("/api/v1/mcp/tools/list", headers=_signed_mcp_headers())
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("tools", data)
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("detect_stockout_risk", tool_names)
        self.assertIn("validate_gst_invoice", tool_names)
        self.assertIn("get_compliance_deadlines", tool_names)

    def test_03_mcp_tool_execution(self):
        """Verifies authenticated MCP tool call execution."""
        payload = {
            "tool_name": "get_compliance_deadlines",
            "arguments": {
                "financial_year": "2026-27",
            },
        }
        res = self.client.post("/api/v1/mcp/tools/call", json=payload, headers=_signed_mcp_headers())
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        self.assertIn("2026-27", data["content"][0]["text"])

if __name__ == '__main__':
    unittest.main()
