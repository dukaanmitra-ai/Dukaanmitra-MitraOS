"""
Comprehensive Governance, 5-Tier RBAC, Maker-Checker, and HTTP Outbox Relay Test Suite
for apps/ai-services.

Covers:
1. All 33 previously exposed workflow routes + confirm_action return HTTP 401 without valid credentials.
2. Fail-closed HTTP 503 when APP_SECRET or CORE_ENGINE_INTERNAL_SECRET is unset.
3. 5-tier RBAC + shop role allowlist enforcement (403 for unauthorized roles) and cross-tenant isolation (403).
4. Signed X-Core-Auth-Context + X-Core-Auth-Signature verification matching core-engine middleware.
5. Maker-checker separation on confirm_action, Mowglai approve/{project_id}, autopilot-marketing, and subscription/upgrade.
6. HTTP outbox relay: signs events with CORE_ENGINE_INTERNAL_SECRET, delivers to POST /events with idempotency key,
   marks processed ONLY on HTTP 202, retries transient failures, tracks retry_count and failed status.
7. Immutable audit_log entries for mutations, approvals, dispatches, and denials.
8. Public routes (GET /api/health, GET /api/templates, /webhooks/whatsapp) remain accessible.
"""

import hashlib
import hmac
import json
import os
import shutil
import sqlite3
import sys
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import app as app_module
import extensions
import governance
from mowglai_delivery_agent import SANDBOX_BASE_DIR
from superintelligence import init_superintelligence_db, utc_now

client = TestClient(app_module.app)


def _seed_governance_fixtures():
    app_module.init_db()
    init_superintelligence_db(app_module.DB_PATH)
    extensions.init_extended_db(app_module.DB_PATH)

    conn = app_module.db()
    now_ts = utc_now()
    exp_future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()

    biz_a = f"gov_biz_a_{uuid.uuid4().hex[:6]}"
    biz_b = f"gov_biz_b_{uuid.uuid4().hex[:6]}"

    conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (biz_a, "Gov Shop A", "retail", "INR", now_ts))
    conn.execute("INSERT INTO businesses VALUES(?,?,?,?,?)", (biz_b, "Gov Shop B", "retail", "INR", now_ts))

    users = {
        "super_admin": (f"usr_sa_{uuid.uuid4().hex[:6]}", biz_a, "Super Admin", "owner", "super_admin"),
        "finance": (f"usr_fin_{uuid.uuid4().hex[:6]}", biz_a, "Finance User", "manager", "finance"),
        "operations": (f"usr_ops_{uuid.uuid4().hex[:6]}", biz_a, "Ops User", "manager", "operations"),
        "support": (f"usr_sup_{uuid.uuid4().hex[:6]}", biz_a, "Support User", "staff", "support"),
        "developer": (f"usr_dev_{uuid.uuid4().hex[:6]}", biz_a, "Dev User", "staff", "developer"),
        "owner": (f"usr_own_{uuid.uuid4().hex[:6]}", biz_a, "Owner A", "owner", "owner"),
        "manager": (f"usr_mgr_{uuid.uuid4().hex[:6]}", biz_a, "Manager A", "manager", "manager"),
        "staff": (f"usr_stf_{uuid.uuid4().hex[:6]}", biz_a, "Staff A", "staff", "staff"),
        "viewer": (f"usr_vwr_{uuid.uuid4().hex[:6]}", biz_a, "Viewer A", "viewer", "viewer"),
        "other_owner": (f"usr_oth_{uuid.uuid4().hex[:6]}", biz_b, "Owner B", "owner", "owner"),
    }

    tokens = {}
    user_ids = {}
    for key, (uid, bid, name, db_role, tok_role) in users.items():
        conn.execute("INSERT INTO users VALUES(?,?,?,?,?)", (uid, bid, name, db_role, now_ts))
        tok = f"tok_{key}_{uuid.uuid4().hex}"
        conn.execute("INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)", (tok, uid, bid, tok_role, exp_future, now_ts))
        tokens[key] = tok
        user_ids[key] = uid

    prod_a = f"prod_gov_{uuid.uuid4().hex[:6]}"
    conn.execute(
        """INSERT INTO products (id, business_id, name, sku, category, unit, quantity, reorder_level, cost_price, selling_price, attributes_json, created_at, updated_at)
           VALUES (?, ?, 'Aashirvaad Aata 5kg', 'AATA5', 'staples', 'bag', 30, 5, 210.0, 250.0, '{}', ?, ?)""",
        (prod_a, biz_a, now_ts, now_ts),
    )
    conn.commit()
    conn.close()

    return {
        "biz_a": biz_a,
        "biz_b": biz_b,
        "prod_a": prod_a,
        "tokens": tokens,
        "user_ids": user_ids,
    }


