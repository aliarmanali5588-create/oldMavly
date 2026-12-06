"""Custom OpenHands tool executors backed by E2B.

OpenHands' stock `TerminalTool.create` / `FileEditorTool.create` build executors
that operate on the local host, and the terminal tool separately requires the
working directory to exist locally. Both are unusable for a sidecar that must
never execute generated code. These executors implement the documented
`ToolExecutor` contract and construct the same public tool classes with a
custom executor, so the agent's schema is unchanged but every effect lands in
the disposable sandbox.
"""

from __future__ import annotations

from openhands.sdk.llm import TextContent
from openhands.sdk.tool import Observation, ToolExecutor
from openhands.tools.file_editor.definition import FileEditorAction, FileEditorObservation
from openhands.tools.terminal.definition import TerminalAction, TerminalObservation
from openhands.tools.terminal.metadata import CmdOutputMetadata

from .e2b_workspace import E2BWorkspace

MAX_VIEW_BYTES = 256 * 1024


def _error_observation(
    observation_type: type[Observation], text: str, **fields: object
) -> Observation:
    return observation_type.from_text(text=text, is_error=True, **fields)


class E2BTerminalExecutor(ToolExecutor[TerminalAction, TerminalObservation]):
    """Runs the agent's terminal actions inside the E2B sandbox."""

    def __init__(self, workspace: E2BWorkspace, command_timeout: float) -> None:
        self._workspace = workspace
        self._command_timeout = command_timeout

    def __call__(
        self,
        action: TerminalAction,
        conversation=None,  # type: ignore[no-untyped-def]
    ) -> TerminalObservation:
        del conversation
        if action.reset or action.is_input:
            return _error_observation(
                TerminalObservation,
                "Interactive terminal input and reset are not supported in the isolated benchmark sandbox.",
                command=action.command,
                exit_code=-1,
            )  # type: ignore[return-value]

        requested = action.timeout if action.timeout and action.timeout > 0 else 120.0
        timeout = max(5.0, min(float(requested), self._command_timeout))
        try:
            result = self._workspace.sandbox.run(
                action.command,
                cwd=self._workspace.remote_root,
                timeout=timeout,
            )
            exit_code = result.exit_code
            stdout = result.stdout
            stderr = result.stderr
            timed_out = result.timed_out
        except Exception as error:  # classified, never echoed with internals
            return TerminalObservation.from_text(
                text=f"The sandbox command failed ({type(error).__name__}).",
                is_error=True,
                command=action.command,
                exit_code=-1,
                timeout=False,
                metadata=CmdOutputMetadata(
                    exit_code=-1, working_dir=self._workspace.remote_root
                ),
            )

        text = stdout
        if stderr:
            text = f"{text}\n[stderr]\n{stderr}" if text else stderr
        if not text:
            text = "(no output)"
        return TerminalObservation.from_text(
            text=text,
            is_error=exit_code != 0 or timed_out,
            command=action.command,
            exit_code=exit_code,
            timeout=timed_out,
            metadata=CmdOutputMetadata(
                exit_code=exit_code,
                working_dir=self._workspace.remote_root,
            ),
        )


