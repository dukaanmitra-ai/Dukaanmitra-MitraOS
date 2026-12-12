"""
DukaanMitra AI Engineering Sandbox - Fast-API Endpoint Tests
Covers public health/list routes, Bearer auth (401), tenant isolation (403),
RBAC role enforcement, ledger keyword blocks, SQLite audit/approval persistence,
maker-checker approval decisions (including self-approval and 409 conflict),
and SQLite write failure (500) handling.
"""

import os
import sqlite3
import sys
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from fastapi.testclient import TestClient
import app as app_module
from sandbox import store as sandbox_store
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


if __name__ == "__main__":
    test_sandbox_health_and_agent_list_public()
    test_run_requires_bearer_token_401()
    test_run_cross_tenant_mismatch_403()
    test_run_inventory_agent_and_audit_persistence()
    test_run_role_denial_rejected_and_audited()
    test_run_blocked_financial_and_ledger_action_persists_ticket()
    test_approval_decision_workflow_and_edge_cases()
    test_sqlite_write_failure_returns_500()
    print("ALL 8 SANDBOX API ENDPOINT TESTS PASSED!")
