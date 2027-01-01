"""Stop the computer going to sleep by itself while a phone may want to reach it.
The screen may still turn off, and closing a laptop lid still sleeps it."""

import contextlib
import os
import shutil
import subprocess
import sys

_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001


class KeepAwake:
    def __init__(self) -> None:
        self._process: subprocess.Popen | None = None
        self._windows = False

    @property
    def active(self) -> bool:
        return self._windows or (self._process is not None and self._process.poll() is None)

    def _command(self) -> list[str] | None:
        # Both forms end with this process, so a crash cannot leave the computer awake for good.
        if sys.platform == "darwin":
            return ["/usr/bin/caffeinate", "-i", "-w", str(os.getpid())]
        inhibit = shutil.which("systemd-inhibit")
        if inhibit is None:
            return None
        return [inhibit, "--what=idle:sleep", "--who=Suparagent", "--why=Phone access is on",
                "tail", f"--pid={os.getpid()}", "-f", "/dev/null"]

    def set(self, on: bool) -> None:
        if on == self.active:
            return
        if sys.platform == "win32":
            import ctypes

            flags = _ES_CONTINUOUS | (_ES_SYSTEM_REQUIRED if on else 0)
            self._windows = bool(ctypes.windll.kernel32.SetThreadExecutionState(flags)) and on
            return
        if on:
            command = self._command()
            if command is not None:
                with contextlib.suppress(OSError):
                    self._process = subprocess.Popen(
                        command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
                    )
        elif self._process is not None:
            self._process.terminate()
            with contextlib.suppress(subprocess.TimeoutExpired):
                self._process.wait(timeout=5)
            self._process = None
