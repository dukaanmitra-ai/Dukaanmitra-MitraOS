"""
Unified Hinglish Khata Parsing & Durable Historical Ledger FastAPI Router (/api/v1/khata/*).
Enforces Bearer authentication, 5-tier RBAC boundaries, tenant isolation, strict input
validation, idempotency, and SQLite durability.
"""

import uuid
from typing import Literal, Optional
from fastapi import APIRouter, Depends, Header, HTTPException, Query
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from superintelligence import (
    AuthContext,
    SecurityPolicyException,
    verify_shop_membership,
    verify_token,
)
from .parser import (
    KhataParseException,
    MAX_KHATA_AMOUNT_INR,
    MAX_KHATA_TEXT_LENGTH,
    normalize_indian_phone,
    parse_hinglish_khata_text,
)
from . import store

router = APIRouter(prefix="/api/v1/khata", tags=["khata-ledger"])

VALID_SURFACES = {"studio_web", "desktop_exe", "consumer_app", "whatsapp", "api"}

# 5-tier RBAC + legacy role permissions
PARSE_ALLOWED_ROLES = {
    "super_admin", "finance", "operations", "support", "developer",
    "owner", "manager", "franchise_admin", "staff", "operator",
}
WRITE_ALLOWED_ROLES = {
    "super_admin", "finance", "operations", "support",
    "owner", "manager", "staff", "operator",
}
MERCHANT_READ_ROLES = PARSE_ALLOWED_ROLES
CONSUMER_READ_ROLES = {"super_admin", "finance", "owner", "consumer"}


class KhataParseBody(BaseModel):
    shopId: str = Field(..., min_length=2, max_length=128)
    rawText: str = Field(..., min_length=1, max_length=MAX_KHATA_TEXT_LENGTH)
    surface: Literal["studio_web", "desktop_exe", "consumer_app", "whatsapp", "api"] = "studio_web"
    defaultCustomerPhone: Optional[str] = None
    defaultCustomerName: Optional[str] = None


class KhataEntryCreateBody(BaseModel):
    shopId: str = Field(..., min_length=2, max_length=128)
    customerPhone: str = Field(..., min_length=7, max_length=20)
    customerName: Optional[str] = Field(default=None, max_length=120)
    amount: float = Field(..., gt=0, le=MAX_KHATA_AMOUNT_INR)
    items: Optional[str] = Field(default="Saman", max_length=240)
    type: Literal["udhaar", "credit", "payment"]
    surface: Literal["studio_web", "desktop_exe", "consumer_app", "whatsapp", "api"] = "studio_web"
    source: Optional[str] = None
    rawText: Optional[str] = Field(default=None, max_length=MAX_KHATA_TEXT_LENGTH)
    parseConfidence: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    idempotencyKey: Optional[str] = Field(default=None, min_length=4, max_length=128)
    correlationId: Optional[str] = Field(default=None, min_length=4, max_length=128)


def _error_response(status_code: int, code: str, message: str, field_errors: Optional[dict] = None) -> JSONResponse:
    err: dict = {"code": code, "message": message}
    if field_errors:
        err["fieldErrors"] = field_errors
    return JSONResponse(status_code=status_code, content={"ok": False, "error": err})


def get_khata_auth(authorization: Optional[str] = Header(default=None)) -> AuthContext:
    conn = store.get_connection()
    try:
        auth_ctx = verify_token(conn, authorization)
        return auth_ctx
    except SecurityPolicyException as spe:
        raise HTTPException(status_code=spe.code, detail=spe.message)
    finally:
        conn.close()


def _enforce_shop_scope(auth_ctx: AuthContext, target_shop_id: str, *, allow_franchise_read: bool = False) -> None:
    role = (auth_ctx.role or "").strip().lower()
    if role == "super_admin":
        return
    if role == "franchise_admin" and allow_franchise_read:
        return
    if auth_ctx.business_id != target_shop_id:
        raise HTTPException(status_code=403, detail="Forbidden: cross-tenant shop access denied.")


