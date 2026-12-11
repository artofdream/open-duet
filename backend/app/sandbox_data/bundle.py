"""Build the helper as one text artifact the control plane can put on a box with `write_file`.

`build_bundle()` returns a zipapp (a zip with a `__main__.py`, runnable as `python3 data-helper.pyz daemon|mcp|version`)
as base64 text. `write_file` takes text only, so the box decodes it: `base64 -d helper.b64 > data-helper.pyz`.

What goes in: the data engine and tool modules, verbatim, plus four tiny stand-ins (shims/) for the app modules that
would otherwise pull the whole backend (settings, database models, structlog, the engine runner) into a sandbox. The
box therefore needs only Python and the packages in REQUIREMENTS, not the Suparagent backend.

Deterministic: the same sources always give the same bytes and the same `version` (a hash of the archive's entries),
which is what the daemon reports in `daemon.json`, so a changed helper replaces a running one.
"""

from __future__ import annotations

import base64
import hashlib
import zipfile
from dataclasses import dataclass
from io import BytesIO
from pathlib import Path

# What the box must have installed (pip names). duckdb runs the queries; openpyxl is the offline Excel fallback;
# vl-convert-python renders chart images (png/svg export and the chart-card image).
REQUIREMENTS = ("duckdb>=2.0.1", "openpyxl>=3.1.5", "vl-convert-python>=1.7")
# The data modules use 3.11 syntax (`datetime.UTC`, `X | None` at runtime).
MIN_PYTHON = (3, 11)

_BACKEND = Path(__file__).resolve().parents[2]
_SHIMS = Path(__file__).resolve().parent / "shims"

# Copied verbatim from the backend tree.
_VERBATIM = (
    "app/data_mcp_server.py",
    "app/services/data_charts.py",
    "app/services/data_engine.py",
    "app/services/data_paths.py",
    "app/services/data_prompt.py",
    "app/services/data_remote_protocol.py",
    "app/services/data_sheet.py",
    "app/services/data_sql.py",
    "app/services/data_tools.py",
    "app/services/data_types.py",
    "app/services/data_vega.py",
    "app/sandbox_data/__init__.py",
    "app/sandbox_data/cli.py",
    "app/sandbox_data/daemon.py",
    "app/sandbox_data/handler.py",
    "app/sandbox_data/mcp_shim.py",
)
# archive path <- shim file
_STAND_INS = {
    "app/core/logging.py": "core_logging.py",
    "app/desktop/profile.py": "desktop_profile.py",
    "app/services/agent_memory.py": "services_agent_memory.py",
    "app/services/local_claude_runner.py": "services_local_claude_runner.py",
}
_EMPTY_PACKAGES = ("app/__init__.py", "app/core/__init__.py", "app/desktop/__init__.py", "app/services/__init__.py")
_MAIN = (
    "import sys\n"
    "from app.sandbox_data.cli import main\n"
    "raise SystemExit(main(sys.argv[1:]))\n"
)
_FIXED_TIME = (1980, 1, 1, 0, 0, 0)


@dataclass(frozen=True)
class Bundle:
    version: str  # 16 hex characters; what `daemon.json` and `version` report
    b64: str  # the zipapp as one line of base64 text
    size: int  # the zipapp's size in bytes (the base64 text is about a third longer)
    data: bytes  # the zipapp itself, for tests and for a box reachable by bytes


def _entries() -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    for name in _VERBATIM:
        files[name] = (_BACKEND / name).read_bytes()
    for name, shim in _STAND_INS.items():
        files[name] = (_SHIMS / shim).read_bytes()
    for name in _EMPTY_PACKAGES:
        files[name] = b""
    files["__main__.py"] = _MAIN.encode("utf-8")
    return files


def build_bundle() -> Bundle:
    files = _entries()
    digest = hashlib.sha256()
    for name in sorted(files):
        digest.update(name.encode("utf-8") + b"\0" + hashlib.sha256(files[name]).digest())
    version = digest.hexdigest()[:16]
    files["app/sandbox_data/_version.py"] = f'VERSION = "{version}"\n'.encode("utf-8")

    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for name in sorted(files):
            info = zipfile.ZipInfo(name, date_time=_FIXED_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            info.create_system = 3
            archive.writestr(info, files[name], compresslevel=9)
    data = buffer.getvalue()
    return Bundle(version=version, b64=base64.b64encode(data).decode("ascii"), size=len(data), data=data)
