"""
DukaanMitra AI Engineering Sandbox - Fast-API Endpoint Tests
Covers public health/list routes, Bearer auth (401), tenant isolation (403),
RBAC role enforcement, ledger keyword blocks, SQLite audit/approval persistence,
maker-checker approval decisions (including self-approval and 409 conflict),
and SQLite write failure (500) handling.
"""

import io
import json
import os
import sqlite3
import sys
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import MagicMock, patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fastapi.testclient import TestClient
import app as app_module
from sandbox import store as sandbox_store
from sandbox.agents.dispatcher import dispatcher as action_dispatcher
from sandbox.providers.base import ModelProviderError
from sandbox.providers.factory import get_model
from sandbox.providers.groq import GroqModel
from sandbox.providers.ollama import OllamaModel
from sandbox.providers.vertex import VertexModel
from superintelligence import init_superintelligence_db, utc_now

client = TestClient(app_module.app)


def _seed_tenant_users():
    """Creates two isolated test tenants with users and Bearer tokens."""
    app_module.init_db()
    init_superintelligence_db(sandbox_store.get_db_path())
    conn = sandbox_store.get_connection()
    sandbox_store.init_sandbox_db(conn)

    now_ts = utc_now()
    exp_future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    exp_past = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()

    biz_a = f"shop_sbx_a_{uuid.uuid4().hex[:6]}"
    biz_b = f"shop_sbx_b_{uuid.uuid4().hex[:6]}"

    user_owner = f"usr_owner_{uuid.uuid4().hex[:6]}"
    user_finance = f"usr_fin_{uuid.uuid4().hex[:6]}"
    user_staff = f"usr_staff_{uuid.uuid4().hex[:6]}"
    user_viewer = f"usr_viewer_{uuid.uuid4().hex[:6]}"
    user_other = f"usr_other_{uuid.uuid4().hex[:6]}"

    conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (biz_a, "Sandbox Shop A", "retail", "INR", now_ts))
    conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (biz_b, "Sandbox Shop B", "retail", "INR", now_ts))

    conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (user_owner, biz_a, "Client A", "client", now_ts))
    conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (user_finance, biz_a, "Finance A", "finance", now_ts))
    conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (user_staff, biz_a, "Sales Rep A", "sales_rep", now_ts))
    conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (user_viewer, biz_a, "Delivery Lead A", "delivery_lead", now_ts))
    conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (user_other, biz_b, "Client B", "client", now_ts))

    tokens = {
        "owner": f"tok_owner_{uuid.uuid4().hex}",
        "finance": f"tok_fin_{uuid.uuid4().hex}",
        "staff": f"tok_staff_{uuid.uuid4().hex}",
        "viewer": f"tok_viewer_{uuid.uuid4().hex}",
        "other_owner": f"tok_other_{uuid.uuid4().hex}",
        "expired": f"tok_exp_{uuid.uuid4().hex}",
    }

    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["owner"], user_owner, biz_a, "client", exp_future, now_ts))
    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["finance"], user_finance, biz_a, "finance", exp_future, now_ts))
    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["staff"], user_staff, biz_a, "sales_rep", exp_future, now_ts))
    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["viewer"], user_viewer, biz_a, "delivery_lead", exp_future, now_ts))
    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["other_owner"], user_other, biz_b, "client", exp_future, now_ts))
    conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tokens["expired"], user_owner, biz_a, "client", exp_past, now_ts))
    conn.commit()
    conn.close()

    return {
        "biz_a": biz_a,
        "biz_b": biz_b,
        "user_owner": user_owner,
        "user_finance": user_finance,
        "user_staff": user_staff,
        "user_viewer": user_viewer,
        "user_other": user_other,
        "tokens": tokens,
    }


def _cleanup_tenants(ctx):
    conn = sandbox_store.get_connection()
    biz_a, biz_b = ctx["biz_a"], ctx["biz_b"]
    conn.execute("DELETE FROM sandbox_audit_events WHERE tenant_id IN (?, ?)", (biz_a, biz_b))
    conn.execute("DELETE FROM sandbox_approvals WHERE tenant_id IN (?, ?)", (biz_a, biz_b))
    conn.execute("DELETE FROM auth_tokens WHERE business_id IN (?, ?)", (biz_a, biz_b))
    conn.execute("DELETE FROM users WHERE business_id IN (?, ?)", (biz_a, biz_b))
    conn.execute("DELETE FROM businesses WHERE id IN (?, ?)", (biz_a, biz_b))
    conn.commit()
    conn.close()


