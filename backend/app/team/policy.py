"""Recorded policy decisions for team tools; execution rechecks membership."""
from dataclasses import dataclass


# Origins that no person is watching: they may not create agents or rooms.
UNATTENDED = ('outside', 'webhook', 'routine', 'harness', 'restricted', 'check_back', 'auto_continue')
# Least to most trusted-away; a room turn takes the strictest origin it read.
_RANK = ('person', 'restricted', 'harness', 'check_back', 'auto_continue', 'routine', 'webhook', 'outside')


def strictest(origins):
    known = [o for o in origins if o in _RANK]
    return max(known, key=_RANK.index) if known else 'person'


@dataclass(frozen=True)
class TurnTeam:
    team_id: int
    agent_id: int
    is_lead: bool
    lead_auto: bool
    origin: str = 'person'
    depth: int = 0
    delegation_enabled: bool = True
    configuration_allowed: bool = True
    setup_allowed: bool = False
    profile_auto: bool = False


SELF_TEXT_FIELDS = frozenset({'name', 'title', 'description', 'instructions'})


def _own_text_edit(team, arguments):
    """Only the caller's own wording; folder, engine and other agents keep the person decision."""
    if not isinstance(arguments, dict) or arguments.get('agent_id', team.agent_id) != team.agent_id:
        return False
    fields = arguments.get('fields')
    return isinstance(fields, dict) and bool(fields) and set(fields) <= SELF_TEXT_FIELDS


def automatic(tool, mode, team, arguments):
    if not tool.startswith('mcp__team__'):
        return None
    if team is None:
        return 'denied', 'no_team'
    name = tool.removeprefix('mcp__team__')
    if getattr(team, 'team_id', None) == 0 and name not in ('routine_report_outcome', 'routine_record_run', 'list_management_capabilities',
                                                           'list_routines', 'preview_schedule', 'create_routine', 'manage_routine'):
        return 'denied', 'no_team'
    if name == 'refresh_today':
        if not team.is_lead:
            return 'denied', 'lead_only'
        if team.origin != 'person':
            return 'denied', 'outside_origin'
        return 'allowed', 'team_read'
    if (not team.configuration_allowed and name in ('create_agent', 'create_room', 'propose_team_setup', 'propose_bot_deletion',
                                                    'propose_profile', 'propose_model', 'create_routine', 'manage_routine', 'skill_manage', 'close_thread')
            and not (team.setup_allowed and name in ('create_agent', 'propose_team_setup'))):
        return 'denied', 'admin_scope_required'
    if name in ('list_agents', 'list_rooms', 'list_team_setup', 'suggest_workers', 'list_threads', 'job_status', 'list_management_capabilities', 'list_routines', 'preview_schedule', 'skills_list', 'routine_report_outcome', 'routine_record_run'):
        return 'allowed', 'team_read'
    if name in ('ask_agent', 'delegate'):
        if not team.delegation_enabled:
            return 'denied', 'delegation_disabled'
        if arguments.get('mode') == 'consult':
            return 'allowed', 'team_consult'
        if mode == 'plan':
            return 'denied', 'plan_mode'
        if team.origin in ('outside', 'webhook'):
            return None
    elif name in ('propose_profile', 'propose_model', 'create_routine', 'manage_routine', 'skill_manage'):
        if mode == 'plan' or team.origin in UNATTENDED:
            return 'denied', 'configuration_forbidden'
        if team.profile_auto and name == 'propose_profile' and _own_text_edit(team, arguments):
            return 'allowed', 'team_profile_auto'
        return None  # Configuration outside the setup plan needs a person decision.
    elif name in ('create_agent', 'create_room', 'propose_team_setup', 'propose_bot_deletion', 'close_thread'):
        if mode == 'plan':
            return 'denied', 'plan_mode'
        if team.origin in UNATTENDED:
            return 'denied', 'outside_origin'
        if not team.is_lead and name != 'close_thread':
            return 'denied', 'lead_only'
        if name in ('create_agent', 'propose_team_setup'):
            # These calls only prepare a pending plan; the person applies it from
            # the versioned review card after the server rechecks current state.
            return 'allowed', 'team_setup_proposal'
        if name == 'propose_bot_deletion':
            return None  # Removing an agent is always the person's card, never automatic.
        if name == 'close_thread':
            return 'allowed', 'team_housekeeping'
    elif name == 'retry_thread':
        # Resumes work the person already started; allowed to the lead even in an
        # unattended notices turn, where no one could answer a card.
        if mode == 'plan':
            return 'denied', 'plan_mode'
        if team.origin in ('outside', 'webhook', 'routine'):
            return 'denied', 'outside_origin'
        if not team.is_lead:
            return 'denied', 'lead_only'
        return 'allowed', 'team_retry'
    elif name == 'raise_escalation':
        return 'allowed', 'team_escalation'  # a lead's own flag goes to the person
    elif name == 'say_in_room':
        return 'allowed', 'team_room_post'
    else:
        return 'denied', 'unknown_team_tool'
    if team.is_lead and team.lead_auto:
        return 'allowed', 'team_policy'
    return None
