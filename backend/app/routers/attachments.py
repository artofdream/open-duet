"""Files attached to messages (docs/EVERYDAY.md)."""

import asyncio
import logging
import contextlib
import threading
from pathlib import Path

from fastapi import Request, APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel

from app.routers.threads import _thread_or_404, get_runtime
from app.services import attachments, audio_ingestion
from app.services.local_access_policy import require_local_access
from app.services.thread_runtime import ThreadRuntime

router = APIRouter(prefix="/threads", tags=["Attachments"], dependencies=[Depends(require_local_access)])

_READ_LIMIT = max(attachments.IMAGE_MAX_BYTES, audio_ingestion.MAX_BYTES, attachments.DOCUMENT_MAX_BYTES, attachments.VIDEO_MAX_BYTES) + 1


class AttachmentResponse(BaseModel):
    id: str
    name: str
    mime: str
    bytes: int
    # image | text | audio | document | video
    kind: str
    transcript: dict | None = None
    extracted_text: str | None = None


def _refuse(error: attachments.AttachmentError) -> HTTPException:
    return HTTPException(status_code=error.status, detail={"error_code": error.code, "message": error.message})


@router.post("/{thread_id}/attachments", response_model=AttachmentResponse, status_code=201)
async def upload_attachment(
    thread_id: int, request: Request, file: UploadFile = File(...), consent_provider: str | None = Form(None), rt: ThreadRuntime = Depends(get_runtime)
):
    """Store one file for this conversation's next message. Send its id in
    `attachment_ids` with the turn."""
    await _thread_or_404(rt, thread_id)
    data = await file.read(_READ_LIMIT)
    if len(data) >= _READ_LIMIT:
        raise _refuse(
            attachments.AttachmentError(
                413, "too_large", f"{attachments.display_name(file.filename)} is over the upload limit."
            )
        )
    try:
        transcript = None
        if (file.content_type and file.content_type.startswith("audio/")) or Path(file.filename or "").suffix.lower() in audio_ingestion.TYPES:
            transcript = await _while_connected(request, audio_ingestion.transcribe(attachments.display_name(file.filename), data, consent_provider))
        await _thread_or_404(rt, thread_id)
        saved = await run_in_threadpool(attachments.save, thread_id, file.filename, file.content_type, data, transcript=transcript)
    except attachments.AttachmentError as error:
        raise _refuse(error) from None
    return AttachmentResponse(**saved.public())


@router.get("/{thread_id}/attachments/{attachment_id}")
async def get_attachment(thread_id: int, attachment_id: str, rt: ThreadRuntime = Depends(get_runtime)):
    """The attached file's bytes. Images are shown inline; text is served as
    plain text. Never interpreted by the browser as a page."""
    await _thread_or_404(rt, thread_id)
    try:
        attachment, data = await run_in_threadpool(attachments.read_bytes, thread_id, attachment_id)
    except attachments.AttachmentError as error:
        raise _refuse(error) from None
    media = attachment.mime if attachment.kind in ("image", "audio", "video", "document") else "text/plain; charset=utf-8"
    return Response(
        content=data,
        media_type=media,
        headers={
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, max-age=3600",
        },
    )


@router.get("/audio/capabilities")
async def audio_capabilities():
    return await asyncio.to_thread(audio_ingestion.capabilities)


class DictatedWord(BaseModel):
    word: str
    start: float
    end: float


class DictationResponse(BaseModel):
    text: str
    duration_seconds: float = 0.0
    device: str = "cpu"
    # Only when `word_timestamps` was asked for: each word with its start and end in seconds.
    words: list[DictatedWord] | None = None


class VoiceModelResponse(BaseModel):
    id: str
    bytes: int
    licence: str
    installed: bool
    installing: dict | None = None
    error: str | None = None


class VoiceModelInstall(BaseModel):
    # The person agreed to download the model. Without it nothing is fetched.
    consent: bool = False


@router.get("/audio/voice-model", response_model=VoiceModelResponse)
async def voice_model_status():
    """The speech model Point and ask uses: installed or not, and how far an install has got."""
    from app.services import voice_models

    return voice_models.status()


@router.post("/audio/voice-model", response_model=VoiceModelResponse, status_code=202)
async def install_voice_model(body: VoiceModelInstall):
    """Downloads the speech model, only with the person's consent. Poll the GET for progress."""
    from app.services import local_whisper, voice_models

    if not body.consent:
        raise HTTPException(status_code=400, detail={"error_code": "consent_required", "message": "Agree to the download first."})
    if not local_whisper.is_available():
        raise HTTPException(status_code=503, detail={"error_code": "dictation_unavailable", "message": "Local dictation is not available on this machine."})
    voice_models.start_install()
    return voice_models.status()


