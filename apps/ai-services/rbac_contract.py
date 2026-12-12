"""
Canonical five-tier RBAC contract bindings for DukaanMitra AI Services.
Synchronized with packages/rbac-contract/contract.json and verified via SHA-256 in CI.
"""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Dict, FrozenSet, Optional, Tuple

CONTRACT_VERSION = "1.0.0"
CONTRACT_SHA256 = "dbbc301313e4cb59ff041515bf009c6f7b0659d9e749a5aa5a07a4da00a903b5"

CANONICAL_ROLES: Tuple[str, ...] = (
    "super_admin",
    "sales_rep",
    "delivery_lead",
    "finance",
    "client",
)
CANONICAL_ROLE_SET: FrozenSet[str] = frozenset(CANONICAL_ROLES)

LEGACY_ROLE_ALIASES: Dict[str, str] = {
    "owner": "client",
    "merchant": "client",
    "superadmin": "super_admin",
    "manager": "delivery_lead",
    "franchise_admin": "delivery_lead",
    "operations": "delivery_lead",
    "staff": "sales_rep",
    "support": "sales_rep",
    "viewer": "sales_rep",
}

ALL_SANDBOX_AGENTS: FrozenSet[str] = frozenset({
    "inventory",
    "procurement",
    "pricing",
    "marketing",
    "shopping",
    "credit_recovery",
})

ROLE_AGENT_ALLOWLIST: Dict[str, FrozenSet[str]] = {
    "super_admin": ALL_SANDBOX_AGENTS,
    "finance": ALL_SANDBOX_AGENTS,
    "client": ALL_SANDBOX_AGENTS,
    "delivery_lead": frozenset({"inventory", "procurement", "pricing", "marketing", "shopping"}),
    "sales_rep": frozenset({"inventory", "marketing", "shopping"}),
}

APPROVER_ROLES: FrozenSet[str] = frozenset({"super_admin", "finance", "client"})
OPERATIONAL_WRITE_ROLES: FrozenSet[str] = CANONICAL_ROLE_SET
MANAGEMENT_ROLES: FrozenSet[str] = frozenset({"super_admin", "finance", "delivery_lead", "client"})
STORE_OWNER_ROLES: FrozenSet[str] = frozenset({"super_admin", "client"})
ADMIN_ONLY_ROLES: FrozenSet[str] = frozenset({"super_admin"})
CROSS_TENANT_READ_ROLES: FrozenSet[str] = frozenset({"super_admin", "delivery_lead"})
BLOCKED_ACTOR_ROLES: FrozenSet[str] = frozenset({"bot", "ai", "system"})

APPROVAL_MANDATED_AGENTS: Tuple[str, ...] = (
    "pricing",
    "procurement",
    "credit_recovery",
)


def is_legacy_aliases_enabled(override: Optional[bool] = None) -> bool:
    """
    Phase-two cutover flag: set RBAC_ALLOW_LEGACY_ALIASES=false to disable legacy
    role aliases once all SQLite and Firestore records use canonical roles.
    """
    if override is not None:
        return override
    raw = os.getenv("RBAC_ALLOW_LEGACY_ALIASES", "true").strip().lower()
    return raw not in ("false", "0", "no", "off")


def resolve_role(raw_role: Optional[str], allow_legacy_aliases: Optional[bool] = None) -> Optional[str]:
    """
    Resolves a raw role string into one of the five canonical roles.
    Fails closed (returns None) for unknown roles, blocked bot/system roles,
    or legacy roles when phase-two alias cutoff is enabled.
    """
    if not isinstance(raw_role, str):
        return None
    normalized = raw_role.strip().lower()
    if not normalized or normalized in BLOCKED_ACTOR_ROLES:
        return None
    if normalized in CANONICAL_ROLE_SET:
        return normalized
    if is_legacy_aliases_enabled(allow_legacy_aliases):
        return LEGACY_ROLE_ALIASES.get(normalized)
    return None


def is_canonical_role(role: Optional[str]) -> bool:
    return isinstance(role, str) and role in CANONICAL_ROLE_SET


def can_approve(raw_role: Optional[str], allow_legacy_aliases: Optional[bool] = None) -> bool:
    resolved = resolve_role(raw_role, allow_legacy_aliases=allow_legacy_aliases)
    return resolved in APPROVER_ROLES if resolved else False


def get_contract_path() -> Path:
    return Path(__file__).resolve().parents[2] / "packages" / "rbac-contract" / "contract.json"


def verify_contract_checksum(contract_path: Optional[Path] = None) -> bool:
    path = contract_path or get_contract_path()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    if digest != CONTRACT_SHA256:
        raise ValueError(
            f"RBAC contract checksum mismatch: expected {CONTRACT_SHA256}, got {digest}"
        )
    data = json.loads(path.read_text(encoding="utf-8"))
    if tuple(data["canonicalRoles"]) != CANONICAL_ROLES:
        raise ValueError("RBAC canonicalRoles mismatch with contract.json")
    if data["legacyRoleAliases"] != LEGACY_ROLE_ALIASES:
        raise ValueError("RBAC legacyRoleAliases mismatch with contract.json")
    return True
