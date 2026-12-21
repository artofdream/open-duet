"""Local Whisper speech-to-text service on CPU or GPU using faster-whisper."""

import importlib.util
import logging
import math
import os
import tempfile
import threading
from typing import Any

logger = logging.getLogger(__name__)

_MODEL_LOCK = threading.Lock()
_LOADED_MODEL: Any = None
_LOADED_MODEL_SIZE: str | None = None
_DEVICE_INFO_CACHE: tuple[str, str] | None = None


def is_available() -> bool:
    """Return True if faster-whisper is installed and importable."""
    return importlib.util.find_spec("faster_whisper") is not None


def get_device_info() -> tuple[str, str]:
    """Detect available hardware device and compute type.

    Returns (device, compute_type), e.g. ('cuda', 'float16') or ('cpu', 'int8').
    """
    global _DEVICE_INFO_CACHE
    if _DEVICE_INFO_CACHE is not None:
        return _DEVICE_INFO_CACHE
    if importlib.util.find_spec("ctranslate2") is not None:
        try:
            import ctranslate2
            if ctranslate2.get_cuda_device_count() > 0:
                _DEVICE_INFO_CACHE = ("cuda", "float16")
                return _DEVICE_INFO_CACHE
        except Exception:
            pass
    _DEVICE_INFO_CACHE = ("cpu", "int8")
    return _DEVICE_INFO_CACHE


def use_cpu(reason: str) -> None:
    """Stop using the graphics card and load the model again on the CPU.

    A graphics card is picked when the library can see one, but its software (for NVIDIA, the CUDA 12 libraries)
    may be missing, and then the failure shows only when the model first runs (BL-193). Must not be called while
    holding the model lock."""
    global _DEVICE_INFO_CACHE, _LOADED_MODEL, _LOADED_MODEL_SIZE
    logger.warning("Local Whisper cannot use the graphics card (%s); using the CPU.", reason)
    with _MODEL_LOCK:
        _DEVICE_INFO_CACHE = ("cpu", "int8")
        _LOADED_MODEL = None
        _LOADED_MODEL_SIZE = None


def _gpu_failure(error: BaseException) -> bool:
    """Whether an error looks like missing or broken graphics-card software rather than a bad recording."""
    text = str(error).lower()
    return isinstance(error, (RuntimeError, OSError)) and any(
        word in text for word in ("cublas", "cudnn", "cuda", "cufft", "curand", "nvrtc")
    )


def get_model(model_size: str = "tiny"):
    """Get or lazily initialize the singleton WhisperModel."""
    global _LOADED_MODEL, _LOADED_MODEL_SIZE
    with _MODEL_LOCK:
        if _LOADED_MODEL is not None and _LOADED_MODEL_SIZE == model_size:
            return _LOADED_MODEL

        from faster_whisper import WhisperModel

        device, compute_type = get_device_info()
        logger.info(
            "Loading local Whisper model '%s' on device '%s' (%s)",
            model_size,
            device,
            compute_type,
        )
        # The checked copy the person installed, when there is one: no network, and the files are the pinned ones.
        from app.services import voice_models

        local = voice_models.installed_path(model_size)
        _LOADED_MODEL = (
            WhisperModel(local, device=device, compute_type=compute_type, local_files_only=True)
            if local
            else WhisperModel(model_size, device=device, compute_type=compute_type)
        )
        _LOADED_MODEL_SIZE = model_size
        return _LOADED_MODEL


def _transcribe_once(file_path: str, model_size: str, language: str | None, word_timestamps: bool) -> dict[str, Any]:
    model = get_model(model_size)
    segments_gen, info = model.transcribe(file_path, language=language, beam_size=1, word_timestamps=word_timestamps)

    segments = []
    words: list[dict[str, Any]] = []
    text_parts = []
    for i, seg in enumerate(segments_gen, 1):
        clean_text = seg.text.strip()
        if clean_text:
            text_parts.append(clean_text)
            segments.append({
                "id": i,
                "start": round(seg.start, 2),
                "end": round(seg.end, 2),
                "text": clean_text,
            })
        if word_timestamps:
            for word in getattr(seg, "words", None) or []:
                spoken = word.word.strip()
                if spoken:
                    words.append({"word": spoken, "start": round(float(word.start), 2), "end": round(float(word.end), 2)})

    full_text = " ".join(text_parts).strip()
    duration = round(info.duration, 2) if (info.duration and math.isfinite(info.duration)) else 0.0

    device, _ = get_device_info()
    result = {
        "text": full_text,
        "segments": segments,
        "duration_seconds": duration,
        "language": info.language,
        "language_probability": round(info.language_probability, 3) if info.language_probability else 1.0,
        "provider": "local",
        "model": f"whisper-{model_size}",
        "device": device,
        "complete": True,
    }
    if word_timestamps:
        result["words"] = words
    return result


def transcribe_file(
    file_path: str, model_size: str = "tiny", language: str | None = None, word_timestamps: bool = False
) -> dict[str, Any]:
    """Transcribe an audio file using local Whisper.

    Returns standard transcription result dict matching Suparagent schema. With `word_timestamps`, the result also
    has `words`: each word with its start and end in seconds. If the graphics card is picked but its software is
    missing, the run is repeated once on the CPU (BL-193).
    """
    try:
        return _transcribe_once(file_path, model_size, language, word_timestamps)
    except Exception as error:
        if get_device_info()[0] != "cuda" or not _gpu_failure(error):
            raise
        use_cpu(str(error).splitlines()[0][:200])
        return _transcribe_once(file_path, model_size, language, word_timestamps)


def transcribe_bytes(
    data: bytes, filename: str = "recording.wav", model_size: str = "tiny", language: str | None = None,
    word_timestamps: bool = False,
) -> dict[str, Any]:
    """Transcribe in-memory audio bytes by writing to a temporary file."""
    ext = os.path.splitext(filename)[1].lower() or ".wav"
    with tempfile.NamedTemporaryFile(suffix=ext, delete=False) as tmp:
        tmp.write(data)
        tmp_path = tmp.name

    try:
        return transcribe_file(tmp_path, model_size=model_size, language=language, word_timestamps=word_timestamps)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass

