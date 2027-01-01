"""Live view and take-over for the browser on this machine.

The page's own screencast (Chrome DevTools `Page.startScreencast`) is relayed to the person's browser as
JPEG frames over a WebSocket, and their pointer and keys are relayed back as `Input.*` events. It reuses the
desktop viewer's ticket, control and hold machinery (viewer.py, control.py): holding control writes
`control.json` in the browser's state folder, so the agent's calls refuse while the person drives and the
resource guard never ends a browser that is being watched (screen.held).

Limits: one frame in flight (Chrome is acknowledged only after the viewer acknowledged the last frame, and
not faster than MAX_FPS), frames over MAX_FRAME_BYTES are dropped, client messages are small and rate limited.
The only way to navigate from the viewer is a `nav` message, which runs the same URL check as the agent's
browser_open; links the person clicks go through the browser's egress gate like any other traffic.

A view-only session (a viewer that holds no control) streams frames and acknowledges them, and nothing else:
pointer, key, text and navigation messages are dropped, and a navigation attempt is answered with a plain refusal.

Wire format, client to server (JSON text): ack, mouse, wheel, key, text, nav. Server to client: a JSON text
`{"t": "size", "w", "h"}` whenever the frame size changes, then each frame as one binary JPEG message.
"""

import asyncio
import base64
import json
import os
import shutil
import time
from pathlib import Path
from typing import Awaitable, Callable

import httpx

from app.computers import local_browser_egress
from app.computers.local_browser import CDP_FILES

MAX_FPS = 8
MAX_FRAME_BYTES = 600_000
MAX_MESSAGE_BYTES = 4096
MAX_TEXT = 2000
MAX_INPUT_PER_SECOND = 80
MAX_TABS = 12
QUALITY = 55
FIRST_FRAME_SECONDS = 10
VIEW_ONLY_REFUSAL = "This view is watch-only. Take control to use the browser."
WIDTH, HEIGHT = 1280, 800

BUTTONS = {"left": "left", "middle": "middle", "right": "right"}
NAMED_KEYS = {
    "Enter": 13, "Backspace": 8, "Tab": 9, "Escape": 27, "Delete": 46, "Home": 36, "End": 35,
    "PageUp": 33, "PageDown": 34, "ArrowLeft": 37, "ArrowUp": 38, "ArrowRight": 39, "ArrowDown": 40,
    "Insert": 45, "F1": 112, "F2": 113, "F3": 114, "F4": 115, "F5": 116, "F6": 117,
    "F7": 118, "F8": 119, "F9": 120, "F10": 121, "F11": 122, "F12": 123,
}
MODIFIER_BITS = 15  # Alt 1, Ctrl 2, Meta 4, Shift 8
VIEWPORT_PRESETS = {
    "fullHd": (1920, 1080),
    "desktop": (1280, 800),
    "tablet": (820, 1180),
    "phone": (390, 844),
}


def fill_viewport(panel_w: int, panel_h: int) -> tuple[int, int]:
    """Use the actual panel size so text remains readable on narrow sidebars."""
    return max(100, min(3840, int(panel_w))), max(100, min(2160, int(panel_h)))


def state_folder(state_root: Path, agent_id: int) -> Path:
    return state_root / f"browser-{agent_id}"


UPLOAD_TTL_SECONDS = 3600  # an upload is only needed while the page's file chooser is open
DOWNLOAD_TTL_SECONDS = 24 * 3600
DOWNLOAD_MAX_BYTES = 1024 * 1024 * 1024


def _tree_bytes(path: Path) -> int:
    if path.is_file():
        return path.stat().st_size
    return sum(f.stat().st_size for f in path.rglob("*") if f.is_file())


