"""Motion graphics rendering on the owner's own machine, for a desktop with no container.

The container route (desktop-image/Dockerfile.motion, the Boat snapshot) bakes the renderer into the
image. This is the host route: after an approved one-time install it runs the pinned HyperFrames with
the owner's Chrome and ffmpeg, through the same detached, time-limited script
(desktop-image/motion/bin/render-project.mjs).

Only a local install runs this. A control plane that signs many people in sets HOST_EXECUTION_DISABLED and
every entry point here asks core/host_exec.py first. Nothing here is imported by the app's request path:
the stdio server host_motion_server.py loads it in a child process, so it is standard library only.
"""

import json
import os
import sys
import shutil
import subprocess
import time
from pathlib import Path

from app.core import host_exec

PINNED_VERSION = "0.9.104"  # bump deliberately and re-diff desktop-image/motion/PATCHES.md
MIN_NODE_MAJOR = 22
HOME_ENV = "SUPARAGENT_MOTION_HOME"
PLAYBOOK_ENV = "SUPARAGENT_MOTION_PLAYBOOK"
CHROME_ENV = "SUPARAGENT_MOTION_CHROME"
TELEMETRY_ENV = {"HYPERFRAMES_NO_TELEMETRY": "1", "DO_NOT_TRACK": "1"}
OUTPUT_SUFFIXES = (".mp4", ".webm", ".mov")
INSTALL_SECONDS = 600
LAUNCH_SECONDS = 180  # the launcher runs `hyperframes check` before it detaches
READ_MAX_BYTES = 64 * 1024
CHROME_NAMES = ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome")
CHROME_PATHS = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
)
# Meaning of the launcher's exit codes and the codes it writes into .render.done.
LAUNCH_CODES = {2: "bad arguments or project folder", 3: "the project failed `hyperframes check` (see .check.json)",
                4: "hyperframes is not installed", 5: "a render is already running in that project"}
DONE_CODES = {0: "rendered", 124: "stopped at the time limit", 90: "output over the size cap, file removed",
              91: "render ended without an output file"}


class MotionError(RuntimeError):
    pass


def home() -> Path:
    override = os.environ.get(HOME_ENV, "").strip()
    return Path(override) if override else Path.home() / ".suparagent" / "motion"


def playbook_source() -> Path:
    override = os.environ.get(PLAYBOOK_ENV, "").strip()
    if override:
        return Path(override)
    if getattr(sys, "frozen", False) and getattr(sys, "_MEIPASS", None):
        return Path(sys._MEIPASS) / "motion"  # build.py bundles desktop-image/motion here
    # backend/app/computers/host_motion.py -> repo root / desktop-image / motion
    return Path(__file__).resolve().parents[3] / "desktop-image" / "motion"


def playbook_dir() -> Path:
    """The resolved playbook folder: the installed copy. In a container the same files are at /opt/motion."""
    return home() / "playbook"


def hf_bin() -> Path:
    return home() / "node_modules" / ".bin" / ("hyperframes.cmd" if os.name == "nt" else "hyperframes")


def launcher() -> Path:
    return playbook_dir() / "bin" / "render-project.mjs"


def node_major(node: str | None = None, run=subprocess.run) -> int | None:
    node = node or shutil.which("node")
    if not node:
        return None
    try:
        done = run([node, "--version"], capture_output=True, text=True, timeout=15)
        return int(done.stdout.strip().lstrip("v").split(".")[0]) if done.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def find_chrome() -> str | None:
    for var in (CHROME_ENV, "HYPERFRAMES_BROWSER_PATH"):
        value = os.environ.get(var, "").strip()
        if value and Path(value).is_file():
            return value
    for path in CHROME_PATHS:
        if Path(path).is_file():
            return path
    for name in CHROME_NAMES:
        found = shutil.which(name)
        if found:
            return found
    return None