def _cleanup(ctx, project_ids=()):
    conn = app_module.db()
    bizzes = (ctx["biz_a"], ctx["biz_b"])
    conn.execute("DELETE FROM sale_items WHERE sale_id IN (SELECT id FROM sales WHERE business_id IN (?, ?))", bizzes)
    conn.execute("DELETE FROM sales WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM outbox_events WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM pending_actions WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM stock_movements WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM products WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM audit_log WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM auth_tokens WHERE business_id IN (?, ?)", bizzes)
    conn.execute("DELETE FROM users WHERE business_id IN (?, ?)", bizzes)
    try:
        conn.execute("DELETE FROM shop_subscriptions WHERE business_id IN (?, ?)", bizzes)
    except sqlite3.Error:
        pass
    try:
        conn.execute("DELETE FROM sandbox_approvals WHERE tenant_id IN (?, ?)", bizzes)
    except sqlite3.Error:
        pass
    try:
        conn.execute("DELETE FROM company_branches WHERE business_id IN (?, ?)", bizzes)
    except sqlite3.Error:
        pass
    conn.execute("DELETE FROM businesses WHERE id IN (?, ?)", bizzes)
    conn.commit()
    conn.close()
    for pid in project_ids:
        shutil.rmtree(SANDBOX_BASE_DIR / pid, ignore_errors=True)


def _bearer(token: str):
    return {"Authorization": f"Bearer {token}"}


def test_public_health_templates_and_whatsapp_webhook_remain_accessible():
    assert client.get("/api/health").status_code == 200
    assert client.get("/api/templates").status_code == 200

    # Meta webhook remains signature-verified (not blocked by Bearer auth)
    payload = b'{"entry":[]}'
    with patch.object(app_module, "WA_APP_SECRET", "wa_test_secret"):
        sig = "sha256=" + hmac.new(b"wa_test_secret", payload, hashlib.sha256).hexdigest()
        res = client.post("/webhooks/whatsapp", content=payload, headers={"X-Hub-Signature-256": sig})
        assert res.status_code == 200
        assert res.json()["received"] is True


