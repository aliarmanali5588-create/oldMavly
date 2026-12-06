"""Strict request/response models for Bench and Mavly Engine V1.

The benchmark accepts only a prompt and cosmetic project name. Engine V1 also
accepts server-derived run/project identity, a fixed model/framework and bounded
limits. Neither contract accepts commands, paths, environment values or an E2B
template from a caller.
"""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .config import (
    MAX_CAPTURE_FILE_BYTES,
    MAX_CAPTURE_TOTAL_BYTES,
    MAX_CAPTURED_FILES,
    MAX_PROMPT_CHARS,
    MAX_WALL_CLOCK_SECONDS,
    MODEL_ID,
)

ENGINE_CONTRACT_VERSION = "2026-12-06.v1"
EngineFramework = Literal["next-app-router", "react-vite"]
EngineFailureClass = Literal[
    "not_configured",
    "unavailable",
    "invalid_input",
    "quota_exceeded",
    "agent_failed",
    "agent_timeout",
    "install_failed",
    "build_failed",
    "runtime_failed",
    "health_failed",
    "cancelled",
    "cleanup_failed",
    "internal",
]


class EngineLimits(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    maxWallClockMs: int = Field(ge=120_000, le=min(300_000, MAX_WALL_CLOCK_SECONDS * 1_000))
    maxProviderAttempts: int = Field(ge=1, le=24)
    maxFiles: int = Field(ge=1, le=80)
    maxFileBytes: int = Field(ge=1, le=MAX_CAPTURE_FILE_BYTES)
    maxTotalBytes: int = Field(ge=1, le=min(1_500_000, MAX_CAPTURE_TOTAL_BYTES))


class EngineModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    id: Literal[MODEL_ID]
    provider: Literal["openrouter"]


class EngineRequestV1(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contractVersion: Literal[ENGINE_CONTRACT_VERSION]
    projectId: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    runId: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")
    prompt: str = Field(min_length=200, max_length=MAX_PROMPT_CHARS)
    projectType: Literal["website"]
    framework: EngineFramework
    model: EngineModel
    limits: EngineLimits
    idempotencyKey: str = Field(min_length=1, max_length=128, pattern=r"^[A-Za-z0-9_-]+$")

    @field_validator("prompt")
    @classmethod
    def _prompt_is_text(cls, value: str) -> str:
        if "\x00" in value or any(
            ord(character) < 9 or 13 < ord(character) < 32 for character in value
        ):
            raise ValueError("prompt contains unsupported control characters")
        return value


class EngineCheckV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    status: Literal["passed", "failed", "skipped", "not_run"]
    detail: str | None = Field(max_length=2_000)
    durationMs: int | None = Field(ge=0)


class EngineFileV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    path: str = Field(min_length=1, max_length=512)
    content: str
    bytes: int = Field(ge=0)

    @field_validator("path")
    @classmethod
    def _path_is_safe(cls, value: str) -> str:
        if (
            value.startswith("/")
            or "\\" in value
            or ":" in value
            or any(ord(character) < 32 or ord(character) == 127 for character in value)
        ):
            raise ValueError("file path is invalid")
        segments = value.split("/")
        if any(segment in {"", ".", ".."} for segment in segments):
            raise ValueError("file path is invalid")
        lower = [segment.lower() for segment in segments]
        basename = lower[-1]
        if (
            any(
                segment
                in {".mavly", ".git", "node_modules", ".next", ".vercel"}
                for segment in lower
            )
            or basename == ".env"
            or basename.startswith(".env.")
            or basename
            in {".npmrc", ".pypirc", "credentials", "id_rsa", "id_ed25519"}
            or basename.endswith((".pem", ".key", ".p12", ".pfx", ".keystore"))
        ):
            raise ValueError("file path is not a generated source file")
        return value

    @model_validator(mode="after")
    def _byte_count_matches(self) -> "EngineFileV1":
        if len(self.content.encode("utf-8")) != self.bytes:
            raise ValueError("file byte length does not match its UTF-8 content")
        return self


class EngineVerificationV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    install: EngineCheckV1
    build: EngineCheckV1
    runtime: EngineCheckV1
    health: EngineCheckV1


class EngineUsageV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    providerRequests: int = Field(ge=0)
    promptTokens: int | None = Field(ge=0)
    completionTokens: int | None = Field(ge=0)
    costUsd: float | None = Field(ge=0)
    costKnown: bool

    @model_validator(mode="after")
    def _cost_truthful(self) -> "EngineUsageV1":
        if self.costKnown != (self.costUsd is not None):
            raise ValueError("costKnown must match whether costUsd is available")
        return self


class EngineTimingV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    totalMs: int | None = Field(ge=0)
    initMs: int | None = Field(ge=0)
    agentMs: int | None = Field(ge=0)
    installMs: int | None = Field(ge=0)
    buildMs: int | None = Field(ge=0)
    runtimeMs: int | None = Field(ge=0)
    healthMs: int | None = Field(ge=0)
    cleanupMs: int | None = Field(ge=0)


class EngineFailureV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    class_: EngineFailureClass = Field(alias="class")
    message: str = Field(min_length=1, max_length=500)
    detail: str | None = Field(default=None, max_length=1_500)


class EngineResultV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    contractVersion: Literal[ENGINE_CONTRACT_VERSION]
    status: Literal["completed", "failed", "cancelled"]
    files: list[EngineFileV1] = Field(max_length=MAX_CAPTURED_FILES)
    verification: EngineVerificationV1
    usage: EngineUsageV1
    timing: EngineTimingV1
    failure: EngineFailureV1 | None
    cleanupScheduled: bool

    @model_validator(mode="after")
    def _success_requires_evidence(self) -> "EngineResultV1":
        if self.status == "completed":
            if self.failure is not None or not self.files or not self.cleanupScheduled:
                raise ValueError("completed results require files, cleanup and no failure")
            if self.usage.providerRequests < 1:
                raise ValueError("completed results require a measured provider request")
            if any(
                check.status != "passed"
                for check in (
                    self.verification.install,
                    self.verification.build,
                    self.verification.runtime,
                    self.verification.health,
                )
            ):
                raise ValueError("completed results require every verification to pass")
        elif self.failure is None:
            raise ValueError("failed and cancelled results require a failure")
        elif self.status == "cancelled" and self.failure.class_ != "cancelled":
            raise ValueError("cancelled results require a cancelled failure")
        elif self.status == "failed" and self.failure.class_ == "cancelled":
            raise ValueError("failed results cannot report a cancelled failure")
        return self


class EngineRunResponseV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    contractVersion: Literal[ENGINE_CONTRACT_VERSION]
    runId: str
    status: Literal["queued", "running"]
    createdAt: str


class EngineStatusResponseV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    contractVersion: Literal[ENGINE_CONTRACT_VERSION]
    runId: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"]
    createdAt: str
    startedAt: str | None
    finishedAt: str | None
    elapsedMs: int | None = Field(ge=0)
    result: EngineResultV1 | None
    failure: EngineFailureV1 | None


class EngineCancelResponseV1(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    contractVersion: Literal[ENGINE_CONTRACT_VERSION]
    runId: str
    status: Literal["queued", "running", "completed", "failed", "cancelled"]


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
