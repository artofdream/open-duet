"""The reference repository copy (services/reference_repo.py). No network: GitHub and the download are faked."""
import io
import tarfile
from types import SimpleNamespace

import pytest

from app.services import agent_memory, memory_bridge, reference_guard, reference_repo, support_settings

SHA_1, SHA_2 = "a" * 40, "b" * 40


def tarball(files: dict[str, bytes], link: str | None = None) -> bytes:
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        for name, body in files.items():
            info = tarfile.TarInfo(f"acme-shop-abc/{name}")
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
        if link:
            info = tarfile.TarInfo(f"acme-shop-abc/{link}")
            info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
            tar.addfile(info)
    return out.getvalue()


@pytest.fixture
def github(monkeypatch, tmp_path):
    state = SimpleNamespace(sha=SHA_1, files={"src/refunds.py": b"REFUND_DAYS = 14\n"}, downloads=0, down=False, link=None)
    monkeypatch.setattr(agent_memory, "agent_home", lambda agent_id: tmp_path / str(agent_id))
    monkeypatch.setattr(support_settings, "load", lambda agent_id: {"reference_sources": [{"kind": "github", "repo": "acme/shop"}]})

    async def ask(db, owner_id, accounts, slug, arguments):
        if state.down:
            raise reference_repo.ReferenceError_("GitHub could not be read.")
        if slug == "GITHUB_LIST_COMMITS":
            return {"commits": [{"sha": state.sha, "commit": {"tree": {"sha": "c" * 40}}}]}
        return {"url": "https://codeload.github.com/acme/shop/legacy.tar.gz/" + arguments["ref"]}

    async def download(url, target):
        state.downloads += 1
        target.write(tarball(state.files, state.link))

    monkeypatch.setattr(reference_repo, "_github", ask)
    monkeypatch.setattr(reference_repo, "_download", download)
    reference_repo._checked.clear()
    return state


def agent(level="read"):
    return SimpleNamespace(id=1, connector_scopes={"github": level} if level else {}, connector_account_scopes={"github": ["acct"]})


async def search(query, who=None, repo="acme/shop"):
    return await reference_repo.call(None, "owner", who or agent(), {"repo": repo, "query": query}, search=True)


async def read(path=""):
    return await reference_repo.call(None, "owner", agent(), {"repo": "acme/shop", "path": path}, search=False)


async def test_search_and_read_the_copy(github):
    found = await search("refund_days")
    assert found["matches"] == ["src/refunds.py:1: REFUND_DAYS = 14"] and found["commit"] == SHA_1[:12]
    assert (await read())["entries"] == ["src/"]
    assert (await read("src/refunds.py"))["text"] == "1: REFUND_DAYS = 14"
    assert "error" in await read("../secrets")
    assert github.downloads == 1


async def test_secret_files_links_and_binaries_are_left_out(github):
    github.files = {".env": b"X=needle\n", "config/.env.production": b"needle\n", "server.pem": b"needle\n",
                    "credentials.json": b"needle\n", "node_modules/a/x.js": b"needle\n", "logo.png": b"\0needle",
                    "a.py": b"needle = 'sk-ant-api03-" + b"A" * 90 + b"'\n"}
    github.link = "passwd"
    found = await search("needle")
    assert [line.split(":")[0] for line in found["matches"]] == ["a.py"]
    assert "AAAAAAAAAA" not in found["matches"][0]
    assert (await read())["entries"] == ["a.py"]


async def test_a_new_commit_is_picked_up(github):
    await search("REFUND_DAYS")
    github.sha, github.files = SHA_2, {"src/refunds.py": b"REFUND_DAYS = 30\n"}
    assert "14" in (await search("REFUND_DAYS"))["matches"][0]   # not asked again within CHECK_SECONDS
    reference_repo._checked.clear()
    found = await search("REFUND_DAYS")
    assert "30" in found["matches"][0] and found["commit"] == SHA_2[:12] and github.downloads == 2
    reference_repo._checked.clear()
    await search("REFUND_DAYS")
    assert github.downloads == 2   # unchanged commit: nothing downloaded


async def test_an_old_copy_says_it_may_be_out_of_date(github):
    await search("REFUND_DAYS")
    github.down = True
    reference_repo._checked.clear()
    found = await search("REFUND_DAYS")
    assert found["matches"] and "out of date" in found["stale"]


async def test_no_copy_points_back_to_github_search(github):
    github.down = True
    assert "github_search_code" in (await search("x"))["error"]


async def test_only_chosen_sources_with_github_access(github):
    assert (await search("x", repo="acme/other"))["code"] == "not_allowed"
    await search("REFUND_DAYS")
    assert (await search("REFUND_DAYS", who=agent(None)))["code"] == "not_allowed"   # a kept copy is no way round a removed grant


def test_download_hosts():
    assert reference_repo._allowed_url("https://codeload.github.com/a/b")
    for url in ("http://codeload.github.com/a", "https://evil.example/a", "https://169.254.169.254/", "https://composio.dev.evil.example/"):
        assert not reference_repo._allowed_url(url)


def test_the_suggested_reply_run_may_use_the_copy():
    for tool in ("mcp__memory__support_reference_search", "mcp__memory__support_reference_read"):
        assert reference_guard.suggest_refusal(tool, {}, 1) is None


def test_only_the_reference_tools_take_a_repository_or_path():
    raw = {"repo": "acme/shop", "path": "src"}
    assert memory_bridge.is_memory_call(server="memory", tool="support_reference_read", raw=raw)
    assert memory_bridge.is_memory_call(title="support_reference_read (memory MCP Server)", raw=raw)
    assert not memory_bridge.is_memory_call(server="memory", tool="knowledge_read", raw={"path": "/etc"})
    assert not memory_bridge.is_memory_call(title="knowledge_read (memory MCP Server)", raw={"path": "/etc"})