@router.delete("/audio/voice-model", response_model=VoiceModelResponse)
async def remove_voice_model():
    from app.services import voice_models

    try:
        voice_models.remove()
    except voice_models.VoiceModelError as error:
        raise HTTPException(status_code=409, detail={"error_code": "voice_model_busy", "message": str(error)})
    return voice_models.status()


@router.post("/audio/dictate", response_model=DictationResponse)
async def dictate_audio(
    file: UploadFile = File(...), word_timestamps: bool = Form(False), installed_only: bool = Form(False)
):
    """Transcribe a microphone recording using local Whisper on CPU/GPU. With `installed_only`, only a model the
    person already installed is used; nothing is downloaded (409 `voice_model_missing` otherwise)."""
    from app.services import local_whisper, voice_models

    if installed_only and not voice_models.installed(voice_models.DEFAULT_ID):
        raise HTTPException(status_code=409, detail={"error_code": "voice_model_missing", "message": "The speech model is not installed."})
    data = await file.read(audio_ingestion.MAX_BYTES + 1)
    if len(data) > audio_ingestion.MAX_BYTES:
        raise _refuse(
            attachments.AttachmentError(413, "too_large", "Voice recording is over the upload limit.")
        )
    if not data:
        raise _refuse(
            attachments.AttachmentError(400, "empty_file", "The voice recording is empty.")
        )
    filename = file.filename or "recording.webm"
    try:
        result = await asyncio.to_thread(
            lambda: local_whisper.transcribe_bytes(data, filename, word_timestamps=word_timestamps)
        )
        return DictationResponse(
            text=result.get("text", "").strip(),
            duration_seconds=result.get("duration_seconds", 0.0),
            device=result.get("device", "cpu"),
            words=result.get("words") if word_timestamps else None,
        )
    except ImportError:
        raise HTTPException(status_code=503, detail={"error_code": "dictation_unavailable", "message": "Local dictation is not available on this machine."})
    except Exception:
        logging.getLogger(__name__).exception("dictation failed")
        raise HTTPException(status_code=500, detail={"error_code": "dictation_failed", "message": "Dictation failed. Try again."})


class TranscriptionResponse(BaseModel):
    text: str


@router.post("/audio/transcribe", response_model=TranscriptionResponse)
async def transcribe_recording(request: Request, file: UploadFile = File(...), consent_provider: str | None = Form(None)):
    """Words for a short recording a paired phone dictated. Nothing is stored. `consent_provider` must name the
    provider the person agreed to (`GET /threads/audio/capabilities`), as for an audio attachment."""
    data = await file.read(audio_ingestion.MAX_BYTES + 1)
    try:
        transcript = await _while_connected(
            request, audio_ingestion.transcribe(attachments.display_name(file.filename), data, consent_provider)
        )
    except attachments.AttachmentError as error:
        raise _refuse(error) from None
    text = transcript.get("text", "").strip()
    return TranscriptionResponse(text="" if text == "[No speech detected]" else text)


class AudioURLRequest(BaseModel):
    url: str
    consent_provider: str


@router.post("/{thread_id}/attachments/audio-url", response_model=AttachmentResponse, status_code=201)
async def import_audio_url(thread_id: int, body: AudioURLRequest, request: Request, rt: ThreadRuntime = Depends(get_runtime)):
    await _thread_or_404(rt, thread_id)
    try:
        audio_ingestion.require_consent(body.consent_provider)
        cancelled = threading.Event()
        try:
            name, data = await _while_connected(request, asyncio.to_thread(audio_ingestion.fetch_url, body.url, cancelled))
        finally:
            cancelled.set()
        name = attachments.display_name(name)
        transcript = await _while_connected(request, audio_ingestion.transcribe(name, data, body.consent_provider))
        transcript["source_url"] = body.url
        await _thread_or_404(rt, thread_id)
        saved = attachments.save(thread_id, name, None, data, transcript=transcript)
    except attachments.AttachmentError as error:
        raise _refuse(error) from None
    return AttachmentResponse(**saved.public())


async def _while_connected(request: Request, operation):
    """Cancel outbound provider requests when the user disconnects; never save partial output."""
    task = asyncio.create_task(operation)
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.1)
            if await request.is_disconnected():
                raise attachments.AttachmentError(499, "audio_cancelled", "Audio processing was cancelled. No attachment was stored.")
        return await task
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
