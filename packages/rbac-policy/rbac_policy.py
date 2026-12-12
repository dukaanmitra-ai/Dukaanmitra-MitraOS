"""Shared 5-tier RBAC policy SDK for Python services (mirrors policy-spec.json)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
from pathlib import Path
from typing import Any, Dict, FrozenSet, Optional, Tuple

_SPEC_PATH = Path(__file__).resolve().parent / "policy-spec.json"
with _SPEC_PATH.open("r", encoding="utf-8") as _f:
    POLICY_SPEC: Dict[str, Any] = json.load(_f)

TIER_VERSION: int = int(POLICY_SPEC["tierVersion"])
MAX_CLAIMS_BYTES: int = int(POLICY_SPEC["maxClaimsBytes"])
CANONICAL_ROLES: Tuple[str, ...] = tuple(POLICY_SPEC["canonicalRoles"])
CANONICAL_ROLE_SET: FrozenSet[str] = frozenset(CANONICAL_ROLES)
ACCOUNT_STATUSES: FrozenSet[str] = frozenset(POLICY_SPEC["accountStatuses"])
LEDGER_APPROVAL_ROLES: FrozenSet[str] = frozenset(POLICY_SPEC["ledgerApprovalRoles"])
ALLOWED_CLAIM_KEYS: FrozenSet[str] = frozenset(POLICY_SPEC["allowedClaimKeys"])
SERVICE_ACCOUNT_PREFIXES: Tuple[str, ...] = tuple(POLICY_SPEC["serviceAccountPrefixes"])
LEGACY_ROLE_MAP: Dict[str, str] = dict(POLICY_SPEC["legacyRoleMap"])
PERMISSION_MATRIX: Dict[str, FrozenSet[str]] = {
    role: frozenset(perms) for role, perms in POLICY_SPEC["permissionMatrix"].items()
}


def is_canonical_role(role: Any) -> bool:
    return isinstance(role, str) and role in CANONICAL_ROLE_SET


def is_service_account_actor(actor_id: Optional[str]) -> bool:
    if not actor_id or not isinstance(actor_id, str):
        return False
    norm = actor_id.strip().lower()
    if not norm:
        return False
    return any(norm == p or norm.startswith(p) for p in SERVICE_ACCOUNT_PREFIXES)


def map_legacy_role(raw_role: Any) -> Optional[str]:
    if not isinstance(raw_role, str):
        return None
    key = raw_role.strip().lower()
    if not key or key in ("ai_agent", "system"):
        return None
    return LEGACY_ROLE_MAP.get(key)


def has_permission(role: str, permission: str) -> bool:
    return permission in PERMISSION_MATRIX.get(role, frozenset())


def can_approve_ledger(role: Any, actor_id: Optional[str] = None) -> bool:
    if is_service_account_actor(actor_id):
        return False
    return isinstance(role, str) and role in LEDGER_APPROVAL_ROLES


def build_custom_claims(
    role: str,
    tenant_id: Optional[str] = None,
    status: str = "active",
    tier_version: int = TIER_VERSION,
    uid: Optional[str] = None,
) -> Dict[str, Any]:
    if not is_canonical_role(role):
        raise ValueError(f"Invalid canonical role: {role!r}")
    if uid and is_service_account_actor(uid) and role in LEDGER_APPROVAL_ROLES:
        raise ValueError(f"Service account {uid!r} cannot hold approval role {role!r}")
    if status not in ACCOUNT_STATUSES:
        raise ValueError(f"Invalid account status: {status!r}")
    clean_tenant = tenant_id.strip() if isinstance(tenant_id, str) and tenant_id.strip() else None
    claims = {
        "role": role,
        "tenantId": clean_tenant,
        "status": status,
        "tierVersion": int(tier_version),
    }
    raw = json.dumps(claims, separators=(",", ":")).encode("utf-8")
    if len(raw) > MAX_CLAIMS_BYTES:
        raise ValueError(f"Custom claims payload ({len(raw)} bytes) exceeds {MAX_CLAIMS_BYTES}-byte limit")
    return claims


def verify_claims_payload(raw_claims: Optional[Dict[str, Any]]) -> Tuple[bool, Optional[Dict[str, Any]], str]:
    if not isinstance(raw_claims, dict):
        return False, None, "Missing custom claims payload."
    role = raw_claims.get("role")
    status = raw_claims.get("status")
    tier_version = raw_claims.get("tierVersion")
    tenant_id = raw_claims.get("tenantId")
    if not is_canonical_role(role):
        return False, None, f"Invalid or missing 5-tier role claim: {role!r}"
    if status not in ACCOUNT_STATUSES:
        return False, None, f"Invalid or missing status claim: {status!r}"
    if not isinstance(tier_version, int) or isinstance(tier_version, bool) or tier_version < TIER_VERSION:
        return False, None, f"Unsupported tierVersion claim: {tier_version!r}"
    if tenant_id is not None and not isinstance(tenant_id, str):
        return False, None, "tenantId claim must be a string or None."
    clean_tenant = tenant_id.strip() if isinstance(tenant_id, str) and tenant_id.strip() else None
    claims = {
        "role": role,
        "tenantId": clean_tenant,
        "status": status,
        "tierVersion": tier_version,
    }
    if not set(claims.keys()).issubset(ALLOWED_CLAIM_KEYS):
        return False, None, "Unexpected claim key."
    if len(json.dumps(claims, separators=(",", ":")).encode("utf-8")) > MAX_CLAIMS_BYTES:
        return False, None, f"Claims payload exceeds {MAX_CLAIMS_BYTES} bytes."
    return True, claims, ""


def _b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64url_decode(data: str) -> bytes:
    padding = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode((data + padding).encode("ascii"))


def _get_approval_secret(secret: Optional[str] = None) -> str:
    val = secret or os.getenv("LEDGER_APPROVAL_SECRET") or os.getenv("APP_SECRET") or ""
    if not val:
        raise ValueError("LEDGER_APPROVAL_SECRET must be configured.")
    return val


def create_ledger_approval_token(
    approval_id: str,
    approver_uid: str,
    approver_role: str,
    tenant_id: str,
    action_id: Optional[str] = None,
    amount: Optional[float] = None,
    ttl_ms: int = 15 * 60 * 1000,
    now_ms: Optional[int] = None,
    secret: Optional[str] = None,
) -> str:
    if not can_approve_ledger(approver_role, approver_uid):
        raise ValueError("Only human super_admin or finance users can issue ledger approval tokens.")
    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    payload: Dict[str, Any] = {
        "approvalId": approval_id,
        "approverUid": approver_uid,
        "approverRole": approver_role,
        "tenantId": tenant_id,
        "issuedAt": ts,
        "expiresAt": ts + ttl_ms,
    }
    if action_id is not None:
        payload["actionId"] = action_id
    if amount is not None:
        payload["amount"] = amount
    encoded = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode("utf-8"))
    sig = _b64url_encode(
        hmac.new(_get_approval_secret(secret).encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest()
    )
    return f"{encoded}.{sig}"


def verify_ledger_approval_token(
    token: Optional[str],
    expected_tenant_id: str,
    secret: Optional[str] = None,
    now_ms: Optional[int] = None,
) -> Tuple[bool, Optional[Dict[str, Any]], str]:
    if not token or not isinstance(token, str) or "." not in token:
        return False, None, "Missing or malformed ledger approval token."
    parts = token.split(".")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        return False, None, "Malformed ledger approval token."
    encoded, provided_sig = parts
    try:
        expected_sig = _b64url_encode(
            hmac.new(_get_approval_secret(secret).encode("utf-8"), encoded.encode("ascii"), hashlib.sha256).digest()
        )
    except ValueError as exc:
        return False, None, str(exc)
    if not hmac.compare_digest(provided_sig, expected_sig):
        return False, None, "Invalid ledger approval signature."
    try:
        payload = json.loads(_b64url_decode(encoded).decode("utf-8"))
    except Exception:
        return False, None, "Corrupted ledger approval payload."
    approver_role = payload.get("approverRole")
    approver_uid = payload.get("approverUid")
    if not can_approve_ledger(approver_role, approver_uid):
        return False, None, "Ledger approval must be signed by a non-service super_admin or finance user."
    ts = now_ms if now_ms is not None else int(time.time() * 1000)
    expires_at = payload.get("expiresAt")
    if not isinstance(expires_at, (int, float)) or expires_at <= ts:
        return False, None, "Ledger approval token has expired."
    if approver_role != "super_admin" and payload.get("tenantId") != expected_tenant_id:
        return False, None, "Ledger approval tenant mismatch."
    return True, payload, ""
