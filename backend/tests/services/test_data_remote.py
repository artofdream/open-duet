"""The hosted Data workspace client (services/data_remote.py) against a fake sandbox that runs the mailbox protocol."""

import asyncio
import base64
from pathlib import Path

import pytest

from app.services import data_remote, data_remote_protocol as protocol
from app.services.boat_adapter import SandboxUnavailable
from app.services.data_types import DataFailure
from tests.services.data_remote_fakes import FakeBoxes, StubHelper, fail, no_bootstrap, no_sleep, ok, point_protocol_at


@pytest.fixture
def box(tmp_path, monkeypatch):
    point_protocol_at(tmp_path, monkeypatch)
    helper = StubHelper()
    boxes = FakeBoxes(helper)
    bootstraps: list[str] = []

    async def bootstrap(b, box_id):
        bootstraps.append(box_id)

    clock = {"t": 0.0}

    def tick() -> float:
        clock["t"] += 1.0
        return clock["t"]

    async def live_agents():
        return [3, 1]

    client = data_remote.RemoteDataClient(boxes, user=lambda: "u_1", bootstrap=bootstrap, sleep=no_sleep, clock=tick,
                                          live_agents=live_agents)
    return client, boxes, helper, bootstraps


async def test_list_import_run_page_export_round_trip(box):
    client, boxes, helper, bootstraps = box
    db = client.for_agent(7)

    assert await db.list_tables() == []
    imported = await client.upload_text(7, "item,qty\napple,3\npear,5\n", filename="sales.csv", name="sales")
    assert imported["name"] == "sales" and imported["rowCount"] == 2
    assert [t["name"] for t in await db.list_tables()] == ["sales"]

    run = await db.run_card({"cardId": None, "title": "All", "sql": "SELECT * FROM sales", "chart": None, "vegaLite": None, "live": False})
    assert run["card"]["id"] == "c_1"
    assert (await db.sheet())["sheet"]["cards"][0]["title"] == "All"

    page = await db.page(table="sales", offset=1, limit=10)
    assert page["rows"] == [{"item": "pear", "qty": "5"}] and page["total"] == 2
    exported = await db.export({"table": "sales", "format": "csv"})
    assert data_remote.decode_content(exported) == b"a,b\n1,2\n"

    # The box was resolved and the helper started once, and every request carried the agent id and its own op.
    assert bootstraps == ["box-1"] and boxes.ensure_calls == 1
    assert {r.agent_id for r in boxes.requests if r.op != "retain_agents"} == {7}
    assert [r.op for r in boxes.requests][:4] == ["retain_agents", "list_tables", "import_file", "list_tables"]


async def test_mailbox_is_left_clean(box, tmp_path):
    client, _boxes, _helper, _ = box
    await client.for_agent(1).list_tables()
    await client.upload_text(1, "a\n1\n", filename="t.csv")
    mailbox = Path(protocol.MAILBOX)
    assert list((mailbox / "req").glob("*")) == []
    assert list((mailbox / "res").glob("*")) == []
    assert list((mailbox / "uploads").glob("*")) == []


async def test_a_helper_error_is_raised_as_the_same_datafailure(box):
    client, *_ = box
    with pytest.raises(DataFailure) as exc:
        await client.for_agent(1).run_card({"cardId": None, "title": None, "sql": "SELEKT boom", "chart": None, "vegaLite": None, "live": False})
    assert exc.value.code == "sql_error" and exc.value.sql == "SELEKT boom" and exc.value.line == 1 and exc.value.hint == "check the SQL"
    with pytest.raises(DataFailure) as missing:
        await client.for_agent(1).page(table="nope")
    assert missing.value.code == "table_not_found"


async def test_binary_upload_is_sent_in_parts_and_decoded_in_the_box(box, monkeypatch):
    client, boxes, helper, _ = box
    monkeypatch.setattr(data_remote, "UPLOAD_PART_BYTES", 10)
    payload = b"id,name\n" + b"1,abcdefghij\n" * 5

    async def chunks():
        for i in range(0, len(payload), 7):
            yield payload[i:i + 7]

    result = await client.upload(3, chunks(), filename="odd name (1).csv", name="odd")
    assert result["rowCount"] == 5
    parts = [p for p in boxes.writes if "/part." in p]
    assert len(parts) > 3  # more than one part; each is base64 text the box API can write
    assert any("base64 -d" in c for c in boxes.commands)
    # The file name is made safe for a command line before it reaches the box.
    assert boxes.requests[-1].args["filename"] == "odd_name_1_.csv"
    assert boxes.requests[-1].args["path"].startswith(protocol.MAILBOX) and boxes.requests[-1].args["delete_after"] is True


