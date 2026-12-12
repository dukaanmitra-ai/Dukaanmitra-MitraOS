"""
DukaanMitra AI Engineering Sandbox - Security Policy & Human Approval Gate
Enforces Deny-by-Default authorization, sensitive keyword guards, and immutable audit logs.
"""

import json
from pathlib import Path
from typing import Dict, Any, FrozenSet, List, Optional, Tuple
from ..schemas import PolicyEvaluationResult
from ..config import config

_CONTRACT_PATH = Path(__file__).resolve().parents[4] / "contracts" / "rbac-contract.v1.json"
with _CONTRACT_PATH.open("r", encoding="utf-8") as _contract_file:
    RBAC_CONTRACT: Dict[str, Any] = json.load(_contract_file)

CANONICAL_ROLES: FrozenSet[str] = frozenset(RBAC_CONTRACT["canonicalRoles"])
LEGACY_ROLE_MIGRATION_MAP: Dict[str, str] = dict(RBAC_CONTRACT["legacyRoleMigrationMap"])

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

# Canonical 5-tier RBAC agent allowlist loaded from contracts/rbac-contract.v1.json
_CANONICAL_AGENT_ALLOWLIST: Dict[str, FrozenSet[str]] = {
    role_name: frozenset(agents)
    for role_name, agents in RBAC_CONTRACT["services"]["mitraOsSandbox"]["agents"].items()
}

# Expose resolved allowlist for canonical 5-tier roles and explicit legacy migration roles
ROLE_AGENT_ALLOWLIST: Dict[str, FrozenSet[str]] = {
    **_CANONICAL_AGENT_ALLOWLIST,
    **{
        legacy_role: _CANONICAL_AGENT_ALLOWLIST[canonical_role]
        for legacy_role, canonical_role in LEGACY_ROLE_MIGRATION_MAP.items()
        if canonical_role in _CANONICAL_AGENT_ALLOWLIST
    },
}

_CANONICAL_APPROVER_ROLES: FrozenSet[str] = frozenset(
    RBAC_CONTRACT["services"]["mitraOsSandbox"]["approverRoles"]
)

APPROVER_ROLES: FrozenSet[str] = frozenset(
    set(_CANONICAL_APPROVER_ROLES)
    | {
        legacy_role
        for legacy_role, canonical_role in LEGACY_ROLE_MIGRATION_MAP.items()
        if canonical_role in _CANONICAL_APPROVER_ROLES
    }
)


def resolve_canonical_role(role: Optional[str]) -> Optional[str]:
    """Resolves a canonical or legacy role name to one of the five canonical tiers, or None."""
    normalized = (role or "").strip().lower()
    if not normalized:
        return None
    if normalized in CANONICAL_ROLES:
        return normalized
    mapped = LEGACY_ROLE_MIGRATION_MAP.get(normalized)
    if mapped in CANONICAL_ROLES:
        return mapped
    return None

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


# ---------------------------------------------------------------------------
# Post-Generation Action Policy Evaluation (Risk Tiers, Limits & Schema)
# ---------------------------------------------------------------------------

# Risk tier for each of the 18 tools declared in sandbox/agents/registry.py
TOOL_RISK_TIERS: Dict[str, str] = {
    # inventory
    "query_stock_levels": "LOW",
    "calculate_reorder_point": "LOW",
    "flag_dead_stock": "MEDIUM",
    # procurement
    "query_supplier_catalog": "LOW",
    "calculate_margin_spread": "LOW",
    "draft_purchase_order": "HIGH",
    # pricing
    "simulate_margin_impact": "LOW",
    "benchmark_mandi_rates": "LOW",
    "recommend_price_change": "HIGH",
    # marketing
    "segment_repeat_buyers": "LOW",
    "draft_whatsapp_campaign": "MEDIUM",
    "create_loyalty_coupon": "HIGH",
    # shopping
    "search_catalog_by_intent": "LOW",
    "check_product_availability": "LOW",
    "estimate_cart_total": "LOW",
    # credit_recovery
    "query_outstanding_receivables": "LOW",
    "calculate_aging_buckets": "LOW",
    "generate_courteous_reminder": "HIGH",
}

