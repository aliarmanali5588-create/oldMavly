"""Authentication, rate limiting and redaction helpers.

The sidecar is server-to-server only. Every route except `/health` requires the
internal bearer token, compared in constant time. The token is never logged,
never returned, and never placed in a child process argument list.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time
import uuid
from dataclasses import dataclass, field

from fastapi import Header, HTTPException, status

from .config import BenchConfig
from .models import ENGINE_CONTRACT_VERSION


def new_run_id() -> str:
    return f"ohb_{uuid.uuid4().hex[:20]}"


def require_bearer(config: BenchConfig, authorization: str | None) -> None:
    if config.internal_token is None:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={"code": "BENCH_NOT_CONFIGURED", "message": "The benchmark service is not configured."},
        )
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "UNAUTHENTICATED", "message": "A bearer token is required."},
        )
    supplied = authorization.removeprefix("Bearer ").strip()
    supplied_digest = hashlib.sha256(supplied.encode("utf-8")).digest()
    expected_digest = hashlib.sha256(config.internal_token.encode("utf-8")).digest()
    if not hmac.compare_digest(supplied_digest, expected_digest):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"code": "UNAUTHENTICATED", "message": "A valid bearer token is required."},
        )


def bearer_header(authorization: str | None = Header(default=None)) -> str | None:
    return authorization


def require_engine_contract(version: str | None) -> None:
    if version != ENGINE_CONTRACT_VERSION:
        raise HTTPException(
            status_code=status.HTTP_412_PRECONDITION_FAILED,
            detail={
                "code": "ENGINE_CONTRACT_MISMATCH",
                "message": "A supported generation-engine contract version is required.",
            },
        )


@dataclass
class SlidingWindowRateLimiter:
    """Bounded per-process request window.

    This is a defence-in-depth limit for a single sidecar replica. The durable
    boundary is Mavly's admin-only route plus the sidecar's concurrency cap.
    """

    limit: int
    window_seconds: float = 60.0
    _events: list[float] = field(default_factory=list)

    def allow(self) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        self._events = [event for event in self._events if event > cutoff]
        if len(self._events) >= self.limit:
            return False
        self._events.append(now)
        return True


_SECRET_ENV_MARKERS = (
    "OPENROUTER_API_KEY",
    "E2B_API_KEY",
    "MAVLY_OPENHANDS_BENCH_TOKEN",
)


def redact(text: str, secrets: list[str | None]) -> str:
    """Remove exact secret values and obvious provider key shapes from text."""
    cleaned = text
    for secret in secrets:
        if secret and len(secret) >= 8:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    cleaned = re.sub(r"sk-or-v1-[A-Za-z0-9]{8,}", "[REDACTED]", cleaned)
    cleaned = re.sub(r"e2b_[A-Za-z0-9]{8,}", "[REDACTED]", cleaned)
    return cleaned


def redact_env_dump(text: str) -> str:
    """Remove `NAME=value` lines for credential-shaped names."""
    lines: list[str] = []
    for line in text.splitlines():
        matched = any(marker in line for marker in _SECRET_ENV_MARKERS)
        lines.append("[REDACTED ENV LINE]" if matched else line)
    return "\n".join(lines)
