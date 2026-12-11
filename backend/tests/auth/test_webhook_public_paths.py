"""GitHub-addressed routine webhooks must reach the route, which checks the signature itself."""

import pytest

from app.auth.policy import is_public


@pytest.mark.parametrize(
    "path",
    [
        "/hooks/12",
        "/hooks/12/github",
        "/hooks/t/" + "a" * 32 + "/12",
        "/hooks/t/" + "a" * 32 + "/12/github",
    ],
)
def test_routine_webhook_paths_are_public_for_post(path):
    assert is_public("POST", path)


@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/hooks/12/github"),
        ("POST", "/hooks/12/github/extra"),
        ("POST", "/hooks/abc/github"),
        ("POST", "/hooks/t/nothex/12/github"),
        ("POST", "/hooks/t/" + "a" * 32 + "/x/github"),
    ],
)
def test_other_hook_shaped_paths_stay_private(method, path):
    assert not is_public(method, path)