# Canonical action_type -> policy metadata:
#   risk_tier: LOW (read-only/draft), MEDIUM (mutating/external), HIGH (financial/price/ledger)
#   tool: mapped tool name from registry
#   required_fields: required keys in structured_payload (empty tuple if none)
#   is_simulation: True if numeric totals are purely illustrative (e.g. cart estimate)
ACTION_POLICY_REGISTRY: Dict[str, Dict[str, Any]] = {
    "RECOMMENDATION_ONLY": {
        "risk_tier": "LOW",
        "tool": "query_stock_levels",
        "required_fields": (),
        "is_simulation": True,
    },
    "GENERAL_ADVICE": {
        "risk_tier": "LOW",
        "tool": "query_stock_levels",
        "required_fields": (),
        "is_simulation": True,
    },
    "SIMULATED_CART": {
        "risk_tier": "LOW",
        "tool": "estimate_cart_total",
        "required_fields": (),
        "is_simulation": True,
    },
    "DRAFT_BUNDLE_PROPOSAL": {
        "risk_tier": "LOW",
        "tool": "flag_dead_stock",
        "required_fields": ("skus",),
        "is_simulation": True,
    },
    "FLAG_DEAD_STOCK": {
        "risk_tier": "MEDIUM",
        "tool": "flag_dead_stock",
        "required_fields": ("skus",),
        "is_simulation": False,
    },
    "ADJUST_STOCK": {
        "risk_tier": "HIGH",
        "tool": "flag_dead_stock",
        "required_fields": (),
        "is_simulation": False,
    },
    "WRITE_STOCK": {
        "risk_tier": "HIGH",
        "tool": "flag_dead_stock",
        "required_fields": (),
        "is_simulation": False,
    },
    "DRAFT_PURCHASE_ORDER": {
        "risk_tier": "HIGH",
        "tool": "draft_purchase_order",
        "required_fields": ("supplier_id", "items"),
        "is_simulation": False,
    },
    "CREATE_PURCHASE_ORDER": {
        "risk_tier": "HIGH",
        "tool": "draft_purchase_order",
        "required_fields": ("supplier_id", "items"),
        "is_simulation": False,
    },
    "RECOMMEND_PRICE_ADJUSTMENT": {
        "risk_tier": "HIGH",
        "tool": "recommend_price_change",
        "required_fields": ("sku",),
        "is_simulation": False,
    },
    "UPDATE_PRICE": {
        "risk_tier": "HIGH",
        "tool": "recommend_price_change",
        "required_fields": ("sku",),
        "is_simulation": False,
    },
    "CHANGE_PRICE": {
        "risk_tier": "HIGH",
        "tool": "recommend_price_change",
        "required_fields": ("sku",),
        "is_simulation": False,
    },
    "PRICE_OVERRIDE": {
        "risk_tier": "HIGH",
        "tool": "recommend_price_change",
        "required_fields": ("sku",),
        "is_simulation": False,
    },
    "DRAFT_WHATSAPP_CAMPAIGN": {
        "risk_tier": "MEDIUM",
        "tool": "draft_whatsapp_campaign",
        "required_fields": ("target_audience_count",),
        "is_simulation": False,
    },
    "SEND_WHATSAPP_BROADCAST": {
        "risk_tier": "HIGH",
        "tool": "draft_whatsapp_campaign",
        "required_fields": (),
        "is_simulation": False,
    },
    "CREATE_LOYALTY_COUPON": {
        "risk_tier": "HIGH",
        "tool": "create_loyalty_coupon",
        "required_fields": (),
        "is_simulation": False,
    },
    "DRAFT_PAYMENT_REMINDER": {
        "risk_tier": "HIGH",
        "tool": "generate_courteous_reminder",
        "required_fields": ("customer_name",),
        "is_simulation": False,
    },
    "SEND_PAYMENT_REMINDER": {
        "risk_tier": "HIGH",
        "tool": "generate_courteous_reminder",
        "required_fields": ("customer_name",),
        "is_simulation": False,
    },
    "UPDATE_LEDGER": {
        "risk_tier": "HIGH",
        "tool": "query_outstanding_receivables",
        "required_fields": (),
        "is_simulation": False,
    },
    "LEDGER_ENTRY": {
        "risk_tier": "HIGH",
        "tool": "query_outstanding_receivables",
        "required_fields": (),
        "is_simulation": False,
    },
    "EXECUTE_PAYMENT": {
        "risk_tier": "HIGH",
        "tool": "generate_courteous_reminder",
        "required_fields": (),
        "is_simulation": False,
    },
}

FINANCIAL_AMOUNT_KEYS: FrozenSet[str] = frozenset({
    "amount",
    "total_amount",
    "spend",
    "order_value",
    "estimated_cost",
    "payout",
    "refund_amount",
    "debit",
    "credit",
    "transfer_amount",
    "outstanding",
})


def _extract_financial_exposure(payload: Dict[str, Any]) -> Tuple[float, List[str]]:
    """Extracts maximum financial exposure from structured_payload fields."""
    exposure = 0.0
    flagged: List[str] = []

    for key, val in payload.items():
        if key.lower() in FINANCIAL_AMOUNT_KEYS and isinstance(val, (int, float)) and not isinstance(val, bool):
            if float(val) > 0:
                exposure = max(exposure, float(val))
                flagged.append(f"financial:{key}={val}")

    items = payload.get("items")
    if isinstance(items, list):
        items_total = 0.0
        for item in items:
            if isinstance(item, dict):
                qty = item.get("qty", item.get("quantity", 0))
                price = item.get("price", item.get("unit_price", 0))
                if isinstance(qty, (int, float)) and isinstance(price, (int, float)):
                    items_total += max(0.0, float(qty) * float(price))
        if items_total > 0:
            exposure = max(exposure, items_total)
            flagged.append(f"financial:items_total={round(items_total, 2)}")

    return exposure, flagged


