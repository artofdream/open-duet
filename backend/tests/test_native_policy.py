"""Tests for native desktop tool policy, durable input sanitization, and app-launch summaries."""

import pytest

from app.computers import native, policy


@pytest.mark.parametrize(
    "tool",
    [
        "mcp__computer__native_get_desktop_state",
        "mcp__computer__native_get_window_state",
        "mcp__computer__native_get_accessibility_tree",
        "mcp__computer__native_list_apps",
        "mcp__computer__native_list_windows",
    ],
)
def test_native_reads_are_allowed_without_card(tool: str) -> None:
    assert policy.automatic(tool, "ask") == ("allowed", "native_screen_read")
    assert policy.automatic(tool, "plan") == ("allowed", "native_screen_read")


@pytest.mark.parametrize(
    "tool",
    [
        "mcp__computer__native_launch_app",
        "mcp__computer__native_bring_to_front",
        "mcp__computer__native_click",
        "mcp__computer__native_double_click",
        "mcp__computer__native_right_click",
        "mcp__computer__native_drag",
        "mcp__computer__native_type_text",
        "mcp__computer__native_press_key",
        "mcp__computer__native_hotkey",
        "mcp__computer__native_scroll",
    ],
)
def test_native_inputs_and_launch_app_always_gate_on_approval(tool: str) -> None:
    assert policy.automatic(tool, "plan") == ("denied", "plan_mode")
    for mode in ("ask", "accept_edits", "approve_for_me", "full_access", None):
        assert policy.automatic(tool, mode, screen_granted=True) is None


def test_durable_input_redacts_secrets_and_preserves_launch_app_target() -> None:
    sanitized = native.durable_input(
        "mcp__computer__native_launch_app",
        {"name": "Notepad", "urls": ["https://example.com"], "extra": "secret"},
    )
    assert sanitized == {
        "name": "Notepad",
        "urls": ["https://example.com"],
        "extra": "[redacted]",
    }

    typed = native.durable_input(
        "mcp__computer__native_type_text",
        {"pid": 42, "window_id": 9, "text": "hunter2", "element_token": "tok-1"},
    )
    assert typed == {
        "pid": 42,
        "window_id": 9,
        "text": "[redacted]",
        "element_token": "[redacted]",
    }


def test_summarize_native_action_uses_platform_neutral_wording() -> None:
    assert (
        native.summarize_native_action("mcp__computer__native_launch_app", {"name": "Calculator"})
        == "launch app Calculator on this computer"
    )
    assert (
        native.summarize_native_action("mcp__computer__native_click", {"x": 10, "y": 20})
        == "click on this computer"
    )


def test_launch_app_urls_follow_the_browser_egress_rules(tmp_path) -> None:
    from types import SimpleNamespace

    tool = "mcp__computer__native_launch_app"
    assert native.refused_native_urls(tool, {"name": "Chrome", "urls": ["https://example.com"]}) is None
    assert native.refused_native_urls(tool, {"name": "Chrome"}) is None
    for url in ("http://127.0.0.1:8000", "http://169.254.169.254/latest", "http://10.0.0.1", "http://[::1]/", "file:///etc/passwd", "http://u:p@example.com"):
        assert native.refused_native_urls(tool, {"urls": ["https://example.com", url]}), url
    assert native.refused_native_urls("mcp__computer__native_click", {"urls": ["http://127.0.0.1"]}) is None

    target = SimpleNamespace(grants_dir=tmp_path, provider="native")
    assert native.write_computer_permit(target, tool, {"urls": ["http://169.254.169.254/"]}, 1) is False
    assert list(tmp_path.iterdir()) == []  # no one-use grant was issued for a refused address


def test_launch_app_summary_names_every_url() -> None:
    summary = native.summarize_native_action(
        "mcp__computer__native_launch_app", {"name": "Chrome", "urls": ["https://a.example", "https://b.example"]}
    )
    assert "https://a.example" in summary and "https://b.example" in summary
    assert native.summarize_native_action("mcp__computer__native_launch_app", {"urls": ["https://a.example"]}) == "open https://a.example on this computer"
