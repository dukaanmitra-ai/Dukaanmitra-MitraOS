"""
DukaanMitra Phase 1 Vertical Slice Extensions:
- Atomic Sales & Inventory Ledger Transactions
- Transactional Outbox for Reliable Events
- Model Context Protocol (MCP) Tool Gateway
- Indian Compliance OS (GST Validation, GSTR-2B Matching, Calendar)
"""
import json, uuid, os, sqlite3, urllib.request, urllib.error
from datetime import datetime, timezone
from typing import Optional, List, Dict, Any, Tuple
from fastapi import Depends, FastAPI, Request, HTTPException, Header
from pydantic import BaseModel, Field

from compliance_rules import validate_gstin, calculate_gst_breakdown, match_gstr2b, get_compliance_calendar
from governance import (
    ALL_VALID_ROLES,
    GovernanceAuthContext,
    record_audit,
    require_governance_auth,
    sign_core_auth_context,
)
from mcp_server import (
    execute_mcp_tool,
    MCP_TOOL_DEFINITIONS,
    SecurityPolicyException,
    VerifiedMcpContext,
    get_db,
)

MAX_OUTBOX_RETRIES = int(os.getenv("OUTBOX_MAX_RETRIES", "3"))
OUTBOX_TIMEOUT_SECONDS = float(os.getenv("OUTBOX_HTTP_TIMEOUT", "5.0"))

OUTBOX_EVENT_TYPE_MAP = {
    "sale.completed": "SALE_ADD",
    "stock.changed": "STOCK_MOVED",
    "knowledge.created": "KNOWLEDGE_CAPTURED",
}

def now():
    return datetime.now(timezone.utc).isoformat()

def init_extended_db(db_path: str):
    conn = sqlite3.connect(db_path)
    conn.execute("PRAGMA foreign_keys=ON")
    with conn:
        conn.executescript("""
        CREATE TABLE IF NOT EXISTS sales(
          id TEXT PRIMARY KEY, business_id TEXT NOT NULL, idempotency_key TEXT UNIQUE,
          customer_name TEXT, customer_phone TEXT, total_amount REAL NOT NULL,
          payment_mode TEXT NOT NULL DEFAULT 'cash', status TEXT NOT NULL DEFAULT 'completed',
          created_at TEXT NOT NULL, FOREIGN KEY(business_id) REFERENCES businesses(id)
        );
        CREATE INDEX IF NOT EXISTS idx_sales_business ON sales(business_id);
        CREATE TABLE IF NOT EXISTS sale_items(
          id TEXT PRIMARY KEY, sale_id TEXT NOT NULL, product_id TEXT NOT NULL,
          quantity REAL NOT NULL, unit_price REAL NOT NULL, total_price REAL NOT NULL,
          FOREIGN KEY(sale_id) REFERENCES sales(id), FOREIGN KEY(product_id) REFERENCES products(id)
        );
        CREATE TABLE IF NOT EXISTS outbox_events(
          id TEXT PRIMARY KEY, business_id TEXT NOT NULL, event_type TEXT NOT NULL,
          payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
          created_at TEXT NOT NULL, processed_at TEXT,
          retry_count INTEGER NOT NULL DEFAULT 0, last_error TEXT, idempotency_key TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events(status);
        CREATE TABLE IF NOT EXISTS purchase_orders(
          id TEXT PRIMARY KEY, business_id TEXT NOT NULL, supplier_name TEXT NOT NULL,
          items_json TEXT NOT NULL, total_amount REAL NOT NULL, status TEXT NOT NULL DEFAULT 'draft',
          created_at TEXT NOT NULL, updated_at TEXT, FOREIGN KEY(business_id) REFERENCES businesses(id)
        );
        CREATE TABLE IF NOT EXISTS gst_invoices(
          id TEXT PRIMARY KEY, business_id TEXT NOT NULL, invoice_number TEXT NOT NULL,
          supplier_gstin TEXT NOT NULL, recipient_gstin TEXT NOT NULL, taxable_value REAL NOT NULL,
          tax_rate REAL NOT NULL, cgst_amount REAL NOT NULL DEFAULT 0, sgst_amount REAL NOT NULL DEFAULT 0,
          igst_amount REAL NOT NULL DEFAULT 0, total_amount REAL NOT NULL, status TEXT NOT NULL DEFAULT 'recorded',
          created_at TEXT NOT NULL, FOREIGN KEY(business_id) REFERENCES businesses(id)
        );
        """)
        existing_cols = {
            row[1] for row in conn.execute("PRAGMA table_info(outbox_events)").fetchall()
        }
        if "retry_count" not in existing_cols:
            conn.execute("ALTER TABLE outbox_events ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0")
        if "last_error" not in existing_cols:
            conn.execute("ALTER TABLE outbox_events ADD COLUMN last_error TEXT")
        if "idempotency_key" not in existing_cols:
            conn.execute("ALTER TABLE outbox_events ADD COLUMN idempotency_key TEXT")
    conn.close()