@router.post("/parse")
def parse_khata(body: KhataParseBody, auth_ctx: AuthContext = Depends(get_khata_auth)):
    role = (auth_ctx.role or "").strip().lower()
    if role not in PARSE_ALLOWED_ROLES:
        return _error_response(403, "PERMISSION_DENIED", f"Role '{role}' is not permitted to parse merchant khata.")
    try:
        _enforce_shop_scope(auth_ctx, body.shopId, allow_franchise_read=True)
        preview = parse_hinglish_khata_text(
            shop_id=body.shopId,
            raw_text=body.rawText,
            surface=body.surface,
            default_customer_phone=body.defaultCustomerPhone,
            default_customer_name=body.defaultCustomerName,
        )
        return {"ok": True, "preview": preview}
    except KhataParseException as kpe:
        return _error_response(kpe.status_code, kpe.code, kpe.message, kpe.field_errors)
    except HTTPException as he:
        return _error_response(he.status_code, "CROSS_TENANT_DENIED" if he.status_code == 403 else "ERROR", str(he.detail))


@router.post("/entries")
def create_khata_entry(
    body: KhataEntryCreateBody,
    idempotency_key_header: Optional[str] = Header(default=None, alias="Idempotency-Key"),
    auth_ctx: AuthContext = Depends(get_khata_auth),
):
    role = (auth_ctx.role or "").strip().lower()
    if role not in WRITE_ALLOWED_ROLES:
        return _error_response(403, "PERMISSION_DENIED", f"Role '{role}' is not permitted to write ledger entries.")

    try:
        _enforce_shop_scope(auth_ctx, body.shopId, allow_franchise_read=False)
    except HTTPException as he:
        return _error_response(he.status_code, "CROSS_TENANT_DENIED", str(he.detail))

    normalized_phone = normalize_indian_phone(body.customerPhone)
    if not normalized_phone:
        return _error_response(400, "INVALID_CUSTOMER_PHONE", "Customer phone must be a valid 10-digit Indian mobile number.")

    canonical_type = "udhaar" if body.type in ("udhaar", "credit") else "payment"
    idem_key = (idempotency_key_header or body.idempotencyKey or f"auto_{uuid.uuid4().hex}").strip()[:128]

    conn = store.get_connection()
    try:
        payload, is_replay = store.append_khata_entry(
            conn,
            shop_id=body.shopId,
            customer_phone=normalized_phone,
            customer_name=body.customerName,
            amount=body.amount,
            items=body.items or ("Payment" if canonical_type == "payment" else "Saman"),
            tx_type=canonical_type,
            surface=body.surface,
            source=body.source or body.surface,
            idempotency_key=idem_key,
            actor_id=auth_ctx.user_id,
            actor_role=role,
            raw_text=body.rawText,
            parse_confidence=body.parseConfidence,
            correlation_id=body.correlationId,
        )
        conn.commit()
        return JSONResponse(status_code=200 if is_replay else 201, content=payload)
    except ValueError as ve:
        if str(ve) == "IDEMPOTENCY_KEY_CONFLICT":
            return _error_response(
                409,
                "IDEMPOTENCY_KEY_CONFLICT",
                "Idempotency-Key was already used with a different khata entry payload.",
            )
        return _error_response(400, "INVALID_INPUT", str(ve))
    finally:
        conn.close()


@router.delete("/entries/{entry_id}")
@router.patch("/entries/{entry_id}")
def reject_immutable_entry(entry_id: str, auth_ctx: AuthContext = Depends(get_khata_auth)):
    return _error_response(
        403,
        "LEDGER_IMMUTABLE",
        f"Historical ledger entry '{entry_id}' is immutable and cannot be modified or deleted.",
    )


