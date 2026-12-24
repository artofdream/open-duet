"""The run trace: tool calls joined to results and approvals, read-only.

Events are plain objects shaped like the stored ones (seq, type, turn_id, data); no database is
needed because the trace is a pure function of the events."""

from types import SimpleNamespace

from app.services import run_trace as rt

SECRET = "sk-" + "a" * 40


def ev(seq, type_, data, turn=1):
    return SimpleNamespace(seq=seq, type=type_, turn_id=turn, data=data)


def call(seq, name, input_, output="done", ok=True, turn=1, cid=None, truncated=False):
    cid = cid or f"c{seq}"
    return [
        ev(seq, "tool.started", {"call_id": cid, "name": name, "summary": name, "input": input_}, turn),
        ev(seq + 1, "tool.completed", {"call_id": cid, "ok": ok, "output": output, "truncated": truncated}, turn),
    ]


def end(seq, turn=1):
    return ev(seq, "turn.completed", {"status": "succeeded"}, turn)


# -- kinds and hints ---------------------------------------------------------------------------


def test_a_claude_write_with_content_is_exact_and_a_codex_patch_without_content_is_an_ai_step():
    claude = rt.build_trace([*call(1, "Write", {"file_path": "a.md", "content": "hi"}), end(3)])
    codex = rt.build_trace([*call(1, "apply_patch", {"changes": [{"path": "a.md", "kind": "add"}]}), end(3)])
    assert claude["steps"][0]["replay"] == "exact"
    assert codex["steps"][0]["kind"] == "file_write"
    assert (codex["steps"][0]["replay"], codex["steps"][0]["replay_reason"]) == ("ai", "file_content_not_recorded")


def test_shell_dialect_is_read_from_the_call_and_the_interpreter_wrapper_is_removed():
    wrapped = {"command": '"C:\\\\Windows\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'Set-Content -LiteralPath a.txt -Value hi\''}
    assert rt.dialect_of(wrapped) == "powershell"
    assert rt.command_of(wrapped) == "Set-Content -LiteralPath a.txt -Value hi"
    plain = {"command": "git init"}
    assert rt.dialect_of(plain) == "posix" and rt.command_of(plain) == "git init"
    assert rt.dialect_of({"file_path": "x"}) is None


def test_read_only_commands_are_noise_and_anything_that_writes_is_not():
    for command in ("git log --oneline", "git status --short; ls", "Get-Content -LiteralPath a.txt", "cat a | head -3", "rg --files"):
        assert rt.read_only(command), command
    for command in ("cat a > b", "git commit -m x", "git init", "find . -name x -delete", "rm a", "echo hi", "ls; rm a", ""):
        assert not rt.read_only(command), command
    trace = rt.build_trace([*call(1, "Bash", {"command": "git log --oneline"}), *call(3, "Bash", {"command": "git init"}), end(5)])
    assert [s["replay"] for s in trace["steps"]] == ["skip", "exact"]
    assert trace["steps"][0]["replay_reason"] == "read_only"
    assert trace["steps"][1]["dialect"] == "posix"


def test_kinds_for_the_tool_families():
    assert rt.kind_of("mcp__computer__exec") == "shell"
    assert rt.kind_of("mcp__computer__write_file") == "file_write"
    assert rt.kind_of("mcp__computer__screenshot") == "screen"
    assert rt.kind_of("mcp__computer__native_click") == "native"
    assert rt.kind_of("mcp__composio__GMAIL_FETCH_EMAILS") == "app"
    assert rt.kind_of("mcp__team__delegate") == "team"
    assert rt.kind_of("WebFetch") == "web"
    assert rt.kind_of("Whatever") == "other"
    assert rt.kind_of(None) == "other"


