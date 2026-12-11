"""Atomic sheet.json persistence, card IDs, eviction, and sheet update notifications."""

import json
import os
import re
import tempfile
from collections.abc import Awaitable, Callable
from copy import deepcopy
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from app.core.logging import get_logger
from app.services import data_paths
from app.services.data_types import DATA_LIMITS, DataFailure

logger = get_logger(__name__)

_CARD_ID_RE = re.compile(r"^c_(\d+)$")


def _utcnow_iso() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".sheet-", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


class DataSheetStore:
    """Stores cards and source metadata in sheet.json; row data lives inside DuckDB."""

    def __init__(
        self,
        agent_id: int,
        *,
        sheet_file: Path | None = None,
        drop_result: Callable[[str], Awaitable[None]] | None = None,
        broadcast: Callable[[int, dict[str, Any]], None] | None = None,
        cards_max: int = DATA_LIMITS["sheetCardsMax"],
    ) -> None:
        self.agent_id = int(agent_id)
        self._file = sheet_file or data_paths.sheet_path(self.agent_id)
        self._drop_result = drop_result
        self._broadcast = broadcast
        self._cards_max = max(1, int(cards_max))
        self._stored: dict[str, Any] | None = None

    def _fresh(self) -> dict[str, Any]:
        return {
            "version": 1,
            "agentId": self.agent_id,
            "cards": [],
            "sources": [],
            "updatedAt": _utcnow_iso(),
            "seq": 0,
        }

    def _load(self) -> dict[str, Any]:
        if self._stored is not None:
            return self._stored
        if not self._file.is_file():
            self._stored = self._fresh()
            self._seed_from_legacy_queries()
            return self._stored
        try:
            raw = json.loads(self._file.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            logger.warning("data sheet unreadable, starting empty", agent_id=self.agent_id, error=str(exc))
            self._stored = self._fresh()
            return self._stored

        if not isinstance(raw, dict) or raw.get("version") != 1 or not isinstance(raw.get("cards"), list) or not isinstance(raw.get("sources"), list):
            self._stored = self._fresh()
            return self._stored

        now = _utcnow_iso()
        cards = [c for c in raw["cards"] if isinstance(c, dict) and isinstance(c.get("id"), str)]
        for card in cards:
            if card.get("status") == "running":
                card["status"] = "failed"
                card["error"] = {"code": "cancelled", "message": "The server restarted while this query was running."}
                card["updatedAt"] = now

        highest = 0
        for card in cards:
            m = _CARD_ID_RE.match(card["id"])
            if m:
                highest = max(highest, int(m.group(1)))

        seq = raw.get("seq")
        seq_val = max(seq if isinstance(seq, int) else 0, highest)
        sources = [s for s in raw["sources"] if isinstance(s, dict) and isinstance(s.get("name"), str)]
        self._stored = {
            "version": 1,
            "agentId": self.agent_id,
            "cards": cards,
            "sources": sources,
            "updatedAt": raw.get("updatedAt") if isinstance(raw.get("updatedAt"), str) else now,
            "seq": seq_val,
        }
        return self._stored

    def _seed_from_legacy_queries(self) -> None:
        """Preserve any prior recent_queries.json entries once when upgrading."""
        legacy = data_paths.legacy_queries_path(self.agent_id)
        if not legacy.is_file():
            return
        try:
            items = json.loads(legacy.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001
            return
        if not isinstance(items, list):
            return
        now = _utcnow_iso()
        assert self._stored is not None
        for sql in items[:15]:
            if not isinstance(sql, str) or not sql.strip():
                continue
            self._stored["seq"] += 1
            cid = f"c_{self._stored['seq']}"
            self._stored["cards"].append({
                "id": cid,
                "kind": "table",
                "title": "Saved query",
                "sql": sql.strip(),
                "result": None,
                "status": "ready",
                "by": "person",
                "createdAt": now,
                "updatedAt": now,
            })

    def _save(self) -> None:
        stored = self._load()
        stored["updatedAt"] = _utcnow_iso()
        _atomic_write_json(self._file, stored)
        if self._broadcast is not None:
            try:
                self._broadcast(self.agent_id, self.sheet())
            except Exception:  # noqa: BLE001
                pass

    def sheet(self) -> dict[str, Any]:
        s = self._load()
        return {
            "version": 1,
            "agentId": self.agent_id,
            "cards": deepcopy(s["cards"]),
            "sources": deepcopy(s["sources"]),
            "updatedAt": s["updatedAt"],
        }

    def outline(self) -> list[dict[str, Any]]:
        return [
            {"id": c["id"], "title": c.get("title", ""), "kind": c.get("kind", "table")}
            for c in self._load()["cards"]
        ]

    def card(self, card_id: str) -> dict[str, Any] | None:
        for c in self._load()["cards"]:
            if c.get("id") == card_id:
                return deepcopy(c)
        return None

    def next_result_name(self) -> str:
        s = self._load()
        s["seq"] += 1
        _atomic_write_json(self._file, s)
        return f"q_{s['seq']}"

    def peek_result_name(self) -> str:
        """The name the next result would get, without spending it (a failed query must not burn a number)."""
        return f"q_{self._load()['seq'] + 1}"

    def commit_result_name(self, name: str) -> None:
        """Spend `name` once its result exists; never moves the counter backwards."""
        number = int(name[2:]) if name.startswith("q_") and name[2:].isdigit() else None
        if number is None:
            return
        s = self._load()
        if number > s["seq"]:
            s["seq"] = number
            _atomic_write_json(self._file, s)

    def referenced_results(self) -> set[str]:
        return {c["result"] for c in self._load()["cards"] if c.get("result")}

    async def add_card(self, fields: dict[str, Any]) -> dict[str, Any]:
        s = self._load()
        now = _utcnow_iso()
        s["seq"] += 1
        card_id = f"c_{s['seq']}"
        card = {
            "status": "running",
            **deepcopy(fields),
            "id": card_id,
            "createdAt": now,
            "updatedAt": now,
        }
        s["cards"].append(card)
        dropped: list[str] = []
        while len(s["cards"]) > self._cards_max:
            idx = next((i for i, c in enumerate(s["cards"]) if not c.get("pinned")), -1)
            if idx == -1:
                break
            removed = s["cards"].pop(idx)
            if isinstance(removed.get("result"), str):
                dropped.append(removed["result"])
        self._save()
        if self._drop_result is not None:
            for res_name in dropped:
                try:
                    await self._drop_result(res_name)
                except Exception:  # noqa: BLE001
                    pass
        return deepcopy(card)

    def update_card(self, card_id: str, patch: dict[str, Any]) -> dict[str, Any]:
        s = self._load()
        for c in s["cards"]:
            if c.get("id") == card_id:
                for key, val in patch.items():
                    if key in ("id", "createdAt"):
                        continue
                    if val is None and key in ("chart", "vegaLite", "reduction", "error", "sql", "truncated"):
                        c.pop(key, None)
                    elif key == "result" and val is None:
                        c["result"] = None
                    elif val is not None:
                        c[key] = deepcopy(val)
                c["updatedAt"] = _utcnow_iso()
                self._save()
                return deepcopy(c)
        raise DataFailure(code="card_not_found", message=f"No card {card_id} on the sheet.")

    async def remove_card(self, card_id: str) -> bool:
        s = self._load()
        idx = next((i for i, c in enumerate(s["cards"]) if c.get("id") == card_id), -1)
        if idx == -1:
            return False
        removed = s["cards"].pop(idx)
        self._save()
        res_name = removed.get("result")
        if isinstance(res_name, str) and self._drop_result is not None:
            try:
                await self._drop_result(res_name)
            except Exception:  # noqa: BLE001
                pass
        return True

    def record_source(self, source: dict[str, Any]) -> None:
        s = self._load()
        entry = deepcopy(source)
        idx = next((i for i, item in enumerate(s["sources"]) if item.get("name") == entry.get("name")), -1)
        if idx == -1:
            s["sources"].append(entry)
        else:
            s["sources"][idx] = entry
        self._save()

    def clear_cache(self) -> None:
        self._stored = None


class DataSheetRegistry:
    """Process-wide registry caching DataSheetStore per agent_id."""

    def __init__(self) -> None:
        self._stores: dict[int, DataSheetStore] = {}
        self._drop_factory: Callable[[int, str], Awaitable[None]] | None = None
        self._listeners: set[Callable[[int, dict[str, Any]], None]] = set()

    def set_drop_handler(self, fn: Callable[[int, str], Awaitable[None]]) -> None:
        self._drop_factory = fn

    def add_listener(self, fn: Callable[[int, dict[str, Any]], None]) -> Callable[[], None]:
        self._listeners.add(fn)
        return lambda: self._listeners.discard(fn)

    def _broadcast(self, agent_id: int, sheet: dict[str, Any]) -> None:
        for fn in list(self._listeners):
            try:
                fn(agent_id, sheet)
            except Exception:  # noqa: BLE001
                pass

    def for_agent(self, agent_id: int) -> DataSheetStore:
        aid = int(agent_id)
        store = self._stores.get(aid)
        if store is None:
            async def _drop(name: str) -> None:
                if self._drop_factory is not None:
                    await self._drop_factory(aid, name)

            store = DataSheetStore(aid, drop_result=_drop, broadcast=self._broadcast)
            self._stores[aid] = store
        return store

    def drop_agent(self, agent_id: int) -> None:
        self._stores.pop(int(agent_id), None)


data_sheets = DataSheetRegistry()