class SaleItemIn(BaseModel):
    product_id: str
    quantity: float = Field(gt=0)
    unit_price: Optional[float] = None

class SaleIn(BaseModel):
    items: List[SaleItemIn]
    customer_name: Optional[str] = None
    customer_phone: Optional[str] = None
    payment_mode: str = 'cash'
    actor_id: Optional[str] = None

class McpCallIn(BaseModel):
    tool: str
    arguments: dict

def record_sale(
    business_id: str,
    body: SaleIn,
    x_idempotency_key: Optional[str] = None,
    conn: Optional[sqlite3.Connection] = None,
    actor_id: Optional[str] = None,
):
    if not body.items:
        raise HTTPException(400, "Sale must include at least one item")
    effective_actor_id = actor_id if actor_id is not None else body.actor_id
    
    close_at_end = False
    if conn is None:
        conn = get_db()
        close_at_end = True

    try:
        biz = conn.execute("SELECT * FROM businesses WHERE id=?", (business_id,)).fetchone()
        if not biz:
            raise HTTPException(404, "Business not found")

        if x_idempotency_key:
            existing = conn.execute("SELECT * FROM sales WHERE business_id=? AND idempotency_key=?", (business_id, x_idempotency_key)).fetchone()
            if existing:
                sale_id = existing["id"]
                items = conn.execute("SELECT * FROM sale_items WHERE sale_id=?", (sale_id,)).fetchall()
                return {
                    "idempotent_replay": True,
                    "sale": dict(existing),
                    "items": [dict(i) for i in items]
                }

        sale_id = "sal_" + str(uuid.uuid4())
        ts = now()
        total_sale_amount = 0.0
        processed_items = []

        for item in body.items:
            prod = conn.execute("SELECT * FROM products WHERE id=? AND business_id=?", (item.product_id, business_id)).fetchone()
            if not prod:
                raise HTTPException(404, f"Product '{item.product_id}' not found in business")
            if prod["quantity"] < item.quantity:
                raise HTTPException(400, f"Insufficient stock for '{prod['name']}'. Available: {prod['quantity']}, Requested: {item.quantity}")

            unit_price = item.unit_price if item.unit_price is not None else (prod["selling_price"] or 0.0)
            line_total = round(unit_price * item.quantity, 2)
            total_sale_amount += line_total

            new_stock = prod["quantity"] - item.quantity
            conn.execute("UPDATE products SET quantity=?, updated_at=? WHERE id=?", (new_stock, ts, item.product_id))

            conn.execute("INSERT INTO stock_movements VALUES(?,?,?,?,?,?,?)",
                (str(uuid.uuid4()), business_id, item.product_id, -item.quantity, f"sale:{sale_id}", effective_actor_id, ts))

            processed_items.append({
                "id": str(uuid.uuid4()),
                "sale_id": sale_id,
                "product_id": item.product_id,
                "product_name": prod["name"],
                "quantity": item.quantity,
                "unit_price": unit_price,
                "total_price": line_total
            })

        conn.execute("INSERT INTO sales VALUES(?,?,?,?,?,?,?,?,?)",
            (sale_id, business_id, x_idempotency_key, body.customer_name, body.customer_phone, round(total_sale_amount, 2), body.payment_mode, "completed", ts))

        for pi in processed_items:
            conn.execute("INSERT INTO sale_items VALUES(?,?,?,?,?,?)",
                (pi["id"], sale_id, pi["product_id"], pi["quantity"], pi["unit_price"], pi["total_price"]))

        outbox_payload = {
            "sale_id": sale_id,
            "business_id": business_id,
            "total_amount": round(total_sale_amount, 2),
            "payment_mode": body.payment_mode,
            "items_count": len(processed_items),
            "timestamp": ts
        }
        outbox_id = "evt_" + str(uuid.uuid4())
        outbox_idemp_key = x_idempotency_key or outbox_id
        conn.execute(
            """
            INSERT INTO outbox_events (
                id, business_id, event_type, payload_json, status,
                created_at, processed_at, retry_count, last_error, idempotency_key
            ) VALUES(?,?,?,?,?,?,?,?,?,?)
            """,
            (outbox_id, business_id, "sale.completed", json.dumps(outbox_payload), "pending", ts, None, 0, None, outbox_idemp_key),
        )

        conn.execute("INSERT INTO audit_log VALUES(?,?,?,?,?,?,?,?)",
            (str(uuid.uuid4()), business_id, effective_actor_id, "sale.completed", "sale", sale_id,
             json.dumps({"total_amount": round(total_sale_amount, 2), "items": len(processed_items)}, ensure_ascii=False), ts))

        conn.commit()

        return {
            "idempotent_replay": False,
            "sale_id": sale_id,
            "total_amount": round(total_sale_amount, 2),
            "payment_mode": body.payment_mode,
            "outbox_event_id": outbox_id,
            "items": processed_items
        }
    finally:
        if close_at_end:
            conn.close()

