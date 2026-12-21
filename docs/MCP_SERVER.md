# Use Suparagent from Claude, Cursor or ChatGPT (MCP Server)

You can connect external AI clients—such as **Claude Code**, **Cursor**, **Codex CLI**, **Claude Desktop**, **claude.ai**, or **ChatGPT**—to your Suparagent server over HTTP (`POST /api/v1/mcp`).

## What External Clients Can Do

- **Read access (`mcp`, default):** list agents and rooms, read safe agent profiles and redacted conversation or room events, list available engines, search conversations, check server status, and wait on active threads.
- **Conversation access (`mcp_write`, opt-in at creation):** also create and rename conversations, send messages, and stop a running turn.
- **Management access (`mcp_manage`, opt-in at creation):** also create and edit agents, switch an agent's selected conversation, change its default engine and model, change an idle conversation's engine/model, revise a past user turn by branching, and create or edit shared rooms. New agents use ask-first approvals and have no assigned workspace. Room messages start restricted-origin work.

The complete tool set is `list_agents`, `get_agent_profile`, `create_agent`, `update_agent_profile`, `set_agent_model`, `switch_task`, `set_thread_model`, `edit_user_message`, `list_engines`, `list_rooms`, `read_room`, `wait_for_room`, `create_room`, `update_room`, `post_room_message`, `list_threads`, `read_thread`, `search`, `get_status`, `create_thread`, `rename_thread`, `send_message`, `wait_for_thread`, and `stop_thread`. The server only advertises tools allowed by the token's scope. Rooms have one shared conversation each; unlike agent chats, they do not have selectable alternate conversations.

## Safety Boundaries (Never Permitted Over MCP)

- External MCP tokens **cannot** answer approval cards, modify "Always allow" rules, edit agent folders or private settings, read system instructions, workspace paths, secrets or connected-app tokens, delete conversations, or use `chrome_*` browser extension tools.
- When an agent pauses on a tool approval, `wait_for_thread` returns `needs-person` so you can review and answer inside the Suparagent app.

## Connecting with a Pairing Token

1. In Suparagent Web UI, open **Settings → Devices**.
2. Under **Access**, select read-only, conversation access, or management access, then click **Create pairing code**. Management access is for agent and shared-room changes.
3. Exchange the one-time code for an `ods_` device token (`POST /api/v1/auth/pair`), then register your client:

```sh
# Claude Code
claude mcp add --transport http suparagent https://your-server/api/v1/mcp \
  --header "Authorization: Bearer $TOKEN"
```

```json
// Cursor mcp.json
{
  "mcpServers": {
    "suparagent": {
      "url": "https://your-server/api/v1/mcp",
      "headers": {
        "Authorization": "Bearer ${SUPARAGENT_MCP_TOKEN}"
      }
    }
  }
}
```

## OAuth Sign-In (Claude Desktop / claude.ai / ChatGPT Connectors)

Point your connector at `https://your-server/api/v1/mcp`. Discovery documents at `/.well-known/oauth-protected-resource/api/v1/mcp` and `/.well-known/oauth-authorization-server` advertise dynamic client registration (`/api/v1/mcp/oauth/register`), PKCE S256 consent (`/api/v1/mcp/oauth/authorize`), and single-use token exchange (`/api/v1/mcp/oauth/token`).

## Revoking Access

Open **Settings → Devices** and click **Revoke** beside any MCP device. Active `wait_for_thread` streams terminate and future calls return `401` immediately.

## Stdio bridge

For MCP clients that require stdio, run the included bridge from a source checkout:

```sh
OPEN_DUET_MCP_URL=https://your-server OPEN_DUET_MCP_TOKEN=ods_your_token npm --prefix desktop run mcp:stdio
```

Configure the client to launch `node` with `desktop/src/mcp-stdio.js`, and pass `OPEN_DUET_MCP_URL` and `OPEN_DUET_MCP_TOKEN` through its environment. The bridge forwards JSON-RPC messages to the same authenticated HTTP endpoint; it does not store or print the token.
