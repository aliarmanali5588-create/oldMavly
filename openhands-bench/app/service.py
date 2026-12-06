"""FastAPI supervisor for the OpenHands benchmark sidecar.

The HTTP layer never runs the agent. It authenticates, validates, bounds
concurrency, spawns one worker process per run, relays progress, and can kill a
run plus its sandbox. Results live in memory only; nothing is persisted in
Supabase or any database.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import signal
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import ValidationError

from .config import (
    MODEL_ID,
    OPENROUTER_CHAT_COMPLETIONS_URL,
    SERVICE_NAME,
    SERVICE_VERSION,
    BenchConfig,
    parse_config,
)
from .e2b_sandbox import E2BSandbox
from .models import (
    ENGINE_CONTRACT_VERSION,
    EngineCancelResponseV1,
    EngineRequestV1,
    EngineResultV1,
    EngineRunResponseV1,
    EngineStatusResponseV1,
    GenerateRequest,
    HealthResponse,
    RunStatusResponse,
)
from .security import (
    SlidingWindowRateLimiter,
    new_run_id,
    redact,
    redact_env_dump,
    require_bearer,
    require_engine_contract,
)

logger = logging.getLogger("openhands_bench")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

MAX_RETAINED_RUNS = 50
RUN_RETENTION_SECONDS = 3_600
STDERR_LIMIT = 12_000
WORKER_GRACE_SECONDS = 45
# Keep closed until a reviewed sandbox policy constrains untrusted egress.
UNTRUSTED_EXECUTION_EGRESS_VERIFIED = False


@dataclass
class RunRecord:
    run_id: str
    status: str
    created_at: float
    request: dict[str, Any]
    engine_request: bool = False
    engine_scope: str | None = None
    engine_request_hash: str | None = None
    engine_result: dict[str, Any] | None = None
    cleanup_scheduled: bool = False
    started_at: float | None = None
    finished_at: float | None = None
    result: dict[str, Any] | None = None
    error: dict[str, Any] | None = None
    sandbox_id: str | None = None
    process: asyncio.subprocess.Process | None = None
    task: asyncio.Task[None] | None = None
    stderr_tail: str = ""
    cancel_requested: bool = False
    stages: list[str] = field(default_factory=list)

    def iso(self, value: float | None) -> str | None:
        if value is None:
            return None
        return datetime.fromtimestamp(value, tz=timezone.utc).isoformat()


class RunRegistry:
    def __init__(self) -> None:
        self._runs: dict[str, RunRecord] = {}
        self._idempotency: dict[str, tuple[str, str]] = {}
        self._lock = asyncio.Lock()

    async def add(self, record: RunRecord) -> None:
        async with self._lock:
            self._runs[record.run_id] = record
            self._prune_locked()

    async def reserve_engine(
        self,
        record: RunRecord,
        *,
        scope: str,
        request_hash: str,
        max_active: int,
    ) -> tuple[RunRecord, bool]:
        async with self._lock:
            existing = self._idempotency.get(scope)
            if existing is not None:
                existing_hash, existing_run_id = existing
                existing_record = self._runs.get(existing_run_id)
                if existing_record is not None:
                    if existing_hash != request_hash:
                        raise IdempotencyConflict
                    return existing_record, False
                self._idempotency.pop(scope, None)

            active = sum(run.status in {"queued", "running"} for run in self._runs.values())
            if active >= max_active:
                raise RunCapacityExceeded

            self._runs[record.run_id] = record
            self._idempotency[scope] = (request_hash, record.run_id)
            self._prune_locked()
            return record, True

    async def get(self, run_id: str) -> RunRecord | None:
        async with self._lock:
            return self._runs.get(run_id)

    async def active_count(self) -> int:
        async with self._lock:
            return sum(
                1 for run in self._runs.values() if run.status in {"queued", "running"}
            )

    async def all_runs(self) -> list[RunRecord]:
        async with self._lock:
            return list(self._runs.values())

    async def prune(self) -> None:
        async with self._lock:
            self._prune_locked()

    def _prune_locked(self) -> None:
        now = time.time()
        finished = [
            run
            for run in self._runs.values()
            if run.status in {"finished", "failed", "cancelled"}
            and now - (run.finished_at or run.created_at) > RUN_RETENTION_SECONDS
        ]
        for run in finished:
            self._runs.pop(run.run_id, None)
            self._remove_idempotency_for(run.run_id)
        if len(self._runs) > MAX_RETAINED_RUNS:
            ordered = sorted(self._runs.values(), key=lambda run: run.created_at)
            for run in ordered[: len(self._runs) - MAX_RETAINED_RUNS]:
                if run.status not in {"queued", "running"}:
                    self._runs.pop(run.run_id, None)
                    self._remove_idempotency_for(run.run_id)

    def _remove_idempotency_for(self, run_id: str) -> None:
        for scope, (_, mapped_run_id) in list(self._idempotency.items()):
            if mapped_run_id == run_id:
                self._idempotency.pop(scope, None)


class IdempotencyConflict(Exception):
    pass


class RunCapacityExceeded(Exception):
    pass


class EngineCleanupUnconfirmed(Exception):
    pass


def _validated_engine_result(raw: dict[str, Any], record: RunRecord) -> dict[str, Any]:
    result = EngineResultV1.model_validate(raw)
    limits = record.request.get("limits")
    if not isinstance(limits, dict):
        raise ValueError("the engine request limits are missing")
    files = result.files
    if len(files) > int(limits.get("maxFiles", 0)):
        raise ValueError("the engine exceeded its file-count limit")
    total_bytes = 0
    for file in files:
        if file.bytes > int(limits.get("maxFileBytes", 0)):
            raise ValueError("the engine exceeded its per-file byte limit")
        total_bytes += file.bytes
    if total_bytes > int(limits.get("maxTotalBytes", 0)):
        raise ValueError("the engine exceeded its total byte limit")
    if result.usage.providerRequests > int(limits.get("maxProviderAttempts", 0)):
        raise ValueError("the engine exceeded its provider-request limit")
    if result.status == "completed" and not record.cleanup_scheduled:
        raise EngineCleanupUnconfirmed
    return result.model_dump(mode="json", by_alias=True)


class BenchService:
    def __init__(self) -> None:
        self.config: BenchConfig = parse_config()
        self.registry = RunRegistry()
        self.rate_limiter = SlidingWindowRateLimiter(self.config.max_requests_per_minute)
        self.semaphore = asyncio.Semaphore(self.config.max_concurrent_runs)
        self.root = os.environ.get("OPENHANDS_BENCH_ROOT") or os.getcwd()

    # ── process execution ───────────────────────────────────────────────────
    async def start_run(self, request: GenerateRequest) -> RunRecord:
        record = RunRecord(
            run_id=new_run_id(),
            status="queued",
            created_at=time.time(),
            request={
                "prompt": request.prompt,
                "projectName": request.projectName,
                "runId": "pending",
            },
        )
        record.request["runId"] = record.run_id
        await self.registry.add(record)
        record.task = asyncio.create_task(self._execute(record))
        return record

    async def start_engine_run(self, request: EngineRequestV1) -> tuple[RunRecord, bool]:
        payload = request.model_dump(mode="json")
        serialized = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True)
        scope = hashlib.sha256(
            f"{request.projectId}:{request.idempotencyKey}".encode("utf-8")
        ).hexdigest()
        request_hash = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
        record = RunRecord(
            run_id=new_run_id(),
            status="queued",
            created_at=time.time(),
            request={
                "prompt": request.prompt,
                "projectName": None,
                "runId": request.runId,
                "projectId": request.projectId,
                "framework": request.framework,
                "limits": request.limits.model_dump(mode="json"),
                "engineRequest": True,
            },
            engine_request=True,
            engine_scope=scope,
            engine_request_hash=request_hash,
        )
        try:
            reserved, created = await self.registry.reserve_engine(
                record,
                scope=scope,
                request_hash=request_hash,
                max_active=self.config.max_concurrent_runs,
            )
        except IdempotencyConflict:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "IDEMPOTENCY_CONFLICT",
                    "message": "That idempotency key was already used for a different request.",
                },
            )
        except RunCapacityExceeded:
            raise HTTPException(
                status_code=429,
                detail={
                    "code": "CONCURRENCY_LIMIT",
                    "message": "The generation engine is at its concurrency limit.",
                },
            )
        if created:
            reserved.task = asyncio.create_task(self._execute(reserved))
        return reserved, created

    async def _execute(self, record: RunRecord) -> None:
        async with self.semaphore:
            if record.cancel_requested:
                record.status = "cancelled"
                record.finished_at = time.time()
                return
            record.status = "running"
            record.started_at = time.time()
            env = os.environ.copy()
            env["PYTHONUNBUFFERED"] = "1"
            try:
                process = await asyncio.create_subprocess_exec(
                    sys.executable,
                    "-m",
                    "app.worker",
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=self.root,
                    env=env,
                    start_new_session=True,
                    # One JSON line can carry the bounded file capture; the
                    # default 64 KiB StreamReader limit would reject it.
                    limit=16 * 1024 * 1024,
                )
            except Exception as error:
                record.status = "failed"
                record.error = {
                    "code": "WORKER_SPAWN_FAILED",
                    "message": f"The benchmark worker could not start ({type(error).__name__}).",
                }
                record.finished_at = time.time()
                return
            record.process = process
            assert process.stdin is not None
            try:
                process.stdin.write(json.dumps(record.request).encode("utf-8"))
                await process.stdin.drain()
                process.stdin.close()
            except Exception as error:
                record.error = {
                    "code": "WORKER_HANDSHAKE_FAILED",
                    "message": f"The worker did not accept its request ({type(error).__name__}).",
                }
                await self._stop_process(record, kill_sandbox=False)
                record.finished_at = time.time()
                return

            stderr_task = asyncio.create_task(self._consume_stderr(record, process))
            try:
                await asyncio.wait_for(
                    self._consume_stdout(record, process),
                    timeout=float(
                        min(
                            self.config.wall_clock_seconds,
                            int(record.request.get("limits", {}).get("maxWallClockMs", 0) / 1_000)
                            if record.engine_request
                            else self.config.wall_clock_seconds,
                        )
                        + WORKER_GRACE_SECONDS
                    ),
                )
            except asyncio.TimeoutError:
                record.error = {
                    "code": "WALL_CLOCK_EXCEEDED",
                    "message": "The run exceeded the sidecar wall-clock budget and was stopped.",
                }
                await self._stop_process(record, kill_sandbox=True)
            except asyncio.CancelledError:
                record.error = {
                    "code": "RUN_CANCELLED",
                    "message": "The run was cancelled.",
                }
                await self._stop_process(record, kill_sandbox=True)
                raise
            except Exception as error:
                record.error = {
                    "code": "SUPERVISOR_ERROR",
                    "message": f"The supervisor could not complete the run ({type(error).__name__}).",
                }
                await self._stop_process(record, kill_sandbox=True)
            finally:
                stderr_task.cancel()
                try:
                    await stderr_task
                except asyncio.CancelledError:
                    pass
                except Exception:
                    pass
                try:
                    await process.wait()
                except Exception:
                    pass
                if record.cancel_requested:
                    record.status = "cancelled"
                    if record.error is None:
                        record.error = {
                            "code": "RUN_CANCELLED",
                            "message": "The run was cancelled.",
                        }
                elif record.result is not None:
                    record.status = "finished" if record.result.get("ok") else "failed"
                elif record.status not in {"cancelled"}:
                    record.status = "failed"
                    if record.error is None:
                        record.error = {
                            "code": "WORKER_EXITED_WITHOUT_RESULT",
                            "message": "The worker exited before returning a result.",
                            "detail": _safe_stderr(record.stderr_tail, self.config)[-2_000:],
                        }
                if record.result is None and record.error is None:
                    record.error = {
                        "code": "WORKER_EXITED_WITHOUT_RESULT",
                        "message": "The worker exited before returning a result.",
                    }
                record.finished_at = time.time()
                if record.engine_request and record.engine_result is None:
                    record.engine_result = _failed_engine_result(
                        failure_class=_engine_failure_class(record.error, record.cancel_requested),
                        message=_safe_engine_failure_message(record.error, record.cancel_requested),
                        cleanup_scheduled=record.cleanup_scheduled,
                    )
                await self.registry.prune()

    async def _consume_stdout(
        self, record: RunRecord, process: asyncio.subprocess.Process
    ) -> None:
        assert process.stdout is not None
        while True:
            line = await process.stdout.readline()
            if not line:
                return
            text = line.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            try:
                event = json.loads(text)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue
            event_type = event.get("type")
            if event_type == "sandbox":
                sandbox_id = event.get("sandboxId")
                if isinstance(sandbox_id, str):
                    record.sandbox_id = sandbox_id
            elif event_type == "cleanup":
                record.cleanup_scheduled = event.get("scheduled") is True
            elif event_type == "stage":
                stage = event.get("stage")
                if isinstance(stage, str):
                    record.stages.append(stage)
            elif event_type == "result":
                result = event.get("result")
                if isinstance(result, dict):
                    record.result = result
                    if record.engine_request:
                        raw_engine_result = result.get("engineResult")
                        if isinstance(raw_engine_result, dict):
                            try:
                                record.engine_result = _validated_engine_result(
                                    raw_engine_result, record
                                )
                            except EngineCleanupUnconfirmed:
                                record.error = {
                                    "code": "CLEANUP_FAILED",
                                    "message": "The isolated workspace could not be confirmed terminated.",
                                }
                                record.engine_result = _failed_engine_result(
                                    failure_class="cleanup_failed",
                                    message=record.error["message"],
                                    cleanup_scheduled=record.cleanup_scheduled,
                                )
                            except Exception:
                                record.error = {
                                    "code": "ENGINE_RESULT_INVALID",
                                    "message": "The OpenHands worker returned an invalid engine result.",
                                }
                        else:
                            record.error = {
                                "code": "ENGINE_RESULT_MISSING",
                                "message": "The OpenHands worker did not return an engine result.",
                            }
            elif event_type == "error":
                record.error = {
                    "code": str(event.get("code") or "BENCH_RUN_FAILED")[:80],
                    "message": str(event.get("message") or "The benchmark run failed.")[:500],
                }

    async def _consume_stderr(
        self, record: RunRecord, process: asyncio.subprocess.Process
    ) -> None:
        assert process.stderr is not None
        while True:
            chunk = await process.stderr.read(2_048)
            if not chunk:
                return
            text = chunk.decode("utf-8", errors="replace")
            record.stderr_tail = (record.stderr_tail + text)[-STDERR_LIMIT:]

    async def _stop_process(self, record: RunRecord, *, kill_sandbox: bool) -> None:
        process = record.process
        if process is not None and process.returncode is None:
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
            except Exception:
                try:
                    process.kill()
                except Exception:
                    pass
            try:
                await asyncio.wait_for(process.wait(), timeout=10)
            except Exception:
                pass
        if kill_sandbox and record.sandbox_id and self.config.e2b_api_key:
            record.cleanup_scheduled = await asyncio.to_thread(
                E2BSandbox.kill_by_id, record.sandbox_id, self.config.e2b_api_key
            )

    async def cancel_run(self, record: RunRecord) -> None:
        if record.status not in {"queued", "running"}:
            return
        # Do NOT cancel the asyncio task: killing the process lets the normal
        # stdout-EOF/finally path record `cancelled` and clean up. Cancelling the
        # task would interrupt awaits inside that finally block.
        record.cancel_requested = True
        if record.status == "queued" and record.process is None:
            record.status = "cancelled"
            record.finished_at = time.time()
            return
        await self._stop_process(record, kill_sandbox=True)

    # ── preflight ───────────────────────────────────────────────────────────
    async def preflight(self, *, live_model: bool, live_sandbox: bool) -> dict[str, Any]:
        checks: dict[str, Any] = {
            "configured": self.config.ready,
            "problems": list(self.config.problems),
            "model": MODEL_ID,
        }
        try:
            from .sdk_runtime import ensure_sdk, installed_versions

            ensure_sdk()
            # Import the adapter/tool modules too: a broken custom executor is a
            # readiness failure, not something to discover mid-generation.
            from .e2b_workspace import E2BWorkspace  # noqa: F401
            from .tools import E2BFileEditorExecutor, E2BTerminalExecutor  # noqa: F401

            checks["sdk"] = {"ok": True, "versions": installed_versions()}
            checks["adapter"] = {"ok": True}
        except Exception as error:
            checks["sdk"] = {
                "ok": False,
                "code": getattr(error, "code", "SDK_UNAVAILABLE"),
                "message": getattr(error, "message", "The SDK is unavailable."),
            }

        if live_model:
            checks["openrouter"] = await self._live_model_check()
        if live_sandbox:
            checks["e2b"] = await self._live_sandbox_check()
        return checks

    async def _live_model_check(self) -> dict[str, Any]:
        if not self.config.openrouter_api_key:
            return {"ok": False, "code": "PROVIDER_KEY_MISSING", "message": "OPENROUTER_API_KEY is not set."}
        started = time.monotonic()
        payload = {
            "model": MODEL_ID,
            "messages": [
                {
                    "role": "user",
                    "content": "Call the lookup_weather tool for Lisbon. Do not answer in prose.",
                }
            ],
            "tools": [
                {
                    "type": "function",
                    "function": {
                        "name": "lookup_weather",
                        "description": "Return the weather for a city.",
                        "parameters": {
                            "type": "object",
                            "properties": {"city": {"type": "string"}},
                            "required": ["city"],
                        },
                    },
                }
            ],
            "tool_choice": "auto",
            "max_tokens": 128,
            "temperature": 0,
            "provider": {"sort": "price"},
            "usage": {"include": True},
        }
        try:
            async with httpx.AsyncClient(timeout=90.0) as client:
                response = await client.post(
                    OPENROUTER_CHAT_COMPLETIONS_URL,
                    headers={
                        "authorization": f"Bearer {self.config.openrouter_api_key}",
                        "content-type": "application/json",
                        "x-title": "Mavly OpenHands Bench",
                    },
                    json=payload,
                )
            if response.status_code != 200:
                return {
                    "ok": False,
                    "code": "OPENROUTER_REQUEST_FAILED",
                    "message": f"OpenRouter returned HTTP {response.status_code}.",
                }
            body = response.json()
            message = (body.get("choices") or [{}])[0].get("message") or {}
            tool_calls = message.get("tool_calls") or []
            usage = body.get("usage") or {}
            return {
                "ok": bool(tool_calls),
                "code": None if tool_calls else "TOOL_CALLING_UNAVAILABLE",
                "message": None
                if tool_calls
                else "The model responded but did not return a tool call.",
                "toolCalling": bool(tool_calls),
                "latencyMs": int((time.monotonic() - started) * 1000),
                "tokens": {
                    "input": usage.get("prompt_tokens"),
                    "output": usage.get("completion_tokens"),
                },
                "providerReportedCostUsd": usage.get("cost"),
            }
        except Exception as error:
            return {
                "ok": False,
                "code": "OPENROUTER_UNREACHABLE",
                "message": f"OpenRouter could not be reached ({type(error).__name__}).",
            }

    async def _live_sandbox_check(self) -> dict[str, Any]:
        if not self.config.e2b_api_key or not self.config.e2b_template:
            return {"ok": False, "code": "E2B_NOT_CONFIGURED", "message": "E2B is not configured."}

        def run_check() -> dict[str, Any]:
            sandbox: E2BSandbox | None = None
            outcome: dict[str, Any]
            try:
                sandbox = E2BSandbox.create(
                    api_key=self.config.e2b_api_key or "",
                    template=self.config.e2b_template,
                    lifetime_seconds=180,
                    metadata={"purpose": "mavly-openhands-bench-preflight"},
                )
                echo = sandbox.run("echo mavly-preflight-ok", cwd="/home/user", timeout=30)
                versions = sandbox.run(
                    "node --version; npm --version; python3 --version; git --version",
                    cwd="/home/user",
                    timeout=30,
                )
                outcome = {
                    "ok": echo.stdout.strip() == "mavly-preflight-ok",
                    "template": self.config.e2b_template,
                    "versions": versions.stdout.strip().splitlines(),
                }
            except Exception as error:
                outcome = {
                    "ok": False,
                    "code": getattr(error, "code", "E2B_CHECK_FAILED"),
                    "message": getattr(error, "message", f"E2B check failed ({type(error).__name__})."),
                }
            finally:
                if sandbox is not None:
                    sandbox.kill()
            return outcome

        return await asyncio.to_thread(run_check)


def _failed_engine_result(
    *,
    failure_class: str,
    message: str,
    cleanup_scheduled: bool,
) -> dict[str, Any]:
    return {
        "contractVersion": ENGINE_CONTRACT_VERSION,
        "status": "cancelled" if failure_class == "cancelled" else "failed",
        "files": [],
        "verification": {
            "install": {"status": "not_run", "detail": None, "durationMs": None},
            "build": {"status": "not_run", "detail": None, "durationMs": None},
            "runtime": {"status": "not_run", "detail": None, "durationMs": None},
            "health": {"status": "not_run", "detail": None, "durationMs": None},
        },
        "usage": {
            "providerRequests": 0,
            "promptTokens": None,
            "completionTokens": None,
            "costUsd": None,
            "costKnown": False,
        },
        "timing": {
            "totalMs": None,
            "initMs": None,
            "agentMs": None,
            "installMs": None,
            "buildMs": None,
            "runtimeMs": None,
            "healthMs": None,
            "cleanupMs": None,
        },
        "failure": {"class": failure_class, "message": message},
        "cleanupScheduled": cleanup_scheduled,
    }


def _engine_failure_class(error: dict[str, Any] | None, cancelled: bool) -> str:
    if cancelled:
        return "cancelled"
    code = str((error or {}).get("code") or "")
    return {
        "BENCH_NOT_CONFIGURED": "not_configured",
        "E2B_CREATE_FAILED": "unavailable",
        "E2B_SDK_UNAVAILABLE": "unavailable",
        "SDK_UNAVAILABLE": "unavailable",
        "SDK_VERSION_MISMATCH": "unavailable",
        "SDK_IMPORT_FAILED": "unavailable",
        "SDK_SURFACE_MISMATCH": "unavailable",
        "PROVIDER_KEY_MISSING": "unavailable",
        "OPENROUTER_REQUEST_FAILED": "unavailable",
        "OPENROUTER_UNREACHABLE": "unavailable",
        "WORKER_SPAWN_FAILED": "unavailable",
        "SANDBOX_PREPARE_FAILED": "unavailable",
        "CONCURRENCY_LIMIT": "quota_exceeded",
        "WALL_CLOCK_EXCEEDED": "agent_timeout",
        "E2B_COMMAND_TIMEOUT": "agent_timeout",
        "RUN_CANCELLED": "cancelled",
        "AGENT_RUN_FAILED": "agent_failed",
        "MODEL_BUDGET_EXCEEDED": "agent_failed",
        "INSTALL_FAILED": "install_failed",
        "BUILD_FAILED": "build_failed",
        "RUNTIME_FAILED": "runtime_failed",
        "HEALTH_FAILED": "health_failed",
        "CLEANUP_FAILED": "cleanup_failed",
        "SECRET_LEAK_DETECTED": "agent_failed",
        "SECRET_FILE_CREATED": "agent_failed",
    }.get(code, "internal")


def _safe_engine_failure_message(error: dict[str, Any] | None, cancelled: bool) -> str:
    if cancelled:
        return "The generation was cancelled."
    code = str((error or {}).get("code") or "")
    return {
        "BENCH_NOT_CONFIGURED": "The OpenHands service is not configured.",
        "E2B_CREATE_FAILED": "The isolated workspace could not be created.",
        "E2B_SDK_UNAVAILABLE": "The isolated workspace provider is unavailable.",
        "WORKER_SPAWN_FAILED": "The OpenHands worker could not start.",
        "WALL_CLOCK_EXCEEDED": "The generation exceeded its time limit.",
        "INSTALL_FAILED": "Dependency installation did not succeed.",
        "BUILD_FAILED": "The generated website did not pass its production build.",
        "RUNTIME_FAILED": "The generated website runtime did not start.",
        "HEALTH_FAILED": "The generated website did not pass its health check.",
        "CLEANUP_FAILED": "The isolated workspace could not be confirmed terminated.",
        "SECRET_LEAK_DETECTED": "Generated output failed the credential scan.",
        "SECRET_FILE_CREATED": "Generated output contained a prohibited secret file.",
    }.get(code, "The OpenHands generation failed before a verified result was available.")


def _engine_status(record: RunRecord) -> str:
    if record.status == "cancelled":
        return "cancelled"
    if record.status == "queued":
        return "queued"
    if record.status == "running":
        return "running"
    result = record.engine_result
    if (
        result
        and result.get("status") == "completed"
        and result.get("cleanupScheduled") is True
        and record.cleanup_scheduled
        and record.status == "finished"
    ):
        return "completed"
    if result and result.get("status") == "cancelled":
        return "cancelled"
    return "failed"


def _engine_failure(record: RunRecord) -> dict[str, Any] | None:
    status = _engine_status(record)
    if status == "cancelled":
        return _failed_engine_result(
            failure_class="cancelled",
            message="The generation was cancelled.",
            cleanup_scheduled=record.cleanup_scheduled,
        )["failure"]
    if status == "completed":
        return None
    result = record.engine_result
    if (
        result
        and result.get("status") == status
        and isinstance(result.get("failure"), dict)
    ):
        return result["failure"]
    if status == "failed":
        return _failed_engine_result(
            failure_class=_engine_failure_class(record.error, False),
            message=_safe_engine_failure_message(record.error, False),
            cleanup_scheduled=record.cleanup_scheduled,
        )["failure"]
    return None


service = BenchService()
app = FastAPI(title=SERVICE_NAME, version=SERVICE_VERSION, docs_url=None, redoc_url=None)


@app.on_event("startup")
async def _startup() -> None:
    logger.info(
        "service starting ready=%s problems=%s model=%s",
        service.config.ready,
        list(service.config.problems),
        MODEL_ID,
    )


@app.exception_handler(HTTPException)
async def _http_error(_: Request, error: HTTPException) -> JSONResponse:
    detail = error.detail if isinstance(error.detail, dict) else {}
    return JSONResponse(
        status_code=error.status_code,
        content={
            "ok": False,
            "code": detail.get("code", "REQUEST_REFUSED"),
            "error": detail.get("message", "The request was refused."),
            "data": None,
        },
        headers={"cache-control": "no-store"},
    )


@app.get("/health")
async def health() -> HealthResponse:
    return HealthResponse(
        ok=service.config.ready,
        service=SERVICE_NAME,
        version=SERVICE_VERSION,
        ready=service.config.ready,
        enabled=True,
        problems=list(service.config.problems),
    )


def _engine_error_response(
    *,
    code: str,
    message: str,
    status_code: int,
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={"ok": False, "code": code, "error": message, "data": None},
        headers={"cache-control": "private, no-store, max-age=0"},
    )


@app.exception_handler(RequestValidationError)
async def _validation_error(_: Request, __: RequestValidationError) -> JSONResponse:
    return _engine_error_response(
        code="INVALID_REQUEST",
        message="The request does not match the supported API schema.",
        status_code=422,
    )


@app.post("/v1/engine/runs", response_model=EngineRunResponseV1, status_code=202)
async def create_engine_run(
    request: Request,
    authorization: str | None = Header(default=None),
    contract_version: str | None = Header(
        default=None, alias="x-mavly-engine-contract"
    ),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    require_engine_contract(contract_version)
    raw_body = await request.body()
    if len(raw_body) > 256 * 1024:
        raise HTTPException(
            status_code=413,
            detail={"code": "REQUEST_TOO_LARGE", "message": "The request body is too large."},
        )
    try:
        request_payload = json.loads(raw_body)
        request_model = EngineRequestV1.model_validate(request_payload)
    except (json.JSONDecodeError, UnicodeDecodeError, ValidationError, ValueError):
        raise HTTPException(
            status_code=422,
            detail={
                "code": "INVALID_REQUEST",
                "message": "The request does not match the supported API schema.",
            },
        ) from None
    if len(request_model.prompt) > service.config.max_prompt_chars:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "PROMPT_TOO_LONG",
                "message": "The prompt exceeds the configured limit.",
            },
        )
    if not service.config.ready:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "ENGINE_NOT_CONFIGURED",
                "message": "The OpenHands service is not configured.",
            },
        )
    if not UNTRUSTED_EXECUTION_EGRESS_VERIFIED:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "EGRESS_POLICY_UNAVAILABLE",
                "message": "Untrusted build execution is blocked until sandbox egress controls are verified.",
            },
        )
    if not service.rate_limiter.allow():
        raise HTTPException(
            status_code=429,
            detail={"code": "RATE_LIMITED", "message": "Too many engine requests."},
        )
    record, _ = await service.start_engine_run(request_model)
    response = EngineRunResponseV1(
        contractVersion=ENGINE_CONTRACT_VERSION,
        runId=record.run_id,
        status=record.status,
        createdAt=record.iso(record.created_at) or "",
    )
    return JSONResponse(
        response.model_dump(mode="json", by_alias=True),
        status_code=202,
        headers={"cache-control": "private, no-store, max-age=0"},
    )


@app.get("/v1/engine/runs/{run_id}", response_model=EngineStatusResponseV1)
async def get_engine_run(
    run_id: str,
    authorization: str | None = Header(default=None),
    contract_version: str | None = Header(
        default=None, alias="x-mavly-engine-contract"
    ),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    require_engine_contract(contract_version)
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", run_id):
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_RUN_ID", "message": "The run id is invalid."},
        )
    record = await service.registry.get(run_id)
    if record is None or not record.engine_request:
        raise HTTPException(
            status_code=404,
            detail={"code": "RUN_NOT_FOUND", "message": "That engine run is not retained."},
        )

    status_value = _engine_status(record)
    result = record.engine_result
    if status_value in {"completed", "failed", "cancelled"}:
        if status_value == "cancelled":
            result = _failed_engine_result(
                failure_class="cancelled",
                message="The generation was cancelled.",
                cleanup_scheduled=record.cleanup_scheduled,
            )
        elif result is None:
            result = _failed_engine_result(
                failure_class=_engine_failure_class(record.error, False),
                message=_safe_engine_failure_message(record.error, False),
                cleanup_scheduled=record.cleanup_scheduled,
            )
        if status_value == "completed" and result.get("status") != "completed":
            status_value = "failed"
        elif status_value != "completed" and result.get("status") == "completed":
            status_value = "failed"
            result = _failed_engine_result(
                failure_class="internal",
                message="The worker outcome and engine result did not agree.",
                cleanup_scheduled=record.cleanup_scheduled,
            )

    elapsed = (
        max(0, int((record.finished_at - record.started_at) * 1_000))
        if record.started_at is not None and record.finished_at is not None
        else None
    )
    response = EngineStatusResponseV1(
        contractVersion=ENGINE_CONTRACT_VERSION,
        runId=record.run_id,
        status=status_value,
        createdAt=record.iso(record.created_at) or "",
        startedAt=record.iso(record.started_at),
        finishedAt=record.iso(record.finished_at),
        elapsedMs=elapsed,
        result=result,
        failure=_engine_failure(record) if status_value in {"failed", "cancelled"} else None,
    )
    return JSONResponse(
        response.model_dump(mode="json", by_alias=True),
        headers={"cache-control": "private, no-store, max-age=0"},
    )


@app.post("/v1/engine/runs/{run_id}/cancel", response_model=EngineCancelResponseV1)
async def cancel_engine_run(
    run_id: str,
    request: Request,
    authorization: str | None = Header(default=None),
    contract_version: str | None = Header(
        default=None, alias="x-mavly-engine-contract"
    ),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    require_engine_contract(contract_version)
    raw_body = await request.body()
    if len(raw_body) > 16 * 1024:
        raise HTTPException(
            status_code=413,
            detail={"code": "REQUEST_TOO_LARGE", "message": "The request body is too large."},
        )
    try:
        request_body = json.loads(raw_body) if raw_body else None
    except (json.JSONDecodeError, UnicodeDecodeError):
        request_body = object()
    if request_body not in (None, {}):
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_REQUEST", "message": "The cancel body must be empty."},
        )
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", run_id):
        raise HTTPException(
            status_code=422,
            detail={"code": "INVALID_RUN_ID", "message": "The run id is invalid."},
        )
    record = await service.registry.get(run_id)
    if record is None or not record.engine_request:
        raise HTTPException(
            status_code=404,
            detail={"code": "RUN_NOT_FOUND", "message": "That engine run is not retained."},
        )
    await service.cancel_run(record)
    response = EngineCancelResponseV1(
        contractVersion=ENGINE_CONTRACT_VERSION,
        runId=record.run_id,
        status=_engine_status(record),
    )
    return JSONResponse(
        response.model_dump(mode="json", by_alias=True),
        headers={"cache-control": "private, no-store, max-age=0"},
    )


@app.post("/v1/preflight")
async def preflight(
    body: dict[str, Any] | None = None,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    if not service.rate_limiter.allow():
        raise HTTPException(
            status_code=429,
            detail={"code": "RATE_LIMITED", "message": "Too many benchmark requests."},
        )
    payload = body or {}
    live_model = bool(payload.get("liveModel"))
    live_sandbox = bool(payload.get("liveSandbox"))
    checks = await service.preflight(live_model=live_model, live_sandbox=live_sandbox)
    return JSONResponse({"ok": True, "data": checks}, headers={"cache-control": "no-store"})


@app.post("/v1/bench/runs")
async def create_run(
    request: GenerateRequest,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    if not service.config.ready:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "BENCH_NOT_CONFIGURED",
                "message": "The benchmark service is not configured: "
                + "; ".join(service.config.problems),
            },
        )
    if not UNTRUSTED_EXECUTION_EGRESS_VERIFIED:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "EGRESS_POLICY_UNAVAILABLE",
                "message": "Untrusted build execution is blocked until sandbox egress controls are verified.",
            },
        )
    if len(request.prompt) > service.config.max_prompt_chars:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "PROMPT_TOO_LONG",
                "message": f"The prompt exceeds the configured {service.config.max_prompt_chars} character limit.",
            },
        )
    if not service.rate_limiter.allow():
        raise HTTPException(
            status_code=429,
            detail={"code": "RATE_LIMITED", "message": "Too many benchmark requests."},
        )
    active = await service.registry.active_count()
    if active >= service.config.max_concurrent_runs:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "CONCURRENCY_LIMIT",
                "message": "The benchmark service is at its concurrency limit.",
            },
        )
    record = await service.start_run(request)
    return JSONResponse(
        {"ok": True, "runId": record.run_id, "status": record.status, "createdAt": record.iso(record.created_at)},
        status_code=202,
        headers={"cache-control": "no-store"},
    )


@app.get("/v1/bench/runs/{run_id}")
async def get_run(
    run_id: str,
    authorization: str | None = Header(default=None),
) -> RunStatusResponse:
    require_bearer(service.config, authorization)
    record = await service.registry.get(run_id)
    if record is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "RUN_NOT_FOUND", "message": "That benchmark run is not retained."},
        )
    elapsed = (
        int((record.finished_at - record.started_at) * 1000)
        if record.started_at and record.finished_at
        else None
    )
    return RunStatusResponse(
        ok=True,
        runId=record.run_id,
        status=record.status,  # type: ignore[arg-type]
        createdAt=record.iso(record.created_at) or "",
        startedAt=record.iso(record.started_at),
        finishedAt=record.iso(record.finished_at),
        elapsedMs=elapsed,
        result=record.result,
        error=record.error,
    )


@app.post("/v1/bench/runs/{run_id}/cancel")
async def cancel_run(
    run_id: str,
    authorization: str | None = Header(default=None),
) -> JSONResponse:
    require_bearer(service.config, authorization)
    record = await service.registry.get(run_id)
    if record is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "RUN_NOT_FOUND", "message": "That benchmark run is not retained."},
        )
    await service.cancel_run(record)
    return JSONResponse(
        {
            "ok": True,
            "runId": run_id,
            "status": record.status,
            "message": "Cancellation requested; the worker is stopped and a known sandbox is destroyed.",
        }
    )


def _safe_stderr(text: str, config: BenchConfig) -> str:
    return redact(redact_env_dump(text), [config.openrouter_api_key, config.e2b_api_key, config.internal_token])


def main() -> None:
    import uvicorn

    if not service.config.ready:
        # Start anyway so /health can report the exact missing prerequisites.
        logger.warning("service is not ready: %s", "; ".join(service.config.problems))
    port = int(os.environ.get("PORT", "8080"))
    uvicorn.run(app, host="0.0.0.0", port=port, log_level="info", access_log=True)


if __name__ == "__main__":
    main()
