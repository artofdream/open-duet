"""The speech model Point and ask listens with, installed only when the person says so.

The files come from one pinned upstream revision and each is checked against a SHA-256 written down here, so a
changed or damaged download is thrown away and never used. They live in one folder under the user's home
(`~/.suparagent/models/<id>`), shared by every account on this machine; nothing outside that folder is touched.
Once installed, transcription loads them from disk and needs no network.
"""

import hashlib
import logging
import os
import shutil
import threading
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path

logger = logging.getLogger(__name__)

BASE_URL = "https://huggingface.co"
CHUNK = 1024 * 256


@dataclass(frozen=True)
class VoiceModel:
    id: str
    repo: str
    revision: str
    # file name -> (size in bytes, SHA-256)
    files: dict[str, tuple[int, str]]
    licence: str

    @property
    def bytes(self) -> int:
        return sum(size for size, _ in self.files.values())


MODELS: dict[str, VoiceModel] = {
    "whisper-tiny": VoiceModel(
        id="whisper-tiny",
        repo="Systran/faster-whisper-tiny",
        revision="d90ca5fe260221311c53c58e660288d3deb8d356",
        files={
            "config.json": (2249, "a73a28cdfe1c43ccc7202fa333d1f89c202477271407ae9a7f19afa52039cac8"),
            "model.bin": (75538270, "dcb76c6586fc06cbdac6dd21f14cfd129cc4cdd9dce19bf4ffa62e59cbe6e6d1"),
            "tokenizer.json": (2203239, "fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab"),
            "vocabulary.txt": (459861, "34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913"),
        },
        licence="MIT",
    ),
}
DEFAULT_ID = "whisper-tiny"
# The name `local_whisper` uses for the same model.
SIZE_TO_ID = {"tiny": "whisper-tiny"}

# Written last, after every file passed its check; a folder without it is not an install.
_DONE = ".verified"

_LOCK = threading.Lock()
_STATE: dict[str, dict] = {}  # id -> {"done": int, "total": int, "error": str | None, "running": bool}


class VoiceModelError(Exception):
    """An install could not finish. The message is safe to show."""


def root() -> Path:
    return Path.home() / ".suparagent" / "models"


def folder(model_id: str) -> Path:
    if model_id not in MODELS:
        raise KeyError(model_id)
    return root() / model_id


def installed(model_id: str) -> bool:
    """Whether the model's folder was fully installed and its files are still the right size."""
    model = MODELS.get(model_id)
    if model is None:
        return False
    where = folder(model_id)
    if not (where / _DONE).is_file():
        return False
    try:
        return all((where / name).stat().st_size == size for name, (size, _) in model.files.items())
    except OSError:
        return False


def installed_path(size: str) -> str | None:
    """The folder to load for a model size name such as "tiny", or None when it is not installed."""
    model_id = SIZE_TO_ID.get(size)
    return str(folder(model_id)) if model_id and installed(model_id) else None


def status(model_id: str = DEFAULT_ID) -> dict:
    model = MODELS[model_id]
    with _LOCK:
        state = dict(_STATE.get(model_id, {}))
    running = bool(state.get("running"))
    return {
        "id": model.id,
        "bytes": model.bytes,
        "licence": model.licence,
        "installed": installed(model_id),
        "installing": {"done": state.get("done", 0), "total": model.bytes} if running else None,
        "error": None if running else state.get("error"),
    }


def _download(model: VoiceModel, name: str) -> Iterator[bytes]:
    import httpx

    url = f"{BASE_URL}/{model.repo}/resolve/{model.revision}/{name}"
    with httpx.stream("GET", url, follow_redirects=True, timeout=httpx.Timeout(30.0, read=120.0)) as response:
        response.raise_for_status()
        yield from response.iter_bytes(CHUNK)


Fetch = Callable[[VoiceModel, str], Iterator[bytes]]


def _run(model: VoiceModel, fetch: Fetch) -> None:
    where = folder(model.id)
    partial = where.with_name(model.id + ".partial")
    shutil.rmtree(partial, ignore_errors=True)
    partial.mkdir(parents=True, exist_ok=True)
    try:
        for name, (size, digest) in model.files.items():
            hasher = hashlib.sha256()
            written = 0
            with open(partial / name, "wb") as out:
                for chunk in fetch(model, name):
                    written += len(chunk)
                    if written > size:
                        raise VoiceModelError("The download was larger than expected, so it was thrown away.")
                    hasher.update(chunk)
                    out.write(chunk)
                    with _LOCK:
                        _STATE[model.id]["done"] += len(chunk)
            if written != size or hasher.hexdigest() != digest:
                raise VoiceModelError("The download did not match its checksum, so it was thrown away.")
        (partial / _DONE).write_text(model.revision, encoding="utf-8")
        shutil.rmtree(where, ignore_errors=True)
        os.replace(partial, where)
        with _LOCK:
            _STATE[model.id].update(error=None)
    except VoiceModelError as error:
        shutil.rmtree(partial, ignore_errors=True)
        with _LOCK:
            _STATE[model.id].update(error=str(error))
    except Exception as error:  # network, disk
        logger.warning("voice model install failed: %s", error)
        shutil.rmtree(partial, ignore_errors=True)
        with _LOCK:
            _STATE[model.id].update(error="The model could not be downloaded. Check the connection and try again.")
    finally:
        with _LOCK:
            _STATE[model.id]["running"] = False


def start_install(model_id: str = DEFAULT_ID, *, fetch: Fetch | None = None, wait: bool = False) -> bool:
    """Begins the install in the background. False when it is already installed or already running. The caller
    must have the person's consent; this does not ask."""
    model = MODELS[model_id]
    with _LOCK:
        if _STATE.get(model_id, {}).get("running") or installed(model_id):
            return False
        _STATE[model_id] = {"done": 0, "error": None, "running": True}
    worker = threading.Thread(target=_run, args=(model, fetch or _download), name=f"voice-model-{model_id}", daemon=True)
    worker.start()
    if wait:
        worker.join()
    return True


def remove(model_id: str = DEFAULT_ID) -> None:
    with _LOCK:
        if _STATE.get(model_id, {}).get("running"):
            raise VoiceModelError("The model is being installed; try again when it has finished.")
    shutil.rmtree(folder(model_id), ignore_errors=True)
    with _LOCK:
        _STATE.pop(model_id, None)