def test_native_screen_browser_web_and_unknown_tools_get_the_right_hint():
    trace = rt.build_trace([
        *call(1, "mcp__computer__native_click", {"x": "[redacted]"}),
        *call(3, "mcp__computer__click", {"x": 4, "y": 5}),
        *call(5, "mcp__browser__click", {"ref": "e12"}),
        *call(7, "WebFetch", {"url": "https://example.com"}),
        *call(9, "Mystery", {}),
        end(11),
    ])
    assert [(s["replay"], s["replay_reason"]) for s in trace["steps"]] == [
        ("unrecorded", "native_desktop_not_recorded"),
        ("ai", "screen_not_recorded"),
        ("ai", "browser_targets_change"),
        ("ai", "web_content_changes"),
        ("review", "needs_review"),
    ]
    assert trace["counts"] == {"steps": 5, "unrecorded": 1, "ai": 3, "review": 1}


# -- status ------------------------------------------------------------------------------------


def test_failed_call_is_skipped_and_a_call_with_no_completion_in_a_finished_turn_may_have_run():
    events = [
        *call(1, "Bash", {"command": "git add ."}, ok=False),
        ev(3, "tool.started", {"call_id": "lost", "name": "Bash", "summary": "x", "input": {"command": "git commit"}}),
        end(4),
    ]
    steps = rt.build_trace(events)["steps"]
    assert (steps[0]["status"], steps[0]["replay"], steps[0]["replay_reason"]) == ("failed", "skip", "failed")
    assert (steps[1]["status"], steps[1]["replay"], steps[1]["replay_reason"]) == ("may_have_run", "skip", "may_have_run")
    assert steps[1]["output"] == ""


def test_a_failed_call_of_several_commands_is_not_dropped_because_its_first_part_may_have_run():
    # Seen in a real run: one call wrote notes.md and then ran `git status`, which failed (exit 128).
    written = "cd /work && cat > notes.md <<'EOF'\n- weather\nEOF\ngit status"
    events = [*call(1, "Bash", {"command": written}, output="Exit code 128\nfatal: not a git repository", ok=False),
              *call(3, "Bash", {"command": "make build"}, ok=False),
              *call(5, "Bash", {"command": "make a || make b"}, ok=False), end(7)]
    steps = rt.build_trace(events)["steps"]
    assert (steps[0]["status"], steps[0]["replay"], steps[0]["replay_reason"]) == ("failed", "review", "failed_after_running")
    assert (steps[1]["replay"], steps[1]["replay_reason"]) == ("skip", "failed")  # one command: nothing ran
    assert steps[2]["replay"] == "skip"  # `||` means the second was the fallback, not a first part that finished


def test_a_call_with_no_completion_in_a_turn_still_running_is_running_not_may_have_run():
    steps = rt.build_trace([ev(1, "tool.started", {"call_id": "x", "name": "Bash", "summary": "x", "input": {"command": "sleep 5"}})])["steps"]
    assert steps[0]["status"] == "running"


def test_calls_in_different_turns_are_judged_by_their_own_turn():
    events = [
        ev(1, "tool.started", {"call_id": "a", "name": "Bash", "summary": "x", "input": {"command": "make"}}, turn=1),
        end(2, turn=1),
        ev(3, "tool.started", {"call_id": "b", "name": "Bash", "summary": "x", "input": {"command": "make"}}, turn=2),
    ]
    steps = rt.build_trace(events)["steps"]
    assert [s["status"] for s in steps] == ["may_have_run", "running"]


# -- approvals ---------------------------------------------------------------------------------


def approval(seq, aid, tool, input_, turn=1):
    return ev(seq, "approval.requested", {"approval_id": aid, "tool": tool, "kind": "x", "summary": "x", "input": input_}, turn)


def test_an_approval_is_linked_to_the_call_with_the_same_tool_and_input():
    one, two = {"file_path": "a", "content": "1"}, {"file_path": "b", "content": "2"}
    events = [
        ev(1, "tool.started", {"call_id": "w1", "name": "Write", "summary": "a", "input": one}),
        approval(2, "A1", "Write", one),
        ev(3, "approval.resolved", {"approval_id": "A1", "status": "allowed"}),
        ev(4, "tool.completed", {"call_id": "w1", "ok": True, "output": "ok", "truncated": False}),
        ev(5, "tool.started", {"call_id": "w2", "name": "Write", "summary": "b", "input": two}),
        approval(6, "A2", "Write", two),
        ev(7, "approval.resolved", {"approval_id": "A2", "status": "denied"}),
        ev(8, "tool.completed", {"call_id": "w2", "ok": False, "output": "denied", "truncated": False}),
        end(9),
    ]
    trace = rt.build_trace(events)
    assert [s["approval"] for s in trace["steps"]] == ["allowed", "denied"]
    assert trace["unlinked_approvals"] == []


