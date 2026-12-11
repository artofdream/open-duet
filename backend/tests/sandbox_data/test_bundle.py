"""The helper bundle: deterministic, small, self-contained, and runnable with nothing but Python."""

import ast
import base64
import io
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

import pytest

from app.sandbox_data import bundle as bundle_mod
from app.sandbox_data.bundle import MIN_PYTHON, REQUIREMENTS, build_bundle
from app.services.data_remote_protocol import PROTOCOL_VERSION

BACKEND = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def built():
    return build_bundle()


@pytest.fixture(scope="module")
def pyz(built, tmp_path_factory):
    path = tmp_path_factory.mktemp("bundle") / "data-helper.pyz"
    path.write_bytes(built.data)
    return path


def names(built) -> set[str]:
    return set(zipfile.ZipFile(io.BytesIO(built.data)).namelist())


def test_the_same_sources_give_the_same_bytes_and_version(built):
    again = build_bundle()
    assert again.b64 == built.b64 and again.version == built.version and again.data == built.data
    assert re.fullmatch(r"[0-9a-f]{16}", built.version)
    assert built.size == len(built.data)
    assert base64.b64decode(built.b64) == built.data
    assert "\n" not in built.b64


def test_it_is_small_enough_to_write_in_one_call(built):
    assert built.size < 150_000, built.size
    assert len(built.b64) < 200_000


def test_it_holds_the_data_code_and_none_of_the_backend(built):
    held = names(built)
    assert {"__main__.py", "app/sandbox_data/cli.py", "app/sandbox_data/daemon.py", "app/sandbox_data/handler.py",
            "app/sandbox_data/mcp_shim.py", "app/sandbox_data/_version.py", "app/services/data_engine.py",
            "app/services/data_tools.py", "app/services/data_remote_protocol.py", "app/data_mcp_server.py"} <= held
    assert not any(n.startswith(("app/db", "app/auth", "app/routers", "app/team", "app/computers")) for n in held)
    for heavy in ("app/core/config.py", "app/core/app_settings.py", "app/services/thread_runtime.py"):
        assert heavy not in held
    # The build-time module and the shims' source folder stay out.
    assert "app/sandbox_data/bundle.py" not in held and not any("shims" in n for n in held)
    archive = zipfile.ZipFile(io.BytesIO(built.data))
    assert archive.read("app/sandbox_data/_version.py").decode().strip() == f'VERSION = "{built.version}"'


def test_the_stand_ins_replace_the_heavy_modules(built):
    archive = zipfile.ZipFile(io.BytesIO(built.data))
    for name in ("app/core/logging.py", "app/services/local_claude_runner.py", "app/services/agent_memory.py", "app/desktop/profile.py"):
        source = archive.read(name).decode()
        imported = set()
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.Import):
                imported |= {a.name.split(".")[0] for a in node.names}
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        assert not imported & {"structlog", "pydantic", "pydantic_settings", "sqlalchemy", "fastapi"}, (name, imported)
        assert source != (BACKEND / name).read_text(), f"{name} should be the shim, not the real module"


def test_every_app_import_inside_the_bundle_resolves_inside_the_bundle(built):
    """Guards drift: a data module that starts importing another app module must fail here, not on a box."""
    held = names(built)
    archive = zipfile.ZipFile(io.BytesIO(built.data))

    def exists(module: str) -> bool:
        base = module.replace(".", "/")
        return f"{base}.py" in held or f"{base}/__init__.py" in held

    missing = []
    for name in sorted(held):
        if not name.endswith(".py"):
            continue
        for node in ast.walk(ast.parse(archive.read(name))):
            if isinstance(node, ast.Import):
                targets = [a.name for a in node.names if a.name == "app" or a.name.startswith("app.")]
            elif isinstance(node, ast.ImportFrom) and node.module and (node.module == "app" or node.module.startswith("app.")):
                targets = [node.module] + [f"{node.module}.{a.name}" for a in node.names if exists(f"{node.module}.{a.name}") or not exists(node.module)]
                targets = [node.module] if exists(node.module) else targets
            else:
                continue
            missing += [f"{name}: {t}" for t in targets if not exists(t)]
    assert not missing, missing


def test_the_requirements_are_pinned_like_the_backends(built):
    pyproject = (BACKEND / "pyproject.toml").read_text()
    for requirement in REQUIREMENTS:
        assert f'"{requirement}"' in pyproject, requirement
    assert MIN_PYTHON <= sys.version_info[:2]
    assert bundle_mod.REQUIREMENTS == REQUIREMENTS


def run_pyz(pyz, *args, stdin: str | None = None) -> subprocess.CompletedProcess:
    # -S: no site-packages. The archive must start with nothing but the standard library (no duckdb, no backend).
    return subprocess.run([sys.executable, "-S", str(pyz), *args], input=stdin, capture_output=True, text=True, timeout=60, cwd=pyz.parent)


def test_version_runs_with_only_the_standard_library(pyz, built):
    done = run_pyz(pyz, "version")
    assert done.returncode == 0, done.stderr
    assert json.loads(done.stdout) == {"version": built.version, "protocol": PROTOCOL_VERSION}


def test_the_mcp_server_starts_with_only_the_standard_library(pyz, tmp_path):
    messages = "\n".join(json.dumps(m) for m in (
        {"jsonrpc": "2.0", "id": 1, "method": "initialize"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
    )) + "\n"
    done = run_pyz(pyz, "mcp", "--mailbox", str(tmp_path / "mb"), "--agent-id", "1", stdin=messages)
    assert done.returncode == 0, done.stderr
    replies = [json.loads(line) for line in done.stdout.splitlines()]
    assert replies[0]["result"]["serverInfo"]["name"] == "data"
    assert [t["name"] for t in replies[1]["result"]["tools"]] == ["data_load", "data_describe", "data_sql", "data_show", "data_export"]


def test_the_commands_explain_themselves_and_reject_missing_paths(pyz):
    assert "daemon" in run_pyz(pyz, "--help").stdout
    no_paths = run_pyz(pyz, "daemon")
    assert no_paths.returncode == 2 and "--mailbox" in no_paths.stderr
    relative = run_pyz(pyz, "daemon", "--mailbox", "mb", "--agents-dir", "work/agents")
    assert relative.returncode == 2 and "absolute" in relative.stderr
    assert run_pyz(pyz, "mcp").returncode == 2
