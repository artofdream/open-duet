"""`request_setting_change`: an agent asks the person, in the chat, to change one setting, and a card lets them do it.

The agent used to say "turn it on in Agent settings". This tool records one card instead. It changes nothing: the card
calls the same owner-only settings route a person would use in the settings page, so the choice, the limits and the
admin check stay exactly as they were. Only the settings in SETTINGS can be asked for, each one low-risk and reversible:

  history_learning   let this agent read a bounded batch of past replies in its Gmail support mail, to learn from them
  gmail_drafts       raise THIS agent's Gmail level from read to write, so it can save reply drafts (the card says drafts only)

A setting that widens what an agent can do (approval mode, spend limits) is never offered here. gmail_drafts is the one
exception, because the owner's click on its card is the decision: the owner-only route (routers/agents.py, allow_gmail_drafts)
raises only the Gmail level of this agent, for the Gmail accounts it already has, and is recorded in the agent's history.
Like request_app_connection (app_connection.py) it is only there in a person-started chat, and its answer tells the
agent to end its turn; the person's reply resumes it.
"""
from app import composio_tools
from app.db.models import Agent
from app.services import composio_bridge, history_learning
from app.team import fence

EVENT = "setting.requested"
SETTINGS = ("history_learning", "gmail_drafts")
REASON_MAX = 200

NEXT = {
    "pending": "A card in the chat lets the person turn {setting} on. End your turn now and wait; you are continued when "
               "they say it is done. Do not ask them to open settings.",
    "already_on": "{setting} is already on for this agent. Carry on with the job.",
    "needs_access": "This agent has no Gmail access yet, so {setting} cannot be offered. Call request_app_connection for "
                    "gmail first, then end your turn.",
}
# What the memory-server ticket tool (support_request_setting) says; a ticket turn has no request_app_connection tool.
NEXT_TICKETS = {
    **NEXT,
    "pending": "A card in the chat asks the owner to allow Gmail drafts. End your turn now and wait; you are continued when they "
               "say it is done, then call support_ticket_draft_reply again. Show the reply text in chat meanwhile if useful.",
    "already_on": "Gmail drafts are already allowed for this agent. Call support_ticket_draft_reply again.",
    "needs_access": "This agent has no Gmail access, so drafts cannot be offered. Tell the owner to allow Gmail for this agent in its settings.",
}


class SettingError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _gmail_accounts(agent) -> list[str]:
    if composio_bridge.apps_for(agent.connector_scopes).get("gmail") not in composio_tools.LEVELS:
        return []
    return composio_bridge.accounts_for(agent.connector_account_scopes).get("gmail", [])


def _state(agent, setting: str) -> str:
    accounts = _gmail_accounts(agent)
    if not accounts and setting != "gmail_drafts":
        return "needs_access"
    if setting == "gmail_drafts":
        level = composio_bridge.apps_for(agent.connector_scopes).get("gmail")
        return "needs_access" if level is None else ("already_on" if composio_tools.allows(level, "write") else "pending")
    rows = history_learning.settings_list(agent.id, accounts)
    return "already_on" if rows and all(row["enabled"] for row in rows) else "pending"


async def call(rt, run, args, *, tickets: bool = False):
    """The tool's answer as a dict (errors carry `error` and `code`). `tickets` is the memory-server tool of the ticket chat."""
    try:
        if not isinstance(args, dict) or set(args) - {"setting", "reason"}:
            raise SettingError("invalid_input", "Send only setting and reason.")
        setting = args.get("setting")
        if setting not in SETTINGS:
            raise SettingError("unsupported_setting", "That setting cannot be changed from the chat. Say where it is in the app instead. "
                               "Offered: " + ", ".join(SETTINGS) + ".")
        reason = args.get("reason", "")
        if not isinstance(reason, str) or len(reason) > REASON_MAX:
            raise SettingError("invalid_input", f"Give the reason in at most {REASON_MAX} characters.")
        async with rt.session() as db:
            agent = await db.get(Agent, run.agent_id)
            if agent is None or agent.owner_id != rt.owner_id or agent.archived_at is not None:
                raise SettingError("agent_not_found", "No live agent with that id.")
            state = _state(agent, setting)
            agent_name = fence.line(agent.name)
    except SettingError as exc:
        return {"error": str(exc), "code": exc.code}
    request_id = f"setting-{run.turn_id}-{setting}"
    if state == "pending":
        await run.recorder.emit(EVENT, {"request_id": request_id, "setting": setting, "state": state,
                                        "reason": fence.line(reason, REASON_MAX), "agent_id": run.agent_id, "agent_name": agent_name})
    texts = NEXT_TICKETS if tickets else NEXT
    return {"state": state, "setting": setting, "request_id": request_id, "next": texts[state].format(setting=setting)}
