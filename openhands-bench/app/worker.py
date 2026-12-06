"""One benchmark execution, run as a child process of the HTTP supervisor.

Protocol: newline-delimited JSON on stdout. The supervisor only trusts
`result`/`error`/`sandbox` lines; everything else is progress. The worker never
prints a secret and never returns a credential in its result.

Running in a child process is deliberate: the supervisor can hard-kill a run
that exceeds the wall clock (a model request already sent cannot be undone, but
the process and sandbox can be stopped), and an SDK crash cannot take the HTTP
service down.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import sys
import tempfile
import time
import traceback
from typing import Any

from .config import MODEL_ID, SERVICE_VERSION, parse_config
from .e2b_sandbox import E2BSandbox, SandboxError
from .metrics import build_metrics
from .prompts import SYSTEM_PROMPT, generation_prompt, repair_prompt
from .sdk_runtime import (
    RunObservation,
    SdkUnavailable,
    build_llm,
    build_tools,
    ensure_sdk,
    installed_versions,
    make_callback,
    model_identity,
    read_conversation_usage,
)

FINALIZATION_RESERVE_SECONDS = 45.0
MAX_RESULT_LOG_LINES = 200
MAX_TAIL_CHARS = 6_000


def emit(event_type: str, **fields: Any) -> None:
    payload = {"type": event_type, **fields}
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class BenchRun:
    def __init__(self, request: dict[str, Any]) -> None:
        self.request = request
        self.config = parse_config()
        self.start = time.monotonic()
        self.deadline = self.start + self.config.wall_clock_seconds - FINALIZATION_RESERVE_SECONDS
        self.logs: list[dict[str, Any]] = []
        self.sandbox: E2BSandbox | None = None
        self.scratch: str | None = None
        self.sandbox_created_at: float | None = None
        self.first_preview_ready_at: float | None = None
        self.build_total_ms = 0
        self.last_build_ms: int | None = None
        self.repair_attempts = 0
        self.observation = RunObservation()
        self.conversation: Any = None
        self.llm: Any = None
        self.agent_init_ms: int | None = None
        self.files: list[dict[str, Any]] = []
        self.secrets: list[str | None] = []
        self.secret_leak = False
        self.secret_file = False
        self.agent_error: str | None = None

    # ── small helpers ───────────────────────────────────────────────────────
    def log(self, level: str, message: str) -> None:
        if len(self.logs) >= MAX_RESULT_LOG_LINES:
            return
        self.logs.append(
            {
                "atMs": int((time.monotonic() - self.start) * 1000),
                "level": level,
                "message": message[:500],
            }
        )
        emit("log", level=level, message=message[:500], atMs=int((time.monotonic() - self.start) * 1000))

    def remaining(self) -> float:
        return self.deadline - time.monotonic()

    def ensure_time(self) -> None:
        if self.remaining() <= 0:
            raise TimeoutError("WALL_CLOCK_EXCEEDED")

    def command_timeout(self, wanted: float) -> float:
        return max(5.0, min(wanted, self.remaining(), float(self.config.command_timeout_seconds)))

    # ── lifecycle ───────────────────────────────────────────────────────────
    def run(self) -> dict[str, Any]:
        prompt = str(self.request["prompt"])
        project_name = self.request.get("projectName")

        ensure_sdk()
        self.secrets = [
            self.config.openrouter_api_key,
            self.config.e2b_api_key,
            self.config.internal_token,
        ]

        emit("stage", stage="sandbox_creating")
        self.sandbox = E2BSandbox.create(
            api_key=self.config.e2b_api_key or "",
            template=self.config.e2b_template,
            lifetime_seconds=self.config.sandbox_lifetime_seconds,
            metadata={
                "purpose": "mavly-openhands-bench",
                "run": str(self.request.get("runId", ""))[:36],
                "model": MODEL_ID,
                "version": SERVICE_VERSION,
            },
        )
        self.sandbox_created_at = time.monotonic()
        emit("sandbox", sandboxId=self.sandbox.sandbox_id)
        emit("stage", stage="sandbox_ready")
        self.log("info", "Disposable E2B sandbox created.")

        scratch_parent = tempfile.mkdtemp(prefix="mavly-ohb-")
        self.scratch = scratch_parent
        local_workspace = os.path.join(scratch_parent, "workspace")
        os.makedirs(local_workspace, exist_ok=True)
        remote_root = "/home/user/project"
        init = self.sandbox.run(
            f"mkdir -p {remote_root} && cd {remote_root} && (git init -q 2>/dev/null || true)",
            cwd="/home/user",
            timeout=60,
        )
        if init.exit_code != 0:
            raise SandboxError("SANDBOX_PREPARE_FAILED", "The sandbox workspace could not be prepared.")

        from .e2b_workspace import E2BWorkspace

        workspace = E2BWorkspace(
            working_dir=local_workspace,
            remote_root=remote_root,
            sandbox=self.sandbox,
            command_timeout=float(self.config.command_timeout_seconds),
        )

        emit("stage", stage="agent_initializing")
        init_started = time.monotonic()
        self.llm = build_llm(self.config)
        tools = build_tools(self.config, workspace)
        sdk = ensure_sdk()
        agent = sdk["Agent"](llm=self.llm, tools=tools)

        def pause() -> None:
            if self.conversation is not None:
                self.conversation.pause()

        callback = make_callback(self.observation, self.llm, self.config, pause)
        persistence = os.path.join(scratch_parent, "conversations")
        os.makedirs(persistence, exist_ok=True)
        self.conversation = sdk["Conversation"](
            agent=agent,
            workspace=workspace,
            callbacks=[callback],
            max_iteration_per_run=max(1, self.config.max_steps),
            max_budget_per_run=float(self.config.max_cost_usd),
            visualizer=None,
            persistence_dir=persistence,
            delete_on_close=True,
        )
        self.agent_init_ms = int((time.monotonic() - init_started) * 1000)
        emit("stage", stage="agent_ready")

        # ── generate ────────────────────────────────────────────────────────
        emit("stage", stage="generating")
        try:
            self.conversation.send_message(
                SYSTEM_PROMPT + "\n\n" + generation_prompt(prompt, project_name)
            )
            self.conversation.run()
        except Exception as error:
            # Keep going: the files on disk may still build, and a real build
            # result is more useful than an opaque supervisor failure.
            self.agent_error = f"agent_run_failed:{type(error).__name__}"
            self.log("error", "The agent run ended with an SDK error.")
        emit("stage", stage="generation_finished")

        self._maybe_inject_fault()
        build = self.verify_build()
        if self.observation.budget_exceeded:
            self.log("warn", f"Model budget guard stopped the run ({self.observation.budget_reason}).")

        # ── bounded repair ─────────────────────────────────────────────────
        while (
            not build["succeeded"]
            and not self.observation.budget_exceeded
            and self.repair_attempts < self.config.max_repair_attempts
            and self.remaining() > 15
        ):
            self.repair_attempts += 1
            self.log("warn", f"Build failed; repair attempt {self.repair_attempts}.")
            remaining_steps = max(1, self.config.max_steps - self.observation.action_events)
            self.conversation.max_iteration_per_run = remaining_steps
            try:
                self.conversation.send_message(
                    repair_prompt(
                        command=build["command"],
                        exit_code=build["exitCode"],
                        stdout_tail=build["stdoutTail"],
                        stderr_tail=build["stderrTail"],
                        attempt=self.repair_attempts,
                        maximum=self.config.max_repair_attempts,
                    )
                )
                self.conversation.run()
            except Exception as error:
                self.agent_error = f"repair_run_failed:{type(error).__name__}"
                self.log("error", "The repair run ended with an SDK error.")
                break
            build = self.verify_build()
            if self.observation.budget_exceeded:
                self.log("warn", "Repair stopped: model budget exhausted.")
                break

        # The last independent build is what decides success; no extra agent
        # turn is spent (and no file is touched) after it.
        self.capture_files()
        usage = read_conversation_usage(self.conversation, self.llm)
        sandbox_seconds = (
            time.monotonic() - self.sandbox_created_at if self.sandbox_created_at else None
        )
        finished = time.monotonic()
        failure_reason = None
        code = "OK"
        if not build["succeeded"]:
            failure_reason = "Production build did not succeed."
            code = "BUILD_FAILED"
        elif self.observation.budget_exceeded:
            failure_reason = f"Model budget guard stopped the run ({self.observation.budget_reason})."
            code = "MODEL_BUDGET_EXCEEDED"
        elif self.agent_error is not None:
            failure_reason = "The agent run did not complete (SDK error)."
            code = "AGENT_RUN_FAILED"
        elif self.secret_leak:
            failure_reason = "A credential-shaped value was found in the generated files."
            code = "SECRET_LEAK_DETECTED"
        elif self.secret_file:
            failure_reason = "The agent created a secret-shaped file (.env or key file)."
            code = "SECRET_FILE_CREATED"

        metrics = build_metrics(
            started_at=self.start,
            finished_at=finished,
            sandbox_created_at=self.sandbox_created_at,
            sandbox_seconds=sandbox_seconds,
            agent_init_ms=self.agent_init_ms,
            first_model_response_ms=(
                int((self.observation.first_action_at - self.start) * 1000)
                if self.observation.first_action_at is not None
                else None
            ),
            first_preview_ready_ms=(
                int((self.first_preview_ready_at - self.start) * 1000)
                if self.first_preview_ready_at is not None
                else None
            ),
            build_duration_ms=self.last_build_ms,
            build_duration_total_ms=self.build_total_ms or None,
            usage=usage,
            agent_steps=self.observation.action_events,
            repair_attempts=self.repair_attempts,
            build_succeeded=build["succeeded"],
            file_count=len(self.files),
            failure_reason=failure_reason,
            config=self.config,
        )

        return {
            "ok": code == "OK",
            "code": code,
            "model": model_identity(),
            "sdk": installed_versions(),
            "sandbox": {
                "template": self.config.e2b_template,
                "lifetimeSeconds": self.config.sandbox_lifetime_seconds,
            },
            "limits": {
                "maxSteps": self.config.max_steps,
                "maxRepairAttempts": self.config.max_repair_attempts,
                "wallClockSeconds": self.config.wall_clock_seconds,
                "maxModelRequests": self.config.max_model_requests,
                "maxTotalTokens": self.config.max_total_tokens,
                "maxCostUsd": self.config.max_cost_usd,
            },
            "build": {
                "command": build["command"],
                "succeeded": build["succeeded"],
                "exitCode": build["exitCode"],
                "durationMs": self.last_build_ms,
                "output": build["stdoutTail"][-2_000:],
                "errors": build["stderrTail"][-2_000:],
            },
            "metrics": metrics,
            "files": self.files,
            "toolsUsed": self.observation.tool_names,
            "logs": self.logs,
            "agentError": self.agent_error,
            "failureReason": failure_reason,
            "finishedAt": _iso_now(),
        }

    # ── test-only fault injection ───────────────────────────────────────────
    def _maybe_inject_fault(self) -> None:
        """Introduce one controlled build error for the repair-path test.

        OFF unless MAVLY_OPENHANDS_BENCH_FAULT_INJECT_BUILD=1. It is read only
        in this worker, never exposed through the API, and appends exactly one
        unresolved import to the generated entry point so the real compiler
        output drives the real repair loop.
        """
        if os.environ.get("MAVLY_OPENHANDS_BENCH_FAULT_INJECT_BUILD", "").strip() != "1":
            return
        assert self.sandbox is not None
        entry: str | None = None
        for candidate in ("src/main.tsx", "src/main.ts", "src/index.tsx"):
            probe = self.sandbox.run(
                f"test -f {candidate} && echo yes || echo no",
                cwd="/home/user/project",
                timeout=30,
            )
            if probe.stdout.strip() == "yes":
                entry = candidate
                break
        if entry is None:
            self.log("warn", "Fault injection skipped: no standard entry point was found.")
            return
        self.sandbox.run(
            f"echo '' >> {entry} && "
            f"echo 'import \"./__mavly_bench_missing_module__\";' >> {entry}",
            cwd="/home/user/project",
            timeout=30,
        )
        self.log(
            "warn",
            "Fault injection enabled: one unresolved import was added before the first build.",
        )

    # ── build ───────────────────────────────────────────────────────────────
    def verify_build(self) -> dict[str, Any]:
        assert self.sandbox is not None
        root = "/home/user/project"
        self.ensure_time()
        package_probe = self.sandbox.run(
            "test -f package.json && echo yes || echo no", cwd=root, timeout=30
        )
        if package_probe.stdout.strip() != "yes":
            return {
                "succeeded": False,
                "command": "npm run build",
                "exitCode": 127,
                "stdoutTail": "",
                "stderrTail": "package.json was not created in /home/user/project.",
                "durationMs": 0,
            }

        # `npm install` is idempotent and cheap once node_modules exists. Run it
        # before every build so a dependency the agent added is actually present.
        emit("stage", stage="installing")
        install = self.sandbox.run(
            "npm install --no-audit --no-fund",
            cwd=root,
            timeout=self.command_timeout(360),
        )
        if install.exit_code != 0:
            self.log("error", "Dependency installation failed.")
            return {
                "succeeded": False,
                "command": "npm install --no-audit --no-fund",
                "exitCode": install.exit_code,
                "stdoutTail": install.stdout[-MAX_TAIL_CHARS:],
                "stderrTail": install.stderr[-MAX_TAIL_CHARS:],
                "durationMs": 0,
            }

        emit("stage", stage="building")
        started = time.monotonic()
        result = self.sandbox.run(
            "npm run build",
            cwd=root,
            timeout=self.command_timeout(float(self.config.build_timeout_seconds)),
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        self.last_build_ms = duration_ms
        self.build_total_ms += duration_ms
        preview = self.sandbox.run(
            "test -f dist/index.html && echo yes || echo no", cwd=root, timeout=30
        )
        succeeded = result.exit_code == 0 and preview.stdout.strip() == "yes"
        if succeeded:
            emit("stage", stage="build_succeeded")
            if self.first_preview_ready_at is None:
                self.first_preview_ready_at = time.monotonic()
        else:
            emit("stage", stage="build_failed")
            self.log(
                "warn",
                f"Build exit code {result.exit_code}; dist/index.html present: "
                f"{preview.stdout.strip() == 'yes'}.",
            )
        return {
            "succeeded": succeeded,
            "command": "npm run build",
            "exitCode": result.exit_code,
            "stdoutTail": result.stdout[-MAX_TAIL_CHARS:],
            "stderrTail": result.stderr[-MAX_TAIL_CHARS:],
            "durationMs": duration_ms,
        }

    # ── capture ─────────────────────────────────────────────────────────────
    def capture_files(self) -> None:
        assert self.sandbox is not None
        from .e2b_workspace import E2BWorkspace

        # Reuse the workspace bound in run(); it is also reachable through the
        # conversation state, but a fresh adapter keeps this phase independent.
        workspace = E2BWorkspace(
            working_dir=self.scratch or tempfile.gettempdir(),
            remote_root="/home/user/project",
            sandbox=self.sandbox,
            command_timeout=float(self.config.command_timeout_seconds),
        )
        try:
            entries = workspace.list_files(limit=self.config.max_captured_files)
        except Exception:
            self.log("warn", "Generated file listing failed.")
            return

        used_bytes = 0
        for relative, size in entries:
            if len(self.files) >= self.config.max_captured_files:
                break
            lower = relative.lower()
            is_secret_path = (
                lower.endswith(".env")
                or "/.env." in lower
                or lower.endswith(".pem")
                or lower.endswith(".key")
                or lower.endswith("id_rsa")
            )
            if is_secret_path:
                self.secret_file = True
                self.files.append({"path": relative, "size": size, "content": None})
                continue
            content: str | None = None
            if size <= self.config.max_capture_file_bytes and used_bytes < self.config.max_capture_total_bytes:
                try:
                    raw = workspace.read_text(relative)
                except Exception:
                    raw = None
                if raw is not None:
                    if self._contains_secret(raw):
                        self.secret_leak = True
                        content = "[REDACTED: the generated file contained a credential value]"
                    else:
                        content = raw
                        used_bytes += len(raw.encode("utf-8"))
            self.files.append({"path": relative, "size": size, "content": content})

    def _contains_secret(self, text: str) -> bool:
        for secret in self.secrets:
            if secret and len(secret) >= 8 and secret in text:
                return True
        return bool(
            re.search(r"sk-or-v1-[A-Za-z0-9]{8,}", text)
            or re.search(r"e2b_[A-Za-z0-9]{8,}", text)
        )

    # ── cleanup ─────────────────────────────────────────────────────────────
    def cleanup(self) -> None:
        if self.sandbox is not None:
            sandbox_id = self.sandbox.sandbox_id
            self.sandbox.kill()
            self.sandbox = None
            emit("sandbox_killed", sandboxId=sandbox_id)
        if self.scratch and os.path.isdir(self.scratch):
            shutil.rmtree(self.scratch, ignore_errors=True)
            self.scratch = None


def _iso_now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()


def _read_request() -> dict[str, Any]:
    raw = sys.stdin.read()
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("request must be an object")
    return parsed


def main() -> int:
    run: BenchRun | None = None
    try:
        request = _read_request()
        run = BenchRun(request)
        if not run.config.ready:
            emit(
                "error",
                code="BENCH_NOT_CONFIGURED",
                message="The benchmark worker is not configured.",
                problems=list(run.config.problems),
            )
            return 2
        result = run.run()
        emit("result", result=result)
        return 0
    except SdkUnavailable as error:
        emit("error", code=error.code, message=error.message)
        return 2
    except TimeoutError:
        emit("error", code="WALL_CLOCK_EXCEEDED", message="The run exceeded its wall-clock budget.")
        return 3
    except SandboxError as error:
        emit("error", code=error.code, message=error.message)
        return 3
    except Exception as error:
        emit(
            "error",
            code="BENCH_RUN_FAILED",
            message=f"The benchmark run failed ({type(error).__name__}).",
            detail=_safe_traceback(error),
        )
        return 1
    finally:
        if run is not None:
            try:
                run.cleanup()
            except Exception:
                pass


def _safe_traceback(error: BaseException) -> str:
    """Local-only diagnostic tail, redacted before it is printed."""
    text = "".join(traceback.format_exception_only(type(error), error))
    for name in ("OPENROUTER_API_KEY", "E2B_API_KEY", "MAVLY_OPENHANDS_BENCH_TOKEN"):
        value = os.environ.get(name)
        if value and len(value) >= 8:
            text = text.replace(value, "[REDACTED]")
    return text[-1_000:]


if __name__ == "__main__":
    raise SystemExit(main())
