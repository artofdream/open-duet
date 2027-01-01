"""Use the person's own Tailscale to give phone access an HTTPS address that works away from home.
`tailscale serve` is reachable only from their tailnet; nothing here ever uses Funnel (the public internet)."""

import asyncio
import json
import os
import shutil
import sys

COMMAND_SECONDS = 20
_MAC_PATHS = ("/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale",
              "/Applications/Tailscale.app/Contents/MacOS/Tailscale")


class TailscaleError(Exception):
    """A short code the page turns into words."""


def find_cli() -> str | None:
    found = shutil.which("tailscale")
    if found:
        return found
    if sys.platform == "darwin":  # an app started from the Dock has a short PATH
        return next((path for path in _MAC_PATHS if os.access(path, os.X_OK)), None)
    return None


class Tailscale:
    async def _run(self, *args: str) -> str:
        cli = find_cli()
        if cli is None:
            raise TailscaleError("tailscale_missing")
        try:
            process = await asyncio.create_subprocess_exec(
                cli, *args, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL, env={**os.environ, "TAILSCALE_BE_CLI": "1"},
            )
        except OSError as exc:
            raise TailscaleError("tailscale_missing") from exc
        try:
            out, _ = await asyncio.wait_for(process.communicate(), COMMAND_SECONDS)
        except asyncio.TimeoutError as exc:
            # `serve` waits like this while the tailnet has HTTPS certificates turned off.
            process.kill()
            await process.wait()
            raise TailscaleError("tailscale_failed") from exc
        if process.returncode != 0:
            raise TailscaleError("tailscale_failed")
        return out.decode("utf-8", "replace")

    async def name(self) -> str:
        """This computer's tailnet name, e.g. "mac.example.ts.net"."""
        try:
            status = json.loads(await self._run("status", "--json"))
            running = status.get("BackendState") == "Running"
            name = str(status.get("Self", {}).get("DNSName", "")).rstrip(".").lower()
        except (ValueError, AttributeError) as exc:
            raise TailscaleError("tailscale_failed") from exc
        if not running or not name:
            raise TailscaleError("tailscale_signed_out")
        return name

    async def serve(self, https_port: int, local_port: int) -> None:
        await self._run("serve", "--bg", f"--https={https_port}", f"http://127.0.0.1:{local_port}")

    async def unserve(self, https_port: int) -> None:
        # Only our port: `serve reset` would remove what the person set up themselves.
        await self._run("serve", f"--https={https_port}", "off")
