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
from dataclasses import replace
from typing import Any

from .config import MODEL_ID, SERVICE_VERSION, parse_config
from .e2b_sandbox import E2BSandbox, SandboxError
from .metrics import build_metrics
from .models import ENGINE_CONTRACT_VERSION, EngineResultV1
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
        base_config = parse_config()
        limits = request.get("limits")
        if isinstance(limits, dict):
            self.config = replace(
                base_config,
                wall_clock_seconds=min(
                    base_config.wall_clock_seconds,
                    max(120, int(limits.get("maxWallClockMs", 0) / 1_000)),
                ),
                max_model_requests=min(
                    base_config.max_model_requests,
                    max(1, int(limits.get("maxProviderAttempts", 1))),
                ),
                max_captured_files=min(
                    base_config.max_captured_files,
                    max(1, int(limits.get("maxFiles", 1))),
                ),
                max_capture_file_bytes=min(
                    base_config.max_capture_file_bytes,
                    max(1, int(limits.get("maxFileBytes", 1))),
                ),
                max_capture_total_bytes=min(
                    base_config.max_capture_total_bytes,
                    max(1, int(limits.get("maxTotalBytes", 1))),
                ),
            )
        else:
            self.config = base_config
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
        self.install_check: dict[str, Any] = {
            "status": "not_run",
            "detail": None,
            "durationMs": None,
        }
        self.build_check: dict[str, Any] = {
            "status": "not_run",
            "detail": None,
            "durationMs": None,
        }
        self.runtime_check: dict[str, Any] = {
            "status": "not_run",
            "detail": None,
            "durationMs": None,
        }
        self.health_check: dict[str, Any] = {
            "status": "not_run",
            "detail": None,
            "durationMs": None,
        }
        self.usage: dict[str, Any] = {}
        self.stage_durations: dict[str, int | None] = {}
        self.cleanup_scheduled = False
        self.cleanup_ms: int | None = None
        self.capture_incomplete = False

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

        init_started = time.monotonic()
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
        self.stage_durations["initMs"] = self.agent_init_ms
        emit("stage", stage="agent_ready")

        # ── generate ────────────────────────────────────────────────────────
        emit("stage", stage="generating")
        agent_started = time.monotonic()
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
        self.stage_durations["agentMs"] = int((time.monotonic() - agent_started) * 1000)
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
        if build["succeeded"]:
            self.verify_runtime()
        usage = read_conversation_usage(self.conversation, self.llm)
        self.usage = usage
        sandbox_seconds = (
            time.monotonic() - self.sandbox_created_at if self.sandbox_created_at else None
        )
        finished = time.monotonic()
        failure_reason = None
        code = "OK"
        if self.install_check["status"] != "passed":
            failure_reason = "Dependency installation did not succeed."
            code = "INSTALL_FAILED"
        elif not build["succeeded"]:
            failure_reason = "Production build did not succeed."
            code = "BUILD_FAILED"
        elif self.runtime_check["status"] != "passed":
            failure_reason = "The generated application runtime did not start."
            code = "RUNTIME_FAILED"
        elif self.health_check["status"] != "passed":
            failure_reason = "The generated application did not pass its health check."
            code = "HEALTH_FAILED"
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
            "verification": {
                "install": self.install_check,
                "build": self.build_check,
                "runtime": self.runtime_check,
                "health": self.health_check,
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
        framework = self.request.get("framework")
        requested_framework = (
            framework if framework in {"next-app-router", "react-vite"} else None
        )
        package_probe = self.sandbox.run(
            "test -f package.json && echo yes || echo no", cwd=root, timeout=30
        )
        if package_probe.stdout.strip() != "yes":
            self.install_check = {
                "status": "failed",
                "detail": "package.json was not created.",
                "durationMs": 0,
            }
            self.build_check = {
                "status": "not_run",
                "detail": None,
                "durationMs": None,
            }
            return {
                "succeeded": False,
                "command": "framework build",
                "exitCode": 127,
                "stdoutTail": "",
                "stderrTail": "package.json was not created in /home/user/project.",
                "durationMs": 0,
            }

        try:
            package = json.loads(self.sandbox.read_text(f"{root}/package.json"))
        except Exception:
            package = None
        dependencies: dict[str, Any] = {}
        if isinstance(package, dict):
            for name in ("dependencies", "devDependencies"):
                section = package.get(name)
                if isinstance(section, dict):
                    dependencies.update(section)

        if requested_framework == "next-app-router":
            framework_probe = self.sandbox.run(
                "test -d app || test -d pages", cwd=root, timeout=30
            )
            supported_structure = (
                "next" in dependencies and framework_probe.exit_code == 0
            )
        elif requested_framework == "react-vite":
            framework_probe = self.sandbox.run(
                "test -f index.html", cwd=root, timeout=30
            )
            supported_structure = (
                "vite" in dependencies and framework_probe.exit_code == 0
            )
        else:
            supported_structure = False

        if not supported_structure:
            self.install_check = {
                "status": "not_run",
                "detail": None,
                "durationMs": None,
            }
            self.build_check = {
                "status": "failed",
                "detail": "The project structure does not match the requested framework.",
                "durationMs": 0,
            }
            return {
                "succeeded": False,
                "command": "framework build",
                "exitCode": 2,
                "stdoutTail": "",
                "stderrTail": "The project structure does not match the requested framework.",
                "durationMs": 0,
            }

        emit("stage", stage="installing")
        install_started = time.monotonic()
        install = self.sandbox.run(
            "npm install --offline --ignore-scripts --no-audit --no-fund",
            cwd=root,
            timeout=self.command_timeout(360),
        )
        install_duration_ms = int((time.monotonic() - install_started) * 1000)
        self.stage_durations["installMs"] = install_duration_ms
        self.install_check = {
            "status": "passed" if install.exit_code == 0 else "failed",
            "detail": None
            if install.exit_code == 0
            else f"Dependency installation exited with code {install.exit_code}.",
            "durationMs": install_duration_ms,
        }
        if install.exit_code != 0:
            self.log("error", "Dependency installation failed.")
            self.build_check = {
                "status": "not_run",
                "detail": None,
                "durationMs": None,
            }
            return {
                "succeeded": False,
                "command": "npm install --offline --ignore-scripts --no-audit --no-fund",
                "exitCode": install.exit_code,
                "stdoutTail": install.stdout[-MAX_TAIL_CHARS:],
                "stderrTail": install.stderr[-MAX_TAIL_CHARS:],
                "durationMs": install_duration_ms,
            }

        emit("stage", stage="building")
        started = time.monotonic()
        build_command = (
            "node_modules/.bin/next build"
            if requested_framework == "next-app-router"
            else "node_modules/.bin/vite build"
        )
        result = self.sandbox.run(
            build_command,
            cwd=root,
            timeout=self.command_timeout(float(self.config.build_timeout_seconds)),
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        self.last_build_ms = duration_ms
        self.build_total_ms += duration_ms
        self.stage_durations["buildMs"] = duration_ms
        output_probe = self.sandbox.run(
            "test -f .next/BUILD_ID"
            if requested_framework == "next-app-router"
            else "test -f dist/index.html",
            cwd=root,
            timeout=30,
        )
        succeeded = result.exit_code == 0 and output_probe.exit_code == 0
        self.build_check = {
            "status": "passed" if succeeded else "failed",
            "detail": None
            if succeeded
            else f"The framework build exited with code {result.exit_code} or did not produce its expected output.",
            "durationMs": duration_ms,
        }
        if succeeded:
            emit("stage", stage="build_succeeded")
            if self.first_preview_ready_at is None:
                self.first_preview_ready_at = time.monotonic()
        else:
            emit("stage", stage="build_failed")
            self.log(
                "warn",
                f"Build exit code {result.exit_code}; expected output present: "
                f"{output_probe.exit_code == 0}.",
            )
        return {
            "succeeded": succeeded,
            "command": build_command,
            "exitCode": result.exit_code,
            "stdoutTail": result.stdout[-MAX_TAIL_CHARS:],
            "stderrTail": result.stderr[-MAX_TAIL_CHARS:],
            "durationMs": duration_ms,
        }

    def verify_runtime(self) -> None:
        assert self.sandbox is not None
        root = "/home/user/project"
        framework = self.request.get("framework")
        if framework == "next-app-router":
            command = (
                "nohup node_modules/.bin/next start --hostname 127.0.0.1 --port 4173 "
                ">/tmp/mavly-runtime.log 2>&1 </dev/null & "
                "echo $! >/tmp/mavly-runtime.pid; sleep 1; "
                "kill -0 \"$(cat /tmp/mavly-runtime.pid)\""
            )
        elif framework == "react-vite":
            command = (
                "nohup node_modules/.bin/vite preview --host 127.0.0.1 --port 4173 --strictPort "
                ">/tmp/mavly-runtime.log 2>&1 </dev/null & "
                "echo $! >/tmp/mavly-runtime.pid; sleep 1; "
                "kill -0 \"$(cat /tmp/mavly-runtime.pid)\""
            )
        else:
            self.runtime_check["status"] = "failed"
            self.runtime_check["detail"] = "The requested framework is unsupported."
            return

        runtime_started = time.monotonic()
        started = self.sandbox.run(
            command,
            cwd=root,
            timeout=self.command_timeout(15),
        )
        runtime_duration_ms = int((time.monotonic() - runtime_started) * 1000)
        self.stage_durations["runtimeMs"] = runtime_duration_ms
        runtime_ok = started.exit_code == 0
        self.runtime_check = {
            "status": "passed" if runtime_ok else "failed",
            "detail": None
            if runtime_ok
            else "The fixed framework start command did not leave a live process.",
            "durationMs": runtime_duration_ms,
        }
        if not runtime_ok:
            self.health_check = {
                "status": "not_run",
                "detail": None,
                "durationMs": None,
            }
            return

        health_started = time.monotonic()
        health = self.sandbox.run(
            "for i in $(seq 1 45); do "
            "if curl --silent --fail --max-time 2 http://127.0.0.1:4173/ -o /dev/null; "
            "then exit 0; fi; sleep 1; done; exit 1",
            cwd=root,
            timeout=self.command_timeout(60),
        )
        health_duration_ms = int((time.monotonic() - health_started) * 1000)
        self.stage_durations["healthMs"] = health_duration_ms
        healthy = health.exit_code == 0
        self.health_check = {
            "status": "passed" if healthy else "failed",
            "detail": None
            if healthy
            else "The local health request did not return a successful response.",
            "durationMs": health_duration_ms,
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
            self.capture_incomplete = True
            return

        if len(entries) > self.config.max_captured_files:
            self.capture_incomplete = True
        used_bytes = 0
        for relative, size in entries:
            if len(self.files) >= self.config.max_captured_files:
                self.capture_incomplete = True
                break
            relative = relative.removeprefix("./")
            segments = relative.split("/")
            if (
                not relative
                or relative.startswith("/")
                or any(segment in {"", ".", ".."} for segment in segments)
                or any(":" in segment for segment in segments)
                or any(ord(character) < 32 or ord(character) == 127 for character in relative)
                or any(
                    segment.lower()
                    in {".mavly", ".git", "node_modules", ".next", ".vercel"}
                    for segment in segments
                )
            ):
                self.capture_incomplete = True
                continue
            lower = relative.lower()
            basename = segments[-1].lower()
            is_secret_path = (
                basename == ".env"
                or basename.startswith(".env.")
                or basename in {
                    ".npmrc",
                    ".pypirc",
                    "credentials",
                    "id_rsa",
                    "id_ed25519",
                }
                or lower.endswith((".pem", ".key", ".p12", ".pfx", ".keystore"))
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
                else:
                    self.capture_incomplete = True
            else:
                self.capture_incomplete = True
            self.files.append({"path": relative, "size": size, "content": content})

    def _contains_secret(self, text: str) -> bool:
        for secret in self.secrets:
            if secret and len(secret) >= 8 and secret in text:
                return True
        return bool(
            re.search(r"sk-or-v1-[A-Za-z0-9]{8,}", text)
            or re.search(r"e2b_[A-Za-z0-9]{8,}", text)
        )

    def engine_result(
        self,
        benchmark_result: dict[str, Any],
        *,
        cleanup_scheduled: bool,
    ) -> dict[str, Any]:
        usage = self.usage
        provider_requests = usage.get("model_requests")
        if isinstance(provider_requests, bool) or not isinstance(provider_requests, int):
            provider_requests = 0

        files: list[dict[str, Any]] = []
        total_bytes = 0
        limits = self.request.get("limits")
        max_files = int(limits.get("maxFiles", 0)) if isinstance(limits, dict) else 0
        max_file_bytes = int(limits.get("maxFileBytes", 0)) if isinstance(limits, dict) else 0
        max_total_bytes = int(limits.get("maxTotalBytes", 0)) if isinstance(limits, dict) else 0
        for item in self.files:
            path = item.get("path")
            content = item.get("content")
            if not isinstance(path, str) or not isinstance(content, str):
                self.capture_incomplete = True
                continue
            byte_count = len(content.encode("utf-8"))
            total_bytes += byte_count
            if byte_count > max_file_bytes or total_bytes > max_total_bytes:
                self.capture_incomplete = True
                continue
            files.append({"path": path, "content": content, "bytes": byte_count})
        if len(files) > max_files:
            self.capture_incomplete = True
            files = files[:max_files]

        failure_class: str | None = None
        failure_message: str | None = None
        result_code = str(benchmark_result.get("code") or "")
        if not cleanup_scheduled:
            failure_class = "cleanup_failed"
            failure_message = "The isolated workspace could not be confirmed terminated."
        elif self.secret_leak or self.secret_file or self.capture_incomplete:
            failure_class = "agent_failed"
            failure_message = "Generated output failed the file and credential safety checks."
        elif result_code == "INSTALL_FAILED":
            failure_class = "install_failed"
            failure_message = "Dependency installation did not succeed."
        elif result_code == "BUILD_FAILED":
            failure_class = "build_failed"
            failure_message = "The generated website did not pass its production build."
        elif result_code == "RUNTIME_FAILED":
            failure_class = "runtime_failed"
            failure_message = "The generated website runtime did not start."
        elif result_code == "HEALTH_FAILED":
            failure_class = "health_failed"
            failure_message = "The generated website did not pass its health check."
        elif result_code == "WALL_CLOCK_EXCEEDED":
            failure_class = "agent_timeout"
            failure_message = "The generation exceeded its time limit."
        elif result_code == "MODEL_BUDGET_EXCEEDED":
            failure_class = "agent_failed"
            failure_message = "OpenHands reached its configured generation budget."
        elif self.agent_error is not None:
            failure_class = "agent_failed"
            failure_message = "The OpenHands agent did not complete successfully."
        elif result_code != "OK":
            failure_class = "agent_failed"
            failure_message = "OpenHands did not report a verified generation outcome."
        elif provider_requests < 1:
            failure_class = "agent_failed"
            failure_message = "The provider request count could not be verified."
        elif not files:
            failure_class = "agent_failed"
            failure_message = "OpenHands did not return any materialized source files."
        elif any(
            check.get("status") != "passed"
            for check in (
                self.install_check,
                self.build_check,
                self.runtime_check,
                self.health_check,
            )
        ):
            failure_class = "agent_failed"
            failure_message = "The run did not pass every required verification stage."

        status = "completed" if failure_class is None else "failed"
        result = {
            "contractVersion": ENGINE_CONTRACT_VERSION,
            "status": status,
            "files": files,
            "verification": {
                "install": self.install_check,
                "build": self.build_check,
                "runtime": self.runtime_check,
                "health": self.health_check,
            },
            "usage": {
                "providerRequests": provider_requests,
                "promptTokens": usage.get("prompt_tokens"),
                "completionTokens": usage.get("completion_tokens"),
                # LiteLLM's catalog amount is an estimate, not provider-reported spend.
                "costUsd": None,
                "costKnown": False,
            },
            "timing": {
                "totalMs": int((time.monotonic() - self.start) * 1_000),
                "initMs": self.stage_durations.get("initMs"),
                "agentMs": self.stage_durations.get("agentMs"),
                "installMs": self.stage_durations.get("installMs"),
                "buildMs": self.stage_durations.get("buildMs"),
                "runtimeMs": self.stage_durations.get("runtimeMs"),
                "healthMs": self.stage_durations.get("healthMs"),
                "cleanupMs": self.cleanup_ms,
            },
            "failure": (
                {"class": failure_class, "message": failure_message}
                if failure_class and failure_message
                else None
            ),
            "cleanupScheduled": cleanup_scheduled,
        }
        return EngineResultV1.model_validate(result).model_dump(
            mode="json", by_alias=True
        )

    # ── cleanup ─────────────────────────────────────────────────────────────
    def cleanup(self) -> bool:
        started = time.monotonic()
        cleaned = True
        if self.sandbox is not None:
            cleaned = self.sandbox.kill()
            self.sandbox = None
            if cleaned:
                emit("sandbox_killed")
        if self.scratch and os.path.isdir(self.scratch):
            try:
                shutil.rmtree(self.scratch)
            except OSError:
                cleaned = False
            if os.path.exists(self.scratch):
                cleaned = False
            self.scratch = None
        self.cleanup_scheduled = cleaned and self.sandbox_created_at is not None
        self.cleanup_ms = int((time.monotonic() - started) * 1_000)
        return self.cleanup_scheduled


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
    result: dict[str, Any] | None = None
    request: dict[str, Any] | None = None
    exit_code = 1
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
            exit_code = 2
        else:
            result = run.run()
            exit_code = 0 if result.get("ok") else 3
    except SdkUnavailable as error:
        emit("error", code=error.code, message=error.message)
        exit_code = 2
    except TimeoutError:
        emit("error", code="WALL_CLOCK_EXCEEDED", message="The run exceeded its wall-clock budget.")
        exit_code = 3
    except SandboxError as error:
        emit("error", code=error.code, message=error.message)
        exit_code = 3
    except Exception as error:
        emit(
            "error",
            code="BENCH_RUN_FAILED",
            message=f"The benchmark run failed ({type(error).__name__}).",
            detail=_safe_traceback(error),
        )
        exit_code = 1
    finally:
        cleanup_scheduled = False
        if run is not None:
            try:
                cleanup_scheduled = run.cleanup()
            except Exception:
                cleanup_scheduled = False
        emit("cleanup", scheduled=cleanup_scheduled)

    if result is not None:
        if request and request.get("engineRequest") is True and run is not None:
            try:
                engine_result = run.engine_result(
                    result,
                    cleanup_scheduled=cleanup_scheduled,
                )
                result["engineResult"] = engine_result
                result["ok"] = engine_result["status"] == "completed"
                exit_code = 0 if result["ok"] else 3
                if not cleanup_scheduled:
                    result["code"] = "CLEANUP_FAILED"
                    result["failureReason"] = (
                        "The isolated workspace could not be confirmed terminated."
                    )
            except Exception:
                emit(
                    "error",
                    code="ENGINE_RESULT_INVALID",
                    message="The worker could not serialize a valid engine result.",
                )
                result["ok"] = False
                result["code"] = "ENGINE_RESULT_INVALID"
                exit_code = 1
        emit("result", result=result)

    return exit_code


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
