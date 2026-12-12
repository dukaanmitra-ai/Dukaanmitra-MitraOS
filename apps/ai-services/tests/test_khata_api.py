"""
End-to-End Contract & Integration Tests for Python FastAPI Unified Khata API (/api/v1/khata/*):
- Hinglish parsing edge cases & strict validation
- Durable SQLite historical ledger retention & idempotency
- Cross-surface delta synchronization (studio_web, desktop_exe, consumer_app)
- 5-Tier RBAC boundaries & tenant isolation
"""

import os
import sqlite3
import tempfile
import uuid
from datetime import datetime, timedelta, timezone
import pytest
from fastapi.testclient import TestClient

import app as main_app
from superintelligence import init_superintelligence_db, utc_now
from khata import store as khata_store


@pytest.fixture()
def khata_client(monkeypatch):
    with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
        db_path = tmp.name

    monkeypatch.setenv("DUKAANMITRA_DB", db_path)

    init_superintelligence_db(db_path)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    khata_store.init_khata_db(conn)
    # Ensure users table has phone column for consumer self-phone verification
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            business_id TEXT,
            name TEXT,
            role TEXT,
            created_at TEXT
        )
        """
    )
    cols = {row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "phone" not in cols:
        conn.execute("ALTER TABLE users ADD COLUMN phone TEXT")
    conn.execute(
        "INSERT OR REPLACE INTO users (id, business_id, name, phone, role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        ("u_consumer_1", None, "Ramesh", "9876543210", "consumer", utc_now()),
    )
    conn.commit()
    conn.close()

    def mint_header(user_id: str, role: str, shop_id: str = "shop_A") -> dict:
        token = f"tok_{role}_{uuid.uuid4().hex}"
        exp_future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
        c = sqlite3.connect(db_path)
        c.execute(
            "INSERT INTO auth_tokens VALUES(?,?,?,?,?,?)",
            (token, user_id, shop_id, role, exp_future, utc_now()),
        )
        c.commit()
        c.close()
        return {"Authorization": f"Bearer {token}"}

    client = TestClient(main_app.app)
    yield client, mint_header

    if os.path.exists(db_path):
        os.unlink(db_path)


def test_hinglish_parse_and_validation_edges(khata_client):
    client, _auth_header = khata_client
    headers = _auth_header("u_fin", "finance", "shop_A")

    # Standard Hinglish udhaar
    r = client.post(
        "/api/v1/khata/parse",
        headers=headers,
        json={"shopId": "shop_A", "rawText": "9876543210 Rahul ne 250 ka tel liya", "surface": "studio_web"},
    )
    assert r.status_code == 200
    preview = r.json()["preview"]
    assert preview["customerPhone"] == "9876543210"
    assert preview["customerName"] == "Rahul"
    assert preview["amount"] == 250.0
    assert preview["type"] == "udhaar"
    assert preview["wireType"] == "credit"

    # Devanagari digits + payment
    r2 = client.post(
        "/api/v1/khata/parse",
        headers=headers,
        json={"shopId": "shop_A", "rawText": "राहुल ५०० जमा", "surface": "desktop_exe"},
    )
    assert r2.status_code == 200
    assert r2.json()["preview"]["amount"] == 500.0
    assert r2.json()["preview"]["type"] == "payment"

    # Missing amount -> 422
    r3 = client.post(
        "/api/v1/khata/parse",
        headers=headers,
        json={"shopId": "shop_A", "rawText": "Ramesh tel udhaar"},
    )
    assert r3.status_code == 422
    assert r3.json()["error"]["code"] == "AMOUNT_NOT_FOUND"

    # Prompt injection / XSS -> 400 UNSAFE_INPUT
    r4 = client.post(
        "/api/v1/khata/parse",
        headers=headers,
        json={"shopId": "shop_A", "rawText": "<script>alert(1)</script> Ramesh 100 udhaar"},
    )
    assert r4.status_code == 400
    assert r4.json()["error"]["code"] == "UNSAFE_INPUT"


def test_durable_idempotent_persistence_and_cross_surface_sync(khata_client):
    client, _auth_header = khata_client
    fin_headers = _auth_header("u_fin", "finance", "shop_A")
    ops_headers = _auth_header("u_ops", "operations", "shop_A")
    consumer_headers = _auth_header("u_consumer_1", "consumer", "shop_A")

    # 1. Studio Web creates udhaar entry
    idem_key = f"idem_{uuid.uuid4().hex[:10]}"
    c1 = client.post(
        "/api/v1/khata/entries",
        headers={**fin_headers, "Idempotency-Key": idem_key},
        json={
            "shopId": "shop_A",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 600,
            "items": "Aata",
            "type": "udhaar",
            "surface": "studio_web",
        },
    )
    assert c1.status_code == 201
    assert c1.json()["idempotentReplay"] is False
    assert c1.json()["entry"]["runningBalanceAfter"] == 600.0

    # 2. Idempotent replay returns 200 without duplicating balance
    c1_replay = client.post(
        "/api/v1/khata/entries",
        headers={**fin_headers, "Idempotency-Key": idem_key},
        json={
            "shopId": "shop_A",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 600,
            "items": "Aata",
            "type": "udhaar",
            "surface": "studio_web",
        },
    )
    assert c1_replay.status_code == 200
    assert c1_replay.json()["idempotentReplay"] is True
    assert c1_replay.json()["entry"]["id"] == c1.json()["entry"]["id"]

    # 3. Conflicting payload with same idempotency key -> 409
    c1_conflict = client.post(
        "/api/v1/khata/entries",
        headers={**fin_headers, "Idempotency-Key": idem_key},
        json={
            "shopId": "shop_A",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 999,
            "items": "Aata",
            "type": "udhaar",
            "surface": "studio_web",
        },
    )
    assert c1_conflict.status_code == 409
    assert c1_conflict.json()["error"]["code"] == "IDEMPOTENCY_KEY_CONFLICT"

    # 4. Desktop (.exe) creates payment entry
    c2 = client.post(
        "/api/v1/khata/entries",
        headers={**ops_headers, "Idempotency-Key": f"desk_{uuid.uuid4().hex[:10]}"},
        json={
            "shopId": "shop_A",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 250,
            "items": "UPI Jama",
            "type": "payment",
            "surface": "desktop_exe",
        },
    )
    assert c2.status_code == 201
    assert c2.json()["entry"]["runningBalanceAfter"] == 350.0

    # 5. Delta sync since version 1 returns only the Desktop (.exe) entry
    delta = client.get(
        "/api/v1/khata/sync?shopId=shop_A&sinceVersion=1&surface=studio_web",
        headers=fin_headers,
    )
    assert delta.status_code == 200
    assert delta.json()["latestSyncVersion"] == 2
    assert len(delta.json()["entries"]) == 1
    assert delta.json()["entries"][0]["surface"] == "desktop_exe"

    # 6. Consumer App reads own historical ledger
    cons = client.get(
        "/api/v1/khata/consumer/ledger?customerPhone=9876543210",
        headers=consumer_headers,
    )
    assert cons.status_code == 200
    assert cons.json()["totalOutstandingBalance"] == 350.0
    assert len(cons.json()["entries"]) == 2


def test_five_tier_rbac_and_immutability(khata_client):
    client, _auth_header = khata_client

    # Unauthenticated -> 401
    assert client.post("/api/v1/khata/parse", json={"shopId": "shop_A", "rawText": "Ramesh 100"}).status_code == 401

    # Tier 1 developer: CAN read/parse, DENIED write
    dev_h = _auth_header("u_dev", "developer", "shop_A")
    assert client.get("/api/v1/khata/shops/shop_A/ledger", headers=dev_h).status_code == 200
    w_dev = client.post(
        "/api/v1/khata/entries",
        headers=dev_h,
        json={"shopId": "shop_A", "customerPhone": "9876543210", "amount": 100, "type": "udhaar"},
    )
    assert w_dev.status_code == 403
    assert w_dev.json()["error"]["code"] == "PERMISSION_DENIED"

    # Cross-tenant denied for operations
    ops_h = _auth_header("u_ops", "operations", "shop_A")
    w_cross = client.post(
        "/api/v1/khata/entries",
        headers=ops_h,
        json={"shopId": "shop_B", "customerPhone": "9876543210", "amount": 100, "type": "udhaar"},
    )
    assert w_cross.status_code == 403

    # Consumer cannot read another phone's ledger or write
    cons_h = _auth_header("u_consumer_1", "consumer", "shop_A")
    assert client.get("/api/v1/khata/consumer/ledger?customerPhone=9999988888", headers=cons_h).status_code == 403
    assert client.get("/api/v1/khata/shops/shop_A/ledger", headers=cons_h).status_code == 403

    # Immutability: DELETE returns 403 LEDGER_IMMUTABLE
    super_h = _auth_header("u_super", "super_admin", "shop_A")
    del_res = client.delete("/api/v1/khata/entries/kh_fake123", headers=super_h)
    assert del_res.status_code == 403
    assert del_res.json()["error"]["code"] == "LEDGER_IMMUTABLE"


def test_consumer_ledger_cross_tenant_isolation(khata_client):
    client, _auth_header = khata_client

    owner_a_h = _auth_header("u_owner_a", "owner", "shop_A")
    finance_a_h = _auth_header("u_fin_a", "finance", "shop_A")
    owner_noshop_h = _auth_header("u_owner_noshop", "owner", "")
    owner_b_h = _auth_header("u_owner_b", "owner", "shop_B")
    consumer_h = _auth_header("u_consumer_1", "consumer", "")
    super_h = _auth_header("u_super", "super_admin", "")

    # Seed entries for Ramesh (9876543210) in both shop_A and shop_B
    r_a = client.post(
        "/api/v1/khata/entries",
        headers=owner_a_h,
        json={
            "shopId": "shop_A",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 250,
            "items": "Shop A Tel",
            "type": "udhaar",
            "surface": "studio_web",
        },
    )
    assert r_a.status_code == 201

    r_b = client.post(
        "/api/v1/khata/entries",
        headers=owner_b_h,
        json={
            "shopId": "shop_B",
            "customerPhone": "9876543210",
            "customerName": "Ramesh",
            "amount": 400,
            "items": "Shop B Chawal",
            "type": "udhaar",
            "surface": "studio_web",
        },
    )
    assert r_b.status_code == 201

    # 1. owner & finance of shop_A requesting shopId=shop_B -> 403 TENANT_SCOPE_VIOLATION
    for headers in (owner_a_h, finance_a_h):
        res_cross = client.get(
            "/api/v1/khata/consumer/ledger?customerPhone=9876543210&shopId=shop_B",
            headers=headers,
        )
        assert res_cross.status_code == 403
        assert res_cross.json()["error"]["code"] == "TENANT_SCOPE_VIOLATION"

    # 2. owner & finance of shop_A omitting shopId -> only shop_A entries (no shop_B entries)
    for headers in (owner_a_h, finance_a_h):
        res_own = client.get(
            "/api/v1/khata/consumer/ledger?customerPhone=9876543210",
            headers=headers,
        )
        assert res_own.status_code == 200
        body = res_own.json()
        assert len(body["entries"]) == 1
        assert all(e["shopId"] == "shop_A" for e in body["entries"])
        assert [s["shopId"] for s in body["shopBalances"]] == ["shop_A"]
        assert body["totalOutstandingBalance"] == 250.0

    # 3. owner with missing business_id omitting shopId -> 403 TENANT_SCOPE_VIOLATION
    res_noshop = client.get(
        "/api/v1/khata/consumer/ledger?customerPhone=9876543210",
        headers=owner_noshop_h,
    )
    assert res_noshop.status_code == 403
    assert res_noshop.json()["error"]["code"] == "TENANT_SCOPE_VIOLATION"

    # 4. consumer (own phone) and super_admin can still view cross-shop history
    for headers in (consumer_h, super_h):
        res_all = client.get(
            "/api/v1/khata/consumer/ledger?customerPhone=9876543210",
            headers=headers,
        )
        assert res_all.status_code == 200
        body = res_all.json()
        assert len(body["entries"]) == 2
        assert {e["shopId"] for e in body["entries"]} == {"shop_A", "shop_B"}
        assert body["totalOutstandingBalance"] == 650.0

