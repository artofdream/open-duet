"""A per-agent Chromium browser started on this machine, with no Docker computer.

The broker (desktop-image/od-browser) is the same program the desktop container runs. Here it is
started as a process of its own, in its own session, with its own socket, debug port and profile,
and it starts Chromium. Killing the broker's process group therefore ends both.

Only the sandbox or a local install runs this. A control plane that signs many people in sets
HOST_EXECUTION_DISABLED and never gets here (core/host_exec.py).

Standard library only: the computer tool server that uses it is a child process with a minimal
environment.
"""

import asyncio
import atexit
import contextlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Callable

from app.computers import local_browser_egress, local_browser_guard as guard
from app.core import engine_processes, host_exec

BROKER_ENV = "SUPARAGENT_BROWSER_BROKER"
CHROME_ENV = "SUPARAGENT_BROWSER_CHROME"
CDP_FILE = "cdp.json"  # in the state dir: where the app finds this browser's debug port for the live view
# The agent-tool broker writes CDP_FILE; a Chromium the app starts for the live view writes its own record, so the
# two never overwrite each other (an overwritten record leaves an untracked orphan nobody can stop).
UI_CDP_FILE = "cdp-ui.json"
MEETING_AUDIO_BROWSER_FLAGS = ("--autoplay-policy=no-user-gesture-required",)
CDP_FILES = (CDP_FILE, UI_CDP_FILE)
# Only these reach Chromium: it never needs the app's secrets (API keys, tokens) from the server's environment.
CHROME_ENV_KEYS = frozenset({"PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"})
CHROME_WIN_ENV_KEYS = frozenset({"SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "PROGRAMDATA"})
CHROME_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser")
START_SECONDS = 20
REQUEST_SECONDS = 45
MAX_REPLY_BYTES = 2_000_000
_AGENT = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")


def _bookkeeping(call, *args):
    """engine_processes logs to stdout, which here is the MCP channel: send anything it prints to stderr."""
    with contextlib.redirect_stdout(sys.stderr):
        return call(*args)


class LocalBrowserError(RuntimeError):
    pass


def broker_path() -> Path:
    override = os.environ.get(BROKER_ENV, "").strip()
    if override:
        return Path(override)
    # backend/app/computers/local_browser.py -> repo root / desktop-image / od-browser
    return Path(__file__).resolve().parents[3] / "desktop-image" / "od-browser"


def find_chrome() -> str | None:
    override = os.environ.get(CHROME_ENV, "").strip()
    if override:
        return override
    for name in CHROME_NAMES:
        found = shutil.which(name)
        if found and _runs(found):
            return found
    candidates: list[str] = []
    if sys.platform == "win32":
        for root in (os.environ.get("PROGRAMFILES"), os.environ.get("PROGRAMFILES(X86)"), os.environ.get("LOCALAPPDATA")):
            if root:
                candidates.append(os.path.join(root, "Google", "Chrome", "Application", "chrome.exe"))
                candidates.append(os.path.join(root, "Microsoft", "Edge", "Application", "msedge.exe"))
    elif sys.platform == "darwin":
        candidates.extend([
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ])
    for cand in candidates:
        if os.path.isfile(cand) and _runs(cand):
            return cand
    return None


def _runs(binary: str) -> bool:
    """A PATH match can be a wrapper whose app is gone, so ask it for its version."""
    if sys.platform == "win32":
        # Chrome's Windows GUI binary can open a regular window even for --version.
        return os.path.isfile(binary)
    try:
        done = subprocess.run([binary, "--version"], capture_output=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0


def sandbox_usable() -> bool:
    """Whether Chromium can use its own sandbox here: not as root, and user namespaces allowed.
    When it cannot, the broker is told to pass --no-sandbox and the caller records that decision."""
    if os.name != "posix" or sys.platform == "darwin":
        return True
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        return False
    for path, bad in (("/proc/sys/kernel/unprivileged_userns_clone", "0"), ("/proc/sys/user/max_user_namespaces", "0")):
        try:
            if Path(path).read_text().strip() == bad:
                return False
        except OSError:
            pass
    return _can_make_user_namespace()


def _can_make_user_namespace() -> bool:
    """The sysctls can say yes while a container profile still refuses the call, so try it in a throwaway child."""
    probe = "import ctypes,sys; sys.exit(0 if ctypes.CDLL(None, use_errno=True).unshare(0x10000000) == 0 else 1)"
    try:
        return subprocess.run([sys.executable, "-c", probe], capture_output=True, timeout=10).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return True  # cannot tell: let Chromium try its sandbox rather than disabling it


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class LocalBrowser:
    """One agent's browser. `request` starts it on first use; `release` ends it."""

    def __init__(
        self,
        profile_root: Path,
        agent: str,
        *,
        proxy_server: str | None = None,
        chrome: str | None = None,
        idle_seconds: int = 1800,
        registry: Path | None = None,
        state_dir: Path | None = None,
        max_browsers: int | None = None,
        held: Callable[[Path], bool] = lambda state: False,
        popen: Callable = subprocess.Popen,
    ) -> None:
        if not _AGENT.fullmatch(agent):
            raise LocalBrowserError("Invalid agent name for a browser profile.")
        self.profile = Path(profile_root) / agent
        self.proxy_server = proxy_server
        self.chrome = chrome
        self.idle_seconds = idle_seconds
        self.popen = popen
        self.registry, self.state_dir, self.max_browsers, self.held = registry, state_dir, max_browsers, held
        self.process: subprocess.Popen | None = None
        self.runtime: Path | None = None
        self.port = 0
        self.panel_port: int | None = None
        self.no_sandbox: bool | None = None  # the recorded sandbox decision, once started

    @property
    def socket_path(self) -> Path:
        assert self.runtime is not None
        return self.runtime / "broker.sock"

    def running(self) -> bool:
        return self.process is not None and self.process.poll() is None

    def start(self) -> None:
        shared = shared_panel_port(self.state_dir) if self.state_dir else None
        if self.panel_port and self.panel_port != shared:
            self.release()
            raise LocalBrowserError("Panel access ended. Ask the person to share the browser again.")
        if self.running():
            return
        host_exec.ensure_allowed("a browser")
        chrome = self.chrome or find_chrome()
        if not chrome:
            raise LocalBrowserError("No Chrome or Chromium is installed here.")
        broker = broker_path()
        if not broker.is_file():
            raise LocalBrowserError("The browser broker is missing.")
        self.release()
        self.panel_port = shared
        if not shared and self.registry and self.max_browsers:
            refusal = guard.make_room(self.registry, self.profile.name, self.max_browsers, held=self.held)
            if refusal:
                raise LocalBrowserError(refusal)
        self.profile.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.profile, 0o700)
        # A short, private folder: unix socket paths are limited to about 100 characters.
        self.runtime = Path(tempfile.mkdtemp(prefix="odb"))
        self.port = shared or free_port()
        self.no_sandbox = not sandbox_usable()
        env = engine_processes.mark({
            **chrome_env(),
            "OD_BROWSER_SOCKET": str(self.socket_path),
            "OD_BROWSER_LOCK": str(self.runtime / "start.lock"),
            "OD_BROWSER_PROFILE": str(self.profile),
            "OD_BROWSER_PORT": str(self.port),
            "OD_BROWSER_CHROME": chrome,
            "OD_BROWSER_HEADLESS": "1",
            "OD_BROWSER_NO_SANDBOX": "1" if self.no_sandbox else "0",
            "OD_BROWSER_IDLE_SECONDS": str(self.idle_seconds),
        })
        if self.proxy_server:
            env["OD_BROWSER_PROXY"] = self.proxy_server
        if shared or sys.platform == "win32":
            env["OD_BROWSER_PANEL"] = "1" if shared else "0"
            ready = self.runtime / "ready"
            env["OD_BROWSER_READY"] = str(ready)
            log = open(self.runtime / "broker.log", "wb")
            self.process = self.popen(
                [sys.executable, str(broker), "--pipe"], env=env, cwd=str(self.runtime),
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log,
                creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
                start_new_session=os.name == "posix",
            )
            _bookkeeping(engine_processes.record, self.process.pid, "od-browser")
            deadline = time.monotonic() + START_SECONDS
            while time.monotonic() < deadline:
                if ready.is_file():
                    log.close()
                    break
                if not self.running():
                    why = self._last_error()
                    log.close()
                    self.release()
                    raise LocalBrowserError("The browser broker exited at start." + (f" {why}" if why else ""))
                time.sleep(.05)
            else:
                log.close()
                self.release()
                raise LocalBrowserError("The browser broker did not start.")
            if not shared:
                self._publish_port()
            return
        # Kept so a broker that dies at start can say why. It goes away with the runtime folder.
        with open(self.runtime / "broker.log", "wb") as log:
            self.process = self.popen(
                [sys.executable, str(broker), "--serve"], env=env, cwd=str(self.runtime),
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=log,
                start_new_session=True,
            )
        _bookkeeping(engine_processes.record, self.process.pid, "od-browser")
        guard.protect_app(self.process.pid)  # the broker's children (Chromium) inherit the raised score
        if self.registry:
            guard.register(self.registry, self.profile.name, self.process.pid, self.state_dir or self.runtime)
        deadline = time.monotonic() + START_SECONDS
        while time.monotonic() < deadline:
            if not self.running():
                why = self._last_error()
                self.release()
                raise LocalBrowserError("The browser broker exited at start." + (f" {why}" if why else ""))
            if self.socket_path.exists():
                self._publish_port()
                return
            time.sleep(.05)
        self.release()
        raise LocalBrowserError("The browser broker did not start.")

    def _last_error(self) -> str:
        """The last line the broker wrote to its error stream (a Python error names itself there)."""
        try:
            lines = (self.runtime / "broker.log").read_bytes()[-2000:].decode("utf-8", "replace").strip().splitlines()
        except OSError:
            return ""
        return lines[-1][:200] if lines else ""

    def _publish_port(self) -> None:
        """Tell the app which loopback port Chromium listens on, so the person can watch and take over.
        The file lives in the private state folder and goes away with the browser."""
        if not self.state_dir or not self.process:
            return
        try:
            self.state_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            tmp = self.state_dir / f".{CDP_FILE}.{os.getpid()}"
            tmp.write_text(json.dumps({"port": self.port, "pid": self.process.pid}))
            tmp.chmod(0o600)
            os.replace(tmp, self.state_dir / CDP_FILE)
        except OSError:
            pass

    def request(self, payload: dict) -> dict:
        """Send one broker request (name, args, owner, epoch) and return its MCP-shaped result."""
        self.start()
        if self.registry and not self.panel_port:
            guard.touch(self.registry, self.profile.name, self.process.pid, self.state_dir or self.runtime)
        data = json.dumps(payload).encode() + b"\n"
        if len(data) > 65537:
            raise LocalBrowserError("Browser request too large.")
        try:
            if self.panel_port or sys.platform == "win32":
                process = self.process
                deadline = threading.Timer(REQUEST_SECONDS, process.kill)
                deadline.start()
                try:
                    process.stdin.write(data)
                    process.stdin.flush()
                    raw = process.stdout.readline(MAX_REPLY_BYTES)
                finally:
                    deadline.cancel()
            else:
                with socket.socket(socket.AF_UNIX) as connection:
                    connection.settimeout(REQUEST_SECONDS)
                    connection.connect(str(self.socket_path))
                    connection.sendall(data)
                    with connection.makefile("rb") as reply:
                        raw = reply.readline(MAX_REPLY_BYTES)
        except (OSError, TimeoutError) as exc:
            raise LocalBrowserError("The browser did not answer.") from exc
        try:
            result = json.loads(raw)
        except ValueError as exc:
            raise LocalBrowserError("Invalid browser response.") from exc
        if not isinstance(result, dict) or "content" not in result:
            raise LocalBrowserError("Invalid browser response.")
        return result

    def release(self) -> None:
        """End the broker and Chromium together. Safe to call twice."""
        process, self.process = self.process, None
        shared, self.panel_port = self.panel_port, None
        if process is not None and (shared or sys.platform == "win32"):
            try:
                process.stdin.close()
                process.wait(timeout=5)
            except (OSError, subprocess.TimeoutExpired):
                process.kill()
                process.wait(timeout=2)
            process.stdout.close()
            _bookkeeping(engine_processes.forget, process.pid)
            if not shared:
                if self.registry:
                    guard.unregister(self.registry, self.profile.name)
                if self.state_dir:
                    (self.state_dir / CDP_FILE).unlink(missing_ok=True)
            process = None
        if process is not None:
            pid = process.pid
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(pid, sig)
                except (ProcessLookupError, PermissionError, OSError):
                    break
                try:
                    process.wait(timeout=5 if sig == signal.SIGTERM else 2)
                    break
                except subprocess.TimeoutExpired:
                    continue
            # Chromium may outlive a broker that died first; the group is still ours.
            try:
                os.killpg(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass
            _bookkeeping(engine_processes.forget, pid)
            if self.registry:
                guard.unregister(self.registry, self.profile.name)
            if self.state_dir:
                (self.state_dir / CDP_FILE).unlink(missing_ok=True)
        runtime, self.runtime = self.runtime, None
        if runtime is not None:
            shutil.rmtree(runtime, ignore_errors=True)


PROFILE_MODE_FILE = "profile_mode.json"


def _read_profile_mode(folder: Path) -> str:
    try:
        data = json.loads((folder / PROFILE_MODE_FILE).read_text())
        mode = data.get("mode")
        if mode in ("persistent", "guest"):
            return mode
    except Exception:
        pass
    return "persistent"


def _write_profile_mode(folder: Path, mode: str) -> str:
    chosen = "guest" if mode == "guest" else "persistent"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / PROFILE_MODE_FILE).write_text(json.dumps({"mode": chosen}))
    return chosen


_LOCK_GUARD = threading.Lock()
_AGENT_LOCKS: dict[int, threading.Lock] = {}
_SPAWNED_PIDS: set[int] = set()


def _agent_lock(agent_id: int) -> threading.Lock:
    with _LOCK_GUARD:
        lock = _AGENT_LOCKS.get(agent_id)
        if lock is None:
            lock = threading.Lock()
            _AGENT_LOCKS[agent_id] = lock
        return lock


def _cmdline(pid: int) -> str | None:
    """The command line of a live process, or None when it cannot be read."""
    if sys.platform == "win32":
        try:
            result = subprocess.run(
                ["powershell", "-NoProfile", "-Command",
                 f"(Get-CimInstance Win32_Process -Filter 'ProcessId={int(pid)}').CommandLine"],
                capture_output=True, text=True, timeout=5, creationflags=subprocess.CREATE_NO_WINDOW,
            )
            return result.stdout.strip() or None
        except (OSError, subprocess.SubprocessError):
            return None
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode("utf-8", "replace")
    except OSError:
        pass
    try:
        done = subprocess.run(["ps", "-p", str(pid), "-o", "command="], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout.strip() or None


def pid_is_ours(pid: int, marker: str | None) -> bool:
    """Whether `pid` is still the process we started. A pid in an old record can have been reused by an
    unrelated process, and signalling that would kill someone else's program."""
    if not marker:
        return True
    line = _cmdline(pid)
    return line is not None and re.search(re.escape(marker) + r'(?=["\s]|$)', line) is not None


def _terminate_pid(pid: int, marker: str | None = None) -> bool:
    """End a process we started: its whole group (we start them as session leaders), TERM then KILL.
    Refuses a pid that no longer looks like ours. Returns whether it signalled anything."""
    try:
        if not pid_is_ours(pid, marker):
            return False
        if sys.platform == "win32":
            return subprocess.run(["taskkill", "/F", "/T", "/PID", str(pid)], capture_output=True, timeout=5,
                                  creationflags=subprocess.CREATE_NO_WINDOW).returncode == 0
        try:
            leader = os.getpgid(pid) == pid
        except OSError:
            return False  # already gone
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(pid, sig) if leader else os.kill(pid, sig)
            except OSError:
                break
            deadline = time.monotonic() + (2.0 if sig == signal.SIGTERM else 0.5)
            while time.monotonic() < deadline:
                try:
                    os.kill(pid, 0)
                except OSError:
                    return True
                time.sleep(0.05)
        return True
    except Exception:
        return False


class _UiGate:
    """The egress gate for Chromium started from the live view. One per server process, on its own loop,
    so every UI-started browser shares it. It is the same Gate the agent-tool browser goes through."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._gate: local_browser_egress.Gate | None = None
        self._address: str | None = None

    def address(self) -> str:
        with self._lock:
            if self._address is None:
                loop = asyncio.new_event_loop()
                threading.Thread(target=loop.run_forever, name="ui-egress-gate", daemon=True).start()
                gate = local_browser_egress.Gate()
                try:
                    address = asyncio.run_coroutine_threadsafe(gate.start(), loop).result(10)
                except Exception as exc:
                    loop.call_soon_threadsafe(loop.stop)
                    raise LocalBrowserError("The browser's network filter did not start.") from exc
                self._loop, self._gate, self._address = loop, gate, address
            return self._address

    def stop(self) -> None:
        with self._lock:
            loop, gate, self._loop, self._gate, self._address = self._loop, self._gate, None, None, None
        if loop is None or gate is None:
            return
        try:
            asyncio.run_coroutine_threadsafe(gate.stop(), loop).result(5)
        except Exception:
            pass
        finally:
            loop.call_soon_threadsafe(loop.stop)


_UI_GATE = _UiGate()


def chrome_env() -> dict[str, str]:
    keys = CHROME_ENV_KEYS | (CHROME_WIN_ENV_KEYS if sys.platform == "win32" else frozenset())
    return engine_processes.mark({k: v for k, v in os.environ.items() if k.upper() in keys or k in keys})


def _cleanup_spawned_browsers() -> None:
    for pid in list(_SPAWNED_PIDS):
        _SPAWNED_PIDS.discard(pid)
        _terminate_pid(pid)  # started by this process, so no stale-pid risk
    _UI_GATE.stop()


atexit.register(_cleanup_spawned_browsers)


def _kill_orphans_for_profile(profile: Path) -> None:
    """Terminate any orphaned browser process holding --user-data-dir=<profile>."""
    target = str(profile.resolve())
    try:
        if sys.platform == "win32":
            escaped = re.escape(f"--user-data-dir={target}").replace("'", "''")
            ps_script = (
                "Get-CimInstance Win32_Process | "
                f"""Where-Object {{ ($_.Name -eq 'chrome.exe' -or $_.Name -eq 'msedge.exe') -and $_.CommandLine -match '{escaped}(?=["\\s]|$)' }} | """
                "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
            )
            subprocess.run(["powershell", "-NoProfile", "-Command", ps_script], capture_output=True, timeout=10,
                           creationflags=subprocess.CREATE_NO_WINDOW)
        else:
            subprocess.run(["pkill", "-9", "-f", "--", re.escape(f"--user-data-dir={target}")], capture_output=True, timeout=5)
    except Exception:
        pass
    time.sleep(0.2)


def browser_profile_info(state_dir: Path, agent_id: int) -> dict[str, object]:
    from app.computers import local_browser_viewer as live

    folder = live.state_folder(state_dir, agent_id)
    mode = _read_profile_mode(folder)
    port = live.debug_port(folder)
    return {"mode": mode, "running": port is not None, "shared": shared_panel_port(folder) is not None}


def shared_panel_port(folder: Path) -> int | None:
    """Sharing applies only to this agent's current UI browser, never to the next launch."""
    from app.computers import local_browser_viewer as live

    try:
        record = json.loads((folder / UI_CDP_FILE).read_text())
        if record.get("shared") is True and record.get("proxy"):
            port = live.ui_debug_port(folder)
            if port == record["port"] and live.debug_port(folder) == port:
                return port
    except (OSError, ValueError, KeyError, AttributeError):
        pass
    return None


def share_browser(state_dir: Path, agent_id: int, enabled: bool) -> dict[str, object]:
    from app.computers import local_browser_viewer as live, screen

    folder = live.state_folder(state_dir, agent_id)
    with _agent_lock(agent_id), screen.driver_lock(folder):
        path = folder / UI_CDP_FILE
        port = live.ui_debug_port(folder)
        if not port or live.debug_port(folder) != port:
            raise LocalBrowserError("Start the panel browser before sharing it.")
        record = json.loads(path.read_text())
        if enabled and record.get("proxy") != _UI_GATE.address():
            raise LocalBrowserError("Restart the browser before sharing this session.")
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({**record, "shared": enabled}))
        tmp.chmod(0o600)
        os.replace(tmp, path)
        screen.write_state(folder / "browser-epoch.json", {"at": time.time_ns()})
        return browser_profile_info(state_dir, agent_id)


SIGN_IN_KEEP_SECONDS = 30 * 24 * 3600


def _close_gracefully(port, pid: int, marker: str | None, keep_session: bool = False) -> bool:
    """Ask Chromium to quit and give it a moment: killing it outright loses the cookies it has not written yet,
    which is a sign-in the person just made."""
    import urllib.request
    from websockets.sync.client import connect

    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{int(port)}/json/version", timeout=1) as resp:
            endpoint = json.load(resp)["webSocketDebuggerUrl"]
        with connect(endpoint, open_timeout=2, close_timeout=1, max_size=None) as ws:
            if keep_session:
                _keep_session_cookies(ws)
            ws.send(json.dumps({"id": 3, "method": "Browser.close"}))
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                if os.name == "posix":
                    os.waitpid(pid, os.WNOHANG)  # reap our own child so it does not linger as a zombie
            except ChildProcessError:
                pass
            if not pid_is_ours(pid, marker):
                return True
            time.sleep(0.1)
    except Exception:  # noqa: BLE001 - the kill that follows ends it anyway
        pass
    return False


def _keep_session_cookies(ws) -> None:
    """Many sites sign a person in with a cookie that ends when the browser closes, and the agent's browser is another
    launch. Give those an end date, so the sign-in just made is still there. The site can still end it at any time."""
    def call(ident: int, method: str, params: dict) -> dict:
        ws.send(json.dumps({"id": ident, "method": method, "params": params}))
        while True:
            message = json.loads(ws.recv(timeout=2))
            if message.get("id") == ident:
                return message.get("result") or {}

    until = time.time() + SIGN_IN_KEEP_SECONDS
    wanted = ("name", "value", "domain", "path", "secure", "httpOnly", "sameSite", "priority", "sourceScheme", "sourcePort", "partitionKey")
    kept = [{**{k: c[k] for k in wanted if k in c}, "expires": until}
            for c in call(1, "Storage.getCookies", {}).get("cookies", []) if c.get("session")]
    if kept:
        call(2, "Storage.setCookies", {"cookies": kept})


def _stop_record(folder: Path, name: str) -> bool:
    """End the browser one record file describes, if that pid is still ours. Always drops the record."""
    cdp_file = folder / name
    if not cdp_file.is_file():
        return False
    try:
        record = json.loads(cdp_file.read_text())
        pid = int(record["pid"])
    except Exception:
        cdp_file.unlink(missing_ok=True)
        return False
    if name == UI_CDP_FILE:
        profile_dir = record.get("profile_dir")
        marker = f"--user-data-dir={profile_dir}" if profile_dir else None
    else:
        marker = str(broker_path())  # the broker's command line names its program
    cdp_file.unlink(missing_ok=True)
    _SPAWNED_PIDS.discard(pid)
    closed = name == UI_CDP_FILE and pid_is_ours(pid, marker) and _close_gracefully(
        record.get("port"), pid, marker, keep_session=record.get("profile") == "agent")
    ended = _terminate_pid(pid, marker) or closed
    _bookkeeping(engine_processes.forget, pid)
    return ended


def _stop_locked(state_dir: Path, agent_id: int) -> bool:
    from app.computers import local_browser_viewer as live

    folder = live.state_folder(state_dir, agent_id)
    stopped = False
    for name in CDP_FILES:
        stopped = _stop_record(folder, name) or stopped
    return stopped


def _ensure_locked(
    state_dir: Path,
    agent_id: int,
    start_url: str = "about:blank",
    profile_mode: str | None = None,
    agent_profile: bool = False,
) -> int:
    import urllib.request
    from app.computers import local_browser_viewer as live

    host_exec.ensure_allowed("a browser")
    folder = live.state_folder(state_dir, agent_id)
    current_mode = _read_profile_mode(folder)
    desired_mode = profile_mode if profile_mode in ("persistent", "guest") else current_mode

    port = live.debug_port(folder)
    if port is not None:
        if desired_mode != current_mode:
            _stop_locked(state_dir, agent_id)
        else:
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{port}/json/version")
                with urllib.request.urlopen(req, timeout=1) as resp:
                    if resp.status == 200:
                        return port
            except Exception:
                _stop_locked(state_dir, agent_id)
    else:
        for name in CDP_FILES:  # a record whose process is gone
            (folder / name).unlink(missing_ok=True)

    chrome = find_chrome()
    if not chrome:
        raise LocalBrowserError("No Chrome or Chromium is installed on this machine.")

    folder.mkdir(parents=True, exist_ok=True)
    (folder / "downloads").mkdir(parents=True, exist_ok=True)
    (folder / "uploads").mkdir(parents=True, exist_ok=True)

    if agent_profile:
        profile, desired_mode = _agent_profile(state_dir, agent_id), "agent"
    else:
        profile = folder / ("guest-profile" if desired_mode == "guest" else "profile")
    if desired_mode == "guest":
        _kill_orphans_for_profile(profile)
        if profile.exists():
            shutil.rmtree(profile)
    profile.mkdir(parents=True, exist_ok=True)

    # Every request Chromium makes goes through the egress gate, as for the agent-tool browser: it refuses
    # loopback, private, link-local and metadata addresses, also after a redirect or a script navigation.
    proxy = _UI_GATE.address()

    for attempt in range(2):
        (profile / "DevToolsActivePort").unlink(missing_ok=True)
        assigned_port = free_port()
        args = [
            chrome,
            f"--remote-debugging-port={assigned_port}",
            f"--user-data-dir={profile}",
            "--headless=new",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-background-networking",
            "--disable-sync",
            "--disable-default-apps",
            # The agent's own browser passes this too: without it, Linux cannot read cookies the other one saved.
            *(["--password-store=basic"] if agent_profile else []),
            # Remote Meet audio is captured through Web Audio outside a gesture.
            *MEETING_AUDIO_BROWSER_FLAGS,
            "--window-size=1280,800",
            f"--proxy-server=http://{proxy}",
            # Chrome sends loopback and link-local addresses around a proxy unless told not to.
            "--proxy-bypass-list=<-loopback>",
            start_url,
        ]
        if not sandbox_usable():
            args.append("--no-sandbox")

        kwargs: dict = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
        }
        if os.name == "posix":
            kwargs["start_new_session"] = True
        elif sys.platform == "win32":
            kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP

        proc = subprocess.Popen(args, env=chrome_env(), **kwargs)
        _SPAWNED_PIDS.add(proc.pid)
        _bookkeeping(engine_processes.record, proc.pid, "local-browser")
        guard.protect_app(proc.pid)  # same OOM protection the agent-tool browser has

        cdp_record = {"port": assigned_port, "pid": proc.pid, "profile": desired_mode, "profile_dir": str(profile),
                      "proxy": proxy, "shared": False}
        ui_record = folder / UI_CDP_FILE

        deadline = time.monotonic() + 10
        ready = False
        exited_code: int | None = None
        while time.monotonic() < deadline:
            code = proc.poll()
            if code is not None:
                exited_code = code
                break
            try:
                req = urllib.request.Request(f"http://127.0.0.1:{assigned_port}/json/version")
                with urllib.request.urlopen(req, timeout=1) as resp:
                    if resp.status == 200:
                        ready = True
                        break
            except Exception:
                pass
            time.sleep(0.1)

        if ready:
            if not agent_profile:
                _write_profile_mode(folder, desired_mode)
            ui_record.write_text(json.dumps(cdp_record))
            ui_record.chmod(0o600)
            return assigned_port

        _SPAWNED_PIDS.discard(proc.pid)
        _bookkeeping(engine_processes.forget, proc.pid)
        (folder / UI_CDP_FILE).unlink(missing_ok=True)

        if exited_code is not None:
            if attempt == 0 and exited_code == 21:
                _kill_orphans_for_profile(profile)
                continue
            raise LocalBrowserError(f"Chromium exited immediately with code {exited_code}.")

        _terminate_pid(proc.pid, f"--user-data-dir={profile}")
        raise LocalBrowserError("Timed out waiting for Chromium DevTools to be ready.")

    raise LocalBrowserError("Failed to start Chromium.")


def ensure_local_browser(
    state_dir: Path,
    agent_id: int,
    start_url: str = "about:blank",
    profile_mode: str | None = None,
) -> int:
    """Ensure a local Chromium browser instance is running for agent_id and return its loopback CDP port."""
    with _agent_lock(agent_id):
        return _ensure_locked(state_dir, agent_id, start_url, profile_mode=profile_mode)


def restart_local_browser(state_dir: Path, agent_id: int, profile_mode: str | None = None) -> int:
    with _agent_lock(agent_id):
        _stop_locked(state_dir, agent_id)
        return _ensure_locked(state_dir, agent_id, "about:blank", profile_mode=profile_mode)


def reset_local_browser_profile(state_dir: Path, agent_id: int) -> dict[str, object]:
    from app.computers import local_browser_viewer as live

    with _agent_lock(agent_id):
        folder = live.state_folder(state_dir, agent_id)
        mode = _read_profile_mode(folder)
        was_running = _stop_locked(state_dir, agent_id)
        selected = folder / ("guest-profile" if mode == "guest" else "profile")
        _kill_orphans_for_profile(selected)
        if selected.exists():
            shutil.rmtree(selected)
        if mode != "guest":
            # The agent's own browser keeps its sign-ins here, including those made in the sign-in window.
            own = _agent_profile(state_dir, agent_id)
            _kill_orphans_for_profile(own)
            if own.exists():
                shutil.rmtree(own)
        if was_running:
            _ensure_locked(state_dir, agent_id, "about:blank", profile_mode=mode)
        return {"mode": mode, "cleared": True, "restarted": was_running}


def _agent_profile(state_dir: Path, agent_id: int) -> Path:
    """The profile the agent's own browser uses (service.attach_browser passes the same folder to its server)."""
    return state_dir / "browser-profiles" / f"agent-{agent_id}"


def open_sign_in_browser(state_dir: Path, agent_id: int, url: str) -> int:
    """A browser on the agent's own profile for the person to sign in with, shown in the Browser panel. The sign-in is
    then there for the agent's later turns and routines. It is closed when the agent's next turn starts."""
    from app.computers import local_browser_viewer as live

    with _agent_lock(agent_id):
        folder = live.state_folder(state_dir, agent_id)
        if live._record_port(folder / CDP_FILE) is not None:
            raise LocalBrowserError("The agent is using its browser right now. Try again when it has finished.")
        _stop_locked(state_dir, agent_id)
        return _ensure_locked(state_dir, agent_id, url, agent_profile=True)


def close_sign_in_browser(state_dir: Path, agent_id: int) -> None:
    """Free the agent's profile before its own browser needs it. Any other panel browser is left alone."""
    from app.computers import local_browser_viewer as live

    with _agent_lock(agent_id):
        folder = live.state_folder(state_dir, agent_id)
        try:
            record = json.loads((folder / UI_CDP_FILE).read_text())
        except (OSError, ValueError):
            return
        if record.get("profile") == "agent":
            _stop_record(folder, UI_CDP_FILE)


def stop_local_browser(state_dir: Path, agent_id: int) -> bool:
    """Terminate the local Chromium browser for agent_id if running."""
    with _agent_lock(agent_id):
        return _stop_locked(state_dir, agent_id)

