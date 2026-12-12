"""
Tests for GroqModel factory registration, SandboxConfig verified defaults,
and live Groq inference in apps/dukaan-in-next/services/ai-munim/main.py.
"""

import importlib.util
import pathlib
import sys
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi.testclient import TestClient

AI_SERVICES_DIR = pathlib.Path(__file__).resolve().parents[1]
if str(AI_SERVICES_DIR) not in sys.path:
    sys.path.insert(0, str(AI_SERVICES_DIR))

from sandbox.config import SandboxConfig
from sandbox.providers.factory import get_model
from sandbox.providers.groq import GroqModel


def _load_ai_munim_module():
    repo_root = pathlib.Path(__file__).resolve().parents[3]
    module_path = repo_root / "apps" / "dukaan-in-next" / "services" / "ai-munim" / "main.py"
    spec = importlib.util.spec_from_file_location("ai_munim_main", module_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_sandbox_factory_returns_groq_model_and_verified_default_model_name(monkeypatch):
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test_sandbox_key")
    model = get_model("groq")
    assert isinstance(model, GroqModel)
    assert model.model_name == "llama-3.3-70b-versatile"
    assert SandboxConfig.MODEL_NAME != "gemini-3.8-flash"
    assert SandboxConfig.MODEL_NAME == "gemini-2.5-flash"


def test_ai_munim_chat_calls_groq_and_returns_live_model_output(monkeypatch):
    ai_munim = _load_ai_munim_module()
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test_munim_key")
    monkeypatch.setenv("GROQ_MODEL", "llama-3.3-70b-versatile")

    captured = {}

    async def fake_post(self, url, *, json=None, headers=None, **kwargs):
        captured["url"] = url
        captured["json"] = json
        captured["headers"] = headers
        return httpx.Response(
            status_code=200,
            json={
                "choices": [
                    {
                        "message": {
                            "content": "Namaste! Ramesh ji ka Rs 500 udhaar reminder ready hai."
                        }
                    }
                ]
            },
            request=httpx.Request("POST", url),
        )

    with patch.object(httpx.AsyncClient, "post", new=fake_post):
        client = TestClient(ai_munim.app)
        res = client.post(
            "/chat",
            json={
                "message": "Ramesh ka 500 udhaar reminder likho",
                "history": [{"role": "user", "text": "Namaste"}],
            },
        )

    assert res.status_code == 200
    body = res.json()
    assert body["response"] == "Namaste! Ramesh ji ka Rs 500 udhaar reminder ready hai."
    assert body["provider"] == "groq"
    assert body["model"] == "llama-3.3-70b-versatile"
    assert captured["url"].endswith("/chat/completions")
    assert captured["json"]["model"] == "llama-3.3-70b-versatile"
    assert captured["headers"]["Authorization"] == "Bearer gsk_test_munim_key"
    assert len(captured["json"]["messages"]) == 3


def test_ai_munim_chat_returns_503_when_groq_key_unset(monkeypatch):
    ai_munim = _load_ai_munim_module()
    monkeypatch.delenv("GROQ_API_KEY", raising=False)

    client = TestClient(ai_munim.app)
    res = client.post("/chat", json={"message": "Hello"})
    assert res.status_code == 503
    assert "GROQ_API_KEY" in res.json()["detail"]


def test_ai_munim_chat_returns_503_on_groq_rate_limit(monkeypatch):
    ai_munim = _load_ai_munim_module()
    monkeypatch.setenv("GROQ_API_KEY", "gsk_test_munim_key")

    mock_post = AsyncMock(
        return_value=httpx.Response(
            status_code=429,
            json={"error": "rate_limit_exceeded"},
            request=httpx.Request("POST", "https://api.groq.com/openai/v1/chat/completions"),
        )
    )

    with patch.object(httpx.AsyncClient, "post", new=mock_post):
        client = TestClient(ai_munim.app)
        res = client.post("/chat", json={"message": "Hello"})

    assert res.status_code == 503
    assert "429" in res.json()["detail"]
