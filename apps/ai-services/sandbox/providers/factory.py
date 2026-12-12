"""
DukaanMitra AI Engineering Sandbox - Model Provider Factory
Decouples business orchestration from the underlying AI model.
"""

import os
from typing import Optional
from .base import BaseAIModel, ModelProviderError
from .groq import GroqModel
from .mock import MockModel
from .ollama import OllamaModel
from .vertex import VertexModel
from ..config import config

SUPPORTED_PROVIDERS = ("groq", "ollama", "vertex", "mock")


def get_model(provider: Optional[str] = None) -> BaseAIModel:
    raw_provider = provider if provider is not None else os.getenv("MODEL_PROVIDER", config.MODEL_PROVIDER)
    selected_provider = (raw_provider or "").strip().lower()

    if selected_provider == "groq":
        return GroqModel()
    if selected_provider == "ollama":
        return OllamaModel()
    if selected_provider == "vertex":
        return VertexModel()
    if selected_provider == "mock":
        if config.is_production():
            raise ModelProviderError(
                provider="mock",
                message=(
                    "MODEL_PROVIDER='mock' is forbidden in production. "
                    "Configure MODEL_PROVIDER='groq' with GROQ_API_KEY."
                ),
                status_code=503,
            )
        return MockModel()

    raise ModelProviderError(
        provider=selected_provider or "unknown",
        message=(
            f"Unsupported or misconfigured MODEL_PROVIDER '{selected_provider}'. "
            f"Explicitly configure one of: {', '.join(SUPPORTED_PROVIDERS)}."
        ),
        status_code=503,
    )