def test_all_33_workflow_routes_and_confirm_action_reject_unauthenticated_401():
    ctx = _seed_governance_fixtures()
    biz = ctx["biz_a"]
    try:
        unauthenticated_calls = [
            # Mowglai (7 routes)
            ("POST", "/api/v1/mowglai/brief", {"json": {"business_name": "X", "owner_name": "Y", "phone": "9999999999"}}),
            ("POST", "/api/v1/mowglai/plan/proj_1", {}),
            ("POST", "/api/v1/mowglai/generate/proj_1", {}),
            ("POST", "/api/v1/mowglai/qa-report/proj_1", {}),
            ("GET", "/api/v1/mowglai/preview/proj_1", {}),
            ("POST", "/api/v1/mowglai/approve/proj_1", {}),
            ("GET", "/api/v1/mowglai/projects", {}),
            # Platform modules (7 routes)
            ("POST", "/api/v1/modules/marketing/generate", {"json": {"product_name": "Salt", "price": 20}}),
            ("POST", "/api/v1/modules/crm/retention-draft", {"json": {"customer_name": "Ram", "days_inactive": 30}}),
            ("POST", "/api/v1/modules/feedback/route", {"json": {"rating": 5}}),
            ("POST", "/api/v1/modules/safety/call-check", {"json": {"text": "share otp"}}),
            ("POST", "/api/v1/modules/verticals/salon-estimate", {"json": {"services": []}}),
            ("POST", "/api/v1/modules/verticals/construction-estimate", {"json": {"area_sqft": 100, "rate_per_sqft": 50}}),
            ("POST", "/api/v1/modules/verticals/pet-tag", {"json": {"pet_name": "Max", "breed": "Lab", "owner_phone": "9999999999"}}),
            # Core brain (7 routes)
            ("GET", f"/api/v1/core-brain/magic-insights/{biz}", {}),
            ("POST", f"/api/v1/core-brain/upload-csv/{biz}", {"files": {"file": ("a.csv", b"name,price\nSalt,20\n", "text/csv")}}),
            ("POST", f"/api/v1/core-brain/voice-bookkeeping/{biz}", {"json": {"voice_text": "Ram ne 100 udhaar li"}}),
            ("GET", f"/api/v1/core-brain/supplier-arbitrage/{biz}", {}),
            ("POST", f"/api/v1/core-brain/autopilot-marketing/{biz}", {"json": {"dry_run": True}}),
            ("GET", f"/api/v1/core-brain/subscription/{biz}", {}),
            ("POST", f"/api/v1/core-brain/subscription/{biz}/upgrade", {"json": {"target_tier": "silver_299"}}),
            # Company entity (3 routes)
            ("POST", "/api/v1/company/profile", {"json": {}}),
            ("GET", "/api/v1/company/profile", {}),
            ("POST", "/api/v1/company/branches?company_id=c1&business_id=b1&branch_name=b&city=d&pincode=110001", {}),
            # Extensions (9 routes)
            ("POST", f"/api/businesses/{biz}/sales", {"json": {"items": [{"product_id": ctx["prod_a"], "quantity": 1}]}}),
            ("GET", f"/api/businesses/{biz}/sales", {}),
            ("GET", f"/api/businesses/{biz}/outbox", {}),
            ("POST", f"/api/businesses/{biz}/outbox/dispatch", {}),
            ("GET", "/api/mcp/tools", {}),
            ("POST", "/api/mcp/call", {"json": {"tool": "get_inventory_summary", "arguments": {}}}),
            ("POST", "/api/compliance/validate-invoice", {"json": {}}),
            ("POST", "/api/compliance/reconcile-gstr2b", {"json": {}}),
            ("GET", "/api/compliance/calendar", {}),
            # app.py confirm_action
            ("POST", "/api/agent/actions/act_123/confirm", {"json": {"approve": True}}),
        ]
        for method, path, kwargs in unauthenticated_calls:
            res = client.request(method, path, **kwargs)
            assert res.status_code == 401, f"Expected 401 on {method} {path}, got {res.status_code}"
    finally:
        _cleanup(ctx)


def test_fail_closed_503_when_secrets_unset():
    ctx = _seed_governance_fixtures()
    try:
        # Signed context header when CORE_ENGINE_INTERNAL_SECRET is unset -> 503
        with patch.dict(os.environ, {"CORE_ENGINE_INTERNAL_SECRET": ""}, clear=False):
            res = client.get(
                f"/api/businesses/{ctx['biz_a']}/outbox",
                headers={
                    "X-Core-Auth-Context": "e30",
                    "X-Core-Auth-Signature": "deadbeef",
                },
            )
            assert res.status_code == 503

            # Outbox dispatch fails closed with 503 when CORE_ENGINE_INTERNAL_SECRET is unset
            res_dispatch = client.post(
                f"/api/businesses/{ctx['biz_a']}/outbox/dispatch",
                headers=_bearer(ctx["tokens"]["owner"]),
            )
            assert res_dispatch.status_code == 503

        # APP_SECRET unset -> 503 on require_service_auth
        with patch.dict(os.environ, {"APP_SECRET": ""}, clear=False), patch.object(app_module, "APP_SECRET", ""):
            res_upload = client.post("/api/uploads", files={"file": ("a.txt", b"hi", "text/plain")})
            assert res_upload.status_code == 503
    finally:
        _cleanup(ctx)


