"""
Durable SQLite Historical Khata Ledger Store for Python FastAPI AI Services.
Uses the active DUKAANMITRA_DB SQLite database for durable retention, idempotent
writes, immutable entries, customer summaries, and incremental cross-surface sync.
"""

import hashlib
import json
import os
import sqlite3
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def get_db_path() -> str:
    return os.getenv("DUKAANMITRA_DB", os.path.join(AI_SERVICES_DIR, "dukaanmitra.db"))


def get_connection() -> sqlite3.Connection:
    conn = sqlite3.connect(get_db_path())
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_khata_db(conn: Optional[sqlite3.Connection] = None) -> None:
    owns_conn = conn is None
    if owns_conn:
        conn = get_connection()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS khata_ledger_entries (
                id TEXT PRIMARY KEY,
                shop_id TEXT NOT NULL,
                sequence_number INTEGER NOT NULL,
                sync_version INTEGER NOT NULL,
                customer_phone TEXT NOT NULL,
                customer_name TEXT NOT NULL,
                amount REAL NOT NULL CHECK (amount > 0),
                items TEXT NOT NULL,
                tx_type TEXT NOT NULL CHECK (tx_type IN ('udhaar', 'payment')),
                wire_type TEXT NOT NULL CHECK (wire_type IN ('credit', 'payment')),
                surface TEXT NOT NULL,
                source TEXT NOT NULL,
                raw_text TEXT,
                parse_confidence REAL,
                running_balance_after REAL NOT NULL,
                idempotency_key TEXT NOT NULL,
                payload_hash TEXT NOT NULL,
                correlation_id TEXT NOT NULL,
                actor_id TEXT NOT NULL,
                actor_role TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL,
                UNIQUE(shop_id, idempotency_key)
            );
            CREATE INDEX IF NOT EXISTS idx_khata_shop_sync
                ON khata_ledger_entries(shop_id, sync_version);
            CREATE INDEX IF NOT EXISTS idx_khata_consumer_phone
                ON khata_ledger_entries(customer_phone, created_at_ms);

            CREATE TABLE IF NOT EXISTS khata_customers (
                shop_id TEXT NOT NULL,
                customer_phone TEXT NOT NULL,
                customer_name TEXT NOT NULL,
                balance REAL NOT NULL DEFAULT 0,
                total_udhaar REAL NOT NULL DEFAULT 0,
                total_payment REAL NOT NULL DEFAULT 0,
                entry_count INTEGER NOT NULL DEFAULT 0,
                last_entry_at_ms INTEGER NOT NULL,
                PRIMARY KEY (shop_id, customer_phone)
            );
            """
        )
        if owns_conn:
            conn.commit()
    finally:
        if owns_conn:
            conn.close()


def _payload_hash(shop_id: str, customer_phone: str, amount: float, tx_type: str, items: str) -> str:
    canonical = json.dumps(
        {
            "shopId": shop_id,
            "customerPhone": customer_phone,
            "amount": round(amount, 2),
            "type": tx_type,
            "items": items.strip().lower(),
        },
        sort_keys=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _row_to_entry(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "id": row["id"],
        "shopId": row["shop_id"],
        "sequenceNumber": row["sequence_number"],
        "syncVersion": row["sync_version"],
        "customerPhone": row["customer_phone"],
        "customerName": row["customer_name"],
        "amount": row["amount"],
        "items": row["items"],
        "type": row["tx_type"],
        "wireType": row["wire_type"],
        "surface": row["surface"],
        "source": row["source"],
        "rawText": row["raw_text"],
        "parseConfidence": row["parse_confidence"],
        "runningBalanceAfter": row["running_balance_after"],
        "idempotencyKey": row["idempotency_key"],
        "correlationId": row["correlation_id"],
        "actorId": row["actor_id"],
        "actorRole": row["actor_role"],
        "createdAtMs": row["created_at_ms"],
    }


def _row_to_customer(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "shopId": row["shop_id"],
        "customerPhone": row["customer_phone"],
        "customerName": row["customer_name"],
        "balance": row["balance"],
        "totalUdhaar": row["total_udhaar"],
        "totalPayment": row["total_payment"],
        "entryCount": row["entry_count"],
        "lastEntryAtMs": row["last_entry_at_ms"],
    }


def append_khata_entry(
    conn: sqlite3.Connection,
    *,
    shop_id: str,
    customer_phone: str,
    customer_name: Optional[str],
    amount: float,
    items: str,
    tx_type: str,
    surface: str,
    source: str,
    idempotency_key: str,
    actor_id: str,
    actor_role: str,
    raw_text: Optional[str] = None,
    parse_confidence: Optional[float] = None,
    correlation_id: Optional[str] = None,
) -> Tuple[Dict[str, Any], bool]:
    """
    Appends an immutable khata entry idempotently.
    Returns (response_payload, is_idempotent_replay).
    Raises ValueError('IDEMPOTENCY_KEY_CONFLICT') if key reused with different payload.
    """
    init_khata_db(conn)
    clean_amount = round(float(amount), 2)
    clean_items = (items or ("Payment" if tx_type == "payment" else "Saman")).strip() or "Saman"
    p_hash = _payload_hash(shop_id, customer_phone, clean_amount, tx_type, clean_items)

    existing = conn.execute(
        "SELECT * FROM khata_ledger_entries WHERE shop_id = ? AND idempotency_key = ?",
        (shop_id, idempotency_key),
    ).fetchone()
    if existing:
        if existing["payload_hash"] != p_hash:
            raise ValueError("IDEMPOTENCY_KEY_CONFLICT")
        cust_row = conn.execute(
            "SELECT * FROM khata_customers WHERE shop_id = ? AND customer_phone = ?",
            (shop_id, customer_phone),
        ).fetchone()
        max_ver = conn.execute(
            "SELECT COALESCE(MAX(sync_version), 0) AS v FROM khata_ledger_entries WHERE shop_id = ?",
            (shop_id,),
        ).fetchone()["v"]
        return (
            {
                "ok": True,
                "idempotentReplay": True,
                "entry": _row_to_entry(existing),
                "customerSummary": _row_to_customer(cust_row) if cust_row else None,
                "syncVersion": max_ver,
            },
            True,
        )

    now_ms = int(time.time() * 1000)
    stats = conn.execute(
        "SELECT COUNT(*) AS cnt, COALESCE(MAX(sync_version), 0) AS max_ver FROM khata_ledger_entries WHERE shop_id = ?",
        (shop_id,),
    ).fetchone()
    seq_num = int(stats["cnt"]) + 1
    next_ver = int(stats["max_ver"]) + 1

    prev_cust = conn.execute(
        "SELECT * FROM khata_customers WHERE shop_id = ? AND customer_phone = ?",
        (shop_id, customer_phone),
    ).fetchone()

    resolved_name = (
        (customer_name or "").strip()
        or (prev_cust["customer_name"] if prev_cust else f"Grahak {customer_phone[-4:]}")
    )
    delta = clean_amount if tx_type == "udhaar" else -clean_amount
    prev_bal = float(prev_cust["balance"]) if prev_cust else 0.0
    next_bal = round(prev_bal + delta, 2)
    next_udhaar = round((float(prev_cust["total_udhaar"]) if prev_cust else 0.0) + (clean_amount if tx_type == "udhaar" else 0.0), 2)
    next_payment = round((float(prev_cust["total_payment"]) if prev_cust else 0.0) + (clean_amount if tx_type == "payment" else 0.0), 2)
    next_count = (int(prev_cust["entry_count"]) if prev_cust else 0) + 1

    entry_id = f"kh_{uuid.uuid4().hex[:16]}"
    corr_id = (correlation_id or "").strip() or f"corr_{uuid.uuid4().hex[:12]}"
    wire_type = "credit" if tx_type == "udhaar" else "payment"

    conn.execute(
        """
        INSERT INTO khata_ledger_entries (
            id, shop_id, sequence_number, sync_version, customer_phone, customer_name,
            amount, items, tx_type, wire_type, surface, source, raw_text, parse_confidence,
            running_balance_after, idempotency_key, payload_hash, correlation_id,
            actor_id, actor_role, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        (
            entry_id, shop_id, seq_num, next_ver, customer_phone, resolved_name,
            clean_amount, clean_items, tx_type, wire_type, surface, source, raw_text,
            parse_confidence, next_bal, idempotency_key, p_hash, corr_id,
            actor_id, actor_role, now_ms,
        ),
    )

    conn.execute(
        """
        INSERT INTO khata_customers (
            shop_id, customer_phone, customer_name, balance, total_udhaar, total_payment, entry_count, last_entry_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(shop_id, customer_phone) DO UPDATE SET
            customer_name = excluded.customer_name,
            balance = excluded.balance,
            total_udhaar = excluded.total_udhaar,
            total_payment = excluded.total_payment,
            entry_count = excluded.entry_count,
            last_entry_at_ms = excluded.last_entry_at_ms
        """,
        (shop_id, customer_phone, resolved_name, next_bal, next_udhaar, next_payment, next_count, now_ms),
    )

    entry_row = conn.execute("SELECT * FROM khata_ledger_entries WHERE id = ?", (entry_id,)).fetchone()
    cust_row = conn.execute(
        "SELECT * FROM khata_customers WHERE shop_id = ? AND customer_phone = ?",
        (shop_id, customer_phone),
    ).fetchone()

    return (
        {
            "ok": True,
            "idempotentReplay": False,
            "entry": _row_to_entry(entry_row),
            "customerSummary": _row_to_customer(cust_row),
            "syncVersion": next_ver,
        },
        False,
    )


