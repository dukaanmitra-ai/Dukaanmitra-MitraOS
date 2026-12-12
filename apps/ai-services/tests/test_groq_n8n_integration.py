"""
Integration tests for:
1. Groq Llama-3.3-70b production guardrails in apps/ai-services/sandbox
2. /api/v1/ai/copilot/generate endpoint with RBAC & Groq routing
3. HMAC-SHA256 signed n8n webhook dispatch in ActionDispatcher
4. apps/dukaan-in-next/services/ai-munim/main.py Groq Llama-3.3-70b replacement (no echo stub)
"""

import hashlib
import hmac
import importlib.util
import io
import json
import os
import sys
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import app as app_module
from sandbox import store
from sandbox.agents.dispatcher import ActionDispatcher
from sandbox.config import config
from sandbox.providers.base import ModelProviderError
from sandbox.providers.factory import get_model
from superintelligence import init_superintelligence_db, utc_now


def _setup_test_user(*, business_id: str, user_id: str, role: str) -> str:
    app_module.init_db()
    init_superintelligence_db(store.get_db_path())
    conn = store.get_connection()
    store.init_sandbox_db(conn)
    now_ts = utc_now()
    exp_future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    token = f"tok_{role}_{uuid.uuid4().hex}"
    conn.execute(
        "INSERT OR REPLACE INTO businesses VALUES (?, ?, 'retail', 'INR', ?)",
        (business_id, "Sharma Kirana", now_ts),
    )
    conn.execute(
        "INSERT OR REPLACE INTO users VALUES (?, ?, ?, ?, ?)",
        (user_id, business_id, f"User {role}", "owner" if role == "owner" else "manager", now_ts),
    )
    conn.execute(
        "INSERT INTO auth_tokens VALUES (?, ?, ?, ?, ?, ?)",
        (token, user_id, business_id, role, exp_future, now_ts),
    )
    conn.commit()
    conn.close()
    return token


def test_sandbox_factory_rejects_mock_in_production():
    assert config.MAX_UNAPPROVED_SPENDING == 0
    with patch.dict(
        os.environ,
        {"EXECUTION_MODE": "production", "MODEL_PROVIDER": "mock"},
        clear=False,
    ):
        with pytest.raises(ModelProviderError) as exc_info:
            get_model()
        assert exc_info.value.status_code == 503
        assert "forbidden in production" in exc_info.value.message.lower()


def test_copilot_generate_calls_groq_llama_33_70b():
    biz_id = f"shop_groq_{uuid.uuid4().hex[:6]}"
    user_id = f"usr_groq_{uuid.uuid4().hex[:6]}"
    token = _setup_test_user(business_id=biz_id, user_id=user_id, role="owner")
    captured_payload = {}

    class _FakeResponse(io.BytesIO):
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req, timeout=None):
        captured_payload["url"] = req.full_url
        captured_payload["body"] = json.loads(req.data.decode("utf-8"))
        return _FakeResponse(
            json.dumps(
                {
                    "choices": [
                        {
                            "message": {
                                "content": "Ramesh ka ₹500 udhaar proposal ready hai."
                            }
                        }
                    ]
                }
            ).encode("utf-8")
        )

    with patch.dict(
        os.environ,
        {
            "MODEL_PROVIDER": "groq",
            "GROQ_API_KEY": "test_groq_key",
            "GROQ_MODEL": "llama-3.3-70b-versatile",
        },
        clear=False,
    ), patch("urllib.request.urlopen", side_effect=_fake_urlopen):
        client = TestClient(app_module.app)
        res = client.post(
            "/api/v1/ai/copilot/generate",
            headers={"Authorization": f"Bearer {token}"},
            json={
                "prompt": "Ramesh ka 500 udhaar likho",
                "systemInstruction": "You are Munim AI.",
                "shopId": biz_id,
                "channel": "mitra-os-desktop",
            },
        )
        assert res.status_code == 200
        body = res.json()
        assert body["provider"] == "groq"
        assert body["model"] == "llama-3.3-70b-versatile"
        assert body["max_unapproved_spending"] == 0
        assert "Ramesh" in body["text"]
        assert captured_payload["body"]["model"] == "llama-3.3-70b-versatile"


