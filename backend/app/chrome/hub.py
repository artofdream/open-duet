"""Per-person Chrome extension presence, WebSocket command dispatch, and pending Futures (BL-184)."""

import asyncio
import contextlib
import time
from dataclasses import dataclass, field
from uuid import uuid4

from fastapi import WebSocket

from app.chrome.contract import COMMAND_TIMEOUT_SECONDS, PRESENCE_TTL_SECONDS, ChromeCommand, CommandResultPayload


def person_key_for(owner_id: str, person_id: int | None) -> str:
    """Unique sharing namespace: each signed-in member reaches only their own Chrome."""
    if person_id is not None:
        return f"{owner_id}:person:{person_id}"
    return f"{owner_id}:owner"


@dataclass
class _SessionState:
    person_key: str
    session_id: int
    sharing: bool = False
    tabs: list[dict] = field(default_factory=list)
    updated_at: float = 0.0
    websocket: WebSocket | None = None
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)


@dataclass
class _PendingCommand:
    person_key: str
    session_id: int
    future: asyncio.Future


class ChromeHub:
    """Coordinates Chrome extensions connected to this backend process."""

    def __init__(self, *, clock=time.monotonic) -> None:
        self._clock = clock
        self._sessions: dict[int, _SessionState] = {}
        self._pending: dict[str, _PendingCommand] = {}

    def reset(self) -> None:
        for pend in list(self._pending.values()):
            if not pend.future.done():
                pend.future.set_result({"ok": False, "code": "not-shared", "error": "Chrome hub reset."})
        self._pending.clear()
        self._sessions.clear()

    def _active_entries(self, person_key: str) -> list[_SessionState]:
        now = self._clock()
        out = []
        for state in self._sessions.values():
            if state.person_key != person_key:
                continue
            if now - state.updated_at <= PRESENCE_TTL_SECONDS:
                out.append(state)
        return sorted(out, key=lambda s: s.updated_at, reverse=True)

    def shares(self, person_key: str) -> bool:
        """True if this person has a non-expired Chrome session with sharing turned on."""
        return any(state.sharing for state in self._active_entries(person_key))

    def list_tabs(self, person_key: str) -> list[dict]:
        """Current shared tabs for `person_key`, active tab first."""
        tabs: list[dict] = []
        for state in self._active_entries(person_key):
            if state.sharing:
                tabs.extend(state.tabs)
        return sorted(tabs, key=lambda t: (not bool(t.get("active")), int(t.get("id", 0))))

    def set_presence(self, person_key: str, session_id: int, *, sharing: bool, tabs: list[dict]) -> None:
        now = self._clock()
        state = self._sessions.get(session_id)
        if state is None:
            state = _SessionState(person_key=person_key, session_id=session_id)
            self._sessions[session_id] = state
        state.person_key = person_key
        state.sharing = sharing
        state.updated_at = now
        if sharing:
            state.tabs = sorted(list(tabs), key=lambda t: (not bool(t.get("active")), int(t.get("id", 0))))
        else:
            state.tabs = []
            self._fail_pending_for(session_id, code="not-shared", error="Chrome tab sharing was turned off.")

    def register_socket(self, person_key: str, session_id: int, websocket: WebSocket) -> None:
        state = self._sessions.get(session_id)
        if state is None:
            state = _SessionState(person_key=person_key, session_id=session_id, updated_at=self._clock())
            self._sessions[session_id] = state
        state.person_key = person_key
        state.websocket = websocket

    def unregister_socket(self, session_id: int, websocket: WebSocket | None = None) -> None:
        state = self._sessions.get(session_id)
        if state is not None and (websocket is None or state.websocket is websocket):
            state.websocket = None
            state.sharing = False
            state.tabs = []
            self._fail_pending_for(session_id, code="not-shared", error="Chrome extension disconnected.")

    def session_ended(self, session_id: int) -> None:
        """Clear presence, fail pending commands, and clear socket when a device is revoked or signed out."""
        state = self._sessions.pop(session_id, None)
        self._fail_pending_for(session_id, code="not-shared", error="Chrome extension session was revoked.")
        if state is not None and state.websocket is not None:
            ws = state.websocket
            state.websocket = None
            try:
                loop = asyncio.get_running_loop()
                loop.create_task(self._safe_close_ws(ws))
            except RuntimeError:
                pass

    @staticmethod
    async def _safe_close_ws(ws: WebSocket) -> None:
        with contextlib.suppress(Exception):
            await ws.close(code=4401)

    def _fail_pending_for(self, session_id: int, *, code: str, error: str) -> None:
        for cmd_id, pend in list(self._pending.items()):
            if pend.session_id == session_id:
                self._pending.pop(cmd_id, None)
                if not pend.future.done():
                    pend.future.set_result({"ok": False, "code": code, "error": error})

    def _pick_target_session(self, person_key: str, tab_id: int | None = None) -> _SessionState | None:
        candidates = [s for s in self._active_entries(person_key) if s.sharing and s.websocket is not None]
        if not candidates:
            return None
        if tab_id is not None:
            for s in candidates:
                if any(t.get("id") == tab_id for t in s.tabs):
                    return s
        return candidates[0]

    async def call(self, person_key: str, command: ChromeCommand, *, timeout_s: float = COMMAND_TIMEOUT_SECONDS) -> dict:
        """Dispatch a command down the extension WebSocket and await the answer."""
        if not self.shares(person_key):
            return {"ok": False, "code": "not-shared", "error": "Your Chrome tabs are not currently shared."}
        state = self._pick_target_session(person_key, command.tab_id)
        if state is None or state.websocket is None:
            return {"ok": False, "code": "not-shared", "error": "Chrome extension command link is not connected."}

        loop = asyncio.get_running_loop()
        fut: asyncio.Future = loop.create_future()
        cmd_id = command.id or uuid4().hex[:24]
        payload = command.model_dump(exclude_none=True)
        payload["id"] = cmd_id
        self._pending[cmd_id] = _PendingCommand(person_key=person_key, session_id=state.session_id, future=fut)
        try:
            async with state.send_lock:
                await state.websocket.send_json({"type": "command", "command": payload})
            return await asyncio.wait_for(fut, timeout=timeout_s)
        except TimeoutError:
            return {"ok": False, "code": "timeout", "error": "Timed out waiting for Chrome extension answer."}
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "code": "failed", "error": f"Failed to reach Chrome extension: {exc}"}
        finally:
            self._pending.pop(cmd_id, None)

    def resolve(self, person_key: str, session_id: int, answer: CommandResultPayload) -> bool:
        """Complete a pending Future ONLY if person_key and session_id match the caller."""
        pend = self._pending.get(answer.id)
        if pend is None:
            return False
        if pend.person_key != person_key or pend.session_id != session_id:
            return False
        self._pending.pop(answer.id, None)
        if not pend.future.done():
            pend.future.set_result(answer.model_dump(exclude_none=True))
        return True


chrome_hub = ChromeHub()
