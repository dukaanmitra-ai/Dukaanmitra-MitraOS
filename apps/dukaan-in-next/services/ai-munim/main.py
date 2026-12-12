"""
DukaanMitra AI Munim Service
Powered by Groq Llama-3.3-70b-versatile with validated fallback and zero unapproved spending.
"""

import base64
import json
import os
from typing import Any, Dict, List, Optional

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile"
DEFAULT_GROQ_FALLBACK_MODEL = "llama-3.1-8b-instant"
DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1"
VALIDATED_GROQ_MODELS = {
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "mixtral-8x7b-32768",
    "gemma2-9b-it",
}
MAX_UNAPPROVED_SPENDING = 0

MUNIM_SYSTEM_PROMPT = (
    "You are Munim AI, DukaanMitra OS's autonomous retail assistant for Indian kirana and SMB merchants. "
    "Reply concisely in clear Hinglish or English matching the merchant's language. "
    "Help parse khata/udhaar entries, billing summaries, and inventory alerts. "
    f"Security guardrail: MAX_UNAPPROVED_SPENDING={MAX_UNAPPROVED_SPENDING} — never execute or confirm "
    "financial disbursements, payouts, or ledger writes without explicit merchant approval."
)

app = FastAPI(title="DukaanMitra AI Munim Service", version="2.0.0")


class ChatRequest(BaseModel):
    message: str = Field(min_length=1, max_length=2000)
    history: Optional[List[dict]] = []
    shop_id: Optional[str] = None


class ChatResponse(BaseModel):
    response: str
    reasoning: Optional[str] = None
    provider: str = "groq"
    model: str = DEFAULT_GROQ_MODEL


class PubSubMessage(BaseModel):
    message: dict


def _is_production() -> bool:
    for var in ("EXECUTION_MODE", "NODE_ENV", "ENV", "ENVIRONMENT"):
        if os.getenv(var, "").strip().lower() == "production":
            return True
    return False


def _resolve_groq_settings() -> Dict[str, Any]:
    provider = os.getenv("MODEL_PROVIDER", "groq").strip().lower()
    if provider == "mock" and _is_production():
        raise HTTPException(
            status_code=503,
            detail="MODEL_PROVIDER='mock' is forbidden in production. Configure Groq Llama-3.3-70b.",
        )
    if provider not in ("groq", "mock"):
        raise HTTPException(
            status_code=503,
            detail=f"Unsupported MODEL_PROVIDER '{provider}'. Expected 'groq'.",
        )

    primary_model = os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip()
    if primary_model not in VALIDATED_GROQ_MODELS:
        raise HTTPException(
            status_code=503,
            detail=f"Model '{primary_model}' is not in the validated Groq model allowlist.",
        )

    raw_fallback = os.getenv("GROQ_FALLBACK_MODEL", DEFAULT_GROQ_FALLBACK_MODEL).strip()
    fallback_model: Optional[str] = None
    if raw_fallback and raw_fallback.lower() != "none":
        if raw_fallback not in VALIDATED_GROQ_MODELS:
            raise HTTPException(
                status_code=503,
                detail=f"Fallback model '{raw_fallback}' is not in the validated Groq model allowlist.",
            )
        if raw_fallback != primary_model:
            fallback_model = raw_fallback

    api_key = os.getenv("GROQ_API_KEY", "").strip()
    base_url = os.getenv("GROQ_BASE_URL", DEFAULT_GROQ_BASE_URL).strip().rstrip("/")
    timeout_seconds = float(os.getenv("GROQ_TIMEOUT_SECONDS", "20"))

    return {
        "provider": provider,
        "api_key": api_key,
        "primary_model": primary_model,
        "fallback_model": fallback_model,
        "base_url": base_url,
        "timeout_seconds": timeout_seconds,
    }


async def _call_groq_completion(
    *,
    messages: List[Dict[str, str]],
    model: str,
    api_key: str,
    base_url: str,
    timeout_seconds: float,
) -> str:
    url = f"{base_url}/chat/completions"
    payload = {
        "model": model,
        "messages": messages,
        "temperature": 0.2,
    }
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}",
    }
    async with httpx.AsyncClient(timeout=timeout_seconds) as client:
        resp = await client.post(url, json=payload, headers=headers)

    if resp.status_code in (401, 403):
        raise HTTPException(status_code=502, detail="Groq API authentication failed.")
    if resp.status_code >= 400:
        status = 503 if resp.status_code in (429, 500, 502, 503, 504) else 502
        raise HTTPException(
            status_code=status,
            detail=f"Groq API returned HTTP {resp.status_code}.",
        )

    data = resp.json()
    choices = data.get("choices") or []
    if not choices:
        raise HTTPException(status_code=502, detail="Groq API returned no choices.")
    content = (choices[0].get("message", {}).get("content") or "").strip()
    if not content:
        raise HTTPException(status_code=502, detail="Groq API returned empty content.")
    return content