def _build_core_engine_event_payload(row: sqlite3.Row) -> Dict[str, Any]:
    raw_payload = json.loads(row["payload_json"])
    mapped_type = OUTBOX_EVENT_TYPE_MAP.get(row["event_type"], "SALE_ADD")
    idemp_key = (row["idempotency_key"] if "idempotency_key" in row.keys() and row["idempotency_key"] else row["id"])

    event_payload: Dict[str, Any] = {
        **raw_payload,
        "storeId": row["business_id"],
        "business_id": row["business_id"],
    }
    if mapped_type == "SALE_ADD":
        event_payload.setdefault("amount", float(raw_payload.get("total_amount", 0.0)))
        event_payload.setdefault("mode", str(raw_payload.get("payment_mode", "CASH")).upper())

    return {
        "id": row["id"],
        "type": mapped_type,
        "source": "SYSTEM",
        "payload": event_payload,
        "metadata": {
            "outbox_event_id": row["id"],
            "original_event_type": row["event_type"],
            "business_id": row["business_id"],
            "idempotency_key": idemp_key,
        },
    }


def post_outbox_event(url: str, headers: Dict[str, str], payload: Dict[str, Any], timeout: float = OUTBOX_TIMEOUT_SECONDS) -> Tuple[int, str]:
    """HTTP transport helper for outbox event delivery (overridable in tests)."""
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json", **headers},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as err:
        body_text = ""
        try:
            body_text = err.read().decode("utf-8", errors="replace")
        except Exception:
            pass
        return err.code, body_text or str(err)


