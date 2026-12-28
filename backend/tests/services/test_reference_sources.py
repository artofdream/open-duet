"""Reference sources of a support agent: the settings list (validation, cap, duplicates), the memory-server settings tool, the
ask-first rules in the notes and starters, and the GitHub guard of Tickets turns. No GitHub, engine or mailbox is used."""
from types import SimpleNamespace

import pytest

from app import support_ticket_spec as spec
from app.services import memory_bridge, reference_guard, support_settings as ss, support_tickets, support_ticket_tools as tools
from app.templates import catalog


@pytest.fixture(autouse=True)
def home(monkeypatch, tmp_path):
    monkeypatch.setattr(ss, "agent_home", lambda agent_id: tmp_path / str(agent_id))


def test_add_list_and_remove_a_source_keeps_other_agents_untouched():
    added, why = ss.add_reference(1, "Anil-matcha/Image-to-Video-API", "docs/", "  Docs  ")
    assert why is None and added["reference_sources"] == [{"kind": "github", "repo": "Anil-matcha/Image-to-Video-API", "path": "docs", "label": "Docs"}]
    assert ss.load(2)["reference_sources"] == [] and ss.load(1)["reference_sources"] == added["reference_sources"]
    ss.add_reference(2, "acme/faq")
    ss.remove_reference(1, "anil-matcha/image-to-video-api", "docs")
    assert ss.load(1)["reference_sources"] == [] and ss.load(2)["reference_sources"][0]["repo"] == "acme/faq"
    assert ss.remove_reference(1, "acme/faq")[1] == "That source is not in the list."


@pytest.mark.parametrize("repo,path", [("nope", None), ("a/b/c", None), ("a/..", None), ("../x", None), ("", None), ("a b/c", None), ("https://user:pw@github.com/a/b", None),
                                       ("http://evil.example/a/b", None), ("a/b", "../secret"), ("a/b", "docs/../../x"), ("a/b", "https://x.example/y"),
                                       ("a/b", "u:p@host"), ("a/b", "x" * 201), (7, None), ("a/b", 5)])
def test_bad_sources_are_refused(repo, path):
    assert ss.add_reference(1, repo, path)[0] is None and ss.load(1)["reference_sources"] == []


def test_a_plain_github_address_is_accepted_and_duplicates_and_the_cap_are_refused():
    assert ss.add_reference(1, "https://github.com/acme/docs")[0]["reference_sources"][0]["repo"] == "acme/docs"
    assert ss.add_reference(1, "ACME/docs")[1] == "That source is already in the list."
    assert ss.add_reference(1, "acme/docs", "help")[1] is None   # another folder of the same repository is a different entry
    for n in range(8):
        assert ss.add_reference(1, f"acme/r{n}")[1] is None
    assert len(ss.load(1)["reference_sources"]) == ss.REFERENCE_MAX
    assert "full" in ss.add_reference(1, "acme/more")[1]


def test_a_damaged_file_entry_is_dropped_on_load():
    ss._write(1, {**ss.load(1), "reference_sources": [{"kind": "github", "repo": "a/b"}, {"kind": "github", "repo": "../x"}, "junk", {"kind": "web", "repo": "c/d"}]})
    assert ss.load(1)["reference_sources"] == [{"kind": "github", "repo": "a/b"}]


async def test_the_settings_tool_reads_adds_and_removes():
    agent = SimpleNamespace(id=5)
    assert (await tools.settings(agent, {}))["reference_sources"] == []
    out = await tools.settings(agent, {"reference_action": "add", "reference_repo": "acme/docs", "reference_path": "help"})
    assert out["reference_sources"] == [{"kind": "github", "repo": "acme/docs", "path": "help"}] and "reference source added" in out["text"]
    assert (await tools.settings(agent, {"reference_action": "add", "reference_repo": "acme/docs", "reference_path": "help"}))["code"] == "bad_arguments"
    assert (await tools.settings(agent, {"reference_action": "add", "reference_repo": "bad"}))["code"] == "bad_arguments"
    assert (await tools.settings(agent, {"reference_repo": "acme/docs"}))["code"] == "bad_arguments"
    assert (await tools.settings(agent, {"reference_action": "remove", "reference_repo": "acme/docs", "reference_path": "help"}))["reference_sources"] == []
    assert tools.clean_arguments(tools.SETTINGS, {"reference_action": "add", "reference_repo": "a/b"})["reference_repo"] == "a/b"
    with pytest.raises(tools.BadArguments):
        tools.clean_arguments(tools.SETTINGS, {"reference_action": "wipe"})
    assert {"reference_action", "reference_repo", "reference_path", "reference_label"} <= memory_bridge._ARGS


def test_the_notes_and_starters_carry_the_ask_first_rules_and_the_listed_sources():
    for text in (memory_bridge.TICKET_NOTE, support_tickets.QUEUE_STARTER, spec.REFERENCE_RULES):
        assert "ask ONE short question first" in text and "github_list_my_repositories" in text and "at most 8" in text
        assert "about 8 files" in text and "product's own source code" in text and "Never guess a repository" in text and "do not keep searching elsewhere" in text
    assert "ask ONE short question first" in memory_bridge.TOOL_NOTE and "support_knowledge_save" in memory_bridge.TICKET_NOTE and "plain pointer" in spec.REFERENCE_RULES
    assert "ask ONE short question first" in open(catalog.__file__).read()
    ss.add_reference(7, "acme/docs", "help")
    ticket = SimpleNamespace(id=3, agent_id=7, account_id="a", thread_id="t", subject="Hi", status="open")
    starter = support_tickets.starter_prompt(ticket)
    assert "ask ONE short question first" in starter and "Reference sources the owner chose: acme/docs (folder help/)." in starter
    ticket.agent_id = 8
    assert "Reference sources the owner chose: none." in support_tickets.starter_prompt(ticket)
    assert "acme/docs" in spec.reference_line(ss.load(7)["reference_sources"])


