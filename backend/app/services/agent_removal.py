"""Delete an agent and everything that goes with it, the same way for the
person's delete button and for an approved lead proposal."""
import asyncio

from app.core.config import settings
from app.core.logging import get_logger
from app.services import agent_memory, agent_skills, agent_workflows, agent_store as store, onboarding
from app.services.data_engine import data_engine

logger = get_logger(__name__)
HOSTED_DATA_DELETE_SECONDS = 90


async def clear_hosted_data(rt, agent_id: int) -> bool:
    """On a hosted server the agent's DuckDB lives in the account's own sandbox, not here. Ask the helper there to
    delete it. Best effort: an account with no sandbox has no data, and a sandbox that cannot be reached is logged,
    not allowed to block the delete. Returns True when the helper confirmed the deletion."""
    if not (settings.HOST_EXECUTION_DISABLED or settings.HOSTED_SANDBOX) or not settings.HOSTED_DATA_VIA_BOAT:
        return False
    from app.services import data_remote, user_sandbox_service

    try:
        user = data_remote.current_user()
        async with rt.session() as db:
            record = await user_sandbox_service.get_active_by_user_id(db, user)
        if record is None:
            return False  # never had a sandbox, so never had hosted data
        await asyncio.wait_for(data_remote.get_client().for_agent(agent_id).delete_agent(), HOSTED_DATA_DELETE_SECONDS)
        return True
    except Exception as exc:  # noqa: BLE001
        logger.warning("could not clear a deleted agent's data in the sandbox", agent_id=agent_id, error=str(exc))
        return False


async def remove_agent(rt, agent_id: int) -> None:
    """Raises agent_store.AgentNotFound. Conversations stay, unlinked; notes, skills, workflows and
    the agent's computer go; the project folder never does."""
    async with rt.session() as db:
        await store.delete_agent(db, agent_id)
    async with rt.session() as db:
        await onboarding.reopen_after_last_agent_deleted(db, rt.owner_id)
    rt.capture.drop_agent(agent_id)
    agent_memory.remove_memory(agent_id)
    agent_skills.remove_all(agent_id)
    agent_workflows.remove_all(agent_id)
    try:
        await data_engine.delete_agent(agent_id)
    except Exception:  # noqa: BLE001
        pass
    await clear_hosted_data(rt, agent_id)
    # If Docker is not answering, the computer's removal finishes later.
    try:
        await rt.computers.mark_agent_deleted(agent_id)
    except Exception:  # noqa: BLE001
        pass