async def test_upload_over_the_limit_is_refused_and_cleaned_up(box):
    client, boxes, *_ = box

    async def chunks():
        yield b"x" * 600
        yield b"x" * 600

    with pytest.raises(DataFailure) as exc:
        await client.upload(1, chunks(), filename="big.csv", limit=1000)
    assert exc.value.code == "invalid_input"
    assert list((Path(protocol.MAILBOX) / "uploads").glob("*")) == []


async def test_no_reply_means_timeout_and_a_restarted_helper(box):
    client, boxes, helper, bootstraps = box
    boxes.silent = True
    with pytest.raises(DataFailure) as exc:
        await client.call("list_tables", 1, timeout_ms=1000)
    assert exc.value.code == "timeout" and exc.value.retryable
    assert len(bootstraps) == 2  # once to start, once more to restart the unresponsive helper
    assert list((Path(protocol.MAILBOX) / "req").glob("*")) == []  # the unanswered request is removed


async def test_a_stopped_box_is_resumed_and_the_call_retried_once(box):
    client, boxes, helper, bootstraps = box
    await client.for_agent(1).list_tables()
    boxes.fail_writes = 1  # the box stopped after its id was cached
    assert await client.for_agent(1).list_tables() == []
    assert boxes.resumes == 1 and boxes.ensure_calls == 2 and len(bootstraps) == 2


async def test_an_unavailable_sandbox_is_a_503_style_failure(box):
    client, boxes, *_ = box
    boxes.down = True
    with pytest.raises(DataFailure) as exc:
        await client.for_agent(1).list_tables()
    assert exc.value.code == "engine_unavailable" and "sandbox" in exc.value.message.lower()

    boxes.down = False
    boxes.fail_writes = 5  # still failing after the one retry
    with pytest.raises(DataFailure) as again:
        await client.for_agent(1).list_tables()
    assert again.value.code == "engine_unavailable"


async def test_unknown_ops_and_malformed_results_are_not_sent(box):
    client, boxes, *_ = box
    with pytest.raises(ValueError):
        await client.call("drop_everything", 1)
    assert boxes.writes == []
    assert data_remote.failure_from_error(None).code == "sql_error"


def test_decode_content_handles_both_encodings():
    assert data_remote.decode_content({"svg": "<svg>é</svg>"}) == "<svg>é</svg>".encode()
    assert data_remote.decode_content({"content_b64": base64.b64encode(b"\x00\x01").decode()}) == b"\x00\x01"
    with pytest.raises(DataFailure):
        data_remote.decode_content({"format": "png"})
    assert data_remote.safe_filename("../../etc/passwd") == "passwd"
    assert data_remote.safe_filename("   ") == "upload"


async def test_protocol_rejects_requests_the_helper_would_not_run():
    with pytest.raises(ValueError):
        protocol.Request.from_json('{"v":1,"id":"not-hex","op":"ping","agent_id":1,"args":{}}')
    good = protocol.Request(id=protocol.new_request_id(), op="sheet", agent_id=1, args={})
    assert protocol.Request.from_json(good.to_json()).op == "sheet"
    assert {"sheet", "card_patch", "card_delete", "card_image"} <= protocol.OPS


async def test_concurrent_calls_do_not_cross_replies(box):
    client, boxes, helper, _ = box
    await client.upload_text(1, "a\n1\n2\n3\n", filename="x.csv", name="x")
    results = await asyncio.gather(*(client.for_agent(1).stats("x") for _ in range(4)), client.for_agent(1).list_tables())
    assert all(r["rowCount"] == 3 for r in results[:4]) and results[4][0]["name"] == "x"


async def test_the_live_agent_list_is_sent_once_per_process_and_account(box):
    client, boxes, helper, _ = box
    await client.call("list_tables", 1)
    await client.call("list_tables", 1)
    assert helper.retained == [1, 3]
    assert [r.op for r in boxes.requests].count("retain_agents") == 1


async def test_a_failed_reconcile_does_not_block_the_call_and_is_retried_on_the_next_start(box):
    client, boxes, helper, _ = box
    calls = {"n": 0}

    async def flaky():
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("database down")
        return [2]

    client._live_agents = flaky
    await client.call("list_tables", 1)  # still works
    assert helper.retained is None
    client._box.clear()  # the box was re-resolved (stopped or replaced)
    await client.call("list_tables", 1)
    assert helper.retained == [2]
