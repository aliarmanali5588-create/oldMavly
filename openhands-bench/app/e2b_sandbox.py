"""Official E2B Python SDK boundary.

Everything that talks to E2B lives here. The rest of the service receives
plain results, so the SDK version is the only place a provider API change can
break. No credential is ever put into a sandbox environment.
"""

from __future__ import annotations

import posixpath
from dataclasses import dataclass
from typing import Any


class SandboxError(RuntimeError):
    """A provider operation failed. The message is safe to show an operator."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class ExecResult:
    command: str
    exit_code: int
    stdout: str
    stderr: str
    timed_out: bool


def _bounded(text: str | None, limit: int = 20_000) -> str:
    if not text:
        return ""
    if len(text) <= limit:
        return text
    return text[: limit // 2] + "\n…[output truncated]…\n" + text[-(limit // 2) :]


def normalize_remote_path(root: str, path: str) -> str:
    """Resolve a path under the sandbox root, refusing traversal."""
    if not path:
        raise SandboxError("INVALID_PATH", "A file path is required.")
    joined = path if path.startswith("/") else posixpath.join(root, path)
    normalized = posixpath.normpath(joined)
    root_normalized = posixpath.normpath(root)
    if normalized != root_normalized and not normalized.startswith(root_normalized + "/"):
        raise SandboxError("INVALID_PATH", "Path escapes the generated project directory.")
    return normalized


class E2BSandbox:
    """One disposable E2B sandbox bound to one benchmark run."""

    def __init__(self, sandbox: Any, template: str) -> None:
        self._sandbox = sandbox
        self.template = template
        self.sandbox_id = str(getattr(sandbox, "sandbox_id", "") or "")

    @classmethod
    def create(
        cls,
        *,
        api_key: str,
        template: str,
        lifetime_seconds: int,
        metadata: dict[str, str],
    ) -> "E2BSandbox":
        try:
            from e2b import Sandbox  # type: ignore[import-not-found]
        except Exception as error:  # pragma: no cover - import environment dependent
            raise SandboxError(
                "E2B_SDK_UNAVAILABLE",
                "The E2B Python SDK is not installed in this service image.",
            ) from error

        try:
            # Generated commands may run only with pre-cached dependencies.
            sandbox = Sandbox.create(
                template,
                api_key=api_key,
                timeout=lifetime_seconds,
                metadata=metadata,
                allow_internet_access=False,
            )
        except Exception as error:  # provider errors are classified, not echoed
            raise SandboxError(
                "E2B_CREATE_FAILED",
                f"The E2B sandbox could not be created ({type(error).__name__}).",
            ) from error
        return cls(sandbox, template)

    def run(self, command: str, cwd: str, timeout: float) -> ExecResult:
        """Run one shell command. A non-zero exit is a result, not an exception."""
        from e2b import CommandExitException, TimeoutException  # type: ignore[import-not-found]

        try:
            result = self._sandbox.commands.run(
                command,
                cwd=cwd,
                timeout=timeout,
            )
            return ExecResult(
                command=command,
                exit_code=int(result.exit_code),
                stdout=_bounded(result.stdout),
                stderr=_bounded(result.stderr),
                timed_out=False,
            )
        except CommandExitException as error:
            return ExecResult(
                command=command,
                exit_code=int(getattr(error, "exit_code", 1)),
                stdout=_bounded(getattr(error, "stdout", "")),
                stderr=_bounded(getattr(error, "stderr", "")),
                timed_out=False,
            )
        except TimeoutException as error:
            raise SandboxError(
                "E2B_COMMAND_TIMEOUT",
                "A sandbox command exceeded its time limit.",
            ) from error

    def write_text(self, path: str, content: str) -> None:
        try:
            self._sandbox.files.write(path, content)
        except Exception as error:
            raise SandboxError(
                "E2B_WRITE_FAILED", f"The sandbox file could not be written ({type(error).__name__})."
            ) from error

    def read_text(self, path: str) -> str:
        try:
            value = self._sandbox.files.read(path, format="text")
        except Exception as error:
            raise SandboxError(
                "E2B_READ_FAILED", f"The sandbox file could not be read ({type(error).__name__})."
            ) from error
        return value if isinstance(value, str) else str(value)

    def exists(self, path: str) -> bool:
        result = self.run(f"test -e {sh_quote(path)} && echo yes || echo no", cwd="/", timeout=30)
        return result.stdout.strip() == "yes"

    def kill(self) -> bool:
        try:
            return bool(self._sandbox.kill())
        except Exception:
            return False

    @staticmethod
    def kill_by_id(sandbox_id: str, api_key: str) -> bool:
        """Best-effort cleanup used by the supervisor after a hard timeout."""
        if not sandbox_id:
            return False
        try:
            from e2b import Sandbox  # type: ignore[import-not-found]

            return bool(Sandbox.kill(sandbox_id, api_key=api_key))
        except Exception:
            return False


def sh_quote(value: str) -> str:
    """POSIX shell single-quote. Only server-derived values reach this."""
    return "'" + value.replace("'", "'\"'\"'") + "'"
