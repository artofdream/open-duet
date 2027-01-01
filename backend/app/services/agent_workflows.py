"""An agent's saved workflows: a reviewed recording of what an earlier run did.

One JSON file, `workflows/<name>/workflow.json`, in the agent's own folder, next
to its skills. A workflow is a separate kind of thing from a skill: a skill is
text the person picks; a workflow is a list of recorded steps. Saving one runs
nothing, and nothing here can run it: a later phase replays steps one by one
through the normal approval gate. It is saved switched off.

Same file rules as skills: every string passes the notes' secret redaction on
the way in and on the way out, files are written atomically and readable by
this account only, a symlink anywhere on the path is refused, size is capped,
and a lock serializes changes. Undo removes only the unchanged creation.
"""

import hashlib
import json
import os
import re
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime

from app.services.agent_memory import agent_home, redact_json

WORKFLOWS_DIR = "workflows"
WORKFLOW_FILE = "workflow.json"
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")
DESCRIPTION_MAX = 300
FILE_MAX_BYTES = 512 * 1024
MAX_STEPS = 200
MAX_WORKFLOWS = 30
SOURCE_PREFIX = "recorded:"
VERSION = 1


class WorkflowError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


@dataclass
class Workflow:
    name: str
    description: str
    enabled: bool
    source: str
    quality: str
    quality_label: str
    steps: list[dict]
    provider: str = ""
    host_os: str = ""
    dialects: list[str] = field(default_factory=list)
    request: str = ""
    outcome: str = ""
    inputs: list[dict] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    created_at: str = ""
    updated_at: datetime | None = None
    bytes: int = 0
    revision: str = ""


def check_name(name: str) -> str:
    if not isinstance(name, str) or not NAME_RE.match(name):
        raise WorkflowError(
            422, "invalid_workflow_name", "A recorded run name uses lowercase letters, digits and dashes, up to 48 characters."
        )
    return name


def _one_line(value: str) -> str:
    return " ".join(str(value or "").split())


# --- the folder --------------------------------------------------------------------------


def _root(agent_id: int, *, create: bool = False):
    home = agent_home(agent_id)
    root = home / WORKFLOWS_DIR
    for path in (home, root):
        if path.is_symlink():
            raise WorkflowError(409, "workflow_path_unsafe", "The recorded runs folder is a link, so it is not used.")
    if create:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
    return root


def _dir(agent_id: int, name: str, *, create: bool = False):
    check_name(name)
    directory = _root(agent_id, create=create) / name
    if directory.is_symlink():
        raise WorkflowError(409, "workflow_path_unsafe", "This recorded run is a link, so it is not used.")
    if create:
        directory.mkdir(exist_ok=True, mode=0o700)
    return directory


@contextmanager
def _lock(agent_id: int):
    """Serialize changes across workers. The lock file sits outside workflow folders and is never unlinked."""
    root = _root(agent_id, create=True)
    path = root.parent / ".workflows.lock"
    if path.is_symlink():
        raise WorkflowError(409, "workflow_path_unsafe", "The recorded runs lock is a link, so it is not used.")
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "r+b") as handle:
        if os.name == "nt":
            import msvcrt

            if os.fstat(handle.fileno()).st_size == 0:
                handle.write(b"0")
                handle.flush()
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
        else:
            import fcntl

            fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
        try:
            yield
        finally:
            if os.name == "nt":
                handle.seek(0)
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


# --- read --------------------------------------------------------------------------------


def _read(agent_id: int, name: str) -> Workflow | None:
    directory = _dir(agent_id, name)
    path = directory / WORKFLOW_FILE
    if not directory.is_dir() or path.is_symlink() or not path.is_file():
        return None
    try:
        stat = path.stat()
        if stat.st_size > FILE_MAX_BYTES:
            return None
        text = path.read_text(encoding="utf-8")
        data = redact_json(json.loads(text))
    except (OSError, UnicodeDecodeError, ValueError):
        return None
    if not isinstance(data, dict) or data.get("version") != VERSION or not isinstance(data.get("steps"), list):
        return None
    return Workflow(
        name=name,
        description=_one_line(data.get("description"))[:DESCRIPTION_MAX],
        enabled=data.get("enabled") is True,
        source=_one_line(data.get("source"))[:80],
        quality=str(data.get("quality") or ""),
        quality_label=str(data.get("quality_label") or ""),
        steps=[s for s in data["steps"] if isinstance(s, dict)][:MAX_STEPS],
        provider=str(data.get("provider") or ""),
        host_os=str(data.get("host_os") or ""),
        dialects=[str(d) for d in data.get("dialects") or []],
        request=str(data.get("request") or ""),
        outcome=str(data.get("outcome") or ""),
        inputs=[i for i in data.get("inputs") or [] if isinstance(i, dict)],
        warnings=[str(w) for w in data.get("warnings") or []],
        created_at=str(data.get("created_at") or ""),
        updated_at=datetime.fromtimestamp(stat.st_mtime, UTC),
        bytes=stat.st_size,
        revision=hashlib.sha256(f"{stat.st_mtime_ns}:{stat.st_ino}:".encode() + text.encode()).hexdigest(),
    )


def list_workflows(agent_id: int) -> list[Workflow]:
    root = _root(agent_id)
    if not root.is_dir():
        return []
    found = []
    for entry in sorted(os.listdir(root)):
        if not NAME_RE.match(entry):
            continue
        try:
            workflow = _read(agent_id, entry)
        except WorkflowError:
            continue
        if workflow is not None:
            found.append(workflow)
    return found[:MAX_WORKFLOWS]


