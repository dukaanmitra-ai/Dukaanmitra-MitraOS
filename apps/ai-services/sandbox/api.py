"""
DukaanMitra AI Engineering Sandbox - Fast-API Router
Exposes the controlled 7-step Agent Execution Lifecycle and Policy Gates.
"""

import json
import os
import sqlite3
import uuid
from typing import Any, Dict, Optional
from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from superintelligence import (
    AuthContext,
    SecurityPolicyException,
    verify_shop_membership,
    verify_token,
)
from .schemas import (
    AgentRecommendation,
    AgentRunRequest,
    AgentRunResponse,
    ApprovalDecisionRequest,
    ApprovalDecisionResponse,
    ApprovalListResponse,
    ApprovalTicketItem,
    AuditEventItem,
    AuditEventListResponse,
    EvidenceItem,
    HealthStatus,
    PolicyEvaluationResult,
)
from .config import config
from .agents.registry import AGENTS, list_registered_agents
from .agents.dispatcher import dispatcher as action_dispatcher
from .security.policy import APPROVER_ROLES, evaluate_action_policy, evaluate_request
from .providers.base import ModelProviderError
from .providers.factory import get_model
from . import store

router = APIRouter()


def get_sandbox_auth(authorization: Optional[str] = Header(default=None)) -> AuthContext:
    """Verifies Bearer token and shop membership for authenticated sandbox routes."""
    conn = store.get_connection()
    try:
        auth_ctx = verify_token(conn, authorization)
        verify_shop_membership(conn, auth_ctx, None)
        return auth_ctx
    except SecurityPolicyException as spe:
        raise HTTPException(status_code=spe.code, detail=spe.message)
    finally:
        conn.close()


@router.get("/health", response_model=HealthStatus)
def sandbox_health():
    """Returns sandbox runtime environment health and active provider."""
    return HealthStatus(
        status="ok",
        execution_mode=config.EXECUTION_MODE,
        provider=config.MODEL_PROVIDER,
        registered_agents=list_registered_agents()
    )


@router.get("/v1/agents/list")
def list_agents():
    """Returns all registered agents, capabilities, and permission constraints."""
    return {
        "execution_mode": config.EXECUTION_MODE,
        "count": len(AGENTS),
        "agents": AGENTS
    }