def installed() -> dict | None:
    try:
        record = json.loads((home() / "installed.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    ok = isinstance(record, dict) and record.get("version") == PINNED_VERSION and hf_bin().exists() and launcher().is_file()
    return record if ok else None


def status() -> dict:
    host_exec.ensure_allowed("a motion graphics render")
    node = node_major()
    return {
        "installed": installed() is not None,
        "pinned_version": PINNED_VERSION,
        "playbook": str(playbook_dir()),
        "node": node,
        "node_ok": node is not None and node >= MIN_NODE_MAJOR,
        "ffmpeg": shutil.which("ffmpeg"),
        "chrome": find_chrome(),
    }


def install(run=subprocess.run) -> str:
    """The one-time setup: copy the playbook and install the pinned renderer into home(). Needs the approval card."""
    host_exec.ensure_allowed("a motion graphics install")
    found = status()
    missing = []
    if not found["node_ok"]:
        missing.append(f"Node {MIN_NODE_MAJOR} or newer (found {found['node'] or 'none'})")
    if not found["ffmpeg"]:
        missing.append("ffmpeg")
    if not found["chrome"]:
        missing.append("Google Chrome or Chromium")
    npm = shutil.which("npm")
    if not npm:
        missing.append("npm")
    if missing:
        raise MotionError("Install these first, then try again: " + ", ".join(missing) + ".")
    source = playbook_source()
    if not (source / "SKILL.md").is_file() or not (source / "bin" / "render-project.mjs").is_file():
        raise MotionError("The bundled motion playbook is missing.")
    root = home()
    root.mkdir(parents=True, exist_ok=True)
    staged = root / "playbook.new"
    shutil.rmtree(staged, ignore_errors=True)
    shutil.copytree(source, staged, ignore=shutil.ignore_patterns("*.test.mjs", "__pycache__"))
    shutil.rmtree(playbook_dir(), ignore_errors=True)
    staged.rename(playbook_dir())
    (root / "package.json").write_text('{"name":"suparagent-motion","private":true}\n', encoding="utf-8")
    env = {k: v for k, v in os.environ.items() if k in {"PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TMPDIR", "TEMP", "TMP"}}
    env.update(TELEMETRY_ENV)
    try:
        done = run([npm, "install", "--prefix", str(root), "--no-audit", "--no-fund", f"hyperframes@{PINNED_VERSION}"],
                   capture_output=True, text=True, timeout=INSTALL_SECONDS, env=env)
    except (OSError, subprocess.SubprocessError) as exc:
        raise MotionError(f"The install could not run: {exc}") from None
    if done.returncode != 0:
        raise MotionError("npm install failed: " + (done.stderr or done.stdout).strip()[-800:])
    if not hf_bin().exists():
        raise MotionError("The install finished but the hyperframes command is missing.")
    (root / "installed.json").write_text(json.dumps({"version": PINNED_VERSION, "at": time.time()}), encoding="utf-8")
    return f"Installed hyperframes {PINNED_VERSION} and the playbook in {root}. Playbook folder: {playbook_dir()}"


def resolve_in(workspace: str | Path, value: str) -> Path:
    """A path inside the workspace, after symlinks. Anything that lands outside is refused."""
    root = Path(workspace).resolve()
    path = (root / value).resolve()
    if path != root and root not in path.parents:
        raise MotionError("That path is outside the workspace.")
    return path


def start_render(workspace: str | Path, project: str, output: str, max_seconds: int = 600, max_mb: int = 200,
                 run=subprocess.run) -> str:
    """Start one detached render and return at once. Poll with render_status."""
    host_exec.ensure_allowed("a motion graphics render")
    if installed() is None:
        raise MotionError("The renderer is not installed. Ask to install it first (motion_install).")
    chrome = find_chrome()
    if not chrome:
        raise MotionError("Google Chrome or Chromium was not found.")
    project_dir = resolve_in(workspace, project)
    out = resolve_in(workspace, output)
    if out.suffix.lower() not in OUTPUT_SUFFIXES:
        raise MotionError("The output must be an .mp4, .webm or .mov file.")
    if not (1 <= int(max_seconds) <= 1800 and 1 <= int(max_mb) <= 2000):
        raise MotionError("max_seconds must be 1 to 1800 and max_mb 1 to 2000.")
    node = shutil.which("node")
    if not node:
        raise MotionError("Node was not found.")
    ffmpeg = shutil.which("ffmpeg")
    # The Node we checked comes first: another folder on PATH (ffmpeg's /usr/bin, say) may hold an older Node
    # that would shadow it, and HyperFrames refuses to start on one.
    path = os.pathsep.join(p for p in (str(Path(node).parent), str(Path(ffmpeg).parent) if ffmpeg else "", os.environ.get("PATH", "")) if p)
    env = {k: v for k, v in os.environ.items() if k in {"HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "TMPDIR", "TEMP", "TMP"}}
    env.update(TELEMETRY_ENV)
    env.update({"PATH": path, "HYPERFRAMES_BIN": str(hf_bin()), "HYPERFRAMES_BROWSER_PATH": chrome})
    try:
        done = run([node, str(launcher()), str(project_dir), str(out), str(int(max_seconds)), str(int(max_mb))],
                   capture_output=True, text=True, timeout=LAUNCH_SECONDS, env=env, cwd=str(project_dir))
    except (OSError, subprocess.SubprocessError) as exc:
        raise MotionError(f"The render could not start: {exc}") from None
    if done.returncode != 0:
        raise MotionError(f"The render did not start (code {done.returncode}: {LAUNCH_CODES.get(done.returncode, 'launcher error')}). "
                          + (done.stdout + done.stderr).strip()[-600:])
    return done.stdout.strip()


def render_status(workspace: str | Path, project: str) -> str:
    host_exec.ensure_allowed("a motion graphics render")
    project_dir = resolve_in(workspace, project)
    done = project_dir / ".render.done"
    if not done.is_file():
        return "running" if (project_dir / ".render.lock").exists() else "no render has been started here"
    try:
        code = int(done.read_text().strip())
    except ValueError:
        return "finished with an unreadable result"
    note = DONE_CODES.get(code, "the render failed; read .render.log")
    return f"finished, code {code}: {note}"


def read_playbook(relative: str) -> str:
    host_exec.ensure_allowed("a motion graphics render")
    root = playbook_dir().resolve()
    path = (root / relative).resolve()
    if root not in path.parents or not path.is_file():
        raise MotionError("No such playbook file.")
    data = path.read_bytes()
    if b"\x00" in data:
        raise MotionError("That is a binary file.")
    return data[:READ_MAX_BYTES].decode("utf-8", errors="replace")


__all__ = ["MotionError", "PINNED_VERSION", "install", "start_render", "render_status", "status", "playbook_dir", "read_playbook"]
