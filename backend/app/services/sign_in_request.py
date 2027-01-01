"""`request_sign_in`: an agent met a login page and asks the person, with a card in the chat, to sign in themselves.

It records one card and changes nothing. The person signs in themselves (in a window on the agent's own browser profile,
on the agent's cloud desktop, or in their own Chrome), types the password and any code there, and the card's button tells
the agent to carry on. No credential reaches the chat, the model or this app's database; the session stays in that browser.

Only in a chat a person started: in a routine or other unattended run nobody is there, so the agent is told to report it.
The tool lives in the memory server (memory_bridge.py), which computer-backed turns mount too.
"""
from urllib.parse import urlsplit

from app.team import fence

EVENT = "signin.requested"
REASON_MAX = 200
SITE_MAX = 500
UNATTENDED = ("Nobody is here to sign in during this run. Do not wait and do not try another way in: record that this site "
              "needs a sign-in, and end.")


class SignInError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _address(site) -> tuple[str, str]:
    """(address, host). The query, fragment and any credentials are dropped: they can carry tokens."""
    if not isinstance(site, str) or not site.strip() or len(site) > SITE_MAX:
        raise SignInError("invalid_input", "Give the site's address, such as https://example.com.")
    text = site.strip()
    try:
        parts = urlsplit(text if "://" in text else "https://" + text)
        host, port = parts.hostname, parts.port
    except ValueError:
        host, port, parts = None, None, None
    if not host or parts.scheme not in ("http", "https") or "." not in host or any(c.isspace() for c in host):
        raise SignInError("invalid_input", "Give the site's address, such as https://example.com.")
    return f"{parts.scheme}://{host}{f':{port}' if port else ''}{parts.path.rstrip('/')}", host


def _place(run, wanted) -> str:
    """Where the person signs in: the browser this turn actually has."""
    if wanted == "chrome":
        if getattr(run.ctx, "chrome_launch", None) is None:
            raise SignInError("no_browser", "The owner's Chrome is not shared in this turn. Ask them to share it first.")
        return "chrome"
    computer = getattr(run.ctx, "computer", None)
    if computer is not None and computer.kind == "desktop":
        return "computer"
    if getattr(run.ctx, "browser", None) is not None:
        return "browser"
    raise SignInError("no_browser", "You have no browser here that the owner can take over. Say which site needs a sign-in.")


async def _attended(rt, run) -> bool:
    from app.db.models import Thread, Turn

    if (getattr(run, "routine_run_id", None) is not None or getattr(run, "uninterrupted_access", False)
            or getattr(run, "no_approval_cards", False) or getattr(run, "auto_draft", None) is not None
            or getattr(run.ctx, "draft_only", False)):
        return False
    async with rt.session() as db:
        turn = await db.get(Turn, run.turn_id)
        thread = await db.get(Thread, run.thread_id)
    return turn is not None and turn.origin in (None, "person") and thread is not None and thread.room_id is None


async def call(rt, run, agent, args):
    """The tool's answer as a dict (errors carry `error` and `code`)."""
    try:
        if not isinstance(args, dict) or set(args) - {"site", "reason", "browser"}:
            raise SignInError("invalid_input", "Send only site, reason and browser.")
        if run.ctx.approval_mode == "plan":
            raise SignInError("plan_mode", "Nothing is asked for in plan mode.")
        if agent is None or agent.owner_id != rt.owner_id or agent.archived_at is not None:
            raise SignInError("agent_not_found", "No live agent with that id.")
        address, host = _address(args.get("site"))
        reason = args.get("reason", "")
        if not isinstance(reason, str) or len(reason) > REASON_MAX:
            raise SignInError("invalid_input", f"Give the reason in at most {REASON_MAX} characters.")
        wanted = args.get("browser", "agent")
        if wanted not in ("agent", "chrome"):
            raise SignInError("invalid_input", 'browser must be "agent" or "chrome".')
        if not await _attended(rt, run):
            raise SignInError("unattended", UNATTENDED)
        place = _place(run, wanted)
    except SignInError as exc:
        return {"error": str(exc), "code": exc.code}
    request_id = f"signin-{run.turn_id}-{host}"
    await run.recorder.emit(EVENT, {
        "request_id": request_id, "site": address, "host": host, "place": place,
        "reason": fence.line(reason, REASON_MAX), "agent_id": run.agent_id, "agent_name": fence.line(agent.name),
    })
    return {"state": "pending", "request_id": request_id,
            "next": "A card in the chat asks the person to sign in themselves. End your turn now and wait; "
                    "when they say it is done you are continued, so open the page again then. Never ask for the password or a code."}
