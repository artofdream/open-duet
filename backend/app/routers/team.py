"""Manage a team and inspect its durable jobs."""
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, ConfigDict
from sqlalchemy import select
from app.db.models import Agent, Team, TeamEvent, AgentJob, AgentJobEvent, Approval, Thread, Turn
from app.db.transactions import begin_write
from app.services.local_access_policy import require_local_access
from app.auth.middleware import principal_of
from app.routers.threads import get_runtime
from app.team import departments, jobs, service, setup, team_map
from app.services.engine_registry import capabilities_of
from app.core.config import settings
from app.core import app_settings

router = APIRouter(prefix='/team', tags=['Team'], dependencies=[Depends(require_local_access)])


class LeadRequest(BaseModel):
    agent_id: int
    name: str = Field(default='My team', min_length=1, max_length=80)


class MemberRequest(BaseModel):
    agent_id: int


class MemberUpdate(BaseModel):
    delegation_enabled: bool


class TeamUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=80)


class SetupPlanRevision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    version: int = Field(ge=1)
    plan: dict


class SetupDecision(BaseModel):
    model_config = ConfigDict(extra='forbid')
    version: int = Field(ge=1)


class DepartmentBriefRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    section: str = Field(default='', max_length=80)
    brief: str = Field(default='')


class DepartmentMemoryRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    section: str = Field(default='', max_length=80)
    text: str = Field(default='')


class DepartmentDefaultsRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    section: str = Field(min_length=1, max_length=80)
    defaults: dict | None = None


class CoordinationRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    enabled: bool = False
    mode: str = 'all'
    links: list[list[str]] = Field(default_factory=list)


class DepartmentAssignRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    section: str | None = Field(default=None, max_length=80)
    agent_ids: list[int] = Field(default_factory=list, max_length=100)


class MapDispatchRequest(BaseModel):
    model_config = ConfigDict(extra='forbid')
    text: str = Field(min_length=1, max_length=12000)
    target_kind: str = Field(pattern='^(everyone|department|agent)$')
    target_section: str | None = Field(default=None, max_length=80)
    target_agent_id: int | None = None


def error(exc):
    return HTTPException(status_code=404 if exc.code.endswith('not_found') else 409,
                         detail={'error_code': exc.code, 'message': str(exc)})


def _may_set_workspace(request: Request) -> bool:
    principal = principal_of(request.scope)
    return principal is None or principal.is_admin


def _plan_shares_workspace(plan: dict) -> bool:
    if not isinstance(plan, dict):
        return False
    return any(isinstance(operation, dict) and operation.get('op') == 'create' and operation.get('share_workspace') is True
               for operation in plan.get('operations', []))


@router.get('')
async def get_team(rt=Depends(get_runtime)):
    async with rt.session() as db:
        team = await service.team_for(db, rt.owner_id)
        if not team:
            return {'enabled': bool(app_settings.get('TEAM_ENABLED')), 'team': None, 'agents': [], 'limits': {'max_agents': settings.TEAM_MAX_AGENTS, 'max_depth': settings.TEAM_MAX_DEPTH}, 'lead_ready': {'ok': False, 'reason': 'Choose a team lead.'}}
        rows = list((await db.execute(select(Agent).where(Agent.owner_id == rt.owner_id, Agent.team_id == team.id, Agent.archived_at.is_(None)).order_by(Agent.id))).scalars())
        output = []
        for agent in rows:
            from app.schemas.agent import AgentResponse
            data = AgentResponse.model_validate(agent).model_dump()
            running = await db.scalar(select(Turn.id).join(Thread, Thread.id == Turn.thread_id).where(Thread.agent_id == agent.id, Turn.status == 'running').limit(1))
            waiting = await db.scalar(select(Approval.id).join(Thread, Thread.id == Approval.thread_id).where(Thread.agent_id == agent.id, Approval.status == 'pending').limit(1))
            data.update(is_lead=team.lead_agent_id == agent.id, state='waiting_on_you' if waiting else 'working' if running else 'idle', instructions_reviewed=agent.created_by_agent_id is None or agent.instructions_reviewed_at is not None)
            output.append(data)
        lead = next((a for a in rows if a.id == team.lead_agent_id), None)
        available = bool(lead and lead_engine_ok(rt, lead))
        return {'enabled': bool(app_settings.get('TEAM_ENABLED')), 'team': {'id': team.id, 'name': team.name, 'lead_agent_id': team.lead_agent_id}, 'agents': output,
                'limits': {'max_agents': settings.TEAM_MAX_AGENTS, 'max_depth': settings.TEAM_MAX_DEPTH, 'max_parallel': settings.TEAM_MAX_PARALLEL},
                'lead_ready': {'ok': available, 'reason': None if available else 'This lead needs an engine with team tools (Claude, Codex, or Antigravity).'}}


