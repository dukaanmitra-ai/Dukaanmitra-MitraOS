"""
Cross-Service RBAC Contract Tests for MitraOS AI Services (MCP Gateway & Sandbox Policy).
Verifies all 5 canonical roles, legacy alias normalization, finance GSTR-2B & approval workflows,
and fail-closed behavior for unknown roles.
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
from mcp_server import TOOL_POLICIES, VALID_ROLES, verify_signed_mcp_context, SecurityPolicyException
from rbac_generated import CANONICAL_ROLES, LEGACY_ROLE_ALIASES, normalize_role
from sandbox.security.policy import APPROVER_ROLES, evaluate_request

TEST_SECRET = "test-rbac-contract-secret"


def _signed_headers(tenant_id: str, role: str, human_approved: bool = False) -> dict:
    payload = {
        "uid": f"uid_{role}",
        "role": role,
        "tenant_id": tenant_id,
        "human_approved": human_approved,
        "exp": time.time() + 300,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8").rstrip("=")
    sig = hmac.new(TEST_SECRET.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {"X-MCP-Context": encoded, "X-MCP-Signature": sig}


class TestMitraOsAiRbacContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls._prev_secret = os.environ.get("MCP_GATEWAY_SECRET")
        os.environ["MCP_GATEWAY_SECRET"] = TEST_SECRET
        init_db()
        cls.tenant_id = "test_rbac_contract_shop"
        conn = db()
        conn.execute(
            "INSERT OR IGNORE INTO businesses VALUES(?,?,?,?,?)",
            (cls.tenant_id, "RBAC Contract Kirana", "retail", "INR", now()),
        )
        conn.execute(
            "INSERT OR IGNORE INTO purchase_orders (id, business_id, supplier_name, items_json, total_amount, status, created_at) "
            "VALUES(?,?,?,?,?,?,?)",
            ("po_rbac_001", cls.tenant_id, "Wholesale Co", "[]", 2500.0, "draft", now()),
        )
        conn.commit()
        conn.close()
        cls.client = TestClient(app)

    @classmethod
    def tearDownClass(cls):
        conn = db()
        conn.execute("DELETE FROM purchase_orders WHERE id=?", ("po_rbac_001",))
        conn.execute("DELETE FROM businesses WHERE id=?", (cls.tenant_id,))
        conn.commit()
        conn.close()
        if cls._prev_secret is None:
            os.environ.pop("MCP_GATEWAY_SECRET", None)
        else:
            os.environ["MCP_GATEWAY_SECRET"] = cls._prev_secret

    def test_canonical_roles_and_legacy_aliases_loaded_from_generated_module(self):
        self.assertEqual(
            CANONICAL_ROLES,
            frozenset({"super_admin", "sales_rep", "delivery_lead", "finance", "client"}),
        )
        for role in CANONICAL_ROLES:
            self.assertIn(role, VALID_ROLES)
        for alias, target in LEGACY_ROLE_ALIASES.items():
            self.assertEqual(normalize_role(alias), target)

    def test_all_five_canonical_roles_verified_by_mcp_gateway(self):
        for role in sorted(CANONICAL_ROLES):
            headers = _signed_headers(self.tenant_id, role=role)
            ctx = verify_signed_mcp_context(headers["X-MCP-Context"], headers["X-MCP-Signature"], TEST_SECRET)
            self.assertEqual(ctx.role, role)
            self.assertEqual(ctx.canonical_role, role)

            res = self.client.get("/api/v1/mcp/tools/list", headers=headers)
            self.assertEqual(res.status_code, 200, f"Role {role} should list tools")

        bad = _signed_headers(self.tenant_id, role="nonexistent_tier")
        with self.assertRaises(SecurityPolicyException):
            verify_signed_mcp_context(bad["X-MCP-Context"], bad["X-MCP-Signature"], TEST_SECRET)

    def test_finance_can_reconcile_gstr2b_and_approve_po_but_not_mutate_shop(self):
        self.assertIn("finance", TOOL_POLICIES["reconcile_gstr2b"]["allowed_roles"])
        self.assertIn("finance", TOOL_POLICIES["approve_purchase_order"]["allowed_roles"])
        self.assertNotIn("finance", TOOL_POLICIES["create_purchase_order_draft"]["allowed_roles"])

        gstr_res = self.client.post(
            "/api/v1/mcp/tools/call",
            json={
                "tool_name": "reconcile_gstr2b",
                "arguments": {"purchase_register": [], "gstr2b_records": []},
            },
            headers=_signed_headers(self.tenant_id, role="finance"),
        )
        self.assertEqual(gstr_res.status_code, 200)

        po_res = self.client.post(
            "/api/v1/mcp/tools/call",
            json={
                "tool_name": "approve_purchase_order",
                "arguments": {"order_id": "po_rbac_001", "action": "approve"},
            },
            headers=_signed_headers(self.tenant_id, role="finance", human_approved=True),
        )
        self.assertEqual(po_res.status_code, 200)
        parsed = json.loads(po_res.json()["content"][0]["text"])
        self.assertTrue(parsed["success"])
        self.assertEqual(parsed["approved_by_role"], "finance")

        draft_res = self.client.post(
            "/api/v1/mcp/tools/call",
            json={
                "tool_name": "create_purchase_order_draft",
                "arguments": {
                    "supplier_name": "Unauthorized Mutation",
                    "items": [{"product_id": "p1", "quantity": 1, "unit_cost": 50}],
                },
            },
            headers=_signed_headers(self.tenant_id, role="finance"),
        )
        self.assertEqual(draft_res.status_code, 403)

    def test_sandbox_policy_enforces_all_five_canonical_roles(self):
        self.assertIn("super_admin", APPROVER_ROLES)
        self.assertIn("finance", APPROVER_ROLES)
        self.assertIn("client", APPROVER_ROLES)
        self.assertNotIn("sales_rep", APPROVER_ROLES)
        self.assertNotIn("delivery_lead", APPROVER_ROLES)

        # sales_rep: allowed on inventory, denied on credit_recovery
        self.assertTrue(evaluate_request("inventory", "Check slow stock", role="sales_rep").allowed)
        self.assertFalse(evaluate_request("credit_recovery", "Check overdue", role="sales_rep").allowed)

        # delivery_lead: allowed on procurement, denied on credit_recovery
        self.assertTrue(evaluate_request("procurement", "Compare supplier rates", role="delivery_lead").allowed)
        self.assertFalse(evaluate_request("credit_recovery", "Check overdue", role="delivery_lead").allowed)

        # client: allowed on inventory and pricing (with maker-checker)
        self.assertTrue(evaluate_request("inventory", "Check slow stock", role="client").allowed)
        res_client_pricing = evaluate_request("pricing", "Analyze oil margin", role="client")
        self.assertTrue(res_client_pricing.allowed)
        self.assertTrue(res_client_pricing.requires_maker_checker)


if __name__ == "__main__":
    unittest.main()
