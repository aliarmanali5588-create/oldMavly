"""Request/response models for the OpenHands benchmark sidecar.

Extra fields are forbidden everywhere: a request may not smuggle a model id,
a command, a path, an environment variable, a budget override or an E2B
template. Only the prompt and a cosmetic project name are accepted.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .config import MAX_PROMPT_CHARS


class GenerateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    prompt: str = Field(min_length=20, max_length=MAX_PROMPT_CHARS)
    projectName: str | None = Field(default=None, max_length=60)

    @field_validator("prompt")
    @classmethod
    def _prompt_is_text(cls, value: str) -> str:
        if "\x00" in value:
            raise ValueError("prompt contains a null byte")
        # Control characters other than tab/newline/carriage return are refused.
        for character in value:
            if ord(character) < 9 or (13 < ord(character) < 32):
                raise ValueError("prompt contains unsupported control characters")
        if not value.strip():
            raise ValueError("prompt must contain text")
        return value

    @field_validator("projectName")
    @classmethod
    def _project_name_is_safe(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned:
            return None
        if not all(character.isalnum() or character in " -_" for character in cleaned):
            raise ValueError("projectName may contain letters, numbers, spaces, '-' and '_'")
        return cleaned


class RunStatusResponse(BaseModel):
    ok: bool
    runId: str
    status: Literal["queued", "running", "finished", "failed", "cancelled"]
    createdAt: str
    startedAt: str | None = None
    finishedAt: str | None = None
    elapsedMs: int | None = None
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None


class HealthResponse(BaseModel):
    ok: bool
    service: str
    version: str
    ready: bool
    enabled: bool
    problems: list[str]
