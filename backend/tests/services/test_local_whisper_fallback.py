"""Local Whisper: a graphics card whose software is missing falls back to the CPU once (BL-193), and word
timestamps are returned only when asked for. No model is loaded: a fake stands in for it."""

from types import SimpleNamespace

import pytest

from app.services import local_whisper as lw

CUDA_ERROR = "Library cublas64_12.dll is not found or cannot be loaded"


def _words():
    return [
        SimpleNamespace(word=" Move", start=0.0, end=0.4),
        SimpleNamespace(word=" this", start=0.4, end=0.7),
        SimpleNamespace(word=" ", start=0.7, end=0.8),  # blank: dropped
    ]


def _fake_model(device: str, *, fail: str | None = None, when: str = "call"):
    """A stand-in for WhisperModel on `device`. `fail` is the error a run raises; `when` is when it shows."""

    class Model:
        calls = 0

        def transcribe(self, path, language=None, beam_size=1, word_timestamps=False):
            Model.calls += 1

            def segments():
                if fail and when == "iteration":
                    raise RuntimeError(fail)
                yield SimpleNamespace(text=" Move this", start=0.0, end=1.0, words=_words() if word_timestamps else None)

            if fail and when == "call":
                raise RuntimeError(fail)
            info = SimpleNamespace(duration=1.0, language="en", language_probability=0.99)
            return segments(), info

    return Model()


@pytest.fixture
def whisper(monkeypatch):
    """The module with a fresh device cache and a model factory that records what it was asked for."""
    monkeypatch.setattr(lw, "_DEVICE_INFO_CACHE", ("cuda", "float16"))
    monkeypatch.setattr(lw, "_LOADED_MODEL", None)
    monkeypatch.setattr(lw, "_LOADED_MODEL_SIZE", None)
    state = SimpleNamespace(devices=[], cuda_error=CUDA_ERROR, when="call", cpu_error=None)

    def get_model(size="tiny"):
        device = lw.get_device_info()[0]
        state.devices.append(device)
        fail = state.cuda_error if device == "cuda" else state.cpu_error
        return _fake_model(device, fail=fail, when=state.when)

    monkeypatch.setattr(lw, "get_model", get_model)
    return state


@pytest.mark.parametrize("when", ["call", "iteration"])
def test_missing_gpu_software_falls_back_to_cpu_once(whisper, when):
    whisper.when = when
    result = lw.transcribe_file("x.wav")
    assert result["text"] == "Move this" and result["device"] == "cpu"
    assert whisper.devices == ["cuda", "cpu"]
    # The next run goes straight to the CPU: no second try on the card.
    lw.transcribe_file("x.wav")
    assert whisper.devices == ["cuda", "cpu", "cpu"]


def test_an_unrelated_error_on_the_card_is_not_hidden(whisper):
    whisper.cuda_error = "audio could not be decoded"
    with pytest.raises(RuntimeError, match="decoded"):
        lw.transcribe_file("x.wav")
    assert whisper.devices == ["cuda"] and lw.get_device_info()[0] == "cuda"


def test_a_cpu_failure_is_not_retried(whisper, monkeypatch):
    monkeypatch.setattr(lw, "_DEVICE_INFO_CACHE", ("cpu", "int8"))
    whisper.cpu_error = CUDA_ERROR  # even a card-sounding message: there is nothing left to fall back to
    with pytest.raises(RuntimeError):
        lw.transcribe_file("x.wav")
    assert whisper.devices == ["cpu"]


def test_failing_both_ways_raises_the_cpu_error(whisper):
    whisper.cpu_error = "out of memory"
    with pytest.raises(RuntimeError, match="out of memory"):
        lw.transcribe_file("x.wav")
    assert whisper.devices == ["cuda", "cpu"]


def test_use_cpu_forgets_the_loaded_model(monkeypatch):
    monkeypatch.setattr(lw, "_DEVICE_INFO_CACHE", ("cuda", "float16"))
    monkeypatch.setattr(lw, "_LOADED_MODEL", object())
    monkeypatch.setattr(lw, "_LOADED_MODEL_SIZE", "tiny")
    lw.use_cpu("test")
    assert lw.get_device_info() == ("cpu", "int8") and lw._LOADED_MODEL is None and lw._LOADED_MODEL_SIZE is None


def test_words_are_returned_only_when_asked_for(whisper, monkeypatch):
    monkeypatch.setattr(lw, "_DEVICE_INFO_CACHE", ("cpu", "int8"))
    with_words = lw.transcribe_file("x.wav", word_timestamps=True)
    assert with_words["words"] == [
        {"word": "Move", "start": 0.0, "end": 0.4},
        {"word": "this", "start": 0.4, "end": 0.7},
    ]
    assert "words" not in lw.transcribe_file("x.wav")


def test_transcribe_bytes_passes_the_flag_and_removes_its_temporary_file(whisper, monkeypatch, tmp_path):
    monkeypatch.setattr(lw, "_DEVICE_INFO_CACHE", ("cpu", "int8"))
    seen = {}
    real = lw.transcribe_file

    def spy(path, **kwargs):
        seen.update(path=path, **kwargs)
        return real(path, **kwargs)

    monkeypatch.setattr(lw, "transcribe_file", spy)
    result = lw.transcribe_bytes(b"RIFF", "a.webm", word_timestamps=True)
    assert seen["word_timestamps"] is True and result["words"]
    import os

    assert not os.path.exists(seen["path"])
