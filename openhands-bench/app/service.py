"""FastAPI supervisor for the OpenHands benchmark sidecar.

The HTTP layer never runs the agent. It authenticates, validates, bounds
concurrency, spawns one worker process per run, relays progress, and can kill a
run plus its sandbox. Results live in memory only; nothing is persisted in
Supabase or any database.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import httpx
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import JSONResponse

from .config import (
    MODEL_ID,
    OPENROUTER_CHAT_COMPLETIONS_URL,
    SERVICE_NAME,
    SERVICE_VERSION,
    BenchConfig,
    parse_config,
)
from .e2b_sandbox import E2BSandbox
from .models import GenerateRequest, HealthResponse, RunStatusResponse
from .security import (
    SlidingWindowRateLimiter,
    new_run_id,
    redact,
    redact_env_dump,
    require_bearer,
)

logger = logging.getLogger("openhands_bench")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

MAX_RETAINED_RUNS = 50
RUN_RETENTION_SECONDS = 3_600
STDERR_LIMIT = 12_000
WORKER_GRACE_SECONDS = 45


@dataclass
class RunRecord:
    run_id: str
    status: str
    created_at: float
    request: dict[str, Any]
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
        self._lock = asyncio.Lock()

    async def add(self, record: RunRecord) -> None:
        async with self._lock:
            self._runs[record.run_id] = record
            self._prune_locked()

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
        if len(self._runs) > MAX_RETAINED_RUNS:
            ordered = sorted(self._runs.values(), key=lambda run: run.created_at)
            for run in ordered[: len(self._runs) - MAX_RETAINED_RUNS]:
                if run.status not in {"queued", "running"}:
                    self._runs.pop(run.run_id, None)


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
                    timeout=float(self.config.wall_clock_seconds + WORKER_GRACE_SECONDS),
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
            elif event_type == "stage":
                stage = event.get("stage")
                if isinstance(stage, str):
                    record.stages.append(stage)
            elif event_type == "result":
                result = event.get("result")
                if isinstance(result, dict):
                    record.result = result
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
            await asyncio.to_thread(
                E2BSandbox.kill_by_id, record.sandbox_id, self.config.e2b_api_key
            )

    async def cancel_run(self, record: RunRecord) -> None:
        # Do NOT cancel the asyncio task: killing the process lets the normal
        # stdout-EOF/finally path record `cancelled` and clean up. Cancelling the
        # task would interrupt awaits inside that finally block.
        record.cancel_requested = True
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
