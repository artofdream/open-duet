"""The daemon end to end: the real bundle, started as a subprocess the way a box would start it, over a tmp mailbox."""

import json
import os
import signal
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

import pytest

from app.sandbox_data.bundle import build_bundle
from app.services.data_remote_protocol import ENV_AGENTS_DIR, ENV_MAILBOX, MAX_REQUEST_BYTES, PROTOCOL_VERSION, new_request_id
from tests.sandbox_data.helpers import LONG_QUERY, ORDERS_CSV, read_response, request, send, write_request

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="the helper runs on a Linux box")


@dataclass
class Box:
    root: Path
    pyz: Path
    mailbox: Path
    agents: Path
    version: str
    proc: subprocess.Popen | None = None

    @property
    def work(self) -> Path:
        return self.agents.parent

    def env(self) -> dict:
        # No PYTHONPATH: the zipapp must run on its own, without the backend tree.
        return {"PATH": os.environ.get("PATH", ""), "HOME": str(self.root), ENV_MAILBOX: str(self.mailbox), ENV_AGENTS_DIR: str(self.agents)}

    def start(self, wait: bool = True) -> subprocess.Popen:
        log = (self.root / "daemon.log").open("ab")
        self.proc = subprocess.Popen([sys.executable, str(self.pyz), "daemon"], env=self.env(), cwd=self.root, stdout=log, stderr=log)
        if wait:
            self.wait_ready()
        return self.proc

    def wait_ready(self, timeout: float = 40.0) -> dict:
        deadline = time.monotonic() + timeout
        beat = self.mailbox / "daemon.json"
        while time.monotonic() < deadline:
            if self.proc is not None and self.proc.poll() is not None:
                raise AssertionError(f"daemon exited {self.proc.returncode}: {(self.root / 'daemon.log').read_text()[-2000:]}")
            if beat.exists():
                return json.loads(beat.read_text())
            time.sleep(0.05)
        raise AssertionError("daemon did not start: " + (self.root / "daemon.log").read_text()[-2000:])

    def stop(self) -> int | None:
        if self.proc is None or self.proc.poll() is not None:
            return None if self.proc is None else self.proc.returncode
        self.proc.send_signal(signal.SIGTERM)
        try:
            return self.proc.wait(20)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            raise


def make_box(tmp_path: Path) -> Box:
    bundle = build_bundle()
    pyz = tmp_path / "data-helper.pyz"
    pyz.write_bytes(bundle.data)
    work = tmp_path / "suparagent-work"
    return Box(tmp_path, pyz, work / ".suparagent-data", work / "agents", bundle.version)


@pytest.fixture(scope="module")
def box(tmp_path_factory):
    b = make_box(tmp_path_factory.mktemp("box"))
    b.start()
    try:
        yield b
    finally:
        b.stop()


@pytest.fixture
def csv_file(box):
    path = box.work / "orders.csv"
    path.write_text(ORDERS_CSV, encoding="utf-8")
    return path


def test_the_heartbeat_names_the_process_and_the_bundle_version(box):
    beat = json.loads((box.mailbox / "daemon.json").read_text())
    assert beat["pid"] == box.proc.pid and beat["version"] == box.version
    res = send(box.mailbox, request("ping"))
    assert res.ok and res.result["version"] == box.version and res.result["protocol"] == PROTOCOL_VERSION
    assert res.result["home"] == str(box.work.resolve())


def test_the_agent_and_the_data_tab_share_one_database_through_the_daemon(box, csv_file):
    loaded = send(box.mailbox, request("data_load", agent_id=5, source=str(csv_file), name="orders"))
    assert loaded.ok, loaded.error
    queried = send(box.mailbox, request("data_sql", agent_id=5, sql="SELECT count(*) AS n FROM orders"))
    assert queried.ok and queried.result["rows"][0][0] == 4
    shown = send(box.mailbox, request("data_show", agent_id=5, kind="table", title="Orders", sql="SELECT * FROM orders"))
    assert shown.ok
    # The Data tab sees what the agent made: the table, the card, and pages of rows.
    listed = send(box.mailbox, request("list_tables", agent_id=5))
    assert [t["name"] for t in listed.result["tables"]] == ["orders"]
    assert any(c["id"] == shown.result["id"] for c in listed.result["sheet"]["cards"])
    page = send(box.mailbox, request("page", agent_id=5, cardId=shown.result["id"], limit=3))
    assert page.ok and len(page.result["rows"]) == 3
    assert send(box.mailbox, request("stats", agent_id=5, table="orders")).ok
    assert (box.agents / "5" / "data.duckdb").exists()


def test_files_outside_the_agents_folder_can_be_read_in_the_sandbox(box, csv_file):
    res = send(box.mailbox, request("data_sql", agent_id=6, sql=f"SELECT count(*) FROM read_csv('{csv_file}')"))
    assert res.ok and res.result["rows"][0][0] == 4


def test_requests_run_concurrently_and_each_gets_its_own_answer(box):
    def one(n: int):
        req = request("data_sql", agent_id=7, sql=f"SELECT {n} AS n, count(*) AS c FROM range(200000)")
        return n, send(box.mailbox, req)

    with ThreadPoolExecutor(12) as pool:
        results = list(pool.map(one, range(12)))
    assert all(res.ok for _, res in results)
    assert [res.result["rows"][0][0] for _, res in results] == list(range(12))