def prune_folder(folder: Path, *, max_age: float, max_bytes: int | None = None, now: float | None = None) -> int:
    """Delete entries (files or token folders) older than `max_age` seconds, then the oldest ones while the
    folder is over `max_bytes`. Best effort: a file that cannot be removed is left. Returns how many went."""
    if not folder.is_dir():
        return 0
    now = time.time() if now is None else now
    entries = []
    for entry in folder.iterdir():
        try:
            entries.append((entry.stat().st_mtime, entry))
        except OSError:
            continue
    removed = 0

    def drop(entry: Path) -> bool:
        try:
            shutil.rmtree(entry) if entry.is_dir() and not entry.is_symlink() else entry.unlink()
            return True
        except OSError:
            return False

    keep = []
    for mtime, entry in sorted(entries, key=lambda item: item[0]):
        if now - mtime > max_age and drop(entry):
            removed += 1
        else:
            keep.append(entry)
    if max_bytes is not None:
        sizes = {}
        for entry in keep:
            try:
                sizes[entry] = _tree_bytes(entry)
            except OSError:
                sizes[entry] = 0
        total = sum(sizes.values())
        for entry in keep:  # oldest first
            if total <= max_bytes:
                break
            if drop(entry):
                total -= sizes[entry]
                removed += 1
    return removed


def _record_port(path: Path) -> int | None:
    try:
        record = json.loads(path.read_text())
        port, pid = int(record["port"]), int(record["pid"])
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if pid <= 0 or not 0 < port < 65536:
        return None
    if os.name == "nt":
        return port if windows_pid_alive(pid) else None
    try:
        os.kill(pid, 0)
    except PermissionError:
        pass
    except OSError:
        return None
    return port


def windows_pid_alive(pid: int) -> bool:
    if os.name == "nt":
        # Windows does not support the POSIX os.kill(pid, 0) existence check;
        # it raises WinError 87 even for a live process. Verify the recorded
        # Chrome process through the kernel instead, or the Browser viewer
        # treats every running instance as stale and gets stuck reconnecting.
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.GetExitCodeProcess.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        kernel32.GetExitCodeProcess.restype = wintypes.BOOL
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle.restype = wintypes.BOOL

        handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            return ctypes.get_last_error() == 5  # Access denied still means the PID exists.
        try:
            exit_code = wintypes.DWORD()
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(exit_code)) and exit_code.value == 259:
                return True
            return False
        finally:
            kernel32.CloseHandle(handle)
    return False


def debug_port(folder: Path) -> int | None:
    """The loopback port of this agent's running browser, or None when it is not running. The agent-tool
    browser wins over one the app started for the live view."""
    for name in CDP_FILES:
        port = _record_port(folder / name)
        if port is not None:
            return port
    return None


def ui_debug_port(folder: Path) -> int | None:
    """The persistent browser opened for the person's Browser workspace, if it is running."""
    return _record_port(folder / "cdp-ui.json")


def _page_ws(port: int, target_id: str) -> str | None:
    return f"ws://127.0.0.1:{port}/devtools/page/{target_id}" if target_id and target_id.isalnum() else None


def _target_id_from_ws(url: str) -> str | None:
    tail = url.rsplit("/devtools/page/", 1)[-1]
    return tail if "/devtools/page/" in url and tail.isalnum() else None


async def list_pages(port: int) -> list[dict[str, str]]:
    """Open page tabs on the agent's loopback DevTools port. Fails closed to an empty list."""
    try:
        async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
            reply = await client.get(f"http://127.0.0.1:{port}/json/list")
        items = reply.json()
    except (httpx.HTTPError, ValueError):
        return []
    if not isinstance(items, list):
        return []
    pages: list[dict[str, str]] = []
    for target in items:
        if not isinstance(target, dict) or target.get("type") != "page":
            continue
        identity = str(target.get("id", ""))
        if not identity.isalnum():
            continue
        pages.append({
            "id": identity,
            "title": str(target.get("title") or "")[:200],
            "url": str(target.get("url") or "")[:2048],
        })
    return pages


async def activate_page(port: int, target_id: str) -> bool:
    if not target_id or not target_id.isalnum():
        return False
    try:
        async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
            reply = await client.get(f"http://127.0.0.1:{port}/json/activate/{target_id}")
        return reply.is_success
    except httpx.HTTPError:
        return False


