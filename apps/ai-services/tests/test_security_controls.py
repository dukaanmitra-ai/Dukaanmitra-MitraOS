"""
Security verification test suite for DukaanMitra AI Services:
- MCP HMAC-SHA256 signed identity context verification (mcp_server.py:L147-L188)
- Sandbox 5-tier RBAC & deny-by-default authorization (sandbox/security/policy.py:L34-L72)
"""

import base64
import hashlib
import hmac
import json
import os
import sys
import time
import pytest

AI_SERVICES_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, AI_SERVICES_DIR)

from mcp_server import (
    FORBIDDEN_OVERRIDE_KEYS,
    SecurityPolicyException,
    TOOL_POLICIES,
    verify_signed_mcp_context,
)
from sandbox.security.policy import (
    ALL_SANDBOX_AGENTS,
    APPROVER_ROLES,
    ROLE_AGENT_ALLOWLIST,
    evaluate_request,
)

TEST_SECRET = "ci-security-verification-secret-32b"


def _make_signed_context(payload: dict, secret: str = TEST_SECRET):
    encoded = (
        base64.urlsafe_b64encode(json.dumps(payload).encode("utf-8"))
        .decode("utf-8")
        .rstrip("=")
    )
    signature = hmac.new(
        secret.encode("utf-8"), encoded.encode("utf-8"), hashlib.sha256
    ).hexdigest()
    return encoded, signature


def test_mcp_verify_signed_context_valid():
    payload = {
        "uid": "user_client_1",
        "role": "client",
        "tenant_id": "shop_123",
        "human_approved": True,
        "exp": time.time() + 120,
    }
    encoded, sig = _make_signed_context(payload)
    ctx = verify_signed_mcp_context(encoded, sig, secret=TEST_SECRET)
    assert ctx.uid == "user_client_1"
    assert ctx.role == "client"
    assert ctx.tenant_id == "shop_123"
    assert ctx.human_approved is True


def test_mcp_fails_closed_when_secret_missing():
    payload = {
        "uid": "user_1",
        "role": "client",
        "tenant_id": "shop_1",
        "exp": time.time() + 120,
    }
    encoded, sig = _make_signed_context(payload)
    with pytest.raises(SecurityPolicyException) as exc:
        verify_signed_mcp_context(encoded, sig, secret="")
    assert exc.value.status_code == 503


def test_mcp_rejects_missing_headers():
    with pytest.raises(SecurityPolicyException) as exc:
        verify_signed_mcp_context(None, None, secret=TEST_SECRET)
    assert exc.value.status_code == 401


def test_mcp_rejects_invalid_hmac_signature():
    payload = {
        "uid": "user_1",
        "role": "client",
        "tenant_id": "shop_1",
        "exp": time.time() + 120,
    }
    encoded, _ = _make_signed_context(payload)
    with pytest.raises(SecurityPolicyException) as exc:
        verify_signed_mcp_context(encoded, "0" * 64, secret=TEST_SECRET)
    assert exc.value.status_code == 401


def test_mcp_rejects_expired_context():
    payload = {
        "uid": "user_1",
        "role": "client",
        "tenant_id": "shop_1",
        "exp": time.time() - 10,
    }
    encoded, sig = _make_signed_context(payload)
    with pytest.raises(SecurityPolicyException) as exc:
        verify_signed_mcp_context(encoded, sig, secret=TEST_SECRET)
    assert exc.value.status_code == 401


def test_mcp_rejects_invalid_role_and_missing_tenant():
    bad_role = {
        "uid": "user_1",
        "role": "hacker",
        "tenant_id": "shop_1",
        "exp": time.time() + 120,
    }
    enc_r, sig_r = _make_signed_context(bad_role)
    with pytest.raises(SecurityPolicyException) as exc_r:
        verify_signed_mcp_context(enc_r, sig_r, secret=TEST_SECRET)
    assert exc_r.value.status_code == 403

    missing_tenant = {
        "uid": "user_1",
        "role": "client",
        "tenant_id": "",
        "exp": time.time() + 120,
    }
    enc_t, sig_t = _make_signed_context(missing_tenant)
    with pytest.raises(SecurityPolicyException) as exc_t:
        verify_signed_mcp_context(enc_t, sig_t, secret=TEST_SECRET)
    assert exc_t.value.status_code == 403


def test_mcp_forbids_client_identity_override_keys_and_enforces_write_approvals():
    for key in ("tenant_id", "shopId", "actor", "role", "approver_role"):
        assert key in FORBIDDEN_OVERRIDE_KEYS

    assert TOOL_POLICIES["approve_purchase_order"]["requires_human_approval"] is True
    assert TOOL_POLICIES["record_voice_transaction"]["requires_human_approval"] is True


def test_sandbox_five_tier_rbac_matrix():
    for tier in ("super_admin", "finance", "operations", "support", "developer"):
        assert tier in ROLE_AGENT_ALLOWLIST

    assert ROLE_AGENT_ALLOWLIST["super_admin"] == ALL_SANDBOX_AGENTS
    assert ROLE_AGENT_ALLOWLIST["finance"] == ALL_SANDBOX_AGENTS
    assert "credit_recovery" not in ROLE_AGENT_ALLOWLIST["operations"]
    assert ROLE_AGENT_ALLOWLIST["support"] == frozenset({"inventory", "marketing", "shopping"})
    assert "super_admin" in APPROVER_ROLES
    assert "finance" in APPROVER_ROLES

    # Unknown or unprivileged roles are denied by default
    denied = evaluate_request("inventory", "List stock items", role="anonymous")
    assert denied.allowed is False
    assert denied.approval_required is False
