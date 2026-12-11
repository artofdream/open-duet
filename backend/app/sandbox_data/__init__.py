"""The data helper that runs inside an account's Boat sandbox (hosted Data workspace).

A hosted server keeps no DuckDB files of its own. The control plane ships `bundle.build_bundle()` to the box, starts
`daemon` there (one process per box, because DuckDB lets only one process write a file) and mounts `mcp_shim` as the
agent CLI's `data` MCP server. Both speak the mailbox protocol in `app/services/data_remote_protocol.py`.

    handler.py   one protocol Request -> one Response, on the existing data engine and tool code
    daemon.py    the long-lived mailbox loop around the handler
    mcp_shim.py  the stdio MCP server the agent CLI launches; each tool call becomes a Request to the daemon
    cli.py       `daemon` / `mcp` / `version` subcommands (the zipapp's __main__)
    bundle.py    builds the single-file zipapp text the control plane writes to the box (build time only)
    shims/       tiny stand-ins the bundle uses for app modules that drag in the whole backend
"""
