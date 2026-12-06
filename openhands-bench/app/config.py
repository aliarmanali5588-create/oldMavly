"""Server-only configuration for the Mavly OpenHands benchmark sidecar.

⚠️ THIS PROCESS IS THE ONLY PLACE THE OPENROUTER KEY MAY LIVE.
It is never sent to the E2B sandbox, the browser, the Mavly Next.js app
(the internal bearer token is a different secret) or a log line.

The model is a module constant on purpose. There is no environment variable,
request field or query parameter that can change it: a benchmark result that
silently ran on a different model is worse than no result.
"""

from __future__ import annotations

import math
import os
from dataclasses import dataclass, field

# The approved text model. Both spellings are fixed here so a typo cannot
# create a second, unapproved route.
MODEL_ID = "deepseek/deepseek-v4.1-flash"
LITELLM_MODEL_ID = f"openrouter/{MODEL_ID}"
OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1"
OPENROUTER_CHAT_COMPLETIONS_URL = f"{OPENROUTER_BASE_URL}/chat/completions"

SERVICE_NAME = "mavly-openhands-bench"
SERVICE_VERSION = "1.0.0"

TOKEN_ENV = "MAVLY_OPENHANDS_BENCH_TOKEN"
OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY"
E2B_KEY_ENV = "E2B_API_KEY"
TEMPLATE_ENV = "MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE"

# Bounds are deliberately hard-coded. An operator can make a benchmark
# cheaper/smaller, never unbounded.
MIN_TOKEN_LENGTH = 32
MAX_PROMPT_CHARS = 8_000
MAX_CONCURRENT_RUNS = 4
MAX_STEPS_LIMIT = 200
MAX_REPAIRS_LIMIT = 3
MAX_WALL_CLOCK_SECONDS = 1_800
MAX_MODEL_REQUESTS_LIMIT = 300
MAX_TOTAL_TOKENS_LIMIT = 5_000_000
MAX_COST_USD_LIMIT = 20.0
MAX_SANDBOX_LIFETIME_SECONDS = 3_600
MAX_COMMAND_TIMEOUT_SECONDS = 600
MAX_BUILD_TIMEOUT_SECONDS = 600
MAX_CAPTURED_FILES = 2_000
MAX_CAPTURE_FILE_BYTES = 512 * 1024
MAX_CAPTURE_TOTAL_BYTES = 8 * 1024 * 1024


@dataclass(frozen=True)
class BenchConfig:
    # ── credentials (never serialized) ──────────────────────────────────────
    internal_token: str | None = field(repr=False)
    openrouter_api_key: str | None = field(repr=False)
    e2b_api_key: str | None = field(repr=False)
    e2b_template: str

    # ── limits ──────────────────────────────────────────────────────────────
    max_concurrent_runs: int
    max_requests_per_minute: int
    max_prompt_chars: int
    max_steps: int
    max_repair_attempts: int
    wall_clock_seconds: int
    max_model_requests: int
    max_total_tokens: int
    max_cost_usd: float
    sandbox_lifetime_seconds: int
    command_timeout_seconds: int
    build_timeout_seconds: int
    max_captured_files: int
    max_capture_file_bytes: int
    max_capture_total_bytes: int

    # ── optional E2B cost estimate inputs ───────────────────────────────────
    e2b_vcpu: int
    e2b_estimated_usd_per_vcpu_hour: float | None
    e2b_estimated_usd_per_gib_hour: float | None

    problems: tuple[str, ...]

    @property
    def ready(self) -> bool:
        return not self.problems

    def public_summary(self) -> dict[str, object]:
        """Safe to return over HTTP. Contains no credential value."""
        return {
            "ready": self.ready,
            "problems": list(self.problems),
            "model": MODEL_ID,
            "limits": {
                "maxConcurrentRuns": self.max_concurrent_runs,
                "maxRequestsPerMinute": self.max_requests_per_minute,
                "maxPromptChars": self.max_prompt_chars,
                "maxSteps": self.max_steps,
                "maxRepairAttempts": self.max_repair_attempts,
                "wallClockSeconds": self.wall_clock_seconds,
                "maxModelRequests": self.max_model_requests,
                "maxTotalTokens": self.max_total_tokens,
                "maxCostUsd": self.max_cost_usd,
                "sandboxLifetimeSeconds": self.sandbox_lifetime_seconds,
            },
        }


def _int(
    env: dict[str, str],
    name: str,
    fallback: int,
    minimum: int,
    maximum: int,
    problems: list[str],
) -> int:
    raw = (env.get(name) or "").strip()
    if not raw:
        return fallback
    try:
        parsed = int(raw)
    except ValueError:
        problems.append(f"{name} must be a whole number")
        return fallback
    if parsed < minimum or parsed > maximum:
        problems.append(f"{name} must be between {minimum} and {maximum}")
        return fallback
    return parsed


def _float(
    env: dict[str, str],
    name: str,
    fallback: float | None,
    minimum: float,
    maximum: float,
    problems: list[str],
) -> float | None:
    raw = (env.get(name) or "").strip()
    if not raw:
        return fallback
    try:
        parsed = float(raw)
    except ValueError:
        problems.append(f"{name} must be a number")
        return fallback
    if not math.isfinite(parsed):
        problems.append(f"{name} must be a finite number")
        return fallback
    if parsed < minimum or parsed > maximum:
        problems.append(f"{name} must be between {minimum} and {maximum}")
        return fallback
    return parsed


