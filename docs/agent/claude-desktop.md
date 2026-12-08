# Claude Desktop setup (Windows + WSL)

Connects Claude Desktop to Valen's local MCP server (via WSL) and to
Concordium's hosted registry MCP. No LLM API key is needed anywhere:
Desktop uses your Claude account, and both MCP endpoints are keyless.

## Prerequisites

- Claude Desktop installed and updated (Claude menu → Check for Updates).
- The Valen repo built inside WSL (see `docs/mcp.md`, Fresh clone):
  verifier installed and built, backend installed and built.
- Node 20+ in WSL. Confirm the exact binary path first, since
  non-login shells do not load nvm shims:

```powershell
wsl ls ~/.nvm/versions/node
```

Discover the two placeholders used below:

- `<NODE_PATH>`: run `wsl bash -lic 'which node'` and use the
  printed absolute path to the WSL node binary.
- `<REPO_PATH>`: run `pwd` inside the Valen checkout in WSL and use
  the printed absolute path.

## Config file

Open Settings (Claude menu, not in-window settings) → Developer →
Edit Config. This opens `%APPDATA%\Claude\claude_desktop_config.json`
([MCP official docs](https://modelcontextprotocol.io/docs/develop/connect-local-servers)).
Add both servers:

```json
{
  "mcpServers": {
    "valen": {
      "command": "C:\\Windows\\System32\\wsl.exe",
      "args": [
        "-e",
        "<NODE_PATH>",
        "<REPO_PATH>/backend/dist/mcp/stdioEntry.js"
      ],
      "env": { "ARC_TESTNET_RPC_URL": "https://rpc.testnet.arc.io" }
    },
    "concordium-agent-registry": {
      "url": "https://agent-registry-mcp.concordium.com/mcp"
    }
  }
}
```

Notes:

- Valen stays local stdio, launched through `wsl.exe` with an
  absolute node path (robust without login-shell nvm setup).
- `ARC_TESTNET_RPC_URL` is set explicitly so startup does not depend
  on shell dotenv loading.
- The Concordium block is exactly as prescribed in
  [Concordium's MCP docs](https://docs.concordium.com/en/mainnet/technical-reference/agent-registry/mcp-service.html)
  (`Connecting Claude Desktop`). No bridge package is required.
- If a Desktop version ever rejects `url` entries, the fallback is a
  custom connector holding the same URL
  ([Anthropic remote-MCP help](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp)).

## Restart and test

1. Fully quit and reopen Claude Desktop (config loads at launch).
2. Ask: "Call the `valen_pool_status` tool and summarize the pool."
   A real answer with current figures proves both the launch and the
   chain path.
3. On failure, read `%APPDATA%\Claude\logs\mcp*.log` (`mcp.log` for
   connection activity; `mcp-server-valen.log` for server stderr).

## Troubleshooting

`[valen-mcp] startup self-check failed: Arc RPC unavailable ...`
means the server started but WSL could not reach the Arc RPC. Each
read already retries twice (1s, 2s backoff), so this fires only when
the endpoint is unreachable for several seconds. Diagnose from
PowerShell, in order:

1. Rebuild first — Desktop loads `backend/dist`, not `backend/src`,
   so source-only changes do nothing until you rebuild:
   `wsl bash -lic 'npm run build --prefix <REPO_PATH>/backend'`.
2. Confirm the RPC answers from inside WSL:
   `wsl curl -sS -m 15 -X POST https://rpc.testnet.arc.io/ -H
   'content-type: application/json' --data
   '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}'`
   Expect `{"jsonrpc":"2.0","id":1,"result":"0x4cef52"}`.
3. Confirm the configured node binary actually runs:
   `wsl <NODE_PATH> --version` must print a version. A broken
   install can fail silently (empty output, exit 0), which surfaces
   as an instant server disconnect with no stderr.
4. Read the `caused by:` chain in `mcp-server-valen.log`:
   `EAI_AGAIN` / `ENOTFOUND` is WSL DNS (fix `/etc/resolv.conf`
   or restart WSL); `ETIMEDOUT` / `ECONNREFUSED` is routing,
   firewall, or VPN blocking WSL egress. Paste the full chain when
   asking for help — the top `fetch failed` line alone cannot
   diagnose the outage.

## Not verified from here

The Windows launch itself, the exact nvm path on the demo machine,
and Desktop-version-specific behaviors were not exercised in this
Linux environment — confirm them once on the demo box before
recording.