@router.post("/v1/agents/run", response_model=AgentRunResponse)
def run_agent(req: AgentRunRequest, auth_ctx: AuthContext = Depends(get_sandbox_auth)):
    """
    Executes the controlled 7-step Agent Execution Lifecycle:
    1. Authenticate & validate tenant context
    2. Retrieve evidence (sandbox snapshot)
    3. Generate recommendation via Model Provider (Mock / Ollama / Vertex)
    4. Validate security policy
    5. Evaluate approval gate (maker-checker requirement)
    6. Simulate sandbox action
    7. Generate immutable audit record
    """
    conn = store.get_connection()
    try:
        try:
            tenant_id = verify_shop_membership(conn, auth_ctx, req.tenant_id)
        except SecurityPolicyException as spe:
            raise HTTPException(status_code=spe.code, detail=spe.message)

        user_id = auth_ctx.user_id
        role = auth_ctx.role

        run_id = f"run_{uuid.uuid4().hex[:12]}"
        agent_id = req.agent.lower()

        if agent_id not in AGENTS:
            raise HTTPException(
                status_code=400,
                detail=f"Unknown agent '{req.agent}'. Available: {list_registered_agents()}"
            )

        # 1 & 2. Retrieve Evidence & Context
        evidence = [
            {"source": "local_pos_snapshot", "key": "query", "value": req.question, "confidence": 1.0},
            {"source": "tenant_context", "key": "tenant_id", "value": tenant_id, "confidence": 1.0},
        ]

        # 3. Security Policy Evaluation (with authenticated caller role)
        policy_result = evaluate_request(agent_id, req.question, role=role)

        # 4. Check whether action is rejected or blocked pending approval
        if not policy_result.allowed:
            approval_ticket = f"ticket_{uuid.uuid4().hex[:8]}" if policy_result.approval_required else None
            status_str = "APPROVAL_REQUIRED" if policy_result.approval_required else "REJECTED"
            audit_logged = False
            try:
                store.init_sandbox_db(conn)
                if approval_ticket:
                    store.create_approval_ticket(
                        conn,
                        ticket_id=approval_ticket,
                        tenant_id=tenant_id,
                        run_id=run_id,
                        requested_by_agent=agent_id,
                        requested_by_user=user_id,
                        action_proposed=req.question,
                        payload={
                            "agent": agent_id,
                            "question": req.question,
                            "role": role,
                            "policy": policy_result.model_dump(),
                        },
                    )
                store.record_audit_event(
                    conn,
                    tenant_id=tenant_id,
                    run_id=run_id,
                    actor_id=user_id,
                    actor_type="human",
                    event_type="sandbox.agent.run",
                    action=f"agent.{agent_id}",
                    status=status_str,
                    payload={
                        "agent": agent_id,
                        "role": role,
                        "question": req.question,
                        "approval_ticket_id": approval_ticket,
                    },
                    reasoning=[policy_result.reason],
                )
                conn.commit()
                audit_logged = True
            except sqlite3.Error:
                conn.rollback()
                raise HTTPException(
                    status_code=500,
                    detail="Failed to persist sandbox audit or approval record",
                )

            return AgentRunResponse(
                run_id=run_id,
                agent=agent_id,
                tenant_id=tenant_id,
                status=status_str,
                policy=policy_result,
                approval_ticket_id=approval_ticket,
                simulated_action_taken=False,
                audit_logged=audit_logged,
            )

        # 5. Generate Recommendation via Model Provider (fail-closed on provider errors)
        try:
            model = get_model()
            raw_rec = model.generate_recommendation(agent_id, req.question, evidence, req.context or {})
            recommendation = AgentRecommendation(
                agent=agent_id,
                summary=raw_rec.get("summary", ""),
                recommendation=raw_rec.get("recommendation", ""),
                action_type=raw_rec.get("action_type", "RECOMMENDATION_ONLY"),
                structured_payload=raw_rec.get("structured_payload", {}),
                evidence=[EvidenceItem(**e) for e in raw_rec.get("evidence", [])],
                confidence_score=raw_rec.get("confidence_score", 0.95),
            )
        except ModelProviderError as mpe:
            try:
                store.init_sandbox_db(conn)
                store.record_audit_event(
                    conn,
                    tenant_id=tenant_id,
                    run_id=run_id,
                    actor_id=user_id,
                    actor_type="human",
                    event_type="sandbox.agent.run",
                    action=f"agent.{agent_id}",
                    status="FAILED",
                    payload={
                        "agent": agent_id,
                        "role": role,
                        "question": req.question,
                        "provider": mpe.provider,
                        "error": mpe.message,
                    },
                    reasoning=[mpe.message],
                )
                conn.commit()
            except sqlite3.Error:
                conn.rollback()
            raise HTTPException(
                status_code=mpe.status_code,
                detail=f"Model provider '{mpe.provider}' error: {mpe.message}",
            )

        # 5b. Post-Generation Action Policy Evaluation (inspects action_type, risk tier, limits & schema)
        post_policy = evaluate_action_policy(
            agent_id,
            recommendation.action_type,
            recommendation.structured_payload,
            role=role,
        )
        if not post_policy.allowed or post_policy.approval_required:
            combined_flagged = list(dict.fromkeys(policy_result.flagged_terms + post_policy.flagged_terms))
            combined_reason = (
                post_policy.reason
                if not policy_result.approval_required
                else f"{policy_result.reason} | {post_policy.reason}"
            )
            policy_result = PolicyEvaluationResult(
                allowed=post_policy.allowed,
                approval_required=policy_result.approval_required or post_policy.approval_required,
                requires_maker_checker=policy_result.requires_maker_checker or post_policy.requires_maker_checker,
                flagged_terms=combined_flagged,
                reason=combined_reason,
            )

        # 6 & 7. Execution status, approval ticket persistence, and immutable audit record
        is_approval_needed = policy_result.approval_required
        status_str = "APPROVAL_REQUIRED" if is_approval_needed else "COMPLETED"
        execution_status = "PENDING_APPROVAL" if is_approval_needed else "RECOMMENDATION_ONLY"
        approval_ticket = f"ticket_{uuid.uuid4().hex[:8]}" if is_approval_needed else None
        audit_logged = False

        try:
            store.init_sandbox_db(conn)
            if approval_ticket:
                store.create_approval_ticket(
                    conn,
                    ticket_id=approval_ticket,
                    tenant_id=tenant_id,
                    run_id=run_id,
                    requested_by_agent=agent_id,
                    requested_by_user=user_id,
                    action_proposed=recommendation.action_type,
                    payload={
                        "agent": agent_id,
                        "question": req.question,
                        "role": role,
                        "recommendation": recommendation.model_dump(),
                        "policy": policy_result.model_dump(),
                    },
                )
            store.record_audit_event(
                conn,
                tenant_id=tenant_id,
                run_id=run_id,
                actor_id=user_id,
                actor_type="human",
                event_type="sandbox.agent.run",
                action=f"agent.{agent_id}",
                status=status_str,
                payload={
                    "agent": agent_id,
                    "role": role,
                    "question": req.question,
                    "action_type": recommendation.action_type,
                    "approval_ticket_id": approval_ticket,
                },
                reasoning=[policy_result.reason],
            )
            conn.commit()
            audit_logged = True
        except sqlite3.Error:
            conn.rollback()
            raise HTTPException(
                status_code=500,
                detail="Failed to persist sandbox audit or approval record",
            )

        return AgentRunResponse(
            run_id=run_id,
            agent=agent_id,
            tenant_id=tenant_id,
            status=status_str,
            policy=policy_result,
            recommendation=recommendation,
            approval_ticket_id=approval_ticket,
            simulated_action_taken=False,
            execution_status=execution_status,
            audit_logged=audit_logged,
        )
    finally:
        conn.close()