def evaluate_action_policy(
    agent: str,
    action_type: str,
    structured_payload: Any,
    *,
    role: str = "operator",
    max_unapproved_spending: Optional[float] = None,
) -> PolicyEvaluationResult:
    """
    Post-generation policy evaluator inspecting model output `action_type`,
    tool risk tier, financial spending limits, and `structured_payload` schema.
    Follows fail-closed / deny-by-default semantics so mutating, financial,
    invalid-schema, or unrecognized outputs require maker-checker approval
    regardless of input phrasing.
    """
    normalized_role = (role or "").strip().lower()
    normalized_agent = (agent or "").strip().lower()
    allowed_agents = ROLE_AGENT_ALLOWLIST.get(normalized_role)
    if not allowed_agents or normalized_agent not in allowed_agents:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=False,
            requires_maker_checker=False,
            flagged_terms=[],
            reason=f"Role '{role}' is not authorized to execute output for agent '{agent}'.",
        )

    # 1. Validate structured_payload is a dict
    if not isinstance(structured_payload, dict):
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=["invalid_payload_schema"],
            reason="Post-generation policy gate: structured_payload must be a JSON object. Maker-checker approval required.",
        )

    normalized_action = (action_type or "").strip().upper()
    if not normalized_action:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=["missing_action_type"],
            reason="Post-generation policy gate: model output is missing action_type. Maker-checker approval required.",
        )

    # 2. Check action_type against known registry (or direct tool name)
    policy_entry = ACTION_POLICY_REGISTRY.get(normalized_action)
    if policy_entry is None:
        tool_lower = normalized_action.lower()
        if tool_lower in TOOL_RISK_TIERS:
            policy_entry = {
                "risk_tier": TOOL_RISK_TIERS[tool_lower],
                "tool": tool_lower,
                "required_fields": (),
                "is_simulation": TOOL_RISK_TIERS[tool_lower] == "LOW",
            }
        else:
            return PolicyEvaluationResult(
                allowed=False,
                approval_required=True,
                requires_maker_checker=True,
                flagged_terms=[f"unknown_action:{normalized_action}"],
                reason=(
                    f"Post-generation policy gate: unrecognized action_type '{normalized_action}'. "
                    "Autonomous execution blocked; maker-checker approval required."
                ),
            )

    # 3. Validate required structured_payload schema fields
    missing_fields = [
        f for f in policy_entry.get("required_fields", ())
        if f not in structured_payload or structured_payload.get(f) in (None, "", [])
    ]
    if missing_fields:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=[f"schema_missing:{f}" for f in missing_fields],
            reason=(
                f"Post-generation policy gate: action '{normalized_action}' failed payload schema validation "
                f"(missing {', '.join(missing_fields)}). Maker-checker approval required."
            ),
        )

    # 4. Evaluate financial spending limits against MAX_UNAPPROVED_SPENDING
    spend_limit = (
        float(max_unapproved_spending)
        if max_unapproved_spending is not None
        else float(config.MAX_UNAPPROVED_SPENDING)
    )
    exposure, fin_flags = _extract_financial_exposure(structured_payload)
    if exposure > spend_limit:
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=fin_flags + [f"action:{normalized_action}"],
            reason=(
                f"Post-generation policy gate: action '{normalized_action}' carries financial exposure "
                f"({exposure:.2f}) exceeding MAX_UNAPPROVED_SPENDING ({spend_limit:.2f}). "
                "Maker-checker approval required."
            ),
        )

    # 5. Evaluate tool/action risk tier
    risk_tier = policy_entry["risk_tier"]
    if risk_tier in ("MEDIUM", "HIGH"):
        return PolicyEvaluationResult(
            allowed=False,
            approval_required=True,
            requires_maker_checker=True,
            flagged_terms=[f"risk_tier:{risk_tier}", f"action:{normalized_action}"],
            reason=(
                f"Post-generation policy gate: action '{normalized_action}' is classified as "
                f"{risk_tier}-risk mutating/external operation. Autonomous execution overridden; "
                "maker-checker approval required."
            ),
        )

    # 6. LOW-risk read-only/simulation output permitted
    return PolicyEvaluationResult(
        allowed=True,
        approval_required=False,
        requires_maker_checker=False,
        flagged_terms=[],
        reason=f"Post-generation policy passed: '{normalized_action}' is a safe LOW-risk action.",
    )
