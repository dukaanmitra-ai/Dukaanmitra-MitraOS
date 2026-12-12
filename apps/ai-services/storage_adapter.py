"""
Cloud Storage Upload Adapter for DukaanMitra AI Services.

- Production (`NODE_ENV=production` or `DUKAANMITRA_ENV=production`):
  Strictly requires `GCS_UPLOAD_BUCKET` (private Google Cloud Storage bucket).
  Streams uploads directly to `tenants/{tenant_id}/uploads/{filename}` with zero local disk writes.
- Development / Test:
  Uses GCS when `GCS_UPLOAD_BUCKET` is configured; otherwise falls back to an in-memory
  upload store (or local directory only if `ALLOW_LOCAL_UPLOADS=true`) so tests never fail
  due to missing cloud credentials.
"""
from __future__ import annotations

import io
import mimetypes
import os
import re
from typing import Any, Callable, Dict, Optional, Tuple

from db_adapter import is_production

_TENANT_SANITIZE_RE = re.compile(r"[^a-zA-Z0-9_-]")
_CUSTOM_GCS_CLIENT_FACTORY: Optional[Callable[[], Any]] = None
_DEV_MEMORY_UPLOADS: Dict[str, bytes] = {}


def set_gcs_client_factory(factory: Optional[Callable[[], Any]]) -> None:
    """Test hook to inject a fake/mock google.cloud.storage.Client."""
    global _CUSTOM_GCS_CLIENT_FACTORY
    _CUSTOM_GCS_CLIENT_FACTORY = factory


def get_upload_bucket_name() -> str:
    return (
        os.getenv("GCS_UPLOAD_BUCKET", "").strip()
        or os.getenv("UPLOAD_BUCKET", "").strip()
    )


def validate_storage_config() -> str:
    """
    Validates object storage configuration and returns 'gcs' or 'memory'.
    Fails fast in production if GCS_UPLOAD_BUCKET is missing.
    """
    bucket = get_upload_bucket_name()
    if is_production():
        if not bucket:
            raise RuntimeError(
                "GCS_UPLOAD_BUCKET must be configured in production for stateless Cloud Storage uploads."
            )
        return "gcs"
    return "gcs" if bucket else "memory"


def sanitize_tenant_prefix(tenant_id: Optional[str]) -> str:
    raw = (tenant_id or "").strip()
    cleaned = _TENANT_SANITIZE_RE.sub("", raw)[:64]
    return cleaned or "default"


def build_object_key(tenant_id: Optional[str], stored_name: str) -> str:
    safe_tenant = sanitize_tenant_prefix(tenant_id)
    safe_name = os.path.basename(stored_name)
    if not safe_name or safe_name in (".", "..") or "/" in safe_name or "\\" in safe_name:
        raise ValueError("Invalid upload object name")
    return f"tenants/{safe_tenant}/uploads/{safe_name}"


def _get_gcs_client() -> Any:
    if _CUSTOM_GCS_CLIENT_FACTORY is not None:
        return _CUSTOM_GCS_CLIENT_FACTORY()
    try:
        from google.cloud import storage  # type: ignore

        return storage.Client()
    except ImportError as exc:
        raise RuntimeError(
            "google-cloud-storage package is required when GCS_UPLOAD_BUCKET is configured."
        ) from exc


def upload_bytes(
    *,
    tenant_id: Optional[str],
    stored_name: str,
    data: bytes,
    content_type: Optional[str] = None,
) -> Tuple[str, str]:
    """
    Streams upload bytes to GCS under a per-tenant object prefix (`tenants/{tenant_id}/uploads/{stored_name}`).
    Returns `(object_key, storage_uri)`.
    """
    backend = validate_storage_config()
    object_key = build_object_key(tenant_id, stored_name)
    resolved_ct = content_type or mimetypes.guess_type(stored_name)[0] or "application/octet-stream"

    if backend == "gcs":
        bucket_name = get_upload_bucket_name()
        client = _get_gcs_client()
        bucket = client.bucket(bucket_name)
        blob = bucket.blob(object_key)
        stream = io.BytesIO(data)
        blob.upload_from_file(stream, size=len(data), content_type=resolved_ct)
        return object_key, f"gs://{bucket_name}/{object_key}"

    # Non-production dev/test in-memory fallback (zero local disk writes by default)
    _DEV_MEMORY_UPLOADS[object_key] = data
    return object_key, f"memory://{object_key}"