def relay_outbox_events(
    conn: sqlite3.Connection,
    *,
    business_id: str,
    auth_ctx: GovernanceAuthContext,
    max_retries: int = MAX_OUTBOX_RETRIES,
) -> Dict[str, Any]:
    secret = os.getenv("CORE_ENGINE_INTERNAL_SECRET", "").strip()
    if not secret:
        raise HTTPException(
            503,
            "Internal authentication secret (CORE_ENGINE_INTERNAL_SECRET) is not configured for outbox delivery",
        )

    events_url = os.getenv("CORE_ENGINE_EVENTS_URL", "").strip()
    if not events_url:
        base_url = os.getenv("CORE_ENGINE_URL", "http://localhost:3000").rstrip("/")
        events_url = f"{base_url}/api/integration/events"

    rows = conn.execute(
        "SELECT * FROM outbox_events WHERE business_id=? AND status='pending' ORDER BY created_at ASC",
        (business_id,),
    ).fetchall()

    dispatched: List[str] = []
    failed: List[Dict[str, Any]] = []
    still_pending: List[Dict[str, Any]] = []

    for r in rows:
        event_id = r["id"]
        idemp_key = (r["idempotency_key"] if "idempotency_key" in r.keys() and r["idempotency_key"] else event_id)
        current_retries = int(r["retry_count"] or 0) if "retry_count" in r.keys() else 0
        payload = _build_core_engine_event_payload(r)

        signed_headers = sign_core_auth_context(
            uid=auth_ctx.user_id,
            role=auth_ctx.role,
            shop_id=business_id,
            store_id=business_id,
            secret=secret,
        )
        req_headers = {
            **signed_headers,
            "X-Idempotency-Key": idemp_key,
        }

        delivered = False
        last_err: Optional[str] = None
        attempts_remaining = max(1, max_retries - current_retries)

        for _ in range(attempts_remaining):
            try:
                status_code, body_text = post_outbox_event(events_url, req_headers, payload)
                if status_code == 202:
                    delivered = True
                    break
                last_err = f"HTTP {status_code}: {body_text[:200]}"
                current_retries += 1
                # Do not retry deterministic 4xx client errors within the same dispatch loop
                if 400 <= status_code < 500:
                    break
            except Exception as exc:
                last_err = f"{type(exc).__name__}: {str(exc)}"
                current_retries += 1

        ts = now()
        if delivered:
            conn.execute(
                "UPDATE outbox_events SET status='processed', processed_at=?, retry_count=?, last_error=NULL WHERE id=?",
                (ts, current_retries, event_id),
            )
            dispatched.append(event_id)
        else:
            new_status = "failed" if current_retries >= max_retries else "pending"
            conn.execute(
                "UPDATE outbox_events SET status=?, retry_count=?, last_error=? WHERE id=?",
                (new_status, current_retries, last_err, event_id),
            )
            entry = {"event_id": event_id, "status": new_status, "retry_count": current_retries, "error": last_err}
            if new_status == "failed":
                failed.append(entry)
            else:
                still_pending.append(entry)

    record_audit(
        conn,
        business_id=business_id,
        action="outbox.dispatch",
        entity_type="outbox",
        entity_id=business_id,
        actor_id=auth_ctx.user_id,
        details={
            "role": auth_ctx.role,
            "dispatched_count": len(dispatched),
            "failed_count": len(failed),
            "pending_count": len(still_pending),
            "event_ids": dispatched,
        },
    )
    conn.commit()
    return {
        "dispatched_count": len(dispatched),
        "event_ids": dispatched,
        "failed_count": len(failed),
        "failed_events": failed,
        "pending_events": still_pending,
    }