def test_dispatcher_signs_n8n_webhook_with_hmac_and_fails_closed_in_production():
    secret = "n8n_signing_secret_xyz"
    captured = {}

    class _FakeResp(io.BytesIO):
        status = 200

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def _fake_urlopen(req, timeout=None):
        captured["headers"] = {k.lower(): v for k, v in req.header_items()}
        captured["body"] = req.data
        return _FakeResp(b'{"status":"processed"}')

    dispatcher = ActionDispatcher(n8n_base_url="http://n8n:5678/webhook")
    with patch.dict(
        os.environ, {"N8N_WEBHOOK_SECRET": secret}, clear=False
    ), patch("urllib.request.urlopen", side_effect=_fake_urlopen):
        status, summary = dispatcher.dispatch(
            ticket_id="ticket_hmac_1",
            tenant_id="shop_1",
            action_proposed="flag_dead_stock",
            ticket_payload={"skus": ["SKU-1"]},
        )
        assert status == "DISPATCHED"
        assert summary["mode"] == "n8n_webhook"
        sig = captured["headers"].get("x-dukaanmitra-signature", "")
        ts = captured["headers"].get("x-dukaanmitra-timestamp", "")
        expected = (
            "sha256="
            + hmac.new(
                secret.encode("utf-8"),
                f"{ts}.".encode("utf-8") + captured["body"],
                hashlib.sha256,
            ).hexdigest()
        )
        assert sig == expected

    # Fail closed in production when N8N_WEBHOOK_SECRET is missing
    prod_dispatcher = ActionDispatcher(n8n_base_url="http://n8n:5678/webhook")
    with patch.dict(
        os.environ,
        {"EXECUTION_MODE": "production", "N8N_WEBHOOK_SECRET": ""},
        clear=False,
    ):
        status, summary = prod_dispatcher.dispatch(
            ticket_id="ticket_hmac_prod_fail",
            tenant_id="shop_1",
            action_proposed="flag_dead_stock",
            ticket_payload={"skus": ["SKU-1"]},
        )
        assert status == "DISPATCH_FAILED"
        assert summary["error_type"] == "webhook_signing_secret_missing"


def _load_ai_munim_module():
    munim_path = (
        Path(__file__).resolve().parents[2]
        / "dukaan-in-next"
        / "services"
        / "ai-munim"
        / "main.py"
    )
    spec = importlib.util.spec_from_file_location("ai_munim_main", munim_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_ai_munim_calls_groq_and_rejects_mock_in_production():
    munim = _load_ai_munim_module()
    client = TestClient(munim.app)

    # 1. Production mode must reject MODEL_PROVIDER=mock
    with patch.dict(
        os.environ,
        {"NODE_ENV": "production", "MODEL_PROVIDER": "mock"},
        clear=False,
    ):
        res = client.post("/chat", json={"message": "Aaj ki bikri?"})
        assert res.status_code == 503
        assert "forbidden in production" in res.json()["detail"].lower()

    # 2. Missing GROQ_API_KEY fails closed with 503 (never echoes user message)
    with patch.dict(
        os.environ,
        {"MODEL_PROVIDER": "groq", "GROQ_API_KEY": ""},
        clear=False,
    ):
        res = client.post("/chat", json={"message": "Ramesh 500 udhaar"})
        assert res.status_code == 503

    # 3. Live Groq call uses llama-3.3-70b-versatile
    fake_response = MagicMock()
    fake_response.status_code = 200
    fake_response.json.return_value = {
        "choices": [{"message": {"content": "Ramesh ke khate mein ₹500 udhaar draft kiya gaya hai."}}]
    }
    mock_post = AsyncMock(return_value=fake_response)

    with patch.dict(
        os.environ,
        {
            "MODEL_PROVIDER": "groq",
            "GROQ_API_KEY": "test_munim_groq_key",
            "GROQ_MODEL": "llama-3.3-70b-versatile",
        },
        clear=False,
    ), patch.object(httpx.AsyncClient, "post", mock_post):
        res = client.post("/chat", json={"message": "Ramesh 500 udhaar"})
        assert res.status_code == 200
        data = res.json()
        assert data["provider"] == "groq"
        assert data["model"] == "llama-3.3-70b-versatile"
        assert "AI Munim received:" not in data["response"]
        assert "Ramesh" in data["response"]
        sent_payload = mock_post.call_args.kwargs["json"]
        assert sent_payload["model"] == "llama-3.3-70b-versatile"
