"""
DukaanMitra AI Engineering Sandbox - Groq Cloud Model Provider
Uses Groq's OpenAI-compatible Chat Completions API with llama-3.3-70b-versatile
and strict structured JSON parsing (zero external SDK dependencies).
"""

import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional

from .base import BaseAIModel, ModelProviderError
from ..config import config


class GroqModel(BaseAIModel):
    def __init__(
        self,
        api_key: Optional[str] = None,
        model_name: Optional[str] = None,
        base_url: Optional[str] = None,
        timeout_seconds: Optional[float] = None,
    ):
        resolved_key = api_key if api_key is not None else (os.getenv("GROQ_API_KEY") or config.GROQ_API_KEY)
        self.api_key = (resolved_key or "").strip()
        self.model_name = model_name or os.getenv("GROQ_MODEL") or config.GROQ_MODEL
        self.base_url = (base_url or os.getenv("GROQ_BASE_URL") or config.GROQ_BASE_URL).rstrip("/")
        self.timeout_seconds = float(
            timeout_seconds if timeout_seconds is not None else config.GROQ_TIMEOUT_SECONDS
        )

        if not self.api_key:
            raise ModelProviderError(
                provider="groq",
                message="GROQ_API_KEY is not configured.",
                status_code=503,
            )

    def _chat_completion(
        self,
        messages: List[Dict[str, str]],
        *,
        response_format: Optional[Dict[str, Any]] = None,
    ) -> str:
        url = f"{self.base_url}/chat/completions"
        payload: Dict[str, Any] = {
            "model": self.model_name,
            "messages": messages,
            "temperature": 0.2,
        }
        if response_format is not None:
            payload["response_format"] = response_format

        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.api_key}",
            },
            method="POST",
        )

        try:
            with urllib.request.urlopen(req, timeout=self.timeout_seconds) as response:
                raw_body = response.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            err_body = ""
            try:
                err_body = e.read().decode("utf-8", errors="replace")[:300]
            except Exception:
                err_body = str(e)
            status_code = 503 if e.code in (429, 503, 504) else 502
            raise ModelProviderError(
                provider="groq",
                message=f"Groq API returned HTTP {e.code}: {err_body}",
                status_code=status_code,
                cause=e,
            ) from e
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            raise ModelProviderError(
                provider="groq",
                message=f"Unable to reach Groq API ({self.base_url}): {e}",
                status_code=503,
                cause=e,
            ) from e
        except Exception as e:
            raise ModelProviderError(
                provider="groq",
                message=f"Unexpected Groq client error: {e}",
                status_code=502,
                cause=e,
            ) from e

        try:
            data = json.loads(raw_body)
            choices = data.get("choices")
            if not isinstance(choices, list) or not choices:
                raise ValueError("Missing 'choices' array in Groq response")
            content = choices[0].get("message", {}).get("content")
            if not isinstance(content, str) or not content.strip():
                raise ValueError("Empty content in Groq chat completion choice")
            return content.strip()
        except (json.JSONDecodeError, ValueError, KeyError, TypeError) as e:
            raise ModelProviderError(
                provider="groq",
                message=f"Failed to parse Groq API response: {e}",
                status_code=502,
                cause=e,
            ) from e

    def generate(self, prompt: str, system_instruction: str = "") -> str:
        messages: List[Dict[str, str]] = []
        if system_instruction:
            messages.append({"role": "system", "content": system_instruction})
        messages.append({"role": "user", "content": prompt})
        return self._chat_completion(messages)

    def generate_recommendation(
        self,
        agent: str,
        question: str,
        evidence: List[Dict[str, Any]],
        context: Dict[str, Any],
    ) -> Dict[str, Any]:
        sys_prompt = (
            f"You are the DukaanMitra '{agent}' specialized retail AI agent serving Indian Kirana/MSME shops. "
            "Respond ONLY with a valid JSON object matching this exact schema: "
            '{"summary": string, "recommendation": string, "action_type": string, '
            '"structured_payload": object, "confidence_score": number (0.0 to 1.0), '
            '"evidence": [{"source": string, "key": string, "value": any, "confidence": number}]}. '
            "Never execute direct financial transactions without human approval."
        )
        user_prompt = (
            f"Agent: {agent}\n"
            f"Problem: {question}\n"
            f"Evidence: {json.dumps(evidence, ensure_ascii=False, default=str)}\n"
            f"Context: {json.dumps(context, ensure_ascii=False, default=str)}"
        )
        raw_content = self._chat_completion(
            [
                {"role": "system", "content": sys_prompt},
                {"role": "user", "content": user_prompt},
            ],
            response_format={"type": "json_object"},
        )

        # Strip optional markdown code fences if a model wraps JSON anyway
        cleaned = raw_content.strip()
        if cleaned.startswith("```"):
            lines = cleaned.splitlines()
            if len(lines) >= 3 and lines[-1].strip().startswith("```"):
                cleaned = "\n".join(lines[1:-1]).strip()

        try:
            parsed = json.loads(cleaned)
        except json.JSONDecodeError as e:
            raise ModelProviderError(
                provider="groq",
                message=f"Groq model returned non-JSON recommendation payload: {e}",
                status_code=502,
                cause=e,
            ) from e

        if not isinstance(parsed, dict):
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation payload must be a JSON object.",
                status_code=502,
            )

        summary = parsed.get("summary")
        recommendation = parsed.get("recommendation")
        action_type = parsed.get("action_type")
        structured_payload = parsed.get("structured_payload", {})
        confidence_score = parsed.get("confidence_score", 0.9)
        parsed_evidence = parsed.get("evidence", evidence)

        if not isinstance(summary, str) or not summary.strip():
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation JSON missing non-empty 'summary'.",
                status_code=502,
            )
        if not isinstance(recommendation, str) or not recommendation.strip():
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation JSON missing non-empty 'recommendation'.",
                status_code=502,
            )
        if not isinstance(action_type, str) or not action_type.strip():
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation JSON missing non-empty 'action_type'.",
                status_code=502,
            )
        if not isinstance(structured_payload, dict):
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation 'structured_payload' must be a JSON object.",
                status_code=502,
            )
        try:
            confidence_val = float(confidence_score)
        except (TypeError, ValueError) as e:
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation 'confidence_score' must be numeric.",
                status_code=502,
                cause=e,
            ) from e

        if not (0.0 <= confidence_val <= 1.0):
            raise ModelProviderError(
                provider="groq",
                message="Groq recommendation 'confidence_score' must be between 0.0 and 1.0.",
                status_code=502,
            )

        if not isinstance(parsed_evidence, list):
            parsed_evidence = evidence

        return {
            "agent": agent,
            "summary": summary.strip(),
            "recommendation": recommendation.strip(),
            "action_type": action_type.strip(),
            "structured_payload": structured_payload,
            "evidence": parsed_evidence,
            "confidence_score": confidence_val,
        }
