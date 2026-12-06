"""The custom E2B-backed OpenHands workspace.

Why this exists
---------------
OpenHands SDK 1.66.0's public `Conversation` factory routes any non-
`RemoteWorkspace` to `LocalConversation`, and `LocalConversation` asserts
`isinstance(workspace, LocalWorkspace)`. `BaseWorkspace` itself has no file
read/write helpers, and the stock terminal/file-editor executors run on the
local host. Mavly therefore needs all three:

1. a `LocalWorkspace` subtype (to pass the public factory's check),
2. whose command/file operations are all relayed to E2B,
3. with custom tool executors (see `tools.py`) so nothing executes on the
   Railway sidecar host.

`working_dir` is a real, empty local scratch directory because the SDK uses it
for local skill/memory discovery and a `Path(...).mkdir`. The generated project
lives at `remote_root` inside the sandbox, and every agent-facing path is under
that root.
"""

from __future__ import annotations

import posixpath
from pathlib import Path

from openhands.sdk.git.models import GitChange, GitChangeStatus, GitDiff
from openhands.sdk.workspace.local import LocalWorkspace
from openhands.sdk.workspace.models import CommandResult, FileOperationResult
from pydantic import PrivateAttr

from .e2b_sandbox import E2BSandbox, SandboxError, normalize_remote_path


class E2BWorkspace(LocalWorkspace):
    """A BaseWorkspace-compatible workspace whose effects happen in E2B."""

    _sandbox: E2BSandbox | None = PrivateAttr(default=None)
    _remote_root: str = PrivateAttr(default="/home/user/project")
    _command_timeout: float = PrivateAttr(default=300.0)

    def __init__(
        self,
        *,
        working_dir: str | Path,
        remote_root: str,
        sandbox: E2BSandbox,
        command_timeout: float = 300.0,
    ) -> None:
        super().__init__(working_dir=str(working_dir))
        self._remote_root = remote_root
        self._sandbox = sandbox
        self._command_timeout = command_timeout

    # ── helpers ─────────────────────────────────────────────────────────────
    @property
    def remote_root(self) -> str:
        return self._remote_root

    @property
    def sandbox(self) -> E2BSandbox:
        if self._sandbox is None:
            raise SandboxError("E2B_WORKSPACE_UNBOUND", "The workspace has no sandbox.")
        return self._sandbox

    def remote_path(self, path: str | Path) -> str:
        return normalize_remote_path(self._remote_root, str(path))

    # ── BaseWorkspace contract ──────────────────────────────────────────────
    def execute_command(
        self,
        command: str,
        cwd: str | Path | None = None,
        timeout: float = 30.0,
    ) -> CommandResult:
        remote_cwd = self.remote_path(cwd) if cwd is not None else self._remote_root
        bounded_timeout = max(1.0, min(float(timeout), self._command_timeout))
        result = self.sandbox.run(command, cwd=remote_cwd, timeout=bounded_timeout)
        return CommandResult(
            command=command,
            exit_code=result.exit_code,
            stdout=result.stdout,
            stderr=result.stderr,
            timeout_occurred=result.timed_out,
        )

    def file_upload(
        self,
        source_path: str | Path,
        destination_path: str | Path,
    ) -> FileOperationResult:
        source = Path(source_path)
        try:
            content = source.read_text(encoding="utf-8")
            destination = self.remote_path(destination_path)
            self.sandbox.write_text(destination, content)
            return FileOperationResult(
                success=True,
                source_path=str(source_path),
                destination_path=destination,
                file_size=len(content.encode("utf-8")),
            )
        except Exception as error:
            return FileOperationResult(
                success=False,
                source_path=str(source_path),
                destination_path=str(destination_path),
                error=type(error).__name__,
            )

    def file_download(
        self,
        source_path: str | Path,
        destination_path: str | Path,
    ) -> FileOperationResult:
        try:
            source = self.remote_path(source_path)
            content = self.sandbox.read_text(source)
            destination = Path(destination_path)
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(content, encoding="utf-8")
            return FileOperationResult(
                success=True,
                source_path=source,
                destination_path=str(destination),
                file_size=len(content.encode("utf-8")),
            )
        except Exception as error:
            return FileOperationResult(
                success=False,
                source_path=str(source_path),
                destination_path=str(destination_path),
                error=type(error).__name__,
            )

    def git_changes(self, path: str | Path) -> list[GitChange]:
        """Minimal porcelain parse over the sandbox repository."""
        target = self.remote_path(path)
        result = self.sandbox.run(
            "git status --porcelain=v1 --untracked-files=all",
            cwd=target,
            timeout=60,
        )
        if result.exit_code != 0:
            raise RuntimeError("git status failed in the sandbox")
        changes: list[GitChange] = []
        mapping = {
            "A": GitChangeStatus.ADDED,
            "??": GitChangeStatus.ADDED,
            "M": GitChangeStatus.UPDATED,
            " D": GitChangeStatus.DELETED,
            "D": GitChangeStatus.DELETED,
            "R": GitChangeStatus.MOVED,
        }
        for line in result.stdout.splitlines():
            if len(line) < 4:
                continue
            status_key = line[:2].strip() or line[0]
            relative = line[3:].strip()
            if " -> " in relative:
                status_key = "R"
                relative = relative.split(" -> ", 1)[1]
            status = mapping.get(status_key, GitChangeStatus.UPDATED)
            changes.append(
                GitChange(status=status, path=Path(posixpath.join(target, relative)))
            )
        return changes

    def git_diff(self, path: str | Path) -> GitDiff:
        target = self.remote_path(path)
        diff = self.sandbox.run("git diff --", cwd=target, timeout=60)
        if diff.exit_code != 0:
            raise RuntimeError("git diff failed in the sandbox")
        return GitDiff(modified=diff.stdout or None, original=None)

    # ── convenience reads/writes used by our executors ──────────────────────
    def read_text(self, path: str) -> str:
        return self.sandbox.read_text(self.remote_path(path))

    def write_text(self, path: str, content: str) -> None:
        self.sandbox.write_text(self.remote_path(path), content)

    def exists(self, path: str) -> bool:
        return self.sandbox.exists(self.remote_path(path))

    def list_files(self, directory: str = "", *, limit: int = 2_000) -> list[tuple[str, int]]:
        """Return (relative path, size) for files, excluding build/vendor trees."""
        base = self.remote_path(directory) if directory else self._remote_root
        safe_limit = max(1, int(limit) + 1)
        result = self.sandbox.run(
            "find . -type f "
            "-not -path './node_modules/*' "
            "-not -path './.git/*' "
            "-not -path './dist/*' "
            "-not -path './.next/*' "
            "-not -path './.cache/*' "
            "-exec du -b {} + | head -n "
            + str(safe_limit),
            cwd=base,
            timeout=120,
        )
        if result.exit_code != 0:
            raise RuntimeError("file listing failed in the sandbox")
        entries: list[tuple[str, int]] = []
        for line in result.stdout.splitlines():
            size_text, _, relative = line.partition("\t")
            if not relative:
                continue
            try:
                size = int(size_text)
            except ValueError:
                continue
            entries.append((relative, size))
        return entries

    def kill(self) -> None:
        if self._sandbox is not None:
            self._sandbox.kill()
            self._sandbox = None

    def __exit__(self, exc_type, exc_val, exc_tb) -> None:  # type: ignore[no-untyped-def]
        # Do not call LocalWorkspace.__exit__'s completion callback: this run
        # has its own metrics response and no AUTOMATION_CALLBACK_URL.
        self.kill()