def list_shop_ledger(
    conn: sqlite3.Connection,
    *,
    shop_id: str,
    customer_phone: Optional[str] = None,
    tx_type: Optional[str] = None,
    since_version: Optional[int] = None,
    limit: int = 50,
    offset: int = 0,
) -> Dict[str, Any]:
    init_khata_db(conn)
    clauses = ["shop_id = ?"]
    params: List[Any] = [shop_id]
    if customer_phone:
        clauses.append("customer_phone = ?")
        params.append(customer_phone)
    if tx_type:
        clauses.append("tx_type = ?")
        params.append(tx_type)
    if since_version is not None:
        clauses.append("sync_version > ?")
        params.append(since_version)

    where_sql = " AND ".join(clauses)
    total = conn.execute(f"SELECT COUNT(*) AS c FROM khata_ledger_entries WHERE {where_sql}", params).fetchone()["c"]
    rows = conn.execute(
        f"SELECT * FROM khata_ledger_entries WHERE {where_sql} ORDER BY created_at_ms DESC, sequence_number DESC LIMIT ? OFFSET ?",
        [*params, limit, offset],
    ).fetchall()
    cust_rows = conn.execute(
        "SELECT * FROM khata_customers WHERE shop_id = ? ORDER BY balance DESC",
        (shop_id,),
    ).fetchall()
    max_ver = conn.execute(
        "SELECT COALESCE(MAX(sync_version), 0) AS v FROM khata_ledger_entries WHERE shop_id = ?",
        (shop_id,),
    ).fetchone()["v"]

    customers = [_row_to_customer(r) for r in cust_rows]
    return {
        "ok": True,
        "shopId": shop_id,
        "entries": [_row_to_entry(r) for r in rows],
        "customers": customers,
        "totalCount": total,
        "hasMore": (offset + limit) < total,
        "syncVersion": max_ver,
        "summary": {
            "totalOutstandingUdhaar": round(sum(c["balance"] for c in customers if c["balance"] > 0), 2),
            "totalRecordedUdhaar": round(sum(c["totalUdhaar"] for c in customers), 2),
            "totalRecoveredPayments": round(sum(c["totalPayment"] for c in customers), 2),
            "customerCount": len(customers),
        },
    }


