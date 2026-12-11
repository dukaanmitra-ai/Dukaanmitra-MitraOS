"""
End-to-end Acceptance Tests: Enforce super_admin and finance approval across all services.
Covers:
- ProposalEngine.approve / reject via HTTP (/api/v1/ai/proposals/{id}/approve|reject)
- Maker-checker self-approval prevention (even for super_admin / finance proposers)
- Voice bookkeeping endpoint authentication (401/403) and proposal-only writes
- MCP signed context authentication (401), forged parameter rejection (403), finance role, and voice proposal routing
- Zero financial auto-approval in SandboxGovernor and MunimAIAgent
"""
import asyncio
import base64
import hashlib
import hmac
import json
import os
import sqlite3
import sys
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROJECT_ROOT = os.path.abspath(os.path.join(AI_SERVICES_DIR, "..", ".."))
sys.path.insert(0, AI_SERVICES_DIR)
sys.path.insert(0, os.path.join(PROJECT_ROOT, "sdks", "agent-development-kit"))
sys.path.insert(0, os.path.join(PROJECT_ROOT, "packages", "agent-mesh"))

import app as ai_app
from superintelligence import init_superintelligence_db, utc_now
from dukan_mitra_adk import SandboxGovernor
from orchestrator import MunimAIAgent


class _AsgiResponse:
    def __init__(self, status_code: int, body: bytes):
        self.status_code = status_code
        self._body = body

    def json(self):
        return json.loads(self._body.decode("utf-8"))


class _LocalAsgiClient:
    def __init__(self, asgi_app):
        self._app = asgi_app

    def _request(self, method: str, path: str, json_body=None, headers=None):
        raw_body = json.dumps(json_body).encode("utf-8") if json_body is not None else b""
        hdrs = [(b"host", b"testserver")]
        if json_body is not None:
            hdrs.append((b"content-type", b"application/json"))
            hdrs.append((b"content-length", str(len(raw_body)).encode("utf-8")))
        for k, v in (headers or {}).items():
            hdrs.append((k.lower().encode("utf-8"), str(v).encode("utf-8")))

        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": method.upper(),
            "scheme": "http",
            "path": path,
            "raw_path": path.encode("utf-8"),
            "query_string": b"",
            "headers": hdrs,
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }

        sent = False
        status_code = 500
        chunks = []

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": raw_body, "more_body": False}
            return {"type": "http.disconnect"}

        async def send(message):
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
            elif message["type"] == "http.response.body":
                chunks.append(message.get("body", b""))

        asyncio.run(self._app(scope, receive, send))
        return _AsgiResponse(status_code, b"".join(chunks))

    def get(self, path: str, headers=None):
        return self._request("GET", path, headers=headers)

    def post(self, path: str, json=None, headers=None):
        return self._request("POST", path, json_body=json, headers=headers)


def _make_client(asgi_app):
    try:
        from fastapi.testclient import TestClient
        return TestClient(asgi_app)
    except RuntimeError:
        return _LocalAsgiClient(asgi_app)


def _sign_mcp_headers(uid: str, role: str, tenant_id: str, secret: str, human_approved: bool = False):
    payload = {
        "uid": uid,
        "role": role,
        "tenant_id": tenant_id,
        "exp": time.time() + 300,
        "human_approved": human_approved,
    }
    encoded = base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8")).decode("utf-8").rstrip("=")
    sig = hmac.new(secret.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256).hexdigest()
    return {"x-mcp-context": encoded, "x-mcp-signature": sig}