async def create_page(port: int, url: str = "about:blank") -> str | None:
    pages = await list_pages(port)
    if len(pages) >= MAX_TABS:
        return None
    from urllib.parse import quote
    encoded = quote(url, safe=":/?&=#%+")
    try:
        async with httpx.AsyncClient(timeout=3, trust_env=False) as client:
            reply = await client.put(f"http://127.0.0.1:{port}/json/new?{encoded}")
            if reply.status_code == 405:
                reply = await client.get(f"http://127.0.0.1:{port}/json/new?{encoded}")
        target = reply.json() if reply.is_success else None
    except (httpx.HTTPError, ValueError):
        return None
    if not isinstance(target, dict):
        return None
    identity = str(target.get("id", ""))
    return identity if identity.isalnum() else None


async def close_page(port: int, target_id: str) -> bool:
    if not target_id or not target_id.isalnum():
        return False
    try:
        async with httpx.AsyncClient(timeout=2, trust_env=False) as client:
            reply = await client.get(f"http://127.0.0.1:{port}/json/close/{target_id}")
        return reply.is_success
    except httpx.HTTPError:
        return False


async def page_socket_url(port: int) -> str | None:
    """The DevTools WebSocket of the most recently used page. The host and port are fixed to loopback and
    the debug port: the address the browser reports is never followed."""
    async with httpx.AsyncClient(timeout=3, trust_env=False) as client:
        reply = await client.get(f"http://127.0.0.1:{port}/json/list")
    for target in reply.json():
        if target.get("type") == "page":
            identity = str(target.get("id", ""))
            if identity.isalnum():
                return f"ws://127.0.0.1:{port}/devtools/page/{identity}"
    return None


def translate(message: object, size: tuple[int, int], check_url: Callable[[str], str | None]) -> tuple[str, dict] | str | None:
    """One client message as a DevTools command (method, params), a plain refusal text, or None to ignore it.
    Pure: nothing here touches the browser."""
    if not isinstance(message, dict):
        return None
    kind = message.get("t")
    width, height = size
    if kind in ("mouse", "wheel"):
        x, y = message.get("x"), message.get("y")
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in (x, y)) or not (0 <= x <= width and 0 <= y <= height):
            return None
        x, y = round(x, 1), round(y, 1)
        if kind == "wheel":
            dx, dy = message.get("dx", 0), message.get("dy", 0)
            mods = message.get("mods", 0)
            if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in (dx, dy)):
                return None
            clamp = lambda v: max(-1200, min(1200, round(v)))  # noqa: E731
            params = {"type": "mouseWheel", "x": x, "y": y, "deltaX": clamp(dx), "deltaY": clamp(dy)}
            if isinstance(mods, int) and not isinstance(mods, bool) and 0 < mods <= MODIFIER_BITS:
                params["modifiers"] = mods
            return "Input.dispatchMouseEvent", params
        action, button = message.get("a"), BUTTONS.get(message.get("b", "left"))
        if action not in ("move", "down", "up") or button is None:
            return None
        params = {"type": {"move": "mouseMoved", "down": "mousePressed", "up": "mouseReleased"}[action], "x": x, "y": y}
        mods = message.get("mods", 0)
        if isinstance(mods, int) and not isinstance(mods, bool) and 0 < mods <= MODIFIER_BITS:
            params["modifiers"] = mods
        if action != "move":
            click_count = message.get("clickCount", 1)
            if isinstance(click_count, bool) or not isinstance(click_count, int) or not 1 <= click_count <= 3:
                click_count = 1
            params.update(button=button, clickCount=click_count)
            buttons = message.get("buttons")
            if isinstance(buttons, int) and not isinstance(buttons, bool) and 0 <= buttons <= 7:
                params["buttons"] = buttons
        elif isinstance(message.get("buttons"), int) and 0 <= message["buttons"] <= 7:
            params["buttons"] = message["buttons"]
            if message["buttons"]:
                params["button"] = button
        return "Input.dispatchMouseEvent", params
    if kind == "key":
        key, action, mods = message.get("key"), message.get("a"), message.get("mods", 0)
        if not isinstance(key, str) or action not in ("down", "up") or isinstance(mods, bool) or not isinstance(mods, int) or not 0 <= mods <= MODIFIER_BITS:
            return None
        if key in NAMED_KEYS:
            params = {"type": "rawKeyDown" if action == "down" else "keyUp", "key": key, "windowsVirtualKeyCode": NAMED_KEYS[key], "modifiers": mods}
            if key == "Enter" and action == "down":
                params.update(type="keyDown", text="\r")
            return "Input.dispatchKeyEvent", params
        if len(key) == 1 and key.isprintable():
            params = {"type": "keyDown" if action == "down" else "keyUp", "key": key, "modifiers": mods}
            if action == "down" and not mods & 6:  # no text for Ctrl or Meta combinations
                params["text"] = key
            elif mods & 6 and key.isascii() and key.isalnum():
                params["windowsVirtualKeyCode"] = ord(key.upper())
            return "Input.dispatchKeyEvent", params
        return None
    if kind == "text":
        text = message.get("text")
        if not isinstance(text, str) or not text or len(text) > MAX_TEXT or "\x00" in text:
            return None
        return "Input.insertText", {"text": text}
    if kind == "nav":
        url = message.get("url")
        if not isinstance(url, str) or not url or len(url) > 2048:
            return None
        return check_url(url) or ("Page.navigate", {"url": url})
    if kind == "reload":
        return "Page.reload", {}
    return None