def lead_engine_ok(rt, agent):
    adapter = rt.adapters.get(agent.provider) if agent else None
    return bool(adapter and capabilities_of(adapter).mcp)


@router.post('/lead')
async def lead(payload: LeadRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            candidate = await db.get(Agent, payload.agent_id)
            if candidate is not None and not lead_engine_ok(rt, candidate):
                raise service.TeamError('lead_engine', 'A lead needs an engine with team tools (Claude, Codex, or Antigravity).')
            await service.set_lead(db, rt.owner_id, payload.agent_id, payload.name)
    except service.TeamError as exc:
        raise error(exc) from None
    return await get_team(rt)


@router.delete('/lead')
async def clear_lead(agent_id: int = Query(...), rt=Depends(get_runtime)):
    async with rt.session() as db:
        await begin_write(db)
        team = await service.team_for(db, rt.owner_id, lock=True)
        if team is None or team.lead_agent_id != agent_id:
            raise HTTPException(409, detail={'error_code': 'changed_since', 'message': 'The lead changed. Refresh the team.'})
        team.lead_agent_id = None
        team.updated_at = service.now()
        service.audit(db, team, 'lead_removed', agent_id=agent_id)
        await db.commit()
    return await get_team(rt)


@router.patch('')
async def update_team(payload: TeamUpdate, rt=Depends(get_runtime)):
    async with rt.session() as db:
        await begin_write(db)
        team = await service.team_for(db, rt.owner_id, lock=True)
        if not team:
            raise HTTPException(404, 'Team not found')
        team.name = service.clean_line(payload.name, 80, 'Name')
        await db.commit()
    return await get_team(rt)


@router.post('/members')
async def add_member(payload: MemberRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            await service.change_member(db, rt.owner_id, payload.agent_id)
    except service.TeamError as exc:
        raise error(exc) from None
    return await get_team(rt)


@router.patch('/members/{agent_id}')
async def patch_member(agent_id: int, payload: MemberUpdate, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            await service.change_member(db, rt.owner_id, agent_id, delegation_enabled=payload.delegation_enabled)
    except service.TeamError as exc:
        raise error(exc) from None
    return await get_team(rt)


@router.delete('/members/{agent_id}')
async def remove_member(agent_id: int, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            await service.change_member(db, rt.owner_id, agent_id, remove=True)
    except service.TeamError as exc:
        raise error(exc) from None
    return await get_team(rt)


@router.post('/agents/{agent_id}/undo-create')
async def undo_create(agent_id: int, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return {'removed': await service.undo_create(db, rt.owner_id, agent_id)}
    except service.TeamError as exc:
        raise error(exc) from None


@router.get('/agents/{agent_id}/undo-state')
async def undo_state(agent_id: int, rt=Depends(get_runtime)):
    async with rt.session() as db:
        return {'available': await service.undo_available(db, rt.owner_id, agent_id)}


@router.get('/setup')
async def list_setup(limit: int = Query(20, ge=1, le=100), rt=Depends(get_runtime)):
    """Recent team setup plans and changes, newest first."""
    from app.db.models import TeamSetupRequest
    async with rt.session() as db:
        rows = list((await db.execute(select(TeamSetupRequest).where(TeamSetupRequest.owner_id == rt.owner_id).order_by(TeamSetupRequest.id.desc()).limit(limit))).scalars())
        return [{'request_id': r.request_id, 'kind': r.kind, 'state': r.state, 'results': (r.result or {}).get('results', []), 'thread_id': r.thread_id,
                 'version': setup.request_version(r) if r.state == 'pending' else None,
                 'plan': setup.public_plan(r.plan) if r.state == 'pending' else None,
                 'undo_available': (await setup.undo_status(db, r))['available'], 'created_at': r.created_at} for r in rows]


@router.get('/setup/{request_id}')
async def setup_receipt(request_id: str, rt=Depends(get_runtime)):
    async with rt.session() as db:
        row = await setup.existing(db, rt.owner_id, request_id)
        if row is None:
            raise HTTPException(404, 'Team change not found')
        status = await setup.undo_status(db, row)
        result = {**(row.result or {}), 'request_id': row.request_id, 'state': row.state,
                  'undo_available': status['available'], 'undo_reason': status['reason']}
        if row.state == 'pending':
            result.update(version=setup.request_version(row), plan=setup.public_plan(row.plan))
        return result


@router.patch('/setup/{request_id}')
async def revise_setup(request_id: str, payload: SetupPlanRevision, request: Request, rt=Depends(get_runtime)):
    if not _may_set_workspace(request) and _plan_shares_workspace(payload.plan):
        raise HTTPException(403, detail={'error_code': 'field_requires_admin', 'message': 'Sharing the lead’s workspace requires an admin.'})
    try:
        async with rt.session() as db:
            result = await setup.revise_pending(db, rt.owner_id, request_id, payload.version, payload.plan,
                                                check_engine=setup._checker(rt))
    except service.TeamError as exc:
        raise error(exc) from None
    rt.hub.notify(result['thread_id'])
    return {key: value for key, value in result.items() if key != 'thread_id'}


@router.post('/setup/{request_id}/approve')
async def approve_setup(request_id: str, payload: SetupDecision, request: Request, rt=Depends(get_runtime)):
    if not _may_set_workspace(request):
        async with rt.session() as db:
            pending = await setup.existing(db, rt.owner_id, request_id)
            if pending is not None and pending.state == 'pending' and _plan_shares_workspace(setup.public_plan(pending.plan)):
                raise HTTPException(403, detail={'error_code': 'field_requires_admin', 'message': 'Sharing the lead’s workspace requires an admin.'})
    try:
        async with rt.session() as db:
            result = await setup.decide_pending(db, rt.owner_id, request_id, payload.version, approve=True,
                                                check_engine=setup._checker(rt))
    except service.TeamError as exc:
        raise error(exc) from None
    rt.hub.notify(result['thread_id'])
    return {key: value for key, value in result.items() if key != 'thread_id'}


@router.post('/setup/{request_id}/decline')
async def decline_setup(request_id: str, payload: SetupDecision, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            result = await setup.decide_pending(db, rt.owner_id, request_id, payload.version, approve=False,
                                                check_engine=setup._checker(rt))
    except service.TeamError as exc:
        raise error(exc) from None
    rt.hub.notify(result['thread_id'])
    return {key: value for key, value in result.items() if key != 'thread_id'}


@router.post('/setup/{request_id}/undo')
async def undo_setup(request_id: str, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await setup.undo(db, rt.owner_id, request_id)
    except service.TeamError as exc:
        raise error(exc) from None


async def owned_job(rt, db, job_id):
    job = await db.get(AgentJob, job_id)
    if job is None or job.owner_id != rt.owner_id:
        raise HTTPException(404, 'Job not found')
    return job


@router.get('/jobs')
async def list_jobs(root_id: int | None = None, thread_id: int | None = None, status: str | None = None,
                    limit: int = Query(100, ge=1, le=500), rt=Depends(get_runtime)):
    async with rt.session() as db:
        query = select(AgentJob).where(AgentJob.owner_id == rt.owner_id, AgentJob.kind != 'root')
        if root_id is not None:
            query = query.where((AgentJob.root_id == root_id) | (AgentJob.id == root_id))
        if thread_id is not None:
            query = query.where(AgentJob.requester_thread_id == thread_id)
        if status:
            query = query.where(AgentJob.status == status)
        rows = list((await db.execute(query.order_by(AgentJob.id.desc()).limit(limit))).scalars())
        return [{**jobs.public(row), 'brief': row.brief[:400], 'result': None} for row in rows]


@router.get('/jobs/{job_id}')
async def job_detail(job_id: int, rt=Depends(get_runtime)):
    async with rt.session() as db:
        job = await owned_job(rt, db, job_id)
        children = list((await db.execute(select(AgentJob).where(AgentJob.parent_id == job_id).order_by(AgentJob.id))).scalars())
        events = list((await db.execute(select(AgentJobEvent).where(AgentJobEvent.job_id == job_id).order_by(AgentJobEvent.id))).scalars())
        approvals = list((await db.execute(select(Approval).where(Approval.turn_id == job.assignee_turn_id, Approval.status == 'pending'))).scalars()) if job.assignee_turn_id else []
        from app.schemas.thread import ApprovalResponse
        usage = (await db.get(Turn, job.assignee_turn_id)).usage if job.assignee_turn_id else None
        return {**jobs.public(job), 'children': [jobs.public(c) for c in children],
                'events': [{'kind': e.kind, 'at': e.at, 'detail': e.detail} for e in events],
                'approvals': [ApprovalResponse.model_validate(a) for a in approvals], 'usage': usage}


class AccessGranted(BaseModel):
    model_config = ConfigDict(extra='forbid')
    agent_id: int
    thread_id: int | None = None


@router.post('/jobs/access-granted', status_code=202)
async def access_granted(payload: AccessGranted, rt=Depends(get_runtime)):
    """Sent by the connect card after the person allowed an app: jobs waiting for that access go on."""
    return {'continued': await rt.team_jobs.access_granted(payload.agent_id, except_thread=payload.thread_id)}


@router.post('/jobs/{job_id}/cancel', status_code=202)
async def cancel_job(job_id: int, rt=Depends(get_runtime)):
    async with rt.session() as db:
        await owned_job(rt, db, job_id)
    await rt.team_jobs.cancel(job_id)
    return {'cancelled': True}


@router.get('/activity')
async def activity(limit: int = Query(100, ge=1, le=500), rt=Depends(get_runtime)):
    async with rt.session() as db:
        rows = list((await db.execute(select(TeamEvent).where(TeamEvent.owner_id == rt.owner_id).order_by(TeamEvent.id.desc()).limit(limit))).scalars())
        return [{'id': e.id, 'kind': e.kind, 'agent_id': e.agent_id, 'job_id': e.job_id, 'thread_id': e.thread_id, 'data': e.data, 'created_at': e.created_at} for e in rows]


@router.get('/map')
async def get_team_map(rt=Depends(get_runtime)):
    """Privacy-safe Team Map projection: IDs, relationships, states and timestamps only."""
    async with rt.session() as db:
        return await team_map.build_team_map(db, rt.owner_id, state_dir=rt.computers.state_dir())


@router.get('/departments')
async def get_departments(rt=Depends(get_runtime)):
    async with rt.session() as db:
        return await departments.get_department_meta(db, rt.owner_id)


@router.get('/departments/memory')
async def get_department_memory(section: str = Query('', max_length=80), rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.get_department_memory(db, rt.owner_id, section)
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_department_memory', 'message': str(exc)}) from None


@router.put('/departments/memory')
async def update_department_memory(payload: DepartmentMemoryRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.save_department_memory(db, rt.owner_id, payload.section, payload.text)
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_department_memory', 'message': str(exc)}) from None


@router.put('/departments/brief')
async def update_department_brief(payload: DepartmentBriefRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.save_department_brief(db, rt.owner_id, payload.section, payload.brief)
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_department_brief', 'message': str(exc)}) from None


@router.put('/departments/defaults')
async def update_department_defaults(payload: DepartmentDefaultsRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.save_department_defaults(db, rt.owner_id, payload.section, payload.defaults)
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_department_defaults', 'message': str(exc)}) from None


@router.put('/departments/coordination')
async def update_coordination(payload: CoordinationRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.save_coordination(db, rt.owner_id, payload.model_dump())
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_coordination', 'message': str(exc)}) from None


@router.post('/departments/assign')
async def assign_department(payload: DepartmentAssignRequest, rt=Depends(get_runtime)):
    try:
        async with rt.session() as db:
            return await departments.assign_department_agents(db, rt.owner_id, payload.section, payload.agent_ids)
    except ValueError as exc:
        raise HTTPException(422, detail={'error_code': 'invalid_department', 'message': str(exc)}) from None


@router.post('/map/dispatch', status_code=202)
async def dispatch_map_message(payload: MapDispatchRequest, request: Request, rt=Depends(get_runtime)):
    """Route a message composed on the Team Map to the targeted agent(s) or lead."""
    text = payload.text.strip()
    if not text:
        raise HTTPException(422, detail={'error_code': 'empty_message', 'message': 'Message cannot be blank.'})

    async with rt.session() as db:
        team = await service.team_for(db, rt.owner_id)
        all_agents = list(
            (
                await db.execute(
                    select(Agent)
                    .where(Agent.owner_id == rt.owner_id, Agent.archived_at.is_(None))
                    .order_by(Agent.id)
                )
            ).scalars()
        )
        if not all_agents:
            raise HTTPException(409, detail={'error_code': 'no_agents', 'message': 'Create an agent first.'})

        targets: list[Agent] = []
        if payload.target_kind == 'agent':
            match = next((a for a in all_agents if a.id == payload.target_agent_id), None)
            if match is None:
                raise HTTPException(404, detail={'error_code': 'agent_not_found', 'message': 'Target agent not found.'})
            targets = [match]
        elif payload.target_kind == 'department':
            sec = departments.clean_section_name(payload.target_section)
            dept_agents = [a for a in all_agents if departments.clean_section_name(a.section) == sec]
            if not dept_agents:
                raise HTTPException(404, detail={'error_code': 'department_empty', 'message': 'No agents in that department.'})
            leads = [a for a in dept_agents if departments.agent_is_lead(a, team)]
            targets = leads if leads else dept_agents
        else:  # everyone -> lead first if present, else department leads, else first active agents
            lead = next((a for a in all_agents if team is not None and team.lead_agent_id == a.id), None)
            if lead is not None:
                targets = [lead]
            else:
                dept_leads = [a for a in all_agents if a.is_department_lead]
                targets = dept_leads if dept_leads else all_agents[:6]

        # Preload candidate existing chat threads for selected targets.
        target_threads: dict[int, int] = {}
        for agent in targets:
            preferred = None
            if agent.main_thread_id is not None:
                cand = await db.get(Thread, agent.main_thread_id)
                if cand is not None and cand.owner_id == rt.owner_id and cand.archived_at is None and cand.closed_at is None and cand.kind == 'chat':
                    preferred = cand.id
            if preferred is None:
                latest = (
                    await db.execute(
                        select(Thread.id)
                        .where(
                            Thread.owner_id == rt.owner_id,
                            Thread.agent_id == agent.id,
                            Thread.archived_at.is_(None),
                            Thread.closed_at.is_(None),
                            Thread.kind == 'chat',
                        )
                        .order_by(Thread.updated_at.desc(), Thread.id.desc())
                        .limit(1)
                    )
                ).scalar_one_or_none()
                preferred = latest
            if preferred is not None:
                target_threads[agent.id] = preferred

    principal = principal_of(request.scope)
    dispatched: list[dict] = []
    skipped: list[dict] = []
    for agent in targets:
        thread_id = target_threads.get(agent.id)
        try:
            if thread_id is None:
                created = await rt.create_thread(agent_id=agent.id, title=f'Team map: {agent.name}')
                thread_id = created.id
            turn = await rt.send_turn(
                thread_id,
                text,
                configuration_allowed=principal is None or principal.is_admin,
                setup_allowed=principal is None or principal.is_admin,
                person_id=principal.person_id if principal else None,
                person_label=principal.label if principal and principal.person_id is not None else None,
                person_is_owner=principal is None or principal.person_id is None or principal.role == 'owner',
            )
            dispatched.append({'agent_id': agent.id, 'agent_name': agent.name, 'thread_id': thread_id, 'turn_id': turn.id})
        except Exception as exc:
            skipped.append({'agent_id': agent.id, 'agent_name': agent.name, 'reason': str(exc)})

    if not dispatched and skipped:
        raise HTTPException(409, detail={'error_code': 'dispatch_failed', 'message': skipped[0]['reason']})
    return {'dispatched': dispatched, 'skipped': skipped}