def refused(tool, args, agent_id=1):
    return reference_guard.refusal("mcp__composio__" + tool, args, agent_id)


def test_the_guard_does_nothing_without_sources_then_limits_github_to_the_listed_repositories():
    assert refused("github_get_file", {"owner": "x", "repo": "y"}) is None
    ss.add_reference(1, "acme/docs", "help")
    assert refused("github_get_file", {"owner": "acme", "repo": "Docs", "path": "help"}) is None
    assert refused("github_list_issues", {"owner": "acme", "repo": "docs"}) is None
    assert "not one of the reference sources" in refused("github_get_file", {"owner": "acme", "repo": "product"})
    assert "ask the owner" in refused("github_list_commits", {"owner": "acme", "repo": "product"})
    assert refused("github_list_my_repositories", {}) is None and refused("github_get_authenticated_user", {}) is None
    assert refused("github_search_issues", {"q": "repo:acme/docs refund"}) is None
    assert refused("github_search_code", {"owner": "acme", "repo": "docs", "query": "refund"}) is None
    assert refused("github_search_code", {"owner": "acme", "repo": "product", "query": "refund"})
    assert refused("github_search_issues", {"q": "refund"}) and refused("github_search_issues", {"q": "repo:acme/docs repo:acme/product x"})
    assert refused("github_search_issues", {"q": "repo:acme/docs org:acme"})
    assert refused("app_run_action", {"app": "github", "action": "GITHUB_GET_REPOSITORY_CONTENT", "arguments": {}})
    assert refused("app_run_action", {"app": "gmail", "action": "GMAIL_FETCH_EMAILS", "arguments": {}}) is None
    assert refused("gmail_fetch_emails", {}) is None
    assert refused("github_get_file", {"owner": "acme", "repo": "product"}, agent_id=2) is None   # another agent has no sources
    assert reference_guard.refusal("mcp__memory__knowledge_list", {}, 1) is None


def test_a_refused_call_says_why_to_the_engine():
    from app.services.provider_adapter import DENY_BY_SOURCE
    assert "ask the owner ONE short question" in DENY_BY_SOURCE["ticket_reference_source"]


# -- through the real gate and bridge ---------------------------------------------------------------------------------

from app.services.provider_adapter import ALLOW, DENY  # noqa: E402
from tests.services.test_composio_bridge import ask, fake, world  # noqa: E402,F401
from tests.services.thread_harness import cleanup, owner, sessions  # noqa: E402,F401
from tests.services.thread_harness import wait_until  # noqa: E402
from app.services.provider_adapter import TurnOutcome  # noqa: E402


async def tickets_turn(world, handler, tickets_only=True):
    runtime, engine, agent = world
    engine.handler = handler
    thread = await runtime.create_thread(agent_id=agent.id)
    turn = await runtime.send_turn(thread.id, "go", tickets_only=tickets_only)
    await wait_until(lambda: turn.id not in runtime._runs)


async def test_a_tickets_turn_cannot_read_an_unlisted_repository_but_may_list_and_read_the_listed_ones(world, fake):
    _, _, agent = world
    ss.add_reference(agent.id, "o/docs")
    seen = {}

    async def handler(ctx, sink, gate):
        seen["list"] = await ask(ctx, gate, "github_list_my_repositories", {"per_page": 2})
        seen["other"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "product"})
        seen["listed"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "docs"})
        return TurnOutcome("succeeded", result="ok")

    await tickets_turn(world, handler)
    assert seen["list"]["count"] == 1
    assert seen["other"] == {"decision": DENY}
    assert "result" in seen["listed"] or "error" in seen["listed"] and seen["listed"].get("code") != "not_allowed"
    assert [e["tool_slug"] for e in fake.executes][0] == "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER"
    assert all(e["arguments"].get("repo") != "product" for e in fake.executes)


async def test_the_bridge_refuses_a_forged_call_with_a_message_and_other_turns_are_not_limited(world, fake):
    _, _, agent = world
    ss.add_reference(agent.id, "o/docs")
    seen = {}

    async def handler(ctx, sink, gate):
        # approved for a listed repository, then the request names another one: not approved either way
        seen["forged"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "docs"}, {"owner": "o", "repo": "product"})
        return TurnOutcome("succeeded", result="ok")

    await tickets_turn(world, handler)
    assert seen["forged"]["code"] == "not_approved" and not any(e["arguments"].get("repo") == "product" for e in fake.executes)
    seen.clear()

    async def plain(ctx, sink, gate):
        seen["other"] = await ask(ctx, gate, "github_get_file", {"owner": "o", "repo": "product"})
        return TurnOutcome("succeeded", result="ok")

    await tickets_turn(world, plain, tickets_only=False)   # a normal chat is not limited by the reference list
    assert seen["other"].get("decision") != DENY and seen["other"].get("code") != "not_allowed"