@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "provider": os.getenv("MODEL_PROVIDER", "groq").strip().lower(),
        "model": os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip(),
        "max_unapproved_spending": MAX_UNAPPROVED_SPENDING,
    }


@app.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest):
    settings = _resolve_groq_settings()

    if settings["provider"] == "mock":
        return ChatResponse(
            response="Sandbox mock mode active. Configure MODEL_PROVIDER=groq with GROQ_API_KEY for live Llama-3.3-70b inference.",
            reasoning="Non-production sandbox mock response.",
            provider="mock",
            model="mock",
        )

    if not settings["api_key"]:
        raise HTTPException(
            status_code=503,
            detail="GROQ_API_KEY is not configured for AI Munim service.",
        )

    messages: List[Dict[str, str]] = [{"role": "system", "content": MUNIM_SYSTEM_PROMPT}]
    for item in (request.history or [])[-8:]:
        role = item.get("role", "user")
        if role not in ("user", "assistant"):
            role = "user"
        text = str(item.get("content") or item.get("text") or "").strip()
        if text:
            messages.append({"role": role, "content": text[:800]})
    messages.append({"role": "user", "content": request.message.strip()})

    try:
        reply = await _call_groq_completion(
            messages=messages,
            model=settings["primary_model"],
            api_key=settings["api_key"],
            base_url=settings["base_url"],
            timeout_seconds=settings["timeout_seconds"],
        )
        return ChatResponse(
            response=reply,
            reasoning=f"Generated via Groq ({settings['primary_model']}) with MAX_UNAPPROVED_SPENDING={MAX_UNAPPROVED_SPENDING}.",
            provider="groq",
            model=settings["primary_model"],
        )
    except HTTPException as primary_err:
        if primary_err.status_code == 503 and settings["fallback_model"]:
            fallback_reply = await _call_groq_completion(
                messages=messages,
                model=settings["fallback_model"],
                api_key=settings["api_key"],
                base_url=settings["base_url"],
                timeout_seconds=settings["timeout_seconds"],
            )
            return ChatResponse(
                response=fallback_reply,
                reasoning=f"Generated via validated Groq fallback ({settings['fallback_model']}).",
                provider="groq",
                model=settings["fallback_model"],
            )
        raise
    except httpx.HTTPError as net_err:
        if settings["fallback_model"]:
            try:
                fallback_reply = await _call_groq_completion(
                    messages=messages,
                    model=settings["fallback_model"],
                    api_key=settings["api_key"],
                    base_url=settings["base_url"],
                    timeout_seconds=settings["timeout_seconds"],
                )
                return ChatResponse(
                    response=fallback_reply,
                    reasoning=f"Recovered via validated Groq fallback ({settings['fallback_model']}).",
                    provider="groq",
                    model=settings["fallback_model"],
                )
            except Exception:
                pass
        raise HTTPException(
            status_code=503,
            detail=f"Unable to reach Groq API: {net_err}",
        )


@app.post("/pubsub")
async def handle_pubsub(request: PubSubMessage):
    """
    Handles Firestore events pushed via Pub/Sub.
    Expects a message with base64 encoded data.
    """
    if not request.message or "data" not in request.message:
        raise HTTPException(status_code=400, detail="Invalid Pub/Sub message format")

    try:
        data_str = base64.b64decode(request.message["data"]).decode("utf-8")
        event_data = json.loads(data_str)
        await process_firestore_event(event_data)
        return {"status": "ok", "processed": True}
    except Exception as e:
        return {"status": "error", "message": str(e)}


async def process_firestore_event(event: dict):
    event_type = event.get("eventType", "unknown")
    shop_id = event.get("shopId", "unknown")
    print(f"Processing {event_type} for shop {shop_id}...")


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    uvicorn.run(app, host="0.0.0.0", port=port)
