"""Shared helpers for the sandbox data helper tests."""

import json
import os
import time
from pathlib import Path

from app.services.data_remote_protocol import Request, Response, new_request_id

ORDERS_CSV = "region,amount,order_date\nNorth,120.5,2026-01-05\nSouth,45.0,2026-01-12\nNorth,80.0,2026-02-01\nEast,200.0,2026-02-14\n"
LONG_QUERY = "SELECT sum(i) FROM range(1000000000000) t(i)"


def request(op: str, agent_id: int = 1, timeout_ms: int = 60_000, **args) -> Request:
    return Request(id=new_request_id(), op=op, agent_id=agent_id, args=args, timeout_ms=timeout_ms)


def write_request(mailbox: Path, req: Request) -> None:
    folder = mailbox / "req"
    folder.mkdir(parents=True, exist_ok=True)
    tmp = folder / f"{req.id}.tmp"
    tmp.write_text(req.to_json(), encoding="utf-8")
    os.replace(tmp, folder / f"{req.id}.json")


def read_response(mailbox: Path, request_id: str, timeout: float = 60.0) -> Response:
    path = mailbox / "res" / f"{request_id}.json"
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if path.exists():
            try:
                parsed = Response.from_json(path.read_text(encoding="utf-8"))
            except (ValueError, KeyError, json.JSONDecodeError):
                time.sleep(0.02)
                continue
            path.unlink(missing_ok=True)
            return parsed
        time.sleep(0.02)
    raise TimeoutError(f"no response for {request_id}")


def send(mailbox: Path, req: Request, timeout: float = 60.0) -> Response:
    write_request(mailbox, req)
    return read_response(mailbox, req.id, timeout)