def test_signed_core_context_and_five_tier_rbac_and_tenant_isolation():
    ctx = _seed_governance_fixtures()
    biz_a, biz_b = ctx["biz_a"], ctx["biz_b"]
    try:
        with patch.dict(os.environ, {"CORE_ENGINE_INTERNAL_SECRET": "test_internal_secret_123"}):
            # Valid signed X-Core-Auth-Context for finance role on biz_a -> 200
            fin_headers = governance.sign_core_auth_context(
                uid=ctx["user_ids"]["finance"],
                role="finance",
                shop_id=biz_a,
                store_id=biz_a,
                secret="test_internal_secret_123",
            )
            res_ok = client.get(f"/api/businesses/{biz_a}/outbox", headers=fin_headers)
            assert res_ok.status_code == 200

            # Cross-tenant access with biz_a token targeting biz_b -> 403
            res_cross = client.get(f"/api/businesses/{biz_b}/outbox", headers=fin_headers)
            assert res_cross.status_code == 403

            # Support role cannot dispatch outbox -> 403
            sup_res = client.post(f"/api/businesses/{biz_a}/outbox/dispatch", headers=_bearer(ctx["tokens"]["support"]))
            assert sup_res.status_code == 403

            # Viewer role denied across platform modules -> 403
            vwr_res = client.post(
                "/api/v1/modules/marketing/generate",
                json={"product_name": "Salt", "price": 20},
                headers=_bearer(ctx["tokens"]["viewer"]),
            )
            assert vwr_res.status_code == 403

            # Staff role cannot mutate company profile -> 403; finance can -> 200
            staff_co = client.post("/api/v1/company/profile", json={}, headers=_bearer(ctx["tokens"]["staff"]))
            assert staff_co.status_code == 403
            fin_co = client.post("/api/v1/company/profile", json={}, headers=_bearer(ctx["tokens"]["finance"]))
            assert fin_co.status_code == 200

            # Cross-tenant denial is recorded in audit_log
            conn = app_module.db()
            denial = conn.execute(
                "SELECT * FROM audit_log WHERE business_id=? AND action='auth.denied' ORDER BY created_at DESC LIMIT 1",
                (biz_b,),
            ).fetchone()
            conn.close()
            assert denial is not None
    finally:
        _cleanup(ctx)


def test_confirm_action_maker_checker_blocks_self_approval():
    ctx = _seed_governance_fixtures()
    biz_a = ctx["biz_a"]
    try:
        # Insert a pending action requested by owner
        action_id = f"act_{uuid.uuid4().hex[:8]}"
        conn = app_module.db()
        conn.execute(
            "INSERT INTO pending_actions VALUES(?,?,?,?,?,?,?)",
            (
                action_id,
                biz_a,
                ctx["user_ids"]["owner"],
                "stock_change",
                json.dumps({"product_id": ctx["prod_a"], "delta": 5, "reason": "restock"}),
                "pending",
                utc_now(),
            ),
        )
        conn.commit()
        conn.close()

        # Self-approval by requester (owner) MUST fail with 403 and leave state unchanged
        res_self = client.post(
            f"/api/agent/actions/{action_id}/confirm",
            json={"approve": True},
            headers=_bearer(ctx["tokens"]["owner"]),
        )
        assert res_self.status_code == 403

        # Staff cannot approve -> 403
        res_staff = client.post(
            f"/api/agent/actions/{action_id}/confirm",
            json={"approve": True},
            headers=_bearer(ctx["tokens"]["staff"]),
        )
        assert res_staff.status_code == 403

        # Cross-tenant owner cannot approve -> 403
        res_other = client.post(
            f"/api/agent/actions/{action_id}/confirm",
            json={"approve": True},
            headers=_bearer(ctx["tokens"]["other_owner"]),
        )
        assert res_other.status_code == 403

        # Verify state is still pending and stock unchanged (30)
        conn = app_module.db()
        pa = conn.execute("SELECT status FROM pending_actions WHERE id=?", (action_id,)).fetchone()
        qty = conn.execute("SELECT quantity FROM products WHERE id=?", (ctx["prod_a"],)).fetchone()["quantity"]
        conn.close()
        assert pa["status"] == "pending"
        assert qty == 30

        # Independent manager approves -> 200, stock becomes 35, audit records manager
        res_ok = client.post(
            f"/api/agent/actions/{action_id}/confirm",
            json={"approve": True},
            headers=_bearer(ctx["tokens"]["manager"]),
        )
        assert res_ok.status_code == 200
        assert res_ok.json()["quantity"] == 35
        assert res_ok.json()["approved_by"] == ctx["user_ids"]["manager"]
    finally:
        _cleanup(ctx)


