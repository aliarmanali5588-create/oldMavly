"""OpenHands SDK boundary.

The SDK is imported lazily so the HTTP service can start, answer `/health` and
report an exact prerequisite problem even when the package is missing. Every
import name used here is public API from `openhands-sdk==1.66.0` /
`openhands-tools==1.66.0`.
"""

from __future__ import annotations

import importlib
import importlib.metadata
from dataclasses import dataclass, field
from typing import Any, Callable

from .config import LITELLM_MODEL_ID, MODEL_ID, OPENROUTER_BASE_URL, BenchConfig

EXPECTED_SDK_VERSION = "1.66.0"


class SdkUnavailable(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class RunObservation:
    """Filled by the conversation callback; read after the run."""

    action_events: int = 0
    first_action_at: float | None = None
    budget_exceeded: bool = False
    budget_reason: str | None = None
    pause_requested: bool = False
    events: int = 0
    tool_names: list[str] = field(default_factory=list)


def installed_versions() -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for package in ("openhands-sdk", "openhands-tools", "e2b"):
        try:
            versions[package] = importlib.metadata.version(package)
        except importlib.metadata.PackageNotFoundError:
            versions[package] = None
    return versions


def ensure_sdk() -> dict[str, Any]:
    """Import and surface-check the pinned SDK before any provider call."""
    versions = installed_versions()
    sdk_version = versions.get("openhands-sdk")
    if sdk_version is None:
        raise SdkUnavailable(
            "SDK_UNAVAILABLE",
            "openhands-sdk is not installed in the sidecar image.",
        )
    if sdk_version != EXPECTED_SDK_VERSION:
        raise SdkUnavailable(
            "SDK_VERSION_MISMATCH",
            f"openhands-sdk {EXPECTED_SDK_VERSION} is required; found {sdk_version}.",
        )

    try:
        sdk = importlib.import_module("openhands.sdk")
        workspace = importlib.import_module("openhands.sdk.workspace")
        git_models = importlib.import_module("openhands.sdk.git.models")
        tool_module = importlib.import_module("openhands.sdk.tool")
        terminal = importlib.import_module("openhands.tools.terminal.definition")
        terminal_descriptions = importlib.import_module("openhands.tools.terminal.descriptions")
        terminal_metadata = importlib.import_module("openhands.tools.terminal.metadata")
        file_editor = importlib.import_module("openhands.tools.file_editor.definition")
        llm_module = importlib.import_module("openhands.sdk.llm")
        required: dict[str, Any] = {
            "LLM": getattr(sdk, "LLM", None),
            "Agent": getattr(sdk, "Agent", None),
            "Conversation": getattr(sdk, "Conversation", None),
            "TextContent": getattr(llm_module, "TextContent", None),
            "LocalWorkspace": getattr(workspace, "LocalWorkspace", None),
            "CommandResult": getattr(workspace, "CommandResult", None),
            "FileOperationResult": getattr(workspace, "FileOperationResult", None),
            "GitChange": getattr(git_models, "GitChange", None),
            "GitChangeStatus": getattr(git_models, "GitChangeStatus", None),
            "GitDiff": getattr(git_models, "GitDiff", None),
            "Observation": getattr(tool_module, "Observation", None),
            "ToolExecutor": getattr(tool_module, "ToolExecutor", None),
            "ToolAnnotations": getattr(tool_module, "ToolAnnotations", None),
            "TerminalAction": getattr(terminal, "TerminalAction", None),
            "TerminalObservation": getattr(terminal, "TerminalObservation", None),
            "TerminalTool": getattr(terminal, "TerminalTool", None),
            "UNIX_TOOL_DESCRIPTION": getattr(terminal_descriptions, "UNIX_TOOL_DESCRIPTION", None),
            "CmdOutputMetadata": getattr(terminal_metadata, "CmdOutputMetadata", None),
            "FileEditorAction": getattr(file_editor, "FileEditorAction", None),
            "FileEditorObservation": getattr(file_editor, "FileEditorObservation", None),
            "FileEditorTool": getattr(file_editor, "FileEditorTool", None),
            "FILE_EDITOR_DESCRIPTION": getattr(file_editor, "TOOL_DESCRIPTION", None),
        }
    except Exception as error:
        raise SdkUnavailable(
            "SDK_IMPORT_FAILED",
            f"The OpenHands SDK could not be imported ({type(error).__name__}).",
        ) from error

    missing = [name for name, value in required.items() if value is None]
    if missing:
        raise SdkUnavailable(
            "SDK_SURFACE_MISMATCH",
            "The installed OpenHands SDK is missing required public names: "
            + ", ".join(sorted(missing)),
        )
    return required


def build_llm(config: BenchConfig) -> Any:
    sdk = ensure_sdk()
    from pydantic import SecretStr

    if config.openrouter_api_key is None:
        raise SdkUnavailable("PROVIDER_KEY_MISSING", "OPENROUTER_API_KEY is not configured.")
    # OpenHands LLM uses LiteLLM, which addresses OpenRouter as
    # `openrouter/<provider>/<model>`. The model id is a constant.
    return sdk["LLM"](
        model=LITELLM_MODEL_ID,
        api_key=SecretStr(config.openrouter_api_key),
        base_url=OPENROUTER_BASE_URL,
        temperature=0.0,
        timeout=max(60.0, float(config.command_timeout_seconds)),
        stream=True,
        stream_idle_timeout=120.0,
        num_retries=1,
        litellm_extra_body={"provider": {"sort": "price"}, "usage": {"include": True}},
        usage_id="openhands-bench",
    )


def build_tools(config: BenchConfig, workspace: Any) -> list[Any]:
    # Imported only after ensure_sdk(): this module must stay importable (for a
    # truthful /health and preflight) even when the SDK image is incomplete.
    from .tools import E2BFileEditorExecutor, E2BTerminalExecutor

    sdk = ensure_sdk()
    terminal = sdk["TerminalTool"](
        action_type=sdk["TerminalAction"],
        observation_type=sdk["TerminalObservation"],
        description=sdk["UNIX_TOOL_DESCRIPTION"],
        annotations=sdk["ToolAnnotations"](
            title="terminal",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=True,
        ),
        executor=E2BTerminalExecutor(workspace, float(config.command_timeout_seconds)),
    )
    file_editor = sdk["FileEditorTool"](
        action_type=sdk["FileEditorAction"],
        observation_type=sdk["FileEditorObservation"],
        description=(
            f"{sdk['FILE_EDITOR_DESCRIPTION']}\n\n"
            f"Your current working directory is: {workspace.remote_root}\n"
            "Every path you use must be inside that directory."
        ),
        annotations=sdk["ToolAnnotations"](
            title="file_editor",
            readOnlyHint=False,
            destructiveHint=True,
            idempotentHint=False,
            openWorldHint=False,
        ),
        executor=E2BFileEditorExecutor(workspace),
    )
    return [terminal, file_editor]


def make_callback(
    observation: RunObservation,
    llm: Any,
    config: BenchConfig,
    pause: Callable[[], None],
) -> Callable[[Any], None]:
    """Step-boundary budget guard.

    This is deliberately honest: the SDK exposes token/cost metrics after a
    model step, so this can pause the conversation but cannot un-send a request
    already in flight. The hard caps are the wall clock (parent process kill),
    the sandbox lifetime, and OpenRouter's own key limits.
    """

    def on_event(event: Any) -> None:
        observation.events += 1
        class_name = type(event).__name__
        if class_name.endswith("ActionEvent"):
            observation.action_events += 1
            tool_name = getattr(event, "tool_name", None)
            if isinstance(tool_name, str) and tool_name and tool_name not in observation.tool_names:
                observation.tool_names.append(tool_name)
            if observation.first_action_at is None:
                import time

                observation.first_action_at = time.monotonic()

        if observation.budget_exceeded or observation.pause_requested:
            return
        usage = read_usage(llm)
        reason: str | None = None
        if usage["cost_usd"] is not None and usage["cost_usd"] >= config.max_cost_usd:
            reason = "cost"
        elif usage["total_tokens"] is not None and usage["total_tokens"] >= config.max_total_tokens:
            reason = "tokens"
        elif (
            usage["model_requests"] is not None
            and usage["model_requests"] >= config.max_model_requests
        ):
            reason = "requests"
        if reason is not None:
            observation.budget_exceeded = True
            observation.budget_reason = reason
            observation.pause_requested = True
            try:
                pause()
            except Exception:
                pass

    return on_event


def read_usage(llm: Any) -> dict[str, Any]:
    """Read documented SDK metrics defensively; never invent a value."""
    cost: float | None = None
    prompt_tokens: int | None = None
    completion_tokens: int | None = None
    total_tokens: int | None = None
    model_requests: int | None = None
    metrics = getattr(llm, "metrics", None)
    if metrics is not None:
        raw_cost = getattr(metrics, "accumulated_cost", None)
        if isinstance(raw_cost, (int, float)) and raw_cost >= 0:
            cost = float(raw_cost)
        usage = getattr(metrics, "accumulated_token_usage", None)
        if usage is not None:
            prompt_tokens = _as_int(getattr(usage, "prompt_tokens", None))
            completion_tokens = _as_int(getattr(usage, "completion_tokens", None))
            total_tokens = _as_int(getattr(usage, "total_tokens", None))
            if total_tokens is None and prompt_tokens is not None and completion_tokens is not None:
                total_tokens = prompt_tokens + completion_tokens
        for attribute in ("model_calls", "request_count", "num_requests", "calls"):
            candidate = _as_int(getattr(metrics, attribute, None))
            if candidate is not None:
                model_requests = candidate
                break
    return {
        "cost_usd": cost,
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "model_requests": model_requests,
    }


def read_conversation_usage(conversation: Any, llm: Any) -> dict[str, Any]:
    """Prefer combined conversation stats when the SDK exposes them."""
    usage = read_usage(llm)
    try:
        stats = getattr(conversation, "conversation_stats", None)
        combined = stats.get_combined_metrics() if stats is not None else None
        if combined is not None:
            raw_cost = getattr(combined, "accumulated_cost", None)
            if isinstance(raw_cost, (int, float)):
                usage["cost_usd"] = float(raw_cost)
            tokens = getattr(combined, "accumulated_token_usage", None)
            if tokens is not None:
                usage["prompt_tokens"] = _as_int(getattr(tokens, "prompt_tokens", None)) or usage[
                    "prompt_tokens"
                ]
                usage["completion_tokens"] = _as_int(
                    getattr(tokens, "completion_tokens", None)
                ) or usage["completion_tokens"]
                combined_total = _as_int(getattr(tokens, "total_tokens", None))
                if combined_total is not None:
                    usage["total_tokens"] = combined_total
    except Exception:
        pass
    return usage


def _as_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None


def model_identity() -> dict[str, str]:
    return {"provider": "openrouter", "model": MODEL_ID, "litellmModel": LITELLM_MODEL_ID}
