"""Account quota contracts, exercised with synthetic credentials and no network."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from app.services import engine_usage_limits as limits


class PlanLimitsTests(unittest.IsolatedAsyncioTestCase):
    def test_claude_windows(self):
        windows = limits._plan_windows("claude", {
            "five_hour": {"utilization": 0}, "seven_day": {"utilization": 100},
            "seven_day_sonnet": {"utilization": 12, "resets_at": "2026-12-10T12:00:00Z"},
            "seven_day_opus": None,
        })
        self.assertEqual([(w["name"], w["left_percent"]) for w in windows],
                         [("5-hour", 100), ("Weekly", 0), ("Sonnet Weekly", 88)])
        self.assertEqual(windows[-1]["resets_at"], "2026-12-10T12:00:00+00:00")

    def test_codex_named_window_and_missing_values(self):
        windows = limits._plan_windows("codex", {
            "rate_limit": {"primary_window": {"used_percent": None}, "secondary_window": {
                "used_percent": 40, "limit_window_seconds": 604800, "reset_at": 86400}},
            "additional_rate_limits": [{"limit_name": "Example", "rate_limit": {
                "primary_window": {"used_percent": 18, "window_minutes": 300}}}],
        })
        self.assertEqual([(w["name"], w["left_percent"]) for w in windows], [("Weekly", 60), ("Example 5-hour", 82)])
        self.assertEqual(windows[0]["resets_at"], "1970-01-02T00:00:00+00:00")

    async def test_account_switch_and_refresh(self):
        seen = []
        def respond(request):
            seen.append(request.headers["ChatGPT-Account-Id"])
            return httpx.Response(200, json={"rate_limit": {"primary_window": {
                "used_percent": len(seen), "limit_window_seconds": 18000}}})

        client = httpx.AsyncClient
        transport = httpx.MockTransport(respond)
        with tempfile.TemporaryDirectory() as folder, patch.object(limits, "_USAGE_CACHE", {}), \
             patch.object(limits, "engine_environment", return_value={"CODEX_HOME": folder}), \
             patch.object(limits.host_exec, "disabled", return_value=False), \
             patch.object(limits.httpx, "AsyncClient", side_effect=lambda **kw: client(transport=transport, **kw)):
            path = Path(folder) / "auth.json"
            for account in ("alpha", "beta"):
                path.write_text(json.dumps({"tokens": {"access_token": "fake-token", "account_id": account}}))
                report = await limits.get_engine_usage_limits("codex")
                self.assertEqual(report["primary_left_percent"], 100 - len(seen))
                self.assertEqual(await limits.get_engine_usage_limits("codex"), report)
            await limits.get_engine_usage_limits("codex", refresh=True)
            self.assertEqual(seen, ["alpha", "beta", "beta"])
            path.unlink()
            self.assertIsNone(await limits.get_engine_usage_limits("codex"))
            self.assertIsNone(await limits.get_engine_usage_limits("gemini"))

    def test_api_key_mode_has_no_plan_usage(self):
        self.assertEqual(limits._plan_windows("codex", {
            "OPENAI_API_KEY": "synthetic",
            "rate_limit": {"primary_window": {"used_percent": 22, "limit_window_seconds": 18000}},
        }), [])
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(limits, "engine_environment", return_value={
                "CODEX_HOME": folder, "OPENAI_API_KEY": "synthetic",
            }):
                self.assertIsNone(limits._plan_login("codex", None))

    async def test_claude_signed_in_and_denied(self):
        statuses = iter([200, 403])
        def respond(request):
            self.assertEqual(request.url.host, "api.anthropic.com")
            self.assertEqual(request.headers["Authorization"], "Bearer synthetic")
            return httpx.Response(next(statuses), json={"five_hour": {"utilization": 100}})

        client = httpx.AsyncClient
        transport = httpx.MockTransport(respond)
        with tempfile.TemporaryDirectory() as folder, patch.object(limits, "_USAGE_CACHE", {}), \
             patch.object(limits, "engine_environment", return_value={"CLAUDE_CONFIG_DIR": folder}), \
             patch.object(limits.host_exec, "disabled", return_value=False), \
             patch.object(limits.httpx, "AsyncClient", side_effect=lambda **kw: client(transport=transport, **kw)):
            (Path(folder) / ".credentials.json").write_text(json.dumps({"claudeAiOauth": {"accessToken": "synthetic"}}))
            self.assertEqual((await limits.get_engine_usage_limits("claude"))["tone"], "out")
            self.assertIsNone(await limits.get_engine_usage_limits("claude", refresh=True))
