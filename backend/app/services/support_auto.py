"""Keep a support worker's tickets current: sync, then sort what the sync found (BL-177 trigger, BL-196 tickets).

Every way a sync starts ends in `sync_and_sort`: the Refresh button (REST), the `support_tickets_sync` chat tool, the Gmail
new-mail event (`on_mail_event`, direct webhook or relay stream, both end in routine_service.accept_app_event) and the
owner's optional timer (support_sync_scheduler.py). A sync reads only (no Gmail write). Then, when it created tickets in
review and 'Sort new tickets automatically' is on (the default; the owner can turn it off), the same headless sort run the
'Sort' menu item starts is started for them: limited to what is left of the agent's daily cap, never while another sort
run for that agent is in progress, and counted only when a run really started. What is over the cap stays in To review.

  * at most one sync at a time per agent (a second caller of the same agent waits; the timer skips);
  * the new-mail path adds a debounce: at most once per DEBOUNCE_SECONDS per agent, events inside share one trailing sync;
  * failure-safe: an error on the event path is logged and swallowed;
  * only for a support worker whose Gmail is on.

Polling is opt-in only: the owner's 'Sync automatically' setting (support_sync_scheduler.py); nothing polls by default."""
import asyncio
import time

from app.core.logging import get_logger
from app.services import agent_skills, support_settings, support_tickets

DEBOUNCE_SECONDS = 60
WAKE_OUTCOMES = frozenset({"queued", "merged", "dropped_cap"})   # the mail arrived; duplicates and rejected events do not count

logger = get_logger(__name__)
_clock = time.monotonic
_last: dict[int, float] = {}             # agent id -> when its last sync started
_trailing: dict[int, asyncio.Task] = {}  # agent id -> the one pending sync for events that came inside the window
_tasks: set[asyncio.Task] = set()
_locks: dict[int, asyncio.Lock] = {}     # agent id -> held while its sync (and the start of its sort) is running


def lock_for(agent_id: int) -> asyncio.Lock:
    return _locks.setdefault(agent_id, asyncio.Lock())


def reset() -> None:
    _last.clear()
    _trailing.clear()
    _locks.clear()


def on_mail_event(rt, agent_id: int | None, outcome: str | None) -> None:
    """Called after a verified new-mail event was accepted. Never raises and never waits for the sync."""
    if agent_id is None or outcome not in WAKE_OUTCOMES:
        return
    try:
        task = asyncio.get_running_loop().create_task(request_sync(rt, agent_id))
    except RuntimeError:
        return
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)


async def request_sync(rt, agent_id: int, send_turn=None) -> str:
    """Sync now, or schedule one trailing sync when the last one was under DEBOUNCE_SECONDS ago.
    Returns "synced", "scheduled", "pending" (a trailing one is already waiting), "not_support" or "failed"."""
    try:
        if not agent_skills.is_support_worker(agent_id):
            return "not_support"
        now = _clock()
        wait = _last.get(agent_id, -DEBOUNCE_SECONDS) + DEBOUNCE_SECONDS - now
        if wait > 0:
            if agent_id in _trailing and not _trailing[agent_id].done():
                return "pending"
            _trailing[agent_id] = asyncio.get_running_loop().create_task(_later(rt, agent_id, wait, send_turn))
            return "scheduled"
        _last[agent_id] = now
        await run_sync(rt, agent_id, send_turn)
        return "synced"
    except Exception:  # noqa: BLE001  the event path must never fail because of this
        logger.exception("automatic ticket sync failed", agent_id=agent_id)
        return "failed"


async def _later(rt, agent_id: int, wait: float, send_turn) -> None:
    try:
        await asyncio.sleep(wait)
        _last[agent_id] = _clock()
        await run_sync(rt, agent_id, send_turn)
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001
        logger.exception("automatic ticket sync failed", agent_id=agent_id)
    finally:
        _trailing.pop(agent_id, None)


async def run_sync(rt, agent_id: int, send_turn=None) -> dict | None:
    """One sync, then the automatic sort. Returns the sync result plus `sort` (None: not this owner's agent)."""
    async with lock_for(agent_id):
        return await sync_and_sort(rt, agent_id, send_turn)


async def sync_and_sort(rt, agent_id: int, send_turn=None) -> dict | None:
    """The sync and, when it created tickets, the sort run (the caller holds lock_for(agent_id) or does not care).
    The result carries `sort`: {"state": none|off|started|limit|busy|failed, "count", "waiting"}: threads sent to the worker and
    review tickets left waiting for the daily limit or for a running sort."""
    result = await support_tickets.sync(rt, agent_id)
    if result is None:
        return None
    result["sort"] = {"state": "none", "count": 0, "waiting": 0}
    if result.get("created", 0) > 0 and not result.get("error"):
        result["sort"] = await maybe_auto_sort(rt, agent_id, send_turn)
    return result


async def maybe_auto_sort(rt, agent_id: int, send_turn=None) -> dict:
    """Start the sort run for the review tickets when the owner has not turned it off, within the daily cap and never over
    a running sort. Returns {"state", "count", "waiting"}; the daily count only grows by threads actually started."""
    prefs = support_settings.load(agent_id)
    if not prefs["auto_sort"]:
        return {"state": "off", "count": 0, "waiting": 0}
    left = max(0, prefs["auto_sort_cap"] - prefs["auto_sort_used"])
    started = await support_tickets.sort_with_worker(rt, agent_id, send_turn=send_turn, limit=left, only_if_idle=True)
    if started is None:
        return {"state": "none", "count": 0, "waiting": 0}
    in_review = started.get("in_review", 0)
    if started.get("started"):
        support_settings.add_auto_sorted(agent_id, started["count"])
        return {"state": "started", "count": started["count"], "waiting": max(0, in_review - started["count"])}
    if started.get("busy"):
        return {"state": "busy", "count": 0, "waiting": in_review}
    if started.get("count"):   # the engine could not be started; the tickets stay in To review
        return {"state": "failed", "count": 0, "waiting": in_review}
    return {"state": "limit" if left <= 0 and in_review else "none", "count": 0, "waiting": in_review}