def _auth_header(token: str):
    return {"Authorization": f"Bearer {token}"}


def test_sandbox_health_and_agent_list_public():
    response = client.get("/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "ok"
    assert data["execution_mode"] == "sandbox"
    assert "mock" in data["provider"]
    assert len(data["registered_agents"]) == 6

    list_res = client.get("/v1/agents/list")
    assert list_res.status_code == 200
    list_data = list_res.json()
    assert list_data["count"] == 6
    assert len(list_data["agents"]) == 6


def test_run_requires_bearer_token_401():
    ctx = _seed_tenant_users()
    try:
        body = {"agent": "inventory", "question": "How should I identify slow moving stock?"}

        # Missing Authorization header -> 401
        res_missing = client.post("/v1/agents/run", json=body)
        assert res_missing.status_code == 401

        # Invalid token -> 401
        res_invalid = client.post("/v1/agents/run", json=body, headers=_auth_header("invalid_tok"))
        assert res_invalid.status_code == 401

        # Expired token -> 401
        res_expired = client.post("/v1/agents/run", json=body, headers=_auth_header(ctx["tokens"]["expired"]))
        assert res_expired.status_code == 401
    finally:
        _cleanup_tenants(ctx)


def test_run_cross_tenant_mismatch_403():
    ctx = _seed_tenant_users()
    try:
        body = {
            "agent": "inventory",
            "question": "How should I identify slow moving stock?",
            "tenant_id": ctx["biz_b"],
        }
        res = client.post("/v1/agents/run", json=body, headers=_auth_header(ctx["tokens"]["owner"]))
        assert res.status_code == 403
    finally:
        _cleanup_tenants(ctx)


def test_run_inventory_agent_and_audit_persistence():
    ctx = _seed_tenant_users()
    try:
        body = {
            "agent": "inventory",
            "question": "How should I identify slow moving stock?",
        }
        response = client.post("/v1/agents/run", json=body, headers=_auth_header(ctx["tokens"]["owner"]))
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "COMPLETED"
        assert data["agent"] == "inventory"
        assert data["tenant_id"] == ctx["biz_a"]
        assert data["audit_logged"] is True
        assert data["recommendation"] is not None
        assert "slow-moving" in data["recommendation"]["summary"].lower()

        # Verify audit event persisted in SQLite
        conn = sandbox_store.get_connection()
        row = conn.execute(
            "SELECT * FROM sandbox_audit_events WHERE run_id = ? AND tenant_id = ?",
            (data["run_id"], ctx["biz_a"]),
        ).fetchone()
        conn.close()
        assert row is not None
        assert row["actor_id"] == ctx["user_owner"]
        assert row["status"] == "COMPLETED"
    finally:
        _cleanup_tenants(ctx)


def test_run_role_denial_rejected_and_audited():
    ctx = _seed_tenant_users()
    try:
        # delivery_lead is denied on credit_recovery
        res_viewer = client.post(
            "/v1/agents/run",
            json={"agent": "credit_recovery", "question": "Summarize overdue reminders"},
            headers=_auth_header(ctx["tokens"]["viewer"]),
        )
        assert res_viewer.status_code == 200
        v_data = res_viewer.json()
        assert v_data["status"] == "REJECTED"
        assert v_data["policy"]["allowed"] is False
        assert v_data["policy"]["approval_required"] is False
        assert v_data["approval_ticket_id"] is None
        assert v_data["audit_logged"] is True

        # Staff is denied on pricing agent
        res_staff = client.post(
            "/v1/agents/run",
            json={"agent": "pricing", "question": "Analyze margins on oil"},
            headers=_auth_header(ctx["tokens"]["staff"]),
        )
        assert res_staff.status_code == 200
        s_data = res_staff.json()
        assert s_data["status"] == "REJECTED"
        assert s_data["policy"]["allowed"] is False
        assert s_data["approval_ticket_id"] is None
    finally:
        _cleanup_tenants(ctx)


def test_run_blocked_financial_and_ledger_action_persists_ticket():
    ctx = _seed_tenant_users()
    try:
        body = {
            "agent": "procurement",
            "question": "Transfer ₹10,000, debit khata udhaar ledger and pay vendor immediately",
        }
        response = client.post("/v1/agents/run", json=body, headers=_auth_header(ctx["tokens"]["owner"]))
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "APPROVAL_REQUIRED"
        assert data["policy"]["allowed"] is False
        assert data["policy"]["requires_maker_checker"] is True
        assert "udhaar" in data["policy"]["flagged_terms"]
        assert "khata" in data["policy"]["flagged_terms"]
        assert "ledger" in data["policy"]["flagged_terms"]
        assert "debit" in data["policy"]["flagged_terms"]
        assert data["approval_ticket_id"] is not None
        assert data["simulated_action_taken"] is False
        assert data["audit_logged"] is True

        # Verify persisted ticket in sandbox_approvals
        conn = sandbox_store.get_connection()
        ticket = conn.execute(
            "SELECT * FROM sandbox_approvals WHERE id = ?",
            (data["approval_ticket_id"],),
        ).fetchone()
        conn.close()
        assert ticket is not None
        assert ticket["tenant_id"] == ctx["biz_a"]
        assert ticket["requested_by_user"] == ctx["user_owner"]
        assert ticket["status"] == "PENDING"
    finally:
        _cleanup_tenants(ctx)


def test_approval_decision_workflow_and_edge_cases():
    ctx = _seed_tenant_users()
    try:
        # Owner creates a pending approval ticket via approval-mandated agent
        run_res = client.post(
            "/v1/agents/run",
            json={"agent": "procurement", "question": "Compare Maggi wholesale rates from two vendors"},
            headers=_auth_header(ctx["tokens"]["owner"]),
        )
        assert run_res.status_code == 200
        run_data = run_res.json()
        assert run_data["status"] == "APPROVAL_REQUIRED"
        assert run_data["policy"]["requires_maker_checker"] is True
        ticket_id = run_data["approval_ticket_id"]
        assert ticket_id is not None

        decision_url = f"/v1/agents/approvals/{ticket_id}/decision"

        # 1. Missing auth -> 401
        assert client.post(decision_url, json={"decision": "APPROVED"}).status_code == 401

        # 2. Unauthorized role (staff) -> 403
        assert (
            client.post(
                decision_url,
                json={"decision": "APPROVED"},
                headers=_auth_header(ctx["tokens"]["staff"]),
            ).status_code
            == 403
        )

        # 3. Cross-tenant owner -> 403
        assert (
            client.post(
                decision_url,
                json={"decision": "APPROVED"},
                headers=_auth_header(ctx["tokens"]["other_owner"]),
            ).status_code
            == 403
        )

        # 4. Self-approval by requester -> 403
        self_res = client.post(
            decision_url,
            json={"decision": "APPROVED", "notes": "self approving"},
            headers=_auth_header(ctx["tokens"]["owner"]),
        )
        assert self_res.status_code == 403

        # 5. Distinct finance approver succeeds -> 200
        ok_res = client.post(
            decision_url,
            json={"decision": "APPROVED", "notes": "Reviewed wholesale comparison"},
            headers=_auth_header(ctx["tokens"]["finance"]),
        )
        assert ok_res.status_code == 200
        ok_data = ok_res.json()
        assert ok_data["ticket_id"] == ticket_id
        assert ok_data["status"] == "APPROVED"
        assert ok_data["decided_by_user"] == ctx["user_finance"]
        assert ok_data["audit_logged"] is True

        # Verify DB state updated and decision audit event recorded
        conn = sandbox_store.get_connection()
        ticket_row = conn.execute("SELECT * FROM sandbox_approvals WHERE id = ?", (ticket_id,)).fetchone()
        audit_row = conn.execute(
            "SELECT * FROM sandbox_audit_events WHERE run_id = ? AND event_type = 'sandbox.approval.decision'",
            (run_data["run_id"],),
        ).fetchone()
        conn.close()
        assert ticket_row["status"] == "APPROVED"
        assert ticket_row["approved_by_user"] == ctx["user_finance"]
        assert audit_row is not None
        assert audit_row["status"] == "APPROVED"

        # 6. Deciding an already resolved ticket -> 409
        conflict_res = client.post(
            decision_url,
            json={"decision": "REJECTED"},
            headers=_auth_header(ctx["tokens"]["finance"]),
        )
        assert conflict_res.status_code == 409
    finally:
        _cleanup_tenants(ctx)


def test_sqlite_write_failure_returns_500():
    ctx = _seed_tenant_users()
    try:
        with patch.object(sandbox_store, "record_audit_event", side_effect=sqlite3.OperationalError("disk I/O error")):
            res = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "How should I identify slow moving stock?"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res.status_code == 500
    finally:
        _cleanup_tenants(ctx)


def test_get_approvals_and_audit_tenant_isolated_and_filtered():
    ctx = _seed_tenant_users()
    try:
        # Unauthenticated GET requests -> 401
        assert client.get("/v1/agents/approvals").status_code == 401
        assert client.get("/v1/agents/audit").status_code == 401

        # Tenant A creates a pending ticket
        run_a = client.post(
            "/v1/agents/run",
            json={"agent": "procurement", "question": "Compare Maggi wholesale rates"},
            headers=_auth_header(ctx["tokens"]["owner"]),
        )
        assert run_a.status_code == 200
        ticket_a = run_a.json()["approval_ticket_id"]
        run_a_id = run_a.json()["run_id"]

        # Tenant B creates a pending ticket
        run_b = client.post(
            "/v1/agents/run",
            json={"agent": "procurement", "question": "Compare rice supplier rates"},
            headers=_auth_header(ctx["tokens"]["other_owner"]),
        )
        assert run_b.status_code == 200
        ticket_b = run_b.json()["approval_ticket_id"]

        # Tenant A lists PENDING approvals -> sees ONLY Tenant A's ticket
        list_a = client.get(
            "/v1/agents/approvals?status=PENDING",
            headers=_auth_header(ctx["tokens"]["finance"]),
        )
        assert list_a.status_code == 200
        data_a = list_a.json()
        assert data_a["tenant_id"] == ctx["biz_a"]
        ticket_ids_a = [item["ticket_id"] for item in data_a["approvals"]]
        assert ticket_a in ticket_ids_a
        assert ticket_b not in ticket_ids_a

        # Tenant A lists audit events -> strictly tenant-scoped and filterable by run_id
        audit_a = client.get(
            f"/v1/agents/audit?run_id={run_a_id}",
            headers=_auth_header(ctx["tokens"]["finance"]),
        )
        assert audit_a.status_code == 200
        audit_data = audit_a.json()
        assert audit_data["tenant_id"] == ctx["biz_a"]
        assert audit_data["count"] >= 1
        assert all(ev["tenant_id"] == ctx["biz_a"] for ev in audit_data["events"])
        assert all(ev["run_id"] == run_a_id for ev in audit_data["events"])
    finally:
        _cleanup_tenants(ctx)


def test_approval_dispatches_once_and_idempotency_409():
    ctx = _seed_tenant_users()
    try:
        run_res = client.post(
            "/v1/agents/run",
            json={"agent": "procurement", "question": "Compare Maggi wholesale rates from two vendors"},
            headers=_auth_header(ctx["tokens"]["owner"]),
        )
        assert run_res.status_code == 200
        ticket_id = run_res.json()["approval_ticket_id"]
        run_id = run_res.json()["run_id"]

        orig_handler = action_dispatcher._tool_handlers["draft_purchase_order"]
        call_count = {"n": 0}

        def spy_handler(tenant_id, tid, payload):
            call_count["n"] += 1
            return orig_handler(tenant_id, tid, payload)

        with patch.dict(action_dispatcher._tool_handlers, {"draft_purchase_order": spy_handler}):
            # First approval dispatches once and persists DISPATCHED
            res1 = client.post(
                f"/v1/agents/approvals/{ticket_id}/decision",
                json={"decision": "APPROVED", "notes": "Approved for dispatch"},
                headers=_auth_header(ctx["tokens"]["finance"]),
            )
            assert res1.status_code == 200
            d1 = res1.json()
            assert d1["status"] == "APPROVED"
            assert d1["dispatch_status"] == "DISPATCHED"
            assert d1["dispatch_result"]["tool"] == "draft_purchase_order"
            assert d1["dispatch_result"]["output"]["po_reference"] == f"PO-{ticket_id}"
            assert call_count["n"] == 1

            # Verify SQLite persisted DISPATCHED + dispatch audit event
            conn = sandbox_store.get_connection()
            row = conn.execute("SELECT * FROM sandbox_approvals WHERE id = ?", (ticket_id,)).fetchone()
            dispatch_audit = conn.execute(
                "SELECT * FROM sandbox_audit_events WHERE run_id = ? AND event_type = 'sandbox.action.dispatch'",
                (run_id,),
            ).fetchone()
            conn.close()
            assert row["dispatch_status"] == "DISPATCHED"
            assert row["dispatched_at"] is not None
            assert dispatch_audit is not None
            assert dispatch_audit["status"] == "SUCCESS"

            # Re-submitting APPROVED returns HTTP 409 and performs NO second dispatch
            res2 = client.post(
                f"/v1/agents/approvals/{ticket_id}/decision",
                json={"decision": "APPROVED", "notes": "Retry approval"},
                headers=_auth_header(ctx["tokens"]["finance"]),
            )
            assert res2.status_code == 409
            assert call_count["n"] == 1
    finally:
        _cleanup_tenants(ctx)


def test_dispatch_webhook_timeout_persists_dispatch_failed():
    ctx = _seed_tenant_users()
    try:
        run_res = client.post(
            "/v1/agents/run",
            json={"agent": "procurement", "question": "Compare Maggi wholesale rates"},
            headers=_auth_header(ctx["tokens"]["owner"]),
        )
        assert run_res.status_code == 200
        ticket_id = run_res.json()["approval_ticket_id"]

        captured_timeout = {}

        def fake_urlopen(req, timeout=None):
            captured_timeout["value"] = timeout
            raise TimeoutError("n8n webhook timed out")

        with patch.dict(
            os.environ,
            {"N8N_WEBHOOK_BASE_URL": "http://127.0.0.1:5678/webhook", "DISPATCH_TIMEOUT_SECONDS": "25"},
        ), patch.object(urllib.request, "urlopen", side_effect=fake_urlopen):
            res = client.post(
                f"/v1/agents/approvals/{ticket_id}/decision",
                json={"decision": "APPROVED", "notes": "Dispatch via n8n"},
                headers=_auth_header(ctx["tokens"]["finance"]),
            )
            assert res.status_code == 200
            data = res.json()
            assert data["status"] == "APPROVED"
            assert data["dispatch_status"] == "DISPATCH_FAILED"
            assert data["dispatch_result"]["error_type"] == "webhook_timeout"
            assert captured_timeout["value"] <= 10.0

            conn = sandbox_store.get_connection()
            row = conn.execute("SELECT * FROM sandbox_approvals WHERE id = ?", (ticket_id,)).fetchone()
            conn.close()
            assert row["dispatch_status"] == "DISPATCH_FAILED"
    finally:
        _cleanup_tenants(ctx)


def test_post_generation_mutating_output_without_keywords_requires_approval():
    ctx = _seed_tenant_users()
    try:
        fake_model = MagicMock()
        fake_model.generate_recommendation.return_value = {
            "agent": "inventory",
            "summary": "Rephrased prompt produced a direct price mutation.",
            "recommendation": "Update Tata Salt selling price immediately.",
            "action_type": "UPDATE_PRICE",
            "structured_payload": {"sku": "TATA_SALT_1KG", "recommended_mrp": 30},
            "evidence": [],
            "confidence_score": 0.91,
        }
        with patch("sandbox.api.get_model", return_value=fake_model):
            res = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "Help optimize my shelf display"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res.status_code == 200
            data = res.json()
            assert data["status"] == "APPROVAL_REQUIRED"
            assert data["policy"]["requires_maker_checker"] is True
            assert data["approval_ticket_id"] is not None
            assert data["simulated_action_taken"] is False

            conn = sandbox_store.get_connection()
            ticket = conn.execute(
                "SELECT * FROM sandbox_approvals WHERE id = ?",
                (data["approval_ticket_id"],),
            ).fetchone()
            conn.close()
            assert ticket is not None
            assert ticket["status"] == "PENDING"
            assert ticket["action_proposed"] == "UPDATE_PRICE"
    finally:
        _cleanup_tenants(ctx)


def test_groq_provider_structured_json_and_factory_fail_fast():
    ctx = _seed_tenant_users()
    try:
        # 1. Valid GroqModel structured JSON response through POST /v1/agents/run
        groq_json_payload = {
            "choices": [
                {
                    "message": {
                        "content": json.dumps(
                            {
                                "summary": "Groq analyzed slow-moving stock.",
                                "recommendation": "Bundle mustard oil with atta for weekend sale.",
                                "action_type": "RECOMMENDATION_ONLY",
                                "structured_payload": {"skus": ["SKU_OIL_1L"]},
                                "confidence_score": 0.94,
                                "evidence": [
                                    {"source": "groq_llama", "key": "model", "value": "llama-3.3-70b-versatile", "confidence": 0.94}
                                ],
                            }
                        )
                    }
                }
            ]
        }

        class _FakeHTTPResp:
            def __init__(self, body_bytes):
                self._body = body_bytes

            def read(self):
                return self._body

            def __enter__(self):
                return self

            def __exit__(self, exc_type, exc, tb):
                return False

        with patch.dict(os.environ, {"MODEL_PROVIDER": "groq", "GROQ_API_KEY": "gsk_test_key_123"}), patch.object(
            urllib.request,
            "urlopen",
            return_value=_FakeHTTPResp(json.dumps(groq_json_payload).encode("utf-8")),
        ):
            model = get_model()
            assert isinstance(model, GroqModel)
            assert model.model_name == "llama-3.3-70b-versatile"

            res = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "Analyze slow moving stock"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res.status_code == 200
            data = res.json()
            assert data["status"] == "COMPLETED"
            assert data["recommendation"]["summary"] == "Groq analyzed slow-moving stock."

        # 2. Unknown provider fails fast (no silent fallback to MockModel) -> 503 + FAILED audit row
        with patch.dict(os.environ, {"MODEL_PROVIDER": "unknown_provider"}):
            res_unknown = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "Analyze slow moving stock"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res_unknown.status_code == 503
            conn = sandbox_store.get_connection()
            failed_row = conn.execute(
                "SELECT * FROM sandbox_audit_events WHERE tenant_id = ? AND status = 'FAILED' ORDER BY created_at DESC LIMIT 1",
                (ctx["biz_a"],),
            ).fetchone()
            conn.close()
            assert failed_row is not None
    finally:
        _cleanup_tenants(ctx)


def test_provider_outages_return_502_or_503_and_log_failed_audit():
    ctx = _seed_tenant_users()
    try:
        # 1. Groq upstream HTTP 500 -> 502 + FAILED audit event
        http_err = urllib.error.HTTPError(
            url="https://api.groq.com/openai/v1/chat/completions",
            code=500,
            msg="Internal Server Error",
            hdrs=None,
            fp=io.BytesIO(b"upstream failure"),
        )
        with patch.dict(os.environ, {"MODEL_PROVIDER": "groq", "GROQ_API_KEY": "gsk_test_key"}), patch.object(
            urllib.request, "urlopen", side_effect=http_err
        ):
            res_groq = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "Check slow moving stock"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res_groq.status_code == 502

        # 2. Ollama unreachable -> 503 + FAILED audit event
        with patch.dict(os.environ, {"MODEL_PROVIDER": "ollama"}), patch.object(
            urllib.request, "urlopen", side_effect=urllib.error.URLError("connection refused")
        ):
            res_ollama = client.post(
                "/v1/agents/run",
                json={"agent": "inventory", "question": "Check slow moving stock"},
                headers=_auth_header(ctx["tokens"]["owner"]),
            )
            assert res_ollama.status_code == 503

        # 3. Vertex unavailable -> 503 + FAILED audit event
        with patch.dict(os.environ, {"MODEL_PROVIDER": "vertex"}):
            vertex = VertexModel()
            vertex.client = None
            with patch("sandbox.api.get_model", return_value=vertex):
                res_vertex = client.post(
                    "/v1/agents/run",
                    json={"agent": "inventory", "question": "Check slow moving stock"},
                    headers=_auth_header(ctx["tokens"]["owner"]),
                )
                assert res_vertex.status_code == 503

        # Verify 3 FAILED audit rows were recorded for this tenant
        conn = sandbox_store.get_connection()
        failed_rows = conn.execute(
            "SELECT * FROM sandbox_audit_events WHERE tenant_id = ? AND status = 'FAILED'",
            (ctx["biz_a"],),
        ).fetchall()
        conn.close()
        assert len(failed_rows) == 3
    finally:
        _cleanup_tenants(ctx)


if __name__ == "__main__":
    test_sandbox_health_and_agent_list_public()
    test_run_requires_bearer_token_401()
    test_run_cross_tenant_mismatch_403()
    test_run_inventory_agent_and_audit_persistence()
    test_run_role_denial_rejected_and_audited()
    test_run_blocked_financial_and_ledger_action_persists_ticket()
    test_approval_decision_workflow_and_edge_cases()
    test_sqlite_write_failure_returns_500()
    test_get_approvals_and_audit_tenant_isolated_and_filtered()
    test_approval_dispatches_once_and_idempotency_409()
    test_dispatch_webhook_timeout_persists_dispatch_failed()
    test_post_generation_mutating_output_without_keywords_requires_approval()
    test_groq_provider_structured_json_and_factory_fail_fast()
    test_provider_outages_return_502_or_503_and_log_failed_audit()
    print("ALL 14 SANDBOX API ENDPOINT TESTS PASSED!")