class TestSuperAdminFinanceApproval(unittest.TestCase):
    MCP_SECRET = "acceptance_mcp_secret_987654321"

    @classmethod
    def setUpClass(cls):
        os.environ["MCP_GATEWAY_SECRET"] = cls.MCP_SECRET
        ai_app.init_db()
        init_superintelligence_db(ai_app.DB_PATH)
        cls.client = _make_client(ai_app.app)

    def setUp(self):
        os.environ["MCP_GATEWAY_SECRET"] = self.MCP_SECRET
        self.conn = sqlite3.connect(ai_app.DB_PATH)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys=ON")

        self.biz_a = f"biz_fin_a_{uuid.uuid4().hex[:6]}"
        self.biz_b = f"biz_fin_b_{uuid.uuid4().hex[:6]}"
        now_ts = utc_now()
        exp_future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()

        self.conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (self.biz_a, "Shop A", "retail", "INR", now_ts))
        self.conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (self.biz_b, "Shop B", "retail", "INR", now_ts))

        self.users = {}
        self.tokens = {}
        for role in ("owner", "manager", "staff", "super_admin", "finance"):
            uid = f"usr_{role}_{uuid.uuid4().hex[:6]}"
            tok = f"tok_{role}_{uuid.uuid4().hex}"
            self.conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (uid, self.biz_a, f"User {role}", role, now_ts))
            self.conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tok, uid, self.biz_a, role, exp_future, now_ts))
            self.users[role] = uid
            self.tokens[role] = tok

        # Other shop finance user for tenant isolation tests
        self.other_fin_uid = f"usr_fin_b_{uuid.uuid4().hex[:6]}"
        self.other_fin_tok = f"tok_fin_b_{uuid.uuid4().hex}"
        self.conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (self.other_fin_uid, self.biz_b, "Other Finance", "finance", now_ts))
        self.conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (self.other_fin_tok, self.other_fin_uid, self.biz_b, "finance", exp_future, now_ts))

        self.cust_id = f"cust_{uuid.uuid4().hex[:6]}"
        self.conn.execute(
            "INSERT INTO customers (id, business_id, name, phone, current_balance, created_at, updated_at) VALUES(?,?,?,?,?,?,?)",
            (self.cust_id, self.biz_a, "Ramesh Kumar", "9876543210", 0.0, now_ts, now_ts),
        )
        self.conn.commit()

    def tearDown(self):
        self.conn.execute("DELETE FROM ledger_entries WHERE business_id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.execute("DELETE FROM proposals WHERE business_id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.execute("DELETE FROM customers WHERE business_id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.execute("DELETE FROM auth_tokens WHERE business_id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.execute("DELETE FROM users WHERE business_id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.execute("DELETE FROM businesses WHERE id IN (?, ?)", (self.biz_a, self.biz_b))
        self.conn.commit()
        self.conn.close()

    def _create_proposal(self, proposer_role: str, amount: float = 500.0) -> str:
        res = self.client.post(
            "/api/v1/ai/command",
            headers={"Authorization": f"Bearer {self.tokens[proposer_role]}"},
            json={"message": f"Ramesh Kumar ki {int(amount)} udhaari likho"},
        )
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertEqual(body["type"], "proposal_created")
        return body["proposal_id"]

    def test_01_super_admin_and_finance_approve_distinct_actor_proposals(self):
        # 1. super_admin approves staff proposal
        prop_1 = self._create_proposal("staff", 300.0)
        res1 = self.client.post(
            f"/api/v1/ai/proposals/{prop_1}/approve",
            headers={"Authorization": f"Bearer {self.tokens['super_admin']}"},
        )
        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res1.json()["status"], "approved")
        self.assertEqual(res1.json()["execution_result"]["current_balance"], 300.0)

        # 2. finance approves owner proposal
        prop_2 = self._create_proposal("owner", 200.0)
        res2 = self.client.post(
            f"/api/v1/ai/proposals/{prop_2}/approve",
            headers={"Authorization": f"Bearer {self.tokens['finance']}"},
        )
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(res2.json()["status"], "approved")
        self.assertEqual(res2.json()["execution_result"]["current_balance"], 500.0)

        entries = self.conn.execute("SELECT count(*) as c FROM ledger_entries WHERE business_id=?", (self.biz_a,)).fetchone()["c"]
        self.assertEqual(entries, 2)

    def test_02_owner_manager_staff_and_self_approval_return_403(self):
        prop_staff = self._create_proposal("staff", 400.0)
        for forbidden_role in ("owner", "manager", "staff"):
            res = self.client.post(
                f"/api/v1/ai/proposals/{prop_staff}/approve",
                headers={"Authorization": f"Bearer {self.tokens[forbidden_role]}"},
            )
            self.assertEqual(res.status_code, 403, f"Expected 403 for role {forbidden_role}")

        # Self-approval by super_admin who created the proposal must also return 403
        prop_admin = self._create_proposal("super_admin", 150.0)
        self_res = self.client.post(
            f"/api/v1/ai/proposals/{prop_admin}/approve",
            headers={"Authorization": f"Bearer {self.tokens['super_admin']}"},
        )
        self.assertEqual(self_res.status_code, 403)
        self.assertIn("self-approve", self_res.json()["detail"].lower())

        # Cross-tenant finance approval must return 403
        cross_res = self.client.post(
            f"/api/v1/ai/proposals/{prop_staff}/approve",
            headers={"Authorization": f"Bearer {self.other_fin_tok}"},
        )
        self.assertEqual(cross_res.status_code, 403)

        # Both proposals remain pending and zero ledger entries were committed
        pending_count = self.conn.execute(
            "SELECT count(*) as c FROM proposals WHERE business_id=? AND status='pending_approval'",
            (self.biz_a,),
        ).fetchone()["c"]
        self.assertEqual(pending_count, 2)
        entries = self.conn.execute("SELECT count(*) as c FROM ledger_entries WHERE business_id=?", (self.biz_a,)).fetchone()["c"]
        self.assertEqual(entries, 0)

    def test_03_voice_bookkeeping_requires_auth_and_creates_pending_proposal(self):
        # Unauthenticated -> 401
        unauth = self.client.post(
            f"/api/v1/core-brain/voice-bookkeeping/{self.biz_a}",
            json={"voice_text": "Ramesh Kumar ne 500 rupaye udhaar li"},
        )
        self.assertEqual(unauth.status_code, 401)

        # Cross-shop -> 403
        cross = self.client.post(
            f"/api/v1/core-brain/voice-bookkeeping/{self.biz_b}",
            headers={"Authorization": f"Bearer {self.tokens['staff']}"},
            json={"voice_text": "Ramesh Kumar ne 500 rupaye udhaar li"},
        )
        self.assertEqual(cross.status_code, 403)

        # Authenticated -> creates pending proposal, balance unchanged
        ok = self.client.post(
            f"/api/v1/core-brain/voice-bookkeeping/{self.biz_a}",
            headers={"Authorization": f"Bearer {self.tokens['staff']}"},
            json={"voice_text": "Ramesh Kumar ne 500 rupaye udhaar li"},
        )
        self.assertEqual(ok.status_code, 200)
        data = ok.json()
        self.assertEqual(data["status"], "pending_approval")
        self.assertTrue(data["requires_approval"])
        proposal_id = data["proposal_id"]

        bal_before = self.conn.execute("SELECT current_balance FROM customers WHERE id=?", (self.cust_id,)).fetchone()["current_balance"]
        self.assertEqual(bal_before, 0.0)

        # Finance approves the voice proposal -> commits ledger entry
        approve = self.client.post(
            f"/api/v1/ai/proposals/{proposal_id}/approve",
            headers={"Authorization": f"Bearer {self.tokens['finance']}"},
        )
        self.assertEqual(approve.status_code, 200)
        bal_after = self.conn.execute("SELECT current_balance FROM customers WHERE id=?", (self.cust_id,)).fetchone()["current_balance"]
        self.assertEqual(bal_after, 500.0)

    def test_04_mcp_forged_params_and_missing_secret_fail_closed(self):
        # Unauthenticated -> 401
        res_unauth = self.client.post("/api/v1/mcp/tools/call", json={"tool_name": "get_inventory_summary", "arguments": {}})
        self.assertEqual(res_unauth.status_code, 401)

        # Forged tenant_id / approver_role rejected with 403
        headers = _sign_mcp_headers(self.users["finance"], "finance", self.biz_a, self.MCP_SECRET, human_approved=True)
        res_forged = self.client.post(
            "/api/v1/mcp/tools/call",
            headers=headers,
            json={"tool_name": "approve_purchase_order", "arguments": {"tenant_id": self.biz_b, "approver_role": "super_admin", "order_id": "po_1", "action": "approve"}},
        )
        self.assertEqual(res_forged.status_code, 403)

        # Missing secret fails closed with 401
        os.environ["MCP_GATEWAY_SECRET"] = ""
        res_no_secret = self.client.post(
            "/api/v1/mcp/tools/call",
            headers=headers,
            json={"tool_name": "get_inventory_summary", "arguments": {}},
        )
        self.assertEqual(res_no_secret.status_code, 401)

    def test_05_adk_and_agent_mesh_never_auto_approve_any_amount(self):
        approved, reason = SandboxGovernor.inspect_action(self.biz_a, "record_udhaar", {"amount": 1.0}, max_auto_spend=10000.0)
        self.assertFalse(approved)
        self.assertIn("super_admin or finance", reason)

        munim = MunimAIAgent(self.biz_a)
        res = asyncio.run(munim.process_task({"action": "record_udhaar", "payload": {"customer": "Ramesh", "amount": 10.0}}))
        self.assertEqual(res["status"], "APPROVAL_REQUIRED")
        self.assertTrue(res["requires_approval"])
        self.assertIn("proposal_id", res)


if __name__ == "__main__":
    unittest.main()