@router.post("/v1/agents/approvals/{ticket_id}/decision", response_model=ApprovalDecisionResponse)
def decide_approval_ticket(
    ticket_id: str,
    req: ApprovalDecisionRequest,
    auth_ctx: AuthContext = Depends(get_sandbox_auth),
):
    """
    Records a maker-checker approval or rejection decision for a persisted sandbox approval ticket.
    Restricted to super_admin, finance, and owner roles; rejects self-approval and duplicate decisions.
    """
    caller_role = (auth_ctx.role or "").strip().lower()
    if caller_role not in APPROVER_ROLES:
        raise HTTPException(
            status_code=403,
            detail=f"Role '{auth_ctx.role}' is not authorized to decide approval tickets. Required: {sorted(APPROVER_ROLES)}",
        )

    normalized_decision = (req.decision or "").strip().upper()
    if normalized_decision in ("APPROVE", "APPROVED"):
        final_status = "APPROVED"
    elif normalized_decision in ("REJECT", "REJECTED"):
        final_status = "REJECTED"
    else:
        raise HTTPException(
            status_code=400,
            detail="Invalid decision. Must be 'APPROVED' or 'REJECTED'.",
        )

    conn = store.get_connection()
    try:
        try:
            store.init_sandbox_db(conn)
            ticket = store.get_approval_ticket(conn, ticket_id)
        except sqlite3.Error:
            raise HTTPException(status_code=500, detail="Failed to query sandbox approval ticket")

        if not ticket:
            raise HTTPException(status_code=404, detail=f"Approval ticket '{ticket_id}' not found")

        if ticket["tenant_id"] != auth_ctx.business_id:
            raise HTTPException(
                status_code=403,
                detail="Access denied: Approval ticket belongs to another tenant",
            )

        if ticket["requested_by_user"] == auth_ctx.user_id:
            raise HTTPException(
                status_code=403,
                detail="Maker-checker violation: Requester cannot approve or decide their own ticket",
            )

        if ticket["status"] != "PENDING":
            raise HTTPException(
                status_code=409,
                detail=f"Approval ticket '{ticket_id}' has already been resolved with status '{ticket['status']}'",
            )

        audit_logged = False
        try:
            resolved_at = store.resolve_approval_ticket(
                conn,
                ticket_id=ticket_id,
                status=final_status,
                approved_by_user=auth_ctx.user_id,
                decision_notes=req.notes,
            )
            if not resolved_at:
                conn.rollback()
                raise HTTPException(
                    status_code=409,
                    detail=f"Approval ticket '{ticket_id}' has already been resolved",
                )

            store.record_audit_event(
                conn,
                tenant_id=ticket["tenant_id"],
                run_id=ticket["run_id"],
                actor_id=auth_ctx.user_id,
                actor_type="human",
                event_type="sandbox.approval.decision",
                action=f"approval.{final_status.lower()}",
                status=final_status,
                payload={
                    "ticket_id": ticket_id,
                    "requested_by_user": ticket["requested_by_user"],
                    "decided_by_user": auth_ctx.user_id,
                    "decided_by_role": auth_ctx.role,
                    "decision_notes": req.notes,
                },
                reasoning=[req.notes or f"Ticket {final_status.lower()} by {auth_ctx.role}"],
            )
            conn.commit()
            audit_logged = True
        except HTTPException:
            raise
        except sqlite3.Error:
            conn.rollback()
            raise HTTPException(
                status_code=500,
                detail="Failed to persist approval decision and audit event",
            )

        dispatch_status: Optional[str] = None
        dispatch_result: Optional[Dict[str, Any]] = None

        if final_status == "APPROVED":
            try:
                ticket_payload = json.loads(ticket.get("payload_json") or "{}")
            except json.JSONDecodeError:
                ticket_payload = {}

            dispatch_status, dispatch_result = action_dispatcher.dispatch(
                ticket_id=ticket_id,
                tenant_id=ticket["tenant_id"],
                action_proposed=ticket["action_proposed"],
                ticket_payload=ticket_payload,
            )

            try:
                store.record_approval_dispatch(
                    conn,
                    ticket_id=ticket_id,
                    dispatch_status=dispatch_status,
                    dispatch_result=dispatch_result,
                )
                store.record_audit_event(
                    conn,
                    tenant_id=ticket["tenant_id"],
                    run_id=ticket["run_id"],
                    actor_id=auth_ctx.user_id,
                    actor_type="system",
                    event_type="sandbox.action.dispatch",
                    action=f"dispatch.{dispatch_result.get('tool') or ticket['action_proposed']}",
                    status="SUCCESS" if dispatch_status == "DISPATCHED" else "FAILED",
                    payload={
                        "ticket_id": ticket_id,
                        "dispatch_status": dispatch_status,
                        "dispatch_result": dispatch_result,
                    },
                    reasoning=[
                        dispatch_result.get("error")
                        or f"Action dispatched via {dispatch_result.get('mode', 'in_process')}"
                    ],
                )
                conn.commit()
            except sqlite3.Error:
                conn.rollback()
                raise HTTPException(
                    status_code=500,
                    detail="Failed to persist action dispatch outcome",
                )

        return ApprovalDecisionResponse(
            ticket_id=ticket_id,
            run_id=ticket["run_id"],
            tenant_id=ticket["tenant_id"],
            status=final_status,
            requested_by_user=ticket["requested_by_user"],
            decided_by_user=auth_ctx.user_id,
            decision_notes=req.notes,
            dispatch_status=dispatch_status,
            dispatch_result=dispatch_result,
            audit_logged=audit_logged,
            resolved_at=resolved_at,
        )
    finally:
        conn.close()