def test_a_pending_approval_and_an_approval_with_no_matching_call_are_reported_not_dropped():
    events = [
        ev(1, "tool.started", {"call_id": "w1", "name": "Write", "summary": "a", "input": {"file_path": "a"}}),
        approval(2, "A1", "Write", {"file_path": "a"}),
        approval(3, "A9", "Write", {"file_path": "never-started"}),
    ]
    trace = rt.build_trace(events)
    assert trace["steps"][0]["approval"] == "pending"
    assert trace["unlinked_approvals"] == [{"seq": 3, "turn_id": 1, "tool": "Write", "status": "pending"}]


def test_a_call_that_needed_no_approval_has_none_recorded():
    assert rt.build_trace([*call(1, "Bash", {"command": "date"}), end(3)])["steps"][0]["approval"] is None


# -- redaction, size, limits -------------------------------------------------------------------


def test_secrets_are_redacted_in_input_output_and_summary():
    events = [
        ev(1, "tool.started", {"call_id": "c", "name": "Bash", "summary": f"curl -H 'x-api-key: {SECRET}'", "input": {"command": f"export KEY={SECRET}"}}),
        ev(2, "tool.completed", {"call_id": "c", "ok": True, "output": f"token {SECRET}", "truncated": False}),
        end(3),
    ]
    shown = str(rt.build_trace(events)["steps"][0])
    assert SECRET not in shown and "[redacted]" in shown


def test_a_secret_that_would_straddle_the_clip_is_redacted_before_clipping():
    padding = "a" * (rt.PREVIEW_CHARS - 20)
    long_output = padding + " " + SECRET + " tail"
    step = rt.build_trace([*call(1, "Bash", {"command": "make"}, output=long_output), end(3)])["steps"][0]
    assert SECRET[:12] not in step["output"] and "sk-aaaa" not in str(step)
    assert step["output_chars"] < len(long_output)  # measured after redaction, original secret never counted


def test_long_values_are_clipped_to_a_preview_with_their_length_kept():
    big = "x" * 5_000
    step = rt.build_trace([*call(1, "Write", {"file_path": "a", "content": big}, output=big), end(3)])["steps"][0]
    assert len(step["output"]) == rt.PREVIEW_CHARS and step["output_chars"] == 5_000
    assert isinstance(step["input"], str) and len(step["input"]) == rt.PREVIEW_CHARS and step["input_chars"] > 5_000


def test_a_cut_output_is_flagged_and_the_step_count_is_limited():
    assert rt.build_trace([*call(1, "Bash", {"command": "make"}, truncated=True), end(3)])["steps"][0]["output_truncated"] is True
    events = [e for i in range(5) for e in call(1 + 2 * i, "Bash", {"command": f"make {i}"}, cid=f"k{i}")]
    trace = rt.build_trace(events, max_steps=3)
    assert len(trace["steps"]) == 3 and trace["truncated"] is True
    assert rt.build_trace(events)["truncated"] is False


def test_events_out_of_order_are_read_in_seq_order_and_unrelated_events_are_ignored():
    events = [end(5), *reversed(call(2, "Write", {"file_path": "a", "content": "x"})), ev(1, "assistant.message", {"text": "hi"})]
    steps = rt.build_trace(events)["steps"]
    assert len(steps) == 1 and steps[0]["status"] == "ok" and steps[0]["seq"] == 2


def test_the_caller_can_say_a_turn_is_finished_when_it_stored_no_terminal_event():
    started = [ev(1, "tool.started", {"call_id": "x", "name": "Bash", "summary": "x", "input": {"command": "make"}}, turn=7)]
    assert rt.build_trace(started)["steps"][0]["status"] == "running"
    assert rt.build_trace(started, finished_turns={7})["steps"][0]["status"] == "may_have_run"