def read_workflow(agent_id: int, name: str) -> Workflow:
    workflow = _read(agent_id, name)
    if workflow is None:
        raise WorkflowError(404, "workflow_not_found", "No such recorded run.")
    return workflow


# --- write -------------------------------------------------------------------------------


def create_workflow(agent_id: int, name: str, description: str, draft: dict, *, source: str) -> Workflow:
    """Save a reviewed draft as a new, switched-off workflow. Refuses an existing name."""
    check_name(name)
    description = _one_line(redact_json(description))
    if not description:
        raise WorkflowError(422, "invalid_workflow", "A recorded run needs a short description.")
    if len(description) > DESCRIPTION_MAX:
        raise WorkflowError(422, "invalid_workflow", f"The description must be at most {DESCRIPTION_MAX} characters.")
    steps = draft.get("steps") or []
    if not steps:
        raise WorkflowError(422, "invalid_workflow", "A recorded run needs at least one step.")
    if len(steps) > MAX_STEPS:
        raise WorkflowError(422, "workflow_too_large", f"A recorded run can have at most {MAX_STEPS} steps.")
    document = redact_json({
        "version": VERSION,
        "name": name,
        "description": description,
        "enabled": False,
        "source": _one_line(source)[:80],
        "created_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "provider": draft.get("provider"),
        "host_os": draft.get("host_os"),
        "dialects": draft.get("dialects") or [],
        "request": draft.get("request"),
        "outcome": draft.get("outcome"),
        "inputs": draft.get("inputs") or [],
        "quality": draft.get("quality"),
        "quality_label": draft.get("quality_label"),
        "warnings": draft.get("warnings") or [],
        "steps": steps,
    })
    text = json.dumps(document, ensure_ascii=False, indent=2)
    if len(text.encode("utf-8")) > FILE_MAX_BYTES:
        raise WorkflowError(
            422, "workflow_too_large", f"A recorded run can be at most {FILE_MAX_BYTES // 1024} KB. Leave out some steps."
        )
    with _lock(agent_id):
        if (_dir(agent_id, name) / WORKFLOW_FILE).exists():
            raise WorkflowError(409, "workflow_exists", "A recorded run with this name already exists. Choose another name.")
        existing = {w.name for w in list_workflows(agent_id)}
        if len(existing) >= MAX_WORKFLOWS:
            raise WorkflowError(422, "too_many_workflows", f"An agent can have at most {MAX_WORKFLOWS} recorded runs.")
        directory = _dir(agent_id, name, create=True)
        path = directory / WORKFLOW_FILE
        if path.is_symlink():
            raise WorkflowError(409, "workflow_path_unsafe", "This recorded run is a link, so it is not used.")
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".workflow-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(text)
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    return read_workflow(agent_id, name)


def _delete(agent_id: int, name: str) -> None:
    directory = _dir(agent_id, name)
    path = directory / WORKFLOW_FILE
    if not directory.is_dir() or not (path.is_file() or path.is_symlink()):
        raise WorkflowError(404, "workflow_not_found", "No such recorded run.")
    # Only the workflow file and our own temp files go; anything else in the folder stays.
    path.unlink()
    for leftover in directory.glob(".workflow-*.tmp"):
        leftover.unlink(missing_ok=True)
    try:
        directory.rmdir()
    except OSError:
        pass


def set_enabled(agent_id: int, name: str, enabled: bool) -> Workflow:
    """Switch a saved workflow on or off. Only the `enabled` field changes; the steps are never rewritten."""
    check_name(name)
    with _lock(agent_id):
        directory = _dir(agent_id, name)
        path = directory / WORKFLOW_FILE
        current = read_workflow(agent_id, name)  # 404 when missing, unreadable or a link
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise WorkflowError(404, "workflow_not_found", "No such recorded run.") from None
        data["enabled"] = bool(enabled)
        text = json.dumps(data, ensure_ascii=False, indent=2)
        if current.enabled == bool(enabled):
            return current
        fd, tmp = tempfile.mkstemp(dir=directory, prefix=".workflow-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(text)
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
    return read_workflow(agent_id, name)


def delete_workflow(agent_id: int, name: str) -> None:
    check_name(name)
    with _lock(agent_id):
        _delete(agent_id, name)


def undo_workflow(agent_id: int, name: str, expected_revision: str) -> None:
    """Remove a workflow just recorded, only if it is still exactly as saved."""
    check_name(name)
    with _lock(agent_id):
        try:
            current = read_workflow(agent_id, name)
        except WorkflowError:
            raise WorkflowError(409, "workflow_undo_stale", "This recorded run is gone or changed, so Undo was refused.") from None
        if current.revision != expected_revision or not current.source.startswith(SOURCE_PREFIX):
            raise WorkflowError(409, "workflow_undo_stale", "This recorded run changed after it was saved. Undo was refused.")
        _delete(agent_id, name)


def remove_all(agent_id: int) -> None:
    """Delete every workflow of an agent (the agent was removed). Never follows a link, never fails the caller."""
    try:
        root = _root(agent_id)
        if not root.is_dir():
            return
        for entry in os.listdir(root):
            if NAME_RE.match(entry):
                try:
                    delete_workflow(agent_id, entry)
                except WorkflowError:
                    pass
        root.rmdir()
    except (OSError, WorkflowError):
        pass