@router.get("/shops/{shop_id}/ledger")
def get_shop_ledger(
    shop_id: str,
    customerPhone: Optional[str] = Query(default=None),
    type: Optional[str] = Query(default=None),
    sinceVersion: Optional[int] = Query(default=None, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    auth_ctx: AuthContext = Depends(get_khata_auth),
):
    role = (auth_ctx.role or "").strip().lower()
    if role not in MERCHANT_READ_ROLES:
        return _error_response(403, "PERMISSION_DENIED", f"Role '{role}' cannot read merchant ledger history.")
    try:
        _enforce_shop_scope(auth_ctx, shop_id, allow_franchise_read=True)
    except HTTPException as he:
        return _error_response(he.status_code, "CROSS_TENANT_DENIED", str(he.detail))

    tx_type = None
    if type:
        low = type.strip().lower()
        if low in ("udhaar", "credit"):
            tx_type = "udhaar"
        elif low == "payment":
            tx_type = "payment"
        else:
            return _error_response(400, "INVALID_FILTER", f"Unsupported type filter '{type}'.")

    norm_phone = normalize_indian_phone(customerPhone) if customerPhone else None
    conn = store.get_connection()
    try:
        return store.list_shop_ledger(
            conn,
            shop_id=shop_id,
            customer_phone=norm_phone,
            tx_type=tx_type,
            since_version=sinceVersion,
            limit=limit,
            offset=offset,
        )
    finally:
        conn.close()


@router.get("/sync")
def sync_khata_delta(
    shopId: str = Query(..., min_length=2),
    sinceVersion: int = Query(default=0, ge=0),
    surface: str = Query(default="studio_web"),
    auth_ctx: AuthContext = Depends(get_khata_auth),
):
    role = (auth_ctx.role or "").strip().lower()
    if role not in MERCHANT_READ_ROLES:
        return _error_response(403, "PERMISSION_DENIED", f"Role '{role}' cannot sync merchant ledger.")
    if surface not in VALID_SURFACES:
        return _error_response(400, "INVALID_SURFACE", f"Unsupported client surface '{surface}'.")
    try:
        _enforce_shop_scope(auth_ctx, shopId, allow_franchise_read=True)
    except HTTPException as he:
        return _error_response(he.status_code, "CROSS_TENANT_DENIED", str(he.detail))

    conn = store.get_connection()
    try:
        res = store.list_shop_ledger(conn, shop_id=shopId, since_version=sinceVersion, limit=200, offset=0)
        return {
            "ok": True,
            "shopId": shopId,
            "surface": surface,
            "sinceVersion": sinceVersion,
            "latestSyncVersion": res["syncVersion"],
            "entries": list(reversed(res["entries"])),
            "customers": res["customers"],
        }
    finally:
        conn.close()


@router.get("/consumer/ledger")
def get_consumer_ledger(
    customerPhone: Optional[str] = Query(default=None),
    shopId: Optional[str] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    auth_ctx: AuthContext = Depends(get_khata_auth),
):
    role = (auth_ctx.role or "").strip().lower()
    if role not in CONSUMER_READ_ROLES:
        return _error_response(403, "PERMISSION_DENIED", f"Role '{role}' cannot read consumer ledger.")

    norm_phone = normalize_indian_phone(customerPhone)
    if not norm_phone:
        return _error_response(400, "INVALID_CUSTOMER_PHONE", "A valid 10-digit customerPhone is required.")

    requested_shop_id = shopId.strip() if isinstance(shopId, str) and shopId.strip() else None
    effective_shop_id: Optional[str] = requested_shop_id

    if role not in ("super_admin", "consumer"):
        assigned_shop_id = (auth_ctx.business_id or "").strip()
        if not assigned_shop_id:
            return _error_response(
                403,
                "TENANT_SCOPE_VIOLATION",
                "Shop scope is required to access consumer ledger entries.",
            )
        if requested_shop_id is not None:
            try:
                _enforce_shop_scope(auth_ctx, requested_shop_id, allow_franchise_read=False)
            except HTTPException as he:
                return _error_response(he.status_code, "TENANT_SCOPE_VIOLATION", str(he.detail))
            effective_shop_id = requested_shop_id
        else:
            effective_shop_id = assigned_shop_id

    conn = store.get_connection()
    try:
        if role == "consumer":
            # Verify consumer's own phone from users table when present
            user_row = conn.execute("SELECT phone FROM users WHERE id = ?", (auth_ctx.user_id,)).fetchone()
            verified_phone = normalize_indian_phone(user_row["phone"]) if user_row and user_row["phone"] else None
            if not verified_phone or verified_phone != norm_phone:
                return _error_response(
                    403,
                    "CONSUMER_SCOPE_DENIED",
                    "Consumers can only access their own historical ledger entries.",
                )
        return store.list_consumer_ledger(
            conn,
            consumer_phone=norm_phone,
            shop_id=effective_shop_id,
            limit=limit,
            offset=offset,
        )
    finally:
        conn.close()
