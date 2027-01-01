"""Which engines can run the support ticket features (the Tickets chat box, the sort, suggested replies, automatic drafts).

Every ticket action is a tool of the memory MCP server (memory_bridge.py), so an engine can run them only when it mounts that server
(`Capabilities.can_search_history`: Claude, Codex, ACP agents such as Gemini or Vibe, Antigravity). A plain chat engine (OpenAI-compatible,
OpenRouter, Muapi) or a sandbox box (Boat) cannot; the REST start routes answer with a short owner-facing message naming the engine instead of
starting a turn that would do nothing (thread_runtime.send_turn refuses it too, with TicketsUnsupported)."""
from app.services import agent_store
from app.services.engine_registry import capabilities_of
from app.services.thread_runtime import TicketsUnsupported


async def refusal(rt, agent_id: int) -> str | None:
    """The owner-facing reason this agent's engine cannot run ticket tools, or None when it can (or the agent is unknown: the route 404s)."""
    async with rt.session() as db:
        agent = await agent_store.get_agent(db, agent_id)
    if agent is None:
        return None
    adapter = rt.adapters.get(agent.provider)
    if adapter is None or capabilities_of(adapter).can_search_history:
        return None
    return str(TicketsUnsupported(getattr(adapter, "label", None) or agent.provider))