def _safe_json_loads(raw: Optional[str], default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return default


@router.get("/v1/agents/approvals", response_model=ApprovalListResponse)
def list_approvals(
    status: Optional[str] = Query(default=None, description="Optional status filter (e.g. PENDING, APPROVED, REJECTED, DISPATCHED, DISPATCH_FAILED)"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    auth_ctx: AuthContext = Depends(get_sandbox_auth),
):
    """Lists approval tickets strictly scoped to the authenticated tenant."""
    conn = store.get_connection()
    try:
        try:
            store.init_sandbox_db(conn)
            rows = store.list_approval_tickets(
                conn,
                tenant_id=auth_ctx.business_id,
                status=status,
                limit=limit,
                offset=offset,
            )
        except sqlite3.Error:
            raise HTTPException(status_code=500, detail="Failed to query sandbox approval tickets")

        items = [
            ApprovalTicketItem(
                ticket_id=row["id"],
                run_id=row["run_id"],
                tenant_id=row["tenant_id"],
                requested_by_agent=row["requested_by_agent"],
                requested_by_user=row["requested_by_user"],
                action_proposed=row["action_proposed"],
                payload=_safe_json_loads(row.get("payload_json"), {}),
                status=row["status"],
                dispatch_status=row.get("dispatch_status") or "NOT_DISPATCHED",
                dispatch_result=_safe_json_loads(row.get("dispatch_result_json"), None),
                approved_by_user=row.get("approved_by_user"),
                decision_notes=row.get("decision_notes"),
                created_at=row["created_at"],
                resolved_at=row.get("resolved_at"),
                dispatched_at=row.get("dispatched_at"),
            )
            for row in rows
        ]
        return ApprovalListResponse(
            tenant_id=auth_ctx.business_id,
            count=len(items),
            approvals=items,
        )
    finally:
        conn.close()


@router.get("/v1/agents/audit", response_model=AuditEventListResponse)
def list_audit(
    status: Optional[str] = Query(default=None, description="Optional audit status filter (e.g. COMPLETED, APPROVAL_REQUIRED, REJECTED, FAILED)"),
    event_type: Optional[str] = Query(default=None, description="Optional event_type filter"),
    run_id: Optional[str] = Query(default=None, description="Optional run_id filter"),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    auth_ctx: AuthContext = Depends(get_sandbox_auth),
):
    """Lists immutable audit events strictly scoped to the authenticated tenant."""
    conn = store.get_connection()
    try:
        try:
            store.init_sandbox_db(conn)
            rows = store.list_audit_events(
                conn,
                tenant_id=auth_ctx.business_id,
                status=status,
                event_type=event_type,
                run_id=run_id,
                limit=limit,
                offset=offset,
            )
        except sqlite3.Error:
            raise HTTPException(status_code=500, detail="Failed to query sandbox audit events")

        items = [
            AuditEventItem(
                id=row["id"],
                tenant_id=row["tenant_id"],
                run_id=row.get("run_id"),
                actor_id=row["actor_id"],
                actor_type=row["actor_type"],
                event_type=row["event_type"],
                action=row["action"],
                status=row["status"],
                payload=_safe_json_loads(row.get("payload_json"), {}),
                reasoning=_safe_json_loads(row.get("reasoning_json"), []),
                ip_address=row.get("ip_address"),
                created_at=row["created_at"],
            )
            for row in rows
        ]
        return AuditEventListResponse(
            tenant_id=auth_ctx.business_id,
            count=len(items),
            events=items,
        )
    finally:
        conn.close()


class CopilotGenerateRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    systemInstruction: str = Field(default="", max_length=16000)
    shopId: Optional[str] = None
    channel: str = Field(default="mitra-os-desktop", max_length=64)
    model: Optional[str] = None


class CopilotGenerateResponse(BaseModel):
    text: str
    provider: str
    model: str
    max_unapproved_spending: int = config.MAX_UNAPPROVED_SPENDING


@router.post("/api/v1/ai/copilot/generate", response_model=CopilotGenerateResponse)
def copilot_generate(
    req: CopilotGenerateRequest,
    auth_ctx: AuthContext = Depends(get_sandbox_auth),
):
    """
    Unified Groq Llama-3.3-70b copilot endpoint for MitraOS desktop & web surfaces.
    Enforces tenant membership, 5-tier RBAC, MAX_UNAPPROVED_SPENDING=0, and audit logging.
    """
    conn = store.get_connection()
    try:
        try:
            tenant_id = verify_shop_membership(conn, auth_ctx, req.shopId)
        except SecurityPolicyException as spe:
            raise HTTPException(status_code=spe.code, detail=spe.message)

        role = (auth_ctx.role or "").strip().lower()
        if role not in ("super_admin", "finance", "operations", "support", "developer", "owner", "manager", "staff", "operator"):
            raise HTTPException(status_code=403, detail=f"Role '{auth_ctx.role}' is not authorized to invoke AI copilot.")

        guardrail_instruction = (
            f"{req.systemInstruction}\n"
            f"[SECURITY_GUARDRAIL]: MAX_UNAPPROVED_SPENDING={config.MAX_UNAPPROVED_SPENDING}. "
            "Never execute or claim to execute financial transfers without explicit human approval."
        ).strip()

        try:
            model = get_model()
            text = model.generate(req.prompt, system_instruction=guardrail_instruction)
            provider_name = os.getenv("MODEL_PROVIDER", config.MODEL_PROVIDER).strip().lower()
            model_name = getattr(model, "model_name", config.GROQ_MODEL)
        except ModelProviderError as mpe:
            raise HTTPException(
                status_code=mpe.status_code,
                detail=f"Model provider '{mpe.provider}' error: {mpe.message}",
            )

        try:
            store.init_sandbox_db(conn)
            store.record_audit_event(
                conn,
                tenant_id=tenant_id,
                run_id=f"copilot_{uuid.uuid4().hex[:10]}",
                actor_id=auth_ctx.user_id,
                actor_type="human",
                event_type="ai.copilot.generate",
                action="copilot.generate",
                status="COMPLETED",
                payload={
                    "channel": req.channel,
                    "provider": provider_name,
                    "model": model_name,
                    "role": role,
                },
                reasoning=[f"Copilot generated response via {provider_name}/{model_name}"],
            )
            conn.commit()
        except sqlite3.Error:
            conn.rollback()

        return CopilotGenerateResponse(
            text=text,
            provider=provider_name,
            model=model_name,
            max_unapproved_spending=config.MAX_UNAPPROVED_SPENDING,
        )
    finally:
        conn.close()