def test_cancel_stops_a_running_query_and_the_daemon_keeps_serving(box):
    long = request("data_sql", agent_id=8, sql=LONG_QUERY)
    write_request(box.mailbox, long)
    time.sleep(1.0)  # let it start
    stop = send(box.mailbox, request("cancel", agent_id=8, request_id=long.id))
    assert stop.ok and stop.result["cancelled"] == ["request"]
    res = read_response(box.mailbox, long.id, timeout=30)
    assert not res.ok and res.error["code"] == "cancelled"
    assert send(box.mailbox, request("ping")).ok


def test_ping_and_cancel_are_answered_while_every_worker_is_busy(box):
    busy = [request("data_sql", agent_id=20 + n, sql=LONG_QUERY) for n in range(10)]  # more than the 8 workers
    for req in busy:
        write_request(box.mailbox, req)
    time.sleep(1.0)
    assert send(box.mailbox, request("ping"), timeout=10).ok
    # Two of them are still waiting for a worker; cancelling those must keep them from ever starting.
    for req in reversed(busy):
        assert send(box.mailbox, request("cancel", agent_id=1, request_id=req.id), timeout=10).ok
    for req in busy:
        res = read_response(box.mailbox, req.id, timeout=60)
        assert not res.ok and res.error["code"] == "cancelled"


def _raw(box, request_id: str, text: str, age: float = 0.0) -> Path:
    folder = box.mailbox / "req"
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{request_id}.json"
    path.write_text(text, encoding="utf-8")
    if age:
        old = time.time() - age
        os.utime(path, (old, old))
    return path


def test_a_request_that_is_not_json_is_answered_once_it_is_clearly_not_still_arriving(box):
    rid = new_request_id()
    _raw(box, rid, "{not json", age=30)
    res = read_response(box.mailbox, rid, timeout=10)
    assert not res.ok and res.error["code"] == "invalid_input"


def test_a_request_still_being_written_is_left_alone_until_it_is_complete(box):
    req = request("ping")
    whole = req.to_json()
    path = _raw(box, req.id, whole[: len(whole) // 2])
    time.sleep(0.6)
    assert path.exists() and not (box.mailbox / "res" / f"{req.id}.json").exists()
    path.write_text(whole, encoding="utf-8")
    assert read_response(box.mailbox, req.id, timeout=10).ok


def test_oversized_and_malformed_requests_are_refused_without_running(box):
    big = new_request_id()
    path = _raw(box, big, "")
    with path.open("wb") as handle:
        handle.write(b" " * (MAX_REQUEST_BYTES + 1))
    assert read_response(box.mailbox, big, timeout=15).error["code"] == "invalid_input"

    def doc(**changes):
        base = {"v": PROTOCOL_VERSION, "id": None, "op": "ping", "agent_id": 1, "args": {}, "timeout_ms": 1000}
        return {**base, **changes}

    cases = [
        doc(v=99),
        doc(op="format_disk"),
        doc(agent_id="not a number"),
        doc(id="0" * 24),  # id does not match the file name
    ]
    for case in cases:
        rid = new_request_id()
        if case["id"] is None:
            case["id"] = rid
        _raw(box, rid, json.dumps(case))
        res = read_response(box.mailbox, rid, timeout=10)
        assert not res.ok and res.error["code"] == "invalid_input", case


def test_a_second_daemon_on_the_same_mailbox_refuses_to_start(box):
    other = subprocess.run([sys.executable, str(box.pyz), "daemon"], env=box.env(), cwd=box.root, capture_output=True, timeout=60)
    assert other.returncode == 3 and b"another data helper" in other.stderr
    assert send(box.mailbox, request("ping")).ok  # the first one was not disturbed


def test_sigterm_shuts_down_cleanly_and_the_data_survives_a_restart(tmp_path):
    box = make_box(tmp_path)
    leftover = new_request_id()
    (box.mailbox / "req").mkdir(parents=True)
    (box.mailbox / "req" / f"{leftover}.working").write_text("claimed by a daemon that died")
    box.start()
    try:
        # A request a dead daemon had claimed is answered, not left to hang.
        res = read_response(box.mailbox, leftover, timeout=10)
        assert not res.ok and res.error["retryable"] is True
        assert send(box.mailbox, request("import_csv", agent_id=3, table_name="kept", csv_content="a\n1\n2\n")).ok
        assert box.stop() == 0
        assert not (box.mailbox / "daemon.json").exists()

        box.start()
        listed = send(box.mailbox, request("list_tables", agent_id=3))
        assert [t["name"] for t in listed.result["tables"]] == ["kept"] and listed.result["tables"][0]["rowCount"] == 2
    finally:
        box.stop()


def test_stale_files_are_swept(tmp_path):
    from app.sandbox_data.daemon import Daemon

    daemon = Daemon(tmp_path / "mb", tmp_path / "work" / "agents")
    (tmp_path / "mb" / "req").mkdir(parents=True)
    (tmp_path / "mb" / "res").mkdir(parents=True)
    old, fresh = tmp_path / "mb" / "res" / "old.json", tmp_path / "mb" / "res" / "fresh.json"
    old.write_text("{}")
    fresh.write_text("{}")
    long_ago = time.time() - 7200
    os.utime(old, (long_ago, long_ago))
    assert daemon.sweep() == 1 and not old.exists() and fresh.exists()


def test_the_agents_folder_must_be_named_agents(tmp_path):
    from app.sandbox_data.daemon import Daemon

    with pytest.raises(ValueError):
        Daemon(tmp_path / "mb", tmp_path / "somewhere")
