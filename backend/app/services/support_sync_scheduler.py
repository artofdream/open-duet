"""The owner's optional 'Sync automatically' timer for support workers (off by default).

The product spec for new-mail wake-ups says the backend does not poll Gmail by default. This is the owner's explicit,
opt-in exception: with `auto_sync` set (15, 30, 60 or 240 minutes) in the agent's support settings, the backend checks Gmail
on that timer, only while the backend is running (the desktop app open, or the hosted server). It is read only; it runs
the same sync-then-sort as the Refresh button (support_auto.sync_and_sort).

Where it runs: main.py starts `tick` with `run_every` like the other background jobs (once per account schema on a hosted
server, and only while a desktop account is signed in). `tick` looks at every active agent of the owner, so there is no
thread or timer of its own.

Rules, per agent:
  * only a support worker with Gmail on and not archived; otherwise nothing runs and the planned time is cleared (the
    setting itself is kept, so it resumes when Gmail is turned on again);
  * the next time is persisted (`next_sync_at` in support-settings.json) as now + interval + a little random jitter
    (up to 10% of the interval, at most a minute), so agents do not all fire together;
  * never while that agent's sync or sort is running (the tick tries again at the next one), and never within the
    new-mail debounce of the last sync;
  * a failed sync (an error or an exception) backs off: the next time is pushed out by 2**failures minutes, at most an hour
    beyond the interval; a success resets it. Nothing raises into the app loop;
  * after a restart the planned time is read again. A time in the past, or none while the last sync is older than the
    interval, means ONE sync soon (up to 20 seconds of jitter), then the normal interval: no catch-up for missed ticks."""
import random
import time
from datetime import UTC, datetime

from sqlalchemy import select

from app.core.logging import get_logger
from app.db.models import Agent
from app.services import agent_skills, support_auto, support_settings, support_tickets

logger = get_logger(__name__)
JITTER_FRACTION, JITTER_MAX_SECONDS = 0.10, 60.0
START_JITTER_SECONDS = 20.0
BACKOFF_MAX_SECONDS = 3600.0


class Scheduler:
    def __init__(self, *, clock=time.time, rng=random.random):
        self.clock, self.rng = clock, rng
        self.failures: dict[int, int] = {}     # agent id -> consecutive failed syncs
        self.planned: dict[int, float] = {}    # agent id -> epoch seconds of the next sync (mirrors next_sync_at)
        self.minutes: dict[int, int] = {}      # agent id -> the interval the plan was made for

    def reset(self) -> None:
        self.failures.clear()
        self.planned.clear()
        self.minutes.clear()

    def jitter(self, interval: float) -> float:
        return self.rng() * min(JITTER_MAX_SECONDS, interval * JITTER_FRACTION)

    def delay_after(self, agent_id: int, interval: float) -> float:
        """Seconds until the next sync after one that just ended: the interval, jitter, and the backoff after failures."""
        extra = min(BACKOFF_MAX_SECONDS, 60.0 * 2 ** self.failures.get(agent_id, 0)) if self.failures.get(agent_id) else 0.0
        return interval + extra + self.jitter(interval)

    def _plan(self, agent_id: int, prefs: dict, interval: float, now: float) -> float:
        """The planned time of an agent seen for the first time since start (or whose interval changed)."""
        saved = None
        if prefs["next_sync_at"]:
            saved = datetime.fromisoformat(prefs["next_sync_at"]).timestamp()
        last = datetime.fromisoformat(prefs["last_synced_at"]).timestamp() if prefs["last_synced_at"] else None
        if saved is not None and now < saved <= now + interval + BACKOFF_MAX_SECONDS + JITTER_MAX_SECONDS:
            return saved                                       # a future plan survives a restart as it was
        if last is not None and now - last < interval:
            return last + interval + self.jitter(interval)     # synced recently: wait out the rest of the interval
        return now + self.rng() * START_JITTER_SECONDS         # overdue: one sync soon, never one per missed tick

    async def eligible(self, rt) -> list[int]:
        async with rt.session() as db:
            rows = (await db.execute(select(Agent).where(Agent.owner_id == rt.owner_id, Agent.archived_at.is_(None)))).scalars().all()
            return [a.id for a in rows if support_tickets.gmail_accounts(a) and agent_skills.is_support_worker(a.id)]

    async def tick(self, rt) -> None:
        """One pass over the owner's agents. Never raises."""
        try:
            active = set(await self.eligible(rt))
        except Exception:  # noqa: BLE001
            logger.exception("automatic ticket sync could not list agents")
            return
        for agent_id in list(self.planned):
            if agent_id not in active:           # Gmail turned off, no longer a support worker, archived or deleted
                self.planned.pop(agent_id, None)
                self.minutes.pop(agent_id, None)
                self.failures.pop(agent_id, None)
                self._safe(support_settings.set_next_sync, agent_id, None)
        for agent_id in sorted(active):
            try:
                await self._one(rt, agent_id)
            except Exception:  # noqa: BLE001  one agent's problem never stops the others or the app loop
                logger.exception("automatic ticket sync failed", agent_id=agent_id)

    @staticmethod
    def _safe(function, *args) -> None:
        try:
            function(*args)
        except Exception:  # noqa: BLE001  a settings file problem never stops the timer
            logger.warning("could not save the automatic sync time")

    async def _one(self, rt, agent_id: int) -> None:
        prefs = support_settings.load(agent_id)
        minutes = prefs["auto_sync"]
        if not minutes:
            self.minutes.pop(agent_id, None)
            if self.planned.pop(agent_id, None) is not None or prefs["next_sync_at"]:
                self._safe(support_settings.set_next_sync, agent_id, None)
            self.failures.pop(agent_id, None)
            return
        interval, now = minutes * 60.0, self.clock()
        if agent_id not in self.planned or self.minutes.get(agent_id) != minutes:
            plan = self._plan(agent_id, prefs, interval, now)
            self.planned[agent_id], self.minutes[agent_id] = plan, minutes
            self._safe(support_settings.set_next_sync, agent_id, datetime.fromtimestamp(plan, UTC))
        if now < self.planned[agent_id]:
            return
        lock = support_auto.lock_for(agent_id)
        if lock.locked() or support_tickets.sort_busy(rt, agent_id):
            return                                                   # try again at the next tick
        since = support_auto._clock() - support_auto._last.get(agent_id, -support_auto.DEBOUNCE_SECONDS * 2)
        if since < support_auto.DEBOUNCE_SECONDS:                    # a new-mail sync just ran: share the debounce window
            self._set_next(agent_id, now + support_auto.DEBOUNCE_SECONDS - since)
            return
        failed = False
        async with lock:
            support_auto._last[agent_id] = support_auto._clock()
            try:
                result = await support_auto.sync_and_sort(rt, agent_id)
                failed = result is None or bool(result.get("error"))
            except Exception:  # noqa: BLE001
                logger.exception("automatic ticket sync failed", agent_id=agent_id)
                failed = True
        self.failures[agent_id] = self.failures.get(agent_id, 0) + 1 if failed else 0
        if not failed:
            self.failures.pop(agent_id, None)
        self._set_next(agent_id, self.clock() + self.delay_after(agent_id, interval))

    def _set_next(self, agent_id: int, when: float) -> None:
        self.planned[agent_id] = when
        self._safe(support_settings.set_next_sync, agent_id, datetime.fromtimestamp(when, UTC))


scheduler = Scheduler()


async def tick() -> None:
    """The background job main.py runs (every TICK_SECONDS): the one scheduler over the one runtime."""
    from app.services.thread_runtime import runtime

    await scheduler.tick(runtime)
