"""Tests for the Chrome extension `chrome-v1` wire contract (BL-184 step 6.1)."""

import pytest
from pydantic import ValidationError

from app.chrome.contract import (
    CHROME_CONTRACT_VERSION,
    MAX_PRESENCE_TABS,
    ChromeCommand,
    CommandResultPayload,
    PresencePayload,
    PresenceTab,
    sanitize_tab_url,
)


def test_contract_version_is_v1():
    assert CHROME_CONTRACT_VERSION == "chrome-v1"


@pytest.mark.parametrize(
    "raw,expected",
    [
        ("https://example.com/path?token=1#frag", "https://example.com/path"),
        ("https://user:secret@example.com:8443/a/b?k=v", "https://example.com:8443/a/b"),
        ("http://localhost:3000/chat#top", "http://localhost:3000/chat"),
    ],
)
def test_presence_strips_query_fragment_and_credentials(raw, expected):
    assert sanitize_tab_url(raw, strip_query=True) == expected
    tab = PresenceTab(id=1, url=raw, title="Example", active=True)
    assert tab.url == expected


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "javascript:alert(1)",
        "data:text/html,<h1>hi</h1>",
        "file:///etc/passwd",
        "chrome://settings",
        "ftp://example.com/file",
        "https://",
        "https://example.com/" + ("a" * 2050),
    ],
)
def test_non_http_and_oversized_urls_are_rejected(bad_url):
    with pytest.raises((ValueError, ValidationError)):
        PresenceTab(id=1, url=bad_url, title="Bad")
    with pytest.raises((ValueError, ValidationError)):
        ChromeCommand(id="c1", kind="open", url=bad_url)


def test_presence_rejects_extra_keys_and_over_fifty_tabs():
    with pytest.raises(ValidationError):
        PresencePayload(sharing=True, tabs=[], extra_field=1)
    tabs = [PresenceTab(id=i + 1, url=f"https://site.test/{i}", title="t") for i in range(MAX_PRESENCE_TABS + 1)]
    with pytest.raises(ValidationError):
        PresencePayload(sharing=True, tabs=tabs)


def test_command_rejects_unknown_kinds_and_bad_targets():
    with pytest.raises(ValidationError):
        ChromeCommand(id="c1", kind="eval_js")
    with pytest.raises(ValidationError):
        ChromeCommand(id="c2", kind="click", target={"x": 10})  # missing y
    with pytest.raises(ValidationError):
        ChromeCommand(id="c3", kind="click", target={})
    cmd = ChromeCommand(id="c4", kind="click", tab_id=5, target={"ref": "e12"}, snapshot=True)
    assert cmd.kind == "click" and cmd.snapshot is True


def test_result_requires_consistent_fields_and_bounds():
    with pytest.raises(ValidationError):
        CommandResultPayload(id="r1", ok=True)
    with pytest.raises(ValidationError):
        CommandResultPayload(id="r2", ok=False)
    ok = CommandResultPayload(id="r3", ok=True, result={"text": "Hello", "tab": {"id": 2, "url": "https://x.test/p?secret=9", "title": "X"}})
    assert ok.result.tab.url == "https://x.test/p"
