"""
DukaanMitra Agent Development Kit (ADK) — Sandbox Governor & Security Engine
Enforces:
- Financial transaction spending limits
- Prohibits uncontrolled state modifications without merchant authorization
- Intercepts unsafe actions before execution
"""

from typing import Dict, Any, Tuple
from .base_agent import GovernorAlert

class SandboxGovernor:
    """Evaluates proposed agent tool executions against shop security policy."""

    FINANCIAL_TOOLS = frozenset({
        "record_udhaar",
        "record_payment",
        "record_ledger_entry",
        "add_ledger_entry",
        "record_voice_transaction",
        "approve_purchase_order",
    })

    @staticmethod
    def inspect_action(tenant_id: str, tool_name: str, args: Dict[str, Any], max_auto_spend: float = 0.0) -> Tuple[bool, str]:
        # 1. Destructive SQL / Database check (always hard-blocked first)
        query = str(args.get("query", "")).lower()
        if any(w in query for w in ["drop table", "truncate", "delete from", "alter table"]):
            raise GovernorAlert("Arbitrary destructive database modification blocked.", code="UNSAFE_DB_WRITE")

        # 2. Financial check: zero auto-approval — all ledger/financial mutations require super_admin or finance approval
        amount = float(args.get("amount", 0.0))
        if tool_name in SandboxGovernor.FINANCIAL_TOOLS or "amount" in args or amount > 0:
            return (
                False,
                f"Financial mutation (₹{amount:g}) requires mandatory super_admin or finance human approval regardless of amount.",
            )

        # 3. Mass broadcast check
        recipient_count = len(args.get("recipients", []))
        if recipient_count > 100:
            return False, f"Mass broadcast of {recipient_count} recipients requires merchant confirmation."

        return True, "ACTION_APPROVED"
