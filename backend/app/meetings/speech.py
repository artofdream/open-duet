"""Keep native speech libraries off the desktop server's threads.

One local child per meeting keeps the model warm. Only verified meeting audio
goes over stdin. Killing a stalled child won't strand a thread in the API.
"""

import asyncio
import base64
import contextlib
import io
import json
import os
import sys
import wave
from pathlib import Path

MAX_PCM = 524288
START_TIMEOUT = 120
SEGMENT_TIMEOUT = 15


def _wav(pcm: bytes) -> bytes:
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    return output.getvalue()


def main() -> None:
    from app.services import local_whisper

    # No audio is read or captured during model startup.
    local_whisper.get_model()
    print("ready", flush=True)
    for line in sys.stdin.buffer:
        pcm = base64.b64decode(line.strip(), validate=True)
        if not pcm or len(pcm) % 2 or len(pcm) > MAX_PCM:
            raise ValueError("Invalid meeting audio.")
        result = local_whisper.transcribe_bytes(_wav(pcm), "meeting.wav")
        print(json.dumps(result["text"].strip()), flush=True)


async def start():
    args = ["--meeting-speech"] if getattr(sys, "frozen", False) else ["-m", "app.meetings.speech"]
    return await asyncio.create_subprocess_exec(
        sys.executable, *args, cwd=Path(__file__).resolve().parents[2],
        env={**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"},
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )


async def ready(proc, stop: asyncio.Event) -> bool:
    response = asyncio.create_task(proc.stdout.readline())
    cancelled = asyncio.create_task(stop.wait())
    try:
        await asyncio.wait((response, cancelled), timeout=START_TIMEOUT, return_when=asyncio.FIRST_COMPLETED)
        if stop.is_set():
            return False
        if not response.done() or response.result().strip() != b"ready":
            raise RuntimeError("Local Whisper could not start. Check the speech model installation and retry.")
        return True
    finally:
        response.cancel()
        cancelled.cancel()
        await asyncio.gather(response, cancelled, return_exceptions=True)


async def transcribe(proc, encoded: str) -> str:
    if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_PCM + 2) // 3):
        raise ValueError("Invalid meeting audio.")
    pcm = base64.b64decode(encoded, validate=True)
    if not pcm or len(pcm) % 2 or len(pcm) > MAX_PCM:
        raise ValueError("Invalid meeting audio.")
    try:
        async with asyncio.timeout(SEGMENT_TIMEOUT):
            proc.stdin.write(encoded.encode("ascii") + b"\n")
            await proc.stdin.drain()
            response = await proc.stdout.readline()
            if not response:
                raise RuntimeError("Local Whisper exited before transcribing the audio.")
            return json.loads(response)
    except TimeoutError:
        raise RuntimeError("Local Whisper stopped responding. The transcript may be incomplete.") from None
    except (ConnectionError, ValueError):
        raise RuntimeError("Local Whisper could not transcribe the meeting audio.") from None


async def close(proc) -> None:
    if proc.returncode is None:
        proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 1)
        except TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            await proc.wait()


if __name__ == "__main__":
    main()
