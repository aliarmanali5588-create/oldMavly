"""Benchmark metric assembly.

Rules:
- Missing usage/cost is `None`, never 0.
- OpenHands/LiteLLM cost is an ESTIMATE computed from a pricing catalog; it is
  never labelled as an actual OpenRouter invoice.
- E2B cost is `None` unless the operator supplies the account's rates.
"""

from __future__ import annotations

from typing import Any

from .config import BenchConfig


def elapsed_ms(start: float | None, end: float | None) -> int | None:
    if start is None or end is None or end < start:
        return None
    return int(round((end - start) * 1000.0))


def duration_between_ms(start: float | None, end: float | None) -> int | None:
    return elapsed_ms(start, end)


def estimate_e2b_cost(
    *, sandbox_seconds: float | None, config: BenchConfig
) -> dict[str, Any]:
    vcpu_rate = config.e2b_estimated_usd_per_vcpu_hour
    gib_rate = config.e2b_estimated_usd_per_gib_hour
    if sandbox_seconds is None or (vcpu_rate is None and gib_rate is None):
        return {
            "usd": None,
            "actual": False,
            "source": "not_configured",
            "note": "No E2B rates configured; no estimate is invented.",
        }
    hours = max(0.0, sandbox_seconds) / 3600.0
    usd = 0.0
    if vcpu_rate is not None:
        usd += hours * float(config.e2b_vcpu) * vcpu_rate
    if gib_rate is not None:
        # The template is fixed at 4 GiB; expose it so the arithmetic is auditable.
        usd += hours * 4.0 * gib_rate
    return {
        "usd": round(usd, 9),
        "actual": False,
        "source": "operator_rate_estimate",
        "note": "Estimate from operator-supplied rates, not an E2B invoice.",
        "sandboxSeconds": round(max(0.0, sandbox_seconds), 3),
        "vcpu": config.e2b_vcpu,
        "memoryGiB": 4,
    }


def openrouter_cost(usage_cost_usd: float | None) -> dict[str, Any]:
    if usage_cost_usd is None:
        return {
            "usd": None,
            "actual": False,
            "source": "unavailable",
            "note": "The SDK did not report a cost; no value is invented.",
        }
    return {
        "usd": round(float(usage_cost_usd), 9),
        "actual": False,
        "source": "sdk_estimate",
        "note": "Computed by the SDK/LiteLLM pricing catalog, not an OpenRouter invoice.",
    }


def build_metrics(
    *,
    started_at: float,
    finished_at: float,
    sandbox_created_at: float | None,
    sandbox_seconds: float | None,
    agent_init_ms: int | None,
    first_model_response_ms: int | None,
    first_preview_ready_ms: int | None,
    build_duration_ms: int | None,
    build_duration_total_ms: int | None,
    usage: dict[str, Any],
    agent_steps: int | None,
    repair_attempts: int,
    build_succeeded: bool,
    file_count: int,
    failure_reason: str | None,
    config: BenchConfig,
) -> dict[str, Any]:
    total_ms = int(round((finished_at - started_at) * 1000.0))
    sandbox_creation_ms = (
        int(round((sandbox_created_at - started_at) * 1000.0))
        if sandbox_created_at is not None
        else None
    )
    return {
        "totalDurationMs": total_ms,
        "sandboxCreationMs": sandbox_creation_ms,
        "sandboxElapsedSeconds": sandbox_seconds,
        "agentInitializationMs": agent_init_ms,
        "firstModelResponseMs": first_model_response_ms,
        "firstPreviewReadyMs": first_preview_ready_ms,
        "buildDurationMs": build_duration_ms,
        "totalBuildDurationMs": build_duration_total_ms,
        "agentSteps": agent_steps,
        "modelRequests": usage.get("model_requests"),
        "tokens": {
            "input": usage.get("prompt_tokens"),
            "output": usage.get("completion_tokens"),
            "total": usage.get("total_tokens"),
        },
        "costs": {
            "openRouter": openrouter_cost(usage.get("cost_usd")),
            "e2b": estimate_e2b_cost(sandbox_seconds=sandbox_seconds, config=config),
        },
        "repairAttempts": repair_attempts,
        "buildSucceeded": build_succeeded,
        "generatedFileCount": file_count,
        "failureReason": failure_reason,
    }
