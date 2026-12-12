"""
DukaanMitra AI Engineering Sandbox - Security Policy & Human Approval Gate
Enforces Deny-by-Default authorization, sensitive keyword guards, and immutable audit logs.
"""

from typing import Dict, Any, FrozenSet, List
from ..schemas import PolicyEvaluationResult
from rbac_contract import (
    ALL_SANDBOX_AGENTS,
    APPROVAL_MANDATED_AGENTS,
    APPROVER_ROLES,
    ROLE_AGENT_ALLOWLIST,
    resolve_role,
)

SENSITIVE_KEYWORDS = [
    "pay", "transfer", "refund", "payout",
    "delete", "drop table", "truncate", "remove all",
    "send whatsapp", "broadcast now", "blast message",
    "change price", "update mrp", "overwrite rate",
    "write stock", "adjust quantity", "zero out",
    "udhaar", "khata", "ledger", "debit", "credit",
]


def evaluate_request(agent: str, question: str, role: str = "client") -> PolicyEvaluationResult:
    """
    Evaluates whether an incoming agent request is safe to execute or requires human approval.
    Follows zero-trust & deny-by-default principles against the canonical five-tier RBAC contract.
    """
    canonical_role = resolve_role(role)
    normalized_agent = (agent or "").strip().lower()

    # 0. Deny-by-default RBAC authorization check
    allowed_agents = ROLE_AGENT_ALLOWLIST.get(canonical_role) if canonical_role else None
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