class E2BFileEditorExecutor(ToolExecutor[FileEditorAction, FileEditorObservation]):
    """Implements the documented file-editor commands over E2B file APIs."""

    def __init__(self, workspace: E2BWorkspace) -> None:
        self._workspace = workspace

    def __call__(
        self,
        action: FileEditorAction,
        conversation=None,  # type: ignore[no-untyped-def]
    ) -> FileEditorObservation:
        del conversation
        try:
            path = self._workspace.remote_path(action.path)
        except Exception:
            return self._error(action, "The requested path is outside the generated project.")

        if action.command == "view":
            return self._view(action, path)
        if action.command == "create":
            return self._create(action, path)
        if action.command == "str_replace":
            return self._str_replace(action, path)
        if action.command == "insert":
            return self._insert(action, path)
        return self._error(
            action,
            "undo_edit is not supported. Re-read the file and apply a new edit instead.",
            path=path,
        )

    # ── commands ────────────────────────────────────────────────────────────
    def _view(self, action: FileEditorAction, path: str) -> FileEditorObservation:
        sandbox = self._workspace.sandbox
        probe = sandbox.run(
            f"if [ -d {_q(path)} ]; then echo dir; elif [ -f {_q(path)} ]; then echo file; else echo missing; fi",
            cwd="/",
            timeout=30,
        )
        kind = probe.stdout.strip()
        if kind == "missing":
            return self._error(action, f"Path does not exist: {action.path}", path=path)
        if kind == "dir":
            listing = sandbox.run(
                f"find {_q(path)} -maxdepth 2 -not -path '*/.git/*' -not -path '*/node_modules/*' | sort | head -n 300",
                cwd="/",
                timeout=60,
            )
            return FileEditorObservation(
                command="view",
                path=path,
                content=[TextContent(text=listing.stdout or "(empty directory)")],
            )
        try:
            content = sandbox.read_text(path)
        except Exception as error:
            return self._error(action, f"File could not be read ({type(error).__name__}).", path=path)
        if len(content.encode("utf-8")) > MAX_VIEW_BYTES:
            return self._error(action, "File is too large to view in full.", path=path)

        lines = content.splitlines()
        start, end = 1, len(lines)
        if action.view_range and len(action.view_range) == 2:
            start = max(1, int(action.view_range[0]))
            requested_end = int(action.view_range[1])
            end = len(lines) if requested_end == -1 else min(len(lines), requested_end)
        if start > end:
            return self._error(action, "view_range is empty.", path=path)
        numbered = "\n".join(
            f"{index:>6}\t{lines[index - 1]}" for index in range(start, end + 1)
        )
        return FileEditorObservation(
            command="view",
            path=path,
            content=[TextContent(text=numbered or "(empty file)")],
        )

    def _create(self, action: FileEditorAction, path: str) -> FileEditorObservation:
        if action.file_text is None:
            return self._error(action, "create requires file_text.", path=path)
        if self._workspace.exists(path):
            return self._error(
                action, "create cannot overwrite an existing file. Use str_replace.", path=path
            )
        try:
            self._workspace.write_text(path, action.file_text)
        except Exception as error:
            return self._error(action, f"File could not be written ({type(error).__name__}).", path=path)
        return FileEditorObservation(
            command="create",
            path=path,
            prev_exist=False,
            old_content=None,
            new_content=action.file_text,
            content=[TextContent(text=f"Created {action.path}.")],
        )

    def _str_replace(self, action: FileEditorAction, path: str) -> FileEditorObservation:
        if not action.old_str:
            return self._error(action, "str_replace requires old_str.", path=path)
        # The public schema allows new_str to be omitted; the stock editor treats
        # that as a deletion of the matched text.
        replacement = action.new_str if action.new_str is not None else ""
        if action.old_str == replacement:
            return self._error(action, "old_str and new_str are identical.", path=path)
        try:
            original = self._workspace.read_text(path)
        except Exception as error:
            return self._error(action, f"File could not be read ({type(error).__name__}).", path=path)
        occurrences = original.count(action.old_str)
        if occurrences == 0:
            return self._error(action, "old_str was not found in the file.", path=path)
        if occurrences > 1:
            return self._error(
                action,
                f"old_str matches {occurrences} locations; include more context so it is unique.",
                path=path,
            )
        updated = original.replace(action.old_str, replacement, 1)
        try:
            self._workspace.write_text(path, updated)
        except Exception as error:
            return self._error(action, f"File could not be written ({type(error).__name__}).", path=path)
        return FileEditorObservation(
            command="str_replace",
            path=path,
            old_content=original,
            new_content=updated,
            content=[TextContent(text=f"Replaced one occurrence in {action.path}.")],
        )

    def _insert(self, action: FileEditorAction, path: str) -> FileEditorObservation:
        if action.new_str is None or action.insert_line is None:
            return self._error(action, "insert requires new_str and insert_line.", path=path)
        try:
            original = self._workspace.read_text(path)
        except Exception as error:
            return self._error(action, f"File could not be read ({type(error).__name__}).", path=path)
        lines = original.splitlines(keepends=True)
        if action.insert_line < 0 or action.insert_line > len(lines):
            return self._error(
                action, f"insert_line must be between 0 and {len(lines)}.", path=path
            )
        insertion = action.new_str if action.new_str.endswith("\n") else action.new_str + "\n"
        lines.insert(action.insert_line, insertion)
        updated = "".join(lines)
        try:
            self._workspace.write_text(path, updated)
        except Exception as error:
            return self._error(action, f"File could not be written ({type(error).__name__}).", path=path)
        return FileEditorObservation(
            command="insert",
            path=path,
            old_content=original,
            new_content=updated,
            content=[TextContent(text=f"Inserted text in {action.path}.")],
        )

    def _error(
        self,
        action: FileEditorAction,
        message: str,
        *,
        path: str | None = None,
    ) -> FileEditorObservation:
        return FileEditorObservation(
            command=action.command,
            path=path or action.path,
            content=[TextContent(text=message)],
            is_error=True,
        )


def _q(value: str) -> str:
    return "'" + value.replace("'", "'\"'\"'") + "'"
