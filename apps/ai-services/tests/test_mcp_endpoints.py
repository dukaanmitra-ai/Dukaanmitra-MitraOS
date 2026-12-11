"""
Unit tests for DukaanMitra MCP (Model Context Protocol) & External AI Integration
"""

import unittest
import os
import sys
import json
import base64
import hashlib
import hmac
import time

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

from fastapi.testclient import TestClient
from app import app, init_db, DB_PATH
from mcp_server import mcp_router, list_mcp_tools, call_mcp_tool, McpToolCallRequest

TEST_MCP_SECRET = "test-mcp-gateway-secret-for-ci"


def _signed_mcp_headers(role: str = "client", tenant_id: str = "test_store_mcp", human_approved: bool = False):
    payload = {
        "uid": "usr_mcp_test",
        "role": role,
        "tenant_id": tenant_id,
        "exp": time.time() + 300,
        "human_approved": human_approved,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8").rstrip("=")
    sig = hmac.new(TEST_MCP_SECRET.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {"X-MCP-Context": encoded, "X-MCP-Signature": sig}


class TestMcpIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ["MCP_GATEWAY_SECRET"] = TEST_MCP_SECRET
        init_db()
        cls.client = TestClient(app)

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

        res = self.client.get("/api/v1/mcp/tools/list", headers=_signed_mcp_headers(role="finance"))
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("tools", data)
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("detect_stockout_risk", tool_names)
        self.assertIn("validate_gst_invoice", tool_names)
        self.assertIn("get_compliance_deadlines", tool_names)

    def test_03_mcp_tool_execution(self):
        """Verifies MCP tool call execution with signed 5-tier context."""
        payload = {
            "tool_name": "get_compliance_deadlines",
            "arguments": {
                "financial_year": "2026-27"
            }
        }
        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_mcp_headers(role="client"),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        self.assertIn("2026-27", data["content"][0]["text"])

if __name__ == '__main__':
    unittest.main()
