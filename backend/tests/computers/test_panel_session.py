"""Regression coverage for the desktop Browser workspace."""

import asyncio
import json
import os

import pytest

from app.computers import grants, local_browser as local, local_browser_viewer as live, screen
from app.computers.local_browser_server import LocalServer


class Viewer:
    def __init__(self):
        self.input = asyncio.Queue()
        self.events = asyncio.Queue()

    async def send_text(self, text):
        await self.events.put(json.loads(text))

    async def send_bytes(self, frame):
        assert frame.startswith(b"\xff\xd8")
        await self.events.put({"t": "frame"})
        await self.input.put('{"t":"ack"}')

    async def receive_text(self):
        return await self.input.get()

    async def close(self, code):
        await self.events.put({"t": "close", "code": code})

    async def wait(self, kind, **expected):
        async with asyncio.timeout(8):
            while True:
                event = await self.events.get()
                assert event["t"] not in ("close", "refused"), event
                if event["t"] == kind and expected.items() <= event.items():
                    return event


async def exercise_relay(port, folder):
    async def valid():
        return True

    for attempt in range(2):
        viewer = Viewer()
        task = asyncio.create_task(live.serve(viewer, port, valid, download_dir=folder / "downloads"))
        try:
            await viewer.wait("frame")
            await viewer.input.put('{"t":"resize","width":480,"height":660}')
            await viewer.wait("viewport", zoom=1)
            if attempt == 0:
                for preset, (width, height) in live.VIEWPORT_PRESETS.items():
                    await viewer.input.put(json.dumps({"t": "viewport", "setting": {"mode": "preset", "preset": preset}}))
                    await viewer.wait("size", w=width, h=height)
                    await viewer.wait("viewport", setting={"mode": "preset", "preset": preset})
                for factor in (1.25, 0.8, 1):
                    await viewer.input.put(json.dumps({"t": "zoom", "factor": factor}))
                    await viewer.wait("viewport", zoom=factor)
                await viewer.input.put('{"t":"tab","action":"new"}')
                assert len((await viewer.wait("tabs"))["tabs"]) == 2
                await viewer.wait("viewport", setting={"mode": "preset", "preset": "phone"})
                await viewer.wait("frame")
            else:
                await check_page_controls(viewer, port, folder)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)


async def check_page_controls(viewer, port, folder):
    from playwright.async_api import async_playwright

    async with async_playwright() as playwright:
        browser = await playwright.chromium.connect_over_cdp(f"http://127.0.0.1:{port}", no_defaults=True)
        # Headless Chrome reports every tab as visible: the streamed one is the tab at the panel's 480px width.
        pages = [p for p in browser.contexts[0].pages if await p.evaluate("innerWidth") == 480]
        assert len(pages) == 1
        page = pages[0]
        await page.set_content("""
          <input id="field"><input type="file" id="file">
          <button onclick="alert('Test')">Dialog</button>
          <a download="example.txt" href="data:text/plain,example">Download</a>
        """)

        async def click(selector):
            box = await page.locator(selector).bounding_box(timeout=3000)
            for action in ("down", "up"):
                await viewer.input.put(json.dumps({
                    "t": "mouse", "a": action, "x": box["x"] + 5, "y": box["y"] + 5, "b": "left",
                }))

        await click("#field")
        await viewer.input.put('{"t":"text","text":"sample"}')
        await viewer.input.put('{"t":"key","key":"!","a":"down"}')
        await page.wait_for_function("document.querySelector('#field').value === 'sample!'", timeout=3000)
        await click("#file")
        event = await viewer.wait("fileChooser")
        upload = folder / "uploads" / "sample.txt"
        upload.write_text("sample")
        await viewer.input.put(json.dumps({
            "t": "fileChooserFiles", "backendNodeId": event["backendNodeId"], "files": [str(upload)],
        }))
        await page.wait_for_function("document.querySelector('#file').files.length === 1", timeout=3000)
        await click("a")
        download = await viewer.wait("download")
        assert (folder / "downloads" / download["guid"]).read_text() == "example"
        await click("button")
        await viewer.wait("dialog", message="Test")
        await viewer.input.put('{"t":"dialog","accept":true}')
        await viewer.wait("dialogClosed")
        await browser.close()


