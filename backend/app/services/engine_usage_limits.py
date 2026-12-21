"""Real engine usage limits and quota windows.

Reads actual provider usage limits (e.g. Google CloudCode PA internal quota
for Antigravity) without ever inventing dummy data.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import time
from collections.abc import Hashable
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import httpx

from app.core import host_exec
from app.core.engine_env import engine_environment

logger = logging.getLogger(__name__)

# Cache access tokens and usage reports in memory to avoid redundant Google API calls
_ACCESS_CACHE: dict[tuple[str, int], tuple[str, float]] = {}
_USAGE_CACHE: dict[tuple, tuple[dict[str, Any] | None, float]] = {}


def _cache_report(key: Hashable, report: dict[str, Any], now: float) -> None:
    for old_key, (_, expires) in list(_USAGE_CACHE.items()):
        if expires <= now:
            del _USAGE_CACHE[old_key]
    _USAGE_CACHE[key] = (report, now + 30)


DAILY_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com"
PROD_ENDPOINT = "https://cloudcode-pa.googleapis.com"
PERSONAL_ENDPOINTS = [DAILY_ENDPOINT, PROD_ENDPOINT]


async def _get_antigravity_access_token(token_file: Path, modified: int) -> str | None:
    cache_key = (str(token_file), modified)
    now = time.time()
    cached = _ACCESS_CACHE.get(cache_key)
    if cached and cached[1] > now + 60:
        return cached[0]

    try:
        raw = token_file.read_text(encoding="utf-8")
        creds = json.loads(raw)
        client_id = creds.get("client_id")
        client_secret = creds.get("client_secret")
        refresh_token = creds.get("refresh_token")
        if not client_id or not client_secret or not refresh_token:
            return None

        token_url = "https://oauth2.googleapis.com/token"
        async with httpx.AsyncClient(timeout=10.0) as client:
            resp = await client.post(
                token_url,
                data={
                    "client_id": client_id,
                    "client_secret": client_secret,
                    "refresh_token": refresh_token,
                    "grant_type": "refresh_token",
                },
            )
            if resp.status_code != 200:
                logger.warning("Antigravity token refresh failed: status %s", resp.status_code)
                return None
            data = resp.json()
            access_token = data.get("access_token")
            expires_in = data.get("expires_in", 3600)
            if access_token and isinstance(access_token, str):
                for old_key in list(_ACCESS_CACHE):
                    if old_key[0] == str(token_file) or _ACCESS_CACHE[old_key][1] <= now:
                        del _ACCESS_CACHE[old_key]
                _ACCESS_CACHE[cache_key] = (access_token, now + float(expires_in))
                return access_token
    except Exception as exc:
        logger.warning("Error refreshing antigravity access token: %s", exc)
    return None


async def get_antigravity_usage_limits(*, config: dict | None = None, refresh: bool = False) -> dict[str, Any] | None:
    from app.services.antigravity_adapter import profile_dir

    now = time.time()
    try:
        token_file = profile_dir(config or {}) / "antigravity-acp" / "acp_token.json"
        stat = token_file.stat()
        if token_file.is_symlink() or stat.st_size > 1024 * 1024:
            return None
        key = ("antigravity", str(token_file), stat.st_mtime_ns)
    except (ValueError, OSError):
        return None
    if not refresh:
        cached = _USAGE_CACHE.get(key)
        if cached and cached[1] > now:
            return cached[0]

    access_token = await _get_antigravity_access_token(token_file, stat.st_mtime_ns)
    if not access_token:
        return None

    try:
        creds = json.loads(token_file.read_text(encoding="utf-8"))
        project_id = creds.get("project_id")
    except Exception:
        project_id = None

    headers = {
        "Authorization": f"Bearer {access_token}",
        "User-Agent": "antigravity/hub/2.24.0 (aidev_client; os_type=win32; arch=x86_64; cl=963137146)",
        "Content-Type": "application/json",
    }
    body = json.dumps({"project": project_id} if project_id else {})

    quota_data = None
    async with httpx.AsyncClient(timeout=8.0) as client:
        for ep in PERSONAL_ENDPOINTS:
            try:
                url = f"{ep}/v1internal:retrieveUserQuotaSummary"
                res = await client.post(url, headers=headers, content=body)
                if res.status_code == 200:
                    quota_data = res.json()
                    break
            except Exception as exc:
                logger.debug("Quota check failed on %s: %s", ep, exc)

    if not quota_data or not isinstance(quota_data, dict):
        return None

    groups = quota_data.get("groups")
    if not isinstance(groups, list):
        return None

    windows: list[dict[str, Any]] = []
    # Primary group is usually the first (Gemini Models)
    for group in groups:
        if not isinstance(group, dict):
            continue
        buckets = group.get("buckets")
        if not isinstance(buckets, list):
            continue

        for bucket in buckets:
            if not isinstance(bucket, dict) or bucket.get("disabled") is True:
                continue
            bucket_id = str(bucket.get("bucketId", ""))
            remaining = bucket.get("remainingFraction")
            if remaining is None or not isinstance(remaining, (int, float)):
                continue

            left_percent = max(0, min(100, round(float(remaining) * 100)))
            used_percent = 100 - left_percent
            reset_time = bucket.get("resetTime")

            # Determine user-friendly label
            window_name = "Quota"
            order = 10
            if "5h" in bucket_id or bucket.get("window") == "5h":
                if "gemini" in bucket_id:
                    window_name = "Gemini 5-hour"
                    order = 1
                else:
                    window_name = "Claude & GPT 5-hour"
                    order = 3
            elif "weekly" in bucket_id or bucket.get("window") == "weekly":
                if "gemini" in bucket_id:
                    window_name = "Gemini weekly"
                    order = 2
                else:
                    window_name = "Claude & GPT weekly"
                    order = 4
            elif bucket.get("displayName"):
                window_name = str(bucket["displayName"])

            windows.append({
                "name": window_name,
                "left_percent": left_percent,
                "used_percent": used_percent,
                "resets_at": reset_time if isinstance(reset_time, str) else None,
                "_order": order,
            })

    if not windows:
        return None

    # Sort windows so Gemini 5-hour and Gemini weekly come first
    windows.sort(key=lambda w: w["_order"])
    # Strip internal sort key
    for w in windows:
        w.pop("_order", None)

    # Primary window: the Gemini 5-hour window or the window with the lowest left_percent
    five_hour = next((w for w in windows if "5-hour" in w["name"]), windows[0])
    primary_left = five_hour["left_percent"]
    tone = "out" if primary_left <= 0 else "near" if primary_left <= 20 else "fine"

    user_email = None
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            ui_res = await client.get(
                "https://www.googleapis.com/oauth2/v3/userinfo",
                headers={"Authorization": f"Bearer {access_token}"},
            )
            if ui_res.status_code == 200:
                user_email = ui_res.json().get("email")
    except Exception as exc:
        logger.debug("Could not fetch userinfo email: %s", exc)

    report = {
        "engine": "antigravity",
        "name": "Antigravity",
        "user_email": user_email,
        "checked_at": int(now * 1000),
        "windows": windows,
        "primary_left_percent": primary_left,
        "tone": tone,
    }

    # Cache report for 30 seconds
    _cache_report(key, report, now)
    return report


_PLAN_ENDPOINTS = {
    "claude": "https://api.anthropic.com/api/oauth/usage",
    "codex": "https://chatgpt.com/backend-api/wham/usage",
}


def _clean_label(value: Any, fallback: str) -> str:
    if not isinstance(value, str):
        return fallback
    value = " ".join(value.split())
    if not value or len(value) > 80 or any(ord(char) < 32 for char in value):
        return fallback
    return value


def _reset_time(value: Any) -> str | None:
    if isinstance(value, (float, int)) and not isinstance(value, bool):
        try:
            return datetime.fromtimestamp(value, timezone.utc).isoformat()
        except (ValueError, OverflowError, OSError):
            return None
    if not isinstance(value, str) or len(value) > 80:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return (parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)).isoformat()
    except ValueError:
        return None


def _record(value):
    return value if isinstance(value, dict) else {}


def _window(name: str, used: Any, reset: Any) -> dict[str, Any] | None:
    if type(used) not in (float, int) or not math.isfinite(used):
        return None
    used = min(100, max(0, round(used)))
    return {"name": _clean_label(name, "Usage"), "used_percent": used, "left_percent": 100 - used,
            "resets_at": _reset_time(reset)}


def _plan_windows(engine: str, body: dict[str, Any]) -> list[dict[str, Any]]:
    windows = []
    if engine == "claude":
        if "five_hour" not in body and "seven_day" not in body:
            body = _record(body.get("usage")) or _record(body.get("windows")) or body
        for prefix, label in (("five_hour", "5-hour"), ("seven_day", "Weekly")):
            for key in [prefix, *sorted(k for k in body if k.startswith(prefix + "_"))]:
                meter = _record(body.get(key))
                family = key[len(prefix):].strip("_").replace("_", " ").title()
                windows.append(_window(f"{family} {label}".strip(), meter.get("utilization"), meter.get("resets_at")))
    else:
        if body.get("auth_mode") == "apikey" or body.get("OPENAI_API_KEY"):
            return []
        groups = [("", body.get("rate_limit")), ("Code review", body.get("code_review_rate_limit"))]
        extra = body.get("additional_rate_limits")
        if isinstance(extra, list):
            for item in extra:
                item = _record(item)
                groups.append((item.get("limit_name") or item.get("metered_feature") or "Additional", item.get("rate_limit")))
        for name, group in groups:
            for key in ("primary_window", "secondary_window"):
                meter = _record(_record(group).get(key))
                seconds = meter.get("limit_window_seconds")
                minutes = meter.get("window_minutes")
                if seconds is None and type(minutes) in (float, int):
                    seconds = minutes * 60
                if type(seconds) not in (int, float) or seconds <= 0:
                    continue
                if 3 * 3600 <= seconds <= 8 * 3600:
                    label = "5-hour"
                elif 5 * 86400 <= seconds <= 9 * 86400:
                    label = "Weekly"
                elif seconds >= 86400:
                    label = f"{max(1, round(seconds / 86400))}-day"
                elif seconds >= 3600:
                    label = f"{max(1, round(seconds / 3600))}-hour"
                else:
                    label = f"{max(1, round(seconds / 60))}-minute"
                prefix = _clean_label(name, "")
                windows.append(
                    _window(
                        f"{prefix} {label}".strip(),
                        meter.get("used_percent"),
                        meter.get("reset_at"),
                    )
                )
    return [w for w in windows if w is not None]


def _plan_login(engine, account):
    env = engine_environment()
    if engine == "claude":
        folder = None
        if account is not None:
            from app.services import claude_accounts

            try:
                folder = claude_accounts.config_dir(account)
            except claude_accounts.AccountError:
                return None
        if folder is None:
            if env.get("ANTHROPIC_API_KEY") or env.get("ANTHROPIC_AUTH_TOKEN"):
                return None
            folder = Path(env.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude")
        env_token = env.get("CLAUDE_CODE_OAUTH_TOKEN") if not account else None
        if env_token:
            return folder, env_token, None
        path = folder / ".credentials.json"
    else:
        if env.get("OPENAI_API_KEY") or env.get("CODEX_API_KEY"):
            return None
        folder = Path(env.get("CODEX_HOME") or Path.home() / ".codex")
        path = folder / "auth.json"
    if not folder.is_absolute() or path.is_symlink() or path.stat().st_size > 1024 * 1024:
        return None
    data = _record(json.loads(path.read_text(encoding="utf-8")))
    if engine == "claude":
        token = _record(data.get("claudeAiOauth")).get("accessToken")
        account_id = None
    else:
        if data.get("auth_mode") == "apikey" or data.get("OPENAI_API_KEY"):
            return None
        tokens = _record(data.get("tokens"))
        token, account_id = tokens.get("access_token"), tokens.get("account_id")
    if isinstance(token, str) and token:
        return folder, token, account_id if isinstance(account_id, str) else None
    return None


async def get_engine_usage_limits(engine_id: str, *, refresh: bool = False, account: str | None = None,
                                  config: dict | None = None) -> dict[str, Any] | None:
    if host_exec.disabled():
        return None
    if engine_id == "antigravity":
        return await get_antigravity_usage_limits(config=config, refresh=refresh)
    if engine_id not in _PLAN_ENDPOINTS:
        return None
    try:
        login = _plan_login(engine_id, account)
        if not login:
            return None
        folder, token, account_id = login
        key = (engine_id, str(folder), account_id, hashlib.sha256(token.encode()).digest())
        now = time.time()
        cached = _USAGE_CACHE.get(key)
        if not refresh and cached and cached[1] > now:
            return cached[0]
        if refresh:
            _USAGE_CACHE.pop(key, None)
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        if engine_id == "claude":
            headers["anthropic-beta"] = "oauth-2025-04-20"
        elif account_id:
            headers["ChatGPT-Account-Id"] = account_id
        async with httpx.AsyncClient(timeout=8) as client:
            response = await client.get(_PLAN_ENDPOINTS[engine_id], headers=headers)
        response.raise_for_status()
        windows = _plan_windows(engine_id, _record(response.json()))
    except (OSError, ValueError, httpx.HTTPError):
        return None
    if not windows:
        return None
    primary = next((window for window in windows if window["name"] == "5-hour"), windows[0])
    left = primary["left_percent"]
    report = {"engine": engine_id, "name": "Claude" if engine_id == "claude" else "Codex",
              "windows": windows, "user_email": None,
              "checked_at": int(now * 1000), "primary_left_percent": left,
              "tone": "out" if left == 0 else "near" if left <= 20 else "fine"}
    _cache_report(key, report, now)
    return report
