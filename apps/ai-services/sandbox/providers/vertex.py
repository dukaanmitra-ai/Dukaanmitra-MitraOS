"""
DukaanMitra AI Engineering Sandbox - Google Cloud Vertex AI / Gemini Provider
Uses Google Gen AI SDK for unified enterprise reasoning and multi-modal understanding.
"""

from typing import Dict, Any, List, Optional
from .base import BaseAIModel, ModelProviderError
from ..config import config

class VertexModel(BaseAIModel):
    def __init__(self, model_name: str = config.MODEL_NAME):
        self.model_name = model_name
        self.client = None
        self._init_error: Optional[str] = None
        self._init_client()

    def _init_client(self):
        try:
            from google import genai
            self.client = genai.Client()
        except ImportError as e:
            self.client = None
            self._init_error = f"Google GenAI SDK not installed: {e}"
        except Exception as e:
            self.client = None
            self._init_error = f"Failed to initialize Vertex AI client: {e}"

    def generate(self, prompt: str, system_instruction: str = "") -> str:
        if not self.client:
            raise ModelProviderError(
                provider="vertex",
                message=self._init_error or "Google GenAI SDK not installed or unauthenticated.",
                status_code=503,
            )
        try:
            response = self.client.models.generate_content(
                model=self.model_name,
                contents=prompt,
                config={"system_instruction": system_instruction} if system_instruction else None
            )
            text = getattr(response, "text", None)
            if not isinstance(text, str) or not text.strip():
                raise ModelProviderError(
                    provider="vertex",
                    message=f"Vertex AI ({self.model_name}) returned an empty response.",
                    status_code=502,
                )
            return text
        except ModelProviderError:
            raise
        except Exception as e:
            raise ModelProviderError(
                provider="vertex",
                message=f"Failed to query Vertex AI ({self.model_name}): {e}",
                status_code=502,
                cause=e,
            ) from e

    def generate_recommendation(
        self,
        agent: str,
        question: str,
        evidence: List[Dict[str, Any]],
        context: Dict[str, Any]
    ) -> Dict[str, Any]:
        sys_prompt = (
            f"You are the DukaanMitra '{agent}' specialized retail AI agent. "
            "You serve small Indian shopkeepers (Kirana/MSME). "
            "Follow zero-trust rules: recommendations must be evidence-grounded and actionable. "
            "Sensitive financial write actions require explicit human approval."
        )
        prompt = f"Problem: {question}\nEvidence: {evidence}\nContext: {context}"
        response_text = self.generate(prompt, sys_prompt)

        return {
            "agent": agent,
            "summary": f"Vertex AI Gemini recommendation generated for {agent}.",
            "recommendation": response_text.strip(),
            "action_type": "RECOMMENDATION_ONLY",
            "structured_payload": {"model": self.model_name, "provider": "vertex_ai"},
            "evidence": evidence,
            "confidence_score": 0.96
        }