def test_mowglai_delivery_maker_checker_and_tenant_isolation():
    ctx = _seed_governance_fixtures()
    proj_id = f"mow_gov_{uuid.uuid4().hex[:6]}"
    try:
        # Operations creates brief
        res_brief = client.post(
            "/api/v1/mowglai/brief",
            json={
                "project_id": proj_id,
                "business_name": "Gov Kirana",
                "owner_name": "Owner A",
                "phone": "+919876543210",
            },
            headers=_bearer(ctx["tokens"]["owner"]),
        )
        assert res_brief.status_code == 200
        assert res_brief.json()["business_id"] == ctx["biz_a"]
        assert res_brief.json()["requester_id"] == ctx["user_ids"]["owner"]

        # Other tenant cannot plan or preview -> 403
        assert client.post(f"/api/v1/mowglai/plan/{proj_id}", headers=_bearer(ctx["tokens"]["other_owner"])).status_code == 403

        # Operations generates site and QA
        assert client.post(f"/api/v1/mowglai/generate/{proj_id}", headers=_bearer(ctx["tokens"]["operations"])).status_code == 200

        # Requester (owner) attempts self-approval even with spoofed query params -> 403
        res_self = client.post(
            f"/api/v1/mowglai/approve/{proj_id}?approver_name=FakeAdmin&role=super_admin",
            headers=_bearer(ctx["tokens"]["owner"]),
        )
        assert res_self.status_code == 403
        assert not (SANDBOX_BASE_DIR / proj_id / "approval.json").exists()

        # Independent finance approver succeeds -> 200 and logs actor ID
        res_approve = client.post(
            f"/api/v1/mowglai/approve/{proj_id}",
            headers=_bearer(ctx["tokens"]["finance"]),
        )
        assert res_approve.status_code == 200
        data = res_approve.json()
        assert data["approver_id"] == ctx["user_ids"]["finance"]
        assert data["approver_role"] == "finance"

        conn = app_module.db()
        aud = conn.execute(
            "SELECT * FROM audit_log WHERE business_id=? AND action='mowglai.delivery.approved' AND entity_id=?",
            (ctx["biz_a"], proj_id),
        ).fetchone()
        conn.close()
        assert aud is not None
        assert aud["actor_id"] == ctx["user_ids"]["finance"]
    finally:
        _cleanup(ctx, project_ids=(proj_id,))


def test_core_brain_high_impact_routes_gated_behind_approval_tickets():
    ctx = _seed_governance_fixtures()
    biz_a = ctx["biz_a"]
    try:
        # 1. Request subscription upgrade without ticket -> 202 approval_required
        res_req = client.post(
            f"/api/v1/core-brain/subscription/{biz_a}/upgrade",
            json={"target_tier": "silver_299"},
            headers=_bearer(ctx["tokens"]["operations"]),
        )
        assert res_req.status_code == 202
        ticket_id = res_req.json()["approval_ticket_id"]

        # 2. Requester cannot self-approve ticket -> 403
        res_self = client.post(
            f"/api/v1/core-brain/approvals/{ticket_id}/decision",
            json={"decision": "APPROVED"},
            headers=_bearer(ctx["tokens"]["operations"]),
        )
        assert res_self.status_code == 403

        # 3. Independent finance approves ticket -> 200
        res_dec = client.post(
            f"/api/v1/core-brain/approvals/{ticket_id}/decision",
            json={"decision": "APPROVED", "notes": "Approved for billing upgrade"},
            headers=_bearer(ctx["tokens"]["finance"]),
        )
        assert res_dec.status_code == 200
        assert res_dec.json()["status"] == "APPROVED"

        # 4. Execute subscription upgrade with approved ticket -> 200
        res_exec = client.post(
            f"/api/v1/core-brain/subscription/{biz_a}/upgrade",
            json={"target_tier": "silver_299", "approval_ticket_id": ticket_id},
            headers=_bearer(ctx["tokens"]["operations"]),
        )
        assert res_exec.status_code == 200
        assert res_exec.json()["new_tier"] == "silver_299"

        # 5. Autopilot marketing also requires approval ticket
        res_mkt_req = client.post(
            f"/api/v1/core-brain/autopilot-marketing/{biz_a}",
            json={"dry_run": True},
            headers=_bearer(ctx["tokens"]["operations"]),
        )
        assert res_mkt_req.status_code == 202
        mkt_ticket = res_mkt_req.json()["approval_ticket_id"]

        res_mkt_dec = client.post(
            f"/api/v1/core-brain/approvals/{mkt_ticket}/decision",
            json={"decision": "APPROVED"},
            headers=_bearer(ctx["tokens"]["manager"]),
        )
        assert res_mkt_dec.status_code == 200

        res_mkt_exec = client.post(
            f"/api/v1/core-brain/autopilot-marketing/{biz_a}",
            json={"dry_run": True, "approval_ticket_id": mkt_ticket},
            headers=_bearer(ctx["tokens"]["operations"]),
        )
        assert res_mkt_exec.status_code == 200
    finally:
        _cleanup(ctx)


