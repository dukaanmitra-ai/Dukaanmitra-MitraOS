"""
DukaanMitra Shared In-Service Governance Layer
==============================================
Provides unified authentication, deny-by-default 5-tier RBAC, tenant membership
verification, maker-checker approval tickets, HMAC signed-context signing/verification,
and immutable audit_log recording across all FastAPI workflow modules in apps/ai-services.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Dict, FrozenSet, Iterable, Optional

from fastapi import HTTPException, Request

from sandbox import store as sandbox_store
from superintelligence import (
    AuthContext,
    SecurityPolicyException,
    init_superintelligence_db,
    verify_token,
)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))

# 5-tier RBAC roles + shop roles (deny-by-default; 'viewer' is excluded from operational allowlists)
FIVE_TIER_ROLES: FrozenSet[str] = frozenset({
    "super_admin",
    "finance",
    "operations",
    "support",
    "developer",
})

SHOP_ROLES: FrozenSet[str] = frozenset({
    "owner",
    "manager",
    "franchise_admin",
    "staff",
})

ALL_VALID_ROLES: FrozenSet[str] = FIVE_TIER_ROLES | SHOP_ROLES

APPROVER_ROLES: FrozenSet[str] = frozenset({
    "super_admin",
    "finance",
    "owner",
    "manager",
})


@dataclass(frozen=True)
class GovernanceAuthContext:
    user_id: str
    business_id: Optional[str]
    role: str
    auth_source: str  # "bearer_token" | "signed_core_context"


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def get_db_path(explicit_db_path: Optional[str] = None) -> str:
    if explicit_db_path:
        return explicit_db_path
    return os.getenv("DUKAANMITRA_DB", os.path.join(BASE_DIR, "dukaanmitra.db"))


def get_db_connection(explicit_db_path: Optional[str] = None) -> sqlite3.Connection:
    db_path = get_db_path(explicit_db_path)
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    padding = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode(encoded + padding)


def sign_core_auth_context(
    *,
    uid: str,
    role: str,
    shop_id: Optional[str] = None,
    store_id: Optional[str] = None,
    secret: Optional[str] = None,
    ttl_seconds: int = 60,
    now_ts: Optional[int] = None,
) -> Dict[str, str]:
    """
    Produces `X-Core-Auth-Context` (base64url JSON) and `X-Core-Auth-Signature` (HMAC-SHA256 hex)
    headers compatible with `apps/core-engine/src/api/middleware/auth.middleware.ts`.
    """
    clean_secret = (secret if secret is not None else os.getenv("CORE_ENGINE_INTERNAL_SECRET", "")).strip()
    if not clean_secret:
        raise HTTPException(
            status_code=503,
            detail="Internal authentication secret (CORE_ENGINE_INTERNAL_SECRET) is not configured",
        )

    iat = int(now_ts if now_ts is not None else time.time())
    payload = {
        "uid": uid,
        "role": role,
        "shopId": shop_id or store_id,
        "storeId": store_id or shop_id,
        "iat": iat,
        "exp": iat + ttl_seconds,
    }
    encoded_context = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    signature = hmac.new(
        clean_secret.encode("utf-8"),
        encoded_context.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

    return {
        "X-Core-Auth-Context": encoded_context,
        "X-Core-Auth-Signature": signature,
    }


def verify_signed_core_context(
    encoded_context: Optional[str],
    signature_hex: Optional[str],
    secret: Optional[str] = None,
    now_ms: Optional[float] = None,
) -> Optional[GovernanceAuthContext]:
    """
    Verifies HMAC-signed `X-Core-Auth-Context` + `X-Core-Auth-Signature` headers matching
    `apps/core-engine/src/api/middleware/auth.middleware.ts:L39-L94`.
    """
    clean_secret = (secret if secret is not None else os.getenv("CORE_ENGINE_INTERNAL_SECRET", "")).strip()
    if not clean_secret:
        raise HTTPException(
            status_code=503,
            detail="Internal authentication secret (CORE_ENGINE_INTERNAL_SECRET) is not configured",
        )
    if not encoded_context or not signature_hex:
        return None

    expected_sig = hmac.new(
        clean_secret.encode("utf-8"),
        encoded_context.encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()

    if not hmac.compare_digest(expected_sig, signature_hex.strip()):
        return None

    try:
        parsed = json.loads(_b64url_decode(encoded_context).decode("utf-8"))
    except Exception:
        return None

    uid = parsed.get("uid")
    role = parsed.get("role")
    exp = parsed.get("exp")
    if not isinstance(uid, str) or not uid.strip():
        return None
    if not isinstance(role, str) or role.strip().lower() not in ALL_VALID_ROLES:
        return None
    current_ms = now_ms if now_ms is not None else time.time() * 1000.0
    if not isinstance(exp, (int, float)) or exp * 1000.0 <= current_ms:
        return None

    raw_shop = parsed.get("shopId")
    raw_store = parsed.get("storeId")
    shop_id = raw_shop.strip() if isinstance(raw_shop, str) and raw_shop.strip() else None
    store_id = raw_store.strip() if isinstance(raw_store, str) and raw_store.strip() else shop_id

    return GovernanceAuthContext(
        user_id=uid.strip(),
        business_id=store_id,
        role=role.strip().lower(),
        auth_source="signed_core_context",
    )


def record_audit(
    conn: sqlite3.Connection,
    *,
    business_id: str,
    action: str,
    entity_type: str,
    entity_id: Optional[str] = None,
    actor_id: Optional[str] = None,
    details: Optional[Dict[str, Any]] = None,
) -> str:
    """Writes an immutable entry into `audit_log` (caller commits)."""
    entry_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO audit_log VALUES(?,?,?,?,?,?,?,?)",
        (
            entry_id,
            business_id,
            actor_id,
            action,
            entity_type,
            entity_id,
            json.dumps(details or {}, ensure_ascii=False, default=str),
            utc_now(),
        ),
    )
    return entry_id


def _record_denial_audit(
    conn: sqlite3.Connection,
    *,
    request: Request,
    status_code: int,
    reason: str,
    business_id: Optional[str] = None,
    actor_id: Optional[str] = None,
    role: Optional[str] = None,
) -> None:
    try:
        record_audit(
            conn,
            business_id=business_id or "unauthenticated",
            action="auth.denied",
            entity_type="http_route",
            entity_id=request.url.path,
            actor_id=actor_id,
            details={
                "method": request.method,
                "path": request.url.path,
                "status_code": status_code,
                "role": role,
                "reason": reason,
            },
        )
        conn.commit()
    except sqlite3.Error:
        # Never mask an auth/authz rejection with a logging error
        pass


def authenticate_request(
    request: Request,
    conn: sqlite3.Connection,
) -> GovernanceAuthContext:
    """
    Authenticates an incoming request using either:
    1. HMAC-signed `X-Core-Auth-Context` + `X-Core-Auth-Signature` headers, OR
    2. Bearer token from `auth_tokens` table (via `superintelligence.verify_token`).
    """
    signed_ctx_header = request.headers.get("x-core-auth-context")
    signed_sig_header = request.headers.get("x-core-auth-signature")
    auth_header = request.headers.get("authorization")

    # 1. Signed internal context path
    if signed_ctx_header is not None or signed_sig_header is not None:
        ctx = verify_signed_core_context(signed_ctx_header, signed_sig_header)
        if ctx is None:
            _record_denial_audit(
                conn,
                request=request,
                status_code=401,
                reason="Invalid or expired signed core auth context",
            )
            raise HTTPException(
                status_code=401,
                detail="Authentication required: invalid or expired signed auth context",
            )
        return ctx

    # 2. Bearer token path
    if auth_header and auth_header.startswith("Bearer "):
        try:
            init_superintelligence_db(get_db_path())
            tok_ctx: AuthContext = verify_token(conn, auth_header)
        except SecurityPolicyException as spe:
            _record_denial_audit(
                conn,
                request=request,
                status_code=spe.code,
                reason=spe.message,
            )
            raise HTTPException(status_code=spe.code, detail=spe.message)
        except sqlite3.Error:
            _record_denial_audit(
                conn,
                request=request,
                status_code=401,
                reason="Invalid or expired Bearer token",
            )
            raise HTTPException(status_code=401, detail="Invalid or expired Bearer token")

        return GovernanceAuthContext(
            user_id=tok_ctx.user_id,
            business_id=tok_ctx.business_id,
            role=(tok_ctx.role or "").strip().lower(),
            auth_source="bearer_token",
        )

    _record_denial_audit(
        conn,
        request=request,
        status_code=401,
        reason="Missing authentication credentials",
    )
    raise HTTPException(
        status_code=401,
        detail="Authentication required: provide Bearer token or signed X-Core-Auth-Context headers",
    )


def verify_tenant_membership(
    conn: sqlite3.Connection,
    auth_ctx: GovernanceAuthContext,
    target_business_id: Optional[str],
    *,
    request: Optional[Request] = None,
) -> str:
    """
    Verifies that the authenticated caller has access to `target_business_id`.
    `super_admin` is permitted across tenants; all other roles are strictly scoped to their own business.
    For Bearer-token callers, database membership in `users` is also verified.
    """
    resolved_biz = (target_business_id or auth_ctx.business_id or "").strip()
    if not resolved_biz:
        if request is not None:
            _record_denial_audit(
                conn,
                request=request,
                status_code=403,
                reason="Missing tenant business_id in auth context",
                actor_id=auth_ctx.user_id,
                role=auth_ctx.role,
            )
        raise HTTPException(status_code=403, detail="Access denied: tenant business_id is required")

    if auth_ctx.role == "super_admin":
        return resolved_biz

    if not auth_ctx.business_id or auth_ctx.business_id != resolved_biz:
        if request is not None:
            _record_denial_audit(
                conn,
                request=request,
                status_code=403,
                reason=f"Cross-tenant access denied for business '{resolved_biz}'",
                business_id=resolved_biz,
                actor_id=auth_ctx.user_id,
                role=auth_ctx.role,
            )
        raise HTTPException(
            status_code=403,
            detail=f"Access denied: User is not authorized for business '{resolved_biz}'",
        )

    if auth_ctx.auth_source == "bearer_token":
        row = conn.execute(
            "SELECT role FROM users WHERE business_id=? AND id=?",
            (resolved_biz, auth_ctx.user_id),
        ).fetchone()
        if not row:
            if request is not None:
                _record_denial_audit(
                    conn,
                    request=request,
                    status_code=403,
                    reason=f"User '{auth_ctx.user_id}' has no active membership in business '{resolved_biz}'",
                    business_id=resolved_biz,
                    actor_id=auth_ctx.user_id,
                    role=auth_ctx.role,
                )
            raise HTTPException(
                status_code=403,
                detail=f"Access denied: User is not a verified member of business '{resolved_biz}'",
            )

    return resolved_biz


def require_governance_auth(
    allowed_roles: Iterable[str],
    *,
    tenant_param: Optional[str] = None,
    require_membership: bool = True,
    db_path: Optional[str] = None,
) -> Callable[[Request], GovernanceAuthContext]:
    """
    FastAPI dependency factory enforcing:
    1. Authentication (Bearer token or HMAC-signed X-Core-Auth-Context) -> 401 / 503
    2. Deny-by-default 5-tier RBAC + shop role allowlist -> 403
    3. Verified tenant membership (when `tenant_param` or `require_membership` is set) -> 403
    """
    normalized_allowed = frozenset(r.strip().lower() for r in allowed_roles)

    def _dependency(request: Request) -> GovernanceAuthContext:
        conn = get_db_connection(db_path)
        try:
            auth_ctx = authenticate_request(request, conn)
            target_biz: Optional[str] = None
            if tenant_param:
                target_biz = (
                    request.path_params.get(tenant_param)
                    or request.query_params.get(tenant_param)
                )

            if auth_ctx.role not in normalized_allowed:
                _record_denial_audit(
                    conn,
                    request=request,
                    status_code=403,
                    reason=f"Role '{auth_ctx.role}' is not in allowed roles {sorted(normalized_allowed)}",
                    business_id=target_biz or auth_ctx.business_id,
                    actor_id=auth_ctx.user_id,
                    role=auth_ctx.role,
                )
                raise HTTPException(
                    status_code=403,
                    detail=f"Role '{auth_ctx.role}' is not authorized for this operation",
                )

            if tenant_param or require_membership:
                verify_tenant_membership(
                    conn,
                    auth_ctx,
                    target_biz,
                    request=request,
                )

            return auth_ctx
        finally:
            conn.close()

    return _dependency


# ==============================================================================
# Persisted Maker-Checker Approval Ticket Helpers (modeled on sandbox/api.py)
# ==============================================================================


def create_workflow_approval_ticket(
    conn: sqlite3.Connection,
    *,
    business_id: str,
    requested_by_user: str,
    workflow_name: str,
    action_proposed: str,
    payload: Dict[str, Any],
) -> str:
    sandbox_store.init_sandbox_db(conn)
    ticket_id = f"ticket_{uuid.uuid4().hex[:10]}"
    run_id = f"run_{uuid.uuid4().hex[:12]}"
    sandbox_store.create_approval_ticket(
        conn,
        ticket_id=ticket_id,
        tenant_id=business_id,
        run_id=run_id,
        requested_by_agent=workflow_name,
        requested_by_user=requested_by_user,
        action_proposed=action_proposed,
        payload=payload,
    )
    record_audit(
        conn,
        business_id=business_id,
        action=f"{workflow_name}.approval_requested",
        entity_type="approval_ticket",
        entity_id=ticket_id,
        actor_id=requested_by_user,
        details={"action_proposed": action_proposed, "payload": payload},
    )
    return ticket_id


def decide_workflow_approval_ticket(
    conn: sqlite3.Connection,
    *,
    ticket_id: str,
    decision: str,
    auth_ctx: GovernanceAuthContext,
    notes: Optional[str] = None,
) -> Dict[str, Any]:
    if auth_ctx.role not in APPROVER_ROLES:
        raise HTTPException(
            status_code=403,
            detail=f"Role '{auth_ctx.role}' is not authorized to decide approval tickets",
        )

    normalized = (decision or "").strip().upper()
    if normalized in ("APPROVE", "APPROVED"):
        final_status = "APPROVED"
    elif normalized in ("REJECT", "REJECTED"):
        final_status = "REJECTED"
    else:
        raise HTTPException(status_code=400, detail="Invalid decision. Must be 'APPROVED' or 'REJECTED'.")

    sandbox_store.init_sandbox_db(conn)
    ticket = sandbox_store.get_approval_ticket(conn, ticket_id)
    if not ticket:
        raise HTTPException(status_code=404, detail=f"Approval ticket '{ticket_id}' not found")

    if auth_ctx.role != "super_admin" and ticket["tenant_id"] != auth_ctx.business_id:
        raise HTTPException(
            status_code=403,
            detail="Access denied: Approval ticket belongs to another tenant",
        )

    if ticket["requested_by_user"] == auth_ctx.user_id:
        record_audit(
            conn,
            business_id=ticket["tenant_id"],
            action="approval.self_approval_blocked",
            entity_type="approval_ticket",
            entity_id=ticket_id,
            actor_id=auth_ctx.user_id,
            details={"requested_by_user": ticket["requested_by_user"]},
        )
        conn.commit()
        raise HTTPException(
            status_code=403,
            detail="Maker-checker violation: Requester cannot approve or decide their own ticket",
        )

    if ticket["status"] != "PENDING":
        raise HTTPException(
            status_code=409,
            detail=f"Approval ticket '{ticket_id}' has already been resolved with status '{ticket['status']}'",
        )

    resolved_at = sandbox_store.resolve_approval_ticket(
        conn,
        ticket_id=ticket_id,
        status=final_status,
        approved_by_user=auth_ctx.user_id,
        decision_notes=notes,
    )
    if not resolved_at:
        raise HTTPException(status_code=409, detail=f"Approval ticket '{ticket_id}' has already been resolved")

    record_audit(
        conn,
        business_id=ticket["tenant_id"],
        action=f"approval.{final_status.lower()}",
        entity_type="approval_ticket",
        entity_id=ticket_id,
        actor_id=auth_ctx.user_id,
        details={
            "workflow": ticket["requested_by_agent"],
            "action_proposed": ticket["action_proposed"],
            "requested_by_user": ticket["requested_by_user"],
            "decided_by_role": auth_ctx.role,
            "notes": notes,
        },
    )
    conn.commit()
    return {
        "ticket_id": ticket_id,
        "tenant_id": ticket["tenant_id"],
        "status": final_status,
        "requested_by_user": ticket["requested_by_user"],
        "decided_by_user": auth_ctx.user_id,
        "decided_by_role": auth_ctx.role,
        "resolved_at": resolved_at,
    }


def verify_approved_ticket(
    conn: sqlite3.Connection,
    *,
    ticket_id: str,
    business_id: str,
    expected_action: str,
) -> Dict[str, Any]:
    sandbox_store.init_sandbox_db(conn)
    ticket = sandbox_store.get_approval_ticket(conn, ticket_id)
    if not ticket:
        raise HTTPException(status_code=404, detail=f"Approval ticket '{ticket_id}' not found")
    if ticket["tenant_id"] != business_id:
        raise HTTPException(status_code=403, detail="Approval ticket does not belong to this business")
    if ticket["action_proposed"] != expected_action:
        raise HTTPException(
            status_code=403,
            detail=f"Approval ticket '{ticket_id}' is not valid for action '{expected_action}'",
        )
    if ticket["status"] != "APPROVED":
        raise HTTPException(
            status_code=403,
            detail=f"Approval ticket '{ticket_id}' is not approved (status: {ticket['status']})",
        )
    if not ticket.get("approved_by_user") or ticket["approved_by_user"] == ticket["requested_by_user"]:
        raise HTTPException(
            status_code=403,
            detail="Maker-checker violation: approval ticket lacks an independent approver",
        )
    return ticket
