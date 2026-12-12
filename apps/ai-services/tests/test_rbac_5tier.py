"""Security & 5-tier RBAC acceptance tests for apps/ai-services/app.py."""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

AI_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = AI_DIR.parents[1]
RBAC_DIR = REPO_ROOT / "packages" / "rbac-policy"
for p in (str(AI_DIR), str(RBAC_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

os.environ.setdefault("LEDGER_APPROVAL_SECRET", "test-ledger-approval-secret-2026")
os.environ.setdefault("APP_SECRET", "test-ledger-approval-secret-2026")

import app as ai_app  # noqa: E402
from rbac_policy import (  # noqa: E402
    build_custom_claims,
    create_ledger_approval_token,
)
from migrate_roles import migrate_sqlite_roles  # noqa: E402


TOKENS = {}


def _fake_verifier(token: str):
    if token not in TOKENS:
        raise ValueError("invalid token")
    entry = TOKENS[token]
    if entry.get("revoked"):
        raise ValueError("id-token-revoked")
    if entry.get("expired"):
        raise ValueError("id-token-expired")
    return entry


@pytest.fixture(autouse=True)
def isolated_db(tmp_path, monkeypatch):
    db_file = tmp_path / "test_rbac.db"
    monkeypatch.setattr(ai_app, "DB_PATH", str(db_file))
    ai_app.init_db()
    ai_app.set_token_verifier(_fake_verifier)
    TOKENS.clear()
    yield
    ai_app.set_token_verifier(None)


def _register_token(
    token: str,
    uid: str,
    role: str,
    tenant_id: str | None = None,
    status: str = "active",
    tier_version: int = 1,
    revoked: bool = False,
    expired: bool = False,
):
    TOKENS[token] = {
        "uid": uid,
        "email": f"{uid}@dukaanmitra.test",
        "role": role,
        "tenantId": tenant_id,
        "status": status,
        "tierVersion": tier_version,
        "exp": int(time.time()) + 3600,
        "revoked": revoked,
        "expired": expired,
    }


def _auth(token: str):
    return {"Authorization": f"Bearer {token}"}


def test_unauthenticated_calls_return_401_no_demo_owner_default():
    client = TestClient(ai_app.app)
    assert client.post("/api/businesses", json={"name": "Sharma Kirana", "kind": "retail"}).status_code == 401
    assert client.get("/api/businesses/shop-1").status_code == 401
    assert client.get("/api/businesses/shop-1/products").status_code == 401
    assert client.post("/api/businesses/shop-1/products", json={"name": "Atta"}).status_code == 401
    assert client.post("/api/agent/command", json={"business_id": "shop-1", "command": "low stock"}).status_code == 401
    assert client.post("/api/agent/actions/act-1/confirm", json={"approve": True}).status_code == 401
    assert client.get("/api/businesses/shop-1/audit").status_code == 401


def test_revoked_and_expired_tokens_return_401():
    client = TestClient(ai_app.app)
    _register_token("tok-revoked", "u1", "super_admin", revoked=True)
    _register_token("tok-expired", "u2", "super_admin", expired=True)

    assert client.get("/api/businesses/shop-1", headers=_auth("tok-revoked")).status_code == 401
    assert client.get("/api/businesses/shop-1", headers=_auth("tok-expired")).status_code == 401


def test_client_supplied_actor_role_rejected():
    client = TestClient(ai_app.app)
    _register_token("tok-admin", "admin-1", "super_admin")
    res = client.post(
        "/api/businesses",
        json={"name": "Sharma Kirana", "kind": "retail"},
        headers=_auth("tok-admin"),
    )
    assert res.status_code == 200
    bid = res.json()["business_id"]

    _register_token("tok-client", "client-1", "client", tenant_id=bid)
    spoof = client.post(
        f"/api/businesses/{bid}/products",
        json={"name": "Maggi", "quantity": 10, "actor_role": "super_admin"},
        headers=_auth("tok-client"),
    )
    assert spoof.status_code == 400


def test_5tier_tenant_isolation_and_ledger_approval_signoff():
    client = TestClient(ai_app.app)
    _register_token("tok-admin", "admin-1", "super_admin")

    b1 = client.post("/api/businesses", json={"name": "Shop One", "kind": "retail"}, headers=_auth("tok-admin")).json()["business_id"]
    b2 = client.post("/api/businesses", json={"name": "Shop Two", "kind": "retail"}, headers=_auth("tok-admin")).json()["business_id"]

    _register_token("tok-client-1", "client-1", "client", tenant_id=b1)
    _register_token("tok-sales-1", "sales-1", "sales_rep", tenant_id=b1)
    _register_token("tok-delivery-1", "delivery-1", "delivery_lead", tenant_id=b1)
    _register_token("tok-finance-1", "finance-1", "finance", tenant_id=b1)
    _register_token("tok-finance-2", "finance-2", "finance", tenant_id=b2)
    _register_token("tok-ai-bot", "n8n_ledger_bot", "finance", tenant_id=b1)

    # Client creates product in own shop, blocked on other shop
    assert client.post(
        f"/api/businesses/{b1}/products",
        json={"name": "Maggi", "quantity": 10, "reorder_level": 3},
        headers=_auth("tok-client-1"),
    ).status_code == 200
    assert client.get(f"/api/businesses/{b2}/products", headers=_auth("tok-client-1")).status_code == 403

    # sales_rep can read products in assigned shop, cannot write inventory or read audit
    assert client.get(f"/api/businesses/{b1}/products", headers=_auth("tok-sales-1")).status_code == 200
    assert client.post(
        f"/api/businesses/{b1}/products",
        json={"name": "Salt", "quantity": 5},
        headers=_auth("tok-sales-1"),
    ).status_code == 403
    assert client.get(f"/api/businesses/{b1}/audit", headers=_auth("tok-sales-1")).status_code == 403

    # Client invokes AI agent command -> creates pending action
    cmd_res = client.post(
        "/api/agent/command",
        json={"business_id": b1, "command": "Maggi stock 5 badhao"},
        headers=_auth("tok-client-1"),
    )
    assert cmd_res.status_code == 200
    action_id = cmd_res.json()["pending_action_id"]

    # client, sales_rep, delivery_lead, and n8n/AI service accounts CANNOT approve
    assert client.post(f"/api/agent/actions/{action_id}/confirm", json={"approve": True}, headers=_auth("tok-client-1")).status_code == 403
    assert client.post(f"/api/agent/actions/{action_id}/confirm", json={"approve": True}, headers=_auth("tok-sales-1")).status_code == 403
    assert client.post(f"/api/agent/actions/{action_id}/confirm", json={"approve": True}, headers=_auth("tok-delivery-1")).status_code == 403
    assert client.post(f"/api/agent/actions/{action_id}/confirm", json={"approve": True}, headers=_auth("tok-ai-bot")).status_code == 403

    # Cross-tenant finance user CANNOT approve
    cross_tok = create_ledger_approval_token(
        approval_id="apr-cross",
        approver_uid="finance-2",
        approver_role="finance",
        tenant_id=b2,
        action_id=action_id,
    )
    assert client.post(
        f"/api/agent/actions/{action_id}/confirm",
        json={"approve": True, "approval_token": cross_tok},
        headers=_auth("tok-finance-2"),
    ).status_code == 403

    # Finance user WITHOUT approval_token is blocked
    assert client.post(
        f"/api/agent/actions/{action_id}/confirm",
        json={"approve": True},
        headers=_auth("tok-finance-1"),
    ).status_code == 403

    # Finance user WITH valid signed approval_token succeeds and writes ledger_approvals
    valid_tok = create_ledger_approval_token(
        approval_id="apr-1",
        approver_uid="finance-1",
        approver_role="finance",
        tenant_id=b1,
        action_id=action_id,
    )
    ok_res = client.post(
        f"/api/agent/actions/{action_id}/confirm",
        json={"approve": True, "approval_token": valid_tok},
        headers=_auth("tok-finance-1"),
    )
    assert ok_res.status_code == 200
    body = ok_res.json()
    assert body["status"] == "approved"
    assert body["quantity"] == 15.0
    assert body["approver_role"] == "finance"


def test_legacy_sqlite_role_migration_and_claims_size():
    conn = sqlite3.connect(":memory:")
    conn.executescript("""
        CREATE TABLE businesses(id TEXT PRIMARY KEY, name TEXT, kind TEXT, currency TEXT, created_at TEXT);
        CREATE TABLE users(
          id TEXT PRIMARY KEY, business_id TEXT NOT NULL, display_name TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('owner','manager','staff','viewer')),
          created_at TEXT NOT NULL
        );
        INSERT INTO businesses VALUES('b1', 'Test', 'retail', 'INR', '2026-01-01');
        INSERT INTO users VALUES('u1', 'b1', 'Owner', 'owner', '2026-01-01');
        INSERT INTO users VALUES('u2', 'b1', 'Staff', 'staff', '2026-01-01');
    """)
    stats = migrate_sqlite_roles(conn)
    assert stats["migrated_users"] == 2
    roles = {r[0]: r[1] for r in conn.execute("SELECT id, role FROM users").fetchall()}
    assert roles == {"u1": "client", "u2": "client"}

    claims = build_custom_claims("finance", tenant_id="shop-123", status="active")
    assert set(claims.keys()) == {"role", "tenantId", "status", "tierVersion"}
    with pytest.raises(ValueError):
        build_custom_claims("finance", tenant_id="shop-123", uid="n8n_workflow_1")
