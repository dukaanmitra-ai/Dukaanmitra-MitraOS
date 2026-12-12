"""
DukaanMitra AI Engineering Sandbox - Abstract AI Provider Interface
"""

from abc import ABC, abstractmethod
from typing import Dict, Any, List, Optional


class ModelProviderError(Exception):
    """Typed error raised when an AI model provider fails (SDK, config, network, or parse error)."""

    def __init__(
        self,
        provider: str,
        message: str,
        *,
        status_code: int = 502,
        cause: Optional[Exception] = None,
    ):
        super().__init__(message)
        self.provider = provider
        self.message = message
        self.status_code = status_code if status_code in (502, 503) else 502
        self.cause = cause


class BaseAIModel(ABC):
    @abstractmethod
    def generate(self, prompt: str, system_instruction: str = "") -> str:
        """Generates plain text response from the underlying model."""
        pass

    @abstractmethod
    def generate_recommendation(
        self,
        agent: str,
        question: str,
        evidence: List[Dict[str, Any]],
        context: Dict[str, Any]
    ) -> Dict[str, Any]:
        """Generates structured recommendation adhering to DukaanMitra schema."""
        pass
