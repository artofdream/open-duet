"""workflow_draft: a reviewable draft from one finished turn's events. Pure; nothing is saved or run."""

from types import SimpleNamespace as NS

from app.services import workflow_draft as wd

SECRET = "sk-" + "c" * 40
WS = "C:\\Users\\me\\work\\space"


def ev(seq, type_, data, turn=1):
    return NS(seq=seq, type=type_, data=data, turn_id=turn)


def calls(*items):
    """(name, input, output, ok) -> started/completed events."""
    out, seq = [], 0
    for i, (name, value, output, ok) in enumerate(items):
        seq += 1
        out.append(ev(seq, "tool.started", {"call_id": f"c{i}", "name": name, "summary": name, "input": value}))
        if output is not None:
            seq += 1
            out.append(ev(seq, "tool.completed", {"call_id": f"c{i}", "ok": ok, "output": output, "truncated": False}))
    out.append(ev(seq + 1, "turn.completed", {}))
    return out


def draft(events, **kw):
    kw.setdefault("workspaces", [WS])
    return wd.build_draft(events, turn=NS(id=1, result="Report saved.", prompt_text="make the report"),
                          thread=NS(id=7, provider="claude"), host_os="win32", **kw)


def test_failed_read_only_and_native_steps_are_left_out_and_counted():
    d = draft(calls(
        ("Bash", {"command": "git status"}, "clean", True),
        ("Bash", {"command": "make build"}, "boom", False),
        ("Bash", {"command": "make build"}, "ok", True),
        ("mcp__computer__native_click", {"label": "Save"}, None, True),
    ))
    assert [s["input"]["command"] for s in d["steps"]] == ["make build"]
    assert d["left_out"] == {"read_only": 1, "failed": 1, "native_desktop_not_recorded": 1}
    assert d["quality"] == "exact" and d["quality_label"] == "Repeats exactly (1 step)"


def test_a_clipped_input_cannot_repeat_exactly():
    long = "echo " + "x" * (wd.DRAFT_INPUT_CHARS + 50)
    step = draft(calls(("Bash", {"command": long}, "ok", True)))["steps"][0]
    assert (step["replay"], step["replay_reason"]) == ("ai", "input_too_long")


def test_a_step_with_a_secret_removed_is_handed_to_the_agent_and_never_shows_it():
    d = draft(calls(("Bash", {"command": f"deploy --token {SECRET}"}, "ok", True)))
    step = d["steps"][0]
    assert (step["replay"], step["replay_reason"]) == ("ai", "secret_removed")
    assert SECRET not in repr(d) and any("secret" in w for w in d["warnings"])
    assert d["quality"] == "partial" and d["quality_label"] == "1 of 1 step handed to the agent"


def test_the_workspace_folder_becomes_a_placeholder_in_either_slash_style():
    d = draft(calls(
        ("Write", {"file_path": WS + "\\out\\a.md", "content": "hi"}, "ok", True),
        ("Write", {"file_path": "C:/Users/me/work/space/b.md", "content": "hi"}, "ok", True),
        ("Write", {"file_path": WS + "-other\\c.md", "content": "hi"}, "ok", True),
    ))
    paths = [s["input"]["file_path"] for s in d["steps"]]
    assert paths[0].startswith(wd.WORKSPACE_TOKEN) and paths[1].startswith(wd.WORKSPACE_TOKEN)
    assert paths[2].startswith(WS)  # a sibling folder with the same prefix is not the workspace


def test_a_codex_file_write_without_content_is_an_ai_step_and_provenance_is_recorded():
    d = draft(calls(("apply_patch", {"path": "a.py", "kind": "add"}, "ok", True),
                    ("Bash", {"command": "Get-Content x; Set-Content y z"}, "ok", True)))
    assert d["steps"][0]["replay"] == "ai"
    assert (d["provider"], d["host_os"], d["dialects"]) == ("claude", "win32", ["powershell"])
    assert d["quality_label"] == "1 of 2 steps handed to the agent"


def test_review_steps_start_unchecked_and_outcome_and_request_are_redacted():
    ev_ = calls(("mcp__composio__SLACK_SEND", {"text": "hi"}, "ok", True))
    d = wd.build_draft(ev_, turn=NS(id=1, result=f"done {SECRET}", prompt_text=f"use {SECRET}"),
                       thread=NS(id=7, provider="claude"), workspaces=[WS], host_os="linux")
    assert [(s["replay"], s["included"]) for s in d["steps"]] == [("review", False)]
    assert SECRET not in repr(d) and d["inputs"] == []


def test_a_turn_with_nothing_repeatable_is_empty():
    d = draft(calls(("Bash", {"command": "ls"}, "a", True)))
    assert d["steps"] == [] and d["quality"] == "empty"


def test_the_step_summary_shows_the_workspace_placeholder_too_and_inputs_are_offered_from_the_request():
    ev_ = calls(("Bash", {"command": f"cd {WS}\\out && cp notes.md b.md"}, "ok", True))
    ev_[0].data["summary"] = f"cd {WS}\\out && cp notes.md b.md"
    d = wd.build_draft(ev_, turn=NS(id=1, result="ok", prompt_text="copy notes.md to b.md"),
                       thread=NS(id=7, provider="claude"), workspaces=[WS], host_os="win32")
    assert d["steps"][0]["summary"].startswith("cd " + wd.WORKSPACE_TOKEN)
    assert [(i["example"], i["steps"]) for i in d["inputs"]] == [("notes.md", [0]), ("b.md", [0])]


def with_approval(status):
    events = calls(("Bash", {"command": "make build"}, "ok", True))
    events.insert(1, ev(2, "approval.requested", {"approval_id": "a1", "tool": "Bash", "input": {"command": "make build"}}))
    events.insert(2, ev(3, "approval.resolved", {"approval_id": "a1", "status": status}))
    return events


def test_an_approved_step_gives_no_warning_but_a_denied_or_expired_one_does():
    # "allowed" is the word the approval broker stores when a person (or a saved rule) says yes.
    assert not any("approved" in w for w in draft(with_approval("allowed"))["warnings"])
    for status in ("denied", "expired", "cancelled"):
        assert any("not approved" in w for w in draft(with_approval(status))["warnings"]), status