def test_outbox_http_relay_retries_and_only_marks_processed_on_202():
    ctx = _seed_governance_fixtures()
    biz_a = ctx["biz_a"]
    try:
        # Create a sale (with idempotency key) to enqueue an outbox event
        idemp_key = f"sale_idemp_{uuid.uuid4().hex[:8]}"
        res_sale = client.post(
            f"/api/businesses/{biz_a}/sales",
            json={"items": [{"product_id": ctx["prod_a"], "quantity": 2}], "payment_mode": "upi"},
            headers={**_bearer(ctx["tokens"]["staff"]), "X-Idempotency-Key": idemp_key},
        )
        assert res_sale.status_code == 200
        outbox_id = res_sale.json()["outbox_event_id"]

        # Replay sale with same idempotency key does not duplicate sale or outbox
        res_replay = client.post(
            f"/api/businesses/{biz_a}/sales",
            json={"items": [{"product_id": ctx["prod_a"], "quantity": 2}], "payment_mode": "upi"},
            headers={**_bearer(ctx["tokens"]["staff"]), "X-Idempotency-Key": idemp_key},
        )
        assert res_replay.status_code == 200
        assert res_replay.json()["idempotent_replay"] is True

        # Case 1: Transient failure (502) then 202 -> retries and marks processed only after 202
        calls = []

        def _flaky_post(url, headers, payload, timeout=5.0):
            calls.append((url, headers, payload))
            if len(calls) == 1:
                return 502, "Bad Gateway"
            return 202, '{"success":true}'

        with patch.dict(os.environ, {"CORE_ENGINE_INTERNAL_SECRET": "relay_secret_xyz", "CORE_ENGINE_URL": "http://core.local:3000"}):
            with patch.object(extensions, "post_outbox_event", side_effect=_flaky_post):
                res_disp = client.post(
                    f"/api/businesses/{biz_a}/outbox/dispatch",
                    headers=_bearer(ctx["tokens"]["finance"]),
                )
        assert res_disp.status_code == 200
        body = res_disp.json()
        assert body["dispatched_count"] == 1
        assert body["event_ids"] == [outbox_id]
        assert len(calls) == 2
        # Verify signed headers and idempotency key were sent on every attempt
        for url, hdrs, payload in calls:
            assert url == "http://core.local:3000/api/integration/events"
            assert hdrs["X-Idempotency-Key"] == idemp_key
            assert "X-Core-Auth-Context" in hdrs and "X-Core-Auth-Signature" in hdrs
            assert payload["type"] == "SALE_ADD"
            assert payload["payload"]["storeId"] == biz_a

        conn = app_module.db()
        row = conn.execute("SELECT status, retry_count, processed_at FROM outbox_events WHERE id=?", (outbox_id,)).fetchone()
        aud = conn.execute("SELECT * FROM audit_log WHERE business_id=? AND action='outbox.dispatch'", (biz_a,)).fetchone()
        conn.close()
        assert row["status"] == "processed"
        assert row["retry_count"] == 1
        assert row["processed_at"] is not None
        assert aud is not None

        # Case 2: Persistent failure -> marks row as failed after MAX_OUTBOX_RETRIES
        res_sale2 = client.post(
            f"/api/businesses/{biz_a}/sales",
            json={"items": [{"product_id": ctx["prod_a"], "quantity": 1}], "payment_mode": "cash"},
            headers=_bearer(ctx["tokens"]["staff"]),
        )
        outbox_id2 = res_sale2.json()["outbox_event_id"]

        with patch.dict(os.environ, {"CORE_ENGINE_INTERNAL_SECRET": "relay_secret_xyz"}):
            with patch.object(extensions, "post_outbox_event", return_value=(503, "Service Unavailable")):
                res_fail = client.post(
                    f"/api/businesses/{biz_a}/outbox/dispatch",
                    headers=_bearer(ctx["tokens"]["finance"]),
                )
        assert res_fail.status_code == 200
        assert res_fail.json()["dispatched_count"] == 0
        assert res_fail.json()["failed_count"] == 1

        conn = app_module.db()
        row2 = conn.execute("SELECT status, retry_count, processed_at, last_error FROM outbox_events WHERE id=?", (outbox_id2,)).fetchone()
        conn.close()
        assert row2["status"] == "failed"
        assert row2["retry_count"] >= 3
        assert row2["processed_at"] is None
        assert "503" in (row2["last_error"] or "")
    finally:
        _cleanup(ctx)