def list_consumer_ledger(
    conn: sqlite3.Connection,
    *,
    consumer_phone: str,
    shop_id: Optional[str] = None,
    limit: int = 50,
    offset: int = 0,
) -> Dict[str, Any]:
    init_khata_db(conn)
    clauses = ["customer_phone = ?"]
    params: List[Any] = [consumer_phone]
    if shop_id:
        clauses.append("shop_id = ?")
        params.append(shop_id)

    where_sql = " AND ".join(clauses)
    total = conn.execute(f"SELECT COUNT(*) AS c FROM khata_ledger_entries WHERE {where_sql}", params).fetchone()["c"]
    rows = conn.execute(
        f"SELECT * FROM khata_ledger_entries WHERE {where_sql} ORDER BY created_at_ms DESC, sequence_number DESC LIMIT ? OFFSET ?",
        [*params, limit, offset],
    ).fetchall()

    cust_sql = "SELECT * FROM khata_customers WHERE customer_phone = ?"
    cust_params: List[Any] = [consumer_phone]
    if shop_id:
        cust_sql += " AND shop_id = ?"
        cust_params.append(shop_id)
    cust_rows = conn.execute(cust_sql, cust_params).fetchall()
    shop_balances = [
        {
            "shopId": r["shop_id"],
            "balance": r["balance"],
            "totalUdhaar": r["total_udhaar"],
            "totalPayment": r["total_payment"],
            "entryCount": r["entry_count"],
            "lastEntryAtMs": r["last_entry_at_ms"],
        }
        for r in cust_rows
    ]
    return {
        "ok": True,
        "consumerPhone": consumer_phone,
        "entries": [_row_to_entry(r) for r in rows],
        "shopBalances": shop_balances,
        "totalCount": total,
        "hasMore": (offset + limit) < total,
        "totalOutstandingBalance": round(sum(sb["balance"] for sb in shop_balances), 2),
    }
