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

os.environ.setdefault("MCP_GATEWAY_SECRET", "test-mcp-gateway-secret")

from fastapi.testclient import TestClient
from app import app, init_db, db, now, DB_PATH
from mcp_server import mcp_router, list_mcp_tools, call_mcp_tool, McpToolCallRequest


def _signed_mcp_headers(
    tenant_id: str = "test_store_mcp",
    role: str = "owner",
    uid: str = "test_owner_mcp",
    human_approved: bool = True,
):
    secret = os.environ["MCP_GATEWAY_SECRET"]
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
        "X-Mcp-Context": encoded,
        "X-Mcp-Signature": sig,
    }


class TestMcpIntegration(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        init_db()
        with db() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO businesses VALUES(?,?,?,?,?)",
                ("test_store_mcp", "Test MCP Store", "retail", "INR", now()),
            )
            conn.commit()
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
        """Verifies MCP tools listing endpoint."""
        res = self.client.get("/api/v1/mcp/tools/list", headers=_signed_mcp_headers())
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("tools", data)
        tool_names = [t["name"] for t in data["tools"]]
        self.assertIn("get_inventory_summary", tool_names)
        self.assertIn("get_magic_insights", tool_names)
        self.assertIn("record_voice_transaction", tool_names)
        self.assertIn("get_supplier_mandi_arbitrage", tool_names)

    def test_03_mcp_tool_execution(self):
        """Verifies MCP tool call execution."""
        payload = {
            "tool_name": "record_voice_transaction",
            "arguments": {
                "voice_text": "Sharma ji ne 500 jama karwaye"
            }
        }
        res = self.client.post(
            "/api/v1/mcp/tools/call",
            json=payload,
            headers=_signed_mcp_headers(human_approved=True),
        )
        self.assertEqual(res.status_code, 200)
        data = res.json()
        self.assertIn("content", data)
        self.assertIn("jama", data["content"][0]["text"].lower())

if __name__ == '__main__':
    unittest.main()
