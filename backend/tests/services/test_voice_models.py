"""The speech model install: it needs consent at the route, checks every file against its pinned SHA-256, throws away a
bad download, and is only used once fully verified. A fake downloader stands in for the network."""

import hashlib

import pytest

from app.services import voice_models as vm


def _model(contents: dict[str, bytes]) -> vm.VoiceModel:
    return vm.VoiceModel(
        id="whisper-tiny",
        repo="x/y",
        revision="r",
        files={name: (len(data), hashlib.sha256(data).hexdigest()) for name, data in contents.items()},
        licence="MIT",
    )


@pytest.fixture
def fake(tmp_path, monkeypatch):
    contents = {"config.json": b"{}", "model.bin": b"m" * 5000}
    model = _model(contents)
    monkeypatch.setattr(vm, "root", lambda: tmp_path / "models")
    monkeypatch.setitem(vm.MODELS, "whisper-tiny", model)
    vm._STATE.clear()

    def fetch_for(data: dict[str, bytes]):
        def fetch(_model, name):
            blob = data[name]
            for i in range(0, len(blob), 1000):
                yield blob[i : i + 1000]

        return fetch

    return contents, fetch_for


def test_install_downloads_checks_and_marks_the_model_installed(fake):
    contents, fetch_for = fake
    assert not vm.installed("whisper-tiny")
    assert vm.start_install(fetch=fetch_for(contents), wait=True)
    assert vm.installed("whisper-tiny")
    status = vm.status()
    assert status["installed"] and status["installing"] is None and status["error"] is None
    assert vm.installed_path("tiny") == str(vm.folder("whisper-tiny"))
    # Nothing is left half-written beside it.
    assert not list(vm.root().glob("*.partial"))


def test_a_download_that_does_not_match_its_checksum_is_thrown_away(fake):
    contents, fetch_for = fake
    tampered = {**contents, "model.bin": b"x" * 5000}  # right size, wrong bytes
    vm.start_install(fetch=fetch_for(tampered), wait=True)
    assert not vm.installed("whisper-tiny")
    assert "checksum" in vm.status()["error"]
    assert not vm.folder("whisper-tiny").exists()
    assert not list(vm.root().glob("*.partial"))


def test_a_download_larger_than_expected_is_stopped(fake):
    contents, fetch_for = fake
    vm.start_install(fetch=fetch_for({**contents, "model.bin": b"m" * 9000}), wait=True)
    assert not vm.installed("whisper-tiny")
    assert "larger" in vm.status()["error"]


def test_a_network_failure_is_reported_plainly_and_leaves_nothing(fake):
    def broken(_model, _name):
        raise OSError("connection reset")
        yield b""  # pragma: no cover

    vm.start_install(fetch=broken, wait=True)
    assert not vm.installed("whisper-tiny")
    assert "could not be downloaded" in vm.status()["error"]
    assert "connection reset" not in vm.status()["error"]


def test_an_install_is_not_started_twice_or_when_already_installed(fake):
    contents, fetch_for = fake
    assert vm.start_install(fetch=fetch_for(contents), wait=True)
    assert vm.start_install(fetch=fetch_for(contents), wait=True) is False


def test_a_folder_without_the_verified_marker_or_with_a_changed_size_is_not_installed(fake):
    contents, fetch_for = fake
    vm.start_install(fetch=fetch_for(contents), wait=True)
    where = vm.folder("whisper-tiny")
    (where / "model.bin").write_bytes(b"short")
    assert not vm.installed("whisper-tiny")
    (where / "model.bin").write_bytes(b"m" * 5000)
    assert vm.installed("whisper-tiny")
    (where / ".verified").unlink()
    assert not vm.installed("whisper-tiny")


def test_remove_deletes_only_the_model_folder(fake, tmp_path):
    contents, fetch_for = fake
    vm.start_install(fetch=fetch_for(contents), wait=True)
    other = vm.root() / "keep-me"
    other.mkdir()
    vm.remove()
    assert not vm.installed("whisper-tiny") and other.exists()


def test_remove_serializes_with_start_install(fake, monkeypatch):
    import shutil
    import threading

    contents, fetch_for = fake
    vm.start_install(fetch=fetch_for(contents), wait=True)

    entered_rmtree = threading.Event()
    release_rmtree = threading.Event()
    install_started = threading.Event()
    real_rmtree = shutil.rmtree

    def slow_rmtree(path, *args, **kwargs):
        if path == vm.folder("whisper-tiny"):
            entered_rmtree.set()
            release_rmtree.wait(timeout=5)
        return real_rmtree(path, *args, **kwargs)

    monkeypatch.setattr(vm.shutil, "rmtree", slow_rmtree)

    def fetch_tracking(_model, name):
        install_started.set()
        yield from fetch_for(contents)(_model, name)

    remover = threading.Thread(target=vm.remove)
    remover.start()
    assert entered_rmtree.wait(timeout=5)

    installed_ok: list[bool] = []
    installer = threading.Thread(
        target=lambda: installed_ok.append(vm.start_install(fetch=fetch_tracking, wait=True))
    )
    installer.start()
    # start_install must wait for remove to finish instead of racing with rmtree.
    assert not install_started.wait(timeout=0.1)

    release_rmtree.set()
    remover.join(timeout=5)
    installer.join(timeout=5)
    assert installed_ok == [True]
    assert vm.installed("whisper-tiny")


def test_the_pinned_table_is_complete():
    # Every real file has a size and a 64-hex SHA-256, and the revision is a full commit id.
    for model in vm.MODELS.values():
        assert len(model.revision) == 40
        for size, digest in model.files.values():
            assert size > 0 and len(digest) == 64 and int(digest, 16) >= 0
