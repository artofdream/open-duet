"""Stand-in for `app.core.logging` inside the helper bundle: structlog-style calls onto stderr (the daemon's log file)."""

import sys
import time


class _Logger:
    def __init__(self, name: str) -> None:
        self._name = name

    def _emit(self, level: str, message: str, kw: dict) -> None:
        extra = " ".join(f"{k}={v!r}" for k, v in kw.items() if k != "exc_info")
        sys.stderr.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} [{level}] {self._name}: {message} {extra}".rstrip() + "\n")
        sys.stderr.flush()

    def debug(self, message: str = "", **kw) -> None:
        pass

    def info(self, message: str = "", **kw) -> None:
        self._emit("info", message, kw)

    def warning(self, message: str = "", **kw) -> None:
        self._emit("warning", message, kw)

    def error(self, message: str = "", **kw) -> None:
        self._emit("error", message, kw)

    def exception(self, message: str = "", **kw) -> None:
        import traceback

        self._emit("error", message, kw)
        traceback.print_exc(file=sys.stderr)

    critical = error


def get_logger(name: str) -> _Logger:
    return _Logger(name)