def parse_config(env: dict[str, str] | None = None) -> BenchConfig:
    """Pure environment parse. Reads nothing else, contacts nothing."""
    source = dict(os.environ if env is None else env)
    problems: list[str] = []

    internal_token = (source.get(TOKEN_ENV) or "").strip() or None
    if internal_token is None:
        problems.append(f"{TOKEN_ENV} is required")
    elif len(internal_token) < MIN_TOKEN_LENGTH:
        problems.append(f"{TOKEN_ENV} must be at least {MIN_TOKEN_LENGTH} characters")
        internal_token = None

    openrouter_api_key = (source.get(OPENROUTER_KEY_ENV) or "").strip() or None
    if openrouter_api_key is None:
        problems.append(f"{OPENROUTER_KEY_ENV} is required")

    e2b_api_key = (source.get(E2B_KEY_ENV) or "").strip() or None
    if e2b_api_key is None:
        problems.append(f"{E2B_KEY_ENV} is required")

    template = (source.get(TEMPLATE_ENV) or "").strip()
    if not template:
        problems.append(
            f"{TEMPLATE_ENV} is required (the experimental template id; there is no default)"
        )
    elif not template.replace("-", "").replace("_", "").isalnum() or len(template) > 100:
        problems.append(f"{TEMPLATE_ENV} must be an E2B template id or alias")

    max_concurrent = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_CONCURRENT", 1, 1, MAX_CONCURRENT_RUNS, problems
    )
    max_rpm = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_REQUESTS_PER_MINUTE", 6, 1, 60, problems
    )
    max_prompt_chars = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_PROMPT_CHARS", 6_000, 200, MAX_PROMPT_CHARS, problems
    )
    max_steps = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_STEPS", 60, 10, MAX_STEPS_LIMIT, problems
    )
    max_repairs = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_REPAIRS", 2, 0, MAX_REPAIRS_LIMIT, problems
    )
    wall_clock = _int(
        source, "MAVLY_OPENHANDS_BENCH_WALL_CLOCK_SECONDS", 900, 120, MAX_WALL_CLOCK_SECONDS, problems
    )
    max_requests = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_MODEL_REQUESTS", 80, 10, MAX_MODEL_REQUESTS_LIMIT, problems
    )
    max_tokens = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_TOTAL_TOKENS", 1_500_000, 50_000, MAX_TOTAL_TOKENS_LIMIT, problems
    )
    max_cost = _float(
        source, "MAVLY_OPENHANDS_BENCH_MAX_COST_USD", 1.5, 0.01, MAX_COST_USD_LIMIT, problems
    )
    sandbox_lifetime = _int(
        source,
        "MAVLY_OPENHANDS_BENCH_SANDBOX_LIFETIME_SECONDS",
        min(MAX_SANDBOX_LIFETIME_SECONDS, wall_clock + 180),
        120,
        MAX_SANDBOX_LIFETIME_SECONDS,
        problems,
    )
    if sandbox_lifetime < wall_clock + 60:
        problems.append(
            "MAVLY_OPENHANDS_BENCH_SANDBOX_LIFETIME_SECONDS must exceed the wall clock by at least 60 seconds"
        )
    command_timeout = _int(
        source, "MAVLY_OPENHANDS_BENCH_COMMAND_TIMEOUT_SECONDS", 300, 30, MAX_COMMAND_TIMEOUT_SECONDS, problems
    )
    build_timeout = _int(
        source, "MAVLY_OPENHANDS_BENCH_BUILD_TIMEOUT_SECONDS", 420, 60, MAX_BUILD_TIMEOUT_SECONDS, problems
    )
    max_files = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_CAPTURED_FILES", 800, 10, MAX_CAPTURED_FILES, problems
    )
    max_file_bytes = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_CAPTURE_FILE_BYTES", 128 * 1024, 1_024, MAX_CAPTURE_FILE_BYTES, problems
    )
    max_total_bytes = _int(
        source, "MAVLY_OPENHANDS_BENCH_MAX_CAPTURE_TOTAL_BYTES", 2 * 1024 * 1024, 16 * 1024, MAX_CAPTURE_TOTAL_BYTES, problems
    )
    vcpu = _int(source, "MAVLY_OPENHANDS_BENCH_E2B_VCPU", 2, 1, 8, problems)
    vcpu_rate = _float(
        source, "MAVLY_OPENHANDS_BENCH_E2B_USD_PER_VCPU_HOUR", None, 0.0, 10.0, problems
    )
    gib_rate = _float(
        source, "MAVLY_OPENHANDS_BENCH_E2B_USD_PER_GIB_HOUR", None, 0.0, 10.0, problems
    )

    return BenchConfig(
        internal_token=internal_token,
        openrouter_api_key=openrouter_api_key,
        e2b_api_key=e2b_api_key,
        e2b_template=template,
        max_concurrent_runs=max_concurrent,
        max_requests_per_minute=max_rpm,
        max_prompt_chars=max_prompt_chars,
        max_steps=max_steps,
        max_repair_attempts=max_repairs,
        wall_clock_seconds=wall_clock,
        max_model_requests=max_requests,
        max_total_tokens=max_tokens,
        max_cost_usd=float(max_cost if max_cost is not None else 1.5),
        sandbox_lifetime_seconds=sandbox_lifetime,
        command_timeout_seconds=command_timeout,
        build_timeout_seconds=build_timeout,
        max_captured_files=max_files,
        max_capture_file_bytes=max_file_bytes,
        max_capture_total_bytes=max_total_bytes,
        e2b_vcpu=vcpu,
        e2b_estimated_usd_per_vcpu_hour=vcpu_rate,
        e2b_estimated_usd_per_gib_hour=gib_rate,
        problems=tuple(problems),
    )
