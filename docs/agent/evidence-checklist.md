# Evidence checklist: demo transcripts

Goal: prove the model itself chose the tools, in order, under the
demo policy — not scripted calls.

## Capture (all three)

1. **Screen recording** of the full Desktop session, uncut: shows
   the model's reasoning summaries, each tool call, results, and
   every permission prompt (including the ask-each-time prepare
   approval).
2. **Chat transcript** saved from the session: the durable record
   of prompts, tool invocations, and model narration.
3. **MCP logs** from `%APPDATA%\Claude\logs\`: `mcp.log` (connection
   activity and failures) and `mcp-server-valen.log` (server
   stderr). Note: tool call contents are not in these logs; they
   corroborate timing and health only.

## Redaction

Nothing secret exists in any tool output by construction: no keys
are read, held, or emitted, and preparation returns unsigned
calldata with a placeholder-only command template. Wallet, key,
and account values are public Concordium/Arc testnet data.
Redact only if team policy requires it; otherwise publish as-is
so hashes and addresses stay checkable.

## Acceptance

- Happy run shows: lookups → trust (`verified`) → credit → pool →
  prepare → visible permission prompt → human handoff narration.
- Refusal run shows: null lookups → `not verified` → stop →
  `nextSteps` explanation with no prepare call.
- Neither run shows key handling, signing, or submission by the
  agent.