@pytest.mark.skipif(not os.getenv("TEST_BROWSER_PANEL"), reason="requires local Chrome")
def test_live_viewer_resizes_switches_and_reconnects(tmp_path, monkeypatch):
    monkeypatch.setattr(local.engine_processes, "records_dir", lambda: tmp_path / "records")
    folder = live.state_folder(tmp_path, 7)
    try:
        port = local.ensure_local_browser(tmp_path, 7)
        asyncio.run(exercise_relay(port, folder))
    finally:
        local.stop_local_browser(tmp_path, 7)


def test_clear_guest_keeps_persistent_profile(tmp_path, monkeypatch):
    folder = live.state_folder(tmp_path, 7)
    local._write_profile_mode(folder, "guest")
    for name in ("profile", "guest-profile"):
        (folder / name).mkdir()
        (folder / name / "saved").write_text("data")
    monkeypatch.setattr(local, "_kill_orphans_for_profile", lambda _: None)
    local.reset_local_browser_profile(tmp_path, 7)
    assert (folder / "profile" / "saved").is_file()
    assert not (folder / "guest-profile").exists()


def test_sharing_belongs_to_live_panel_only(tmp_path, monkeypatch):
    folder = live.state_folder(tmp_path, 7)
    folder.mkdir()
    monkeypatch.setattr(local._UI_GATE, "address", lambda: "localhost:8888")
    path = folder / local.UI_CDP_FILE
    record = {"pid": os.getpid(), "port": 12345, "proxy": "localhost:8888"}
    path.write_text(json.dumps(record))
    assert local.shared_panel_port(folder) is None
    assert local.share_browser(tmp_path, 7, True)["shared"]
    assert local.shared_panel_port(folder) == 12345
    assert not local.share_browser(tmp_path, 7, False)["shared"]
    local.share_browser(tmp_path, 7, True)
    path.write_text(json.dumps({**record, "port": 12346}))
    assert local.shared_panel_port(folder) is None


@pytest.mark.skipif(not os.getenv("TEST_BROWSER_PANEL"), reason="requires local Chrome")
def test_live_panel_handoff(tmp_path, monkeypatch):
    monkeypatch.setattr(local.engine_processes, "records_dir", lambda: tmp_path / "records")
    folder = live.state_folder(tmp_path, 7)
    agent = local.LocalBrowser(tmp_path / "profiles", "agent-7", state_dir=folder)
    request = {"name": "browser_tabs", "args": {"action": "list"}, "owner": "test", "epoch": 0}
    try:
        port = local.ensure_local_browser(tmp_path, 7)
        assert local.share_browser(tmp_path, 7, True)["shared"]
        server = LocalServer(tmp_path / "grants", folder, agent, "test")
        assert server.call("browser_tabs", request["args"])["isError"]
        assert not agent.running()
        grants.issue(server.grants_dir, "browser_tabs", request["args"])
        screen.write_state(folder / "control.json", {"until": 9999999999})
        assert server.call("browser_tabs", request["args"])["isError"]
        assert not agent.running()
        (folder / "control.json").unlink()
        grants.issue(server.grants_dir, "browser_tabs", request["args"])
        result = server.call("browser_tabs", request["args"])
        assert not result.get("isError"), result
        assert "about:blank" in result["content"][0]["text"]
        assert agent.port == port
        assert not (folder / local.CDP_FILE).exists()
        grants.issue(server.grants_dir, "browser_tabs", {"action": "new"})
        assert not server.call("browser_tabs", {"action": "new"}).get("isError")
        assert len(asyncio.run(live.list_pages(port))) == 2
        local.share_browser(tmp_path, 7, False)
        with pytest.raises(local.LocalBrowserError, match="access ended"):
            agent.request(request)
        assert live.ui_debug_port(folder) == port
    finally:
        agent.release()
        local.stop_local_browser(tmp_path, 7)
