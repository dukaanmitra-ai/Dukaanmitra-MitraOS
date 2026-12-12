"""
DukaanMitra AI Engineering Sandbox - In-Process Action Registry & Idempotent Dispatcher
Binds all 18 registered agent tools and action_type values to deterministic Python handlers
or optional n8n webhooks (bounded to <= 10 seconds timeout) with ticket_id idempotency.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Optional, Tuple

from .registry import AGENTS
from ..config import config

MAX_DISPATCH_TIMEOUT_SECONDS = 10.0

ActionHandler = Callable[[str, str, Dict[str, Any]], Dict[str, Any]]


class ActionDispatchError(Exception):
    """Raised when an approved action cannot be dispatched or fails execution."""

    def __init__(self, message: str, *, error_type: str = "dispatch_error"):
        super().__init__(message)
        self.message = message
        self.error_type = error_type


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# 18 Registered Tool Handlers (matching sandbox/agents/registry.py)
# ---------------------------------------------------------------------------

def _handle_query_stock_levels(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "query_stock_levels",
        "tenant_id": tenant_id,
        "skus": payload.get("skus", []),
        "summary": "Stock levels queried for tenant inventory snapshot.",
    }


def _handle_calculate_reorder_point(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "calculate_reorder_point",
        "tenant_id": tenant_id,
        "skus": payload.get("skus", []),
        "summary": "Reorder point calculation executed.",
    }


def _handle_flag_dead_stock(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    skus = payload.get("skus", [])
    return {
        "tool": "flag_dead_stock",
        "tenant_id": tenant_id,
        "flagged_skus": skus,
        "suggested_discount_pct": payload.get("suggested_discount_pct"),
        "summary": f"Flagged {len(skus)} SKU(s) for slow-moving/dead-stock liquidation.",
    }


def _handle_query_supplier_catalog(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "query_supplier_catalog",
        "tenant_id": tenant_id,
        "supplier_id": payload.get("supplier_id"),
        "summary": "Supplier catalog queried.",
    }


def _handle_calculate_margin_spread(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "calculate_margin_spread",
        "tenant_id": tenant_id,
        "summary": "Supplier margin spread calculated.",
    }


def _handle_draft_purchase_order(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    items = payload.get("items", [])
    supplier_id = payload.get("supplier_id", "UNKNOWN_SUPPLIER")
    total_qty = sum(int(i.get("qty", 0)) for i in items if isinstance(i, dict))
    total_value = sum(
        float(i.get("qty", 0)) * float(i.get("price", 0))
        for i in items
        if isinstance(i, dict)
    )
    return {
        "tool": "draft_purchase_order",
        "tenant_id": tenant_id,
        "po_reference": f"PO-{ticket_id}",
        "supplier_id": supplier_id,
        "item_count": len(items),
        "total_qty": total_qty,
        "estimated_value": round(total_value, 2),
        "summary": f"Purchase order PO-{ticket_id} dispatched for supplier {supplier_id}.",
    }


def _handle_simulate_margin_impact(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "simulate_margin_impact",
        "tenant_id": tenant_id,
        "sku": payload.get("sku"),
        "summary": "Margin impact simulation completed.",
    }


def _handle_benchmark_mandi_rates(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "benchmark_mandi_rates",
        "tenant_id": tenant_id,
        "summary": "Mandi wholesale benchmark rates retrieved.",
    }


def _handle_recommend_price_change(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    sku = payload.get("sku", "UNKNOWN_SKU")
    current_mrp = payload.get("current_mrp")
    recommended_mrp = payload.get("recommended_mrp", payload.get("new_price"))
    return {
        "tool": "recommend_price_change",
        "tenant_id": tenant_id,
        "sku": sku,
        "previous_price": current_mrp,
        "applied_price": recommended_mrp,
        "summary": f"Approved price update applied for SKU {sku} ({current_mrp} -> {recommended_mrp}).",
    }


def _handle_segment_repeat_buyers(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "segment_repeat_buyers",
        "tenant_id": tenant_id,
        "summary": "Customer repeat-buyer segmentation completed.",
    }


def _handle_draft_whatsapp_campaign(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    audience = payload.get("target_audience_count", 0)
    offer_code = payload.get("offer_code")
    return {
        "tool": "draft_whatsapp_campaign",
        "tenant_id": tenant_id,
        "campaign_id": f"CMP-{ticket_id}",
        "target_audience_count": audience,
        "offer_code": offer_code,
        "summary": f"Approved WhatsApp campaign CMP-{ticket_id} queued for {audience} customer(s).",
    }


def _handle_create_loyalty_coupon(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    code = payload.get("offer_code", f"MITRA-{ticket_id[-4:].upper()}")
    return {
        "tool": "create_loyalty_coupon",
        "tenant_id": tenant_id,
        "coupon_code": code,
        "discount_pct": payload.get("discount_pct", payload.get("suggested_discount_pct")),
        "summary": f"Loyalty coupon {code} created.",
    }


def _handle_search_catalog_by_intent(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "search_catalog_by_intent",
        "tenant_id": tenant_id,
        "summary": "Catalog search by intent completed.",
    }


def _handle_check_product_availability(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "check_product_availability",
        "tenant_id": tenant_id,
        "summary": "Product availability verified.",
    }


def _handle_estimate_cart_total(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "estimate_cart_total",
        "tenant_id": tenant_id,
        "estimated_total": payload.get("estimated_total", 0),
        "matched_items_count": payload.get("matched_items_count", 0),
        "summary": "Cart total estimation completed.",
    }


def _handle_query_outstanding_receivables(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "query_outstanding_receivables",
        "tenant_id": tenant_id,
        "summary": "Outstanding receivables ledger queried.",
    }


def _handle_calculate_aging_buckets(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "calculate_aging_buckets",
        "tenant_id": tenant_id,
        "summary": "Receivables aging buckets calculated.",
    }


def _handle_generate_courteous_reminder(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    customer = payload.get("customer_name", "Customer")
    outstanding = payload.get("outstanding", 0)
    return {
        "tool": "generate_courteous_reminder",
        "tenant_id": tenant_id,
        "reminder_id": f"REM-{ticket_id}",
        "customer_name": customer,
        "outstanding": outstanding,
        "summary": f"Approved payment reminder REM-{ticket_id} dispatched for {customer}.",
    }


def _handle_approved_manual_action(tenant_id: str, ticket_id: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "tool": "approved_manual_action",
        "tenant_id": tenant_id,
        "ticket_id": ticket_id,
        "agent": payload.get("agent"),
        "summary": f"Human-approved manual action executed for ticket {ticket_id}.",
    }


TOOL_HANDLERS: Dict[str, ActionHandler] = {
    # inventory (3)
    "query_stock_levels": _handle_query_stock_levels,
    "calculate_reorder_point": _handle_calculate_reorder_point,
    "flag_dead_stock": _handle_flag_dead_stock,
    # procurement (3)
    "query_supplier_catalog": _handle_query_supplier_catalog,
    "calculate_margin_spread": _handle_calculate_margin_spread,
    "draft_purchase_order": _handle_draft_purchase_order,
    # pricing (3)
    "simulate_margin_impact": _handle_simulate_margin_impact,
    "benchmark_mandi_rates": _handle_benchmark_mandi_rates,
    "recommend_price_change": _handle_recommend_price_change,
    # marketing (3)
    "segment_repeat_buyers": _handle_segment_repeat_buyers,
    "draft_whatsapp_campaign": _handle_draft_whatsapp_campaign,
    "create_loyalty_coupon": _handle_create_loyalty_coupon,
    # shopping (3)
    "search_catalog_by_intent": _handle_search_catalog_by_intent,
    "check_product_availability": _handle_check_product_availability,
    "estimate_cart_total": _handle_estimate_cart_total,
    # credit_recovery (3)
    "query_outstanding_receivables": _handle_query_outstanding_receivables,
    "calculate_aging_buckets": _handle_calculate_aging_buckets,
    "generate_courteous_reminder": _handle_generate_courteous_reminder,
}

# Map canonical action_type values to registered tool names
ACTION_TYPE_TO_TOOL: Dict[str, str] = {
    "DRAFT_BUNDLE_PROPOSAL": "flag_dead_stock",
    "FLAG_DEAD_STOCK": "flag_dead_stock",
    "ADJUST_STOCK": "flag_dead_stock",
    "WRITE_STOCK": "flag_dead_stock",
    "DRAFT_PURCHASE_ORDER": "draft_purchase_order",
    "CREATE_PURCHASE_ORDER": "draft_purchase_order",
    "RECOMMEND_PRICE_ADJUSTMENT": "recommend_price_change",
    "UPDATE_PRICE": "recommend_price_change",
    "CHANGE_PRICE": "recommend_price_change",
    "PRICE_OVERRIDE": "recommend_price_change",
    "DRAFT_WHATSAPP_CAMPAIGN": "draft_whatsapp_campaign",
    "SEND_WHATSAPP_BROADCAST": "draft_whatsapp_campaign",
    "CREATE_LOYALTY_COUPON": "create_loyalty_coupon",
    "SIMULATED_CART": "estimate_cart_total",
    "DRAFT_PAYMENT_REMINDER": "generate_courteous_reminder",
    "SEND_PAYMENT_REMINDER": "generate_courteous_reminder",
    "UPDATE_LEDGER": "query_outstanding_receivables",
    "LEDGER_ENTRY": "query_outstanding_receivables",
    "RECOMMENDATION_ONLY": "query_stock_levels",
    "GENERAL_ADVICE": "query_stock_levels",
}


def validate_registry_bindings() -> None:
    """Ensures every tool declared in sandbox/agents/registry.py has a bound handler."""
    missing = []
    for agent_id, spec in AGENTS.items():
        for tool_name in spec.get("tools", []):
            if tool_name not in TOOL_HANDLERS:
                missing.append(f"{agent_id}.{tool_name}")
    if missing:
        raise RuntimeError(f"Unbound agent tools in ActionDispatcher: {', '.join(missing)}")


class ActionDispatcher:
    """
    In-process idempotent action dispatcher supporting Python tool handlers and
    optional n8n webhook delivery with strict timeout enforcement (<= 10s).
    """

    def __init__(
        self,
        *,
        tool_handlers: Optional[Dict[str, ActionHandler]] = None,
        action_type_map: Optional[Dict[str, str]] = None,
        n8n_base_url: Optional[str] = None,
        timeout_seconds: Optional[float] = None,
    ):
        self._tool_handlers = dict(tool_handlers or TOOL_HANDLERS)
        self._action_type_map = dict(action_type_map or ACTION_TYPE_TO_TOOL)
        self._n8n_base_url = n8n_base_url
        self._timeout_seconds = timeout_seconds
        self._lock = threading.Lock()
        self._dispatched_tickets: Dict[str, Dict[str, Any]] = {}

    def _get_timeout(self) -> float:
        raw = self._timeout_seconds
        if raw is None:
            env_val = os.getenv("DISPATCH_TIMEOUT_SECONDS")
            raw = float(env_val) if env_val else float(config.DISPATCH_TIMEOUT_SECONDS)
        return max(0.1, min(float(raw), MAX_DISPATCH_TIMEOUT_SECONDS))

    def _resolve_webhook_url(self, action_type: str, tool_name: Optional[str]) -> Optional[str]:
        raw_map = os.getenv("N8N_WEBHOOK_URLS") or config.N8N_WEBHOOK_URLS
        if raw_map:
            try:
                parsed = json.loads(raw_map)
                if isinstance(parsed, dict):
                    if action_type in parsed and parsed[action_type]:
                        return str(parsed[action_type])
                    if tool_name and tool_name in parsed and parsed[tool_name]:
                        return str(parsed[tool_name])
            except json.JSONDecodeError:
                pass

        base = self._n8n_base_url if self._n8n_base_url is not None else (
            os.getenv("N8N_WEBHOOK_BASE_URL") or config.N8N_WEBHOOK_BASE_URL
        )
        base = (base or "").strip().rstrip("/")
        if base and tool_name:
            return f"{base}/{tool_name}"
        return None

    def _resolve_handler(
        self,
        action_proposed: str,
        ticket_payload: Dict[str, Any],
    ) -> Tuple[str, Optional[str], Optional[ActionHandler]]:
        recommendation = ticket_payload.get("recommendation")
        if isinstance(recommendation, dict) and recommendation.get("action_type"):
            action_type = str(recommendation["action_type"]).strip()
        else:
            action_type = (action_proposed or "").strip()

        normalized_upper = action_type.upper()
        normalized_lower = action_type.lower()

        if normalized_lower in self._tool_handlers:
            return action_type, normalized_lower, self._tool_handlers[normalized_lower]

        mapped_tool = self._action_type_map.get(normalized_upper)
        if mapped_tool and mapped_tool in self._tool_handlers:
            return normalized_upper, mapped_tool, self._tool_handlers[mapped_tool]

        # Pre-generation keyword-blocked tickets have no model recommendation yet;
        # execute via explicit human-approved manual action handler.
        if not isinstance(recommendation, dict):
            return "APPROVED_MANUAL_ACTION", "approved_manual_action", _handle_approved_manual_action

        return action_type, None, None

    def _dispatch_webhook(
        self,
        *,
        webhook_url: str,
        ticket_id: str,
        tenant_id: str,
        action_type: str,
        tool_name: str,
        structured_payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        timeout = self._get_timeout()
        body = {
            "idempotency_key": ticket_id,
            "ticket_id": ticket_id,
            "tenant_id": tenant_id,
            "action_type": action_type,
            "tool": tool_name,
            "payload": structured_payload,
        }
        raw_body = json.dumps(body, ensure_ascii=False, default=str).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Idempotency-Key": ticket_id,
            "X-Tenant-Id": tenant_id,
        }

        webhook_secret = (
            os.getenv("N8N_WEBHOOK_SECRET") or config.N8N_WEBHOOK_SECRET or ""
        ).strip()
        if webhook_secret:
            ts = str(int(time.time()))
            sig = hmac.new(
                webhook_secret.encode("utf-8"),
                f"{ts}.".encode("utf-8") + raw_body,
                hashlib.sha256,
            ).hexdigest()
            headers["X-DukaanMitra-Signature"] = f"sha256={sig}"
            headers["X-DukaanMitra-Timestamp"] = ts
        elif config.is_production():
            raise ActionDispatchError(
                "N8N_WEBHOOK_SECRET is required for signed n8n webhook dispatch in production.",
                error_type="webhook_signing_secret_missing",
            )

        req = urllib.request.Request(
            webhook_url,
            data=raw_body,
            headers=headers,
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                http_status = getattr(resp, "status", 200)
                try:
                    parsed = json.loads(raw) if raw.strip() else {}
                except json.JSONDecodeError:
                    parsed = {"raw_response": raw[:300]}
                return {
                    "webhook_url": webhook_url,
                    "http_status": http_status,
                    "response": parsed,
                }
        except (TimeoutError, OSError) as e:
            if isinstance(e, urllib.error.HTTPError):
                raise ActionDispatchError(
                    f"n8n webhook returned HTTP {e.code} for action '{action_type}': {e}",
                    error_type="webhook_http_error",
                ) from e
            raise ActionDispatchError(
                f"n8n webhook timed out or unreachable after <= {timeout:.1f}s: {e}",
                error_type="webhook_timeout",
            ) from e
        except Exception as e:
            raise ActionDispatchError(
                f"n8n webhook dispatch failed: {e}",
                error_type="webhook_error",
            ) from e

    def dispatch(
        self,
        *,
        ticket_id: str,
        tenant_id: str,
        action_proposed: str,
        ticket_payload: Optional[Dict[str, Any]] = None,
    ) -> Tuple[str, Dict[str, Any]]:
        """
        Synchronously dispatches an approved ticket payload using ticket_id as idempotency key.
        Returns (dispatch_status, dispatch_summary) where dispatch_status is
        'DISPATCHED' or 'DISPATCH_FAILED'. Never dispatches the same ticket_id twice.
        """
        with self._lock:
            if ticket_id in self._dispatched_tickets:
                cached = self._dispatched_tickets[ticket_id]
                return cached["dispatch_status"], dict(cached)

        payload_dict = ticket_payload if isinstance(ticket_payload, dict) else {}
        recommendation = payload_dict.get("recommendation")
        structured_payload = (
            recommendation.get("structured_payload", {})
            if isinstance(recommendation, dict) and isinstance(recommendation.get("structured_payload"), dict)
            else payload_dict
        )

        action_type, tool_name, handler = self._resolve_handler(action_proposed, payload_dict)
        executed_at = _utc_now()

        if handler is None or tool_name is None:
            summary = {
                "ticket_id": ticket_id,
                "idempotency_key": ticket_id,
                "action_type": action_type,
                "tool": None,
                "mode": "in_process",
                "dispatch_status": "DISPATCH_FAILED",
                "error": f"No registered handler for action_type '{action_type}'.",
                "executed_at": executed_at,
            }
            with self._lock:
                self._dispatched_tickets[ticket_id] = summary
            return "DISPATCH_FAILED", summary

        webhook_url = self._resolve_webhook_url(action_type, tool_name)

        try:
            if webhook_url:
                output = self._dispatch_webhook(
                    webhook_url=webhook_url,
                    ticket_id=ticket_id,
                    tenant_id=tenant_id,
                    action_type=action_type,
                    tool_name=tool_name,
                    structured_payload=structured_payload,
                )
                mode = "n8n_webhook"
            else:
                output = handler(tenant_id, ticket_id, structured_payload)
                mode = "in_process"

            summary = {
                "ticket_id": ticket_id,
                "idempotency_key": ticket_id,
                "action_type": action_type,
                "tool": tool_name,
                "mode": mode,
                "dispatch_status": "DISPATCHED",
                "output": output,
                "executed_at": executed_at,
            }
            with self._lock:
                self._dispatched_tickets[ticket_id] = summary
            return "DISPATCHED", summary
        except ActionDispatchError as ade:
            summary = {
                "ticket_id": ticket_id,
                "idempotency_key": ticket_id,
                "action_type": action_type,
                "tool": tool_name,
                "mode": "n8n_webhook" if webhook_url else "in_process",
                "dispatch_status": "DISPATCH_FAILED",
                "error_type": ade.error_type,
                "error": ade.message,
                "executed_at": executed_at,
            }
            with self._lock:
                self._dispatched_tickets[ticket_id] = summary
            return "DISPATCH_FAILED", summary
        except Exception as e:
            summary = {
                "ticket_id": ticket_id,
                "idempotency_key": ticket_id,
                "action_type": action_type,
                "tool": tool_name,
                "mode": "n8n_webhook" if webhook_url else "in_process",
                "dispatch_status": "DISPATCH_FAILED",
                "error_type": "handler_exception",
                "error": f"Handler '{tool_name}' failed: {e}",
                "executed_at": executed_at,
            }
            with self._lock:
                self._dispatched_tickets[ticket_id] = summary
            return "DISPATCH_FAILED", summary


validate_registry_bindings()
dispatcher = ActionDispatcher()