class Bucket:
    """At most `rate` messages a second; the rest are dropped, not queued."""

    def __init__(self, rate: int, clock: Callable[[], float] = time.monotonic) -> None:
        self.rate, self.clock = rate, clock
        self.tokens, self.at = float(rate), clock()

    def take(self) -> bool:
        now = self.clock()
        self.tokens = min(self.rate, self.tokens + (now - self.at) * self.rate)
        self.at = now
        if self.tokens < 1:
            return False
        self.tokens -= 1
        return True


class Session:
    """One viewer's relay. `cdp` has `send(str)` and `recv() -> str`; `client` has `send_text`, `send_bytes`."""

    def __init__(self, cdp, client, check_url: Callable[[str], str | None] = local_browser_egress.check_url,
                 clock: Callable[[], float] = time.monotonic, sleep: Callable[[float], Awaitable] = asyncio.sleep,
                 view_only: bool = False, on_tabs: Callable[[], Awaitable[None]] | None = None,
                 on_tab: Callable[[dict], Awaitable[str | None]] | None = None,
                 download_dir: Path | None = None) -> None:
        self.cdp, self.client, self.check_url, self.clock, self.sleep = cdp, client, check_url, clock, sleep
        self.view_only = view_only
        self.on_tabs = on_tabs
        self.on_tab = on_tab
        self.download_dir = download_dir
        self.size = (WIDTH, HEIGHT)
        self.viewport_setting: dict = {"mode": "fill"}
        self.panel_size: tuple[int, int] | None = None
        self.zoom: float = 1.0
        self.next_id = 0
        self.waiting: int | None = None  # the screencast session id Chrome is waiting to have acknowledged
        self.last_sent = 0.0
        self.frames = 0
        self.dropped = 0
        self.bucket = Bucket(MAX_INPUT_PER_SECOND, clock)
        self.pending_requests: dict[int, str] = {}
        self.top_frame_id: str | None = None
        self.nav_state: dict = {"url": "", "title": "", "loading": False, "canGoBack": False, "canGoForward": False}
        self.downloads_by_guid: dict[str, str] = {}

    async def command(self, method: str, params: dict | None = None, tag: str | None = None) -> int:
        self.next_id += 1
        if tag:
            self.pending_requests[self.next_id] = tag
        await self.cdp.send(json.dumps({"id": self.next_id, "method": method, "params": params or {}}))
        return self.next_id

    async def request_nav_history(self) -> None:
        await self.command("Page.getNavigationHistory", tag="nav_history")

    async def _send_nav(self) -> None:
        await self.client.send_text(json.dumps({"t": "nav", **self.nav_state}))

    async def _send_viewport(self) -> None:
        await self.client.send_text(json.dumps({"t": "viewport", "setting": self.viewport_setting, "zoom": self.zoom}))

    async def apply_viewport(self) -> None:
        setting = self.viewport_setting
        if setting.get("mode") == "preset":
            preset = str(setting.get("preset") or "desktop")
            w, h = VIEWPORT_PRESETS.get(preset, (WIDTH, HEIGHT))
        elif self.panel_size is not None:
            w, h = fill_viewport(*self.panel_size)
        else:
            w, h = WIDTH, HEIGHT
        # Change the CSS viewport, not the pinch scale (which cannot zoom out
        # on desktop pages). The canvas maps clicks back to these CSS pixels.
        scale = max(self.zoom, w / 4096, h / 4096)
        w, h = round(w / scale), round(h / scale)
        await self.command("Emulation.setDeviceMetricsOverride", {
            "width": w,
            "height": h,
            "deviceScaleFactor": 1,
            "mobile": False,
        })
        if (w, h) != self.size:
            self.size = (w, h)
            await self.client.send_text(json.dumps({"t": "size", "w": w, "h": h}))
            await self.command("Page.stopScreencast")
            await self.command("Page.startScreencast", {"format": "jpeg", "quality": QUALITY, "maxWidth": w, "maxHeight": h, "everyNthFrame": 1})
        await self._send_viewport()

    async def start(self) -> None:
        await self.command("Page.enable")
        await self.command("Page.startScreencast", {"format": "jpeg", "quality": QUALITY, "maxWidth": self.size[0], "maxHeight": self.size[1], "everyNthFrame": 1})

    async def enable_extras(self) -> None:
        await self.command("Page.getFrameTree", tag="frame_tree")
        if not self.view_only:
            await self.command("Page.setInterceptFileChooserDialog", {"enabled": True})
            if self.download_dir is not None:
                self.download_dir.mkdir(parents=True, exist_ok=True)
                prune_folder(self.download_dir, max_age=DOWNLOAD_TTL_SECONDS, max_bytes=DOWNLOAD_MAX_BYTES)
                await self.command("Browser.setDownloadBehavior", {"behavior": "allowAndName", "downloadPath": str(self.download_dir), "eventsEnabled": True})

    async def stop(self) -> None:
        try:
            await self.command("Page.stopScreencast")
        except Exception:  # noqa: BLE001  (the page may already be gone)
            pass

    async def _on_history_reply(self, tag: str, result: dict) -> None:
        entries = result.get("entries")
        index = result.get("currentIndex")
        if not isinstance(entries, list) or not isinstance(index, int) or not (0 <= index < len(entries)):
            return
        if tag == "nav_history":
            entry = entries[index] if isinstance(entries[index], dict) else {}
            url = str(entry.get("url") or self.nav_state["url"] or "")
            title = str(entry.get("title") or self.nav_state["title"] or "")
            self.nav_state = {
                "url": url,
                "title": title,
                "loading": bool(self.nav_state["loading"]),
                "canGoBack": index > 0,
                "canGoForward": index + 1 < len(entries),
            }
            await self._send_nav()
            if self.on_tabs:
                await self.on_tabs()
            return
        delta = -1 if tag == "history_-1" else 1 if tag == "history_1" else 0
        target_index = index + delta
        if delta and 0 <= target_index < len(entries) and isinstance(entries[target_index], dict):
            entry_id = entries[target_index].get("id")
            if isinstance(entry_id, int):
                await self.command("Page.navigateToHistoryEntry", {"entryId": entry_id})

    async def on_chrome(self, raw: str) -> None:
        try:
            event = json.loads(raw)
        except ValueError:
            return
        if not isinstance(event, dict):
            return
        reply_id = event.get("id")
        if isinstance(reply_id, int):
            tag = self.pending_requests.pop(reply_id, None)
            if tag == "frame_tree" and isinstance(event.get("result"), dict):
                frame = (event["result"].get("frameTree") or {}).get("frame") or {}
                if isinstance(frame, dict) and isinstance(frame.get("id"), str):
                    self.top_frame_id = frame["id"]
                return
            if tag and isinstance(event.get("result"), dict):
                await self._on_history_reply(tag, event["result"])
            return
        method = event.get("method")
        params = event.get("params") or {}
        if method == "Page.frameStartedLoading":
            if self.top_frame_id is None or params.get("frameId") == self.top_frame_id:
                self.nav_state["loading"] = True
                await self._send_nav()
            return
        if method == "Page.frameStoppedLoading":
            if self.top_frame_id is None or params.get("frameId") == self.top_frame_id:
                if self.nav_state["loading"]:
                    self.nav_state["loading"] = False
                    await self._send_nav()
                await self.request_nav_history()
            return
        if method == "Page.navigatedWithinDocument":
            if self.top_frame_id is None or params.get("frameId") == self.top_frame_id:
                if isinstance(params.get("url"), str):
                    self.nav_state["url"] = params["url"]
                self.nav_state["loading"] = False
                await self._send_nav()
                await self.request_nav_history()
            return
        if method == "Page.loadEventFired":
            self.nav_state["loading"] = False
            await self._send_nav()
            await self.request_nav_history()
            return
        if method == "Page.frameNavigated":
            frame = params.get("frame") or {}
            if isinstance(frame, dict) and not frame.get("parentId"):
                self.top_frame_id = frame.get("id") if isinstance(frame.get("id"), str) else self.top_frame_id
                if isinstance(frame.get("url"), str):
                    self.nav_state["url"] = frame["url"]
                    await self._send_nav()
                await self.request_nav_history()
            return
        if method == "Page.javascriptDialogOpening":
            await self.client.send_text(json.dumps({
                "t": "dialog",
                "dialogType": str(params.get("type") or "alert"),
                "message": str(params.get("message") or ""),
                "defaultPrompt": str(params.get("defaultPrompt") or ""),
            }))
            return
        if method == "Page.javascriptDialogClosed":
            await self.client.send_text(json.dumps({"t": "dialogClosed"}))
            return
        if method == "Page.fileChooserOpened":
            backend_node_id = params.get("backendNodeId")
            mode = str(params.get("mode") or "selectSingle")
            if isinstance(backend_node_id, int):
                await self.client.send_text(json.dumps({"t": "fileChooser", "mode": mode, "backendNodeId": backend_node_id}))
            return
        if method in ("Page.downloadWillBegin", "Browser.downloadWillBegin"):
            guid = params.get("guid")
            suggested = params.get("suggestedFilename") or "download"
            if isinstance(guid, str):
                self.downloads_by_guid[guid] = str(suggested)
            return
        if method in ("Page.downloadProgress", "Browser.downloadProgress"):
            guid = params.get("guid")
            if isinstance(guid, str) and guid in self.downloads_by_guid and params.get("state") == "completed":
                file_name = self.downloads_by_guid.pop(guid, guid)
                if self.download_dir is not None:  # keep the folder bounded while a long session downloads
                    prune_folder(self.download_dir, max_age=DOWNLOAD_TTL_SECONDS, max_bytes=DOWNLOAD_MAX_BYTES)
                await self.client.send_text(json.dumps({"t": "download", "guid": guid, "fileName": file_name}))
            return
        if method != "Page.screencastFrame":
            return
        session = params.get("sessionId")
        data = params.get("data")
        if not isinstance(session, int) or not isinstance(data, str):
            return
        if len(data) * 3 // 4 > MAX_FRAME_BYTES or self.waiting is not None:
            self.dropped += 1
            await self.command("Page.screencastFrameAck", {"sessionId": session})
            return
        try:
            jpeg = base64.b64decode(data, validate=True)
        except ValueError:
            await self.command("Page.screencastFrameAck", {"sessionId": session})
            return
        meta = params.get("metadata") or {}
        size = (int(meta.get("deviceWidth") or WIDTH), int(meta.get("deviceHeight") or HEIGHT))
        if size != self.size or self.frames == 0:
            self.size = size
            await self.client.send_text(json.dumps({"t": "size", "w": size[0], "h": size[1]}))
        self.waiting = session
        self.frames += 1
        await self.client.send_bytes(jpeg)

    async def on_client(self, raw: str) -> str | None:
        """Handle one client message. Returns a plain refusal for the person, if any."""
        try:
            message = json.loads(raw)
        except ValueError:
            return None
        if isinstance(message, dict) and message.get("t") == "ack":
            session, self.waiting = self.waiting, None
            if session is not None:
                wait = 1 / MAX_FPS - (self.clock() - self.last_sent)
                if wait > 0:
                    await self.sleep(wait)
                self.last_sent = self.clock()
                await self.command("Page.screencastFrameAck", {"sessionId": session})
            return None
        if self.view_only:
            if isinstance(message, dict) and message.get("t") in ("nav", "reload", "history", "tab"):
                return VIEW_ONLY_REFUSAL
            return None
        if not self.bucket.take():
            return None
        if isinstance(message, dict) and message.get("t") == "history":
            delta = message.get("delta")
            if delta in (-1, 1):
                await self.command("Page.getNavigationHistory", tag=f"history_{delta}")
            return None
        if isinstance(message, dict) and message.get("t") == "tab":
            if self.on_tab:
                return await self.on_tab(message)
            return None
        if isinstance(message, dict) and message.get("t") == "dialog":
            accept = bool(message.get("accept", False))
            prompt_text = message.get("promptText")
            params: dict = {"accept": accept}
            if isinstance(prompt_text, str):
                params["promptText"] = prompt_text[:2000]
            await self.command("Page.handleJavaScriptDialog", params)
            return None
        if isinstance(message, dict) and message.get("t") == "fileChooserFiles":
            backend_node_id = message.get("backendNodeId")
            files = message.get("files")
            if isinstance(backend_node_id, int) and isinstance(files, list):
                # Only files the viewer uploaded through /browser/upload may be attached; never arbitrary host paths.
                uploads = (self.download_dir.parent / "uploads").resolve() if self.download_dir else None
                safe_files = []
                for f in files:
                    if not isinstance(f, str) or uploads is None:
                        continue
                    try:
                        if Path(f).resolve().is_relative_to(uploads):
                            safe_files.append(f)
                    except (OSError, ValueError):
                        continue
                await self.command("DOM.setFileInputFiles", {"backendNodeId": backend_node_id, "files": safe_files})
            return None
        if isinstance(message, dict) and message.get("t") == "viewport":
            setting = message.get("setting")
            if isinstance(setting, dict) and setting.get("mode") in ("fill", "preset"):
                self.viewport_setting = setting
                await self.apply_viewport()
            return None
        if isinstance(message, dict) and message.get("t") == "resize":
            w, h = message.get("width"), message.get("height")
            if isinstance(w, (int, float)) and isinstance(h, (int, float)) and not isinstance(w, bool) and not isinstance(h, bool):
                pw, ph = max(100, min(3840, round(w))), max(100, min(2160, round(h)))
                self.panel_size = (pw, ph)
                if self.viewport_setting.get("mode") == "fill":
                    await self.apply_viewport()
            return None
        if isinstance(message, dict) and message.get("t") == "zoom":
            factor = message.get("factor")
            if isinstance(factor, (int, float)) and not isinstance(factor, bool):
                self.zoom = max(0.25, min(5.0, float(factor)))
                await self.apply_viewport()
            return None
        outcome = translate(message, self.size, self.check_url)
        if isinstance(outcome, str):
            return outcome
        if outcome:
            await self.command(*outcome)
        return None


