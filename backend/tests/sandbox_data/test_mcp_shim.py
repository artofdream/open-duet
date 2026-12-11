"""The MCP shim turns tool calls into mailbox requests; a fake daemon answers them here."""

import io
import json
import threading
import time

import pytest

from app import data_mcp_server
from app.sandbox_data.mcp_shim import ProtocolMcpServer, serve
from app.services.data_remote_protocol import PROTOCOL_VERSION, Request, Response


class FakeDaemon:
    """Answers every request in <mailbox>/req with `answer(request)`; `None` means stay silent."""

    def __init__(self, mailbox, answer):
        self.mailbox, self.answer = mailbox, answer
        self.seen: list[Request] = []
        self._stop = threading.Event()
        (mailbox / "req").mkdir(parents=True)
        (mailbox / "res").mkdir(parents=True)
        (mailbox / "daemon.json").write_text(json.dumps({"pid": 1, "version": "t", "started_at": time.time()}))
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def _loop(self):
        while not self._stop.is_set():
            for path in (self.mailbox / "req").glob("*.json"):
                request = Request.from_json(path.read_text())
                path.unlink()
                self.seen.append(request)
                response = self.answer(request)
                if response is not None:
                    tmp = self.mailbox / "res" / f"{request.id}.tmp"
                    tmp.write_text(response.to_json())
                    tmp.rename(self.mailbox / "res" / f"{request.id}.json")
            time.sleep(0.01)

    def close(self):
        self._stop.set()
        self.thread.join(2)


@pytest.fixture
def mailbox(tmp_path):
    return tmp_path / "mb"


def message(method, params=None, id_=1):
    return {"jsonrpc": "2.0", "id": id_, "method": method, **({"params": params} if params is not None else {})}


def test_the_tool_list_and_instructions_are_the_local_servers(mailbox):
    server = ProtocolMcpServer(mailbox, 4)
    assert server.handle(message("tools/list"))["result"]["tools"] == data_mcp_server.TOOLS
    init = server.handle(message("initialize"))["result"]
    assert init["serverInfo"]["name"] == "data" and init["instructions"] == data_mcp_server.DATA_INSTRUCTIONS
    assert server.handle(message("ping"))["result"] == {}
    assert server.handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None


def test_a_tool_call_becomes_a_request_for_this_agent_and_returns_the_result(mailbox):
    daemon = FakeDaemon(mailbox, lambda req: Response(id=req.id, ok=True, result={"rowCount": 3, "echo": req.args}))
    try:
        server = ProtocolMcpServer(mailbox, 4)
        reply = server.handle(message("tools/call", {"name": "data_sql", "arguments": {"sql": "SELECT 1"}}))
    finally:
        daemon.close()
    result = reply["result"]
    assert result["isError"] is False
    assert json.loads(result["content"][0]["text"]) == {"rowCount": 3, "echo": {"sql": "SELECT 1"}}
    (seen,) = daemon.seen
    assert seen.op == "data_sql" and seen.agent_id == 4 and seen.args == {"sql": "SELECT 1"}
    assert not list((mailbox / "res").iterdir())  # the answer was collected


def test_a_failed_call_shows_the_model_the_helpers_text(mailbox):
    error = {"code": "sql_error", "message": "boom", "text": "sql_error: boom Hint: check names"}
    daemon = FakeDaemon(mailbox, lambda req: Response(id=req.id, ok=False, error=error))
    try:
        reply = ProtocolMcpServer(mailbox, 1).handle(message("tools/call", {"name": "data_sql", "arguments": {"sql": "x"}}))
    finally:
        daemon.close()
    assert reply["result"]["isError"] is True
    assert reply["result"]["content"][0]["text"] == "sql_error: boom Hint: check names"


def test_a_failure_without_text_falls_back_to_code_and_message(mailbox):
    daemon = FakeDaemon(mailbox, lambda req: Response(id=req.id, ok=False, error={"code": "timeout", "message": "too slow"}))
    try:
        body = ProtocolMcpServer(mailbox, 1).call("data_sql", {"sql": "x"})
    finally:
        daemon.close()
    assert body == {"error": "timeout: too slow"}


def test_unknown_tools_and_bad_arguments_never_reach_the_daemon(mailbox):
    daemon = FakeDaemon(mailbox, lambda req: Response(id=req.id, ok=True, result={}))
    try:
        server = ProtocolMcpServer(mailbox, 1)
        assert "error" in server.call("rm_rf", {})
        assert "error" in server.call("data_sql", "not a dict")
    finally:
        daemon.close()
    assert daemon.seen == []


def test_without_a_running_daemon_the_call_fails_fast_with_a_clear_message(mailbox):
    server = ProtocolMcpServer(mailbox, 1)
    started = time.monotonic()
    body = server.call("data_sql", {"sql": "SELECT 1"})
    assert "not running" in body["error"] and time.monotonic() - started < 2


def test_a_call_nobody_answers_times_out_and_asks_the_daemon_to_stop_the_work(mailbox, monkeypatch):
    daemon = FakeDaemon(mailbox, lambda req: None)
    monkeypatch.setattr("app.sandbox_data.mcp_shim.time.monotonic", _fast_clock())
    try:
        body = ProtocolMcpServer(mailbox, 9, timeout=0.2).call("data_sql", {"sql": "SELECT 1"})
        deadline = time.time() + 2
        while len(daemon.seen) < 2 and time.time() < deadline:
            time.sleep(0.01)
    finally:
        daemon.close()
    assert body == {"error": "The Data tool request timed out."}
    query, cancel = daemon.seen
    assert cancel.op == "cancel" and cancel.args == {"request_id": query.id} and cancel.agent_id == 9


def _fast_clock():
    """A monotonic clock that runs 100x fast, so the shim's `timeout + 10` second wait passes in a moment."""
    start = time.perf_counter()
    return lambda: (time.perf_counter() - start) * 100


def test_stdio_round_trip(mailbox):
    daemon = FakeDaemon(mailbox, lambda req: Response(id=req.id, ok=True, result={"table": "t"}))
    lines = [
        json.dumps(message("initialize", id_=1)),
        "",
        "not json at all",
        json.dumps(message("tools/call", {"name": "data_describe", "arguments": {"target": "t"}}, id_=2)),
        json.dumps([1, 2, 3]),
    ]
    out = io.StringIO()
    try:
        assert serve(mailbox, 2, stdin=io.StringIO("\n".join(lines) + "\n"), stdout=out) == 0
    finally:
        daemon.close()
    replies = [json.loads(line) for line in out.getvalue().splitlines()]
    assert [r["id"] for r in replies] == [1, 2]
    assert json.loads(replies[1]["result"]["content"][0]["text"]) == {"table": "t"}
    assert json.loads(daemon.seen[0].to_json())["v"] == PROTOCOL_VERSION
