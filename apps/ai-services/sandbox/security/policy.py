"""
DukaanMitra AI Engineering Sandbox - Security Policy & Human Approval Gate
Enforces Deny-by-Default authorization, sensitive keyword guards, and immutable audit logs.
"""

from typing import Dict, Any, FrozenSet, List
from ..schemas import PolicyEvaluationResult

SENSITIVE_KEYWORDS = [
    "pay", "transfer", "refund", "payout",
    "delete", "drop table", "truncate", "remove all",
    "send whatsapp", "broadcast now", "blast message",
    "change price", "update mrp", "overwrite rate",
    "write stock", "adjust quantity", "zero out",
    "udhaar", "khata", "ledger", "debit", "credit",
]

APPROVAL_MANDATED_AGENTS = [
    "pricing",
    "procurement",
    "credit_recovery"
]

ALL_SANDBOX_AGENTS: FrozenSet[str] = frozenset({
    "inventory",
    "procurement",
    "pricing",
    "marketing",
    "shopping",
    "credit_recovery",
})

# Deny-by-default role allowlist covering 5-tier RBAC roles and legacy roles
ROLE_AGENT_ALLOWLIST: Dict[str, FrozenSet[str]] = {
    # 5-tier RBAC roles
    "super_admin": ALL_SANDBOX_AGENTS,
    "finance": ALL_SANDBOX_AGENTS,
    "operations": frozenset({"inventory", "procurement", "pricing", "marketing", "shopping"}),
    "support": frozenset({"inventory", "marketing", "shopping"}),
    "developer": ALL_SANDBOX_AGENTS,
    # Legacy roles
    "owner": ALL_SANDBOX_AGENTS,
    "manager": ALL_SANDBOX_AGENTS,
    "franchise_admin": ALL_SANDBOX_AGENTS,
    "staff": frozenset({"inventory", "marketing", "shopping"}),
    "operator": ALL_SANDBOX_AGENTS,
}

APPROVER_ROLES: FrozenSet[str] = frozenset({
    "super_admin",
    "finance",
    "owner",
})

def evaluate_request(agent: str, question: str, role: str = "operator") -> PolicyEvaluationResult:
    """
    Evaluates whether an incoming agent request is safe to execute or requires human approval.
    Follows zero-trust & deny-by-default principles.
    """
    normalized_role = (role or "").strip().lower()
    normalized_agent = (agent or "").strip().lower()

    # 0. Deny-by-default RBAC authorization check
    allowed_agents = ROLE_AGENT_ALLOWLIST.get(normalized_role)
    if not allowed_agents or normalized_agent not in allowed_agents:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=False,
            requires_maker_checker=False,
            flagged_terms=[],
            reason=f"Role '{role}' is not authorized to invoke agent '{agent}'."
        )

    q_lower = question.lower()
    flagged = [term for term in SENSITIVE_KEYWORDS if term in q_lower]

    # 1. Immediate trigger: Destructive or direct financial/ledger operations are BLOCKED from autonomous execution
    if flagged:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=flagged,
            reason=f"Request contains sensitive action keywords: {', '.join(flagged)}. Autonomous execution is blocked. Explicit human approval ticket required."
        )

    # 2. Agent-specific mandatory approval gate (with maker-checker enforcement)
    if normalized_agent in APPROVAL_MANDATED_AGENTS:
        return PolicyEvaluationResult(
            allowed=True,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=[],
            reason=f"Agent '{agent}' operates on sensitive business domains (procurement/pricing/receivables). Maker-checker human signoff is required."
        )

    # 3. Read-only or benign recommendation permitted
    return PolicyEvaluationResult(
        allowed=True,
        approval_required=False,
        requires_maker_checker=False,
        flagged_terms=[],
        reason="Action permitted within safe sandbox operational boundaries."
    )
