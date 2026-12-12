"""
DukaanMitra AI Engineering Sandbox - Configuration Module
"""

import os

class SandboxConfig:
    EXECUTION_MODE = os.getenv("EXECUTION_MODE", "sandbox")
    MODEL_PROVIDER = os.getenv("MODEL_PROVIDER", "mock").lower()  # groq | ollama | vertex | mock
    MODEL_NAME = os.getenv("MODEL_NAME", "gemini-3.8-flash")

    # Groq Cloud Inference (Llama-3.3-70b-versatile)
    GROQ_API_KEY = os.getenv("GROQ_API_KEY", "")
    GROQ_MODEL = os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile")
    GROQ_BASE_URL = os.getenv("GROQ_BASE_URL", "https://api.groq.com/openai/v1")
    GROQ_TIMEOUT_SECONDS = float(os.getenv("GROQ_TIMEOUT_SECONDS", "30"))

    # Local open-source AI (Ollama)
    OLLAMA_BASE_URL = os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
    OLLAMA_MODEL = os.getenv("OLLAMA_MODEL", "qwen2.5:7b")

    # Google Cloud Vertex AI
    GOOGLE_CLOUD_PROJECT = os.getenv("GOOGLE_CLOUD_PROJECT", "")
    GOOGLE_CLOUD_LOCATION = os.getenv("GOOGLE_CLOUD_LOCATION", "global")
    GOOGLE_GENAI_USE_ENTERPRISE = os.getenv("GOOGLE_GENAI_USE_ENTERPRISE", "True").lower() == "true"

    # In-process action dispatcher & optional n8n webhook dispatch
    N8N_WEBHOOK_BASE_URL = os.getenv("N8N_WEBHOOK_BASE_URL", "")
    N8N_WEBHOOK_URLS = os.getenv("N8N_WEBHOOK_URLS", "")
    N8N_WEBHOOK_SECRET = os.getenv("N8N_WEBHOOK_SECRET", "")
    DISPATCH_TIMEOUT_SECONDS = min(float(os.getenv("DISPATCH_TIMEOUT_SECONDS", "10")), 10.0)

    # Database
    DATABASE_URL = os.getenv("DATABASE_URL", "postgresql://dukaanmitra:sandbox_pass@localhost:5432/dukaanmitra_sandbox")

    # Security Guardrails
    DENY_BY_DEFAULT = True
    MAX_UNAPPROVED_SPENDING = 0  # Zero financial transaction without explicit human approval
    AUDIT_RETENTION_DAYS = 365

    @classmethod
    def is_production(cls) -> bool:
        exec_mode = os.getenv("EXECUTION_MODE", cls.EXECUTION_MODE).strip().lower()
        node_env = os.getenv("NODE_ENV", "").strip().lower()
        return exec_mode == "production" or node_env == "production"

config = SandboxConfig()
