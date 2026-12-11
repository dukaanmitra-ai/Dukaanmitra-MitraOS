"""
Canonical 5-tier RBAC contract for Python consumers in DukaanMitra OS.
Loads directly from packages/rbac/fixtures/rbac-matrix.json so TypeScript and Python
always evaluate the exact same permission matrix.
"""

from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, FrozenSet, Iterable, List, Optional, Tuple

_MATRIX_PATH = Path(__file__).resolve().parents[2] / "fixtures" / "rbac-matrix.json"

with _MATRIX_PATH.open("r", encoding="utf-8") as _f:
    _MATRIX: Dict[str, Any] = json.load(_f)

RBAC_CONTRACT_VERSION: str = _MATRIX["version"]
CANONICAL_ROLES: Tuple[str, ...] = tuple(_MATRIX["roles"])
VALID_CANONICAL_ROLES: FrozenSet[str] = frozenset(CANONICAL_ROLES)
SURFACES: Tuple[str, ...] = tuple(_MATRIX["surfaces"])
NON_HUMAN_ACTORS: FrozenSet[str] = frozenset(_MATRIX["nonHumanActors"])
LEGACY_ROLE_MAP: Dict[str, str] = dict(_MATRIX["legacyRoleMap"])
ROLE_MATRIX: Dict[str, Dict[str, Any]] = _MATRIX["roleMatrix"]


def is_canonical_role(role: Any) -> bool:
    return isinstance(role, str) and role in VALID_CANONICAL_ROLES


def is_non_human_actor_role(role: Any) -> bool:
    return isinstance(role, str) and role.strip().lower() in NON_HUMAN_ACTORS


def map_legacy_role(
    role: Any,
    *,
    franchise_admin_target: Optional[str] = None,
) -> Optional[str]:
    if not isinstance(role, str):
        return None
    normalized = role.strip().lower()
    if not normalized or normalized in NON_HUMAN_ACTORS:
        return None
    if is_canonical_role(normalized):
        return normalized
    if normalized == "franchise_admin" and franchise_admin_target in ("delivery_lead", "super_admin"):
        return franchise_admin_target
    return LEGACY_ROLE_MAP.get(normalized)


def get_role_policy(role: Any) -> Optional[Dict[str, Any]]:
    if not is_canonical_role(role):
        return None
    return ROLE_MATRIX.get(role)


def get_role_permissions(role: Any) -> FrozenSet[str]:
    policy = get_role_policy(role)
    if not policy:
        return frozenset()
    return frozenset(policy.get("permissions", ()))


def has_permission(role: Any, permission: str) -> bool:
    return permission in get_role_permissions(role)


def has_all_permissions(role: Any, required_permissions: Iterable[str]) -> bool:
    perms = get_role_permissions(role)
    return all(p in perms for p in required_permissions)


def has_surface_access(role: Any, surface: str) -> bool:
    policy = get_role_policy(role)
    if not policy:
        return False
    return surface in policy.get("surfaces", ())


def can_execute_copilot_intent(role: Any, intent: str) -> bool:
    policy = get_role_policy(role)
    if not policy:
        return False
    return intent in policy.get("copilotIntents", ())


def can_run_sandbox_agent(role: Any, agent_id: str) -> bool:
    policy = get_role_policy(role)
    if not policy:
        return False
    return agent_id in policy.get("sandboxAgents", ())


def can_approve_proposals(role: Any) -> bool:
    if is_non_human_actor_role(role):
        return False
    policy = get_role_policy(role)
    return bool(policy and policy.get("canApproveProposals"))


def build_denial_audit_record(
    *,
    service: str,
    surface: str,
    action: str,
    resource: str,
    reason: str,
    actor_id: Optional[str] = None,
    role: Optional[str] = None,
    tenant_id: Optional[str] = None,
    required_permissions: Optional[List[str]] = None,
    status_code: int = 403,
) -> Dict[str, Any]:
    return {
        "event": "rbac.denied",
        "contractVersion": RBAC_CONTRACT_VERSION,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "service": service,
        "surface": surface,
        "actorId": actor_id,
        "role": role,
        "action": action,
        "resource": resource,
        "tenantId": tenant_id,
        "reason": reason,
        "requiredPermissions": list(required_permissions) if required_permissions else [],
        "statusCode": status_code,
    }