def register_extensions(app: FastAPI, db_getter, audit_func, get_biz_func, db_path: str):
    init_extended_db(db_path)

    sales_write_roles = frozenset({"super_admin", "finance", "operations", "owner", "manager", "staff"})
    sales_read_roles = frozenset({"super_admin", "finance", "operations", "support", "owner", "manager", "franchise_admin", "staff"})
    outbox_read_roles = frozenset({"super_admin", "finance", "operations", "developer", "owner", "manager"})
    outbox_dispatch_roles = frozenset({"super_admin", "finance", "operations", "owner", "manager"})
    compliance_write_roles = frozenset({"super_admin", "finance", "operations", "owner", "manager", "staff"})
    compliance_reconcile_roles = frozenset({"super_admin", "finance", "owner", "manager"})
    compliance_read_roles = frozenset({"super_admin", "finance", "operations", "support", "owner", "manager", "franchise_admin", "staff"})

    @app.post("/api/businesses/{business_id}/sales")
    def api_record_sale(
        business_id: str,
        body: SaleIn,
        x_idempotency_key: Optional[str] = Header(default=None),
        auth_ctx: GovernanceAuthContext = Depends(
            require_governance_auth(sales_write_roles, tenant_param="business_id")
        ),
    ):
        with db_getter() as c:
            return record_sale(
                business_id,
                body,
                x_idempotency_key=x_idempotency_key,
                conn=c,
                actor_id=auth_ctx.user_id,
            )

    @app.get("/api/businesses/{business_id}/sales")
    def list_sales(
        business_id: str,
        limit: int = 50,
        auth_ctx: GovernanceAuthContext = Depends(
            require_governance_auth(sales_read_roles, tenant_param="business_id")
        ),
    ):
        with db_getter() as c:
            get_biz_func(c, business_id)
            rows = c.execute("SELECT * FROM sales WHERE business_id=? ORDER BY created_at DESC LIMIT ?", (business_id, limit)).fetchall()
            result = []
            for r in rows:
                items = c.execute("SELECT si.*, p.name as product_name FROM sale_items si JOIN products p ON si.product_id=p.id WHERE si.sale_id=?", (r["id"],)).fetchall()
                result.append({**dict(r), "items": [dict(i) for i in items]})
            return result

    @app.get("/api/businesses/{business_id}/outbox")
    def list_outbox_events(
        business_id: str,
        status: Optional[str] = None,
        auth_ctx: GovernanceAuthContext = Depends(
            require_governance_auth(outbox_read_roles, tenant_param="business_id")
        ),
    ):
        with db_getter() as c:
            get_biz_func(c, business_id)
            q = "SELECT * FROM outbox_events WHERE business_id=?"
            params = [business_id]
            if status:
                q += " AND status=?"
                params.append(status)
            q += " ORDER BY created_at ASC"
            rows = c.execute(q, params).fetchall()
            return [{**dict(r), "payload": json.loads(r["payload_json"])} for r in rows]

    @app.post("/api/businesses/{business_id}/outbox/dispatch")
    def dispatch_outbox_events(
        business_id: str,
        auth_ctx: GovernanceAuthContext = Depends(
            require_governance_auth(outbox_dispatch_roles, tenant_param="business_id")
        ),
    ):
        with db_getter() as c:
            get_biz_func(c, business_id)
            return relay_outbox_events(c, business_id=business_id, auth_ctx=auth_ctx)

    @app.get("/api/mcp/tools")
    def mcp_tools(
        auth_ctx: GovernanceAuthContext = Depends(require_governance_auth(ALL_VALID_ROLES)),
    ):
        return {"tools": MCP_TOOL_DEFINITIONS}

    @app.post("/api/mcp/call")
    def mcp_call(
        body: McpCallIn,
        auth_ctx: GovernanceAuthContext = Depends(require_governance_auth(ALL_VALID_ROLES)),
    ):
        mcp_ctx = VerifiedMcpContext(
            uid=auth_ctx.user_id,
            role=auth_ctx.role,
            tenant_id=auth_ctx.business_id or "",
            human_approved=False,
        )
        try:
            result = execute_mcp_tool(body.tool, body.arguments, context=mcp_ctx)
            return {"success": True, "result": result}
        except SecurityPolicyException as spe:
            raise HTTPException(spe.status_code, str(spe))
        except Exception as e:
            raise HTTPException(400, f"MCP execution error: {str(e)}")

    @app.post("/api/compliance/validate-invoice")
    def compliance_validate_invoice(
        body: dict,
        auth_ctx: GovernanceAuthContext = Depends(require_governance_auth(compliance_write_roles)),
    ):
        mcp_ctx = VerifiedMcpContext(
            uid=auth_ctx.user_id,
            role=auth_ctx.role,
            tenant_id=auth_ctx.business_id or "",
        )
        try:
            return execute_mcp_tool("validate_gst_invoice", body, context=mcp_ctx)
        except SecurityPolicyException as spe:
            raise HTTPException(spe.status_code, str(spe))

    @app.post("/api/compliance/reconcile-gstr2b")
    def compliance_reconcile_2b(
        body: dict,
        auth_ctx: GovernanceAuthContext = Depends(require_governance_auth(compliance_reconcile_roles)),
    ):
        mcp_ctx = VerifiedMcpContext(
            uid=auth_ctx.user_id,
            role=auth_ctx.role,
            tenant_id=auth_ctx.business_id or "",
        )
        try:
            return execute_mcp_tool("reconcile_gstr2b", body, context=mcp_ctx)
        except SecurityPolicyException as spe:
            raise HTTPException(spe.status_code, str(spe))

    @app.get("/api/compliance/calendar")
    def compliance_calendar(
        financial_year: str = "2026-27",
        auth_ctx: GovernanceAuthContext = Depends(require_governance_auth(compliance_read_roles)),
    ):
        return {"financial_year": financial_year, "obligations": get_compliance_calendar(financial_year)}
