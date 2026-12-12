import os
import httpx
from fastapi import FastAPI, HTTPException
from pydantic import BaseModel
import uvicorn
from typing import List, Optional

app = FastAPI(title="DukaanMitra AI Munim Service")

DEFAULT_GROQ_MODEL = "llama-3.3-70b-versatile"
DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1"
DEFAULT_GROQ_TIMEOUT_SECONDS = 12.0

MUNIM_SYSTEM_PROMPT = (
    "You are Munim AI, DukaanMitra's concise Hinglish/English retail assistant for Indian shopkeepers. "
    "Help with billing, udhaar khata reminders, inventory, and store operations. "
    "Never invent product prices or execute financial writes without explicit owner confirmation."
)


class ChatRequest(BaseModel):
    message: str
    history: Optional[List[dict]] = []


class ChatResponse(BaseModel):
    response: str
    reasoning: Optional[str] = None
    provider: Optional[str] = None
    model: Optional[str] = None


class PubSubMessage(BaseModel):
    message: dict


@app.get("/health")
def health_check():
    return {"status": "healthy"}


async def invoke_groq_chat(message: str, history: Optional[List[dict]] = None) -> tuple[str, str]:
    api_key = os.getenv("GROQ_API_KEY", "").strip()
    if not api_key:
        raise HTTPException(
            status_code=503,
            detail="GROQ_API_KEY is not configured for AI Munim service.",
        )

    model = os.getenv("GROQ_MODEL", DEFAULT_GROQ_MODEL).strip() or DEFAULT_GROQ_MODEL
    base_url = (
        os.getenv("GROQ_BASE_URL", DEFAULT_GROQ_BASE_URL).strip() or DEFAULT_GROQ_BASE_URL
    ).rstrip("/")
    timeout_seconds = float(
        os.getenv("GROQ_TIMEOUT_SECONDS", str(DEFAULT_GROQ_TIMEOUT_SECONDS))
    )

    messages: List[dict] = [{"role": "system", "content": MUNIM_SYSTEM_PROMPT}]
    for item in (history or [])[-10:]:
        if not isinstance(item, dict):
            continue
        raw_role = str(item.get("role", "user")).strip().lower()
        role = "assistant" if raw_role in ("assistant", "model", "bot") else "user"
        content = str(item.get("content") or item.get("text") or "").strip()
        if content:
            messages.append({"role": role, "content": content})
    messages.append({"role": "user", "content": message})

    url = f"{base_url}/chat/completions"
    payload = {
        "model": model,
        "messages": messages,
        "temperature": 0.2,
    }

    try:
        async with httpx.AsyncClient(timeout=timeout_seconds) as client:
            res = await client.post(
                url,
                json=payload,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
            )
    except httpx.TimeoutException as exc:
        raise HTTPException(
            status_code=504,
            detail=f"Groq inference timed out after {timeout_seconds}s.",
        ) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(
            status_code=503,
            detail=f"Unable to reach Groq inference API: {exc}",
        ) from exc

    if res.status_code in (429, 503, 504):
        raise HTTPException(
            status_code=503,
            detail=f"Groq inference temporarily unavailable (HTTP {res.status_code}).",
        )
    if res.status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=f"Groq inference returned HTTP {res.status_code}.",
        )

    try:
        data = res.json()
        choices = data.get("choices") or []
        content = (choices[0].get("message", {}).get("content") or "").strip() if choices else ""
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise HTTPException(
            status_code=502,
            detail="Invalid response payload received from Groq inference API.",
        ) from exc

    if not content:
        raise HTTPException(
            status_code=502,
            detail="Empty completion returned from Groq inference API.",
        )

    return content, model


@app.post("/chat", response_model=ChatResponse)
async def chat(request: ChatRequest):
    content, model = await invoke_groq_chat(request.message, request.history)
    return ChatResponse(
        response=content,
        reasoning=f"Completed via Groq ({model}).",
        provider="groq",
        model=model,
    )

@app.post("/pubsub")
async def handle_pubsub(request: PubSubMessage):
    """
    Handles Firestore events pushed via Pub/Sub.
    Expects a message with base64 encoded data.
    """
    if not request.message or 'data' not in request.message:
        raise HTTPException(status_code=400, detail="Invalid Pub/Sub message format")

    try:
        import base64
        import json
        
        # Decode the Pub/Sub data
        data_str = base64.b64decode(request.message['data']).decode('utf-8')
        event_data = json.loads(data_str)
        
        print(f"Received Firestore Event: {event_data.get('eventType')}")
        
        # Logic for the AI Munim to process the event
        # e.g., Update accounting, send WhatsApp reminder, etc.
        await process_firestore_event(event_data)
        
        return {"status": "ok", "processed": True}
    except Exception as e:
        print(f"Error processing Pub/Sub message: {e}")
        # Return 200 to avoid Pub/Sub retries if it's a data error, 
        # or 500 if we want a retry.
        return {"status": "error", "message": str(e)}

async def process_firestore_event(event: dict):
    # This is where the "Autonomous" logic lives
    # For now, we log the event type
    event_type = event.get('eventType', 'unknown')
    shop_id = event.get('shopId', 'unknown')
    print(f"Processing {event_type} for shop {shop_id}...")
    # Trigger LLM reasoning if needed...

if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    uvicorn.run(app, host="0.0.0.0", port=port)