async def serve(websocket, port: int, valid: Callable[[], Awaitable[bool]], check_url=local_browser_egress.check_url, view_only: bool = False, download_dir: Path | None = None) -> None:
    """Relay until either side ends, the hold is lost (`valid` False) or no frame arrives at first."""
    import websockets

    class Client:
        send_text = staticmethod(websocket.send_text)
        send_bytes = staticmethod(websocket.send_bytes)

    desired_target_id: list[str | None] = [None]
    preferences = None
    last_tabs = None

    while True:
        target_id = desired_target_id[0]
        url = _page_ws(port, target_id) if target_id else await page_socket_url(port)
        if not url:
            await websocket.close(code=4404)
            return
        active_id = _target_id_from_ws(url)
        switch_requested = asyncio.Event()

        async def emit_tabs() -> None:
            nonlocal last_tabs
            pages = await list_pages(port)
            if not pages:
                return
            # Chrome lists the foreground target first, including popups and
            # tabs activated by the agent outside the viewer.
            if not switch_requested.is_set() and pages[0]["id"] != active_id and desired_target_id[0] == active_id:
                desired_target_id[0] = pages[0]["id"]
                switch_requested.set()
            current_id = desired_target_id[0] or active_id
            payload = [
                {**page, "active": (page["id"] == current_id) if current_id else (idx == 0)}
                for idx, page in enumerate(pages)
            ]
            if payload != last_tabs:
                await websocket.send_text(json.dumps({"t": "tabs", "tabs": payload}))
                last_tabs = payload

        async def handle_tab(message: dict) -> str | None:
            action = message.get("action")
            tid = message.get("id")
            if action == "new":
                raw_url = message.get("url")
                target_url = "about:blank"
                if isinstance(raw_url, str) and raw_url.strip():
                    refusal = check_url(raw_url.strip())
                    if refusal:
                        return refusal
                    target_url = raw_url.strip()
                created = await create_page(port, target_url)
                if not created:
                    return "Cannot open another tab right now."
                await activate_page(port, created)
                desired_target_id[0] = created
                await emit_tabs()
                switch_requested.set()
                return None
            if action == "activate" and isinstance(tid, str) and tid.isalnum():
                if await activate_page(port, tid):
                    desired_target_id[0] = tid
                    await emit_tabs()
                    switch_requested.set()
                return None
            if action == "close" and isinstance(tid, str) and tid.isalnum():
                pages = await list_pages(port)
                if len(pages) <= 1:
                    return "Keep at least one tab open."
                remaining = [p["id"] for p in pages if p["id"] != tid]
                await close_page(port, tid)
                if (desired_target_id[0] or active_id) == tid and remaining:
                    await activate_page(port, remaining[0])
                    desired_target_id[0] = remaining[0]
                    switch_requested.set()
                await emit_tabs()
                return None
            return None

        async with websockets.connect(url, max_size=8 * 1024 * 1024, open_timeout=5, origin=None, proxy=None) as cdp:
            session = Session(cdp, Client, check_url, view_only=view_only, on_tabs=emit_tabs, on_tab=handle_tab, download_dir=download_dir)
            await session.start()
            if preferences and not view_only:
                session.panel_size, session.viewport_setting, session.zoom = preferences
                await session.apply_viewport()
            await session.enable_extras()
            try:
                await session.request_nav_history()
            except Exception:  # noqa: BLE001
                pass

            async def follow_tabs():
                while not switch_requested.is_set():
                    await emit_tabs()
                    await asyncio.sleep(1)

            async def from_chrome():
                async for raw in cdp:
                    await session.on_chrome(raw)
                if not switch_requested.is_set():
                    await emit_tabs()

            async def from_client():
                while True:
                    raw = await websocket.receive_text()
                    if len(raw) > MAX_MESSAGE_BYTES:
                        await websocket.close(code=1009)
                        return
                    refusal = await session.on_client(raw)
                    if refusal:
                        await websocket.send_text(json.dumps({"t": "refused", "text": refusal}))

            async def revalidate():
                started = time.monotonic()
                while True:
                    await asyncio.sleep(2)
                    if not session.frames and time.monotonic() - started > FIRST_FRAME_SECONDS:
                        await websocket.close(code=4408)
                        return
                    if not await valid():
                        await websocket.close(code=4409)
                        return

            async def wait_switch():
                await switch_requested.wait()

            desired_target_id[0] = active_id
            tab_task = asyncio.create_task(follow_tabs())
            tasks = [asyncio.create_task(fn()) for fn in (from_chrome, from_client, revalidate, wait_switch)]
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in (*tasks, tab_task):
                    task.cancel()
                await asyncio.gather(*tasks, tab_task, return_exceptions=True)
                preferences = session.panel_size, session.viewport_setting, session.zoom
                await session.stop()
        if not switch_requested.is_set():
            return
