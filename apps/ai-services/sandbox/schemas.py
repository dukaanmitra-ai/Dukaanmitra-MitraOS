"""
DukaanMitra AI Engineering Sandbox - Pydantic Data Contracts & Schemas
Enforces strict typing, schema validation, and audit readiness for all agent interactions.
"""

from typing import List, Optional, Dict, Any
from pydantic import BaseModel, Field
from datetime import datetime, timezone

class AgentRunRequest(BaseModel):
    agent: str = Field(..., description="Target agent identifier: inventory, procurement, pricing, marketing, shopping, credit_recovery")
    question: str = Field(..., description="User query or business problem to solve")
    tenant_id: Optional[str] = Field(None, description="Optional multi-tenant shop identifier (must match authenticated tenant)")
    user_id: Optional[str] = Field(None, description="Ignored client field; derived from authenticated Bearer token")
    context: Optional[Dict[str, Any]] = Field(default_factory=dict, description="Optional tenant or runtime context")

class PolicyEvaluationResult(BaseModel):
    allowed: bool
    approval_required: bool
    requires_maker_checker: bool = False
    flagged_terms: List[str] = []
    reason: str

class EvidenceItem(BaseModel):
    source: str
    key: str
    value: Any
    confidence: float = 1.0

class AgentRecommendation(BaseModel):
    agent: str
    summary: str
    recommendation: str
    action_type: str = "RECOMMENDATION_ONLY"
    structured_payload: Dict[str, Any] = Field(default_factory=dict)
    evidence: List[EvidenceItem] = Field(default_factory=list)
    confidence_score: float = 0.95

class AgentRunResponse(BaseModel):
    run_id: str
    agent: str
    tenant_id: str
    status: str  # "COMPLETED", "APPROVAL_REQUIRED", "REJECTED"
    policy: PolicyEvaluationResult
    recommendation: Optional[AgentRecommendation] = None
    approval_ticket_id: Optional[str] = None
    simulated_action_taken: bool = False
    execution_status: Optional[str] = None
    audit_logged: bool = False
    timestamp: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())

class ApprovalDecisionRequest(BaseModel):
    decision: str = Field(..., description="Approval decision: 'APPROVED' or 'REJECTED'")
    notes: Optional[str] = Field(None, description="Optional reviewer decision notes")

class ApprovalDecisionResponse(BaseModel):
    ticket_id: str
    run_id: str
    tenant_id: str
    status: str
    requested_by_user: str
    decided_by_user: str
    decision_notes: Optional[str] = None
    dispatch_status: Optional[str] = None
    dispatch_result: Optional[Dict[str, Any]] = None
    audit_logged: bool = False
    resolved_at: str

class ApprovalTicketItem(BaseModel):
    ticket_id: str
    run_id: str
    tenant_id: str
    requested_by_agent: str
    requested_by_user: str
    action_proposed: str
    payload: Dict[str, Any] = Field(default_factory=dict)
    status: str
    dispatch_status: str = "NOT_DISPATCHED"
    dispatch_result: Optional[Dict[str, Any]] = None
    approved_by_user: Optional[str] = None
    decision_notes: Optional[str] = None
    created_at: str
    resolved_at: Optional[str] = None
    dispatched_at: Optional[str] = None

class ApprovalListResponse(BaseModel):
    tenant_id: str
    count: int
    approvals: List[ApprovalTicketItem] = Field(default_factory=list)

class AuditEventItem(BaseModel):
    id: str
    tenant_id: str
    run_id: Optional[str] = None
    actor_id: str
    actor_type: str
    event_type: str
    action: str
    status: str
    payload: Dict[str, Any] = Field(default_factory=dict)
    reasoning: List[Any] = Field(default_factory=list)
    ip_address: Optional[str] = None
    created_at: str

class AuditEventListResponse(BaseModel):
    tenant_id: str
    count: int
    events: List[AuditEventItem] = Field(default_factory=list)

class HealthStatus(BaseModel):
    status: str
    execution_mode: str
    provider: str
    registered_agents: List[str]
    timestamp: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
